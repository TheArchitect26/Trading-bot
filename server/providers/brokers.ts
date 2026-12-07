import { createHmac } from 'crypto';
import { db, decryptSecret } from '../db';

export interface BrokerCapabilityStatus {
  provider: string;
  label: string;
  mode: string;
  configured: boolean;
  connected: boolean;
  status: string;
  liveTradingAllowed: boolean;
  capabilities: {
    paperTrading: boolean;
    accountRead: boolean;
    positionsRead: boolean;
    orderExecution: boolean;
    depositsWithdrawals: boolean;
  };
  lastCheckedAt: string | null;
  lastError: string | null;
  notice: string;
}

function cleanSecret(val?: string | null): string {
  if (!val) return '';
  return val.trim().replace(/^["']|["']$/g, '').trim();
}

class BrokerService {
  public getCreds(provider: string) {
    const row = db.prepare(`SELECT * FROM broker_connections WHERE provider = ?`).get(provider) as any;
    const cfg = row ? JSON.parse(row.config_json || '{}') : {};
    const enc = row?.credentials_enc || '';
    const decrypted = enc ? decryptSecret(enc) : '';
    const creds = decrypted ? JSON.parse(decrypted) : {};
    const credentialsUnreadable = Boolean(enc && !decrypted);
    return { row, cfg, creds, credentialsUnreadable };
  }

  public getStatusAll(): BrokerCapabilityStatus[] {
    const snap = this.getCreds('snaptrade');
    const snapClient = cleanSecret(process.env.SNAPTRADE_CLIENT_ID) || cleanSecret(snap.creds.clientId);
    const snapConsumer = cleanSecret(process.env.SNAPTRADE_CONSUMER_KEY) || cleanSecret(snap.creds.consumerKey);
    const snapConfigured = Boolean(snapClient && snapConsumer);

    return [
      {
        provider: 'internal_paper',
        label: 'QuantPilot Built-In Paper Engine',
        mode: 'paper',
        configured: true,
        connected: true,
        status: 'connected',
        liveTradingAllowed: false,
        capabilities: {
          paperTrading: true,
          accountRead: true,
          positionsRead: true,
          orderExecution: true,
          depositsWithdrawals: false,
        },
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        notice: 'Persistent SQLite simulated paper ledger. Completely isolated from live brokerage accounts.',
      },
      {
        provider: 'snaptrade',
        label: 'SnapTrade Brokerage Aggregation',
        mode: 'read_only',
        configured: snapConfigured,
        connected: Boolean(snap.row?.enabled && snapConfigured && snap.row?.status === 'connected'),
        status: snapConfigured ? snap.row?.status || 'configured' : 'not_configured',
        liveTradingAllowed: false,
        capabilities: {
          paperTrading: false,
          accountRead: snapConfigured,
          positionsRead: snapConfigured,
          orderExecution: false,
          depositsWithdrawals: false,
        },
        lastCheckedAt: snap.row?.last_checked_at || null,
        lastError: snap.row?.last_error || null,
        notice: 'Read-only portfolio & holdings aggregation where supported by broker permissions. Real-money order execution and transfers are disabled.',
      },
    ];
  }

  public async testSnapTrade(clientId?: string, consumerKey?: string) {
    const saved = this.getCreds('snaptrade');
    const cid = cleanSecret(clientId) || cleanSecret(process.env.SNAPTRADE_CLIENT_ID) || cleanSecret(saved.creds.clientId);
    const ckey = cleanSecret(consumerKey) || cleanSecret(process.env.SNAPTRADE_CONSUMER_KEY) || cleanSecret(saved.creds.consumerKey);
    if (!cid || !ckey) {
      return {
        ok: false,
        status: 'not_configured',
        message: 'SnapTrade Client ID and Consumer Key are not configured. Read-only brokerage aggregation remains disabled.',
      };
    }
    try {
      const ts = Math.floor(Date.now() / 1000);
      const path = '/api/v1/snapTrade/listUsers';
      const query = `clientId=${encodeURIComponent(cid)}&timestamp=${ts}`;
      const sigObj = JSON.stringify({ content: null, path, query });
      const sig = createHmac('sha256', encodeURI(ckey)).update(sigObj).digest('base64');

      const res = await fetch(`https://api.snaptrade.com${path}?${query}`, {
        headers: { Signature: sig },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) {
        const msg = `SnapTrade authentication failed (HTTP ${res.status})`;
        db.prepare(`UPDATE broker_connections SET status = 'error', last_checked_at = ?, last_error = ? WHERE provider = 'snaptrade'`)
          .run(new Date().toISOString(), msg);
        return { ok: false, status: 'error', message: msg };
      }
      const users = await res.json().catch(() => []);
      const userCount = Array.isArray(users) ? users.length : 0;
      db.prepare(`UPDATE broker_connections SET status = 'connected', enabled = 1, last_checked_at = ?, last_error = NULL WHERE provider = 'snaptrade'`)
        .run(new Date().toISOString());
      return {
        ok: true,
        status: 'connected',
        linkedUsers: userCount,
        message: `Connected to SnapTrade (Read-Only Aggregation · ${userCount} linked user(s); trading disabled).`,
      };
    } catch (err: any) {
      db.prepare(`UPDATE broker_connections SET status = 'error', last_checked_at = ?, last_error = ? WHERE provider = 'snaptrade'`)
        .run(new Date().toISOString(), err.message);
      return { ok: false, status: 'error', message: err.message };
    }
  }
}

export const brokerService = new BrokerService();

