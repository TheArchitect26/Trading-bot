import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import { randomUUID } from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';

import {
  db,
  initSchema,
  seedInitialData,
  getPaperAccountSummary,
  executePaperOrderTx,
  getSetting,
  setSetting,
  encryptSecret,
  addSystemLog,
  addAuditLog,
} from './server/db';
import { pythonEngine } from './server/pythonBridge';
import { marketData } from './server/providers/marketData';
import { brokerService } from './server/providers/brokers';
import { botEngine } from './server/botEngine';
import { autoTrainer } from './server/autoTrainer';
import { getMetaStatus, retrainMetaModelIfReady } from './server/metaLabeling';
import {
  generateWeeklyPerformanceReview,
  getChallengersAndEvents,
  getLearningOverview,
} from './server/learningAnalytics';
import {
  getBotStyleConfig,
  getDailyBudgetPerformance,
  isValidTradingStyle,
  resetStylePreset,
  STYLE_PRESETS,
  updateBotStyleConfig,
  type TradingStyle,
} from './server/tradingStyles';
import { setNotificationBroadcaster } from './server/providers/notifications';
import {
  AIResearchRole,
  askAiAnalyst,
  generateStructuredResearchReport,
  summarizeNewsWithAI,
} from './server/aiAnalyst';
import {
  aiBrain,
  AI_BRAIN_LABEL,
  getAiModelFallbackList,
  getConfiguredAiModel,
  isAnyAiProviderConfigured,
  isGeminiConfigured,
  isOpenRouterConfigured,
  resolveGeminiApiKey,
  resolveOpenRouterApiKey,
} from './server/aiBrain';
import { getMigrationHistory } from './server/migrations';
import {
  createVerifiedBackup,
  getSystemControlState,
  runStartupRecovery,
  setSystemResponseState,
} from './server/recovery';
import {
  checkUpcomingCatalysts,
  ensureSeededCatalysts,
  generateDeterministicBriefing,
} from './server/researchService';
import {
  normalizeSymbol,
  validateMassiveRestUrl,
  validateMassiveWsUrl,
} from './server/security';
import {
  claimOwnerPasscode,
  consumeWsTicket,
  extractBearerToken,
  getAuthStatus,
  issueWsTicket,
  revokeSessionToken,
  verifyOwnerLogin,
  verifySessionToken,
} from './server/auth';

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';
const ALLOWED_TIMEFRAMES = new Set(['1m', '5m', '15m', '30m', '1H', '4H', '1D', '1W']);
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function stripUnsafeKeys(obj: Record<string, any>): Record<string, any> {
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!UNSAFE_OBJECT_KEYS.has(k)) clean[k] = v;
  }
  return clean;
}

function clampNum(value: unknown, fallback: number, min: number, max: number, integer = false): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return integer ? Math.round(clamped) : Number(clamped.toFixed(4));
}

function sanitizeRiskConfig(current: Record<string, any>, patch: Record<string, any>): Record<string, any> {
  const merged = { ...stripUnsafeKeys(current), ...stripUnsafeKeys(patch) };
  if ('maxRiskPerTradePct' in merged) merged.maxRiskPerTradePct = clampNum(merged.maxRiskPerTradePct, 0.5, 0.05, 5.0);
  if ('maxOpenPositions' in merged) merged.maxOpenPositions = clampNum(merged.maxOpenPositions, 5, 1, 25, true);
  if ('maxDailyLossPct' in merged) merged.maxDailyLossPct = clampNum(merged.maxDailyLossPct, 2.0, 0.25, 15.0);
  if ('maxPortfolioDrawdownPct' in merged) merged.maxPortfolioDrawdownPct = clampNum(merged.maxPortfolioDrawdownPct, 5.0, 0.5, 35.0);
  if ('maxPositionSizePct' in merged) merged.maxPositionSizePct = clampNum(merged.maxPositionSizePct, 15.0, 1.0, 50.0);
  if ('maxAssetExposurePct' in merged) merged.maxAssetExposurePct = clampNum(merged.maxAssetExposurePct, 15.0, 1.0, 50.0);
  if ('maxSectorExposurePct' in merged) merged.maxSectorExposurePct = clampNum(merged.maxSectorExposurePct, 30.0, 5.0, 80.0);
  if ('maxSimultaneousOrders' in merged) merged.maxSimultaneousOrders = clampNum(merged.maxSimultaneousOrders, 3, 1, 20, true);
  if ('minCashReservePct' in merged) merged.minCashReservePct = clampNum(merged.minCashReservePct, 20.0, 5.0, 95.0);
  if ('cooldownMinutesAfterLoss' in merged) merged.cooldownMinutesAfterLoss = clampNum(merged.cooldownMinutesAfterLoss, 60, 0, 1440, true);
  if ('maxConsecutiveLosses' in merged) merged.maxConsecutiveLosses = clampNum(merged.maxConsecutiveLosses, 3, 1, 20, true);
  if ('maxVolatilityAtrPct' in merged) merged.maxVolatilityAtrPct = clampNum(merged.maxVolatilityAtrPct, 8.5, 0.5, 40.0);
  if ('maxPairwiseCorrelation' in merged) merged.maxPairwiseCorrelation = clampNum(merged.maxPairwiseCorrelation, 0.85, 0.1, 0.99);
  // Hard paper-safety invariants: leverage remains permanently disabled
  merged.noLeverage = true;
  merged.allowLeverage = false;
  return merged;
}

function getClientIp(req?: express.Request): string {
  const raw = req?.ip || req?.socket?.remoteAddress || 'unknown';
  return String(raw).replace(/^::ffff:/, '').slice(0, 64);
}

// Per-IP in-memory sliding-window rate limiter with bounded memory
const rateMap = new Map<string, { count: number; resetAt: number }>();
function checkRateLimit(key: string, maxReq = 30, windowMs = 60_000, req?: express.Request): boolean {
  const now = Date.now();
  if (rateMap.size > 500) {
    for (const [k, v] of rateMap.entries()) {
      if (v.resetAt < now) rateMap.delete(k);
    }
    if (rateMap.size > 5000) {
      const oldest = rateMap.keys().next().value;
      if (oldest) rateMap.delete(oldest);
    }
  }
  const bucketKey = req ? `${key}:${getClientIp(req)}` : key;
  const entry = rateMap.get(bucketKey);
  if (!entry || entry.resetAt < now) {
    rateMap.set(bucketKey, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= maxReq) return false;
  entry.count++;
  return true;
}

async function bootstrap() {
  initSchema();
  await seedInitialData();
  const initialRecovery = await runStartupRecovery();
  console.log(`[StartupRecovery] status=${initialRecovery.responseLevel} ok=${initialRecovery.ok}`);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '2mb' }));

  // Lightweight liveness probe for Docker, Railway, Fly.io, Render, and uptime monitors
  app.get('/healthz', (_req, res) => {
    try {
      db.prepare('SELECT 1').get();
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({
        ok: true,
        status: 'alive',
        uptimeSec: Math.round(process.uptime()),
        pythonAlive: pythonEngine.isAlive(),
        timestamp: new Date().toISOString(),
      });
    } catch {
      res.status(503).json({ ok: false, status: 'degraded', timestamp: new Date().toISOString() });
    }
  });

  // Public unauthenticated readiness probe checking DB integrity, Python worker, live data & trainer readiness
  app.get('/readyz', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    let dbIntegrity = 'error';
    let pythonOk = false;
    let pythonVersion: string | null = null;
    try {
      const check = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
      dbIntegrity = check?.[0]?.integrity_check || 'error';
    } catch {
      dbIntegrity = 'error';
    }
    try {
      const py = await pythonEngine.call<any>('health', {}, 4000);
      pythonOk = py?.status === 'ok';
      pythonVersion = py?.version || null;
    } catch {
      pythonOk = false;
    }

    const mdStatus = marketData.getStatus();
    const isLive = marketData.isLiveEnabled();
    const trainer = autoTrainer.getStatus();
    const meta = getMetaStatus();
    const probe = aiBrain.getProbeStatus();
    const control = getSystemControlState();
    const requireLiveData = String(process.env.READYZ_REQUIRE_LIVE_DATA || '').toLowerCase() === 'true';

    const coreReady = dbIntegrity === 'ok' && pythonOk;
    const liveDataReady = isLive && !trainer.paused;
    const overallReady = coreReady && (!requireLiveData || liveDataReady);

    res.status(overallReady ? 200 : 503).json({
      ok: overallReady,
      status: overallReady ? (liveDataReady ? 'ready' : 'ready_no_live_data') : 'not_ready',
      uptimeSec: Math.round(process.uptime()),
      checks: {
        databaseIntegrity: dbIntegrity,
        pythonWorker: { ok: pythonOk, alive: pythonEngine.isAlive(), version: pythonVersion },
        liveMarketData: {
          liveEnabled: isLive,
          mode: mdStatus.mode,
          provider: mdStatus.provider,
          integrityState: mdStatus.integrityState,
          dataReady: !trainer.paused,
          symbolsReady: trainer.readiness.symbolsReady,
          symbolsTotal: trainer.readiness.symbolsTotal,
          persistedBarsTotal: mdStatus.persistedBarsTotal,
        },
        trainer: { status: trainer.status, paused: trainer.paused },
        metaModel: { mode: meta.mode, liveLabelledSignals: meta.liveLabelledSignals },
        aiModelProbe: {
          ok: probe.ok,
          activeModel: probe.activeModel,
          fallbackUsed: probe.fallbackUsed,
          provider: probe.activeProvider || 'none',
          openRouterConfigured: isOpenRouterConfigured(),
          openRouterReady: aiBrain.getOpenRouterProbeStatus().ok,
        },
        systemControl: { responseLevel: control.responseLevel, newEntriesBlocked: control.newEntriesBlocked },
      },
      timestamp: new Date().toISOString(),
    });
  });

  // Security headers (kept iframe-compatible without X-Frame-Options)
  const cspHeader = [
    "default-src 'self'",
    IS_PROD ? "script-src 'self'" : "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' ws: wss:",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Content-Security-Policy', cspHeader);
    if (IS_PROD) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    if (req.path.startsWith('/api')) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
    }
    next();
  });

  // Global per-IP burst protection for all API endpoints
  app.use('/api', (req, res, next) => {
    if (!checkRateLimit('api_global', 240, 60_000, req)) {
      return res.status(429).json({ error: 'Too many requests. Please slow down and try again shortly.' });
    }
    next();
  });

  // ---------------- OWNER PASSCODE AUTHENTICATION ----------------
  app.get('/api/auth/status', (req, res) => {
    const status = getAuthStatus();
    const session = verifySessionToken(extractBearerToken(req.headers.authorization));
    res.json({ ...status, authenticated: Boolean(session) });
  });

  app.post('/api/auth/setup', (req, res) => {
    if (!checkRateLimit('auth_attempt', 8, 15 * 60_000, req)) {
      return res.status(429).json({ error: 'Too many authentication attempts. Wait 15 minutes before retrying.' });
    }
    const result = claimOwnerPasscode(req.body?.passcode);
    if (!result.ok) {
      addAuditLog('auth', 'OWNER_SETUP_REJECTED', getClientIp(req), result.error);
      return res.status(result.status).json({ error: result.error });
    }
    addAuditLog('auth', 'OWNER_SETUP_CLAIMED', getClientIp(req), 'Initial owner passcode claimed and locked');
    res.json({ ok: true, token: result.token, expiresAt: result.expiresAt, status: getAuthStatus() });
  });

  app.post('/api/auth/login', (req, res) => {
    if (!checkRateLimit('auth_attempt', 8, 15 * 60_000, req)) {
      return res.status(429).json({ error: 'Too many sign-in attempts. Wait 15 minutes before retrying.' });
    }
    const result = verifyOwnerLogin(req.body?.passcode);
    if (!result.ok) {
      addAuditLog('auth', 'OWNER_LOGIN_FAILED', getClientIp(req), `status=${result.status}`);
      return res.status(result.status).json({ error: result.error });
    }
    addAuditLog('auth', 'OWNER_LOGIN_SUCCESS', getClientIp(req), `source=${result.source}`);
    res.json({ ok: true, token: result.token, expiresAt: result.expiresAt, source: result.source });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = extractBearerToken(req.headers.authorization);
    if (token) {
      revokeSessionToken(token);
      addAuditLog('auth', 'OWNER_LOGOUT', getClientIp(req), 'Session token revoked');
    }
    res.json({ ok: true });
  });

  // Require valid owner Bearer token for every other /api/* route
  const PUBLIC_API_PATHS = new Set(['/auth/status', '/auth/setup', '/auth/login', '/auth/logout']);
  app.use('/api', (req, res, next) => {
    if (PUBLIC_API_PATHS.has(req.path)) return next();
    const session = verifySessionToken(extractBearerToken(req.headers.authorization));
    if (!session) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    (req as any).authSession = session;
    next();
  });

  app.post('/api/auth/ws-ticket', (req, res) => {
    if (!checkRateLimit('auth_ws_ticket', 30, 60_000, req)) {
      return res.status(429).json({ error: 'Too many live-stream ticket requests.' });
    }
    res.json(issueWsTicket());
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    try {
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (parsedUrl.pathname !== '/ws') {
        return;
      }
      // Enforce same-host Origin when Origin header is supplied by a browser
      const originHeader = req.headers.origin;
      if (typeof originHeader === 'string' && originHeader.trim()) {
        let originHost = '';
        try {
          originHost = new URL(originHeader).host.toLowerCase();
        } catch {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
          .split(',')[0]
          .trim()
          .toLowerCase();
        if (!expectedHost || originHost !== expectedHost) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
      }
      const ticketOk = consumeWsTicket(parsedUrl.searchParams.get('ticket'));
      const bearerOk = !ticketOk && Boolean(verifySessionToken(extractBearerToken(req.headers.authorization)));
      if (!ticketOk && !bearerOk) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } catch {
      socket.destroy();
    }
  });

  const broadcast = (event: string, payload: any) => {
    const msg = JSON.stringify({ event, payload, ts: new Date().toISOString() });
    wss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    });
  };

  botEngine.setBroadcaster(broadcast);
  aiBrain.setBroadcaster(broadcast);
  aiBrain.setOnStyleAdapted(() => botEngine.broadcastState());
  setNotificationBroadcaster((notif) => broadcast('notification:new', notif));

  wss.on('connection', (ws) => {
    ws.send(
      JSON.stringify({
        event: 'init',
        payload: {
          bot: botEngine.getState(),
          marketData: marketData.getStatus(),
          brain: aiBrain.getStatus(),
        },
      })
    );
  });

  // Helper to verify & auto-connect all configured API providers (never logs raw secrets)
  async function connectAllConfiguredProviders(source: 'boot' | 'manual' = 'manual') {
    const results: Record<string, any> = {};
    const tasks: Array<Promise<void>> = [];

    if (marketData.getMassiveConfig().apiKey) {
      tasks.push(
        marketData.testMassiveConnection().then((r) => {
          results.massive = r;
        })
      );
    } else {
      results.massive = { ok: false, status: 'demo_fallback', message: 'Not configured' };
    }

    const snapSaved = brokerService.getCreds('snaptrade');
    if (
      (process.env.SNAPTRADE_CLIENT_ID && process.env.SNAPTRADE_CONSUMER_KEY) ||
      (snapSaved.creds.clientId && snapSaved.creds.consumerKey)
    ) {
      tasks.push(
        brokerService.testSnapTrade().then((r) => {
          results.snaptrade = r;
        })
      );
    } else {
      results.snaptrade = { ok: false, status: 'not_configured', message: 'Not configured' };
    }

    tasks.push(
      aiBrain.testConnection().then((r) => {
        results.gemini = r;
      })
    );

    await Promise.allSettled(tasks);

    // Clear stale pre-fix Massive crypto lock once Massive connects cleanly
    const ctrl = getSystemControlState();
    if (
      results.massive?.ok &&
      ctrl.responseLevel === 'RESTRICTED' &&
      ctrl.newEntriesBlocked &&
      /STALE_MARKET_DATA/i.test(ctrl.blockReason)
    ) {
      setSystemResponseState({
        responseLevel: 'NORMAL',
        newEntriesBlocked: false,
        blockReason: 'Cleared prior stale-bar lock after Massive API verified healthy with latest-bar fetching.',
        actor: source === 'boot' ? 'startup_recovery' : 'user',
      });
      db.prepare(`UPDATE risk_events SET resolution_state = 'RESOLVED', resolved_at = ? WHERE category = 'DATA_STALE' AND COALESCE(resolution_state, 'OPEN') = 'OPEN'`)
        .run(new Date().toISOString());
    }

    results.notifications = {
      telegramConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim() && process.env.TELEGRAM_CHAT_ID?.trim()),
      webhookConfigured: Boolean(process.env.ALERT_WEBHOOK_URL?.trim()),
    };

    broadcast('market:update', { marketData: marketData.getStatus() });
    broadcast('brain:update', aiBrain.getStatus());
    return results;
  }

  // Auto-resume active automated paper bot across server restarts
  botEngine.resumeOnBoot();
  // Start real-data-gated AutoTrainer scheduler (pauses loudly if < 250 real bars)
  autoTrainer.startScheduler();

  // Non-blocking boot auto-connect for any configured API Secrets
  void connectAllConfiguredProviders('boot').catch((err) => {
    console.warn('[AutoConnect] Boot check warning:', err?.message || err);
  });

  // ---------------- OVERVIEW ----------------
  app.get('/api/overview', async (_req, res) => {
    try {
      const account = getPaperAccountSummary();
      const snapshots = db
        .prepare(`SELECT date, equity, cash, daily_pnl as dailyPnl, is_simulated as isSimulated FROM portfolio_snapshots WHERE account_id = 'paper_primary' ORDER BY date ASC LIMIT 60`)
        .all() as any[];

      const trades = db.prepare(`SELECT * FROM trades WHERE account_id = 'paper_primary' ORDER BY exit_date DESC`).all() as any[];
      const wins = trades.filter((t) => t.pnl > 0);
      const losses = trades.filter((t) => t.pnl <= 0);
      const winRate = trades.length ? (wins.length / trades.length) * 100 : 0;
      const avgWin = wins.length ? wins.reduce((s, t) => s + t.pnl, 0) / wins.length : 0;
      const avgLoss = losses.length ? Math.abs(losses.reduce((s, t) => s + t.pnl, 0) / losses.length) : 0;
      const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
      const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
      const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? grossWin : 0;

      const scan = await marketData.scanMarket({ sortBy: 'opportunityScore', sortDir: 'desc' });
      const topOpportunities = (scan.items || []).slice(0, 6);
      const benchmarks = (scan.items || []).filter((i: any) => ['SPY', 'QQQ', 'BTC-USD', 'ETH-USD'].includes(i.symbol));
      const openOrders = db.prepare(`SELECT * FROM orders WHERE account_id = 'paper_primary' AND status = 'PENDING' ORDER BY created_at DESC`).all();
      const recentSignals = db.prepare(`SELECT * FROM signals ORDER BY created_at DESC LIMIT 6`).all();
      const latestNotifications = db.prepare(`SELECT * FROM notifications ORDER BY created_at DESC LIMIT 6`).all();
      const strategies = db.prepare(`SELECT id, name, key, enabled, version, timeframe FROM strategies`).all();
      const bot = botEngine.getState();
      const riskCfg = getSetting('risk', {});
      const mdStatus = marketData.getStatus();
      const spyBars = marketData.isLiveEnabled() ? await marketData.fetchBatchBars(['SPY'], 260, 1) : undefined;
      const marketRegime = await pythonEngine.call('detect_regime', {
        symbol: 'SPY',
        timeframe: '1D',
        externalBars: spyBars,
      });

      res.json({
        account,
        metrics: {
          winRate: Number(winRate.toFixed(1)),
          avgWin: Number(avgWin.toFixed(2)),
          avgLoss: Number(avgLoss.toFixed(2)),
          profitFactor: Number(profitFactor.toFixed(2)),
          totalTrades: trades.length,
          openOrdersCount: openOrders.length,
          riskExposurePct: account.totalEquity > 0 ? Number(((account.investedValue / account.totalEquity) * 100).toFixed(1)) : 0,
        },
        equityCurve: snapshots,
        recentTrades: trades.slice(0, 6),
        topOpportunities,
        marketOverview: benchmarks,
        recentSignals,
        latestAlerts: latestNotifications,
        strategies,
        botStatus: bot,
        riskConfig: riskCfg,
        dataMode: mdStatus.mode,
        marketRegime,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- SCANNER ----------------
  app.post('/api/scanner/run', async (req, res) => {
    if (!checkRateLimit('scanner_run', 30, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for market scans. Please wait a moment.' });
    }
    try {
      const filters = isPlainObject(req.body) ? req.body : {};
      const result = await marketData.scanMarket(filters);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/scanner/presets', (_req, res) => {
    const rows = db.prepare(`SELECT * FROM scan_presets ORDER BY created_at DESC`).all().map((r: any) => ({
      id: r.id,
      name: r.name,
      filters: JSON.parse(r.filters_json),
      createdAt: r.created_at,
    }));
    res.json({ presets: rows });
  });

  app.post('/api/scanner/presets', (req, res) => {
    const { name, filters } = req.body || {};
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
      return res.status(400).json({ error: 'Preset name required (1–100 characters)' });
    }
    if (filters !== undefined && !isPlainObject(filters)) {
      return res.status(400).json({ error: 'filters must be a JSON object' });
    }
    const cleanName = name.trim();
    const id = randomUUID();
    db.prepare(`INSERT INTO scan_presets (id, name, filters_json, created_at) VALUES (?, ?, ?, ?)`)
      .run(id, cleanName, JSON.stringify(filters || {}), new Date().toISOString());
    res.json({ id, name: cleanName, filters: filters || {} });
  });

  app.delete('/api/scanner/presets/:id', (req, res) => {
    db.prepare(`DELETE FROM scan_presets WHERE id = ?`).run(req.params.id);
    res.json({ ok: true });
  });

  // ---------------- ASSET DETAIL ----------------
  app.get('/api/assets/:symbol', async (req, res) => {
    try {
      const cleanSym = normalizeSymbol(req.params.symbol);
      if (!cleanSym) return res.status(400).json({ error: 'Invalid ticker symbol format' });
      const tf = String(req.query.timeframe || '1D');
      const days = Math.min(365, Math.max(45, Number(req.query.days || 160)));
      const detail = await marketData.getAssetDetail(cleanSym, tf, days);
      res.json(detail);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- WATCHLISTS ----------------
  app.get('/api/watchlists', async (_req, res) => {
    try {
      const lists = db.prepare(`SELECT * FROM watchlists ORDER BY sort_order ASC, created_at ASC`).all() as any[];
      const items = db.prepare(`SELECT * FROM watchlist_items ORDER BY sort_order ASC, added_at ASC`).all() as any[];
      const scan = await marketData.scanMarket({});
      const marketMap = new Map<string, any>();
      for (const m of scan.items || []) marketMap.set(m.symbol, m);

      const enriched = lists.map((wl) => ({
        id: wl.id,
        name: wl.name,
        description: wl.description,
        isDefault: Boolean(wl.is_default),
        items: items
          .filter((i) => i.watchlist_id === wl.id)
          .map((i) => ({
            id: i.id,
            symbol: i.symbol,
            notes: i.notes,
            targetPrice: i.target_price,
            alertCondition: i.alert_condition,
            sortOrder: i.sort_order,
            market: marketMap.get(i.symbol) || null,
          })),
      }));
      res.json({ watchlists: enriched });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/watchlists', (req, res) => {
    const { name, description } = req.body || {};
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
      return res.status(400).json({ error: 'Watchlist name required (1–80 characters)' });
    }
    const cleanName = name.trim();
    const cleanDesc = typeof description === 'string' ? description.trim().slice(0, 300) : '';
    const id = randomUUID();
    db.prepare(`INSERT INTO watchlists (id, name, description, is_default, sort_order, created_at) VALUES (?, ?, ?, 0, 99, ?)`)
      .run(id, cleanName, cleanDesc, new Date().toISOString());
    res.json({ id, name: cleanName });
  });

  app.patch('/api/watchlists/:id', (req, res) => {
    const { name, description } = req.body || {};
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
      return res.status(400).json({ error: 'Watchlist name required (1–80 characters)' });
    }
    const cleanDesc = description === undefined || description === null ? null : String(description).trim().slice(0, 300);
    db.prepare(`UPDATE watchlists SET name = ?, description = COALESCE(?, description) WHERE id = ?`)
      .run(name.trim(), cleanDesc, req.params.id);
    res.json({ ok: true });
  });

  app.delete('/api/watchlists/:id', (req, res) => {
    db.prepare(`DELETE FROM watchlists WHERE id = ?`).run(req.params.id);
    res.json({ ok: true });
  });

  app.post('/api/watchlists/:id/items', (req, res) => {
    const { symbol, notes, targetPrice, alertCondition } = req.body || {};
    const sym = normalizeSymbol(symbol);
    if (!sym) return res.status(400).json({ error: 'Valid symbol required (e.g. NVDA, BTC-USD)' });
    const numericTarget = targetPrice !== undefined && targetPrice !== null && targetPrice !== '' ? Number(targetPrice) : null;
    if (numericTarget !== null && (!Number.isFinite(numericTarget) || numericTarget <= 0)) {
      return res.status(400).json({ error: 'targetPrice must be a positive number' });
    }
    const id = randomUUID();
    db.prepare(`
      INSERT INTO watchlist_items (id, watchlist_id, symbol, notes, target_price, alert_condition, sort_order, added_at)
      VALUES (?, ?, ?, ?, ?, ?, 99, ?)
      ON CONFLICT(watchlist_id, symbol) DO UPDATE SET notes = excluded.notes, target_price = excluded.target_price, alert_condition = excluded.alert_condition
    `).run(id, req.params.id, sym, String(notes || '').slice(0, 500), numericTarget, String(alertCondition || '').slice(0, 200), new Date().toISOString());
    res.json({ ok: true, symbol: sym });
  });

  app.patch('/api/watchlists/:id/items/:itemId', (req, res) => {
    const { notes, targetPrice, alertCondition, sortOrder } = req.body || {};
    db.prepare(`
      UPDATE watchlist_items
      SET notes = COALESCE(?, notes),
          target_price = ?,
          alert_condition = COALESCE(?, alert_condition),
          sort_order = COALESCE(?, sort_order)
      WHERE id = ? AND watchlist_id = ?
    `).run(notes ?? null, targetPrice ?? null, alertCondition ?? null, sortOrder ?? null, req.params.itemId, req.params.id);
    res.json({ ok: true });
  });

  app.post('/api/watchlists/:id/reorder', (req, res) => {
    const { orderedItemIds } = req.body || {};
    if (!Array.isArray(orderedItemIds)) return res.status(400).json({ error: 'orderedItemIds required' });
    const upd = db.prepare(`UPDATE watchlist_items SET sort_order = ? WHERE id = ? AND watchlist_id = ?`);
    const tx = db.transaction(() => {
      orderedItemIds.forEach((itemId: string, idx: number) => upd.run(idx, itemId, req.params.id));
    });
    tx();
    res.json({ ok: true });
  });

  app.delete('/api/watchlists/:id/items/:itemId', (req, res) => {
    db.prepare(`DELETE FROM watchlist_items WHERE id = ? AND watchlist_id = ?`).run(req.params.itemId, req.params.id);
    res.json({ ok: true });
  });

  // ---------------- STRATEGY LAB ----------------
  app.get('/api/strategies', (_req, res) => {
    const rows = db.prepare(`SELECT * FROM strategies ORDER BY id ASC`).all() as any[];
    const versions = db.prepare(`SELECT * FROM strategy_versions ORDER BY version DESC`).all() as any[];
    const closedTrades = db.prepare(`SELECT strategy_id, pnl FROM trades WHERE account_id = 'paper_primary'`).all() as Array<{ strategy_id: string; pnl: number }>;
    const perfByStrat = new Map<string, { trades: number; wins: number; grossWin: number; grossLoss: number; totalPnl: number }>();
    for (const t of closedTrades) {
      const sid = t.strategy_id || '';
      const entry = perfByStrat.get(sid) || { trades: 0, wins: 0, grossWin: 0, grossLoss: 0, totalPnl: 0 };
      const pnl = Number(t.pnl || 0);
      entry.trades++;
      entry.totalPnl += pnl;
      if (pnl > 0) {
        entry.wins++;
        entry.grossWin += pnl;
      } else {
        entry.grossLoss += Math.abs(pnl);
      }
      perfByStrat.set(sid, entry);
    }

    res.json({
      strategies: rows.map((s) => {
        const stats = perfByStrat.get(s.id);
        const performance = stats
          ? {
              trades: stats.trades,
              winRate: Number(((stats.wins / stats.trades) * 100).toFixed(1)),
              profitFactor: stats.grossLoss > 0 ? Number((stats.grossWin / stats.grossLoss).toFixed(2)) : stats.grossWin > 0 ? Number(stats.grossWin.toFixed(2)) : 0,
              totalPnl: Number(stats.totalPnl.toFixed(2)),
            }
          : { winRate: 0, profitFactor: 0, trades: 0, totalPnl: 0 };
        return {
          id: s.id,
          key: s.key,
          name: s.name,
          description: s.description,
          entryConditions: s.entry_conditions,
          exitConditions: s.exit_conditions,
          indicators: JSON.parse(s.indicators_json),
          timeframe: s.timeframe,
          parameters: JSON.parse(s.parameters_json),
          riskRules: JSON.parse(s.risk_rules_json),
          enabled: Boolean(s.enabled),
          version: s.version,
          performance,
          updatedAt: s.updated_at,
          versions: versions
            .filter((v) => v.strategy_id === s.id)
            .map((v) => ({
              id: v.id,
              version: v.version,
              parameters: JSON.parse(v.parameters_json),
              riskRules: JSON.parse(v.risk_rules_json),
              changeNote: v.change_note,
              createdAt: v.created_at,
            })),
        };
      }),
    });
  });

  app.post('/api/strategies', (req, res) => {
    const { name, key, description, entryConditions, exitConditions, indicators, timeframe, parameters, riskRules } = req.body || {};
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) {
      return res.status(400).json({ error: 'Strategy name must be a non-empty string (max 120 characters).' });
    }
    if (timeframe !== undefined && (typeof timeframe !== 'string' || !ALLOWED_TIMEFRAMES.has(timeframe))) {
      return res.status(400).json({ error: 'Invalid strategy timeframe.' });
    }
    if (parameters !== undefined && !isPlainObject(parameters)) {
      return res.status(400).json({ error: 'parameters must be a JSON object.' });
    }
    if (riskRules !== undefined && !isPlainObject(riskRules)) {
      return res.status(400).json({ error: 'riskRules must be a JSON object.' });
    }
    if (indicators !== undefined && (!Array.isArray(indicators) || indicators.length > 20 || !indicators.every((i) => typeof i === 'string' && i.length <= 60))) {
      return res.status(400).json({ error: 'indicators must be an array of short strings.' });
    }
    const cleanName = name.trim();
    const cleanKey = typeof key === 'string' && /^[a-z0-9_]{2,40}$/i.test(key.trim()) ? key.trim().toLowerCase() : 'custom';
    const cleanDesc = typeof description === 'string' ? description.trim().slice(0, 600) : 'Custom user-configured quantitative strategy.';
    const cleanEntry = typeof entryConditions === 'string' ? entryConditions.trim().slice(0, 600) : 'Custom parameter thresholds.';
    const cleanExit = typeof exitConditions === 'string' ? exitConditions.trim().slice(0, 600) : 'Stop-loss, take-profit, or exit trigger.';
    const cleanParams = parameters ? stripUnsafeKeys(parameters) : { rsiMin: 40, rsiMax: 70, minMomentum: 58, stopLossPct: 3.5, takeProfitPct: 9.0 };
    const cleanRules = riskRules ? stripUnsafeKeys(riskRules) : { requireTrendConfirmation: true };
    const id = `strat_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO strategies (id, key, name, description, entry_conditions, exit_conditions, indicators_json, timeframe, parameters_json, risk_rules_json, enabled, version, performance_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, '{}', ?)
    `).run(
      id,
      cleanKey,
      cleanName,
      cleanDesc,
      cleanEntry,
      cleanExit,
      JSON.stringify(indicators || ['RSI 14', 'SMA 50', 'Momentum']),
      timeframe || '1D',
      JSON.stringify(cleanParams),
      JSON.stringify(cleanRules),
      now
    );
    db.prepare(`INSERT INTO strategy_versions (id, strategy_id, version, parameters_json, risk_rules_json, change_note, created_at) VALUES (?, ?, 1, ?, ?, 'Created custom strategy', ?)`)
      .run(randomUUID(), id, JSON.stringify(cleanParams), JSON.stringify(cleanRules), now);
    addAuditLog('user', 'STRATEGY_CREATE', id, cleanName);
    res.json({ id, version: 1 });
  });

  app.patch('/api/strategies/:id', (req, res) => {
    const existing = db.prepare(`SELECT * FROM strategies WHERE id = ?`).get(req.params.id) as any;
    if (!existing) return res.status(404).json({ error: 'Strategy not found' });
    const { enabled, timeframe, parameters, riskRules, changeNote, description, entryConditions, exitConditions } = req.body || {};
    if (timeframe !== undefined && (typeof timeframe !== 'string' || !ALLOWED_TIMEFRAMES.has(timeframe))) {
      return res.status(400).json({ error: 'Invalid strategy timeframe.' });
    }
    if (parameters !== undefined && !isPlainObject(parameters)) {
      return res.status(400).json({ error: 'parameters must be a JSON object.' });
    }
    if (riskRules !== undefined && !isPlainObject(riskRules)) {
      return res.status(400).json({ error: 'riskRules must be a JSON object.' });
    }
    const cleanParams = parameters ? stripUnsafeKeys(parameters) : null;
    const cleanRules = riskRules ? stripUnsafeKeys(riskRules) : null;
    const now = new Date().toISOString();

    const paramsChanged = cleanParams && JSON.stringify(cleanParams) !== existing.parameters_json;
    const rulesChanged = cleanRules && JSON.stringify(cleanRules) !== existing.risk_rules_json;
    const nextVersion = paramsChanged || rulesChanged ? existing.version + 1 : existing.version;

    db.prepare(`
      UPDATE strategies
      SET enabled = COALESCE(?, enabled),
          timeframe = COALESCE(?, timeframe),
          description = COALESCE(?, description),
          entry_conditions = COALESCE(?, entry_conditions),
          exit_conditions = COALESCE(?, exit_conditions),
          parameters_json = COALESCE(?, parameters_json),
          risk_rules_json = COALESCE(?, risk_rules_json),
          version = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      enabled !== undefined ? (enabled ? 1 : 0) : null,
      timeframe ?? null,
      typeof description === 'string' ? description.trim().slice(0, 600) : null,
      typeof entryConditions === 'string' ? entryConditions.trim().slice(0, 600) : null,
      typeof exitConditions === 'string' ? exitConditions.trim().slice(0, 600) : null,
      cleanParams ? JSON.stringify(cleanParams) : null,
      cleanRules ? JSON.stringify(cleanRules) : null,
      nextVersion,
      now,
      req.params.id
    );

    if (paramsChanged || rulesChanged) {
      db.prepare(`
        INSERT INTO strategy_versions (id, strategy_id, version, parameters_json, risk_rules_json, change_note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        req.params.id,
        nextVersion,
        JSON.stringify(parameters || JSON.parse(existing.parameters_json)),
        JSON.stringify(riskRules || JSON.parse(existing.risk_rules_json)),
        changeNote || `Updated to v${nextVersion}`,
        now
      );
      addAuditLog('user', 'STRATEGY_VERSION_SAVE', req.params.id, `Saved v${nextVersion}`);
    }

    res.json({ ok: true, version: nextVersion });
  });

  // ---------------- PHASE 6: STRATEGY HEALTH & DRIFT DETECTION ----------------
  app.get('/api/strategies/health', async (_req, res) => {
    try {
      const strategies = db.prepare(`SELECT * FROM strategies ORDER BY id ASC`).all() as any[];
      const account = getPaperAccountSummary();
      const snapshots: any[] = [];

      for (const s of strategies) {
        const trades = db
          .prepare(`SELECT pnl, pnl_pct as pnlPct, exit_date as exitDate FROM trades WHERE account_id = 'paper_primary' AND strategy_id = ? ORDER BY exit_date ASC`)
          .all(s.id) as any[];
        const latestVal = db
          .prepare(`SELECT summary_json, verdict, created_at FROM strategy_validation_runs WHERE strategy_id = ? ORDER BY created_at DESC LIMIT 1`)
          .get(s.id) as any;
        const valBaseline = latestVal ? JSON.parse(latestVal.summary_json || '{}').outOfSample : undefined;
        const drift = await pythonEngine.call('evaluate_strategy_drift', {
          strategy: { id: s.id, name: s.name },
          trades,
          validationBaseline: valBaseline,
          accountEquity: account.totalEquity,
        });
        snapshots.push({
          ...drift,
          enabled: Boolean(s.enabled),
          version: s.version,
          revalidationRequired: Boolean(s.revalidation_required) || drift.requiresRevalidation,
          lastValidatedAt: s.last_validated_at || latestVal?.created_at || null,
          lastValidationVerdict: latestVal?.verdict || null,
        });
      }

      const driftEvents = db.prepare(`SELECT * FROM strategy_drift_events ORDER BY created_at DESC LIMIT 25`).all();
      res.json({ strategies: snapshots, driftEvents });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/strategies/:id/revalidate', async (req, res) => {
    try {
      const strat = db.prepare(`SELECT * FROM strategies WHERE id = ?`).get(req.params.id) as any;
      if (!strat) return res.status(404).json({ error: 'Strategy not found' });

      const valSymbols = ['NVDA', 'AAPL', 'MSFT', 'SPY'];
      const storedBars = marketData.getStoredRealBarsBatch(valSymbols, strat.timeframe || '1D', 360);
      const allStoredReady = valSymbols.every((s) => (storedBars[s]?.length || 0) >= 250);
      const externalBars = allStoredReady
        ? storedBars
        : marketData.isLiveEnabled()
        ? await marketData.fetchBatchBars(valSymbols, 320)
        : undefined;

      const result = await pythonEngine.call('validate_strategy', {
        strategyId: strat.id,
        strategy: {
          id: strat.id,
          key: strat.key,
          name: strat.name,
          version: strat.version,
          timeframe: strat.timeframe,
          parameters: JSON.parse(strat.parameters_json || '{}'),
        },
        symbols: valSymbols,
        timeframe: strat.timeframe || '1D',
        periodDays: 240,
        walkForwardFolds: 3,
        externalBars,
      });

      const now = new Date().toISOString();
      const restored = result.verdict === 'PASS' || result.verdict === 'CONDITIONAL';
      db.prepare(`
        UPDATE strategies
        SET drift_state = ?, revalidation_required = ?, last_validated_at = ?, updated_at = ?
        WHERE id = ?
      `).run(restored ? 'HEALTHY' : 'SUSPENDED', restored ? 0 : 1, now, now, strat.id);

      if (restored) {
        db.prepare(`UPDATE strategy_drift_events SET resolved = 1 WHERE strategy_id = ? AND resolved = 0`).run(strat.id);
      }

      addAuditLog('user', 'STRATEGY_REVALIDATE', strat.id, `Verdict=${result.verdict}, restored=${restored}`);
      res.json({ ok: true, restored, validation: result });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- BACKTESTING ----------------
  app.get('/api/backtests', (_req, res) => {
    const rows = db.prepare(`SELECT * FROM backtests ORDER BY created_at DESC LIMIT 20`).all() as any[];
    res.json({
      backtests: rows.map((r) => ({
        id: r.id,
        strategyId: r.strategy_id,
        strategyName: r.strategy_name,
        strategyVersion: r.strategy_version,
        symbols: JSON.parse(r.symbols_json),
        timeframe: r.timeframe,
        periodDays: r.period_days,
        initialCapital: r.initial_capital,
        metrics: JSON.parse(r.metrics_json),
        result: JSON.parse(r.result_json),
        createdAt: r.created_at,
      })),
    });
  });

  app.post('/api/backtests/run', async (req, res) => {
    if (!checkRateLimit('backtest_run', 20, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for backtest runs.' });
    }
    try {
      const body = req.body || {};
      const strategyRow = db.prepare(`SELECT * FROM strategies WHERE id = ?`).get(body.strategyId || 'strat_momentum') as any;
      const strategyObj = strategyRow
        ? {
            id: strategyRow.id,
            key: strategyRow.key,
            name: strategyRow.name,
            version: strategyRow.version,
            timeframe: strategyRow.timeframe,
            parameters: JSON.parse(strategyRow.parameters_json),
            riskRules: JSON.parse(strategyRow.risk_rules_json),
          }
        : undefined;

      const rawSyms: unknown[] = Array.isArray(body.symbols) && body.symbols.length
        ? body.symbols
        : [body.symbol || 'NVDA'];
      const cleanSyms = rawSyms.map((s) => normalizeSymbol(s)).filter((s): s is string => Boolean(s));
      if (cleanSyms.length === 0) {
        return res.status(400).json({ error: 'At least one valid symbol required for backtesting' });
      }
      const periodDays = Math.min(365, Math.max(60, Number(body.periodDays || 252)));
      const btSymbols = [...cleanSyms, 'SPY'];
      const storedBtBars = marketData.getStoredRealBarsBatch(btSymbols, '1D', Math.min(400, periodDays + 80));
      const allBtStored = btSymbols.every((s) => (storedBtBars[s]?.length || 0) >= Math.min(250, periodDays));
      const externalBars = allBtStored
        ? storedBtBars
        : marketData.isLiveEnabled()
        ? await marketData.fetchBatchBars(btSymbols, Math.min(365, periodDays + 60))
        : undefined;

      const result = await pythonEngine.call('backtest', {
        ...body,
        symbols: cleanSyms,
        periodDays,
        strategy: strategyObj,
        externalBars,
      });

      if (result.error) {
        return res.status(400).json({ error: result.error });
      }

      const id = randomUUID();
      db.prepare(`
        INSERT INTO backtests (id, strategy_id, strategy_name, strategy_version, symbols_json, timeframe, period_days, initial_capital, metrics_json, result_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        result.strategyId || 'strat_momentum',
        result.strategyName || 'Strategy',
        result.strategyVersion || 1,
        JSON.stringify(result.symbols || []),
        result.timeframe || '1D',
        Number(body.periodDays || 252),
        Number(result.initialCapital || 100000),
        JSON.stringify(result.metrics || {}),
        JSON.stringify(result),
        new Date().toISOString()
      );

      res.json({ id, ...result });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- PAPER TRADING ----------------
  app.get('/api/paper/account', (_req, res) => {
    const account = getPaperAccountSummary();
    const orders = db.prepare(`SELECT * FROM orders WHERE account_id = 'paper_primary' ORDER BY created_at DESC LIMIT 40`).all();
    const fills = db.prepare(`SELECT * FROM fills WHERE account_id = 'paper_primary' ORDER BY filled_at DESC LIMIT 40`).all();
    res.json({ account, orders, fills });
  });

  app.post('/api/paper/orders', async (req, res) => {
    if (!checkRateLimit('paper_order', 30, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for paper order submissions.' });
    }
    try {
      const { symbol, side, orderType, qty, limitPrice, stopLoss, takeProfit, clientOrderId } = req.body || {};
      const cleanSym = normalizeSymbol(symbol);
      const rawSide = String(side || '').toUpperCase().trim();
      const numQty = Number(qty);
      if (!cleanSym || !['BUY', 'SELL'].includes(rawSide) || !Number.isFinite(numQty) || numQty <= 0) {
        return res.status(400).json({ error: 'Valid symbol, side (BUY/SELL), and finite positive qty required.' });
      }
      const cleanSide = rawSide as 'BUY' | 'SELL';
      const cleanType: 'MARKET' | 'LIMIT' = String(orderType || 'MARKET').toUpperCase() === 'LIMIT' ? 'LIMIT' : 'MARKET';
      const numLimit = limitPrice !== undefined && limitPrice !== null && limitPrice !== '' ? Number(limitPrice) : null;
      const numSl = stopLoss !== undefined && stopLoss !== null && stopLoss !== '' ? Number(stopLoss) : null;
      const numTp = takeProfit !== undefined && takeProfit !== null && takeProfit !== '' ? Number(takeProfit) : null;

      if (cleanType === 'LIMIT' && (numLimit === null || !Number.isFinite(numLimit) || numLimit <= 0)) {
        return res.status(400).json({ error: 'Valid positive limitPrice required for LIMIT orders.' });
      }
      if (numSl !== null && (!Number.isFinite(numSl) || numSl <= 0)) {
        return res.status(400).json({ error: 'stopLoss must be a positive number.' });
      }
      if (numTp !== null && (!Number.isFinite(numTp) || numTp <= 0)) {
        return res.status(400).json({ error: 'takeProfit must be a positive number.' });
      }

      const detail = await marketData.getAssetDetail(cleanSym, '1D', 60);
      const marketPrice = detail.indicators?.close;
      if (!marketPrice) return res.status(400).json({ error: `Unable to price symbol ${cleanSym}` });

      const sysCtrl = getSystemControlState();
      if (cleanSide === 'BUY' && (sysCtrl.newEntriesBlocked || sysCtrl.responseLevel === 'HARD_STOP')) {
        return res.status(423).json({
          error: `New BUY entries blocked by System Reliability Gate (${sysCtrl.responseLevel}): ${sysCtrl.blockReason || 'Verification required.'}`,
          systemControl: sysCtrl,
        });
      }

      const account = getPaperAccountSummary();
      const riskCfg = getSetting('risk', {});
      const tradingCfg = getSetting('trading', { feeBps: 5, slippageBps: 5 });
      const pendingOrders = db.prepare(`SELECT * FROM orders WHERE account_id = 'paper_primary' AND status = 'PENDING'`).all() as any[];

      const allowFracOrder = Boolean(req.body?.allowFractional) || Math.abs(numQty - Math.trunc(numQty)) > 1e-8;

      // Mandatory Python Risk Engine Veto Check
      const riskCheck = await pythonEngine.call('risk_check', {
        order: {
          symbol: cleanSym,
          side: cleanSide,
          qty: numQty,
          allowFractional: allowFracOrder,
          price: cleanType === 'LIMIT' && numLimit ? numLimit : marketPrice,
          stopLoss: numSl,
          takeProfit: numTp,
          atrPct: detail.indicators?.atrPct || 2.5,
        },
        account: {
          totalEquity: account.totalEquity,
          cashBalance: account.cashBalance,
          dailyPnl: account.dailyPnl,
          peakEquity: account.peakEquity,
        },
        positions: account.positions,
        pendingOrders,
        riskConfig: riskCfg,
        assetMeta: detail.meta,
      });

      if (!riskCheck.approved) {
        db.prepare(`INSERT INTO risk_events (id, severity, rule_name, symbol, action_taken, details, created_at) VALUES (?, 'WARNING', 'MANUAL_ORDER_VETO', ?, 'ORDER_REJECTED', ?, ?)`)
          .run(randomUUID(), cleanSym, (riskCheck.violations || []).join('; '), new Date().toISOString());
        return res.status(422).json({
          error: 'Order blocked by Risk Management Engine',
          riskCheck,
        });
      }

      const finalQty = riskCheck.adjustedQty > 0 ? riskCheck.adjustedQty : Number(qty);
      const clientOrdId = clientOrderId || `manual_${cleanSym}_${Date.now()}_${randomUUID().slice(0, 6)}`;

      const simExec = await pythonEngine.call('simulate_execution', {
        order: {
          symbol: cleanSym,
          side: cleanSide,
          orderType: cleanType,
          qty: finalQty,
          allowFractional: allowFracOrder,
          limitPrice: limitPrice ? Number(limitPrice) : null,
          signalPrice: marketPrice,
        },
        market: {
          price: marketPrice,
          volume: detail.indicators?.volume || 2_500_000,
          assetClass: detail.meta?.assetClass || 'stock',
        },
        config: {
          feeBps: Number(tradingCfg.feeBps ?? 5),
          slippageBps: Number(tradingCfg.slippageBps ?? 5),
          allowFractional: allowFracOrder,
        },
      });

      db.prepare(`
        INSERT INTO execution_simulations (
          id, order_id, client_order_id, symbol, side, order_type, requested_qty, filled_qty,
          signal_price, order_price, fill_price, spread_cost, slippage_cost, impact_cost, fee,
          total_friction_bps, latency_ms, status, rejection_reason, created_at
        ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        clientOrdId,
        cleanSym,
        cleanSide,
        cleanType,
        simExec.requestedQty,
        simExec.filledQty,
        simExec.signalPrice,
        simExec.orderPrice,
        simExec.fillPrice,
        simExec.spreadCost,
        simExec.slippageCost,
        simExec.impactCost,
        simExec.fee,
        simExec.totalFrictionBps,
        simExec.latencyMs,
        simExec.status,
        simExec.rejectionReason || null,
        new Date().toISOString()
      );

      if (simExec.status === 'REJECTED') {
        return res.status(422).json({ error: simExec.rejectionReason || 'Order rejected by execution simulator', simExec });
      }

      const execQty = simExec.status === 'PARTIAL' ? simExec.filledQty : finalQty;
      const effSlipBps = simExec.filledQty > 0
        ? Math.max(Number(tradingCfg.slippageBps ?? 5), Number(simExec.totalFrictionBps || 5) - Number(tradingCfg.feeBps ?? 5))
        : Number(tradingCfg.slippageBps ?? 5);

      const result = executePaperOrderTx({
        clientOrderId: clientOrdId,
        symbol: cleanSym,
        side: cleanSide,
        orderType: cleanType,
        qty: execQty,
        marketPrice,
        limitPrice: numLimit,
        stopLoss: numSl,
        takeProfit: numTp,
        assetClass: detail.meta?.assetClass || 'stock',
        sector: detail.meta?.sector || 'Other',
        source: 'manual_paper',
        reasoning: `Manual paper order (${simExec.status}, ${simExec.totalFrictionBps}bps friction, ${simExec.latencyMs}ms)`,
        riskResult: riskCheck,
        feeBps: tradingCfg.feeBps,
        slippageBps: effSlipBps,
      });

      addAuditLog('user', 'PAPER_ORDER_SUBMIT', cleanSym, `${cleanSide} ${execQty} (${cleanType})`);
      broadcast('market:update', { account: getPaperAccountSummary() });
      res.json({ ok: true, result, riskCheck, executionQuality: simExec, account: getPaperAccountSummary() });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/paper/orders/:id/cancel', (req, res) => {
    const info = db.prepare(`UPDATE orders SET status = 'CANCELLED' WHERE id = ? AND status = 'PENDING'`).run(req.params.id);
    if (info.changes === 0) return res.status(404).json({ error: 'Pending order not found' });
    res.json({ ok: true });
  });

  app.post('/api/paper/reset', (req, res) => {
    if (!checkRateLimit('paper_reset', 5, 10 * 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for paper account resets.' });
    }
    const { confirmText, startingBalance } = req.body || {};
    if (confirmText !== 'RESET PAPER ACCOUNT') {
      return res.status(400).json({ error: 'Explicit confirmation phrase "RESET PAPER ACCOUNT" required.' });
    }
    const rawBal = Number(startingBalance ?? 100000);
    const bal = Number.isFinite(rawBal) ? Math.min(100_000_000, Math.max(1000, rawBal)) : 100000;
    const now = new Date().toISOString();
    const tx = db.transaction(() => {
      db.prepare(`DELETE FROM positions WHERE account_id = 'paper_primary'`).run();
      db.prepare(`DELETE FROM orders WHERE account_id = 'paper_primary'`).run();
      db.prepare(`DELETE FROM fills WHERE account_id = 'paper_primary'`).run();
      db.prepare(`DELETE FROM trades WHERE account_id = 'paper_primary'`).run();
      db.prepare(`DELETE FROM portfolio_snapshots WHERE account_id = 'paper_primary'`).run();
      db.prepare(`
        UPDATE trading_accounts
        SET starting_balance = ?, cash_balance = ?, peak_equity = ?, daily_start_equity = ?, realized_pnl = 0, updated_at = ?
        WHERE id = 'paper_primary'
      `).run(bal, bal, bal, bal, now);
      db.prepare(`UPDATE strategies SET performance_json = '{"winRate":0,"profitFactor":0,"trades":0}', updated_at = ?`).run(now);
      db.prepare(`INSERT INTO portfolio_snapshots (id, account_id, date, equity, cash, daily_pnl, is_simulated) VALUES (?, 'paper_primary', ?, ?, ?, 0, 0)`)
        .run(`snap_reset_${Date.now()}`, now.slice(0, 10), bal, bal);
    });
    tx();
    addAuditLog('user', 'PAPER_ACCOUNT_RESET', 'paper_primary', `Reset to $${bal}`);
    res.json({ ok: true, account: getPaperAccountSummary() });
  });

  // ---------------- BOT CONTROL CENTRE ----------------
  app.get('/api/bot/state', (_req, res) => {
    res.json(botEngine.getState());
  });

  app.post('/api/bot/start', (_req, res) => {
    try {
      res.json(botEngine.start());
    } catch (err: any) {
      res.status(400).json({ error: err.message || 'Failed to start automated bot' });
    }
  });

  app.post('/api/bot/pause', (_req, res) => {
    try {
      res.json(botEngine.pause());
    } catch (err: any) {
      res.status(400).json({ error: err.message || 'Failed to pause automated bot' });
    }
  });

  app.post('/api/bot/resume', (_req, res) => {
    try {
      res.json(botEngine.resume());
    } catch (err: any) {
      res.status(400).json({ error: err.message || 'Failed to resume automated bot' });
    }
  });

  app.post('/api/bot/stop', (_req, res) => {
    try {
      res.json(botEngine.stop());
    } catch (err: any) {
      res.status(400).json({ error: err.message || 'Failed to stop automated bot' });
    }
  });

  app.post('/api/bot/scan-now', async (req, res) => {
    if (!checkRateLimit('bot_scan_now', 10, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for manual bot cycles.' });
    }
    try {
      await botEngine.runCycle();
      res.json(botEngine.getState());
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Scan cycle failed' });
    }
  });

  app.post('/api/bot/kill-switch', async (_req, res) => {
    try {
      res.json(await botEngine.emergencyKillSwitch());
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Emergency kill switch failed' });
    }
  });

  // ---------------- TRADING STYLES, $2,000 BUDGET CAP & DAILY PROFIT SCORECARD ----------------
  app.get('/api/bot/style', (_req, res) => {
    const config = getBotStyleConfig();
    res.json({
      config,
      presets: STYLE_PRESETS,
      dailyPerformance: getDailyBudgetPerformance(config.capitalBudgetUsd),
    });
  });

  app.put('/api/bot/style', (req, res) => {
    try {
      const body = req.body || {};
      if (body.activeStyle !== undefined && !isValidTradingStyle(body.activeStyle)) {
        return res.status(400).json({ error: 'Invalid trading style. Must be SCALPING, DAY_TRADING, or LONG_HOLDING.' });
      }
      if (body.targetStyle !== undefined && !isValidTradingStyle(body.targetStyle)) {
        return res.status(400).json({ error: 'Invalid targetStyle. Must be SCALPING, DAY_TRADING, or LONG_HOLDING.' });
      }
      if (
        body.allocationScope !== undefined &&
        body.allocationScope !== 'TOTAL_ACTIVE' &&
        body.allocationScope !== 'PER_TRADE'
      ) {
        return res.status(400).json({ error: 'Invalid allocationScope. Must be TOTAL_ACTIVE or PER_TRADE.' });
      }
      const config = updateBotStyleConfig({
        activeStyle: body.activeStyle,
        targetStyle: body.targetStyle,
        capitalBudgetUsd: body.capitalBudgetUsd !== undefined ? Number(body.capitalBudgetUsd) : undefined,
        allocationScope: body.allocationScope,
        autoAdaptEnabled: typeof body.autoAdaptEnabled === 'boolean' ? body.autoAdaptEnabled : undefined,
        learnEveryNTrades: body.learnEveryNTrades !== undefined ? Number(body.learnEveryNTrades) : undefined,
        styleParams: body.styleParams && typeof body.styleParams === 'object' ? body.styleParams : undefined,
      });
      botEngine.syncIntervalWithStyle();
      res.json({
        ok: true,
        config,
        presets: STYLE_PRESETS,
        dailyPerformance: getDailyBudgetPerformance(config.capitalBudgetUsd),
        botState: botEngine.getState(),
      });
    } catch (err: any) {
      res.status(400).json({ error: err.message || 'Failed to update trading style configuration' });
    }
  });

  app.post('/api/bot/style/reset', (req, res) => {
    const cur = getBotStyleConfig();
    const rawStyle = req.body?.style;
    const style: TradingStyle = isValidTradingStyle(rawStyle) ? rawStyle : cur.activeStyle;
    const config = resetStylePreset(style, 'user');
    botEngine.syncIntervalWithStyle();
    res.json({
      ok: true,
      style,
      config,
      presets: STYLE_PRESETS,
      botState: botEngine.getState(),
    });
  });

  app.post('/api/bot/flatten-all', async (req, res) => {
    if (!checkRateLimit('bot_flatten_all', 6, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for flatten-all requests.' });
    }
    try {
      const reason =
        typeof req.body?.reason === 'string' && req.body.reason.trim()
          ? req.body.reason.trim().slice(0, 200)
          : 'Manual flatten-all requested by user';
      const result = await botEngine.flattenAllPositions(reason, 'MANUAL');
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err.message || 'Failed to flatten open paper positions' });
    }
  });

  app.get('/api/bot/daily-performance', (req, res) => {
    const override = req.query.budgetUsd ? Number(req.query.budgetUsd) : undefined;
    const validOverride = override && Number.isFinite(override) && override >= 100 && override <= 50000 ? override : undefined;
    res.json(getDailyBudgetPerformance(validOverride));
  });

  app.get('/api/execution/quality', (_req, res) => {
    const simulations = db
      .prepare(`SELECT * FROM execution_simulations ORDER BY created_at DESC LIMIT 40`)
      .all() as any[];
    const count = simulations.length;
    const partialFills = simulations.filter((s) => s.status === 'PARTIAL').length;
    const rejectedOrExpired = simulations.filter((s) => s.status === 'REJECTED' || s.status === 'EXPIRED' || s.status === 'PENDING_OR_EXPIRED').length;
    const avgSlippageBps = count ? Number((simulations.reduce((a, b) => a + Number(b.total_friction_bps || 0), 0) / count).toFixed(2)) : 0;
    const avgLatencyMs = count ? Math.round(simulations.reduce((a, b) => a + Number(b.latency_ms || 0), 0) / count) : 0;
    const totalFrictionDollars = Number(
      simulations.reduce((a, b) => a + Number(b.spread_cost || 0) + Number(b.slippage_cost || 0) + Number(b.impact_cost || 0) + Number(b.fee || 0), 0).toFixed(2)
    );
    res.json({
      summary: {
        ordersCount: count,
        partialFills,
        rejectedOrExpired,
        avgSlippageBps,
        avgLatencyMs,
        totalFrictionDollars,
      },
      simulations,
    });
  });

  // ---------------- RISK MANAGEMENT & UNIFIED EVENT CENTER ----------------
  app.get('/api/risk/status', (req, res) => {
    const config = getSetting<Record<string, any>>('risk', {});
    const account = getPaperAccountSummary();
    const category = req.query.category ? String(req.query.category) : '';
    const statusFilter = req.query.status ? String(req.query.status) : '';

    let q = `SELECT * FROM risk_events WHERE 1=1`;
    const params: any[] = [];
    if (category && category !== 'ALL') {
      q += ` AND category = ?`;
      params.push(category);
    }
    if (statusFilter === 'OPEN') q += ` AND COALESCE(resolution_state, 'OPEN') = 'OPEN'`;
    if (statusFilter === 'RESOLVED') q += ` AND COALESCE(resolution_state, 'OPEN') = 'RESOLVED'`;
    q += ` ORDER BY created_at DESC LIMIT 60`;

    const events = db.prepare(q).all(...params);
    const dailyLossPct = account.dailyPnl < 0 && account.totalEquity > 0 ? Math.abs(account.dailyPnl / account.totalEquity) * 100 : 0;
    const cashReservePct = account.totalEquity > 0 ? (account.cashBalance / account.totalEquity) * 100 : 100;

    res.json({
      config,
      systemControl: getSystemControlState(),
      metrics: {
        openPositions: account.positions.length,
        maxOpenPositions: config.maxOpenPositions || 5,
        dailyLossPct: Number(dailyLossPct.toFixed(2)),
        maxDailyLossPct: config.maxDailyLossPct || 2.0,
        drawdownPct: account.drawdownPct,
        maxPortfolioDrawdownPct: config.maxPortfolioDrawdownPct || 5.0,
        cashReservePct: Number(cashReservePct.toFixed(1)),
        minCashReservePct: config.minCashReservePct || 20.0,
        investedExposurePct: Number((100 - cashReservePct).toFixed(1)),
      },
      events,
    });
  });

  app.post('/api/risk/events/:id/resolve', (req, res) => {
    const note = String(req.body?.note || 'Acknowledged and resolved by operator');
    const now = new Date().toISOString();
    const info = db
      .prepare(`UPDATE risk_events SET resolution_state = 'RESOLVED', resolved_at = ? WHERE id = ?`)
      .run(now, req.params.id);
    if (info.changes === 0) return res.status(404).json({ error: 'Risk event not found' });
    addAuditLog('user', 'RISK_EVENT_RESOLVE', req.params.id, note);
    res.json({ ok: true, resolvedAt: now });
  });

  app.put('/api/risk/config', (req, res) => {
    if (!isPlainObject(req.body)) {
      return res.status(400).json({ error: 'Risk configuration must be a JSON object.' });
    }
    const current = getSetting<Record<string, any>>('risk', {});
    const updated = sanitizeRiskConfig(current, req.body);
    setSetting('risk', 'risk', updated);
    addAuditLog('user', 'RISK_CONFIG_UPDATE', 'risk', JSON.stringify(updated));
    res.json({ ok: true, config: updated });
  });

  // ---------------- TRADE HISTORY ----------------
  app.get('/api/trades', (req, res) => {
    const { symbol, strategy, outcome } = req.query;
    let query = `SELECT * FROM trades WHERE account_id = 'paper_primary'`;
    const params: any[] = [];
    if (symbol) {
      query += ` AND symbol = ?`;
      params.push(String(symbol).toUpperCase());
    }
    if (strategy) {
      query += ` AND strategy_name = ?`;
      params.push(String(strategy));
    }
    if (outcome === 'win') query += ` AND pnl > 0`;
    if (outcome === 'loss') query += ` AND pnl <= 0`;
    query += ` ORDER BY exit_date DESC`;
    const rows = db.prepare(query).all(...params);
    res.json({ trades: rows });
  });

  app.patch('/api/trades/:id', (req, res) => {
    const { notes } = req.body || {};
    db.prepare(`UPDATE trades SET notes = ? WHERE id = ?`).run(String(notes || ''), req.params.id);
    res.json({ ok: true });
  });

  // ---------------- AI ANALYST ----------------
  app.get('/api/ai/history', (_req, res) => {
    const messages = db.prepare(`SELECT * FROM ai_messages WHERE conversation_id = 'default' ORDER BY created_at ASC LIMIT 50`).all().map((m: any) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      toolsUsed: JSON.parse(m.tools_used_json || '[]'),
      createdAt: m.created_at,
    }));
    const { key, sourceVar } = resolveGeminiApiKey();
    const orResolved = resolveOpenRouterApiKey();
    res.json({
      messages,
      configured: isAnyAiProviderConfigured(),
      geminiConfigured: Boolean(key),
      openRouterConfigured: isOpenRouterConfigured(),
      openRouterSourceVar: orResolved.sourceVar,
      activeProvider: aiBrain.getActiveProvider(),
      openRouterProbe: aiBrain.getOpenRouterProbeStatus(),
      sourceVar,
    });
  });

  app.post('/api/ai/chat', async (req, res) => {
    if (!checkRateLimit('ai_chat', 20, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for AI Analyst requests. Please wait a moment.' });
    }
    const { prompt, role } = req.body || {};
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'Prompt required' });
    }
    if (prompt.trim().length > 4000) {
      return res.status(400).json({ error: 'Prompt must not exceed 4,000 characters.' });
    }
    const validRoles: AIResearchRole[] = ['MARKET ANALYST', 'STRATEGY RESEARCHER', 'RISK OFFICER', 'PERFORMANCE REVIEWER'];
    const cleanRole: AIResearchRole = validRoles.includes(role) ? role : 'MARKET ANALYST';
    try {
      const reply = await askAiAnalyst(prompt.trim(), 'default', cleanRole);
      res.json(reply);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'AI Analyst error' });
    }
  });

  app.post('/api/ai/clear', (_req, res) => {
    db.prepare(`DELETE FROM ai_messages WHERE conversation_id = 'default'`).run();
    res.json({ ok: true });
  });

  // ---------------- ACTIVE GEMINI AI BRAIN ----------------
  app.get('/api/brain/status', (_req, res) => {
    res.json(aiBrain.getStatus());
  });

  app.put('/api/brain/config', (req, res) => {
    const {
      enabled,
      signalGateEnabled,
      learningEnabled,
      trainingGuidanceEnabled,
      vetoConfidenceThreshold,
      aiUnavailableAction,
    } = req.body || {};
    const updated = aiBrain.updateConfig({
      enabled: typeof enabled === 'boolean' ? enabled : undefined,
      signalGateEnabled: typeof signalGateEnabled === 'boolean' ? signalGateEnabled : undefined,
      learningEnabled: typeof learningEnabled === 'boolean' ? learningEnabled : undefined,
      trainingGuidanceEnabled: typeof trainingGuidanceEnabled === 'boolean' ? trainingGuidanceEnabled : undefined,
      vetoConfidenceThreshold: vetoConfidenceThreshold !== undefined ? Number(vetoConfidenceThreshold) : undefined,
      aiUnavailableAction:
        aiUnavailableAction === 'REDUCE_50' || aiUnavailableAction === 'SKIP' ? aiUnavailableAction : undefined,
    });
    res.json({ ok: true, config: updated, status: aiBrain.getStatus() });
  });

  app.get('/api/brain/learning', (req, res) => {
    const rawStyle = req.query.style;
    const style = isValidTradingStyle(rawStyle) ? rawStyle : undefined;
    const activeOnly = req.query.activeOnly === 'true';
    const limit = req.query.limit ? Number(req.query.limit) : 40;
    res.json({
      lessons: aiBrain.getLearningMemory({ style, activeOnly, limit }),
      styleConfig: getBotStyleConfig(),
      status: aiBrain.getStatus().learning,
    });
  });

  app.post('/api/brain/learn-now', async (req, res) => {
    if (!checkRateLimit('ai_brain_learn_now', 10, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for live learning cycles.' });
    }
    const rawStyle = req.body?.style;
    const style = isValidTradingStyle(rawStyle) ? rawStyle : undefined;
    const result = await aiBrain.learnFromClosedTrades({ force: true, style });
    res.json({
      ...result,
      styleConfig: getBotStyleConfig(),
      status: aiBrain.getStatus(),
    });
  });

  app.patch('/api/brain/learning/:id', (req, res) => {
    const id = String(req.params.id || '').trim();
    if (!id || id.length > 80) {
      return res.status(400).json({ error: 'Invalid lesson id.' });
    }
    if (typeof req.body?.active !== 'boolean') {
      return res.status(400).json({ error: 'active (boolean) is required.' });
    }
    try {
      const updated = aiBrain.toggleLearningLesson(id, req.body.active);
      if (!updated) return res.status(404).json({ error: 'Lesson not found.' });
      res.json({ ok: true, lesson: updated });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Cannot toggle lesson.' });
    }
  });

  app.delete('/api/brain/learning', (req, res) => {
    const rawStyle = req.query.style || req.body?.style;
    const style = isValidTradingStyle(rawStyle) ? rawStyle : undefined;
    const deleted = aiBrain.clearLearningMemory(style);
    res.json({ ok: true, deleted });
  });

  app.post('/api/brain/test', async (req, res) => {
    if (!checkRateLimit('ai_brain_test', 12, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for AI Brain connectivity tests.' });
    }
    const result = await aiBrain.testConnection();
    res.json({ ...result, statusObj: aiBrain.getStatus() });
  });

  app.post('/api/brain/pulse', async (req, res) => {
    if (!checkRateLimit('ai_brain_pulse', 10, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for AI Brain pulse requests.' });
    }
    try {
      const result = await aiBrain.runLivePulse();
      res.json(result);
    } catch (err: any) {
      res.status(502).json({ error: err.message || 'AI Brain pulse failed' });
    }
  });

  // ---------------- PHASE 7 & 8: STRUCTURED AI RESEARCH, HYPOTHESES, CATALYSTS & BRIEFINGS ----------------
  app.get('/api/ai/reports', (_req, res) => {
    const reports = db
      .prepare(`SELECT * FROM research_reports ORDER BY created_at DESC LIMIT 20`)
      .all()
      .map((r: any) => ({
        id: r.id,
        role: r.role,
        prompt: r.prompt,
        sections: JSON.parse(r.report_json || '{}'),
        toolsUsed: JSON.parse(r.tools_used_json || '[]'),
        model: r.model,
        createdAt: r.created_at,
      }));
    res.json({ reports });
  });

  app.post('/api/ai/research', async (req, res) => {
    if (!checkRateLimit('ai_research', 12, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for AI Research reports. Please wait a moment.' });
    }
    const validRoles: AIResearchRole[] = ['MARKET ANALYST', 'STRATEGY RESEARCHER', 'RISK OFFICER', 'PERFORMANCE REVIEWER'];
    const role: AIResearchRole = validRoles.includes(req.body?.role) ? req.body.role : 'MARKET ANALYST';
    const rawPrompt = req.body?.prompt;
    if (rawPrompt !== undefined && typeof rawPrompt !== 'string') {
      return res.status(400).json({ error: 'prompt must be a string.' });
    }
    const prompt = (rawPrompt && rawPrompt.trim()) || `Generate an institutional ${role} assessment of current portfolio, regimes, and risk.`;
    if (prompt.length > 4000) {
      return res.status(400).json({ error: 'Prompt must not exceed 4,000 characters.' });
    }
    try {
      const report = await generateStructuredResearchReport(role, prompt);
      res.json(report);
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Structured research generation failed' });
    }
  });

  app.get('/api/research/hypotheses', (_req, res) => {
    const hypotheses = db.prepare(`SELECT * FROM research_hypotheses ORDER BY updated_at DESC LIMIT 30`).all().map((h: any) => {
      const outcomes = db.prepare(`SELECT * FROM research_outcomes WHERE hypothesis_id = ? ORDER BY recorded_at DESC`).all(h.id);
      return { ...h, outcomes };
    });
    res.json({ hypotheses });
  });

  app.post('/api/research/hypotheses', (req, res) => {
    const { title, scope, strategyId, thesis, expectedRegime, targetMetric } = req.body || {};
    if (typeof title !== 'string' || !title.trim() || typeof thesis !== 'string' || !thesis.trim()) {
      return res.status(400).json({ error: 'title and thesis must be non-empty strings.' });
    }
    const cleanTitle = title.trim().slice(0, 160);
    const cleanThesis = thesis.trim().slice(0, 2000);
    const id = randomUUID();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO research_hypotheses (id, title, scope, strategy_id, thesis, expected_regime, target_metric, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)
    `).run(id, cleanTitle, String(scope || 'PORTFOLIO').slice(0, 40), strategyId || null, cleanThesis, String(expectedRegime || 'ANY').slice(0, 40), String(targetMetric || 'OOS Sharpe >= 0.8').slice(0, 120), now, now);
    addAuditLog('user', 'HYPOTHESIS_CREATED', id, cleanTitle);
    res.json({ id, createdAt: now });
  });

  app.post('/api/research/hypotheses/:id/outcome', (req, res) => {
    const { resultStatus, observedValue, summary } = req.body || {};
    const validStatuses = ['CONFIRMED', 'REFUTED', 'INCONCLUSIVE', 'OPEN'];
    const status = validStatuses.includes(resultStatus) ? resultStatus : 'INCONCLUSIVE';
    const now = new Date().toISOString();
    const existing = db.prepare(`SELECT id FROM research_hypotheses WHERE id = ?`).get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Hypothesis not found' });

    const outId = randomUUID();
    db.transaction(() => {
      db.prepare(`
        INSERT INTO research_outcomes (id, hypothesis_id, result_status, observed_value, summary, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(outId, req.params.id, status, String(observedValue || 'N/A'), String(summary || ''), now);
      db.prepare(`UPDATE research_hypotheses SET status = ?, updated_at = ? WHERE id = ?`).run(status, now, req.params.id);
    })();
    res.json({ ok: true, id: outId, status });
  });

  app.get('/api/catalysts', (req, res) => {
    ensureSeededCatalysts();
    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase().trim() : '';
    const events = symbol
      ? db.prepare(`SELECT * FROM market_events WHERE symbol IN (?, 'MACRO', 'SPY') ORDER BY event_date ASC`).all(symbol)
      : db.prepare(`SELECT * FROM market_events ORDER BY event_date ASC`).all();
    const windowStatus = checkUpcomingCatalysts(symbol || 'SPY', 48);
    res.json({ events, windowStatus });
  });

  app.post('/api/catalysts', (req, res) => {
    const { eventType, symbol, title, eventDate, impactLevel, source, notes, riskWindowHours } = req.body || {};
    if (!title || typeof title !== 'string' || !title.trim() || !eventDate) {
      return res.status(400).json({ error: 'title and eventDate required' });
    }
    const parsedDate = new Date(eventDate);
    if (!Number.isFinite(parsedDate.getTime())) {
      return res.status(400).json({ error: 'Invalid eventDate format; expected ISO timestamp or valid date string' });
    }
    const rawSym = String(symbol || 'MACRO').toUpperCase().trim();
    const cleanSym = rawSym === 'MACRO' ? 'MACRO' : normalizeSymbol(rawSym);
    if (!cleanSym) {
      return res.status(400).json({ error: 'Invalid symbol format for catalyst event' });
    }
    const hours = Number(riskWindowHours ?? 24);
    const id = randomUUID();
    db.prepare(`
      INSERT INTO market_events (id, event_type, symbol, title, event_date, impact_level, source, is_simulated, risk_window_hours, notes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `).run(
      id,
      String(eventType || 'CUSTOM').slice(0, 40),
      cleanSym,
      title.trim().slice(0, 200),
      parsedDate.toISOString(),
      ['HIGH', 'MEDIUM', 'LOW'].includes(impactLevel) ? impactLevel : 'MEDIUM',
      String(source || 'User Entered').slice(0, 80),
      Number.isFinite(hours) ? Math.min(168, Math.max(1, hours)) : 24,
      String(notes || '').slice(0, 500),
      new Date().toISOString()
    );
    res.json({ id });
  });

  app.get('/api/reports/briefings', (_req, res) => {
    const briefings = db
      .prepare(`SELECT * FROM daily_briefings ORDER BY created_at DESC LIMIT 20`)
      .all()
      .map((b: any) => ({
        id: b.id,
        reportType: b.report_type,
        sessionDate: b.session_date,
        summary: JSON.parse(b.summary_json || '{}'),
        markdownBody: b.markdown_body,
        createdAt: b.created_at,
      }));
    res.json({ briefings });
  });

  app.post('/api/reports/briefings', (req, res) => {
    const rt = req.body?.reportType === 'EOD_REPORT' ? 'EOD_REPORT' : 'DAILY_BRIEFING';
    const briefing = generateDeterministicBriefing(rt);
    addAuditLog('user', 'BRIEFING_GENERATED', rt, briefing.id);
    res.json(briefing);
  });

  // ---------------- MARKET NEWS ----------------
  app.get('/api/news', async (req, res) => {
    const search = String(req.query.search || '').toLowerCase();
    const symbol = String(req.query.symbol || '').toUpperCase();
    const sentiment = String(req.query.sentiment || '');

    // Try live Massive news if enabled (cached for 5 min unless refresh=1)
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const liveNews = await marketData.fetchMassiveNews(symbol || undefined, forceRefresh);
    if (liveNews && liveNews.length > 0) {
      db.prepare(`DELETE FROM news_articles WHERE is_simulated = 1`).run();
      const ins = db.prepare(`
        INSERT OR IGNORE INTO news_articles (id, headline, summary, source, url, symbols_json, sentiment, ai_summary, is_simulated, published_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, '', 0, ?)
      `);
      for (const n of liveNews) {
        ins.run(n.id, n.headline, n.summary, n.source, n.url, JSON.stringify(n.symbols), n.sentiment, n.publishedAt);
      }
    }

    const rows = db.prepare(`SELECT * FROM news_articles ORDER BY published_at DESC LIMIT 40`).all() as any[];
    const articles = rows
      .map((r) => ({
        id: r.id,
        headline: r.headline,
        summary: r.summary,
        source: r.source,
        url: r.url,
        symbols: JSON.parse(r.symbols_json || '[]'),
        sentiment: r.sentiment,
        aiSummary: r.ai_summary,
        isSimulated: Boolean(r.is_simulated),
        publishedAt: r.published_at,
      }))
      .filter((a) => {
        if (symbol && !a.symbols.includes(symbol)) return false;
        if (sentiment && sentiment !== 'all' && a.sentiment.toLowerCase() !== sentiment.toLowerCase()) return false;
        if (search && !a.headline.toLowerCase().includes(search) && !a.summary.toLowerCase().includes(search)) return false;
        return true;
      });

    res.json({ articles });
  });

  app.post('/api/news/summarize', async (req, res) => {
    if (!checkRateLimit('ai_news', 10, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded' });
    }
    try {
      const summaries = await summarizeNewsWithAI(req.body?.articleIds);
      res.json({ ok: true, summaries });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- ALERTS & NOTIFICATIONS ----------------
  app.get('/api/alerts', (_req, res) => {
    const alerts = db.prepare(`SELECT * FROM alerts ORDER BY created_at DESC`).all();
    const notifications = db.prepare(`SELECT * FROM notifications ORDER BY created_at DESC LIMIT 40`).all();
    res.json({ alerts, notifications });
  });

  app.post('/api/alerts', (req, res) => {
    const { name, symbol, conditionType, threshold, operator, channelInApp, channelTelegram, channelEmail, channelPush } = req.body || {};
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) {
      return res.status(400).json({ error: 'Alert name must be a non-empty string (max 120 characters).' });
    }
    if (typeof conditionType !== 'string' || !conditionType.trim() || conditionType.trim().length > 60) {
      return res.status(400).json({ error: 'conditionType must be a non-empty string.' });
    }
    let cleanSym: string | null = null;
    if (symbol !== undefined && symbol !== null && String(symbol).trim() !== '') {
      cleanSym = normalizeSymbol(symbol);
      if (!cleanSym) return res.status(400).json({ error: 'Invalid ticker symbol format.' });
    }
    const numThreshold = threshold !== undefined && threshold !== null && threshold !== '' ? Number(threshold) : null;
    if (numThreshold !== null && !Number.isFinite(numThreshold)) {
      return res.status(400).json({ error: 'threshold must be a finite number.' });
    }
    const validOps = new Set(['>=', '<=', '>', '<', '==', '!=']);
    const cleanOp = typeof operator === 'string' && validOps.has(operator) ? operator : '>=';
    const id = randomUUID();
    db.prepare(`
      INSERT INTO alerts (id, name, symbol, condition_type, threshold, operator, channel_in_app, channel_telegram, channel_email, channel_push, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `).run(
      id,
      name.trim(),
      cleanSym,
      conditionType.trim(),
      numThreshold,
      cleanOp,
      channelInApp !== false ? 1 : 0,
      channelTelegram ? 1 : 0,
      channelEmail ? 1 : 0,
      channelPush ? 1 : 0,
      new Date().toISOString()
    );
    res.json({ id });
  });

  app.patch('/api/alerts/:id', (req, res) => {
    const { enabled, threshold, name } = req.body || {};
    db.prepare(`
      UPDATE alerts
      SET enabled = COALESCE(?, enabled),
          threshold = COALESCE(?, threshold),
          name = COALESCE(?, name)
      WHERE id = ?
    `).run(enabled !== undefined ? (enabled ? 1 : 0) : null, threshold ?? null, name ?? null, req.params.id);
    res.json({ ok: true });
  });

  app.delete('/api/alerts/:id', (req, res) => {
    db.prepare(`DELETE FROM alerts WHERE id = ?`).run(req.params.id);
    res.json({ ok: true });
  });

  app.post('/api/notifications/read-all', (_req, res) => {
    db.prepare(`UPDATE notifications SET is_read = 1`).run();
    res.json({ ok: true });
  });

  // ---------------- SYSTEM MONITOR ----------------
  app.get('/api/system/health', async (_req, res) => {
    let pyHealth: any = { status: 'error' };
    try {
      pyHealth = await pythonEngine.call('health', {});
    } catch (err: any) {
      pyHealth = { status: 'error', error: err.message };
    }

    const mdStatus = marketData.getStatus();
    const brokers = brokerService.getStatusAll();
    const bot = botEngine.getState();
    const logs = db.prepare(`SELECT * FROM system_logs ORDER BY created_at DESC LIMIT 60`).all();
    const auditLogs = db.prepare(`SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 40`).all();
    const aiConfigured = isAnyAiProviderConfigured();
    const geminiConfigured = isGeminiConfigured();

    const brainStatus = aiBrain.getStatus();
    const configuredModel = getConfiguredAiModel();

    res.json({
      backend: { status: 'healthy', uptimeSec: Math.round(process.uptime()), port: PORT },
      database: { status: 'healthy', engine: 'SQLite WAL', path: 'data/quantpilot.db' },
      pythonEngine: { ...pyHealth, alive: pythonEngine.isAlive() },
      marketData: mdStatus,
      brokers,
      aiProvider: {
        status: aiConfigured ? (brainStatus.probeStatus?.ok === false ? 'probe_failed' : 'configured') : 'not_configured',
        activeProvider: brainStatus.activeProvider,
        geminiConfigured,
        openRouterConfigured: brainStatus.openRouterConfigured,
        openRouterSourceVar: brainStatus.openRouterSourceVar,
        openRouterModel: brainStatus.openRouterModel,
        openRouterFallbackModels: brainStatus.openRouterFallbackModels,
        openRouterProbe: brainStatus.openRouterProbe,
        geminiRateLimitedUntil: brainStatus.geminiRateLimitedUntil,
        sourceVar: resolveGeminiApiKey().sourceVar,
        model: brainStatus.model,
        configuredModel,
        fallbackModels: getAiModelFallbackList(configuredModel),
        modelLabel: brainStatus.modelLabel || AI_BRAIN_LABEL,
        brainMode: brainStatus.mode,
        connected: brainStatus.connected,
        probeStatus: brainStatus.probeStatus,
      },
      bot: {
        status: bot.status,
        lastScanAt: bot.lastScanAt,
        nextScanAt: bot.nextScanAt,
        errorCount: bot.errorCount,
        killSwitchActive: bot.killSwitchActive,
      },
      websocket: { connectedClients: wss.clients.size },
      systemControl: getSystemControlState(),
      trainer: autoTrainer.getStatus(),
      migrations: getMigrationHistory(db),
      logs,
      auditLogs,
    });
  });

  app.get('/api/trainer/status', (_req, res) => {
    res.json(autoTrainer.getStatus());
  });

  app.post('/api/trainer/run', async (req, res) => {
    if (!checkRateLimit('trainer_run', 10, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for training runs.' });
    }
    try {
      const result = await autoTrainer.runEpochIfReady({
        strategyId: req.body?.strategyId,
        symbols: Array.isArray(req.body?.symbols) ? req.body.symbols : undefined,
      });
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/meta/status', (_req, res) => {
    res.json(getMetaStatus());
  });

  app.post('/api/meta/retrain', async (req, res) => {
    if (!checkRateLimit('meta_retrain', 10, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for meta-model retraining.' });
    }
    try {
      const result = await retrainMetaModelIfReady({
        force: Boolean(req.body?.force),
      });
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/learning/overview', (_req, res) => {
    try {
      res.json(getLearningOverview());
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/learning/challengers', (_req, res) => {
    try {
      res.json(getChallengersAndEvents());
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/learning/weekly-review', (req, res) => {
    if (!checkRateLimit('learning_weekly_review', 12, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for weekly review generation.' });
    }
    try {
      const windowDays = Math.min(90, Math.max(1, Number(req.body?.windowDays ?? 7)));
      const review = generateWeeklyPerformanceReview({ windowDays, source: 'manual' });
      res.json({ ok: true, review });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- PHASE 1: DATA QUALITY & SYSTEM RELIABILITY ----------------
  app.get('/api/data-quality', async (_req, res) => {
    try {
      const events = db.prepare(`SELECT * FROM data_quality_events ORDER BY created_at DESC LIMIT 40`).all().map((e: any) => ({
        ...e,
        issues: JSON.parse(e.issues_json || '[]'),
        isSimulated: Boolean(e.is_simulated),
      }));
      const targetSymbols = ['SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'BTC-USD', 'ETH-USD', 'SOL-USD'];
      const externalBars = marketData.isLiveEnabled() ? await marketData.fetchBatchBars(targetSymbols, 140) : undefined;
      const audit = await pythonEngine.call('audit_universe_data', {
        symbols: targetSymbols,
        externalBars,
      });
      res.json({
        status: marketData.getStatus(),
        audit,
        events,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/data-quality/audit', async (req, res) => {
    try {
      const { symbols, bars, symbol, isSimulated, referenceNow, maxStaleHours } = req.body || {};
      if (Array.isArray(bars) && symbol) {
        const cleanSym = normalizeSymbol(symbol);
        if (!cleanSym) return res.status(400).json({ error: 'Invalid symbol format' });
        const result = await marketData.recordAndCheckIntegrity(
          cleanSym,
          'manual_audit',
          bars,
          Boolean(isSimulated),
          { referenceNow, maxStaleHours }
        );
        return res.json({ mode: 'custom_bars', result });
      }
      const cleanSyms = Array.isArray(symbols) && symbols.length
        ? symbols.map((s: any) => normalizeSymbol(s)).filter((s): s is string => Boolean(s))
        : undefined;
      const externalBars = marketData.isLiveEnabled()
        ? await marketData.fetchBatchBars(cleanSyms || ['SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'BTC-USD', 'ETH-USD', 'SOL-USD'], 140)
        : undefined;
      const audit = await pythonEngine.call('audit_universe_data', {
        symbols: cleanSyms,
        externalBars,
      });
      res.json({ mode: 'universe', audit });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/system/reliability', (_req, res) => {
    const control = getSystemControlState();
    const snapshots = db.prepare(`SELECT * FROM system_health_snapshots ORDER BY created_at DESC LIMIT 15`).all().map((s: any) => ({
      ...s,
      reconciliationOk: Boolean(s.reconciliation_ok),
      details: JSON.parse(s.details_json || '{}'),
    }));
    const backups = db.prepare(`SELECT * FROM backup_records ORDER BY created_at DESC LIMIT 15`).all().map((b: any) => ({
      ...b,
      verified: Boolean(b.verified),
    }));
    const botRow = db.prepare(`SELECT status, heartbeat_at, error_count, kill_switch_active FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    res.json({
      control,
      migrations: getMigrationHistory(db),
      snapshots,
      backups,
      heartbeats: {
        botStatus: botRow?.status || 'STOPPED',
        botHeartbeatAt: botRow?.heartbeat_at || null,
        workerAlive: pythonEngine.isAlive(),
        workerHeartbeatAt: control.workerHeartbeatAt,
      },
    });
  });

  app.post('/api/system/recovery-check', async (_req, res) => {
    try {
      const report = await runStartupRecovery();
      res.json(report);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/system/backup', async (req, res) => {
    if (!checkRateLimit('system_backup', 6, 10 * 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for manual database backups.' });
    }
    try {
      const record = await createVerifiedBackup('manual');
      res.json({ ok: true, backup: record });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/system/response-level', (req, res) => {
    const { responseLevel, newEntriesBlocked, blockReason } = req.body || {};
    const valid = ['NORMAL', 'CAUTION', 'RESTRICTED', 'HARD_STOP'];
    if (!valid.includes(responseLevel)) {
      return res.status(400).json({ error: 'Invalid responseLevel' });
    }
    const updated = setSystemResponseState({
      responseLevel,
      newEntriesBlocked: Boolean(newEntriesBlocked),
      blockReason: String(blockReason || ''),
      actor: 'user',
    });
    res.json({ ok: true, control: updated });
  });

  // ---------------- PHASE 2: MARKET REGIME ENGINE ----------------
  app.get('/api/regime/overview', async (_req, res) => {
    try {
      const regTargets = ['SPY', 'QQQ', 'IWM', 'BTC-USD', 'ETH-USD', 'TLT', 'GLD'];
      const externalBars = marketData.isLiveEnabled() ? await marketData.fetchBatchBars(regTargets, 260) : undefined;
      const overview = await pythonEngine.call('regime_overview', { externalBars });
      const persisted = db.prepare(`SELECT * FROM market_regimes ORDER BY computed_at DESC LIMIT 20`).all().map((r: any) => ({
        ...r,
        suitableStrategies: JSON.parse(r.suitable_strategies_json || '[]'),
        unsuitableStrategies: JSON.parse(r.unsuitable_strategies_json || '[]'),
        reasons: JSON.parse(r.reasons_json || '[]'),
      }));
      res.json({ ...overview, persisted });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/regime/analyze', async (req, res) => {
    try {
      const symbol = normalizeSymbol(req.body?.symbol || 'SPY');
      if (!symbol) return res.status(400).json({ error: 'Invalid symbol format' });
      const timeframe = String(req.body?.timeframe || '1D');
      const externalBars = marketData.isLiveEnabled() ? await marketData.fetchBatchBars([symbol, 'SPY'], 260, 2) : undefined;
      const result = await pythonEngine.call('detect_regime', { symbol, timeframe, externalBars });
      db.prepare(`
        INSERT INTO market_regimes (
          id, symbol, timeframe, regime, confidence, trend_strength, volatility_class, risk_environment,
          risk_multiplier, suitable_strategies_json, unsuitable_strategies_json, reasons_json, metrics_json,
          config_version, is_simulated, computed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        result.symbol,
        result.timeframe,
        result.regime,
        result.confidence,
        result.trendStrength,
        result.volatilityClass,
        result.riskEnvironment,
        result.riskMultiplier,
        JSON.stringify(result.suitableStrategies || []),
        JSON.stringify(result.unsuitableStrategies || []),
        JSON.stringify(result.reasons || []),
        JSON.stringify(result.metrics || {}),
        result.version || 'regime_v2.0',
        result.isSimulated ? 1 : 0,
        new Date().toISOString()
      );
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- PHASE 3: STRATEGY VALIDATION CENTER ----------------
  app.get('/api/validation/runs', (_req, res) => {
    const runs = db.prepare(`SELECT * FROM strategy_validation_runs ORDER BY created_at DESC LIMIT 25`).all().map((r: any) => {
      const folds = db.prepare(`SELECT * FROM walk_forward_results WHERE validation_run_id = ? ORDER BY fold_index ASC`).all(r.id);
      return {
        id: r.id,
        strategyId: r.strategy_id,
        strategyName: r.strategy_name,
        strategyVersion: r.strategy_version,
        symbols: JSON.parse(r.symbols_json || '[]'),
        timeframe: r.timeframe,
        verdict: r.verdict,
        verdictReasons: JSON.parse(r.verdict_reasons_json || '[]'),
        summary: JSON.parse(r.summary_json || '{}'),
        sensitivityGrid: JSON.parse(r.sensitivity_json || '[]'),
        regimePerformance: JSON.parse(r.regime_perf_json || '[]'),
        walkForwardFolds: folds.map((f: any) => ({
          fold: f.fold_index,
          trainRange: f.train_range,
          testRange: f.test_range,
          selectedStopLossPct: f.selected_stop_loss,
          inSampleReturnPct: f.in_sample_return_pct,
          inSampleSharpe: f.in_sample_sharpe,
          outOfSampleReturnPct: f.oos_return_pct,
          outOfSampleSharpe: f.oos_sharpe,
          outOfSampleDrawdownPct: f.oos_drawdown_pct,
          outOfSampleTrades: f.oos_trades,
        })),
        createdAt: r.created_at,
      };
    });
    res.json({ runs });
  });

  app.post('/api/validation/run', async (req, res) => {
    if (!checkRateLimit('validation_run', 10, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for strategy validation runs.' });
    }
    try {
      const strategyId = String(req.body?.strategyId || 'strat_momentum');
      const stratRow = db.prepare(`SELECT * FROM strategies WHERE id = ?`).get(strategyId) as any;
      const strategyPayload = stratRow
        ? {
            id: stratRow.id,
            key: stratRow.key,
            name: stratRow.name,
            version: stratRow.version,
            timeframe: stratRow.timeframe,
            parameters: JSON.parse(stratRow.parameters_json || '{}'),
          }
        : undefined;

      const rawSymbols: unknown[] = Array.isArray(req.body?.symbols) && req.body.symbols.length
        ? req.body.symbols
        : ['NVDA', 'AAPL', 'MSFT', 'SPY'];
      const symbols = rawSymbols.map((s) => normalizeSymbol(s)).filter((s): s is string => Boolean(s));
      if (symbols.length === 0) {
        return res.status(400).json({ error: 'At least one valid symbol is required for validation' });
      }
      const periodDays = Math.min(320, Math.max(180, Number(req.body?.periodDays || 260)));
      const walkForwardFolds = Math.min(5, Math.max(2, Number(req.body?.walkForwardFolds || 3)));
      const feeBps = Number(req.body?.feeBps ?? 5);
      const slippageBps = Number(req.body?.slippageBps ?? 5);

      const valSymsAll = [...symbols, 'SPY'];
      const storedValBars = marketData.getStoredRealBarsBatch(valSymsAll, strategyPayload?.timeframe || String(req.body?.timeframe || '1D'), 380);
      const allValStored = valSymsAll.every((s) => (storedValBars[s]?.length || 0) >= 250);
      const externalBars = allValStored
        ? storedValBars
        : marketData.isLiveEnabled()
        ? await marketData.fetchBatchBars(valSymsAll, Math.min(365, periodDays + 60))
        : undefined;

      const result = await pythonEngine.call('validate_strategy', {
        strategyId,
        strategy: strategyPayload,
        symbols,
        timeframe: strategyPayload?.timeframe || String(req.body?.timeframe || '1D'),
        periodDays,
        walkForwardFolds,
        feeBps,
        slippageBps,
        externalBars,
      });

      const runId = randomUUID();
      const now = new Date().toISOString();
      const tx = db.transaction(() => {
        db.prepare(`
          INSERT INTO strategy_validation_runs (
            id, strategy_id, strategy_name, strategy_version, symbols_json, timeframe, verdict,
            verdict_reasons_json, summary_json, sensitivity_json, regime_perf_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          runId,
          result.strategyId,
          result.strategyName,
          result.strategyVersion || 1,
          JSON.stringify(result.symbols || symbols),
          result.timeframe || '1D',
          result.verdict,
          JSON.stringify(result.verdictReasons || []),
          JSON.stringify({ ...(result.summary || {}), checks: result.checks || {} }),
          JSON.stringify(result.sensitivityGrid || []),
          JSON.stringify(result.regimePerformance || []),
          now
        );

        const insFold = db.prepare(`
          INSERT INTO walk_forward_results (
            id, validation_run_id, fold_index, train_range, test_range, selected_stop_loss,
            in_sample_return_pct, in_sample_sharpe, oos_return_pct, oos_sharpe, oos_drawdown_pct, oos_trades
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const f of result.walkForwardFolds || []) {
          insFold.run(
            randomUUID(),
            runId,
            f.fold,
            f.trainRange,
            f.testRange,
            f.selectedStopLossPct,
            f.inSampleReturnPct,
            f.inSampleSharpe,
            f.outOfSampleReturnPct,
            f.outOfSampleSharpe,
            f.outOfSampleDrawdownPct,
            f.outOfSampleTrades
          );
        }
      });
      tx();

      addAuditLog('user', 'STRATEGY_VALIDATION_RUN', result.strategyId, `Verdict: ${result.verdict}`);
      res.json({ id: runId, createdAt: now, ...result });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- PHASE 4: MONTE CARLO RISK SIMULATOR ----------------
  app.get('/api/monte-carlo/runs', (_req, res) => {
    const runs = db.prepare(`SELECT * FROM monte_carlo_runs ORDER BY created_at DESC LIMIT 20`).all().map((r: any) => {
      const percentilesRows = db.prepare(`SELECT * FROM monte_carlo_percentiles WHERE monte_carlo_run_id = ?`).all(r.id) as any[];
      const percentiles: Record<string, any> = {};
      for (const p of percentilesRows) {
        percentiles[p.metric_name] = { p5: p.p5, p25: p.p25, p50: p.p50, p75: p.p75, p95: p.p95 };
      }
      const summary = JSON.parse(r.summary_json || '{}');
      return {
        id: r.id,
        sourceLabel: r.source_label,
        strategyId: r.strategy_id,
        method: r.method,
        seed: r.seed,
        simulations: r.simulations,
        blockSize: r.block_size,
        horizonTrades: r.horizon_trades,
        initialCapital: r.initial_capital,
        probabilities: {
          dailyLossLimitBreachPct: r.breach_daily_prob,
          maxDrawdownBreachPct: r.breach_dd_prob,
          riskOfRuinPct: r.ruin_prob,
        },
        percentiles,
        thresholds: summary.thresholds || {},
        sampleTrades: summary.sampleTrades || 0,
        disclosure: summary.disclosure || '',
        fanCurve: JSON.parse(r.fan_curve_json || '[]'),
        createdAt: r.created_at,
      };
    });
    res.json({ runs });
  });

  app.post('/api/monte-carlo/run', async (req, res) => {
    if (!checkRateLimit('monte_carlo_run', 20, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for Monte Carlo simulations.' });
    }
    try {
      const riskCfg = getSetting<Record<string, any>>('risk', {});
      let trades: any[] = Array.isArray(req.body?.trades) ? req.body.trades : [];
      let sourceLabel = String(req.body?.sourceLabel || 'Active Backtest Trades');

      if (trades.length === 0 && req.body?.source === 'paper_trades') {
        const rows = db.prepare(`SELECT pnl, side FROM trades WHERE account_id = 'paper_primary' ORDER BY exit_date ASC`).all() as any[];
        trades = rows.map((t) => ({ pnl: Number(t.pnl || 0), side: t.side || 'LONG' }));
        sourceLabel = 'Paper Trade Ledger';
      } else if (trades.length === 0) {
        const latestBt = db.prepare(`SELECT strategy_name, result_json FROM backtests ORDER BY created_at DESC LIMIT 1`).get() as any;
        if (latestBt) {
          const parsed = JSON.parse(latestBt.result_json || '{}');
          trades = parsed.trades || [];
          sourceLabel = `Latest Backtest (${latestBt.strategy_name})`;
        }
      }

      const simulations = Math.min(5000, Math.max(50, Math.round(Number(req.body?.simulations ?? 500))));
      const blockSize = Math.min(25, Math.max(1, Math.round(Number(req.body?.blockSize ?? 3))));
      const horizonTrades = Math.min(1000, Math.max(5, Math.round(Number(req.body?.horizonTrades ?? Math.max(30, trades.length || 30)))));
      const initialCapital = Math.max(100, Number(req.body?.initialCapital ?? 100000));

      const result = await pythonEngine.call('monte_carlo', {
        trades,
        sourceLabel,
        strategyId: req.body?.strategyId || null,
        method: req.body?.method || 'block_bootstrap',
        seed: Number(req.body?.seed ?? 42),
        simulations,
        blockSize,
        horizonTrades,
        initialCapital,
        positionWeight: Number(req.body?.positionWeight ?? 0.2),
        returnsArePortfolio: Boolean(req.body?.source === 'paper_trades'),
        dailyLossLimitPct: Number(riskCfg.maxDailyLossPct ?? 2.0),
        maxDrawdownLimitPct: Number(riskCfg.maxDrawdownPct ?? 5.0),
        ruinDrawdownPct: Number(req.body?.ruinDrawdownPct ?? 20.0),
      });

      if (result.status !== 'OK') {
        return res.status(400).json(result);
      }

      const runId = randomUUID();
      const now = new Date().toISOString();
      const tx = db.transaction(() => {
        db.prepare(`
          INSERT INTO monte_carlo_runs (
            id, source_label, strategy_id, method, seed, simulations, block_size, horizon_trades,
            initial_capital, breach_daily_prob, breach_dd_prob, ruin_prob, summary_json, fan_curve_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          runId,
          result.sourceLabel,
          result.strategyId || null,
          result.method,
          result.seed,
          result.simulations,
          result.blockSize,
          result.horizonTrades,
          result.initialCapital,
          result.probabilities.dailyLossLimitBreachPct,
          result.probabilities.maxDrawdownBreachPct,
          result.probabilities.riskOfRuinPct,
          JSON.stringify({
            thresholds: result.thresholds,
            sampleTrades: result.sampleTrades,
            disclosure: result.disclosure,
          }),
          JSON.stringify(result.fanCurve || []),
          now
        );

        const insP = db.prepare(`
          INSERT INTO monte_carlo_percentiles (id, monte_carlo_run_id, metric_name, p5, p25, p50, p75, p95)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const [metricName, vals] of Object.entries<any>(result.percentiles || {})) {
          insP.run(randomUUID(), runId, metricName, vals.p5, vals.p25, vals.p50, vals.p75, vals.p95);
        }
      });
      tx();

      addAuditLog('user', 'MONTE_CARLO_RUN', result.sourceLabel, `Sims=${result.simulations}, Seed=${result.seed}`);
      res.json({ id: runId, createdAt: now, ...result });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- PHASE 5: PORTFOLIO INTELLIGENCE ----------------
  app.get('/api/portfolio/intelligence', async (req, res) => {
    try {
      const account = getPaperAccountSummary();
      const riskCfg = getSetting<Record<string, any>>('risk', {});
      const rawCandidate = req.query.candidateSymbol ? String(req.query.candidateSymbol).trim() : '';
      let candidateSymbol = '';
      if (rawCandidate) {
        const norm = normalizeSymbol(rawCandidate);
        if (!norm) return res.status(400).json({ error: 'Invalid candidateSymbol format' });
        candidateSymbol = norm;
      }

      const intelSymbols = Array.from(
        new Set([
          'SPY',
          ...account.positions.map((p: any) => p.symbol),
          ...(candidateSymbol ? [candidateSymbol] : ['NVDA', 'AAPL', 'TLT']),
        ])
      );
      const externalBars = marketData.isLiveEnabled() ? await marketData.fetchBatchBars(intelSymbols, 160) : undefined;

      const intel = await pythonEngine.call('portfolio_intelligence', {
        account: {
          totalEquity: account.totalEquity,
          cashBalance: account.cashBalance,
          dailyPnl: account.dailyPnl,
          peakEquity: account.peakEquity,
        },
        positions: account.positions,
        riskConfig: riskCfg,
        candidateSymbol,
        externalBars,
      });

      const now = new Date().toISOString();
      const tx = db.transaction(() => {
        db.prepare(`
          INSERT INTO correlation_snapshots (
            id, symbols_json, matrix_json, avg_correlation, max_pairwise_corr,
            portfolio_volatility_pct, portfolio_beta, herfindahl_index, recorded_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          randomUUID(),
          JSON.stringify(intel.symbols || []),
          JSON.stringify(intel.correlationMatrix60D || {}),
          intel.metrics?.averageCorrelation ?? 0,
          intel.metrics?.maxPairwiseCorrelation ?? 0,
          intel.metrics?.portfolioVolatilityPct ?? 0,
          intel.metrics?.portfolioBetaVsSpy ?? 0,
          intel.metrics?.herfindahlIndex ?? 0,
          now
        );

        const insExp = db.prepare(`
          INSERT INTO portfolio_exposures (id, dimension, bucket, market_value, weight_pct, risk_contribution_pct, recorded_at)
          VALUES (?, ?, ?, ?, ?, 0, ?)
        `);
        for (const e of (intel.exposures || []).slice(0, 40)) {
          insExp.run(randomUUID(), e.dimension, e.bucket, e.marketValue, e.weightPct, now);
        }
      });
      tx();

      res.json({ ...intel, recordedAt: now });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- SETTINGS & CONNECTIONS ----------------
  app.get('/api/settings', (_req, res) => {
    const rows = db.prepare(`SELECT key, category, value_json, updated_at FROM settings`).all() as any[];
    const out: Record<string, any> = {};
    for (const r of rows) {
      out[r.key] = JSON.parse(r.value_json);
    }
    res.json({ settings: out });
  });

  app.put('/api/settings/:key', (req, res) => {
    const key = req.params.key;
    const allowed = ['general', 'trading', 'risk', 'ai', 'notifications', 'security'];
    if (!allowed.includes(key)) return res.status(400).json({ error: 'Invalid settings category' });
    if (!isPlainObject(req.body)) {
      return res.status(400).json({ error: 'Settings payload must be a JSON object' });
    }
    const prev = getSetting<Record<string, any>>(key, {});
    let merged: Record<string, any> =
      key === 'risk'
        ? sanitizeRiskConfig(prev, req.body)
        : { ...stripUnsafeKeys(prev), ...stripUnsafeKeys(req.body) };
    if (key === 'security') {
      // Paper-trading safety lock cannot be disabled through settings mutations
      merged.liveTradingLocked = true;
    }
    setSetting(key, key, merged);
    addAuditLog('user', 'SETTINGS_UPDATE', key, 'Updated configuration');
    res.json({ ok: true, value: merged });
  });

  app.get('/api/connections', (_req, res) => {
    const rows = db.prepare(`SELECT id, provider, mode, enabled, status, config_json, credentials_enc, last_checked_at, last_error FROM broker_connections`).all() as any[];
    const mdStatus = marketData.getStatus();
    const brokers = brokerService.getStatusAll();
    const massiveCfg = marketData.getMassiveConfig();

    // Never send raw secrets back to the browser — only masked boolean flags!
    const connections = rows.map((r) => {
      let hasCredentials = false;
      let credentialsUnreadable = false;
      let credentialsSource: 'env' | 'vault' | 'none' = 'none';

      if (r.provider === 'massive') {
        const hasEnv = Boolean(process.env.MASSIVE_API_KEY?.trim());
        credentialsUnreadable = massiveCfg.credentialsUnreadable && !hasEnv;
        hasCredentials = Boolean(massiveCfg.apiKey);
        credentialsSource = hasEnv ? 'env' : massiveCfg.apiKey ? 'vault' : 'none';
      } else if (r.provider === 'snaptrade') {
        const saved = brokerService.getCreds('snaptrade');
        const hasEnv = Boolean(process.env.SNAPTRADE_CLIENT_ID?.trim() && process.env.SNAPTRADE_CONSUMER_KEY?.trim());
        const hasVault = Boolean(saved.creds.clientId && saved.creds.consumerKey);
        credentialsUnreadable = saved.credentialsUnreadable && !hasEnv;
        hasCredentials = hasEnv || hasVault;
        credentialsSource = hasEnv ? 'env' : hasVault ? 'vault' : 'none';
      }

      return {
        id: r.id,
        provider: r.provider,
        mode: r.mode,
        enabled: Boolean(r.enabled),
        status: r.status,
        config: JSON.parse(r.config_json || '{}'),
        hasCredentials,
        credentialsUnreadable,
        credentialsSource,
        lastCheckedAt: r.last_checked_at,
        lastError: r.last_error,
      };
    });

    const brainStatus = aiBrain.getStatus();
    const notifications = {
      telegramConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim() && process.env.TELEGRAM_CHAT_ID?.trim()),
      webhookConfigured: Boolean(process.env.ALERT_WEBHOOK_URL?.trim()),
    };

    res.json({
      connections,
      marketData: mdStatus,
      brokers,
      aiBrain: {
        configured: brainStatus.configured,
        geminiConfigured: brainStatus.geminiConfigured,
        openRouterConfigured: brainStatus.openRouterConfigured,
        openRouterSourceVar: brainStatus.openRouterSourceVar,
        openRouterModel: brainStatus.openRouterModel,
        openRouterProbe: brainStatus.openRouterProbe,
        activeProvider: brainStatus.activeProvider,
        geminiRateLimitedUntil: brainStatus.geminiRateLimitedUntil,
        connected: brainStatus.connected,
        active: brainStatus.active,
        mode: brainStatus.mode,
        model: brainStatus.model,
        modelLabel: brainStatus.modelLabel,
        lastVerifiedAt: brainStatus.lastVerifiedAt,
        lastError: brainStatus.lastError,
        stats: brainStatus.stats,
      },
      notifications,
    });
  });

  app.post('/api/connections/connect-all', async (req, res) => {
    if (!checkRateLimit('conn_connect_all', 6, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded. Wait a minute before re-testing all connections.' });
    }
    try {
      const results = await connectAllConfiguredProviders('manual');
      addAuditLog('user', 'CONNECTIONS_VERIFY_ALL', 'all', JSON.stringify({
        massive: results.massive?.status,
        snaptrade: results.snaptrade?.status,
        gemini: results.gemini?.status,
      }));
      res.json({ ok: true, results, marketData: marketData.getStatus(), aiBrain: aiBrain.getStatus() });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Failed to verify connections' });
    }
  });

  app.post('/api/connections/:provider', async (req, res) => {
    if (!checkRateLimit('conn_mutate', 15, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for connection changes.' });
    }
    const provider = req.params.provider;
    const { enabled, config, credentials } = req.body || {};
    const existing = db.prepare(`SELECT * FROM broker_connections WHERE provider = ?`).get(provider) as any;
    if (!existing) return res.status(404).json({ error: 'Unknown provider' });
    if (config !== undefined && (typeof config !== 'object' || config === null || Array.isArray(config))) {
      return res.status(400).json({ error: 'Invalid config object' });
    }
    if (credentials !== undefined && (typeof credentials !== 'object' || credentials === null || Array.isArray(credentials))) {
      return res.status(400).json({ error: 'Invalid credentials object' });
    }

    const prevCfg = JSON.parse(existing.config_json || '{}');
    const nextCfg = { ...prevCfg, ...(config || {}) };

    if (provider === 'massive') {
      if (nextCfg.baseUrl) {
        const validRest = validateMassiveRestUrl(String(nextCfg.baseUrl));
        if (!validRest.ok) return res.status(400).json({ error: `Invalid Massive REST URL: ${validRest.error}` });
        nextCfg.baseUrl = validRest.url;
      }
      if (nextCfg.wsUrl) {
        const validWs = validateMassiveWsUrl(String(nextCfg.wsUrl));
        if (!validWs.ok) return res.status(400).json({ error: `Invalid Massive WebSocket URL: ${validWs.error}` });
        nextCfg.wsUrl = validWs.url;
      }
    }

    const cleanCreds: Record<string, string> = {};
    if (credentials && typeof credentials === 'object') {
      for (const [k, v] of Object.entries(credentials)) {
        if (typeof v === 'string' && v.trim()) {
          cleanCreds[k] = v.trim();
        }
      }
    }

    const hasNewCreds = Object.keys(cleanCreds).length > 0;
    const encCreds = hasNewCreds ? encryptSecret(JSON.stringify(cleanCreds)) : existing.credentials_enc;
    db.prepare(`
      UPDATE broker_connections
      SET enabled = COALESCE(?, enabled),
          status = CASE WHEN ? = 1 AND status = 'error' THEN 'configured' ELSE status END,
          config_json = ?,
          credentials_enc = ?,
          last_checked_at = ?
      WHERE provider = ?
    `).run(enabled !== undefined ? (enabled ? 1 : 0) : null, hasNewCreds ? 1 : 0, JSON.stringify(nextCfg), encCreds, new Date().toISOString(), provider);

    addAuditLog('user', 'CONNECTION_UPDATE', provider, 'Updated provider settings (credentials encrypted server-side)');
    res.json({ ok: true });
  });

  app.delete('/api/connections/:provider', (req, res) => {
    if (!checkRateLimit('conn_mutate', 15, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for connection changes.' });
    }
    const provider = req.params.provider;
    const existing = db.prepare(`SELECT * FROM broker_connections WHERE provider = ?`).get(provider) as any;
    if (!existing) return res.status(404).json({ error: 'Unknown provider' });
    const resetStatus = provider === 'massive' ? 'demo_fallback' : 'not_configured';
    db.prepare(`
      UPDATE broker_connections
      SET enabled = 0,
          status = ?,
          credentials_enc = NULL,
          last_error = NULL,
          last_checked_at = ?
      WHERE provider = ?
    `).run(resetStatus, new Date().toISOString(), provider);
    addAuditLog('user', 'CONNECTION_DISCONNECT', provider, 'Cleared vault credentials and disabled provider');
    res.json({ ok: true, status: resetStatus, message: `Cleared saved vault credentials for ${provider}.` });
  });

  app.post('/api/connections/:provider/test', async (req, res) => {
    if (!checkRateLimit(`conn_test_${req.params.provider}`, 12, 60_000, req)) {
      return res.status(429).json({ error: 'Rate limit exceeded for connection tests. Wait a minute before retrying.' });
    }
    const provider = req.params.provider;
    if (provider === 'massive') {
      const result = await marketData.testMassiveConnection(req.body?.apiKey, req.body?.baseUrl);
      return res.json(result);
    }
    if (provider === 'snaptrade') {
      const result = await brokerService.testSnapTrade(req.body?.clientId, req.body?.consumerKey);
      return res.json(result);
    }
    res.status(404).json({ error: 'Unknown provider' });
  });

  // ---------------- VITE / STATIC SERVING ----------------
  if (IS_PROD) {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use('/api/*', (_req, res) => {
      res.status(404).json({ error: 'API endpoint not found' });
    });
    app.use(express.static(distDir, { maxAge: '1h', index: false }));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: { server },
        allowedHosts: ['.run.app', 'localhost', '127.0.0.1'],
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  // Handle malformed JSON payloads and unexpected errors without leaking stack traces
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && (err as { status?: number }).status === 400))) {
      return res.status(400).json({ error: 'Invalid JSON payload' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request payload too large' });
    }
    console.error('[Express] Unhandled request error:', err?.message || String(err));
    if (res.headersSent) return;
    res.status(500).json({ error: 'Internal server error' });
  });

  server.listen(PORT, '0.0.0.0', () => {
    addSystemLog('INFO', 'Server', `QuantPilot listening on http://0.0.0.0:${PORT}`);
    console.log(`QuantPilot server running on http://0.0.0.0:${PORT}`);
  });

  const handleShutdown = (sig: string) => {
    console.log(`[Shutdown] Received ${sig}, stopping QuantPilot cleanly...`);
    try {
      botEngine.clearTimersOnly();
      autoTrainer.stopScheduler();
    } catch {
      // ignore
    }
    pythonEngine.shutdown();
    wss.close();
    server.close(() => {
      try {
        db.pragma('wal_checkpoint(TRUNCATE)');
        db.close();
      } catch {
        // ignore
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2500).unref();
  };

  process.on('SIGTERM', () => handleShutdown('SIGTERM'));
  process.on('SIGINT', () => handleShutdown('SIGINT'));
  process.on('unhandledRejection', (reason: any) => {
    console.error('[Process] Unhandled rejection:', reason?.message || String(reason));
  });
}

bootstrap().catch((err) => {
  console.error('Failed to start QuantPilot server:', err);
  process.exit(1);
});
