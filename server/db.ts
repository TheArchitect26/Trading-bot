import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { randomUUID, createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto';
import { pythonEngine } from './pythonBridge';
import { runMigrations } from './migrations';

const DATA_DIR = path.resolve(process.cwd(), 'data');
export const DB_PATH = process.env.QUANTPILOT_DB_PATH
  ? path.resolve(process.env.QUANTPILOT_DB_PATH)
  : path.join(DATA_DIR, 'quantpilot.db');
const dbParentDir = path.dirname(DB_PATH);
if (!fs.existsSync(dbParentDir)) {
  fs.mkdirSync(dbParentDir, { recursive: true });
}
export let dbRecoveryNotice: string | null = null;

function isCorruptSqliteError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code || '';
  const msg = String((err as { message?: string } | null)?.message || '');
  return (
    code === 'SQLITE_CORRUPT' ||
    code === 'SQLITE_NOTADB' ||
    code === 'SQLITE_IOERR_SHORT_READ' ||
    /database disk image is malformed|file is not a database/i.test(msg)
  );
}

function quarantineCorruptFiles(targetPath: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const quarantinedBase = `${targetPath}.corrupt-${stamp}`;
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${targetPath}${suffix}`;
    if (fs.existsSync(src)) {
      try {
        fs.renameSync(src, `${quarantinedBase}${suffix}`);
      } catch {
        // Ignore rename failure if already absent
      }
    }
  }
  return quarantinedBase;
}

function tryRestoreLatestBackup(targetPath: string): string | null {
  const candidateDirs = [
    process.env.QUANTPILOT_BACKUP_DIR ? path.resolve(process.env.QUANTPILOT_BACKUP_DIR) : '',
    path.join(path.dirname(targetPath), 'backups'),
    path.resolve(process.cwd(), 'backups'),
  ].filter(Boolean);

  const candidates: Array<{ file: string; mtimeMs: number }> = [];
  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.db')) continue;
        const full = path.join(dir, name);
        const st = fs.statSync(full);
        if (st.isFile() && st.size >= 4096) {
          candidates.push({ file: full, mtimeMs: st.mtimeMs });
        }
      }
    } catch {
      // Ignore unreadable backup dir
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const c of candidates) {
    let probe: Database.Database | null = null;
    try {
      probe = new Database(c.file, { readonly: true, fileMustExist: true });
      const check = probe.pragma('quick_check(1)', { simple: true });
      probe.close();
      probe = null;
      if (String(check).toLowerCase() === 'ok') {
        fs.copyFileSync(c.file, targetPath);
        return c.file;
      }
    } catch {
      try {
        probe?.close();
      } catch {
        // ignore
      }
    }
  }
  return null;
}

function configurePragmas(conn: Database.Database) {
  conn.pragma('busy_timeout = 5000');
  conn.pragma('journal_mode = WAL');
  conn.pragma('synchronous = FULL');
  conn.pragma('wal_autocheckpoint = 200');
  conn.pragma('foreign_keys = ON');
  const quick = conn.pragma('quick_check(1)', { simple: true });
  if (String(quick).toLowerCase() !== 'ok') {
    const err = new Error(`SQLite quick_check failed: ${String(quick)}`) as Error & { code?: string };
    err.code = 'SQLITE_CORRUPT';
    throw err;
  }
}

function openHealthyDatabase(targetPath: string): Database.Database {
  let conn: Database.Database | null = null;
  try {
    conn = new Database(targetPath);
    configurePragmas(conn);
    return conn;
  } catch (err) {
    try {
      conn?.close();
    } catch {
      // ignore close error on corrupt handle
    }
    if (!isCorruptSqliteError(err)) {
      throw err;
    }
    const quarantined = quarantineCorruptFiles(targetPath);
    const restoredFrom = tryRestoreLatestBackup(targetPath);
    if (restoredFrom) {
      dbRecoveryNotice = `Recovered malformed SQLite database from backup (${path.basename(restoredFrom)}). Original preserved at ${path.basename(quarantined)}.`;
    } else {
      dbRecoveryNotice = `Quarantined malformed SQLite database (${path.basename(quarantined)}) and initialized a fresh database.`;
    }
    console.warn(`[DB Recovery] ${dbRecoveryNotice}`);
    const fresh = new Database(targetPath);
    configurePragmas(fresh);
    return fresh;
  }
}

export const db = openHealthyDatabase(DB_PATH);

// Production requires an explicit >=32-char SESSION_SECRET so vault keys & session tokens never rotate unexpectedly
const ENV_SESSION_SECRET = process.env.SESSION_SECRET?.trim() || '';
if (process.env.NODE_ENV === 'production' && ENV_SESSION_SECRET.length < 32) {
  throw new Error(
    '[Security] Fatal boot error: SESSION_SECRET must be set to at least 32 characters in production.'
  );
}
export const RUNTIME_SECRET = ENV_SESSION_SECRET || randomBytes(32).toString('hex');
const ENC_KEY = scryptSync(RUNTIME_SECRET, 'quantpilot-vault-salt', 32);

export function encryptSecret(plain: string): string {
  if (!plain) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

export function decryptSecret(cipherText: string): string {
  if (!cipherText || !cipherText.includes(':')) return '';
  try {
    const [ivHex, tagHex, encHex] = cipherText.split(':');
    const decipher = createDecipheriv('aes-256-gcm', ENC_KEY, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return decipher.update(Buffer.from(encHex, 'hex'), undefined, 'utf8') + decipher.final('utf8');
  } catch {
    return '';
  }
}

export function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE,
      display_name TEXT,
      role TEXT DEFAULT 'owner',
      password_hash TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS broker_connections (
      id TEXT PRIMARY KEY,
      provider TEXT UNIQUE NOT NULL,
      mode TEXT NOT NULL DEFAULT 'paper',
      enabled INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'disconnected',
      config_json TEXT NOT NULL DEFAULT '{}',
      credentials_enc TEXT NOT NULL DEFAULT '',
      last_checked_at TEXT,
      last_error TEXT
    );

    CREATE TABLE IF NOT EXISTS watchlists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      is_default INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS watchlist_items (
      id TEXT PRIMARY KEY,
      watchlist_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      notes TEXT DEFAULT '',
      target_price REAL,
      alert_condition TEXT DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      added_at TEXT NOT NULL,
      FOREIGN KEY (watchlist_id) REFERENCES watchlists(id) ON DELETE CASCADE,
      UNIQUE(watchlist_id, symbol)
    );

    CREATE TABLE IF NOT EXISTS strategies (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      entry_conditions TEXT NOT NULL,
      exit_conditions TEXT NOT NULL,
      indicators_json TEXT NOT NULL,
      timeframe TEXT NOT NULL DEFAULT '1D',
      parameters_json TEXT NOT NULL,
      risk_rules_json TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      version INTEGER NOT NULL DEFAULT 1,
      performance_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS strategy_versions (
      id TEXT PRIMARY KEY,
      strategy_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      parameters_json TEXT NOT NULL,
      risk_rules_json TEXT NOT NULL,
      change_note TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      FOREIGN KEY (strategy_id) REFERENCES strategies(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS backtests (
      id TEXT PRIMARY KEY,
      strategy_id TEXT NOT NULL,
      strategy_name TEXT NOT NULL,
      strategy_version INTEGER NOT NULL,
      symbols_json TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      period_days INTEGER NOT NULL,
      initial_capital REAL NOT NULL,
      metrics_json TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS trading_accounts (
      id TEXT PRIMARY KEY,
      account_type TEXT NOT NULL CHECK(account_type IN ('paper', 'live')),
      name TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      starting_balance REAL NOT NULL,
      cash_balance REAL NOT NULL,
      peak_equity REAL NOT NULL,
      daily_start_equity REAL NOT NULL,
      realized_pnl REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS positions (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      asset_class TEXT NOT NULL DEFAULT 'stock',
      sector TEXT NOT NULL DEFAULT 'Other',
      qty REAL NOT NULL,
      avg_entry_price REAL NOT NULL,
      current_price REAL NOT NULL,
      stop_loss REAL,
      take_profit REAL,
      strategy_id TEXT,
      strategy_name TEXT,
      opened_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(account_id, symbol)
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      client_order_id TEXT UNIQUE NOT NULL,
      account_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('BUY', 'SELL')),
      order_type TEXT NOT NULL CHECK(order_type IN ('MARKET', 'LIMIT')),
      qty REAL NOT NULL,
      limit_price REAL,
      filled_price REAL,
      fee REAL NOT NULL DEFAULT 0,
      slippage_cost REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK(status IN ('PENDING', 'FILLED', 'CANCELLED', 'REJECTED')),
      stop_loss REAL,
      take_profit REAL,
      strategy_id TEXT,
      strategy_name TEXT,
      source TEXT NOT NULL DEFAULT 'manual',
      reasoning TEXT DEFAULT '',
      risk_result_json TEXT DEFAULT '{}',
      created_at TEXT NOT NULL,
      filled_at TEXT
    );

    CREATE TABLE IF NOT EXISTS fills (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL,
      qty REAL NOT NULL,
      price REAL NOT NULL,
      fee REAL NOT NULL,
      filled_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS trades (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      strategy_id TEXT,
      strategy_name TEXT,
      side TEXT NOT NULL DEFAULT 'LONG',
      entry_date TEXT NOT NULL,
      entry_price REAL NOT NULL,
      exit_date TEXT NOT NULL,
      exit_price REAL NOT NULL,
      qty REAL NOT NULL,
      fees REAL NOT NULL DEFAULT 0,
      pnl REAL NOT NULL,
      pnl_pct REAL NOT NULL,
      duration_hours REAL NOT NULL DEFAULT 24,
      entry_signal TEXT DEFAULT '',
      exit_reason TEXT DEFAULT '',
      stop_loss REAL,
      take_profit REAL,
      risk_reward REAL,
      bot_reasoning TEXT DEFAULT '',
      market_conditions TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      is_simulated INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'CLOSED'
    );

    CREATE TABLE IF NOT EXISTS alerts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      symbol TEXT,
      condition_type TEXT NOT NULL,
      threshold REAL,
      operator TEXT DEFAULT '>=',
      channel_in_app INTEGER NOT NULL DEFAULT 1,
      channel_telegram INTEGER NOT NULL DEFAULT 0,
      channel_email INTEGER NOT NULL DEFAULT 0,
      channel_push INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_triggered_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      alert_id TEXT,
      severity TEXT NOT NULL DEFAULT 'info',
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      symbol TEXT,
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bot_state (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      current_activity TEXT NOT NULL,
      current_strategy TEXT,
      last_scan_at TEXT,
      next_scan_at TEXT,
      scan_interval_sec INTEGER NOT NULL DEFAULT 30,
      trade_count_today INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      kill_switch_active INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bot_runs (
      id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL,
      scanned_count INTEGER NOT NULL DEFAULT 0,
      signals_count INTEGER NOT NULL DEFAULT 0,
      orders_placed INTEGER NOT NULL DEFAULT 0,
      vetoed_count INTEGER NOT NULL DEFAULT 0,
      summary TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS signals (
      id TEXT PRIMARY KEY,
      symbol TEXT NOT NULL,
      strategy_id TEXT NOT NULL,
      strategy_name TEXT NOT NULL,
      action TEXT NOT NULL,
      confidence REAL NOT NULL,
      price REAL NOT NULL,
      stop_loss REAL,
      take_profit REAL,
      reasoning TEXT NOT NULL,
      risk_approved INTEGER NOT NULL DEFAULT 0,
      risk_notes TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS risk_events (
      id TEXT PRIMARY KEY,
      severity TEXT NOT NULL,
      rule_name TEXT NOT NULL,
      symbol TEXT,
      action_taken TEXT NOT NULL,
      details TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS system_logs (
      id TEXT PRIMARY KEY,
      level TEXT NOT NULL,
      component TEXT NOT NULL,
      message TEXT NOT NULL,
      details TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      details TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ai_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      tools_used_json TEXT DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS news_articles (
      id TEXT PRIMARY KEY,
      headline TEXT NOT NULL,
      summary TEXT NOT NULL,
      source TEXT NOT NULL,
      url TEXT NOT NULL,
      symbols_json TEXT NOT NULL,
      sentiment TEXT DEFAULT 'Neutral',
      ai_summary TEXT DEFAULT '',
      is_simulated INTEGER NOT NULL DEFAULT 1,
      published_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scan_presets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      filters_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS portfolio_snapshots (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      date TEXT NOT NULL,
      equity REAL NOT NULL,
      cash REAL NOT NULL,
      daily_pnl REAL NOT NULL,
      is_simulated INTEGER NOT NULL DEFAULT 1,
      UNIQUE(account_id, date)
    );
  `);
  runMigrations(db);
}

export async function seedInitialData() {
  const now = new Date().toISOString();

  // 1. Default Paper Account
  const existingAcct = db.prepare(`SELECT id FROM trading_accounts WHERE id = 'paper_primary'`).get();
  if (!existingAcct) {
    db.prepare(`
      INSERT INTO trading_accounts (id, account_type, name, currency, starting_balance, cash_balance, peak_equity, daily_start_equity, realized_pnl, created_at, updated_at)
      VALUES ('paper_primary', 'paper', 'Primary Paper Portfolio', 'USD', 100000, 100000, 100000, 100000, 0, ?, ?)
    `).run(now, now);

    // Record a single clean starting equity snapshot for today (no fabricated historical curve)
    db.prepare(`
      INSERT INTO portfolio_snapshots (id, account_id, date, equity, cash, daily_pnl, is_simulated)
      VALUES (?, 'paper_primary', ?, 100000, 100000, 0, 0)
    `).run(`snap_init_${now.slice(0, 10)}`, now.slice(0, 10));
  }

  // 2. Settings & Risk Defaults from Python Engine
  const defaults = await pythonEngine.call('defaults', {});

  const defaultSettings: Record<string, { category: string; value: any }> = {
    general: {
      category: 'general',
      value: {
        appName: 'QuantPilot',
        theme: 'dark',
        currency: 'USD',
        timezone: 'America/New_York',
        notificationsEnabled: true,
        compactTables: false,
      },
    },
    trading: {
      category: 'trading',
      value: {
        defaultStrategyId: 'strat_momentum',
        defaultTimeframe: '1D',
        scanIntervalSec: 30,
        startingBalance: 100000,
        feeBps: 5,
        slippageBps: 5,
        paperAutoExecute: true,
      },
    },
    risk: {
      category: 'risk',
      value: defaults.riskConfig,
    },
    ai: {
      category: 'ai',
      value: {
        model: 'gemini-4-hydrogen',
        thinkingLevel: 'LOW',
        analysisDepth: 'institutional',
        autoSummarizeNews: true,
        dailyReportHour: 16,
      },
    },
    notifications: {
      category: 'notifications',
      value: {
        inApp: true,
        browserPush: false,
        telegramConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
        emailConfigured: Boolean(process.env.ALERT_WEBHOOK_URL),
      },
    },
    security: {
      category: 'security',
      value: {
        requireConfirmReset: true,
        liveTradingLocked: true,
        auditLogging: true,
        sessionTimeoutMin: 60,
      },
    },
  };

  const insertSetting = db.prepare(`INSERT OR IGNORE INTO settings (key, category, value_json, updated_at) VALUES (?, ?, ?, ?)`);
  for (const [key, obj] of Object.entries(defaultSettings)) {
    insertSetting.run(key, obj.category, JSON.stringify(obj.value), now);
  }

  // 3. Strategies & Versions
  const stratCount = (db.prepare(`SELECT COUNT(*) as c FROM strategies`).get() as { c: number }).c;
  if (stratCount === 0) {
    const insStrat = db.prepare(`
      INSERT INTO strategies (id, key, name, description, entry_conditions, exit_conditions, indicators_json, timeframe, parameters_json, risk_rules_json, enabled, version, performance_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insVer = db.prepare(`
      INSERT INTO strategy_versions (id, strategy_id, version, parameters_json, risk_rules_json, change_note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const s of defaults.strategies) {
      insStrat.run(
        s.id,
        s.key,
        s.name,
        s.description,
        s.entryConditions,
        s.exitConditions,
        JSON.stringify(s.indicators),
        s.timeframe,
        JSON.stringify(s.parameters),
        JSON.stringify(s.riskRules),
        s.enabled ? 1 : 0,
        s.version,
        JSON.stringify({ winRate: 0, profitFactor: 0, trades: 0 }),
        now
      );
      insVer.run(`ver_${s.id}_1`, s.id, 1, JSON.stringify(s.parameters), JSON.stringify(s.riskRules), 'Initial baseline configuration', now);
    }
  }

  // 4. Watchlists (General, Momentum, Breakout, Long-Term)
  const wlCount = (db.prepare(`SELECT COUNT(*) as c FROM watchlists`).get() as { c: number }).c;
  if (wlCount === 0) {
    const lists = [
      { id: 'wl_general', name: 'General Watchlist', desc: 'Core multi-asset market benchmarks and mega-cap leaders.', def: 1, items: ['SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'BTC-USD', 'ETH-USD'] },
      { id: 'wl_momentum', name: 'Momentum Watchlist', desc: 'High relative-strength equities and digital assets.', def: 1, items: ['NVDA', 'PLTR', 'AVGO', 'META', 'NFLX', 'SOL-USD'] },
      { id: 'wl_breakout', name: 'Breakout Watchlist', desc: 'Consolidating setups near 20-day resistance levels.', def: 1, items: ['CRWD', 'PANW', 'TSLA', 'COIN', 'SMH', 'GE'] },
      { id: 'wl_longterm', name: 'Long-Term Watchlist', desc: 'Compounding core holdings and macro hedges.', def: 1, items: ['SPY', 'COST', 'V', 'LLY', 'GLD', 'BRK-B'] },
    ];
    const insWl = db.prepare(`INSERT INTO watchlists (id, name, description, is_default, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
    const insItem = db.prepare(`INSERT OR IGNORE INTO watchlist_items (id, watchlist_id, symbol, notes, target_price, alert_condition, sort_order, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    lists.forEach((wl, idx) => {
      insWl.run(wl.id, wl.name, wl.desc, wl.def, idx, now);
      wl.items.forEach((sym, sIdx) => {
        if (sym === 'BRK-B') return; // Keep to universe symbols
        insItem.run(`wli_${wl.id}_${sym}`, wl.id, sym, '', null, '', sIdx, now);
      });
    });
  }

  // 5. Broker & Market Data Connections
  const connCount = (db.prepare(`SELECT COUNT(*) as c FROM broker_connections`).get() as { c: number }).c;
  if (connCount === 0) {
    const insConn = db.prepare(`
      INSERT INTO broker_connections (id, provider, mode, enabled, status, config_json, credentials_enc, last_checked_at, last_error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const hasMassive = Boolean(process.env.MASSIVE_API_KEY);
    const hasSnap = Boolean(process.env.SNAPTRADE_CLIENT_ID && process.env.SNAPTRADE_CONSUMER_KEY);

    insConn.run('conn_massive', 'massive', 'market_data', hasMassive ? 1 : 0, hasMassive ? 'connected' : 'demo_fallback', JSON.stringify({ baseUrl: process.env.MASSIVE_BASE_URL || 'https://api.massive.com', wsUrl: process.env.MASSIVE_WS_URL || 'wss://socket.massive.com', rateLimitPerMin: 120 }), '', now, null);
    insConn.run('conn_snaptrade', 'snaptrade', 'read_only', hasSnap ? 1 : 0, hasSnap ? 'connected' : 'not_configured', JSON.stringify({ readOnlyAggregation: true, executionDisabled: true }), '', now, null);
  }

  // 6. Bot State
  const botRow = db.prepare(`SELECT id FROM bot_state WHERE id = 'bot_primary'`).get();
  if (!botRow) {
    db.prepare(`
      INSERT INTO bot_state (id, status, current_activity, current_strategy, last_scan_at, next_scan_at, scan_interval_sec, trade_count_today, error_count, kill_switch_active, updated_at)
      VALUES ('bot_primary', 'STOPPED', 'Idle — Ready to scan in Paper Mode', 'Adaptive Momentum', NULL, NULL, 30, 0, 0, 0, ?)
    `).run(now);
  }

  // 7. Scan Presets (Alerts, Notifications, and News remain empty until created or fetched live)
  const presetCount = (db.prepare(`SELECT COUNT(*) as c FROM scan_presets`).get() as { c: number }).c;
  if (presetCount === 0) {
    db.prepare(`INSERT INTO scan_presets (id, name, filters_json, created_at) VALUES (?, ?, ?, ?)`).run('preset_mom', 'High Momentum Leaders', JSON.stringify({ minScore: 65, minRvol: 1.15, aboveSma50: true, sortBy: 'momentumScore' }), now);
    db.prepare(`INSERT INTO scan_presets (id, name, filters_json, created_at) VALUES (?, ?, ?, ?)`).run('preset_brk', 'Volume Breakouts', JSON.stringify({ breakoutOnly: true, minRvol: 1.15, sortBy: 'relativeVolume' }), now);
    db.prepare(`INSERT INTO scan_presets (id, name, filters_json, created_at) VALUES (?, ?, ?, ?)`).run('preset_os', 'Oversold Mean Reversion', JSON.stringify({ maxRsi: 40, aboveSma200: false, sortBy: 'rsi14', sortDir: 'asc' }), now);
  }
}

export function addSystemLog(level: 'INFO' | 'WARN' | 'ERROR', component: string, message: string, details = '') {
  db.prepare(`INSERT INTO system_logs (id, level, component, message, details, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), level, component, message, details, new Date().toISOString());
}

export function addAuditLog(actor: string, action: string, target: string, details = '') {
  db.prepare(`INSERT INTO audit_logs (id, actor, action, target, details, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), actor, action, target, details, new Date().toISOString());
}

export function getSetting<T = any>(key: string, fallback: T): T {
  const row = db.prepare(`SELECT value_json FROM settings WHERE key = ?`).get(key) as { value_json: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return fallback;
  }
}

export function setSetting(key: string, category: string, value: any) {
  db.prepare(`
    INSERT INTO settings (key, category, value_json, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(key, category, JSON.stringify(value), new Date().toISOString());
}

export function getPaperAccountSummary() {
  const acct = db.prepare(`SELECT * FROM trading_accounts WHERE id = 'paper_primary'`).get() as any;
  const positions = db.prepare(`SELECT * FROM positions WHERE account_id = 'paper_primary' ORDER BY updated_at DESC`).all() as any[];
  const investedValue = positions.reduce((sum, p) => sum + p.qty * p.current_price, 0);
  const costBasis = positions.reduce((sum, p) => sum + p.qty * p.avg_entry_price, 0);
  const unrealizedPnl = investedValue - costBasis;
  const totalEquity = acct.cash_balance + investedValue;
  const totalPnl = totalEquity - acct.starting_balance;
  const dailyPnl = totalEquity - acct.daily_start_equity;
  const returnPct = acct.starting_balance > 0 ? (totalPnl / acct.starting_balance) * 100 : 0;
  const peakEquity = Math.max(acct.peak_equity, totalEquity);
  if (totalEquity > acct.peak_equity) {
    db.prepare(`UPDATE trading_accounts SET peak_equity = ? WHERE id = 'paper_primary'`).run(totalEquity);
  }
  const drawdownPct = peakEquity > 0 ? ((peakEquity - totalEquity) / peakEquity) * 100 : 0;

  return {
    id: acct.id,
    accountType: acct.account_type,
    name: acct.name,
    currency: acct.currency,
    startingBalance: Number(acct.starting_balance.toFixed(2)),
    cashBalance: Number(acct.cash_balance.toFixed(2)),
    buyingPower: Number(acct.cash_balance.toFixed(2)), // No leverage in conservative paper mode
    investedValue: Number(investedValue.toFixed(2)),
    totalEquity: Number(totalEquity.toFixed(2)),
    peakEquity: Number(peakEquity.toFixed(2)),
    dailyPnl: Number(dailyPnl.toFixed(2)),
    totalPnl: Number(totalPnl.toFixed(2)),
    realizedPnl: Number(acct.realized_pnl.toFixed(2)),
    unrealizedPnl: Number(unrealizedPnl.toFixed(2)),
    returnPct: Number(returnPct.toFixed(2)),
    drawdownPct: Number(drawdownPct.toFixed(2)),
    positions: positions.map((p) => {
      const mktVal = p.qty * p.current_price;
      const uPnl = (p.current_price - p.avg_entry_price) * p.qty;
      const uPnlPct = p.avg_entry_price > 0 ? ((p.current_price - p.avg_entry_price) / p.avg_entry_price) * 100 : 0;
      return {
        id: p.id,
        symbol: p.symbol,
        assetClass: p.asset_class,
        sector: p.sector,
        qty: p.qty,
        avgEntryPrice: p.avg_entry_price,
        currentPrice: p.current_price,
        marketValue: Number(mktVal.toFixed(2)),
        unrealizedPnl: Number(uPnl.toFixed(2)),
        unrealizedPnlPct: Number(uPnlPct.toFixed(2)),
        allocationPct: totalEquity > 0 ? Number(((mktVal / totalEquity) * 100).toFixed(2)) : 0,
        stopLoss: p.stop_loss,
        takeProfit: p.take_profit,
        strategyId: p.strategy_id,
        strategyName: p.strategy_name,
        tradingStyle: p.trading_style || 'DAY_TRADING',
        highWaterPrice: p.high_water_price ?? p.current_price,
        trailingStopPct: p.trailing_stop_pct ?? null,
        maxHoldMinutes: p.max_hold_minutes ?? 180,
        holdMinutes: p.opened_at
          ? Number(Math.max(0, (Date.now() - new Date(p.opened_at).getTime()) / 60000).toFixed(1))
          : 0,
        openedAt: p.opened_at,
      };
    }),
  };
}

/** Transaction-safe paper order execution with idempotency check */
export function executePaperOrderTx(params: {
  clientOrderId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  orderType: 'MARKET' | 'LIMIT';
  qty: number;
  marketPrice: number;
  limitPrice?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
  strategyId?: string;
  strategyName?: string;
  assetClass?: string;
  sector?: string;
  source?: string;
  reasoning?: string;
  riskResult?: any;
  feeBps?: number;
  slippageBps?: number;
  tradingStyle?: string;
  trailingStopPct?: number | null;
  maxHoldMinutes?: number | null;
  exitCategory?: string;
  dataSource?: 'live_api' | 'demo_sim';
  signalPrice?: number | null;
  challengerId?: string | null;
}) {
  const existing = db.prepare(`SELECT * FROM orders WHERE client_order_id = ?`).get(params.clientOrderId) as any;
  if (existing) {
    return { duplicate: true, order: existing };
  }

  const tx = db.transaction(() => {
    const now = new Date().toISOString();
    const orderId = randomUUID();
    const feeBps = params.feeBps ?? 5;
    const slipBps = params.slippageBps ?? 5;

    const acct = db.prepare(`SELECT * FROM trading_accounts WHERE id = 'paper_primary'`).get() as any;
    const pos = db.prepare(`SELECT * FROM positions WHERE account_id = 'paper_primary' AND symbol = ?`).get(params.symbol) as any;

    // Limit order stays PENDING if limit price isn't immediately marketable
    const isMarketable =
      params.orderType === 'MARKET' ||
      (params.side === 'BUY' && params.limitPrice != null && params.limitPrice >= params.marketPrice) ||
      (params.side === 'SELL' && params.limitPrice != null && params.limitPrice <= params.marketPrice);

    if (!isMarketable) {
      db.prepare(`
        INSERT INTO orders (id, client_order_id, account_id, symbol, side, order_type, qty, limit_price, status, stop_loss, take_profit, strategy_id, strategy_name, source, reasoning, risk_result_json, created_at)
        VALUES (?, ?, 'paper_primary', ?, ?, 'LIMIT', ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        orderId,
        params.clientOrderId,
        params.symbol,
        params.side,
        params.qty,
        params.limitPrice ?? null,
        params.stopLoss ?? null,
        params.takeProfit ?? null,
        params.strategyId ?? null,
        params.strategyName ?? 'Manual Paper Order',
        params.source ?? 'manual',
        params.reasoning ?? '',
        JSON.stringify(params.riskResult || {}),
        now
      );
      return { duplicate: false, status: 'PENDING', orderId };
    }

    const baseFill = params.orderType === 'LIMIT' && params.limitPrice ? params.limitPrice : params.marketPrice;
    const slipFactor = params.side === 'BUY' ? 1 + slipBps / 10000 : 1 - slipBps / 10000;
    const fillPrice = Number((baseFill * slipFactor).toFixed(4));
    const refSignalPrice = params.signalPrice && params.signalPrice > 0 ? Number(params.signalPrice) : Number(baseFill);
    const fillSlippageBps =
      refSignalPrice > 0 ? Number(((Math.abs(fillPrice - refSignalPrice) / refSignalPrice) * 10000).toFixed(2)) : 0;
    const dataSource = params.dataSource === 'live_api' ? 'live_api' : 'demo_sim';
    const notional = params.qty * fillPrice;
    const fee = Number((notional * (feeBps / 10000)).toFixed(2));
    const slippageCost = Number((Math.abs(fillPrice - baseFill) * params.qty).toFixed(2));

    let closedTrade: {
      id: string;
      symbol: string;
      side: string;
      qty: number;
      entryPrice: number;
      exitPrice: number;
      fee: number;
      costBasis: number;
      realizedPnl: number;
      pnlPct: number;
      holdMinutes: number;
      tradingStyle: string;
      exitCategory: string;
      exitReason: string;
      strategyId: string;
      strategyName: string;
      dataSource: string;
      fillSlippageBps: number;
      challengerId: string | null;
    } | null = null;

    if (params.side === 'BUY') {
      const totalCost = notional + fee;
      if (acct.cash_balance < totalCost) {
        throw new Error(`Insufficient cash balance ($${acct.cash_balance.toFixed(2)}) for order ($${totalCost.toFixed(2)}).`);
      }
      db.prepare(`UPDATE trading_accounts SET cash_balance = cash_balance - ?, updated_at = ? WHERE id = 'paper_primary'`)
        .run(totalCost, now);

      const styleTag = params.tradingStyle || 'DAY_TRADING';
      const trailPct = params.trailingStopPct ?? null;
      const maxHold = params.maxHoldMinutes !== undefined && params.maxHoldMinutes !== null ? Math.max(0, Math.round(params.maxHoldMinutes)) : 180;

      if (pos) {
        const newQty = pos.qty + params.qty;
        const newAvg = (pos.qty * pos.avg_entry_price + notional) / newQty;
        const highWater = Math.max(Number(pos.high_water_price || pos.current_price || fillPrice), params.marketPrice, fillPrice);
        db.prepare(`
          UPDATE positions
          SET qty = ?, avg_entry_price = ?, current_price = ?,
              stop_loss = COALESCE(?, stop_loss),
              take_profit = COALESCE(?, take_profit),
              trading_style = COALESCE(?, trading_style),
              high_water_price = ?,
              trailing_stop_pct = COALESCE(?, trailing_stop_pct),
              max_hold_minutes = COALESCE(?, max_hold_minutes),
              updated_at = ?
          WHERE id = ?
        `).run(
          newQty,
          Number(newAvg.toFixed(4)),
          params.marketPrice,
          params.stopLoss ?? null,
          params.takeProfit ?? null,
          params.tradingStyle ?? null,
          highWater,
          trailPct,
          params.maxHoldMinutes ?? null,
          now,
          pos.id
        );
      } else {
        db.prepare(`
          INSERT INTO positions (
            id, account_id, symbol, asset_class, sector, qty, avg_entry_price, current_price,
            stop_loss, take_profit, strategy_id, strategy_name,
            trading_style, high_water_price, trailing_stop_pct, max_hold_minutes,
            challenger_id, opened_at, updated_at
          )
          VALUES (?, 'paper_primary', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          randomUUID(),
          params.symbol,
          params.assetClass || 'stock',
          params.sector || 'Other',
          params.qty,
          fillPrice,
          params.marketPrice,
          params.stopLoss ?? null,
          params.takeProfit ?? null,
          params.strategyId ?? null,
          params.strategyName ?? 'Manual Paper',
          styleTag,
          Math.max(fillPrice, params.marketPrice),
          trailPct,
          maxHold,
          params.challengerId ?? null,
          now,
          now
        );
      }
    } else {
      if (!pos || pos.qty < params.qty - 1e-8) {
        throw new Error(`Insufficient position quantity in ${params.symbol} to sell ${params.qty}.`);
      }
      const sellQty = Math.min(params.qty, pos.qty);
      const proceeds = sellQty * fillPrice - fee;
      const costBasis = sellQty * pos.avg_entry_price;
      const realizedPnl = Number((proceeds - costBasis).toFixed(2));
      const pnlPct = costBasis > 0 ? Number(((realizedPnl / costBasis) * 100).toFixed(2)) : 0;

      db.prepare(`UPDATE trading_accounts SET cash_balance = cash_balance + ?, realized_pnl = realized_pnl + ?, updated_at = ? WHERE id = 'paper_primary'`)
        .run(proceeds, realizedPnl, now);

      const remaining = Number((pos.qty - sellQty).toFixed(6));
      if (remaining <= 1e-6) {
        db.prepare(`DELETE FROM positions WHERE id = ?`).run(pos.id);
      } else {
        db.prepare(`UPDATE positions SET qty = ?, current_price = ?, updated_at = ? WHERE id = ?`).run(remaining, params.marketPrice, now, pos.id);
      }

      const holdMinutes = Number(Math.max(0.1, (Date.now() - new Date(pos.opened_at).getTime()) / 60000).toFixed(1));
      const durHrs = Number(Math.max(0.01, holdMinutes / 60).toFixed(3));
      const rr =
        pos.stop_loss && pos.take_profit && pos.avg_entry_price > pos.stop_loss
          ? Number(((pos.take_profit - pos.avg_entry_price) / (pos.avg_entry_price - pos.stop_loss)).toFixed(2))
          : 1.5;

      const tradeId = randomUUID();
      const styleTag = params.tradingStyle || pos.trading_style || 'DAY_TRADING';
      const exitCat = params.exitCategory || 'MANUAL';
      const exitReason = params.reasoning || 'Manual / Strategy Exit';
      const stratId = pos.strategy_id || params.strategyId || 'manual';
      const stratName = pos.strategy_name || params.strategyName || 'Manual Paper';

      const challengerId = pos.challenger_id ?? params.challengerId ?? null;
      const entryP = Number(pos.avg_entry_price || 0);
      const mfePct =
        entryP > 0
          ? Number((((Math.max(Number(pos.high_water_price || entryP), fillPrice) - entryP) / entryP) * 100).toFixed(3))
          : 0;
      const maePct = Number(Math.min(0, pnlPct).toFixed(3));
      db.prepare(`
        INSERT INTO trades (
          id, account_id, symbol, strategy_id, strategy_name, side, entry_date, entry_price,
          exit_date, exit_price, qty, fees, pnl, pnl_pct, duration_hours, entry_signal, exit_reason,
          stop_loss, take_profit, risk_reward, bot_reasoning, market_conditions, notes, is_simulated,
          trading_style, allocated_usd, hold_minutes, exit_category, data_source, signal_price, fill_slippage_bps, challenger_id, mae_pct, mfe_pct
        )
        VALUES (?, 'paper_primary', ?, ?, ?, 'LONG', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        tradeId,
        params.symbol,
        stratId,
        stratName,
        pos.opened_at,
        pos.avg_entry_price,
        now,
        fillPrice,
        sellQty,
        fee,
        realizedPnl,
        pnlPct,
        durHrs,
        params.source || 'paper_trade',
        exitReason,
        pos.stop_loss,
        pos.take_profit,
        rr,
        params.reasoning || 'Executed via Paper Trading Engine',
        `${styleTag} · Paper Session`,
        styleTag,
        Number(costBasis.toFixed(2)),
        holdMinutes,
        exitCat,
        dataSource,
        refSignalPrice,
        fillSlippageBps,
        challengerId,
        maePct,
        mfePct
      );

      closedTrade = {
        id: tradeId,
        symbol: params.symbol,
        side: 'LONG',
        qty: sellQty,
        entryPrice: pos.avg_entry_price,
        exitPrice: fillPrice,
        fee,
        costBasis: Number(costBasis.toFixed(2)),
        realizedPnl,
        pnlPct,
        holdMinutes,
        tradingStyle: styleTag,
        exitCategory: exitCat,
        exitReason,
        strategyId: stratId,
        strategyName: stratName,
        dataSource,
        fillSlippageBps,
        challengerId,
      };
    }

    db.prepare(`
      INSERT INTO orders (id, client_order_id, account_id, symbol, side, order_type, qty, limit_price, filled_price, fee, slippage_cost, status, stop_loss, take_profit, strategy_id, strategy_name, source, reasoning, risk_result_json, created_at, filled_at)
      VALUES (?, ?, 'paper_primary', ?, ?, ?, ?, ?, ?, ?, ?, 'FILLED', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      orderId,
      params.clientOrderId,
      params.symbol,
      params.side,
      params.orderType,
      params.qty,
      params.limitPrice ?? null,
      fillPrice,
      fee,
      slippageCost,
      params.stopLoss ?? null,
      params.takeProfit ?? null,
      params.strategyId ?? null,
      params.strategyName ?? 'Manual Paper',
      params.source ?? 'manual',
      params.reasoning ?? '',
      JSON.stringify(params.riskResult || {}),
      now,
      now
    );

    db.prepare(`INSERT INTO fills (id, order_id, account_id, symbol, side, qty, price, fee, filled_at) VALUES (?, ?, 'paper_primary', ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), orderId, params.symbol, params.side, params.qty, fillPrice, fee, now);

    return { duplicate: false, status: 'FILLED', orderId, fillPrice, fee, closedTrade };
  });

  return tx();
}
