import { randomUUID } from 'crypto';
import { db, decryptSecret, addSystemLog } from '../db';
import { pythonEngine } from '../pythonBridge';
import { getSystemControlState, recordRiskEventV2, setSystemResponseState } from '../recovery';
import { normalizeSymbol, sanitizeExternalHref, validateMassiveRestUrl, validateMassiveWsUrl } from '../security';

export interface Bar {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source?: string;
  isSimulated?: boolean;
}

export interface MarketDataStatus {
  provider: string;
  mode: 'live_api' | 'demo_simulated';
  connected: boolean;
  lastUpdate: string | null;
  rateLimitRemaining: number;
  rateLimitMax: number;
  rateLimitTight: boolean;
  backoffUntil: string | null;
  backoffStreak: number;
  cacheHits: number;
  errorCount: number;
  lastError: string | null;
  integrityState: 'HEALTHY' | 'WARNING' | 'DEGRADED' | 'INVALID' | 'STALE';
  persistedBarsTotal: number;
  persistedSymbolsCount: number;
}

export interface SymbolReadiness {
  symbol: string;
  timeframe: string;
  barsCount: number;
  minBarsRequired: number;
  ready: boolean;
  earliestTimestamp: string | null;
  latestTimestamp: string | null;
  lastFetchedAt: string | null;
  priority: 1 | 2 | 3;
}

export interface RealDataReadiness {
  ready: boolean;
  paused: boolean;
  reason: string;
  isLiveEnabled: boolean;
  minBarsRequired: number;
  timeframe: string;
  symbolsReady: number;
  symbolsTotal: number;
  perSymbol: SymbolReadiness[];
}

export const CORE_LIVE_SCAN_SYMBOLS = ['SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'AMZN', 'META', 'TSLA', 'BTC-USD', 'ETH-USD'];
export const TIGHT_RATE_LIMIT_SYMBOLS = ['SPY', 'QQQ', 'NVDA', 'AAPL', 'BTC-USD'];
export const DEFAULT_MIN_REAL_BARS = Math.max(60, Number(process.env.MIN_REAL_BARS_FOR_TRAINING || 250));

const TIMEFRAME_MIN_REFRESH_MS: Record<string, number> = {
  '1m': 30_000,
  '5m': 2 * 60_000,
  '15m': 5 * 60_000,
  '1H': 15 * 60_000,
  '1D': 10 * 60_000,
};

const STALE_BAR_FALLBACK_TTL_MS = 60 * 60_000; // 60 min memory fallback during 429 cooldowns

function cleanSecret(val?: string | null): string {
  if (!val) return '';
  return val.trim().replace(/^["']|["']$/g, '').trim();
}

export function getMinRefreshMsForTimeframe(timeframe: string): number {
  return TIMEFRAME_MIN_REFRESH_MS[timeframe] ?? TIMEFRAME_MIN_REFRESH_MS['1D'];
}

export function computeBackoffWithJitterMs(streak: number, retryAfterSec?: number | null): number {
  const safeStreak = Math.max(1, Math.min(6, Math.round(streak)));
  const expMs = 15_000 * Math.pow(2, safeStreak - 1);
  const retryMs = retryAfterSec && Number.isFinite(retryAfterSec) ? retryAfterSec * 1000 : 0;
  const baseMs = Math.max(expMs, retryMs);
  const jitterFactor = 0.8 + Math.random() * 0.4; // +/- 20% jitter
  return Math.min(300_000, Math.max(10_000, Math.round(baseMs * jitterFactor)));
}

function mapTimeframeToMassive(timeframe: string): { multiplier: number; timespan: string; daysFactor: number } {
  switch (timeframe) {
    case '1m':
      return { multiplier: 1, timespan: 'minute', daysFactor: 1 };
    case '5m':
      return { multiplier: 5, timespan: 'minute', daysFactor: 1 };
    case '15m':
      return { multiplier: 15, timespan: 'minute', daysFactor: 1 };
    case '1H':
      return { multiplier: 1, timespan: 'hour', daysFactor: 1 };
    case '1D':
    default:
      return { multiplier: 1, timespan: 'day', daysFactor: 1 };
  }
}

class MarketDataService {
  private cache = new Map<string, { data: Bar[]; expiresAt: number; staleUntil: number; source: string; fetchedAt: string }>();
  private newsCache = new Map<string, { data: any[]; expiresAt: number }>();
  private inflight = new Map<string, Promise<Bar[] | null>>();
  private lastRefreshByKey = new Map<string, number>();
  private cacheHits = 0;
  private errorCount = 0;
  private lastError: string | null = null;
  private lastUpdate: string | null = null;
  private rateLimitRemaining = 120;
  private rateLimitMax = 120;
  private backoffUntil = 0;
  private backoffStreak = 0;
  private lastRateLimitEventAt = 0;
  private tickCounter = 0;
  private lastIntegrityState: 'HEALTHY' | 'WARNING' | 'DEGRADED' | 'INVALID' | 'STALE' = 'HEALTHY';

  public getMassiveConfig() {
    const row = db.prepare(`SELECT * FROM broker_connections WHERE provider = 'massive'`).get() as any;
    const cfg = row ? JSON.parse(row.config_json || '{}') : {};
    const storedEnc = row?.credentials_enc || '';
    const decrypted = storedEnc ? decryptSecret(storedEnc) : '';
    const storedCreds = decrypted ? JSON.parse(decrypted) : {};
    const credentialsUnreadable = Boolean(storedEnc && !decrypted);
    const envKey = cleanSecret(process.env.MASSIVE_API_KEY);
    const apiKey = envKey || cleanSecret(storedCreds.apiKey);

    const rawBase = cfg.baseUrl || cleanSecret(process.env.MASSIVE_BASE_URL) || 'https://api.massive.com';
    const validBase = validateMassiveRestUrl(rawBase);
    const rawWs = cfg.wsUrl || cleanSecret(process.env.MASSIVE_WS_URL) || 'wss://socket.massive.com';
    const validWs = validateMassiveWsUrl(rawWs);

    return {
      enabled: Boolean((row?.enabled || envKey) && apiKey && validBase.ok),
      apiKey,
      credentialsUnreadable,
      baseUrl: validBase.ok ? validBase.url : 'https://api.massive.com',
      wsUrl: validWs.ok ? validWs.url : 'wss://socket.massive.com',
    };
  }

  public isLiveEnabled(): boolean {
    return this.getMassiveConfig().enabled;
  }

  public isRateLimitTight(): boolean {
    return this.rateLimitRemaining <= 5 || this.backoffStreak > 0 || this.backoffUntil > Date.now();
  }

  public getActiveScanUniverse(): string[] {
    const base = this.isRateLimitTight() ? [...TIGHT_RATE_LIMIT_SYMBOLS] : [...CORE_LIVE_SCAN_SYMBOLS];
    try {
      const openRows = db.prepare(`SELECT DISTINCT symbol FROM positions WHERE account_id = 'paper_primary'`).all() as Array<{ symbol: string }>;
      for (const r of openRows) {
        const s = normalizeSymbol(r.symbol);
        if (s && !base.includes(s)) base.unshift(s);
      }
    } catch {
      // Isolated schema fallback
    }
    return base;
  }

  public getStatus(): MarketDataStatus {
    const cfg = this.getMassiveConfig();
    let persistedBarsTotal = 0;
    let persistedSymbolsCount = 0;
    try {
      const row = db
        .prepare(`SELECT COUNT(*) as total, COUNT(DISTINCT symbol) as syms FROM market_bars WHERE is_simulated = 0 AND source != 'demo_sim'`)
        .get() as { total: number; syms: number } | undefined;
      persistedBarsTotal = Number(row?.total || 0);
      persistedSymbolsCount = Number(row?.syms || 0);
    } catch {
      // Ignore if table not migrated yet
    }

    return {
      provider: cfg.enabled ? 'Massive Market Data' : 'Demo Simulated Universe',
      mode: cfg.enabled ? 'live_api' : 'demo_simulated',
      connected: true,
      lastUpdate: this.lastUpdate || new Date().toISOString(),
      rateLimitRemaining: this.rateLimitRemaining,
      rateLimitMax: this.rateLimitMax,
      rateLimitTight: this.isRateLimitTight(),
      backoffUntil: this.backoffUntil > Date.now() ? new Date(this.backoffUntil).toISOString() : null,
      backoffStreak: this.backoffStreak,
      cacheHits: this.cacheHits,
      errorCount: this.errorCount,
      lastError: this.lastError,
      integrityState: this.lastIntegrityState,
      persistedBarsTotal,
      persistedSymbolsCount,
    };
  }

  public advanceDemoTick() {
    this.tickCounter = (this.tickCounter + 1) % 24;
    return this.tickCounter;
  }

  /**
   * Persist validated real OHLCV bars to SQLite `market_bars`.
   * Strictly rejects any simulated or demo_sim bars so fake bars never enter persistent history.
   */
  public persistRealBars(symbol: string, timeframe: string, bars: Bar[], source = 'massive'): number {
    const cleanSym = normalizeSymbol(symbol);
    if (!cleanSym || !Array.isArray(bars) || bars.length === 0) return 0;
    if (!source || source === 'demo_sim') {
      throw new Error('Refusing to persist simulated bars (source=demo_sim) into market_bars.');
    }

    const now = new Date().toISOString();
    const stmt = db.prepare(`
      INSERT INTO market_bars (id, symbol, timeframe, timestamp, open, high, low, close, volume, source, is_simulated, fetched_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT(symbol, timeframe, timestamp) DO UPDATE SET
        open = excluded.open,
        high = excluded.high,
        low = excluded.low,
        close = excluded.close,
        volume = excluded.volume,
        source = excluded.source,
        is_simulated = 0,
        fetched_at = excluded.fetched_at
    `);

    let saved = 0;
    const tx = db.transaction(() => {
      for (const b of bars) {
        if (b.isSimulated || b.source === 'demo_sim') {
          throw new Error(`Refusing to persist simulated bar (${cleanSym} ${b.timestamp}) into market_bars.`);
        }
        if (!b.timestamp || !Number.isFinite(Number(b.close)) || Number(b.close) <= 0) continue;
        stmt.run(
          randomUUID(),
          cleanSym,
          timeframe,
          String(b.timestamp),
          Number(b.open),
          Number(b.high),
          Number(b.low),
          Number(b.close),
          Math.max(0, Number(b.volume || 0)),
          source,
          now
        );
        saved++;
      }
    });
    tx();
    return saved;
  }

  /**
   * Read persisted real bars in strict chronological ascending order.
   */
  public getPersistedBars(symbol: string, timeframe = '1D', limit = 400): Bar[] {
    const cleanSym = normalizeSymbol(symbol);
    if (!cleanSym) return [];
    const safeLimit = Math.max(1, Math.min(2000, Math.round(limit)));
    try {
      const rows = db
        .prepare(
          `SELECT timestamp, open, high, low, close, volume, source
           FROM market_bars
           WHERE symbol = ? AND timeframe = ? AND is_simulated = 0 AND source != 'demo_sim'
           ORDER BY timestamp DESC
           LIMIT ?`
        )
        .all(cleanSym, timeframe, safeLimit) as Array<{
        timestamp: string;
        open: number;
        high: number;
        low: number;
        close: number;
        volume: number;
        source: string;
      }>;
      return rows.reverse().map((r) => ({
        timestamp: r.timestamp,
        open: Number(r.open),
        high: Number(r.high),
        low: Number(r.low),
        close: Number(r.close),
        volume: Number(r.volume),
        source: r.source,
        isSimulated: false,
      }));
    } catch {
      return [];
    }
  }

  public getStoredRealBarsBatch(symbols: string[], timeframe = '1D', limit = 400): Record<string, Bar[]> {
    const out: Record<string, Bar[]> = {};
    for (const raw of symbols) {
      const cleanSym = normalizeSymbol(raw);
      if (!cleanSym) continue;
      const bars = this.getPersistedBars(cleanSym, timeframe, limit);
      if (bars.length > 0) {
        out[cleanSym] = bars;
      }
    }
    return out;
  }

  private getPersistedFetchedAtMs(symbol: string, timeframe = '1D'): number {
    const cleanSym = normalizeSymbol(symbol);
    if (!cleanSym) return 0;
    try {
      const row = db
        .prepare(
          `SELECT MAX(fetched_at) as lastFetch
           FROM market_bars
           WHERE symbol = ? AND timeframe = ? AND is_simulated = 0 AND source != 'demo_sim'`
        )
        .get(cleanSym, timeframe) as { lastFetch: string | null } | undefined;
      if (!row?.lastFetch) return 0;
      const parsed = Date.parse(row.lastFetch);
      return Number.isFinite(parsed) ? parsed : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Prioritises symbol queue: 1) Open positions, 2) Watchlist symbols, 3) Scanner universe.
   */
  public prioritizeSymbols(symbols: string[]): Array<{ symbol: string; priority: 1 | 2 | 3 }> {
    const posSet = new Set<string>();
    const wlSet = new Set<string>();
    try {
      const posRows = db.prepare(`SELECT DISTINCT symbol FROM positions WHERE account_id = 'paper_primary'`).all() as Array<{ symbol: string }>;
      for (const r of posRows) {
        const s = normalizeSymbol(r.symbol);
        if (s) posSet.add(s);
      }
      const wlRows = db.prepare(`SELECT DISTINCT symbol FROM watchlist_items`).all() as Array<{ symbol: string }>;
      for (const r of wlRows) {
        const s = normalizeSymbol(r.symbol);
        if (s) wlSet.add(s);
      }
    } catch {
      // Isolated DB fallback
    }

    const unique: string[] = [];
    const seen = new Set<string>();
    for (const raw of symbols) {
      const s = normalizeSymbol(raw);
      if (s && !seen.has(s)) {
        seen.add(s);
        unique.push(s);
      }
    }

    return unique
      .map((symbol, idx) => ({
        symbol,
        idx,
        priority: (posSet.has(symbol) ? 1 : wlSet.has(symbol) ? 2 : 3) as 1 | 2 | 3,
      }))
      .sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.idx - b.idx))
      .map(({ symbol, priority }) => ({ symbol, priority }));
  }

  /**
   * Data-quality gate for training & model updates: checks whether stored REAL bars meet minBarsRequired per symbol.
   */
  public getRealDataReadiness(
    symbols: string[] = ['SPY', 'NVDA', 'AAPL', 'MSFT'],
    timeframe = '1D',
    minBarsRequired = DEFAULT_MIN_REAL_BARS
  ): RealDataReadiness {
    const liveEnabled = this.isLiveEnabled();
    const minReq = Math.max(1, Math.round(minBarsRequired));
    const prioritized = this.prioritizeSymbols(symbols.length > 0 ? symbols : ['SPY', 'NVDA', 'AAPL']);

    const perSymbol: SymbolReadiness[] = prioritized.map(({ symbol, priority }) => {
      let count = 0;
      let earliest: string | null = null;
      let latest: string | null = null;
      let fetchedAt: string | null = null;
      try {
        const row = db
          .prepare(
            `SELECT COUNT(*) as c, MIN(timestamp) as minTs, MAX(timestamp) as maxTs, MAX(fetched_at) as lastFetch
             FROM market_bars
             WHERE symbol = ? AND timeframe = ? AND is_simulated = 0 AND source != 'demo_sim'`
          )
          .get(symbol, timeframe) as any;
        count = Number(row?.c || 0);
        earliest = row?.minTs || null;
        latest = row?.maxTs || null;
        fetchedAt = row?.lastFetch || null;
      } catch {
        count = 0;
      }
      return {
        symbol,
        timeframe,
        barsCount: count,
        minBarsRequired: minReq,
        ready: liveEnabled && count >= minReq,
        earliestTimestamp: earliest,
        latestTimestamp: latest,
        lastFetchedAt: fetchedAt,
        priority,
      };
    });

    const symbolsReady = perSymbol.filter((s) => s.ready).length;
    const symbolsTotal = perSymbol.length;
    const allReady = liveEnabled && symbolsTotal > 0 && symbolsReady === symbolsTotal;

    let reason = 'Live market bars verified for training.';
    if (!liveEnabled) {
      reason = 'Training paused: no live data (Massive API not configured; demo_sim bars are blocked from training).';
    } else if (!allReady) {
      const lacking = perSymbol
        .filter((s) => !s.ready)
        .map((s) => `${s.symbol}: ${s.barsCount}/${minReq}`)
        .join(', ');
      reason = `Training paused: no live data (${lacking} real ${timeframe} bars stored).`;
    }

    return {
      ready: allReady,
      paused: !allReady,
      reason,
      isLiveEnabled: liveEnabled,
      minBarsRequired: minReq,
      timeframe,
      symbolsReady,
      symbolsTotal,
      perSymbol,
    };
  }

  public async recordAndCheckIntegrity(
    symbol: string,
    provider: string,
    bars: Bar[],
    isSimulated: boolean,
    options?: { referenceNow?: string; maxStaleHours?: number; timeframe?: string }
  ) {
    const tf = options?.timeframe || '1D';
    // Equities do not print weekend/3-day-holiday bars; allow 108h on 1D equities, 48h on 24/7 crypto
    const defaultMaxStale = tf === '1D' ? (symbol.includes('-USD') ? 48.0 : 108.0) : 24.0;
    const validation = await pythonEngine.call('validate_bars', {
      symbol,
      bars,
      timeframe: tf,
      isSimulated,
      referenceNow: options?.referenceNow,
      maxStaleHours: options?.maxStaleHours ?? defaultMaxStale,
    });

    this.lastIntegrityState = validation.state;
    const actionTaken = validation.criticalFailure ? 'BLOCK_NEW_ENTRIES' : 'ALLOW';

    if (validation.state !== 'HEALTHY') {
      db.prepare(`
        INSERT INTO data_quality_events (id, symbol, provider, state, quality_score, issues_json, bars_checked, is_simulated, action_taken, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        symbol,
        provider,
        validation.state,
        validation.qualityScore,
        JSON.stringify(validation.issues || []),
        validation.barsChecked || 0,
        isSimulated ? 1 : 0,
        actionTaken,
        new Date().toISOString()
      );
    }

    if (validation.criticalFailure) {
      const cat = validation.state === 'STALE' ? 'DATA_STALE' : 'DATA_MISMATCH';
      const detailMsg = `${symbol} (${provider}) data check returned ${validation.state} (score ${validation.qualityScore}/100): ${(validation.issues || []).map((i: any) => i.code).join(', ')}`;
      recordRiskEventV2({
        severity: 'CRITICAL',
        category: cat,
        ruleName: 'DATA_INTEGRITY_GATE',
        symbol,
        triggeringValue: validation.qualityScore,
        threshold: 60,
        actionTaken: 'NEW_ENTRIES_BLOCKED',
        details: detailMsg,
        responseLevel: 'RESTRICTED',
      });
      setSystemResponseState({
        responseLevel: 'RESTRICTED',
        newEntriesBlocked: true,
        blockReason: detailMsg,
        actor: 'data_integrity',
      });
    } else if (!isSimulated) {
      try {
        const ctrl = getSystemControlState();
        if (
          ctrl.newEntriesBlocked &&
          ctrl.responseLevel === 'RESTRICTED' &&
          (ctrl.blockReason.includes('data check returned') ||
            ctrl.blockReason.includes('DATA_STALE') ||
            ctrl.blockReason.includes('DATA_MISMATCH'))
        ) {
          setSystemResponseState({
            responseLevel: 'NORMAL',
            newEntriesBlocked: false,
            blockReason: '',
            actor: 'data_integrity_recovery',
          });
          db.prepare(
            `UPDATE risk_events
             SET resolution_state = 'RESOLVED', resolved_at = ?
             WHERE category IN ('DATA_STALE', 'DATA_MISMATCH') AND COALESCE(resolution_state, 'OPEN') = 'OPEN'`
          ).run(new Date().toISOString());
          addSystemLog(
            'INFO',
            'MassiveDataProvider',
            `Live feed integrity restored via ${symbol}`,
            'Cleared temporary DATA_INTEGRITY_GATE restriction after valid live OHLCV verification.'
          );
        }
      } catch {
        // Non-blocking in isolated DB tests
      }
    }

    return validation;
  }

  public async fetchMassiveAggs(symbol: string, days = 260, timeframe = '1D'): Promise<Bar[] | null> {
    const cleanInput = normalizeSymbol(symbol);
    if (!cleanInput) return null;

    const cfg = this.getMassiveConfig();
    if (!cfg.enabled) return null;

    const minRefreshMs = getMinRefreshMsForTimeframe(timeframe);
    const normDays = Math.min(400, Math.max(60, days));
    const cacheKey = `massive:aggs:${cleanInput}:${timeframe}`;
    const now = Date.now();

    // 1. Check in-memory cache first
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > now && cached.data.length >= Math.min(normDays, 180)) {
      this.cacheHits++;
      return cached.data;
    }

    // 2. Check persisted SQLite bars + per-symbol minimum refresh interval
    const persisted = this.getPersistedBars(cleanInput, timeframe, 500);
    const lastRefreshAt = this.lastRefreshByKey.get(cacheKey) || this.getPersistedFetchedAtMs(cleanInput, timeframe);
    if (lastRefreshAt > 0) this.lastRefreshByKey.set(cacheKey, lastRefreshAt);
    if (persisted.length >= Math.min(normDays, 180) && now - lastRefreshAt < minRefreshMs) {
      this.cacheHits++;
      this.cache.set(cacheKey, {
        data: persisted,
        expiresAt: lastRefreshAt + minRefreshMs,
        staleUntil: now + STALE_BAR_FALLBACK_TTL_MS,
        source: 'massive_db',
        fetchedAt: new Date(lastRefreshAt || now).toISOString(),
      });
      return persisted;
    }

    // 3. Respect exponential backoff cooldown cleanly using cached or persisted bars
    if (this.backoffUntil > now) {
      if (cached && cached.staleUntil > now) {
        this.cacheHits++;
        return cached.data;
      }
      if (persisted.length > 0) {
        this.cacheHits++;
        return persisted;
      }
      return null;
    }

    // 4. Deduplicate concurrent in-flight requests for the same ticker+timeframe
    const existingInflight = this.inflight.get(cacheKey);
    if (existingInflight) {
      return existingInflight;
    }

    const reqPromise = (async (): Promise<Bar[] | null> => {
      try {
        const tfSpec = mapTimeframeToMassive(timeframe);
        const to = new Date().toISOString().slice(0, 10);
        // Incremental backfill: if we already have >= 250 real bars, only fetch recent delta window!
        const hasFullHistory = persisted.length >= 250;
        let from: string;
        let fetchLimit: number;
        if (hasFullHistory) {
          const latestTs = persisted[persisted.length - 1].timestamp.slice(0, 10);
          const latestMs = Date.parse(latestTs) || Date.now() - 10 * 86400000;
          from = new Date(latestMs - 5 * 86400000).toISOString().slice(0, 10);
          fetchLimit = timeframe === '1D' ? 30 : 250;
        } else {
          fetchLimit = Math.min(500, Math.max(normDays, 280));
          const calendarLookback = cleanInput.includes('-USD') ? fetchLimit + 20 : Math.round(fetchLimit * 1.65);
          from = new Date(Date.now() - calendarLookback * 86400000).toISOString().slice(0, 10);
        }

        const ticker = cleanInput.includes('-USD') ? `X:${cleanInput.replace('-USD', 'USD')}` : cleanInput;
        const url = `${cfg.baseUrl}/v2/aggs/ticker/${encodeURIComponent(ticker)}/range/${tfSpec.multiplier}/${tfSpec.timespan}/${from}/${to}?adjusted=true&sort=desc&limit=${fetchLimit}`;
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${cfg.apiKey}` },
          signal: AbortSignal.timeout(8000),
        });
        const rl = res.headers.get('x-ratelimit-remaining');
        if (rl !== null && Number.isFinite(Number(rl))) {
          this.rateLimitRemaining = Math.max(0, Number(rl));
        }

        if (res.status === 429) {
          this.backoffStreak += 1;
          const retryAfterSec = Number(res.headers.get('retry-after') || '0');
          const waitMs = computeBackoffWithJitterMs(this.backoffStreak, Number.isFinite(retryAfterSec) ? retryAfterSec : null);
          this.backoffUntil = Date.now() + waitMs;
          this.rateLimitRemaining = 0;
          this.lastError = `Massive rate-limited (HTTP 429, streak ${this.backoffStreak}) — cooling down ${Math.round(waitMs / 1000)}s`;
          if (Date.now() - this.lastRateLimitEventAt > 90_000) {
            this.lastRateLimitEventAt = Date.now();
            addSystemLog(
              'WARN',
              'MassiveDataProvider',
              `Rate limit reached (HTTP 429); backing off ${Math.round(waitMs / 1000)}s and shrinking default universe`,
              cleanInput
            );
            db.prepare(`UPDATE broker_connections SET last_checked_at = ?, last_error = ? WHERE provider = 'massive'`)
              .run(new Date().toISOString(), this.lastError);
          }
          if (cached && cached.staleUntil > Date.now()) return cached.data;
          return persisted.length > 0 ? persisted : null;
        }

        if (!res.ok) {
          throw new Error(`Massive HTTP ${res.status}`);
        }

        const json: any = await res.json();
        const rawResults = Array.isArray(json.results) ? json.results : [];
        if (rawResults.length === 0 && persisted.length >= 20) {
          this.backoffStreak = 0;
          this.lastRefreshByKey.set(cacheKey, Date.now());
          return persisted;
        }
        if (rawResults.length < 20 && !hasFullHistory) return persisted.length >= 20 ? persisted : null;

        const fetchedBars: Bar[] = rawResults
          .map((r: any) => ({
            timestamp: timeframe === '1D' ? new Date(r.t).toISOString().slice(0, 10) : new Date(r.t).toISOString(),
            open: Number(r.o),
            high: Number(r.h),
            low: Number(r.l),
            close: Number(r.c),
            volume: Number(r.v),
            source: 'massive',
            isSimulated: false,
          }))
          .sort((a: Bar, b: Bar) => a.timestamp.localeCompare(b.timestamp));

        // Merge with persisted history before validating continuity
        const mergedMap = new Map<string, Bar>();
        for (const b of persisted) mergedMap.set(b.timestamp, b);
        for (const b of fetchedBars) mergedMap.set(b.timestamp, b);
        const mergedBars = Array.from(mergedMap.values())
          .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
          .slice(-500);

        const integrity = await this.recordAndCheckIntegrity(cleanInput, 'massive', mergedBars, false, { timeframe });
        if (integrity.criticalFailure) {
          addSystemLog('ERROR', 'MassiveDataProvider', `Rejected corrupted/stale live bars for ${cleanInput}`, integrity.state);
          return null;
        }

        // Persist ONLY validated real bars into SQLite `market_bars`
        this.persistRealBars(cleanInput, timeframe, fetchedBars, 'massive');

        const fetchedIso = new Date().toISOString();
        const fetchTs = Date.now();
        this.backoffStreak = 0;
        this.lastRefreshByKey.set(cacheKey, fetchTs);
        this.cache.set(cacheKey, {
          data: mergedBars,
          expiresAt: fetchTs + minRefreshMs,
          staleUntil: fetchTs + STALE_BAR_FALLBACK_TTL_MS,
          source: 'massive',
          fetchedAt: fetchedIso,
        });
        this.lastUpdate = fetchedIso;
        this.lastError = null;
        db.prepare(`UPDATE broker_connections SET status = 'connected', enabled = 1, last_checked_at = ?, last_error = NULL WHERE provider = 'massive'`).run(fetchedIso);
        return mergedBars;
      } catch (err: any) {
        this.errorCount++;
        this.backoffStreak += 1;
        this.backoffUntil = Date.now() + computeBackoffWithJitterMs(this.backoffStreak, null);
        this.lastError = err.message || 'Massive fetch failed';
        addSystemLog('WARN', 'MassiveDataProvider', `Live feed error for ${cleanInput}`, this.lastError || '');
        db.prepare(`UPDATE broker_connections SET last_checked_at = ?, last_error = ? WHERE provider = 'massive'`).run(new Date().toISOString(), this.lastError);
        recordRiskEventV2({
          severity: 'WARNING',
          category: 'API_FAILURE',
          ruleName: 'MARKET_DATA_API_OUTAGE',
          symbol: cleanInput,
          actionTaken: 'FAILOVER_CHECK',
          details: `Massive API failure on ${cleanInput}: ${this.lastError}`,
          responseLevel: 'CAUTION',
        });
        if (cached && cached.staleUntil > Date.now()) return cached.data;
        return persisted.length > 0 ? persisted : null;
      } finally {
        this.inflight.delete(cacheKey);
      }
    })();

    this.inflight.set(cacheKey, reqPromise);
    return reqPromise;
  }

  public async fetchBatchBars(
    symbols: string[],
    days = 260,
    concurrency = 2,
    timeframe = '1D'
  ): Promise<Record<string, Bar[]>> {
    if (!this.isLiveEnabled()) return {};
    const prioritized = this.prioritizeSymbols(symbols).slice(0, this.isRateLimitTight() ? 6 : 12);
    const out: Record<string, Bar[]> = {};
    const step = Math.max(1, Math.min(2, concurrency));
    const minRefreshMs = getMinRefreshMsForTimeframe(timeframe);

    const toFetch: string[] = [];
    const now = Date.now();
    for (const { symbol: sym } of prioritized) {
      const cacheKey = `massive:aggs:${sym}:${timeframe}`;
      const cached = this.cache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        this.cacheHits++;
        out[sym] = cached.data;
        continue;
      }

      const persisted = this.getPersistedBars(sym, timeframe, 500);
      const lastRefreshAt = this.lastRefreshByKey.get(cacheKey) || this.getPersistedFetchedAtMs(sym, timeframe);
      if (lastRefreshAt > 0) this.lastRefreshByKey.set(cacheKey, lastRefreshAt);
      if (persisted.length >= Math.min(days, 250) && now - lastRefreshAt < minRefreshMs) {
        this.cacheHits++;
        out[sym] = persisted;
      } else if (this.backoffUntil > now) {
        if (cached && cached.staleUntil > now) {
          this.cacheHits++;
          out[sym] = cached.data;
        } else if (persisted.length > 0) {
          this.cacheHits++;
          out[sym] = persisted;
        }
      } else {
        toFetch.push(sym);
      }
    }

    if (this.backoffUntil > Date.now() || toFetch.length === 0) {
      return out;
    }

    // Prioritize open positions & watchlists first; smaller batch when rate-limit is tight
    const maxCalls = this.isRateLimitTight() ? 2 : 4;
    const batchTargets = toFetch.slice(0, maxCalls);
    for (let i = 0; i < batchTargets.length; i += step) {
      if (this.backoffUntil > Date.now() || this.rateLimitRemaining <= 0) break;
      const chunk = batchTargets.slice(i, i + step);
      const settled = await Promise.all(
        chunk.map(async (sym) => {
          const bars = await this.fetchMassiveAggs(sym, days, timeframe);
          return [sym, bars] as const;
        })
      );
      for (const [sym, bars] of settled) {
        if (bars && bars.length > 0) {
          out[sym] = bars;
        }
      }
    }
    return out;
  }

  public async fetchMassiveNews(symbol?: string, forceRefresh = false) {
    const cfg = this.getMassiveConfig();
    if (!cfg.enabled) return null;
    const cleanSym = symbol ? normalizeSymbol(symbol) : null;
    const cacheKey = cleanSym || '__ALL__';
    const now = Date.now();
    const cached = this.newsCache.get(cacheKey);
    if (!forceRefresh && cached && cached.expiresAt > now) {
      this.cacheHits++;
      return cached.data;
    }
    if (this.backoffUntil > now) {
      return cached ? cached.data : null;
    }
    try {
      const qs = cleanSym ? `ticker=${encodeURIComponent(cleanSym)}&limit=10` : 'limit=12';
      const url = `${cfg.baseUrl}/v2/reference/news?${qs}`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${cfg.apiKey}` },
        signal: AbortSignal.timeout(6000),
      });
      if (res.status === 429) {
        this.backoffStreak += 1;
        const retryAfterSec = Number(res.headers.get('retry-after') || '0');
        const waitMs = computeBackoffWithJitterMs(this.backoffStreak, Number.isFinite(retryAfterSec) ? retryAfterSec : null);
        this.backoffUntil = Date.now() + waitMs;
        this.rateLimitRemaining = 0;
        this.lastError = `Massive API rate-limited (HTTP 429). Serving cached news during cooldown.`;
        return cached ? cached.data : null;
      }
      if (!res.ok) throw new Error(`Massive News HTTP ${res.status}`);
      const json: any = await res.json();
      const mapped = Array.isArray(json.results)
        ? json.results.map((n: any) => ({
            id: String(n.id || `${Date.now()}_${Math.random()}`),
            headline: String(n.title || ''),
            summary: String(n.description || n.title || ''),
            source: String(n.publisher?.name || 'Massive Wire'),
            url: sanitizeExternalHref(n.article_url),
            symbols: Array.isArray(n.tickers) ? n.tickers.map((t: any) => String(t).toUpperCase()) : [],
            sentiment: 'Neutral',
            isSimulated: false,
            publishedAt: n.published_utc || new Date().toISOString(),
          }))
        : null;
      if (mapped) {
        this.backoffStreak = 0;
        this.newsCache.set(cacheKey, { data: mapped, expiresAt: Date.now() + 5 * 60_000 });
        this.lastUpdate = new Date().toISOString();
      }
      return mapped;
    } catch (err: any) {
      this.errorCount++;
      this.lastError = err.message;
      return cached ? cached.data : null;
    }
  }

  public async scanMarketWithBars(
    filters: Record<string, any> = {},
    extraSymbols: string[] = []
  ): Promise<{ scanResult: any; externalBars?: Record<string, Bar[]> }> {
    let externalBars: Record<string, Bar[]> | undefined;
    if (this.isLiveEnabled()) {
      const targets = Array.from(new Set([...extraSymbols, ...this.getActiveScanUniverse()]));
      const searchSym = normalizeSymbol(filters?.search);
      if (searchSym && !targets.includes(searchSym)) {
        targets.unshift(searchSym);
      }
      const batch = await this.fetchBatchBars(targets, 260);
      if (Object.keys(batch).length > 0) {
        externalBars = batch;
      }
    }

    const scanResult = await pythonEngine.call('scan', {
      filters,
      externalBars,
      tickOffset: this.tickCounter * 0.35,
    });
    this.lastUpdate = new Date().toISOString();
    return { scanResult, externalBars };
  }

  public async scanMarket(filters: Record<string, any> = {}) {
    const { scanResult } = await this.scanMarketWithBars(filters);
    return scanResult;
  }

  public async getAssetDetail(symbol: string, timeframe = '1D', days = 180) {
    const cleanSym = normalizeSymbol(symbol) || 'SPY';
    const extBars = await this.fetchBatchBars([cleanSym, 'SPY'], Math.max(260, days), 2, timeframe);
    const strategies = db
      .prepare(`SELECT id, key, name, timeframe, parameters_json, risk_rules_json, enabled FROM strategies`)
      .all()
      .map((s: any) => ({
        id: s.id,
        key: s.key,
        name: s.name,
        timeframe: s.timeframe,
        parameters: JSON.parse(s.parameters_json),
        riskRules: JSON.parse(s.risk_rules_json),
        enabled: Boolean(s.enabled),
      }));

    return pythonEngine.call('asset_detail', {
      symbol: cleanSym,
      timeframe,
      days,
      externalBars: extBars,
      strategies,
    });
  }

  public async testMassiveConnection(apiKey?: string, baseUrl?: string) {
    const cfg = this.getMassiveConfig();
    const key = cleanSecret(apiKey) || cfg.apiKey || '';
    const rawBase = baseUrl || cfg.baseUrl;
    const validBase = validateMassiveRestUrl(rawBase);
    if (!validBase.ok) {
      return { ok: false, status: 'blocked', message: `Security check blocked Massive URL: ${validBase.error}` };
    }
    if (!key) {
      return { ok: false, status: 'demo_fallback', message: 'No Massive API key configured. Running in Demo Simulated mode.' };
    }
    try {
      const res = await fetch(`${validBase.url}/v1/marketstatus/now`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        const msg = `Massive API returned HTTP ${res.status}`;
        this.lastError = msg;
        db.prepare(`UPDATE broker_connections SET status = 'error', last_checked_at = ?, last_error = ? WHERE provider = 'massive'`)
          .run(new Date().toISOString(), msg);
        return { ok: false, status: 'error', message: msg };
      }
      const data = await res.json();
      const now = new Date().toISOString();
      this.lastError = null;
      this.backoffUntil = 0;
      this.backoffStreak = 0;
      this.rateLimitRemaining = Math.max(this.rateLimitRemaining, 5);
      this.lastUpdate = now;
      db.prepare(`UPDATE broker_connections SET status = 'connected', enabled = 1, last_checked_at = ?, last_error = NULL WHERE provider = 'massive'`)
        .run(now);
      return { ok: true, status: 'connected', message: 'Connected to Massive Market Data API', marketStatus: data };
    } catch (err: any) {
      const msg = err.message || 'Connection failed';
      this.lastError = msg;
      db.prepare(`UPDATE broker_connections SET status = 'error', last_checked_at = ?, last_error = ? WHERE provider = 'massive'`)
        .run(new Date().toISOString(), msg);
      return { ok: false, status: 'error', message: msg };
    }
  }

  public getCachedSymbolsCount(): number {
    return this.cache.size;
  }
}

export const marketData = new MarketDataService();
