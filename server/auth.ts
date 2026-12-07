import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from 'crypto';
import { db, RUNTIME_SECRET } from './db';

const TOKEN_PREFIX = 'qp1';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const WS_TICKET_TTL_MS = 45 * 1000; // 45 seconds single-use
const MIN_PASSCODE_LEN = 10;
const MAX_PASSCODE_LEN = 128;

// Domain-separated signing key (independent from the AES-256-GCM vault key)
const AUTH_SIGNING_KEY = scryptSync(RUNTIME_SECRET, 'quantpilot-session-auth-salt', 32);

const revokedJtis = new Map<string, number>();
const wsTickets = new Map<string, { expiresAt: number; role: 'owner' }>();

export interface VerifiedSession {
  jti: string;
  role: 'owner';
  source: 'env' | 'claimed';
  iat: number;
  exp: number;
}

function b64urlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function b64urlDecode(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

function sha256Equal(a: string, b: string): boolean {
  const da = createHash('sha256').update(a, 'utf8').digest();
  const dbuf = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(da, dbuf);
}

function pruneMaps() {
  const now = Date.now();
  if (revokedJtis.size > 200) {
    for (const [k, exp] of revokedJtis.entries()) {
      if (exp <= now) revokedJtis.delete(k);
    }
  }
  if (wsTickets.size > 100) {
    for (const [k, v] of wsTickets.entries()) {
      if (v.expiresAt <= now) wsTickets.delete(k);
    }
  }
}

export function hashPasscode(passcode: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(passcode, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPasscodeHash(passcode: string, storedHash: string): boolean {
  if (!storedHash || !storedHash.startsWith('scrypt:')) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex || hashHex.length !== 128) return false;
  try {
    const expected = Buffer.from(hashHex, 'hex');
    const actual = scryptSync(passcode, salt, 64);
    if (expected.length !== actual.length) return false;
    return timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function getEnvPasscode(): string {
  return (process.env.ADMIN_PASSCODE || '').trim();
}

function getClaimedOwnerRow(): { id: string; password_hash: string } | undefined {
  return db
    .prepare(
      `SELECT id, password_hash FROM users WHERE role = 'owner' AND password_hash IS NOT NULL AND password_hash != '' LIMIT 1`
    )
    .get() as { id: string; password_hash: string } | undefined;
}

export function getAuthStatus() {
  const envPass = getEnvPasscode();
  if (envPass.length > 0) {
    return {
      configured: true,
      source: 'env' as const,
      requiresSetup: false,
      minPasscodeLength: MIN_PASSCODE_LEN,
      sessionTtlHours: SESSION_TTL_MS / 3_600_000,
    };
  }
  const owner = getClaimedOwnerRow();
  if (owner) {
    return {
      configured: true,
      source: 'claimed' as const,
      requiresSetup: false,
      minPasscodeLength: MIN_PASSCODE_LEN,
      sessionTtlHours: SESSION_TTL_MS / 3_600_000,
    };
  }
  return {
    configured: false,
    source: 'unclaimed' as const,
    requiresSetup: true,
    minPasscodeLength: MIN_PASSCODE_LEN,
    sessionTtlHours: SESSION_TTL_MS / 3_600_000,
  };
}

/**
 * Atomic one-time first-run owner passcode claim.
 * Locked immediately once an owner passcode exists or ADMIN_PASSCODE is set in env.
 */
export function claimOwnerPasscode(rawPasscode: unknown): { ok: true; token: string; expiresAt: string } | { ok: false; status: number; error: string } {
  if (getEnvPasscode().length > 0) {
    return {
      ok: false,
      status: 409,
      error: 'An owner passcode is already configured via server environment variables.',
    };
  }
  if (typeof rawPasscode !== 'string') {
    return { ok: false, status: 400, error: 'Passcode must be a string.' };
  }
  const passcode = rawPasscode.trim();
  if (passcode.length < MIN_PASSCODE_LEN) {
    return { ok: false, status: 400, error: `Passcode must be at least ${MIN_PASSCODE_LEN} characters long.` };
  }
  if (passcode.length > MAX_PASSCODE_LEN) {
    return { ok: false, status: 400, error: `Passcode must not exceed ${MAX_PASSCODE_LEN} characters.` };
  }

  const hash = hashPasscode(passcode);
  const now = new Date().toISOString();

  const claimTx = db.transaction(() => {
    const existing = getClaimedOwnerRow();
    if (existing) {
      return false;
    }
    db.prepare(`
      INSERT INTO users (id, email, display_name, role, password_hash, created_at)
      VALUES ('owner_primary', NULL, 'Owner', 'owner', ?, ?)
      ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash
      WHERE password_hash IS NULL OR password_hash = ''
    `).run(hash, now);
    const check = getClaimedOwnerRow();
    return Boolean(check && check.password_hash === hash);
  });

  const claimed = claimTx();
  if (!claimed) {
    return { ok: false, status: 409, error: 'Owner passcode has already been claimed. Please sign in.' };
  }

  const issued = issueSessionToken('claimed');
  return { ok: true, token: issued.token, expiresAt: issued.expiresAt };
}

export function verifyOwnerLogin(rawPasscode: unknown): { ok: true; token: string; expiresAt: string; source: 'env' | 'claimed' } | { ok: false; status: number; error: string } {
  if (typeof rawPasscode !== 'string' || !rawPasscode.trim()) {
    return { ok: false, status: 400, error: 'Passcode is required.' };
  }
  const passcode = rawPasscode.trim();
  if (passcode.length > MAX_PASSCODE_LEN) {
    return { ok: false, status: 401, error: 'Invalid passcode.' };
  }

  const envPass = getEnvPasscode();
  if (envPass.length > 0) {
    // Environment ADMIN_PASSCODE always overrides any claimed fallback hash
    if (!sha256Equal(passcode, envPass)) {
      return { ok: false, status: 401, error: 'Invalid passcode.' };
    }
    const issued = issueSessionToken('env');
    return { ok: true, token: issued.token, expiresAt: issued.expiresAt, source: 'env' };
  }

  const owner = getClaimedOwnerRow();
  if (!owner) {
    return { ok: false, status: 409, error: 'Owner passcode has not been set up yet.' };
  }
  if (!verifyPasscodeHash(passcode, owner.password_hash)) {
    return { ok: false, status: 401, error: 'Invalid passcode.' };
  }
  const issued = issueSessionToken('claimed');
  return { ok: true, token: issued.token, expiresAt: issued.expiresAt, source: 'claimed' };
}

export function issueSessionToken(source: 'env' | 'claimed'): { token: string; expiresAt: string } {
  const iat = Date.now();
  const exp = iat + SESSION_TTL_MS;
  const payload: VerifiedSession = {
    jti: randomUUID(),
    role: 'owner',
    source,
    iat,
    exp,
  };
  const body = b64urlEncode(JSON.stringify(payload));
  const sig = createHmac('sha256', AUTH_SIGNING_KEY).update(`${TOKEN_PREFIX}.${body}`).digest('base64url');
  return {
    token: `${TOKEN_PREFIX}.${body}.${sig}`,
    expiresAt: new Date(exp).toISOString(),
  };
}

export function verifySessionToken(rawToken: string | null | undefined): VerifiedSession | null {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const parts = rawToken.trim().split('.');
  if (parts.length !== 3) return null;
  const [prefix, body, sig] = parts;
  if (prefix !== TOKEN_PREFIX || !body || !sig) return null;

  try {
    const expectedSig = createHmac('sha256', AUTH_SIGNING_KEY).update(`${prefix}.${body}`).digest();
    const providedSig = b64urlDecode(sig);
    if (expectedSig.length !== providedSig.length || !timingSafeEqual(expectedSig, providedSig)) {
      return null;
    }
    const parsed = JSON.parse(b64urlDecode(body).toString('utf8')) as VerifiedSession;
    if (!parsed || parsed.role !== 'owner' || typeof parsed.jti !== 'string' || typeof parsed.exp !== 'number') {
      return null;
    }
    if (Date.now() >= parsed.exp) {
      return null;
    }
    if (revokedJtis.has(parsed.jti)) {
      return null;
    }
    // If ADMIN_PASSCODE was later configured in env, invalidate older claimed-mode tokens
    if (getEnvPasscode().length > 0 && parsed.source !== 'env') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function revokeSessionToken(rawToken: string | null | undefined): void {
  pruneMaps();
  const verified = verifySessionToken(rawToken);
  if (verified) {
    revokedJtis.set(verified.jti, verified.exp);
  }
}

export function extractBearerToken(authHeader: string | string[] | undefined): string | null {
  if (typeof authHeader !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : null;
}

/** Issues a short-lived single-use opaque ticket for authenticating WebSocket upgrades without exposing Bearer tokens in URLs. */
export function issueWsTicket(): { ticket: string; expiresInSec: number } {
  pruneMaps();
  const ticket = randomBytes(32).toString('base64url');
  wsTickets.set(ticket, { expiresAt: Date.now() + WS_TICKET_TTL_MS, role: 'owner' });
  return { ticket, expiresInSec: Math.round(WS_TICKET_TTL_MS / 1000) };
}

export function consumeWsTicket(rawTicket: string | null | undefined): boolean {
  if (!rawTicket || typeof rawTicket !== 'string') return false;
  const entry = wsTickets.get(rawTicket);
  if (!entry) return false;
  wsTickets.delete(rawTicket); // Single-use
  return Date.now() < entry.expiresAt;
}
