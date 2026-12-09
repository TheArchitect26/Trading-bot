import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { randomUUID } from 'crypto';
import { addAuditLog, addSystemLog, db, getPaperAccountSummary, getSetting, setSetting } from './db';
import { marketData } from './providers/marketData';
import { brokerService } from './providers/brokers';
import {
  applyStyleAdaptations,
  getBotStyleConfig,
  getDailyBudgetPerformance,
  STYLE_PRESETS,
  type StyleAdaptationDiff,
  type TradingStyle,
} from './tradingStyles';

export const AI_BRAIN_MODEL = 'gemini-4-hydrogen';
export const AI_BRAIN_LABEL = 'Gemini 4 Flash';

export interface AIBrainConfig {
  enabled: boolean;
  signalGateEnabled: boolean;
  learningEnabled: boolean;
  /** Backwards-compatible alias kept in sync with learningEnabled */
  trainingGuidanceEnabled: boolean;
  vetoConfidenceThreshold: number;
  model: string;
}

export interface AIBrainSignalReview {
  used: boolean;
  verdict: 'APPROVE' | 'CAUTION' | 'VETO';
  confidencePct: number;
  sizeMultiplier: number;
  thesis: string;
  riskFlags: string[];
  latencyMs: number;
  error?: string;
}

export interface LearningLesson {
  id: string;
  tradingStyle: TradingStyle;
  category: 'ENTRY' | 'EXIT' | 'RISK' | 'SYMBOL' | 'REGIME';
  symbol: string | null;
  lesson: string;
  confidencePct: number;
  tradesAnalyzed: number;
  appliedChanges: StyleAdaptationDiff[];
  active: boolean;
  model: string;
  createdAt: string;
}

export interface LearningCycleResult {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  style?: TradingStyle;
  summary?: string;
  confidencePct?: number;
  tradesAnalyzed?: number;
  lessonsSaved?: LearningLesson[];
  appliedChanges?: StyleAdaptationDiff[];
  autoAdaptApplied?: boolean;
  latencyMs?: number;
}

type BrainBroadcastFn = (event: string, payload: any) => void;

const GEMINI_ENV_ALIASES = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY', 'GEMINI_KEY'];
const PLACEHOLDER_KEYS = new Set(['MY_GEMINI_API_KEY', 'YOUR_GEMINI_API_KEY', 'REPLACE_ME', 'CHANGEME']);
const VALID_CATEGORIES = new Set(['ENTRY', 'EXIT', 'RISK', 'SYMBOL', 'REGIME']);

function cleanSecret(val?: string | null): string {
  if (!val) return '';
  let cleaned = val.trim().replace(/^["']|["']$/g, '').trim();
  // Strip accidental "GEMINI_API_KEY=" / "GOOGLE_API_KEY=" prefix if pasted into a host value field
  cleaned = cleaned.replace(/^(?:export\s+)?(?:GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENAI_API_KEY)\s*=\s*/i, '').trim();
  cleaned = cleaned.replace(/^["']|["']$/g, '').trim();
  return cleaned;
}

export function resolveGeminiApiKey(): { key: string; sourceVar: string | null } {
  for (const name of GEMINI_ENV_ALIASES) {
    const candidate = cleanSecret(process.env[name]);
    if (candidate && !PLACEHOLDER_KEYS.has(candidate.toUpperCase())) {
      return { key: candidate, sourceVar: name };
    }
  }
  // Fallback for accidental leading/trailing whitespace or lowercase variable names in host panels
  const aliasSet = new Set(GEMINI_ENV_ALIASES);
  for (const envName of Object.keys(process.env)) {
    const normalized = envName.trim().toUpperCase();
    if (!aliasSet.has(normalized)) continue;
    const candidate = cleanSecret(process.env[envName]);
    if (candidate && !PLACEHOLDER_KEYS.has(candidate.toUpperCase())) {
      return { key: candidate, sourceVar: normalized };
    }
  }
  return { key: '', sourceVar: null };
}

export function getGeminiApiKey(): string {
  return resolveGeminiApiKey().key;
}

export function isGeminiConfigured(): boolean {
  return Boolean(resolveGeminiApiKey().key);
}

function getClient(): GoogleGenAI | null {
  const apiKey = getGeminiApiKey();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function mapLessonRow(r: any): LearningLesson {
  let appliedChanges: StyleAdaptationDiff[] = [];
  if (r.applied_changes_json) {
    try {
      const parsed = JSON.parse(r.applied_changes_json);
      if (Array.isArray(parsed)) appliedChanges = parsed;
    } catch {
      appliedChanges = [];
    }
  }
  return {
    id: r.id,
    tradingStyle: (r.trading_style || 'DAY_TRADING') as TradingStyle,
    category: (VALID_CATEGORIES.has(String(r.category)) ? r.category : 'ENTRY') as LearningLesson['category'],
    symbol: r.symbol || null,
    lesson: r.lesson,
    confidencePct: Number(r.confidence_pct ?? 70),
    tradesAnalyzed: Number(r.trades_analyzed ?? 0),
    appliedChanges,
    active: Boolean(r.active),
    model: r.model || AI_BRAIN_MODEL,
    createdAt: r.created_at,
  };
}

class QuantAIBrain {
  private broadcaster: BrainBroadcastFn = () => {};
  private onStyleAdaptedHook: (() => void) | null = null;
  private lastVerifiedAt: string | null = null;
  private lastVerifyOk: boolean | null = null;
  private lastError: string | null = null;
  private lastSignalCallAt = 0;
  private lastLearnCallAt = 0;
  private isLearningRunning = false;

  public setBroadcaster(fn: BrainBroadcastFn) {
    this.broadcaster = fn;
  }

  public setOnStyleAdapted(fn: () => void) {
    this.onStyleAdaptedHook = fn;
  }

  public getConfig(): AIBrainConfig {
    const raw = getSetting<Record<string, any>>('ai', {});
    const learningEnabled =
      raw.learningEnabled !== undefined
        ? Boolean(raw.learningEnabled)
        : raw.trainingGuidanceEnabled !== false;
    return {
      enabled: raw.enabled !== false,
      signalGateEnabled: raw.signalGateEnabled !== false,
      learningEnabled,
      trainingGuidanceEnabled: learningEnabled,
      vetoConfidenceThreshold: Math.min(95, Math.max(50, Number(raw.vetoConfidenceThreshold ?? 70))),
      model: AI_BRAIN_MODEL,
    };
  }

  public updateConfig(patch: Partial<AIBrainConfig>): AIBrainConfig {
    const prev = getSetting<Record<string, any>>('ai', {});
    const next: Record<string, any> = { ...prev, model: AI_BRAIN_MODEL };
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (typeof patch.signalGateEnabled === 'boolean') next.signalGateEnabled = patch.signalGateEnabled;
    if (typeof patch.learningEnabled === 'boolean') {
      next.learningEnabled = patch.learningEnabled;
      next.trainingGuidanceEnabled = patch.learningEnabled;
    } else if (typeof patch.trainingGuidanceEnabled === 'boolean') {
      next.learningEnabled = patch.trainingGuidanceEnabled;
      next.trainingGuidanceEnabled = patch.trainingGuidanceEnabled;
    }
    if (patch.vetoConfidenceThreshold !== undefined && Number.isFinite(Number(patch.vetoConfidenceThreshold))) {
      next.vetoConfidenceThreshold = Math.min(95, Math.max(50, Math.round(Number(patch.vetoConfidenceThreshold))));
    }
    setSetting('ai', 'ai', next);
    addAuditLog(
      'user',
      'AI_BRAIN_CONFIG_UPDATE',
      'ai',
      JSON.stringify({
        enabled: next.enabled !== false,
        signalGateEnabled: next.signalGateEnabled !== false,
        learningEnabled: next.learningEnabled !== false,
      })
    );
    const status = this.getStatus();
    this.broadcaster('brain:update', status);
    return this.getConfig();
  }

  public getLearningMemory(options?: { style?: TradingStyle; activeOnly?: boolean; limit?: number }): LearningLesson[] {
    const limit = Math.min(100, Math.max(1, Number(options?.limit ?? 30)));
    const clauses: string[] = [];
    const params: any[] = [];
    if (options?.style) {
      clauses.push('trading_style = ?');
      params.push(options.style);
    }
    if (options?.activeOnly) {
      clauses.push('active = 1');
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const rows = db
        .prepare(`SELECT * FROM ai_learning_memory ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...params, limit) as any[];
      return rows.map(mapLessonRow);
    } catch {
      return [];
    }
  }

  public saveLearningLesson(input: {
    tradingStyle: TradingStyle;
    category: string;
    symbol?: string | null;
    lesson: string;
    confidencePct: number;
    tradesAnalyzed: number;
    appliedChanges?: StyleAdaptationDiff[];
    model?: string;
  }): LearningLesson {
    const id = randomUUID();
    const now = new Date().toISOString();
    const cleanCat = VALID_CATEGORIES.has(String(input.category || '').toUpperCase())
      ? String(input.category).toUpperCase()
      : 'ENTRY';
    const cleanSym = input.symbol
      ? String(input.symbol)
          .trim()
          .toUpperCase()
          .replace(/[^A-Z0-9.\-]/g, '')
          .slice(0, 12) || null
      : null;
    const cleanLesson = String(input.lesson || '').trim().slice(0, 420);
    const conf = Math.max(0, Math.min(100, Math.round(Number(input.confidencePct || 70))));
    const changes = input.appliedChanges || [];

    db.prepare(`
      INSERT INTO ai_learning_memory (
        id, trading_style, category, symbol, lesson, confidence_pct,
        trades_analyzed, applied_changes_json, active, model, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(
      id,
      input.tradingStyle,
      cleanCat,
      cleanSym,
      cleanLesson,
      conf,
      Math.max(0, Math.round(input.tradesAnalyzed || 0)),
      changes.length > 0 ? JSON.stringify(changes) : null,
      input.model || AI_BRAIN_MODEL,
      now
    );

    // Keep prompt sharp: keep at most 15 active lessons per trading style (archive older ones)
    const activeIds = db
      .prepare(`SELECT id FROM ai_learning_memory WHERE trading_style = ? AND active = 1 ORDER BY created_at DESC`)
      .all(input.tradingStyle) as Array<{ id: string }>;
    if (activeIds.length > 15) {
      const toArchive = activeIds.slice(15).map((r) => r.id);
      const stmt = db.prepare(`UPDATE ai_learning_memory SET active = 0 WHERE id = ?`);
      for (const oldId of toArchive) stmt.run(oldId);
    }

    return {
      id,
      tradingStyle: input.tradingStyle,
      category: cleanCat as LearningLesson['category'],
      symbol: cleanSym,
      lesson: cleanLesson,
      confidencePct: conf,
      tradesAnalyzed: Math.max(0, Math.round(input.tradesAnalyzed || 0)),
      appliedChanges: changes,
      active: true,
      model: input.model || AI_BRAIN_MODEL,
      createdAt: now,
    };
  }

  public toggleLearningLesson(id: string, active: boolean): LearningLesson | null {
    const existing = db.prepare(`SELECT * FROM ai_learning_memory WHERE id = ?`).get(id) as any;
    if (!existing) return null;
    db.prepare(`UPDATE ai_learning_memory SET active = ? WHERE id = ?`).run(active ? 1 : 0, id);
    const updated = db.prepare(`SELECT * FROM ai_learning_memory WHERE id = ?`).get(id) as any;
    this.broadcaster('brain:update', this.getStatus());
    return mapLessonRow(updated);
  }

  public clearLearningMemory(style?: TradingStyle): number {
    const res = style
      ? db.prepare(`DELETE FROM ai_learning_memory WHERE trading_style = ?`).run(style)
      : db.prepare(`DELETE FROM ai_learning_memory`).run();
    addAuditLog('user', 'AI_LEARNING_CLEAR', style || 'ALL', `Cleared ${res.changes} learned lessons`);
    this.broadcaster('brain:update', this.getStatus());
    return res.changes;
  }

  private recordDecision(entry: {
    source: 'BOT_SIGNAL' | 'LIVE_LEARNING' | 'MARKET_PULSE' | 'STRATEGY_DIRECTIVE';
    symbol?: string | null;
    strategyId?: string | null;
    strategyName?: string | null;
    action?: string | null;
    aiVerdict: 'APPROVE' | 'CAUTION' | 'VETO' | 'DIRECTIVE' | 'INSIGHT' | 'LEARN';
    confidencePct: number;
    sizeMultiplier?: number;
    thesis: string;
    riskFlags?: string[];
    suggestedParams?: Record<string, any> | null;
    model?: string;
    latencyMs?: number;
  }) {
    const id = randomUUID();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO ai_brain_decisions (
        id, source, symbol, strategy_id, strategy_name, action, ai_verdict,
        confidence_pct, size_multiplier, thesis, risk_flags_json,
        suggested_params_json, model, latency_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      entry.source,
      entry.symbol ?? null,
      entry.strategyId ?? null,
      entry.strategyName ?? null,
      entry.action ?? null,
      entry.aiVerdict,
      Math.max(0, Math.min(100, Math.round(entry.confidencePct))),
      Number(Math.max(0, Math.min(1, entry.sizeMultiplier ?? 1)).toFixed(2)),
      entry.thesis.slice(0, 1200),
      JSON.stringify((entry.riskFlags || []).slice(0, 8)),
      entry.suggestedParams ? JSON.stringify(entry.suggestedParams) : null,
      entry.model || AI_BRAIN_MODEL,
      Math.max(0, Math.round(entry.latencyMs || 0)),
      now
    );
    this.broadcaster('brain:update', this.getStatus());
    return { id, createdAt: now };
  }

  public getStatus() {
    const configured = isGeminiConfigured();
    const cfg = this.getConfig();
    let decisions: any[] = [];
    const stats = { total: 0, approvals: 0, cautions: 0, vetoes: 0, directives: 0, pulses: 0, learns: 0 };
    try {
      decisions = db
        .prepare(`SELECT * FROM ai_brain_decisions ORDER BY created_at DESC LIMIT 25`)
        .all()
        .map((r: any) => ({
          id: r.id,
          source: r.source,
          symbol: r.symbol,
          strategyId: r.strategy_id,
          strategyName: r.strategy_name,
          action: r.action,
          aiVerdict: r.ai_verdict,
          confidencePct: r.confidence_pct,
          sizeMultiplier: r.size_multiplier,
          thesis: r.thesis,
          riskFlags: JSON.parse(r.risk_flags_json || '[]'),
          suggestedParams: r.suggested_params_json ? JSON.parse(r.suggested_params_json) : null,
          model: r.model,
          latencyMs: r.latency_ms,
          createdAt: r.created_at,
        }));

      const countRows = db
        .prepare(`SELECT ai_verdict, COUNT(*) as c FROM ai_brain_decisions GROUP BY ai_verdict`)
        .all() as Array<{ ai_verdict: string; c: number }>;
      for (const row of countRows) {
        stats.total += row.c;
        if (row.ai_verdict === 'APPROVE') stats.approvals = row.c;
        else if (row.ai_verdict === 'CAUTION') stats.cautions = row.c;
        else if (row.ai_verdict === 'VETO') stats.vetoes = row.c;
        else if (row.ai_verdict === 'DIRECTIVE') stats.directives = row.c;
        else if (row.ai_verdict === 'INSIGHT') stats.pulses = row.c;
        else if (row.ai_verdict === 'LEARN') stats.learns = row.c;
      }
    } catch {
      // Table might not exist in isolated partial DB tests
    }

    let totalLessons = 0;
    let activeLessons = 0;
    let lastLearnedAt: string | null = null;
    let recentLessons: LearningLesson[] = [];
    try {
      const counts = db
        .prepare(`SELECT COUNT(*) as total, SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) as active, MAX(created_at) as lastAt FROM ai_learning_memory`)
        .get() as any;
      totalLessons = Number(counts?.total || 0);
      activeLessons = Number(counts?.active || 0);
      lastLearnedAt = counts?.lastAt || null;
      recentLessons = this.getLearningMemory({ limit: 15 });
    } catch {
      // Isolated DB fallback
    }

    const { sourceVar } = resolveGeminiApiKey();
    const active = configured && cfg.enabled;
    return {
      configured,
      sourceVar,
      connected: configured && this.lastVerifyOk !== false,
      active,
      mode: active ? 'ACTIVE_COPILOT' : configured ? 'STANDBY' : 'NOT_CONFIGURED',
      model: AI_BRAIN_MODEL,
      modelLabel: AI_BRAIN_LABEL,
      lastVerifiedAt: this.lastVerifiedAt,
      lastError: this.lastError,
      config: cfg,
      stats,
      decisions,
      learning: {
        totalLessons,
        activeLessons,
        lastLearnedAt,
        isRunning: this.isLearningRunning,
        lessons: recentLessons,
      },
      authorityNotice:
        'Gemini 4 Flash acts as the live trading brain — reviewing signals (approve, scale down, or veto) and learning continuously from every closed demo trade to apply bounded style tuning. The deterministic Python Risk Engine, $2,000 budget cap, and Kill Switch always hold final hard authority.',
    };
  }

  public async testConnection(): Promise<{ ok: boolean; status: string; model: string; latencyMs: number; message: string }> {
    const ai = getClient();
    if (!ai) {
      this.lastVerifyOk = false;
      this.lastError = 'GEMINI_API_KEY is not configured in environment secrets.';
      return { ok: false, status: 'not_configured', model: AI_BRAIN_MODEL, latencyMs: 0, message: this.lastError };
    }
    const t0 = Date.now();
    try {
      const res = await ai.models.generateContent({
        model: AI_BRAIN_MODEL,
        contents: 'Respond strictly with the word ONLINE.',
        config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } },
      });
      const latencyMs = Date.now() - t0;
      const reply = (res.text || '').trim();
      this.lastVerifiedAt = new Date().toISOString();
      this.lastVerifyOk = true;
      this.lastError = null;
      addSystemLog('INFO', 'AIBrain', `Connected to ${AI_BRAIN_LABEL} (${AI_BRAIN_MODEL})`, `Latency ${latencyMs}ms · reply="${reply.slice(0, 24)}"`);
      return {
        ok: true,
        status: 'connected',
        model: AI_BRAIN_MODEL,
        latencyMs,
        message: `Connected to ${AI_BRAIN_LABEL} AI Brain (${latencyMs}ms).`,
      };
    } catch (err: any) {
      const latencyMs = Date.now() - t0;
      const msg = err?.message || 'Gemini API connection failed';
      this.lastVerifiedAt = new Date().toISOString();
      this.lastVerifyOk = false;
      this.lastError = msg;
      addSystemLog('WARN', 'AIBrain', 'Gemini AI Brain probe failed', msg);
      return { ok: false, status: 'error', model: AI_BRAIN_MODEL, latencyMs, message: msg };
    }
  }

  /**
   * Style-aware, memory-backed real-time pre-trade BUY signal gate.
   * Strictly risk-reducing: APPROVE (1.0x), CAUTION (0.5x–0.85x), or VETO (block entry).
   */
  public async evaluateSignal(params: {
    symbol: string;
    action: string;
    strategyId: string;
    strategyName: string;
    price: number;
    stopLoss?: number | null;
    takeProfit?: number | null;
    confidence: number;
    reason: string;
    atrPct?: number;
    sector?: string;
    assetClass?: string;
    tradingStyle?: TradingStyle;
    allocatedUsd?: number;
    budgetUsd?: number;
    todayStats?: {
      closedTrades: number;
      botEntriesToday: number;
      maxTradesPerDay: number;
      netPnl: number;
      roiOnBudgetPct: number;
      winRatePct: number;
    };
    regime?: { regime?: string; confidence?: number; riskEnvironment?: string };
    catalystTitles?: string[];
    accountSummary: { totalEquity: number; cashBalance: number; drawdownPct: number; openPositions: number };
    recentHeadlines?: string[];
  }): Promise<AIBrainSignalReview> {
    const cfg = this.getConfig();
    const ai = getClient();
    if (!ai || !cfg.enabled || !cfg.signalGateEnabled || params.action !== 'BUY') {
      return {
        used: false,
        verdict: 'APPROVE',
        confidencePct: params.confidence,
        sizeMultiplier: 1.0,
        thesis: 'AI Signal Gate inactive for this order; governed solely by deterministic Python Risk Engine.',
        riskFlags: [],
        latencyMs: 0,
      };
    }

    // Light pacing guard so burst scalping cycles do not spam Gemini quota
    if (Date.now() - this.lastSignalCallAt < 1200) {
      await new Promise((r) => setTimeout(r, 350));
    }
    this.lastSignalCallAt = Date.now();

    const style: TradingStyle = params.tradingStyle || 'DAY_TRADING';
    const activeLessons = this.getLearningMemory({ style, activeOnly: true, limit: 6 }).map((l) => ({
      category: l.category,
      symbol: l.symbol,
      lesson: l.lesson,
      confidencePct: l.confidencePct,
    }));

    let recentClosed: any[] = [];
    try {
      recentClosed = db
        .prepare(
          `SELECT symbol, pnl, pnl_pct as pnlPct, COALESCE(hold_minutes, duration_hours * 60) as holdMin,
                  COALESCE(exit_category, 'MANUAL') as exitCategory
           FROM trades
           WHERE account_id = 'paper_primary'
           ORDER BY exit_date DESC
           LIMIT 5`
        )
        .all();
    } catch {
      recentClosed = [];
    }

    const styleGuidance =
      style === 'SCALPING'
        ? 'Active mode is SCALPING: hunt fast, high-probability micro-profits with tight stops and 2–15 min holds. Approve liquid movers cleanly; VETO only clear exhaustion/catalyst traps or bad lessons.'
        : style === 'DAY_TRADING'
        ? 'Active mode is DAY TRADING: hunt multiple disciplined intraday profits with tight SL/TP and trailing stops, flat by market close. Apply prior learned lessons actively.'
        : 'Active mode is LONG HOLDING: focus on multi-day trend alignment, regime health, and wider asymmetric reward-to-risk.';

    const t0 = Date.now();
    try {
      const prompt = JSON.stringify({
        tradingStyle: style,
        budgetContext: {
          proposedSlotUsd: params.allocatedUsd ?? null,
          activeBudgetCapUsd: params.budgetUsd ?? 2000,
          today: params.todayStats ?? null,
        },
        signal: {
          symbol: params.symbol,
          action: params.action,
          strategy: params.strategyName,
          price: params.price,
          stopLoss: params.stopLoss,
          takeProfit: params.takeProfit,
          atrPct: params.atrPct,
          quantConfidence: params.confidence,
          reason: params.reason,
          sector: params.sector,
          assetClass: params.assetClass,
        },
        regime: params.regime || {},
        upcomingCatalysts: params.catalystTitles || [],
        portfolio: params.accountSummary,
        learnedLessons: activeLessons,
        recentClosedTrades: recentClosed,
        recentHeadlines: (params.recentHeadlines || []).slice(0, 3),
      });

      const res = await ai.models.generateContent({
        model: AI_BRAIN_MODEL,
        contents: `Evaluate this paper BUY signal that already passed deterministic quantitative risk limits and the capital budget cap. ${styleGuidance}\n\nReturn APPROVE (sizeMultiplier 1.0), CAUTION (reduce sizing 0.5–0.85), or VETO (block entry due to clear risk-reward flaw, catalyst trap, drawdown strain, or contradiction with learned lessons).\n\nContext JSON:\n${prompt}`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction:
            'You are QuantPilot AI Trading Brain (Gemini 4 Flash). Be decisive, practical, concise (1-2 sentence thesis), and strictly grounded in the JSON and learned lessons. Avoid over-vetoing valid small-profit intraday setups during healthy conditions.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              verdict: { type: Type.STRING, description: 'Strictly one of APPROVE, CAUTION, or VETO.' },
              confidencePct: { type: Type.INTEGER, description: '0 to 100 confidence in this decision.' },
              sizeMultiplier: { type: Type.NUMBER, description: '0.5 to 1.0 (use 1.0 for APPROVE, 0.5-0.85 for CAUTION, 0 for VETO).' },
              thesis: { type: Type.STRING, description: 'Concise 1-2 sentence quantitative rationale referencing style or lessons if relevant.' },
              riskFlags: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
            required: ['verdict', 'confidencePct', 'sizeMultiplier', 'thesis', 'riskFlags'],
          },
        },
      });

      const latencyMs = Date.now() - t0;
      const parsed = JSON.parse((res.text || '{}').trim());
      const rawVerdict = String(parsed.verdict || 'APPROVE').toUpperCase();
      let verdict: 'APPROVE' | 'CAUTION' | 'VETO' =
        rawVerdict === 'VETO' ? 'VETO' : rawVerdict === 'CAUTION' ? 'CAUTION' : 'APPROVE';
      const confidencePct = Math.max(0, Math.min(100, Math.round(Number(parsed.confidencePct ?? 65))));

      // Require minimum configured confidence before executing a hard VETO; otherwise downgrade to CAUTION
      if (verdict === 'VETO' && confidencePct < cfg.vetoConfidenceThreshold) {
        verdict = 'CAUTION';
      }

      const sizeMultiplier =
        verdict === 'VETO'
          ? 0
          : verdict === 'CAUTION'
          ? Math.max(0.5, Math.min(0.85, Number(parsed.sizeMultiplier || 0.65)))
          : 1.0;

      const thesis = String(parsed.thesis || 'Reviewed against trading style, regime, and learned lessons.');
      const riskFlags = Array.isArray(parsed.riskFlags) ? parsed.riskFlags.map((f: any) => String(f)).slice(0, 6) : [];

      this.lastVerifiedAt = new Date().toISOString();
      this.lastVerifyOk = true;
      this.lastError = null;

      this.recordDecision({
        source: 'BOT_SIGNAL',
        symbol: params.symbol,
        strategyId: params.strategyId,
        strategyName: `${params.strategyName} [${style}]`,
        action: params.action,
        aiVerdict: verdict,
        confidencePct,
        sizeMultiplier,
        thesis,
        riskFlags,
        latencyMs,
      });

      return { used: true, verdict, confidencePct, sizeMultiplier, thesis, riskFlags, latencyMs };
    } catch (err: any) {
      const latencyMs = Date.now() - t0;
      const msg = err?.message || 'AI Signal Gate unavailable';
      this.lastError = msg;
      addSystemLog('WARN', 'AIBrain', `Signal review fallback for ${params.symbol}`, msg);
      return {
        used: false,
        verdict: 'APPROVE',
        confidencePct: params.confidence,
        sizeMultiplier: 1.0,
        thesis: `AI review unavailable (${msg}); proceeded under deterministic Python Risk Engine limits.`,
        riskFlags: ['AI_REVIEW_UNAVAILABLE'],
        latencyMs,
        error: msg,
      };
    }
  }

  /**
   * Continuous live demo-account learning loop.
   * Analyzes recent closed paper trades with Gemini 4 Flash, stores durable lessons in `ai_learning_memory`,
   * and (when autoAdaptEnabled is on) applies strictly bounded micro-adaptations to the active trading style.
   */
  public async learnFromClosedTrades(options?: {
    force?: boolean;
    triggerTradeId?: string;
    style?: TradingStyle;
  }): Promise<LearningCycleResult> {
    const cfg = this.getConfig();
    if (!options?.force && (!cfg.enabled || !cfg.learningEnabled)) {
      return { ok: true, skipped: true, reason: 'Live AI learning is disabled in settings.' };
    }
    if (this.isLearningRunning) {
      return { ok: true, skipped: true, reason: 'Learning cycle already in progress.' };
    }
    if (!options?.force && Date.now() - this.lastLearnCallAt < 60_000) {
      return { ok: true, skipped: true, reason: 'Automatic learning cooldown (60s).' };
    }

    const styleCfg = getBotStyleConfig();
    const targetStyle: TradingStyle = options?.style || styleCfg.activeStyle;
    const styleParams = styleCfg.styles[targetStyle];
    const preset = STYLE_PRESETS[targetStyle];

    const recentTrades = db
      .prepare(
        `SELECT id, symbol, strategy_name as strategyName, entry_price as entryPrice, exit_price as exitPrice,
                qty, fees, pnl, pnl_pct as pnlPct, exit_date as exitDate, exit_reason as exitReason,
                COALESCE(trading_style, 'DAY_TRADING') as tradingStyle,
                COALESCE(hold_minutes, duration_hours * 60.0) as holdMinutes,
                COALESCE(exit_category, 'MANUAL') as exitCategory,
                COALESCE(allocated_usd, entry_price * qty) as allocatedUsd
         FROM trades
         WHERE account_id = 'paper_primary'
         ORDER BY exit_date DESC
         LIMIT 25`
      )
      .all() as any[];

    if (recentTrades.length === 0) {
      return {
        ok: true,
        skipped: true,
        style: targetStyle,
        tradesAnalyzed: 0,
        reason: 'No closed demo trades yet. Start the paper bot or close a demo trade so Gemini can analyze real outcomes and learn.',
      };
    }

    const ai = getClient();
    if (!ai) {
      return {
        ok: false,
        skipped: true,
        style: targetStyle,
        tradesAnalyzed: recentTrades.length,
        reason: 'GEMINI_API_KEY is not configured; live trade learning is on standby.',
      };
    }

    this.isLearningRunning = true;
    this.lastLearnCallAt = Date.now();
    const t0 = Date.now();

    try {
      const styleTrades = recentTrades.filter((t) => t.tradingStyle === targetStyle);
      const sample = styleTrades.length >= 2 ? styleTrades : recentTrades;

      const wins = sample.filter((t) => Number(t.pnl) > 0);
      const losses = sample.filter((t) => Number(t.pnl) < 0);
      const grossWin = wins.reduce((a, t) => a + Number(t.pnl), 0);
      const grossLoss = Math.abs(losses.reduce((a, t) => a + Number(t.pnl), 0));
      const profitFactor = grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 9.99 : 0;
      const netPnl = Number(sample.reduce((a, t) => a + Number(t.pnl), 0).toFixed(2));
      const avgHoldMin = Number((sample.reduce((a, t) => a + Number(t.holdMinutes || 0), 0) / sample.length).toFixed(1));

      const exitCounts: Record<string, number> = {};
      const bySymbol: Record<string, { trades: number; wins: number; netPnl: number }> = {};
      for (const t of sample) {
        const cat = String(t.exitCategory || 'MANUAL');
        exitCounts[cat] = (exitCounts[cat] || 0) + 1;
        if (!bySymbol[t.symbol]) bySymbol[t.symbol] = { trades: 0, wins: 0, netPnl: 0 };
        bySymbol[t.symbol].trades += 1;
        if (Number(t.pnl) > 0) bySymbol[t.symbol].wins += 1;
        bySymbol[t.symbol].netPnl = Number((bySymbol[t.symbol].netPnl + Number(t.pnl)).toFixed(2));
      }

      const existingLessons = this.getLearningMemory({ style: targetStyle, activeOnly: true, limit: 8 }).map((l) => l.lesson);
      const dailyPerf = getDailyBudgetPerformance();
      const latestRegimes = db
        .prepare(`SELECT symbol, regime, confidence, risk_environment FROM market_regimes ORDER BY computed_at DESC LIMIT 2`)
        .all();

      const contextPayload = {
        activeStyle: targetStyle,
        capitalBudgetUsd: styleCfg.capitalBudgetUsd,
        allocationScope: styleCfg.allocationScope,
        currentStyleParams: {
          takeProfitPct: styleParams.takeProfitPct,
          stopLossPct: styleParams.stopLossPct,
          trailingStopPct: styleParams.trailingStopPct,
          maxHoldMinutes: styleParams.maxHoldMinutes,
          minOpportunityScore: styleParams.minOpportunityScore,
          preferredSymbols: styleParams.preferredSymbols,
          avoidSymbols: styleParams.avoidSymbols,
        },
        safeBounds: preset.bounds,
        todayPerformance: dailyPerf.today,
        sampleSummary: {
          tradesAnalyzed: sample.length,
          wins: wins.length,
          losses: losses.length,
          winRatePct: Number(((wins.length / sample.length) * 100).toFixed(1)),
          netPnl,
          profitFactor,
          avgWin: wins.length ? Number((grossWin / wins.length).toFixed(2)) : 0,
          avgLoss: losses.length ? Number((-grossLoss / losses.length).toFixed(2)) : 0,
          avgHoldMinutes: avgHoldMin,
          exitCounts,
          bySymbol,
        },
        recentTrades: sample.slice(0, 12).map((t) => ({
          symbol: t.symbol,
          strategy: t.strategyName,
          pnl: t.pnl,
          pnlPct: t.pnlPct,
          holdMin: t.holdMinutes,
          exitCategory: t.exitCategory,
          allocatedUsd: t.allocatedUsd,
        })),
        latestRegimes,
        existingActiveLessons: existingLessons,
      };

      const res = await ai.models.generateContent({
        model: AI_BRAIN_MODEL,
        contents: `Analyze these recent closed demo trades for ${targetStyle} trading on a $${styleCfg.capitalBudgetUsd} capital budget (inside a $100,000 demo pool). Extract 1 to 3 NEW, specific, actionable lessons (avoid repeating existingActiveLessons verbatim). If sample statistics clearly justify modest parameter tuning within safeBounds (e.g. tightening/widening takeProfitPct, stopLossPct, trailingStopPct, minOpportunityScore, maxHoldMinutes, or preferring/avoiding repeat winners/losers), propose small disciplined adjustments; otherwise omit adjustment fields.\n\nContext JSON:\n${JSON.stringify(contextPayload)}`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction:
            'You are QuantPilot Adaptive Trading Brain (Gemini 4 Flash). Focus on catching consistent small profits, protecting capital with tight stops, cutting losing patterns early, and avoiding overfitting on tiny samples (if < 4 trades, prefer observation lessons and very gentle adjustments). Never fabricate trades or numbers.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              summary: { type: Type.STRING, description: 'Concise 1-2 sentence executive reflection on what worked and what to improve.' },
              confidencePct: { type: Type.INTEGER, description: '0-100 confidence given sample size.' },
              lessons: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    category: { type: Type.STRING, description: 'One of ENTRY, EXIT, RISK, SYMBOL, REGIME.' },
                    symbol: { type: Type.STRING, description: 'Optional ticker symbol if lesson is asset-specific.' },
                    lesson: { type: Type.STRING, description: 'Concrete 1-sentence actionable rule for future trades.' },
                    confidencePct: { type: Type.INTEGER },
                  },
                  required: ['category', 'lesson', 'confidencePct'],
                },
              },
              adjustments: {
                type: Type.OBJECT,
                properties: {
                  takeProfitPct: { type: Type.NUMBER },
                  stopLossPct: { type: Type.NUMBER },
                  trailingStopPct: { type: Type.NUMBER },
                  minOpportunityScore: { type: Type.INTEGER },
                  maxHoldMinutes: { type: Type.INTEGER },
                  preferSymbols: { type: Type.ARRAY, items: { type: Type.STRING } },
                  avoidSymbols: { type: Type.ARRAY, items: { type: Type.STRING } },
                },
              },
            },
            required: ['summary', 'confidencePct', 'lessons'],
          },
        },
      });

      const latencyMs = Date.now() - t0;
      const parsed = JSON.parse((res.text || '{}').trim());
      const summary = String(parsed.summary || 'Completed post-trade learning review.');
      const confidencePct = Math.max(0, Math.min(100, Math.round(Number(parsed.confidencePct ?? 65))));

      let appliedChanges: StyleAdaptationDiff[] = [];
      let autoAdaptApplied = false;
      if (styleCfg.autoAdaptEnabled && parsed.adjustments && typeof parsed.adjustments === 'object') {
        const adaptRes = applyStyleAdaptations(targetStyle, parsed.adjustments, 'ai_brain');
        appliedChanges = adaptRes.changes;
        autoAdaptApplied = appliedChanges.length > 0;
      }

      const rawLessons = Array.isArray(parsed.lessons) ? parsed.lessons.slice(0, 3) : [];
      const savedLessons: LearningLesson[] = [];
      if (rawLessons.length === 0) {
        savedLessons.push(
          this.saveLearningLesson({
            tradingStyle: targetStyle,
            category: 'EXIT',
            lesson: summary,
            confidencePct,
            tradesAnalyzed: sample.length,
            appliedChanges,
          })
        );
      } else {
        rawLessons.forEach((l: any, idx: number) => {
          if (!l?.lesson) return;
          savedLessons.push(
            this.saveLearningLesson({
              tradingStyle: targetStyle,
              category: l.category || 'ENTRY',
              symbol: l.symbol || null,
              lesson: l.lesson,
              confidencePct: Number(l.confidencePct ?? confidencePct),
              tradesAnalyzed: sample.length,
              appliedChanges: idx === 0 ? appliedChanges : [],
            })
          );
        });
      }

      this.lastVerifiedAt = new Date().toISOString();
      this.lastVerifyOk = true;
      this.lastError = null;

      this.recordDecision({
        source: 'LIVE_LEARNING',
        strategyName: `${STYLE_PRESETS[targetStyle].label} Brain`,
        action: autoAdaptApplied ? `ADAPT_${appliedChanges.length}` : 'REFLECT',
        aiVerdict: 'LEARN',
        confidencePct,
        sizeMultiplier: 1.0,
        thesis: autoAdaptApplied
          ? `${summary} Applied ${appliedChanges.length} bounded update(s): ${appliedChanges
              .map((c) => `${c.key} ${JSON.stringify(c.before)}→${JSON.stringify(c.after)}`)
              .join(', ')}.`
          : summary,
        riskFlags: [targetStyle, `${sample.length}_TRADES`, autoAdaptApplied ? 'AUTO_ADAPTED' : 'OBSERVATION'],
        suggestedParams: parsed.adjustments || null,
        latencyMs,
      });

      addSystemLog(
        'INFO',
        'AIBrain',
        `Learned ${savedLessons.length} lesson(s) from ${sample.length} demo trades (${targetStyle})`,
        autoAdaptApplied
          ? `Adapted: ${appliedChanges.map((c) => `${c.key}=${JSON.stringify(c.after)}`).join(', ')}`
          : summary
      );

      if (autoAdaptApplied) {
        this.onStyleAdaptedHook?.();
      }

      return {
        ok: true,
        style: targetStyle,
        summary,
        confidencePct,
        tradesAnalyzed: sample.length,
        lessonsSaved: savedLessons,
        appliedChanges,
        autoAdaptApplied,
        latencyMs,
      };
    } catch (err: any) {
      const latencyMs = Date.now() - t0;
      const msg = err?.message || 'Live AI learning cycle failed';
      this.lastError = msg;
      addSystemLog('WARN', 'AIBrain', 'Post-trade learning cycle failed', msg);
      return { ok: false, style: targetStyle, reason: msg, latencyMs };
    } finally {
      this.isLearningRunning = false;
    }
  }

  /**
   * Generates a live executive Market & Portfolio Brain Pulse across all connected APIs.
   */
  public async runLivePulse(): Promise<any> {
    const ai = getClient();
    if (!ai) {
      throw new Error('GEMINI_API_KEY is not configured in environment secrets.');
    }

    const t0 = Date.now();
    const account = getPaperAccountSummary();
    const styleCfg = getBotStyleConfig();
    const dailyPerf = getDailyBudgetPerformance();
    const mdStatus = marketData.getStatus();
    const brokers = brokerService.getStatusAll();
    const latestRegimes = db
      .prepare(`SELECT symbol, regime, confidence, risk_environment, computed_at FROM market_regimes ORDER BY computed_at DESC LIMIT 4`)
      .all();
    const activeLessons = this.getLearningMemory({ style: styleCfg.activeStyle, activeOnly: true, limit: 5 }).map((l) => ({
      category: l.category,
      symbol: l.symbol,
      lesson: l.lesson,
    }));
    const recentNews = db
      .prepare(`SELECT headline, sentiment, source FROM news_articles ORDER BY published_at DESC LIMIT 5`)
      .all();
    const openRisks = db
      .prepare(`SELECT category, rule_name, symbol, severity, details FROM risk_events WHERE COALESCE(resolution_state,'OPEN') = 'OPEN' ORDER BY created_at DESC LIMIT 5`)
      .all();

    const payload = {
      portfolio: {
        totalEquity: account.totalEquity,
        cashBalance: account.cashBalance,
        dailyPnl: account.dailyPnl,
        drawdownPct: account.drawdownPct,
        openPositions: account.positions.map((p: any) => ({
          symbol: p.symbol,
          qty: p.qty,
          marketValue: p.marketValue,
          unrealizedPnl: p.unrealizedPnl,
          holdMinutes: p.holdMinutes,
        })),
      },
      tradingStyle: {
        activeStyle: styleCfg.activeStyle,
        capitalBudgetUsd: styleCfg.capitalBudgetUsd,
        allocationScope: styleCfg.allocationScope,
        autoAdaptEnabled: styleCfg.autoAdaptEnabled,
        deployedUsd: dailyPerf.deployedUsd,
        today: dailyPerf.today,
      },
      activeLearnedLessons: activeLessons,
      connections: {
        marketData: {
          provider: mdStatus.provider,
          mode: mdStatus.mode,
          cachedLiveSymbols: marketData.getCachedSymbolsCount(),
          integrityState: mdStatus.integrityState,
          lastError: mdStatus.lastError,
        },
        brokers: brokers.map((b) => ({
          provider: b.provider,
          status: b.status,
          configured: b.configured,
          connected: b.connected,
          lastError: b.lastError,
        })),
      },
      latestRegimes,
      openRisks,
      recentNews,
    };

    const res = await ai.models.generateContent({
      model: AI_BRAIN_MODEL,
      contents: `Synthesize a crisp live executive QuantPilot AI Brain Pulse based strictly on this real telemetry JSON. Cover the active trading style (${styleCfg.activeStyle}), $${styleCfg.capitalBudgetUsd} budget performance today, API connection health, top risk priority, and immediate recommended action.\n\n${JSON.stringify(payload)}`,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        systemInstruction:
          'You are the central AI Brain inside QuantPilot (Gemini 4 Flash). Never fabricate metrics. Clearly distinguish live API feeds vs demo/paper state. Be direct, practical, and concise (3-4 sentences max in thesis).',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            stance: { type: Type.STRING, description: 'e.g. CONSTRUCTIVE, DEFENSIVE, NEUTRAL, CAUTIOUS' },
            confidencePct: { type: Type.INTEGER },
            thesis: { type: Type.STRING },
            riskFlags: { type: Type.ARRAY, items: { type: Type.STRING } },
          },
          required: ['stance', 'confidencePct', 'thesis', 'riskFlags'],
        },
      },
    });

    const latencyMs = Date.now() - t0;
    const parsed = JSON.parse((res.text || '{}').trim());
    this.lastVerifiedAt = new Date().toISOString();
    this.lastVerifyOk = true;
    this.lastError = null;

    const saved = this.recordDecision({
      source: 'MARKET_PULSE',
      action: String(parsed.stance || 'NEUTRAL').toUpperCase().slice(0, 24),
      aiVerdict: 'INSIGHT',
      confidencePct: Number(parsed.confidencePct ?? 75),
      sizeMultiplier: 1.0,
      thesis: String(parsed.thesis || 'Live telemetry pulse complete.'),
      riskFlags: Array.isArray(parsed.riskFlags) ? parsed.riskFlags.map((x: any) => String(x)) : [],
      latencyMs,
    });

    addSystemLog('INFO', 'AIBrain', `Generated live market pulse (${parsed.stance || 'NEUTRAL'})`, `Latency ${latencyMs}ms`);
    return { ok: true, id: saved.id, createdAt: saved.createdAt, latencyMs, ...parsed, status: this.getStatus() };
  }
}

export const aiBrain = new QuantAIBrain();
