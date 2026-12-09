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
import { recordRiskEventV2 } from './recovery';

export const DEFAULT_AI_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_AI_MODEL_FALLBACKS = ['gemini-3-flash-preview', 'gemini-2.5-flash'];
export const AI_BRAIN_LABEL = 'Gemini 4 Flash';
export const MIN_LESSON_EVIDENCE_TRADES = 15;
export const LESSON_TTL_DAYS = 21;

function isValidAiModelId(raw: string): boolean {
  const s = raw.trim();
  if (!s || s.length > 64) return false;
  if (/^(sk-|AIza|gsk_|pk_|rk_|ghp_|xox|bearer)/i.test(s)) return false;
  return /^[a-zA-Z0-9._:/-]+$/.test(s);
}

export function getConfiguredAiModel(): string {
  const candidate = (process.env.AI_MODEL || '').trim();
  if (candidate && isValidAiModelId(candidate)) {
    return candidate;
  }
  return DEFAULT_AI_MODEL;
}

export function getAiModelFallbackList(primaryModel = getConfiguredAiModel()): string[] {
  const raw = (process.env.AI_MODEL_FALLBACKS || '').trim();
  const list = raw
    ? raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => isValidAiModelId(s))
    : DEFAULT_AI_MODEL_FALLBACKS;
  const deduped: string[] = [];
  for (const m of list) {
    if (m !== primaryModel && !deduped.includes(m)) deduped.push(m);
  }
  return deduped;
}

export const AI_BRAIN_MODEL = getConfiguredAiModel();

export type AiUnavailableAction = 'REDUCE_50' | 'SKIP';

export interface AIBrainConfig {
  enabled: boolean;
  signalGateEnabled: boolean;
  learningEnabled: boolean;
  /** Backwards-compatible alias kept in sync with learningEnabled */
  trainingGuidanceEnabled: boolean;
  vetoConfidenceThreshold: number;
  aiUnavailableAction: AiUnavailableAction;
  model: string;
}

export interface AiStartupProbeStatus {
  checked: boolean;
  ok: boolean;
  configuredModel: string;
  activeModel: string;
  fallbackUsed: boolean;
  attemptedModels: string[];
  warning: string | null;
  checkedAt: string | null;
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

export interface LessonEvidenceSummary {
  evidenceTrades: number;
  winRatePct: number;
  expectancy: number;
  pValue: number;
  significancePassed: boolean;
}

export interface LearningLesson {
  id: string;
  tradingStyle: TradingStyle;
  category: 'ENTRY' | 'EXIT' | 'RISK' | 'SYMBOL' | 'REGIME';
  symbol: string | null;
  lesson: string;
  confidencePct: number;
  tradesAnalyzed: number;
  evidenceTrades: number;
  winRatePct: number | null;
  expectancy: number | null;
  pValue: number | null;
  significancePassed: boolean;
  lastRetestedAt: string | null;
  expiresAt: string | null;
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

function erfApprox(x: number): number {
  const sign = x >= 0 ? 1 : -1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
      Math.exp(-ax * ax);
  return sign * y;
}

function normalCdf(z: number): number {
  return 0.5 * (1 + erfApprox(z / Math.SQRT2));
}

export function evaluateLessonEvidence(trades: Array<{ pnl: number }>): LessonEvidenceSummary {
  const n = trades.length;
  if (n === 0) {
    return { evidenceTrades: 0, winRatePct: 0, expectancy: 0, pValue: 1, significancePassed: false };
  }
  const pnls = trades.map((t) => Number(t.pnl || 0));
  const wins = pnls.filter((p) => p > 0).length;
  const winRatePct = Number(((wins / n) * 100).toFixed(2));
  const mean = pnls.reduce((a, b) => a + b, 0) / n;
  const expectancy = Number(mean.toFixed(4));

  let pValue = 1;
  if (n >= 2) {
    const variance = pnls.reduce((acc, p) => acc + (p - mean) * (p - mean), 0) / (n - 1);
    const sd = Math.sqrt(Math.max(0, variance));
    if (sd === 0) {
      pValue = Math.abs(mean) > 0 ? 0.0001 : 1;
    } else {
      const tStat = Math.abs(mean) / (sd / Math.sqrt(n));
      // Small-sample Cornish-Fisher t->z correction for conservative significance check
      const df = Math.max(1, n - 1);
      const zApprox = tStat * (1 - 1 / (4 * df));
      pValue = Number(Math.min(1, Math.max(0, 2 * (1 - normalCdf(zApprox)))).toFixed(6));
    }
  }

  const significancePassed = n >= MIN_LESSON_EVIDENCE_TRADES && pValue <= 0.1 && Math.abs(mean) > 0;
  return {
    evidenceTrades: n,
    winRatePct,
    expectancy,
    pValue,
    significancePassed,
  };
}

function getClient(overrideFactory?: (() => any) | null): GoogleGenAI | null {
  if (overrideFactory) {
    return overrideFactory();
  }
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
    evidenceTrades: Number(r.evidence_trades ?? r.trades_analyzed ?? 0),
    winRatePct: r.win_rate_pct !== null && r.win_rate_pct !== undefined ? Number(r.win_rate_pct) : null,
    expectancy: r.expectancy !== null && r.expectancy !== undefined ? Number(r.expectancy) : null,
    pValue: r.p_value !== null && r.p_value !== undefined ? Number(r.p_value) : null,
    significancePassed: Boolean(r.significance_passed),
    lastRetestedAt: r.last_retested_at || null,
    expiresAt: r.expires_at || null,
    appliedChanges,
    active: Boolean(r.active),
    model: r.model || getConfiguredAiModel(),
    createdAt: r.created_at,
  };
}

class QuantAIBrain {
  private broadcaster: BrainBroadcastFn = () => {};
  private onStyleAdaptedHook: (() => void) | null = null;
  private clientFactoryOverride: (() => any) | null = null;
  private activeModel: string = getConfiguredAiModel();
  private probeStatus: AiStartupProbeStatus = {
    checked: false,
    ok: false,
    configuredModel: getConfiguredAiModel(),
    activeModel: getConfiguredAiModel(),
    fallbackUsed: false,
    attemptedModels: [],
    warning: null,
    checkedAt: null,
  };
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

  public setClientOverrideForTest(fn: (() => any) | null) {
    this.clientFactoryOverride = fn;
  }

  public getActiveModel(): string {
    return this.activeModel || getConfiguredAiModel();
  }

  public getProbeStatus(): AiStartupProbeStatus {
    return { ...this.probeStatus, attemptedModels: [...this.probeStatus.attemptedModels] };
  }

  public getConfig(): AIBrainConfig {
    const raw = getSetting<Record<string, any>>('ai', {});
    const learningEnabled =
      raw.learningEnabled !== undefined
        ? Boolean(raw.learningEnabled)
        : raw.trainingGuidanceEnabled !== false;
    const rawFallback = String(raw.aiUnavailableAction || process.env.AI_UNAVAILABLE_ACTION || 'REDUCE_50')
      .trim()
      .toUpperCase();
    const aiUnavailableAction: AiUnavailableAction = rawFallback === 'SKIP' ? 'SKIP' : 'REDUCE_50';
    return {
      enabled: raw.enabled !== false,
      signalGateEnabled: raw.signalGateEnabled !== false,
      learningEnabled,
      trainingGuidanceEnabled: learningEnabled,
      vetoConfidenceThreshold: Math.min(95, Math.max(50, Number(raw.vetoConfidenceThreshold ?? 70))),
      aiUnavailableAction,
      model: this.getActiveModel(),
    };
  }

  public updateConfig(patch: Partial<AIBrainConfig>): AIBrainConfig {
    const prev = getSetting<Record<string, any>>('ai', {});
    const next: Record<string, any> = { ...prev, model: this.getActiveModel() };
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
    if (patch.aiUnavailableAction === 'REDUCE_50' || patch.aiUnavailableAction === 'SKIP') {
      next.aiUnavailableAction = patch.aiUnavailableAction;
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
        aiUnavailableAction: next.aiUnavailableAction || 'REDUCE_50',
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
      const nowIso = new Date().toISOString();
      clauses.push('active = 1');
      clauses.push(`COALESCE(evidence_trades, 0) >= ${MIN_LESSON_EVIDENCE_TRADES}`);
      clauses.push('COALESCE(significance_passed, 0) = 1');
      clauses.push('(expires_at IS NULL OR expires_at > ?)');
      params.push(nowIso);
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
    matchingTrades?: Array<{ pnl: number }>;
    evidenceTrades?: number;
    winRatePct?: number | null;
    expectancy?: number | null;
    pValue?: number | null;
    significancePassed?: boolean;
    ttlDays?: number;
    appliedChanges?: StyleAdaptationDiff[];
    model?: string;
  }): LearningLesson {
    const id = randomUUID();
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const ttlDays = Math.max(1, Number(input.ttlDays ?? LESSON_TTL_DAYS));
    const expiresAt = new Date(nowMs + ttlDays * 86_400_000).toISOString();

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

    // Enforce evidence-backed activation: never activate raw anecdotes (< 15 closed trades or failing significance)
    let evidenceTrades = Math.max(0, Math.round(input.evidenceTrades ?? input.tradesAnalyzed ?? 0));
    let winRatePct: number | null = input.winRatePct ?? null;
    let expectancy: number | null = input.expectancy ?? null;
    let pValue: number | null = input.pValue ?? null;
    let significancePassed = Boolean(input.significancePassed);

    if (Array.isArray(input.matchingTrades) && input.matchingTrades.length > 0) {
      const ev = evaluateLessonEvidence(input.matchingTrades);
      evidenceTrades = ev.evidenceTrades;
      winRatePct = ev.winRatePct;
      expectancy = ev.expectancy;
      pValue = ev.pValue;
      significancePassed = ev.significancePassed;
    } else if (evidenceTrades >= MIN_LESSON_EVIDENCE_TRADES && significancePassed && pValue === null) {
      pValue = 0.05;
    }

    const active =
      evidenceTrades >= MIN_LESSON_EVIDENCE_TRADES &&
      significancePassed &&
      (pValue === null || pValue <= 0.1);
    const modelUsed = input.model || this.getActiveModel();

    db.prepare(`
      INSERT INTO ai_learning_memory (
        id, trading_style, category, symbol, lesson, confidence_pct,
        trades_analyzed, evidence_trades, win_rate_pct, expectancy, p_value,
        significance_passed, last_retested_at, expires_at,
        applied_changes_json, active, model, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.tradingStyle,
      cleanCat,
      cleanSym,
      cleanLesson,
      conf,
      Math.max(0, Math.round(input.tradesAnalyzed || evidenceTrades || 0)),
      evidenceTrades,
      winRatePct,
      expectancy,
      pValue,
      significancePassed ? 1 : 0,
      now,
      expiresAt,
      changes.length > 0 ? JSON.stringify(changes) : null,
      active ? 1 : 0,
      modelUsed,
      now
    );

    if (active) {
      // Keep prompt sharp: keep at most 15 active lessons per trading style (archive older ones)
      const activeIds = db
        .prepare(`SELECT id FROM ai_learning_memory WHERE trading_style = ? AND active = 1 ORDER BY created_at DESC`)
        .all(input.tradingStyle) as Array<{ id: string }>;
      if (activeIds.length > 15) {
        const toArchive = activeIds.slice(15).map((r) => r.id);
        const stmt = db.prepare(`UPDATE ai_learning_memory SET active = 0 WHERE id = ?`);
        for (const oldId of toArchive) stmt.run(oldId);
      }
    }

    return {
      id,
      tradingStyle: input.tradingStyle,
      category: cleanCat as LearningLesson['category'],
      symbol: cleanSym,
      lesson: cleanLesson,
      confidencePct: conf,
      tradesAnalyzed: Math.max(0, Math.round(input.tradesAnalyzed || evidenceTrades || 0)),
      evidenceTrades,
      winRatePct,
      expectancy,
      pValue,
      significancePassed,
      lastRetestedAt: now,
      expiresAt,
      appliedChanges: changes,
      active,
      model: modelUsed,
      createdAt: now,
    };
  }

  public toggleLearningLesson(id: string, active: boolean): LearningLesson | null {
    const existing = db.prepare(`SELECT * FROM ai_learning_memory WHERE id = ?`).get(id) as any;
    if (!existing) return null;
    if (active) {
      const evTrades = Number(existing.evidence_trades ?? existing.trades_analyzed ?? 0);
      const sigOk = Boolean(existing.significance_passed);
      if (evTrades < MIN_LESSON_EVIDENCE_TRADES || !sigOk) {
        throw new Error(
          `Cannot activate lesson with ${evTrades} trades / significance=${sigOk}; requires >= ${MIN_LESSON_EVIDENCE_TRADES} closed trades and statistical significance.`
        );
      }
      if (existing.expires_at && existing.expires_at <= new Date().toISOString()) {
        throw new Error('Cannot activate expired lesson; re-test against new live trades first.');
      }
    }
    db.prepare(`UPDATE ai_learning_memory SET active = ? WHERE id = ?`).run(active ? 1 : 0, id);
    const updated = db.prepare(`SELECT * FROM ai_learning_memory WHERE id = ?`).get(id) as any;
    this.broadcaster('brain:update', this.getStatus());
    return mapLessonRow(updated);
  }

  /**
   * Automatically expire TTL-elapsed lessons and re-test active/recent lessons against live_api closed trades.
   */
  public retestLessonsAgainstNewTrades(): { expiredCount: number; retestedCount: number; deactivatedCount: number } {
    const nowIso = new Date().toISOString();
    let expiredCount = 0;
    let retestedCount = 0;
    let deactivatedCount = 0;

    try {
      const expRes = db
        .prepare(`UPDATE ai_learning_memory SET active = 0 WHERE active = 1 AND expires_at IS NOT NULL AND expires_at <= ?`)
        .run(nowIso);
      expiredCount = expRes.changes;

      const liveTrades = db
        .prepare(
          `SELECT symbol, pnl, COALESCE(trading_style, 'DAY_TRADING') as tradingStyle, exit_date as exitDate
           FROM trades
           WHERE account_id = 'paper_primary'
             AND COALESCE(data_source, 'demo_sim') = 'live_api'
           ORDER BY exit_date DESC
           LIMIT 250`
        )
        .all() as Array<{ symbol: string; pnl: number; tradingStyle: string; exitDate: string }>;

      const candidateLessons = db
        .prepare(`SELECT * FROM ai_learning_memory WHERE active = 1 ORDER BY created_at DESC`)
        .all() as any[];

      const upd = db.prepare(`
        UPDATE ai_learning_memory
        SET evidence_trades = ?, win_rate_pct = ?, expectancy = ?, p_value = ?,
            significance_passed = ?, last_retested_at = ?, active = ?
        WHERE id = ?
      `);

      for (const row of candidateLessons) {
        const matching = row.symbol
          ? liveTrades.filter((t) => t.symbol === row.symbol)
          : liveTrades.filter((t) => t.tradingStyle === row.trading_style);
        const ev = evaluateLessonEvidence(matching);
        const priorExp = row.expectancy !== null && row.expectancy !== undefined ? Number(row.expectancy) : null;
        const signPreserved =
          priorExp === null ||
          priorExp === 0 ||
          (priorExp > 0 && ev.expectancy > 0) ||
          (priorExp < 0 && ev.expectancy < 0);
        const keepActive = ev.evidenceTrades >= MIN_LESSON_EVIDENCE_TRADES && ev.significancePassed && signPreserved;
        if (!keepActive) deactivatedCount++;
        upd.run(
          ev.evidenceTrades,
          ev.winRatePct,
          ev.expectancy,
          ev.pValue,
          ev.significancePassed && signPreserved ? 1 : 0,
          nowIso,
          keepActive ? 1 : 0,
          row.id
        );
        retestedCount++;
      }

      if (expiredCount > 0 || deactivatedCount > 0) {
        addSystemLog(
          'INFO',
          'AIBrain',
          `Lesson evidence re-test: expired=${expiredCount}, deactivated=${deactivatedCount}`,
          `Re-tested ${retestedCount} active lesson(s) against live closed trades`
        );
      }
    } catch {
      // Non-fatal in partial schemas
    }

    return { expiredCount, retestedCount, deactivatedCount };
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
      entry.model || this.getActiveModel(),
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
    const dataReadiness = marketData.getRealDataReadiness();
    const configuredModel = getConfiguredAiModel();
    const activeModel = this.getActiveModel();
    const fallbackModels = getAiModelFallbackList(configuredModel);
    return {
      configured,
      sourceVar,
      connected: configured && this.lastVerifyOk !== false,
      active,
      mode: active ? 'ACTIVE_COPILOT' : configured ? 'STANDBY' : 'NOT_CONFIGURED',
      model: activeModel,
      configuredModel,
      fallbackModels,
      modelLabel: AI_BRAIN_LABEL,
      probeStatus: this.getProbeStatus(),
      lastVerifiedAt: this.lastVerifiedAt,
      lastError: this.lastError,
      config: cfg,
      stats,
      decisions,
      trainingPaused: dataReadiness.paused,
      trainingPauseReason: dataReadiness.reason,
      dataReadiness,
      learning: {
        totalLessons,
        activeLessons,
        minEvidenceTrades: MIN_LESSON_EVIDENCE_TRADES,
        lessonTtlDays: LESSON_TTL_DAYS,
        lastLearnedAt,
        isRunning: this.isLearningRunning,
        lessons: recentLessons,
      },
      authorityNotice:
        'Gemini 4 Flash acts as the live trading brain — reviewing signals (approve, scale down, or veto) and learning only from statistically validated live-data trades (>=15 closed trades). If unavailable, the gate fails safe (reduces size 50% or skips) and never overrides the deterministic Python Risk Engine.',
    };
  }

  /**
   * Startup probe verifying AI_MODEL (default 'gemini-4-hydrogen') and falling back
   * across AI_MODEL_FALLBACKS if unavailable. Surfaces a loud warning on failure.
   */
  public async runStartupProbe(): Promise<AiStartupProbeStatus> {
    const configuredModel = getConfiguredAiModel();
    const candidates = [configuredModel, ...getAiModelFallbackList(configuredModel)];
    const nowIso = new Date().toISOString();
    const ai = getClient(this.clientFactoryOverride);

    if (!ai) {
      this.activeModel = configuredModel;
      this.lastVerifyOk = false;
      this.lastError = 'GEMINI_API_KEY is not configured in environment secrets.';
      this.probeStatus = {
        checked: true,
        ok: false,
        configuredModel,
        activeModel: configuredModel,
        fallbackUsed: false,
        attemptedModels: [configuredModel],
        warning: `AI_MODEL (${configuredModel}) unavailable: GEMINI_API_KEY is not set; gate will fail-safe reduce/skip.`,
        checkedAt: nowIso,
      };
      addSystemLog('WARN', 'AIBrain', 'AI model startup probe skipped: key missing', this.probeStatus.warning || undefined);
      this.broadcaster('brain:update', this.getStatus());
      return this.getProbeStatus();
    }

    const attemptedModels: string[] = [];
    let primaryErrMsg = '';
    let lastErrMsg = '';

    for (let idx = 0; idx < candidates.length; idx++) {
      const candidate = candidates[idx];
      attemptedModels.push(candidate);
      try {
        await ai.models.generateContent({
          model: candidate,
          contents: 'Respond strictly with the word ONLINE.',
          config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } },
        });
        const fallbackUsed = idx > 0;
        const warning = fallbackUsed
          ? `Primary AI_MODEL "${configuredModel}" probe failed (${primaryErrMsg}); fell back to "${candidate}".`
          : null;
        this.activeModel = candidate;
        this.lastVerifiedAt = new Date().toISOString();
        this.lastVerifyOk = true;
        this.lastError = warning;
        this.probeStatus = {
          checked: true,
          ok: true,
          configuredModel,
          activeModel: candidate,
          fallbackUsed,
          attemptedModels,
          warning,
          checkedAt: this.lastVerifiedAt,
        };
        if (fallbackUsed) {
          addSystemLog('WARN', 'AIBrain', `AI_MODEL fallback active: ${candidate}`, warning || '');
          recordRiskEventV2({
            severity: 'WARNING',
            category: 'AI_MODEL_PROBE_FAILED',
            ruleName: 'AI_MODEL_FALLBACK_ACTIVE',
            actionTaken: `FALLBACK_TO_${candidate}`,
            details: warning || '',
            responseLevel: 'CAUTION',
          });
        } else {
          addSystemLog('INFO', 'AIBrain', `Verified AI_MODEL "${candidate}" on startup probe`);
        }
        this.broadcaster('brain:update', this.getStatus());
        return this.getProbeStatus();
      } catch (err: any) {
        const msg = err?.message || `Model ${candidate} probe failed`;
        if (idx === 0) primaryErrMsg = msg;
        lastErrMsg = msg;
      }
    }

    const failWarning = `AI_MODEL startup probe failed for all candidates (${attemptedModels.join(', ')}): ${lastErrMsg}`;
    this.activeModel = configuredModel;
    this.lastVerifiedAt = nowIso;
    this.lastVerifyOk = false;
    this.lastError = failWarning;
    this.probeStatus = {
      checked: true,
      ok: false,
      configuredModel,
      activeModel: configuredModel,
      fallbackUsed: false,
      attemptedModels,
      warning: failWarning,
      checkedAt: nowIso,
    };
    addSystemLog('ERROR', 'AIBrain', 'AI_MODEL startup probe failed', failWarning);
    recordRiskEventV2({
      severity: 'HIGH',
      category: 'AI_MODEL_PROBE_FAILED',
      ruleName: 'AI_MODEL_PROBE_FAILED',
      actionTaken: `FAILSAFE_${this.getConfig().aiUnavailableAction}_ACTIVE`,
      details: failWarning,
      responseLevel: 'CAUTION',
    });
    this.broadcaster('brain:update', this.getStatus());
    return this.getProbeStatus();
  }

  public async testConnection(): Promise<{ ok: boolean; status: string; model: string; latencyMs: number; message: string; probeStatus?: AiStartupProbeStatus }> {
    const t0 = Date.now();
    const probe = await this.runStartupProbe();
    const latencyMs = Date.now() - t0;
    if (!probe.ok) {
      const configured = isGeminiConfigured();
      return {
        ok: false,
        status: configured ? 'error' : 'not_configured',
        model: probe.activeModel,
        latencyMs,
        message: probe.warning || this.lastError || 'Gemini API connection failed',
        probeStatus: probe,
      };
    }
    return {
      ok: true,
      status: 'connected',
      model: probe.activeModel,
      latencyMs,
      message: probe.fallbackUsed
        ? `Connected via fallback model ${probe.activeModel} (${latencyMs}ms). ${probe.warning}`
        : `Connected to ${AI_BRAIN_LABEL} (${probe.activeModel}) (${latencyMs}ms).`,
      probeStatus: probe,
    };
  }

  /**
   * Style-aware, memory-backed real-time pre-trade BUY signal gate.
   * Strictly risk-reducing: APPROVE (<= 1.0x), CAUTION (0.5x–0.85x), or VETO (block entry).
   * Fail-safe: when Gemini is enabled for BUY signals but unavailable or errors, NEVER approves at 1.0x;
   * reduces size by 50% (REDUCE_50) or skips entry (SKIP) and logs AI_REVIEW_UNAVAILABLE as a risk event.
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
    metaContext?: {
      mode: string;
      modelVersion: number | null;
      calibratedProb: number | null;
      rawProb: number | null;
      threshold: number | null;
      decision: string;
      recentLiveAccuracyPct: number | null;
      recentLiveSampleCount?: number;
    };
    accountSummary: { totalEquity: number; cashBalance: number; drawdownPct: number; openPositions: number };
    recentHeadlines?: string[];
  }): Promise<AIBrainSignalReview> {
    const cfg = this.getConfig();
    if (params.action !== 'BUY' || !cfg.enabled || !cfg.signalGateEnabled) {
      return {
        used: false,
        verdict: 'APPROVE',
        confidencePct: params.confidence,
        sizeMultiplier: 1.0,
        thesis: 'AI Signal Gate not applicable for non-BUY or intentionally disabled gate.',
        riskFlags: [],
        latencyMs: 0,
      };
    }

    const failSafeUnavailable = (reasonMsg: string, latencyMs: number): AIBrainSignalReview => {
      const skip = cfg.aiUnavailableAction === 'SKIP';
      const verdict: 'CAUTION' | 'VETO' = skip ? 'VETO' : 'CAUTION';
      const sizeMultiplier = skip ? 0 : 0.5;
      const thesis = skip
        ? `AI Brain unavailable (${reasonMsg}); entry SKIPPED per fail-safe policy (AI_REVIEW_UNAVAILABLE).`
        : `AI Brain unavailable (${reasonMsg}); position size REDUCED 50% per fail-safe policy (AI_REVIEW_UNAVAILABLE).`;

      this.lastError = reasonMsg;
      try {
        recordRiskEventV2({
          severity: 'WARNING',
          category: 'AI_GATE_UNAVAILABLE',
          ruleName: 'AI_REVIEW_UNAVAILABLE',
          symbol: params.symbol,
          actionTaken: skip ? 'ENTRY_SKIPPED' : 'SIZE_REDUCED_50PCT',
          details: thesis,
          responseLevel: 'CAUTION',
        });
      } catch {
        // Non-blocking in isolated partial schema tests
      }
      try {
        this.recordDecision({
          source: 'BOT_SIGNAL',
          symbol: params.symbol,
          strategyId: params.strategyId,
          strategyName: `${params.strategyName} [${params.tradingStyle || 'DAY_TRADING'}]`,
          action: params.action,
          aiVerdict: verdict,
          confidencePct: 0,
          sizeMultiplier,
          thesis,
          riskFlags: ['AI_REVIEW_UNAVAILABLE'],
          model: this.getActiveModel(),
          latencyMs,
        });
      } catch {
        // Non-blocking
      }
      addSystemLog('WARN', 'AIBrain', `AI_REVIEW_UNAVAILABLE fail-safe for ${params.symbol} (${verdict})`, reasonMsg);

      return {
        used: false,
        verdict,
        confidencePct: skip ? 0 : params.confidence,
        sizeMultiplier,
        thesis,
        riskFlags: ['AI_REVIEW_UNAVAILABLE'],
        latencyMs,
        error: reasonMsg,
      };
    };

    const ai = getClient(this.clientFactoryOverride);
    if (!ai) {
      return failSafeUnavailable('GEMINI_API_KEY not configured', 0);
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
      evidenceTrades: l.evidenceTrades,
      winRatePct: l.winRatePct,
      expectancy: l.expectancy,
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
    const modelToUse = this.getActiveModel();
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
        metaModel: params.metaContext || null,
        regime: params.regime || {},
        upcomingCatalysts: params.catalystTitles || [],
        portfolio: params.accountSummary,
        learnedLessons: activeLessons,
        recentClosedTrades: recentClosed,
        recentHeadlines: (params.recentHeadlines || []).slice(0, 3),
      });

      const res = await ai.models.generateContent({
        model: modelToUse,
        contents: `Evaluate this paper BUY signal that already passed deterministic quantitative risk limits and the capital budget cap. ${styleGuidance}\n\nIMPORTANT GOVERNANCE RULE: You may ONLY approve at current risk-engine cap (sizeMultiplier = 1.0), reduce size (CAUTION, 0.5–0.85), or VETO (0.0). You can NEVER increase position size above 1.0x.\n\nReturn APPROVE (sizeMultiplier 1.0), CAUTION (reduce sizing 0.5–0.85), or VETO (block entry due to clear risk-reward flaw, meta-model warning, catalyst trap, drawdown strain, or contradiction with validated lessons).\n\nContext JSON:\n${prompt}`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction:
            'You are QuantPilot AI Trading Brain (Gemini 4 Flash). Be decisive, practical, concise (1-2 sentence thesis), and strictly grounded in the JSON, metaModel calibrated probability/live accuracy, and validated lessons. Never increase size above 1.0x.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              verdict: { type: Type.STRING, description: 'Strictly one of APPROVE, CAUTION, or VETO.' },
              confidencePct: { type: Type.INTEGER, description: '0 to 100 confidence in this decision.' },
              sizeMultiplier: { type: Type.NUMBER, description: '0.0 to 1.0 ONLY (1.0 for APPROVE, 0.5-0.85 for CAUTION, 0 for VETO). Never > 1.0.' },
              thesis: { type: Type.STRING, description: 'Concise 1-2 sentence quantitative rationale referencing style, meta-model, or lessons if relevant.' },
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

      // Hard cap: AI can ONLY reduce or veto, NEVER increase size above 1.0x risk engine cap
      const sizeMultiplier =
        verdict === 'VETO'
          ? 0
          : verdict === 'CAUTION'
          ? Math.max(0.5, Math.min(0.85, Number(parsed.sizeMultiplier || 0.65)))
          : Math.min(1.0, Math.max(0.5, Number(parsed.sizeMultiplier ?? 1.0)));

      const thesis = String(parsed.thesis || 'Reviewed against trading style, meta-model probability, regime, and learned lessons.');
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
        model: modelToUse,
        latencyMs,
      });

      return { used: true, verdict, confidencePct, sizeMultiplier, thesis, riskFlags, latencyMs };
    } catch (err: any) {
      const latencyMs = Date.now() - t0;
      return failSafeUnavailable(err?.message || 'AI Signal Gate request failed', latencyMs);
    }
  }

  /**
   * Continuous live demo-account learning loop.
   * Strictly ignores simulated (`demo_sim`) market data: learns only from closed trades executed on real live market data (`data_source = 'live_api'`).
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

    if (!marketData.isLiveEnabled()) {
      addSystemLog(
        'WARN',
        'AIBrain',
        'Training paused: no live data',
        'Skipped AI lesson creation & parameter adaptation because live market data is unavailable (simulated bars excluded).'
      );
      return {
        ok: true,
        skipped: true,
        style: targetStyle,
        tradesAnalyzed: 0,
        reason: 'Training paused: no live data (simulated market_sim bars and demo_sim trades are excluded from AI learning).',
      };
    }

    // Expire past-TTL lessons and re-test active lessons against fresh live trades first
    this.retestLessonsAgainstNewTrades();

    const recentTrades = db
      .prepare(
        `SELECT id, symbol, strategy_name as strategyName, entry_price as entryPrice, exit_price as exitPrice,
                qty, fees, pnl, pnl_pct as pnlPct, exit_date as exitDate, exit_reason as exitReason,
                COALESCE(trading_style, 'DAY_TRADING') as tradingStyle,
                COALESCE(hold_minutes, duration_hours * 60.0) as holdMinutes,
                COALESCE(exit_category, 'MANUAL') as exitCategory,
                COALESCE(allocated_usd, entry_price * qty) as allocatedUsd,
                COALESCE(data_source, 'demo_sim') as dataSource
         FROM trades
         WHERE account_id = 'paper_primary'
           AND COALESCE(data_source, 'demo_sim') = 'live_api'
         ORDER BY exit_date DESC
         LIMIT 100`
      )
      .all() as any[];

    if (recentTrades.length === 0) {
      addSystemLog(
        'INFO',
        'AIBrain',
        'Training paused: no live data',
        'No closed trades executed on live_api market data yet; simulated demo_sim trades ignored.'
      );
      return {
        ok: true,
        skipped: true,
        style: targetStyle,
        tradesAnalyzed: 0,
        reason: 'Training paused: no live data — no closed trades executed on real live market data yet (demo_sim trades excluded).',
      };
    }

    const ai = getClient(this.clientFactoryOverride);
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

      const modelToUse = this.getActiveModel();
      const res = await ai.models.generateContent({
        model: modelToUse,
        contents: `Analyze these recent closed demo trades for ${targetStyle} trading on a $${styleCfg.capitalBudgetUsd} capital budget (inside a $100,000 demo pool). Extract 1 to 3 NEW, specific, actionable lessons (avoid repeating existingActiveLessons verbatim). NOTE: Lessons only become active once >=${MIN_LESSON_EVIDENCE_TRADES} closed trades confirm statistical significance. If sample statistics clearly justify modest parameter tightening within safeBounds (AI can never loosen stop-loss, trailing stop, or max hold limits), propose disciplined adjustments; otherwise omit adjustment fields.\n\nContext JSON:\n${JSON.stringify(contextPayload)}`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction:
            'You are QuantPilot Adaptive Trading Brain (Gemini 4 Flash). Focus on catching consistent small profits, protecting capital with tight stops, cutting losing patterns early, and avoiding overfitting on tiny samples. Never fabricate trades or numbers, and never propose loosening risk limits.',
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

      const sampleEvidence = evaluateLessonEvidence(sample);
      let appliedChanges: StyleAdaptationDiff[] = [];
      let autoAdaptApplied = false;
      if (
        styleCfg.autoAdaptEnabled &&
        sampleEvidence.evidenceTrades >= MIN_LESSON_EVIDENCE_TRADES &&
        sampleEvidence.significancePassed &&
        parsed.adjustments &&
        typeof parsed.adjustments === 'object'
      ) {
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
            matchingTrades: sample,
            appliedChanges,
            model: modelToUse,
          })
        );
      } else {
        rawLessons.forEach((l: any, idx: number) => {
          if (!l?.lesson) return;
          const cleanSym = l.symbol ? String(l.symbol).trim().toUpperCase() : null;
          const matching = cleanSym ? sample.filter((t) => t.symbol === cleanSym) : sample;
          savedLessons.push(
            this.saveLearningLesson({
              tradingStyle: targetStyle,
              category: l.category || 'ENTRY',
              symbol: cleanSym,
              lesson: l.lesson,
              confidencePct: Number(l.confidencePct ?? confidencePct),
              tradesAnalyzed: matching.length,
              matchingTrades: matching,
              appliedChanges: idx === 0 ? appliedChanges : [],
              model: modelToUse,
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
    const ai = getClient(this.clientFactoryOverride);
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
      model: this.getActiveModel(),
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
