import { randomUUID } from 'crypto';
import { db, decryptSecret, addSystemLog } from '../db';
import { pythonEngine } from '../pythonBridge';
import { recordRiskEventV2, setSystemResponseState } from '../recovery';
import { normalizeSymbol, sanitizeExternalHref, validateMassiveRestUrl, validateMassiveWsUrl } from '../security';

export interface Bar {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MarketDataStatus {
  provider: string;
  mode: 'live_api' | 'demo_simulated';
  connected: boolean;
  lastUpdate: string | null;
  rateLimitRemaining: number;
  rateLimitMax: number;
  cacheHits: number;
  errorCount: number;
  lastError: string | null;
  integrityState: 'HEALTHY' | 'WARNING' | 'DEGRADED' | 'INVALID' | 'STALE';
}

const CORE_LIVE_SCAN_SYMBOLS = ['SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'AMZN', 'META', 'TSLA', 'BTC-USD', 'ETH-USD'];
const DAILY_BAR_CACHE_TTL_MS = 10 * 60_000; // 10 min cache for daily historical bars
const STALE_BAR_FALLBACK_TTL_MS = 60 * 60_000; // 60 min fallback during 429 cooldowns

function cleanSecret(val?: string | null): string {
  if (!val) return '';
  return val.trim().replace(/^["']|["']$/g, '').trim();
}

class MarketDataService {
  private cache = new Map<string, { data: Bar[]; expiresAt: number; staleUntil: number; source: string; fetchedAt: string }>();
  private newsCache = new Map<string, { data: any[]; expiresAt: number }>();
  private inflight = new Map<string, Promise<Bar[] | null>>();
  private cacheHits = 0;
  private errorCount = 0;
  private lastError: string | null = null;
  private lastUpdate: string | null = null;
  private rateLimitRemaining = 120;
  private rateLimitMax = 120;
  private backoffUntil = 0;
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

  public getStatus(): MarketDataStatus {
    const cfg = this.getMassiveConfig();
    return {
      provider: cfg.enabled ? 'Massive Market Data' : 'Demo Simulated Universe',
      mode: cfg.enabled ? 'live_api' : 'demo_simulated',
      connected: true,
      lastUpdate: this.lastUpdate || new Date().toISOString(),
      rateLimitRemaining: this.rateLimitRemaining,
      rateLimitMax: this.rateLimitMax,
      cacheHits: this.cacheHits,
      errorCount: this.errorCount,
      lastError: this.lastError,
      integrityState: this.lastIntegrityState,
    };
  }

  public advanceDemoTick() {
    this.tickCounter = (this.tickCounter + 1) % 24;
    return this.tickCounter;
  }

  public async recordAndCheckIntegrity(
    symbol: string,
    provider: string,
    bars: Bar[],
    isSimulated: boolean,
    options?: { referenceNow?: string; maxStaleHours?: number }
  ) {
    const validation = await pythonEngine.call('validate_bars', {
      symbol,
      bars,
      timeframe: '1D',
      isSimulated,
      referenceNow: options?.referenceNow,
      maxStaleHours: options?.maxStaleHours ?? 96.0,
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
    }

    return validation;
  }

  public async fetchMassiveAggs(symbol: string, days = 180): Promise<Bar[] | null> {
    const cleanInput = normalizeSymbol(symbol);
    if (!cleanInput) return null;

    const cfg = this.getMassiveConfig();
    if (!cfg.enabled) return null;

    const normDays = Math.min(365, Math.max(60, days));
    // Share a single daily cache key per symbol using >= 280 bars so 140/180/260 requests all hit cache
    const cacheKey = `massive:aggs:${cleanInput}`;
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > now && cached.data.length >= Math.min(normDays, 180)) {
      this.cacheHits++;
      return cached.data;
    }

    // Respect 429 rate-limit cooldown without hammering Massive or spamming risk events
    if (this.backoffUntil > now) {
      if (cached && cached.staleUntil > now) {
        this.cacheHits++;
        return cached.data;
      }
      return null;
    }

    // Deduplicate concurrent requests for the same ticker
    const existingInflight = this.inflight.get(cacheKey);
    if (existingInflight) {
      return existingInflight;
    }

    const reqPromise = (async (): Promise<Bar[] | null> => {
      try {
        const fetchLimit = Math.min(500, Math.max(normDays, 280));
        const to = new Date().toISOString().slice(0, 10);
        const calendarLookback = cleanInput.includes('-USD') ? fetchLimit + 14 : Math.round(fetchLimit * 1.6);
        const from = new Date(Date.now() - calendarLookback * 86400000).toISOString().slice(0, 10);
        const ticker = cleanInput.includes('-USD') ? `X:${cleanInput.replace('-USD', 'USD')}` : cleanInput;
        // CRITICAL: sort=desc ensures we ALWAYS get the most recent bars (avoiding truncating 24/7 crypto!)
        const url = `${cfg.baseUrl}/v2/aggs/ticker/${encodeURIComponent(ticker)}/range/1/day/${from}/${to}?adjusted=true&sort=desc&limit=${fetchLimit}`;
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${cfg.apiKey}` },
          signal: AbortSignal.timeout(8000),
        });
        const rl = res.headers.get('x-ratelimit-remaining');
        if (rl !== null && Number.isFinite(Number(rl))) {
          this.rateLimitRemaining = Math.max(0, Number(rl));
        }
        if (res.status === 429) {
          const retryAfterSec = Number(res.headers.get('retry-after') || '65');
          const waitMs = Math.min(180_000, Math.max(30_000, (Number.isFinite(retryAfterSec) ? retryAfterSec : 65) * 1000));
          this.backoffUntil = Date.now() + waitMs;
          this.rateLimitRemaining = 0;
          this.lastError = `Massive rate-limited (HTTP 429) — cooling down ${Math.round(waitMs / 1000)}s`;
          if (Date.now() - this.lastRateLimitEventAt > 120_000) {
            this.lastRateLimitEventAt = Date.now();
            addSystemLog('WARN', 'MassiveDataProvider', `Rate limit reached (HTTP 429); serving cached bars during ${Math.round(waitMs / 1000)}s cooldown`, cleanInput);
            db.prepare(`UPDATE broker_connections SET last_checked_at = ?, last_error = ? WHERE provider = 'massive'`)
              .run(new Date().toISOString(), this.lastError);
          }
          return cached && cached.staleUntil > Date.now() ? cached.data : null;
        }
        if (!res.ok) {
          throw new Error(`Massive HTTP ${res.status}`);
        }
        const json: any = await res.json();
        const rawResults = Array.isArray(json.results) ? json.results : [];
        if (rawResults.length < 20) return null;
        // Reverse descending results back to strict chronological ascending order
        const bars: Bar[] = rawResults
          .map((r: any) => ({
            timestamp: new Date(r.t).toISOString().slice(0, 10),
            open: Number(r.o),
            high: Number(r.h),
            low: Number(r.l),
            close: Number(r.c),
            volume: Number(r.v),
          }))
          .sort((a: Bar, b: Bar) => a.timestamp.localeCompare(b.timestamp));

        // Mandatory V2 structural & staleness integrity check before trusting live feed
        const integrity = await this.recordAndCheckIntegrity(cleanInput, 'massive', bars, false);
        if (integrity.criticalFailure) {
          addSystemLog('ERROR', 'MassiveDataProvider', `Rejected corrupted/stale live bars for ${cleanInput}`, integrity.state);
          return null;
        }

        const fetchedIso = new Date().toISOString();
        this.cache.set(cacheKey, {
          data: bars,
          expiresAt: Date.now() + DAILY_BAR_CACHE_TTL_MS,
          staleUntil: Date.now() + STALE_BAR_FALLBACK_TTL_MS,
          source: 'massive',
          fetchedAt: fetchedIso,
        });
        this.lastUpdate = fetchedIso;
        this.lastError = null;
        db.prepare(`UPDATE broker_connections SET status = 'connected', enabled = 1, last_checked_at = ?, last_error = NULL WHERE provider = 'massive'`).run(fetchedIso);
        return bars;
      } catch (err: any) {
        this.errorCount++;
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
        return cached && cached.staleUntil > Date.now() ? cached.data : null;
      } finally {
        this.inflight.delete(cacheKey);
      }
    })();

    this.inflight.set(cacheKey, reqPromise);
    return reqPromise;
  }

  public async fetchBatchBars(symbols: string[], days = 260, concurrency = 2): Promise<Record<string, Bar[]>> {
    if (!this.isLiveEnabled()) return {};
    const unique = [...new Set(symbols.map((s) => normalizeSymbol(s)).filter((s): s is string => Boolean(s)))].slice(0, 12);
    const out: Record<string, Bar[]> = {};
    const step = Math.max(1, Math.min(2, concurrency));

    // Serve fresh/stale cached symbols first without touching rate limit
    const toFetch: string[] = [];
    const now = Date.now();
    for (const sym of unique) {
      const cached = this.cache.get(`massive:aggs:${sym}`);
      if (cached && cached.expiresAt > now) {
        this.cacheHits++;
        out[sym] = cached.data;
      } else if (this.backoffUntil > now && cached && cached.staleUntil > now) {
        this.cacheHits++;
        out[sym] = cached.data;
      } else {
        toFetch.push(sym);
      }
    }

    if (this.backoffUntil > Date.now() || toFetch.length === 0) {
      return out;
    }

    // Cap uncached live calls per batch so free-tier keys (5 req/min) populate progressively instead of bursting into 429
    const batchTargets = toFetch.slice(0, 4);
    for (let i = 0; i < batchTargets.length; i += step) {
      if (this.backoffUntil > Date.now() || this.rateLimitRemaining <= 0) break;
      const chunk = batchTargets.slice(i, i + step);
      const settled = await Promise.all(
        chunk.map(async (sym) => {
          const bars = await this.fetchMassiveAggs(sym, days);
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
        const retryAfterSec = Number(res.headers.get('retry-after') || '65');
        const waitMs = Math.max(30_000, Math.min(180_000, (Number.isFinite(retryAfterSec) ? retryAfterSec : 65) * 1000));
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

  public async scanMarket(filters: Record<string, any> = {}) {
    let externalBars: Record<string, Bar[]> | undefined;
    if (this.isLiveEnabled()) {
      const targets = [...CORE_LIVE_SCAN_SYMBOLS];
      const searchSym = normalizeSymbol(filters?.search);
      if (searchSym && !targets.includes(searchSym)) {
        targets.push(searchSym);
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
    return scanResult;
  }

  public async getAssetDetail(symbol: string, timeframe = '1D', days = 180) {
    const cleanSym = normalizeSymbol(symbol) || 'SPY';
    const extBars = await this.fetchBatchBars([cleanSym, 'SPY'], Math.max(260, days), 2);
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

