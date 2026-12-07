import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { randomUUID } from 'crypto';
import { addAuditLog, addSystemLog, db, getPaperAccountSummary, getSetting, setSetting } from './db';
import { marketData } from './providers/marketData';
import { brokerService } from './providers/brokers';

export const AI_BRAIN_MODEL = 'gemini-4-hydrogen';
export const AI_BRAIN_LABEL = 'Gemini 4 Flash';

export interface AIBrainConfig {
  enabled: boolean;
  signalGateEnabled: boolean;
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

export interface AIBrainTrainingProposal {
  label: string;
  params: Record<string, number>;
  rationale: string;
  confidencePct: number;
  latencyMs: number;
}

type BrainBroadcastFn = (event: string, payload: any) => void;

const GEMINI_ENV_ALIASES = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY', 'GEMINI_KEY'];
const PLACEHOLDER_KEYS = new Set(['MY_GEMINI_API_KEY', 'YOUR_GEMINI_API_KEY', 'REPLACE_ME', 'CHANGEME']);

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

class QuantAIBrain {
  private broadcaster: BrainBroadcastFn = () => {};
  private lastVerifiedAt: string | null = null;
  private lastVerifyOk: boolean | null = null;
  private lastError: string | null = null;
  private lastSignalCallAt = 0;

  public setBroadcaster(fn: BrainBroadcastFn) {
    this.broadcaster = fn;
  }

  public getConfig(): AIBrainConfig {
    const raw = getSetting<Record<string, any>>('ai', {});
    return {
      enabled: raw.enabled !== false,
      signalGateEnabled: raw.signalGateEnabled !== false,
      trainingGuidanceEnabled: raw.trainingGuidanceEnabled !== false,
      vetoConfidenceThreshold: Math.min(95, Math.max(50, Number(raw.vetoConfidenceThreshold ?? 70))),
      model: AI_BRAIN_MODEL,
    };
  }

  public updateConfig(patch: Partial<AIBrainConfig>): AIBrainConfig {
    const prev = getSetting<Record<string, any>>('ai', {});
    const next: Record<string, any> = { ...prev, model: AI_BRAIN_MODEL };
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (typeof patch.signalGateEnabled === 'boolean') next.signalGateEnabled = patch.signalGateEnabled;
    if (typeof patch.trainingGuidanceEnabled === 'boolean') next.trainingGuidanceEnabled = patch.trainingGuidanceEnabled;
    if (patch.vetoConfidenceThreshold !== undefined && Number.isFinite(Number(patch.vetoConfidenceThreshold))) {
      next.vetoConfidenceThreshold = Math.min(95, Math.max(50, Math.round(Number(patch.vetoConfidenceThreshold))));
    }
    setSetting('ai', 'ai', next);
    addAuditLog('user', 'AI_BRAIN_CONFIG_UPDATE', 'ai', JSON.stringify({
      enabled: next.enabled !== false,
      signalGateEnabled: next.signalGateEnabled !== false,
      trainingGuidanceEnabled: next.trainingGuidanceEnabled !== false,
    }));
    const status = this.getStatus();
    this.broadcaster('brain:update', status);
    return this.getConfig();
  }

  private recordDecision(entry: {
    source: 'BOT_SIGNAL' | 'TRAINING_EPOCH' | 'MARKET_PULSE' | 'STRATEGY_DIRECTIVE';
    symbol?: string | null;
    strategyId?: string | null;
    strategyName?: string | null;
    action?: string | null;
    aiVerdict: 'APPROVE' | 'CAUTION' | 'VETO' | 'DIRECTIVE' | 'INSIGHT';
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
    let stats = { total: 0, approvals: 0, cautions: 0, vetoes: 0, directives: 0, pulses: 0 };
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
      }
    } catch {
      // Table might not exist in isolated partial DB tests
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
      authorityNotice:
        'AI Brain reviews signals (approve, scale down, or veto) and proposes walk-forward parameter hypotheses. Deterministic Python Risk Engine & Kill Switch always hold final hard authority.',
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
   * Real-time pre-trade BUY signal gate.
   * Strictly risk-reducing: can APPROVE (1.0x), CAUTION (0.5x–0.9x), or VETO (block entry).
   * Never raises size above Python Risk Engine limits or executes orders directly.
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

    // Light pacing guard so burst cycles do not spam Gemini quota
    if (Date.now() - this.lastSignalCallAt < 1500) {
      await new Promise((r) => setTimeout(r, 400));
    }
    this.lastSignalCallAt = Date.now();

    const t0 = Date.now();
    try {
      const prompt = JSON.stringify({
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
        recentHeadlines: (params.recentHeadlines || []).slice(0, 4),
      });

      const res = await ai.models.generateContent({
        model: AI_BRAIN_MODEL,
        contents: `Evaluate this paper BUY signal that already passed deterministic quantitative risk limits. Return APPROVE (sizeMultiplier 1.0), CAUTION (reduce position sizing, sizeMultiplier between 0.5 and 0.85), or VETO (block entry due to clear regime/catalyst/reward-risk danger).\n\nContext JSON:\n${prompt}`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction:
            'You are QuantPilot AI Risk & Signal Co-Pilot. Be disciplined, concise (1-2 sentence thesis), and strictly grounded in the provided JSON. Only VETO when there is a concrete adverse risk-reward, catalyst trap, drawdown strain, or severe regime mismatch.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              verdict: { type: Type.STRING, description: 'Strictly one of APPROVE, CAUTION, or VETO.' },
              confidencePct: { type: Type.INTEGER, description: '0 to 100 confidence in this decision.' },
              sizeMultiplier: { type: Type.NUMBER, description: '0.5 to 1.0 (use 1.0 for APPROVE, 0.5-0.85 for CAUTION, 0 for VETO).' },
              thesis: { type: Type.STRING, description: 'Concise 1-2 sentence quantitative rationale.' },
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

      const thesis = String(parsed.thesis || 'Reviewed against regime and portfolio exposure.');
      const riskFlags = Array.isArray(parsed.riskFlags) ? parsed.riskFlags.map((f: any) => String(f)).slice(0, 6) : [];

      this.lastVerifiedAt = new Date().toISOString();
      this.lastVerifyOk = true;
      this.lastError = null;

      this.recordDecision({
        source: 'BOT_SIGNAL',
        symbol: params.symbol,
        strategyId: params.strategyId,
        strategyName: params.strategyName,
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
   * Proposes an intelligent candidate parameter mutation for the 7-day autonomous trainer.
   * The Python engine clamps every number strictly inside risk bounds and validates causally out-of-sample.
   */
  public async proposeTrainingCandidate(params: {
    epochNum: number;
    strategyId: string;
    strategyKey: string;
    strategyName: string;
    currentParameters: Record<string, any>;
    recentIterations: Array<{
      epochNum: number;
      regimeContext: string;
      incumbentScore: number;
      candidateScore: number;
      verdict: string;
      promoted: boolean;
    }>;
    latestRegime?: string;
  }): Promise<AIBrainTrainingProposal | null> {
    const cfg = this.getConfig();
    const ai = getClient();
    if (!ai || !cfg.enabled || !cfg.trainingGuidanceEnabled) return null;

    const numericKeys = Object.entries(params.currentParameters || {})
      .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
      .map(([k]) => k);
    if (numericKeys.length === 0) return null;

    const t0 = Date.now();
    try {
      const res = await ai.models.generateContent({
        model: AI_BRAIN_MODEL,
        contents: `Propose ONE modest, risk-aware candidate parameter adjustment for walk-forward epoch #${params.epochNum} of strategy "${params.strategyName}" (key="${params.strategyKey}"). Keep stopLossPct in [1.5, 8.0] and takeProfitPct >= 1.5 * stopLossPct. Only output keys from allowedKeys.\n\nContext JSON:\n${JSON.stringify({
          allowedKeys: numericKeys,
          currentParameters: params.currentParameters,
          latestRegime: params.latestRegime || 'UNKNOWN',
          recentEpochs: params.recentIterations.slice(0, 5),
        })}`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction:
            'You are QuantPilot Quantitative Research Director. Propose disciplined, non-overfitted parameter tweaks tailored to the market regime and recent out-of-sample results.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              label: { type: Type.STRING, description: 'Short 2-4 word label for this variant.' },
              rationale: { type: Type.STRING, description: 'Concise 1-2 sentence hypothesis explaining why this may improve out-of-sample Sharpe.' },
              confidencePct: { type: Type.INTEGER },
              adjustments: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    key: { type: Type.STRING },
                    value: { type: Type.NUMBER },
                  },
                  required: ['key', 'value'],
                },
              },
            },
            required: ['label', 'rationale', 'confidencePct', 'adjustments'],
          },
        },
      });

      const latencyMs = Date.now() - t0;
      const parsed = JSON.parse((res.text || '{}').trim());
      const allowedSet = new Set(numericKeys);
      const proposed: Record<string, number> = {};
      for (const adj of parsed.adjustments || []) {
        if (adj && typeof adj.key === 'string' && allowedSet.has(adj.key) && typeof adj.value === 'number' && Number.isFinite(adj.value)) {
          proposed[adj.key] = adj.value;
        }
      }
      if (Object.keys(proposed).length === 0) return null;

      const label = `AI Brain: ${String(parsed.label || 'Regime Tuning').slice(0, 38)}`;
      const rationale = String(parsed.rationale || 'Proposed regime-adaptive candidate for causal walk-forward validation.');
      const confidencePct = Math.max(0, Math.min(100, Math.round(Number(parsed.confidencePct ?? 65))));

      this.lastVerifiedAt = new Date().toISOString();
      this.lastVerifyOk = true;
      this.lastError = null;

      this.recordDecision({
        source: 'TRAINING_EPOCH',
        strategyId: params.strategyId,
        strategyName: params.strategyName,
        action: `EPOCH_${params.epochNum}`,
        aiVerdict: 'DIRECTIVE',
        confidencePct,
        sizeMultiplier: 1.0,
        thesis: `${label} — ${rationale}`,
        riskFlags: [params.latestRegime || 'REGIME_CHECK'],
        suggestedParams: proposed,
        latencyMs,
      });

      return { label, params: proposed, rationale, confidencePct, latencyMs };
    } catch (err: any) {
      this.lastError = err?.message || 'AI training proposal failed';
      addSystemLog('WARN', 'AIBrain', `Training epoch #${params.epochNum} proposal skipped`, this.lastError || '');
      return null;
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
    const mdStatus = marketData.getStatus();
    const brokers = brokerService.getStatusAll();
    const latestRegimes = db
      .prepare(`SELECT symbol, regime, confidence, risk_environment, computed_at FROM market_regimes ORDER BY computed_at DESC LIMIT 4`)
      .all();
    const latestTrain = db
      .prepare(`SELECT status, duration_days, epochs_completed, promotions_count, summary FROM training_sessions ORDER BY started_at DESC LIMIT 1`)
      .get();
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
        openPositions: account.positions.map((p: any) => ({ symbol: p.symbol, qty: p.qty, unrealizedPnl: p.unrealizedPnl })),
      },
      connections: {
        marketData: { provider: mdStatus.provider, mode: mdStatus.mode, cachedLiveSymbols: marketData.getCachedSymbolsCount(), integrityState: mdStatus.integrityState, lastError: mdStatus.lastError },
        brokers: brokers.map((b) => ({ provider: b.provider, status: b.status, configured: b.configured, connected: b.connected, lastError: b.lastError })),
      },
      latestRegimes,
      trainingCampaign: latestTrain || { status: 'IDLE' },
      openRisks,
      recentNews,
    };

    const res = await ai.models.generateContent({
      model: AI_BRAIN_MODEL,
      contents: `Synthesize a crisp live executive QuantPilot AI Brain Pulse based strictly on this real telemetry JSON. Identify portfolio stance, active data/broker connection health, top risk priority, and immediate recommended action for the operator.\n\n${JSON.stringify(payload)}`,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        systemInstruction:
          'You are the central AI Brain inside QuantPilot. Never fabricate metrics. Clearly distinguish live API feeds vs demo/paper state. Be direct, practical, and concise (3-4 sentences max in thesis).',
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
