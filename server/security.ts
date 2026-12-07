import net from 'net';

const MASSIVE_ALLOWED_HOSTS = new Set<string>([
  'api.massive.com',
  'socket.massive.com',
  'api.polygon.io',
  'socket.polygon.io',
]);

function getEnvHost(envUrl?: string): string | null {
  if (!envUrl) return null;
  try {
    return new URL(envUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function isPrivateOrRestrictedHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === 'ip6-localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }

  const ipType = net.isIP(host);
  if (ipType === 4) {
    const parts = host.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  if (ipType === 6) {
    const norm = host.toLowerCase();
    if (norm === '::' || norm === '::1') return true;
    if (norm.startsWith('fe80:') || norm.startsWith('fc') || norm.startsWith('fd')) return true;
    if (norm.startsWith('::ffff:')) {
      const mapped = norm.slice('::ffff:'.length);
      return isPrivateOrRestrictedHost(mapped);
    }
    return false;
  }

  return false;
}

export function validateProviderUrl(
  rawUrl: string,
  options: {
    allowedProtocols: string[];
    allowedHosts: string[];
    allowCustomPublicHost?: boolean;
  }
): { ok: true; url: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, error: 'Invalid URL format.' };
  }

  if (!options.allowedProtocols.includes(parsed.protocol)) {
    return {
      ok: false,
      error: `Protocol ${parsed.protocol} is not allowed. Required: ${options.allowedProtocols.join(', ')}.`,
    };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Embedded credentials in URLs are not permitted.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrRestrictedHost(host)) {
    return { ok: false, error: `Target host "${host}" is blocked for security (private/loopback/metadata).` };
  }

  if (!options.allowCustomPublicHost && !options.allowedHosts.includes(host)) {
    return {
      ok: false,
      error: `Host "${host}" is not in the allowlist (${options.allowedHosts.join(', ')}).`,
    };
  }

  return { ok: true, url: parsed.toString().replace(/\/$/, '') };
}

export function validateMassiveRestUrl(rawUrl: string) {
  const hosts = new Set(MASSIVE_ALLOWED_HOSTS);
  const envHost = getEnvHost(process.env.MASSIVE_BASE_URL);
  if (envHost && !isPrivateOrRestrictedHost(envHost)) hosts.add(envHost);
  return validateProviderUrl(rawUrl, {
    allowedProtocols: ['https:'],
    allowedHosts: [...hosts],
  });
}

export function validateMassiveWsUrl(rawUrl: string) {
  const hosts = new Set(MASSIVE_ALLOWED_HOSTS);
  const envHost = getEnvHost(process.env.MASSIVE_WS_URL);
  if (envHost && !isPrivateOrRestrictedHost(envHost)) hosts.add(envHost);
  return validateProviderUrl(rawUrl, {
    allowedProtocols: ['wss:'],
    allowedHosts: [...hosts],
  });
}

export function validatePublicWebhookUrl(rawUrl: string) {
  return validateProviderUrl(rawUrl, {
    allowedProtocols: ['https:'],
    allowedHosts: [],
    allowCustomPublicHost: true,
  });
}

export function sanitizeExternalHref(rawUrl: string | null | undefined): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '#';
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return '#';
  } catch {
    return '#';
  }
}

export function normalizeSymbol(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const sym = String(raw).toUpperCase().trim();
  if (!/^[A-Z0-9.\-]{1,15}$/.test(sym)) return null;
  return sym;
}
