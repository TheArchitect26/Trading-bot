import { randomUUID } from 'crypto';
import { addSystemLog, db } from './db';
import { marketData, type Bar } from './providers/marketData';
import { pythonEngine } from './pythonBridge';

export const MIN_META_TRAINING_SAMPLES = 200;
export const MIN_SHADOW_TRADES_FOR_PROMOTION = 30;
export const DEFAULT_TRIPLE_BARRIER_HORIZON = 10;

export interface MetaFeatureVector {
  rsi14: number;
  macd: number;
  macdHist: number;
  bbPctB: number;
  zScore: number;
  atrPct: number;
  relativeVolume: number;
  trendStrength: number;
  relStrengthVsSpy: number;
  ret1dPct: number;
  ret5dPct: number;
  ret20dPct: number;
  volatilityRank: number;
  timeOfDay: number;
  dayOfWeek: number;
  sectorCode: number;
}

export interface MetaPredictionResult {
  mode: 'ACTIVE' | 'SHADOW' | 'SHADOW_COLLECTING';
  modelVersion: number | null;
  rawProb: number | null;
  calibratedProb: number | null;
  threshold: number | null;
  decision: 'TAKE' | 'SKIP' | 'SHADOW_TAKE' | 'SHADOW_SKIP';
  kellyFraction: number;
  slotSizeMultiplier: number;
  shouldFilterOut: boolean;
  recentLiveAccuracyPct: number | null;
}

export interface SignalDatasetEntryInput {
  signalId?: string | null;
  timestamp?: string;
  symbol: string;
  timeframe?: string;
  strategyId: string;
  strategyName: string;
  action: string;
  regime: string;
  sector?: string;
  assetClass?: string;
  dataSource: 'live_api' | 'demo_sim';
  entryPrice: number;
  stopLoss?: number | null;
  takeProfit?: number | null;
  features: MetaFeatureVector;
  riskDecision: 'APPROVED' | 'VETOED' | 'SKIPPED';
  riskApproved: boolean;
  riskNotes?: string;
  aiVerdict?: 'APPROVE' | 'CAUTION' | 'VETO' | 'UNAVAILABLE' | 'NOT_RUN';
  aiConfidencePct?: number | null;
  horizonBars?: number;
  metaPrediction?: MetaPredictionResult | null;
  finalActionStatus:
    | 'TAKEN'
    | 'VETOED_DRIFT'
    | 'VETOED_REGIME'
    | 'VETOED_RISK'
    | 'VETOED_AI'
    | 'VETOED_META'
    | 'SKIPPED_BUDGET'
    | 'SKIPPED_SYSTEM'
    | 'REJECTED_EXEC'
    | 'SKIPPED';
}

function getLatestModelRow(status?: 'ACTIVE' | 'SHADOW') {
  try {
    if (status) {
      return db
        .prepare(`SELECT * FROM model_versions WHERE status = ? ORDER BY version DESC LIMIT 1`)
        .get(status) as any;
    }
    return db
      .prepare(`SELECT * FROM model_versions WHERE status IN ('ACTIVE', 'SHADOW') ORDER BY CASE WHEN status = 'ACTIVE' THEN 0 ELSE 1 END, version DESC LIMIT 1`)
      .get() as any;
  } catch {
    return null;
  }
}

export function getRecentMetaAccuracy(modelVersion?: number | null): { accuracyPct: number | null; sampleCount: number } {
  try {
    const row = modelVersion
      ? (db
          .prepare(
            `SELECT COUNT(*) as total,
                    SUM(CASE WHEN ((meta_decision IN ('TAKE', 'SHADOW_TAKE') AND label = 1) OR (meta_decision IN ('SKIP', 'SHADOW_SKIP') AND label = 0)) THEN 1 ELSE 0 END) as hits
             FROM signal_dataset
             WHERE outcome_status = 'LABELLED' AND data_source = 'live_api' AND meta_model_version = ?`
          )
          .get(modelVersion) as any)
      : (db
          .prepare(
            `SELECT COUNT(*) as total,
                    SUM(CASE WHEN ((meta_decision IN ('TAKE', 'SHADOW_TAKE') AND label = 1) OR (meta_decision IN ('SKIP', 'SHADOW_SKIP') AND label = 0)) THEN 1 ELSE 0 END) as hits
             FROM signal_dataset
             WHERE outcome_status = 'LABELLED' AND data_source = 'live_api' AND meta_decision IS NOT NULL`
          )
          .get() as any);
    const total = Number(row?.total || 0);
    if (total === 0) return { accuracyPct: null, sampleCount: 0 };
    return {
      accuracyPct: Number(((Number(row?.hits || 0) / total) * 100).toFixed(1)),
      sampleCount: total,
    };
  } catch {
    return { accuracyPct: null, sampleCount: 0 };
  }
}

export async function extractSignalFeatures(params: {
  symbol: string;
  timeframe?: string;
  sector?: string;
  timestamp?: string;
  bars?: Bar[];
  benchmarkBars?: Bar[];
  fallbackIndicators?: Record<string, any>;
}): Promise<MetaFeatureVector> {
  const tf = params.timeframe || '1D';
  const ts = params.timestamp || new Date().toISOString();
  const sector = params.sector || (params.symbol.includes('-USD') ? 'Crypto' : 'Other');

  let bars = params.bars;
  if (!bars || bars.length < 25) {
    const persisted = marketData.getPersistedBars(params.symbol, tf, 180);
    if (persisted.length >= 2) bars = persisted;
  }
  let bench = params.benchmarkBars;
  if (!bench || bench.length < 25) {
    const persistedSpy = marketData.getPersistedBars('SPY', tf, 180);
    if (persistedSpy.length >= 2) bench = persistedSpy;
  }

  if (bars && bars.length >= 20) {
    try {
      const vec = await pythonEngine.call<MetaFeatureVector>('extract_features', {
        bars,
        benchmarkBars: bench,
        symbol: params.symbol,
        sector,
        timestamp: ts,
      });
      return vec;
    } catch {
      // Fallback below
    }
  }

  const dt = new Date(ts);
  const ind = params.fallbackIndicators || {};
  return {
    rsi14: Number(ind.rsi14 ?? 50),
    macd: Number(ind.macd ?? 0),
    macdHist: Number(ind.macdHistogram ?? 0),
    bbPctB: 0.5,
    zScore: Number(ind.bbZScore ?? 0),
    atrPct: Number(ind.atrPct ?? 2.0),
    relativeVolume: Number(ind.relativeVolume ?? 1.0),
    trendStrength: Number(ind.trendStrength ?? 50),
    relStrengthVsSpy: Number(ind.relativeStrengthBench ?? 0),
    ret1dPct: Number(ind.dailyChangePct ?? 0),
    ret5dPct: Number(ind.ret5dPct ?? 0),
    ret20dPct: Number(ind.ret20dPct ?? 0),
    volatilityRank: 50,
    timeOfDay: Number((dt.getUTCHours() + dt.getUTCMinutes() / 60).toFixed(2)),
    dayOfWeek: (dt.getUTCDay() + 6) % 7,
    sectorCode: sector === 'Crypto' ? 10 : 0,
  };
}

export async function evaluateSignalWithMetaModel(params: {
  features: MetaFeatureVector;
  entryPrice: number;
  stopLoss?: number | null;
  takeProfit?: number | null;
  dataSource: 'live_api' | 'demo_sim';
}): Promise<MetaPredictionResult> {
  const slPct =
    params.stopLoss && params.entryPrice > 0
      ? Math.max(0.003, (params.entryPrice - params.stopLoss) / params.entryPrice)
      : 0.025;
  const tpPct =
    params.takeProfit && params.entryPrice > 0
      ? Math.max(0.005, (params.takeProfit - params.entryPrice) / params.entryPrice)
      : 0.05;

  const activeModel = getLatestModelRow('ACTIVE');
  const shadowModel = getLatestModelRow('SHADOW');
  const modelToRun = activeModel || shadowModel;

  if (!modelToRun || params.dataSource !== 'live_api') {
    const heurProb = Number(
      Math.max(
        0.35,
        Math.min(
          0.72,
          0.5 +
            (params.features.trendStrength - 50) * 0.002 +
            (params.features.relativeVolume - 1.0) * 0.04
        )
      ).toFixed(4)
    );
    return {
      mode: 'SHADOW_COLLECTING',
      modelVersion: null,
      rawProb: heurProb,
      calibratedProb: heurProb,
      threshold: 0.52,
      decision: heurProb >= 0.52 ? 'SHADOW_TAKE' : 'SHADOW_SKIP',
      kellyFraction: 0,
      slotSizeMultiplier: 1.0,
      shouldFilterOut: false,
      recentLiveAccuracyPct: null,
    };
  }

  try {
    const artifact = JSON.parse(modelToRun.artifact_json || '{}');
    const pred = await pythonEngine.call<{
      rawProb: number;
      calibratedProb: number;
      threshold: number;
      take: boolean;
      kellyFraction: number;
      slotSizeMultiplier: number;
    }>('meta_predict', {
      artifact,
      features: params.features,
      tpPct,
      slPct,
      threshold: Number(modelToRun.threshold || 0.55),
    });

    const isActive = modelToRun.status === 'ACTIVE';
    const acc = getRecentMetaAccuracy(modelToRun.version);
    return {
      mode: isActive ? 'ACTIVE' : 'SHADOW',
      modelVersion: Number(modelToRun.version),
      rawProb: pred.rawProb,
      calibratedProb: pred.calibratedProb,
      threshold: pred.threshold,
      decision: isActive ? (pred.take ? 'TAKE' : 'SKIP') : pred.take ? 'SHADOW_TAKE' : 'SHADOW_SKIP',
      kellyFraction: isActive ? pred.kellyFraction : 0,
      slotSizeMultiplier: isActive ? pred.slotSizeMultiplier : 1.0,
      shouldFilterOut: isActive && !pred.take,
      recentLiveAccuracyPct: acc.accuracyPct,
    };
  } catch {
    return {
      mode: 'SHADOW_COLLECTING',
      modelVersion: null,
      rawProb: null,
      calibratedProb: null,
      threshold: null,
      decision: 'SHADOW_TAKE',
      kellyFraction: 0,
      slotSizeMultiplier: 1.0,
      shouldFilterOut: false,
      recentLiveAccuracyPct: null,
    };
  }
}

export function recordSignalDatasetEntry(input: SignalDatasetEntryInput): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  const ts = input.timestamp || now;
  const f = input.features;
  const meta = input.metaPrediction;

  try {
    db.prepare(`
      INSERT INTO signal_dataset (
        id, signal_id, timestamp, symbol, timeframe, strategy_id, strategy_name, action,
        regime, sector, asset_class, data_source, entry_price, stop_loss, take_profit,
        features_json, rsi14, macd, macd_hist, bb_pct_b, bb_zscore, atr_pct,
        relative_volume, trend_strength, rs_vs_spy, ret_1d_pct, ret_5d_pct, ret_20d_pct,
        volatility_rank, time_of_day_hour, day_of_week, sector_code,
        risk_decision, risk_approved, risk_notes, ai_verdict, ai_confidence_pct,
        outcome_status, horizon_bars, meta_model_version, meta_prob_raw, meta_prob_calibrated,
        meta_decision, kelly_fraction, final_action_status, created_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        'PENDING', ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `).run(
      id,
      input.signalId ?? null,
      ts,
      input.symbol,
      input.timeframe || '1D',
      input.strategyId,
      input.strategyName,
      input.action,
      input.regime || 'UNKNOWN',
      input.sector || 'Other',
      input.assetClass || 'stock',
      input.dataSource,
      Number(input.entryPrice),
      input.stopLoss ?? null,
      input.takeProfit ?? null,
      JSON.stringify(f),
      f.rsi14,
      f.macd,
      f.macdHist,
      f.bbPctB,
      f.zScore,
      f.atrPct,
      f.relativeVolume,
      f.trendStrength,
      f.relStrengthVsSpy,
      f.ret1dPct,
      f.ret5dPct,
      f.ret20dPct,
      f.volatilityRank,
      f.timeOfDay,
      f.dayOfWeek,
      f.sectorCode,
      input.riskDecision,
      input.riskApproved ? 1 : 0,
      input.riskNotes || '',
      input.aiVerdict || 'NOT_RUN',
      input.aiConfidencePct ?? null,
      input.horizonBars ?? DEFAULT_TRIPLE_BARRIER_HORIZON,
      meta?.modelVersion ?? null,
      meta?.rawProb ?? null,
      meta?.calibratedProb ?? null,
      meta?.decision ?? null,
      meta?.kellyFraction ?? 0,
      input.finalActionStatus,
      now
    );
  } catch {
    // Non-blocking if schema not migrated yet in partial unit tests
  }
  return id;
}

/**
 * Compute triple-barrier labels (WIN/LOSS/TIMEOUT, realized return, MAE, MFE)
 * for pending live-data signals using persisted real market_bars.
 */
export async function labelPendingSignalsFromMarketBars(options?: {
  horizonBars?: number;
  limit?: number;
}): Promise<{ checked: number; newlyLabelled: number }> {
  const limit = Math.min(2000, Math.max(10, Number(options?.limit ?? 500)));
  let pending: any[] = [];
  try {
    pending = db
      .prepare(
        `SELECT * FROM signal_dataset
         WHERE outcome_status = 'PENDING' AND data_source = 'live_api'
         ORDER BY timestamp ASC
         LIMIT ?`
      )
      .all(limit) as any[];
  } catch {
    return { checked: 0, newlyLabelled: 0 };
  }

  if (pending.length === 0) {
    return { checked: 0, newlyLabelled: 0 };
  }

  const barCache = new Map<string, Bar[]>();
  const updStmt = db.prepare(`
    UPDATE signal_dataset
    SET outcome_status = 'LABELLED',
        label = ?,
        triple_barrier_outcome = ?,
        realized_return_pct = ?,
        baseline_return_pct = ?,
        mae_pct = ?,
        mfe_pct = ?,
        labelled_at = ?
    WHERE id = ?
  `);

  let newlyLabelled = 0;
  const now = new Date().toISOString();

  for (const row of pending) {
    const cacheKey = `${row.symbol}:${row.timeframe || '1D'}`;
    let bars = barCache.get(cacheKey);
    if (!bars) {
      bars = marketData.getPersistedBars(row.symbol, row.timeframe || '1D', 1000);
      barCache.set(cacheKey, bars);
    }
    if (!bars || bars.length < 3) continue;

    const sigDateKey = String(row.timestamp).slice(0, 10);
    let entryIdx = bars.findIndex((b) => String(b.timestamp) === String(row.timestamp) || String(b.timestamp).slice(0, 10) >= sigDateKey);
    if (entryIdx < 0) continue;

    const entryPrice = Number(row.entry_price || bars[entryIdx].close);
    if (entryPrice <= 0) continue;

    const tpPct =
      row.take_profit && entryPrice > 0
        ? Math.max(0.005, (Number(row.take_profit) - entryPrice) / entryPrice)
        : 0.05;
    const slPct =
      row.stop_loss && entryPrice > 0
        ? Math.max(0.003, (entryPrice - Number(row.stop_loss)) / entryPrice)
        : 0.025;
    const horizon = Math.max(1, Number(options?.horizonBars ?? row.horizon_bars ?? DEFAULT_TRIPLE_BARRIER_HORIZON));

    const labelled = await pythonEngine.call<any>('triple_barrier_label', {
      bars,
      entryIdx,
      tpPct,
      slPct,
      horizonBars: horizon,
      roundTripCostPct: 0.0015,
    });

    if (!labelled) continue;

    updStmt.run(
      labelled.label,
      labelled.outcome,
      labelled.realizedReturnPct,
      labelled.realizedReturnPct,
      labelled.maePct,
      labelled.mfePct,
      now,
      row.id
    );
    newlyLabelled++;
  }

  return { checked: pending.length, newlyLabelled };
}

/**
 * Evaluate SHADOW model performance against baseline over labelled trades
 * and promote ONLY once >= minShadowTrades (30) labelled evaluations strictly beat baseline net of costs.
 */
export async function evaluateShadowPromotion(minShadowTrades = MIN_SHADOW_TRADES_FOR_PROMOTION): Promise<{
  evaluated: boolean;
  promoted: boolean;
  shadowVersion?: number;
  tradesEvaluated?: number;
  modelExpectancyPct?: number;
  baselineExpectancyPct?: number;
  reason?: string;
}> {
  let shadow: any = null;
  try {
    shadow = db.prepare(`SELECT * FROM model_versions WHERE status = 'SHADOW' ORDER BY version DESC LIMIT 1`).get();
  } catch {
    return { evaluated: false, promoted: false, reason: 'model_versions table unavailable' };
  }
  if (!shadow) {
    return { evaluated: false, promoted: false, reason: 'No SHADOW model awaiting evaluation.' };
  }

  // Gather labelled live_api signals created on or after shadow creation OR tagged with this shadow version
  const shadowRows = db
    .prepare(
      `SELECT id, features_json, entry_price, stop_loss, take_profit, realized_return_pct, meta_model_version, meta_decision, meta_prob_calibrated
       FROM signal_dataset
       WHERE outcome_status = 'LABELLED'
         AND data_source = 'live_api'
         AND (meta_model_version = ? OR created_at >= ?)
       ORDER BY timestamp ASC`
    )
    .all(shadow.version, shadow.created_at) as any[];

  if (shadowRows.length === 0) {
    return { evaluated: true, promoted: false, shadowVersion: shadow.version, tradesEvaluated: 0, reason: 'Awaiting labelled shadow trades.' };
  }

  const artifact = JSON.parse(shadow.artifact_json || '{}');
  const threshold = Number(shadow.threshold || 0.55);

  let modelTakenReturns: number[] = [];
  let baselineReturns: number[] = [];

  for (const r of shadowRows) {
    const ret = Number(r.realized_return_pct ?? 0);
    baselineReturns.push(ret);

    let decision = r.meta_decision;
    let calProb = r.meta_prob_calibrated;
    if (r.meta_model_version !== shadow.version || !decision) {
      try {
        const f = JSON.parse(r.features_json || '{}');
        const pred = await pythonEngine.call<any>('meta_predict', { artifact, features: f, threshold });
        calProb = pred.calibratedProb;
        decision = pred.take ? 'SHADOW_TAKE' : 'SHADOW_SKIP';
        db.prepare(
          `UPDATE signal_dataset SET meta_model_version = ?, meta_prob_raw = ?, meta_prob_calibrated = ?, meta_decision = ? WHERE id = ?`
        ).run(shadow.version, pred.rawProb, calProb, decision, r.id);
      } catch {
        decision = 'SHADOW_TAKE';
      }
    }
    if (decision === 'SHADOW_TAKE' || decision === 'TAKE') {
      modelTakenReturns.push(ret);
    }
  }

  const tradesEvaluated = shadowRows.length;
  const baselineExp = Number((baselineReturns.reduce((a, b) => a + b, 0) / baselineReturns.length).toFixed(4));
  const modelExp =
    modelTakenReturns.length > 0
      ? Number((modelTakenReturns.reduce((a, b) => a + b, 0) / modelTakenReturns.length).toFixed(4))
      : 0;
  const beatsBaseline =
    tradesEvaluated >= minShadowTrades &&
    modelTakenReturns.length >= Math.max(5, Math.floor(minShadowTrades * 0.25)) &&
    modelExp > baselineExp &&
    modelExp > 0;

  db.prepare(`
    UPDATE model_versions
    SET shadow_trades_evaluated = ?,
        shadow_model_expectancy = ?,
        shadow_baseline_expectancy = ?,
        shadow_beats_baseline = ?
    WHERE id = ?
  `).run(tradesEvaluated, modelExp, baselineExp, beatsBaseline ? 1 : 0, shadow.id);

  if (beatsBaseline) {
    const now = new Date().toISOString();
    const tx = db.transaction(() => {
      db.prepare(`UPDATE model_versions SET status = 'RETIRED' WHERE status = 'ACTIVE'`).run();
      db.prepare(`UPDATE model_versions SET status = 'ACTIVE', activated_at = ? WHERE id = ?`).run(now, shadow.id);
    });
    tx();
    addSystemLog(
      'INFO',
      'MetaModel',
      `Promoted meta-model v${shadow.version} (${shadow.model_type}) from SHADOW to ACTIVE`,
      `Evaluated ${tradesEvaluated} shadow trades · Model ${modelExp >= 0 ? '+' : ''}${modelExp}% vs Baseline ${baselineExp >= 0 ? '+' : ''}${baselineExp}%`
    );
    return {
      evaluated: true,
      promoted: true,
      shadowVersion: shadow.version,
      tradesEvaluated,
      modelExpectancyPct: modelExp,
      baselineExpectancyPct: baselineExp,
      reason: `Shadow model v${shadow.version} beat baseline net of costs (${modelExp}% > ${baselineExp}%) across ${tradesEvaluated} trades.`,
    };
  }

  return {
    evaluated: true,
    promoted: false,
    shadowVersion: shadow.version,
    tradesEvaluated,
    modelExpectancyPct: modelExp,
    baselineExpectancyPct: baselineExp,
    reason:
      tradesEvaluated < minShadowTrades
        ? `Shadow mode collecting evaluations (${tradesEvaluated}/${minShadowTrades} labelled trades).`
        : `Shadow model expectancy (${modelExp}%) did not beat baseline (${baselineExp}%) net of costs.`,
  };
}

export async function retrainMetaModelIfReady(options?: {
  minSamples?: number;
  minShadowTrades?: number;
  force?: boolean;
}): Promise<{
  ok: boolean;
  mode: 'SHADOW_COLLECTING' | 'SHADOW_TRAINED' | 'ACTIVE';
  labelledSamples: number;
  minSamplesRequired: number;
  modelVersion?: number;
  shadowEvaluation?: any;
  reason: string;
}> {
  await labelPendingSignalsFromMarketBars();

  const minSamples = Math.max(30, Number(options?.minSamples ?? MIN_META_TRAINING_SAMPLES));
  const minShadow = Math.max(5, Number(options?.minShadowTrades ?? MIN_SHADOW_TRADES_FOR_PROMOTION));

  const labelledRows = db
    .prepare(
      `SELECT timestamp, features_json, label, realized_return_pct
       FROM signal_dataset
       WHERE outcome_status = 'LABELLED' AND data_source = 'live_api' AND label IS NOT NULL
       ORDER BY timestamp ASC`
    )
    .all() as any[];

  if (labelledRows.length < minSamples) {
    return {
      ok: true,
      mode: 'SHADOW_COLLECTING',
      labelledSamples: labelledRows.length,
      minSamplesRequired: minSamples,
      reason: `Meta-model in shadow mode: ${labelledRows.length}/${minSamples} labelled real-data signals collected.`,
    };
  }

  // Check if a recent model already exists trained on nearly the same sample count unless force=true
  const latest = getLatestModelRow();
  if (!options?.force && latest && Number(latest.sample_count || 0) >= labelledRows.length - 10) {
    const shadowEval = await evaluateShadowPromotion(minShadow);
    const current = getLatestModelRow();
    return {
      ok: true,
      mode: current?.status === 'ACTIVE' ? 'ACTIVE' : 'SHADOW_TRAINED',
      labelledSamples: labelledRows.length,
      minSamplesRequired: minSamples,
      modelVersion: current?.version,
      shadowEvaluation: shadowEval,
      reason: shadowEval.reason || `Meta-model v${current?.version} up to date (${labelledRows.length} labelled samples).`,
    };
  }

  const samples = labelledRows.map((r) => ({
    timestamp: r.timestamp,
    features: JSON.parse(r.features_json || '{}'),
    label: Number(r.label),
    realizedReturnPct: Number(r.realized_return_pct || 0),
  }));

  const trainRes = await pythonEngine.call<any>('meta_train', {
    samples,
    horizonBars: DEFAULT_TRIPLE_BARRIER_HORIZON,
    embargoBars: 2,
    minSamples,
    roundTripCostPct: 0.15,
  });

  if (!trainRes?.ok) {
    return {
      ok: false,
      mode: 'SHADOW_COLLECTING',
      labelledSamples: labelledRows.length,
      minSamplesRequired: minSamples,
      reason: trainRes?.reason || 'Meta-model training skipped.',
    };
  }

  const maxRow = db.prepare(`SELECT COALESCE(MAX(version), 0) as maxVer FROM model_versions`).get() as { maxVer: number };
  const nextVersion = Number(maxRow?.maxVer || 0) + 1;
  const now = new Date().toISOString();

  // New models ALWAYS start in SHADOW mode first until they beat baseline over >= 30 labelled trades!
  db.prepare(`
    INSERT INTO model_versions (
      id, version, model_type, status, train_start, train_end, sample_count,
      threshold, metrics_json, calibration_json, feature_importances_json, artifact_json,
      created_at
    ) VALUES (?, ?, ?, 'SHADOW', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    randomUUID(),
    nextVersion,
    trainRes.modelType,
    trainRes.trainStart,
    trainRes.trainEnd,
    trainRes.sampleCount,
    trainRes.threshold,
    JSON.stringify(trainRes.metrics || {}),
    JSON.stringify(trainRes.reliabilityTable || []),
    JSON.stringify(trainRes.featureImportances || {}),
    JSON.stringify(trainRes.artifact || {}),
    now
  );

  addSystemLog(
    'INFO',
    'MetaModel',
    `Trained candidate meta-model v${nextVersion} (${trainRes.modelType}) in SHADOW mode`,
    `Samples=${trainRes.sampleCount} · OOS AUC=${trainRes.metrics?.oosAuc} · Brier=${trainRes.metrics?.oosBrierScore} · Thr=${trainRes.threshold}`
  );

  const shadowEval = await evaluateShadowPromotion(minShadow);
  const current = getLatestModelRow();
  return {
    ok: true,
    mode: current?.status === 'ACTIVE' ? 'ACTIVE' : 'SHADOW_TRAINED',
    labelledSamples: labelledRows.length,
    minSamplesRequired: minSamples,
    modelVersion: nextVersion,
    shadowEvaluation: shadowEval,
    reason: `Trained v${nextVersion} in shadow mode (${labelledRows.length} samples). ${shadowEval.reason || ''}`,
  };
}

export function getMetaStatus() {
  try {
    const counts = db
      .prepare(
        `SELECT COUNT(*) as total,
                SUM(CASE WHEN outcome_status = 'LABELLED' THEN 1 ELSE 0 END) as labelled,
                SUM(CASE WHEN outcome_status = 'PENDING' THEN 1 ELSE 0 END) as pending,
                SUM(CASE WHEN outcome_status = 'LABELLED' AND data_source = 'live_api' THEN 1 ELSE 0 END) as liveLabelled
         FROM signal_dataset`
      )
      .get() as any;

    const versions = db
      .prepare(
        `SELECT id, version, model_type as modelType, status, train_start as trainStart, train_end as trainEnd,
                sample_count as sampleCount, threshold, metrics_json as metricsJson, calibration_json as calibrationJson,
                feature_importances_json as featureImportancesJson, shadow_trades_evaluated as shadowTradesEvaluated,
                shadow_model_expectancy as shadowModelExpectancy, shadow_baseline_expectancy as shadowBaselineExpectancy,
                shadow_beats_baseline as shadowBeatsBaseline, created_at as createdAt, activated_at as activatedAt
         FROM model_versions
         ORDER BY version DESC
         LIMIT 20`
      )
      .all() as any[];

    const parsedVersions = versions.map((v) => ({
      ...v,
      shadowBeatsBaseline: Boolean(v.shadowBeatsBaseline),
      metrics: JSON.parse(v.metricsJson || '{}'),
      calibration: JSON.parse(v.calibrationJson || '[]'),
      featureImportances: JSON.parse(v.featureImportancesJson || '{}'),
    }));

    const activeModel = parsedVersions.find((v) => v.status === 'ACTIVE') || null;
    const shadowModel = parsedVersions.find((v) => v.status === 'SHADOW') || null;
    const accuracy = getRecentMetaAccuracy(activeModel?.version ?? shadowModel?.version ?? null);

    return {
      totalSignals: Number(counts?.total || 0),
      labelledSignals: Number(counts?.labelled || 0),
      liveLabelledSignals: Number(counts?.liveLabelled || 0),
      pendingSignals: Number(counts?.pending || 0),
      minTrainingSamples: MIN_META_TRAINING_SAMPLES,
      minShadowTradesForPromotion: MIN_SHADOW_TRADES_FOR_PROMOTION,
      mode: activeModel ? 'ACTIVE' : shadowModel ? 'SHADOW' : 'SHADOW_COLLECTING',
      recentLiveAccuracyPct: accuracy.accuracyPct,
      activeModel,
      shadowModel,
      versions: parsedVersions,
    };
  } catch {
    return {
      totalSignals: 0,
      labelledSignals: 0,
      liveLabelledSignals: 0,
      pendingSignals: 0,
      minTrainingSamples: MIN_META_TRAINING_SAMPLES,
      minShadowTradesForPromotion: MIN_SHADOW_TRADES_FOR_PROMOTION,
      mode: 'SHADOW_COLLECTING',
      recentLiveAccuracyPct: null,
      activeModel: null,
      shadowModel: null,
      versions: [],
    };
  }
}
