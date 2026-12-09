import { randomUUID } from 'crypto';
import { addAuditLog, addSystemLog, db } from './db';
import { marketData } from './providers/marketData';
import { DEFAULT_TRAIN_SYMBOLS } from './autoTrainer';
import { getMetaStatus } from './metaLabeling';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function round(n: number, decimals = 2): number {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export interface StrategyPerformanceBreakdown {
  strategyId: string;
  strategyName: string;
  enabled: boolean;
  version: number;
  driftState: string;
  trades: number;
  wins: number;
  winRatePct: number;
  expectancyUsd: number;
  profitFactor: number;
  netPnlUsd: number;
  totalFeesUsd: number;
  avgHoldMinutes: number;
  avgSlippageBps: number;
}

export interface RegimePerformanceBreakdown {
  regime: string;
  sampleCount: number;
  wins: number;
  winRatePct: number;
  expectancyPct: number;
  avgMaePct: number;
  avgMfePct: number;
}

export interface WeeklyReviewPayload {
  id: string;
  createdAt: string;
  windowDays: number;
  source: 'manual' | 'scheduled';
  metrics: {
    tradesCount: number;
    winsCount: number;
    lossesCount: number;
    hitRatePct: number;
    expectancyUsd: number;
    expectancyPct: number;
    profitFactor: number;
    netPnlUsd: number;
    grossWinUsd: number;
    grossLossUsd: number;
    avgMaePct: number;
    avgMfePct: number;
    maxMaePct: number;
    maxMfePct: number;
    costDragUsd: number;
    totalFeesUsd: number;
    totalSlippageUsd: number;
    costDragPctOfGross: number;
    avgFillSlippageBps: number;
  };
  strategyRecommendations: Array<{
    strategyId: string;
    strategyName: string;
    recommendation: 'ENABLE' | 'KEEP_ENABLED' | 'DISABLE';
    reason: string;
    trades: number;
    expectancyUsd: number;
    profitFactor: number;
  }>;
  regimeRecommendations: Array<{
    regime: string;
    recommendation: 'ENABLE' | 'KEEP_ENABLED' | 'DISABLE';
    reason: string;
    samples: number;
    winRatePct: number;
    expectancyPct: number;
  }>;
  sections: {
    observedData: string;
    interpretation: string;
    counterargument: string;
    riskFactors: string;
    scenarios: string;
    confidence: string;
    actionStatus: string;
  };
}

export function getPerStrategyPerformance(): StrategyPerformanceBreakdown[] {
  const strategies = db
    .prepare(`SELECT id, name, enabled, version, COALESCE(drift_state, 'HEALTHY') as driftState FROM strategies`)
    .all() as Array<{ id: string; name: string; enabled: number; version: number; driftState: string }>;

  const trades = db
    .prepare(
      `SELECT strategy_id as strategyId, strategy_name as strategyName, pnl, fees,
              COALESCE(hold_minutes, duration_hours * 60.0) as holdMinutes,
              COALESCE(fill_slippage_bps, 0) as fillSlippageBps
       FROM trades
       WHERE account_id = 'paper_primary'`
    )
    .all() as any[];

  const byStrat = new Map<string, any[]>();
  for (const t of trades) {
    const key = t.strategyId || t.strategyName || 'manual';
    if (!byStrat.has(key)) byStrat.set(key, []);
    byStrat.get(key)!.push(t);
  }

  const out: StrategyPerformanceBreakdown[] = [];
  const seenIds = new Set<string>();

  for (const s of strategies) {
    seenIds.add(s.id);
    const list = byStrat.get(s.id) || byStrat.get(s.name) || [];
    out.push(aggregateStrategyRows(s.id, s.name, Boolean(s.enabled), Number(s.version || 1), s.driftState, list));
  }

  for (const [key, list] of byStrat.entries()) {
    if (seenIds.has(key) || strategies.some((s) => s.name === key)) continue;
    const first = list[0];
    out.push(aggregateStrategyRows(key, first?.strategyName || key, true, 1, 'HEALTHY', list));
  }

  return out.sort((a, b) => b.trades - a.trades || b.netPnlUsd - a.netPnlUsd);
}

function aggregateStrategyRows(
  strategyId: string,
  strategyName: string,
  enabled: boolean,
  version: number,
  driftState: string,
  list: any[]
): StrategyPerformanceBreakdown {
  const n = list.length;
  if (n === 0) {
    return {
      strategyId,
      strategyName,
      enabled,
      version,
      driftState,
      trades: 0,
      wins: 0,
      winRatePct: 0,
      expectancyUsd: 0,
      profitFactor: 0,
      netPnlUsd: 0,
      totalFeesUsd: 0,
      avgHoldMinutes: 0,
      avgSlippageBps: 0,
    };
  }
  const wins = list.filter((t) => Number(t.pnl) > 0).length;
  const grossWin = list.filter((t) => Number(t.pnl) > 0).reduce((a, t) => a + Number(t.pnl), 0);
  const grossLoss = Math.abs(list.filter((t) => Number(t.pnl) < 0).reduce((a, t) => a + Number(t.pnl), 0));
  const netPnl = list.reduce((a, t) => a + Number(t.pnl || 0), 0);
  const totalFees = list.reduce((a, t) => a + Number(t.fees || 0), 0);
  const avgHold = list.reduce((a, t) => a + Number(t.holdMinutes || 0), 0) / n;
  const avgSlip = list.reduce((a, t) => a + Number(t.fillSlippageBps || 0), 0) / n;

  return {
    strategyId,
    strategyName,
    enabled,
    version,
    driftState,
    trades: n,
    wins,
    winRatePct: round((wins / n) * 100, 1),
    expectancyUsd: round(netPnl / n, 2),
    profitFactor: grossLoss > 0 ? round(grossWin / grossLoss, 2) : grossWin > 0 ? 9.99 : 0,
    netPnlUsd: round(netPnl, 2),
    totalFeesUsd: round(totalFees, 2),
    avgHoldMinutes: round(avgHold, 1),
    avgSlippageBps: round(avgSlip, 2),
  };
}

export function getPerRegimePerformance(): RegimePerformanceBreakdown[] {
  try {
    const rows = db
      .prepare(
        `SELECT COALESCE(NULLIF(regime, ''), 'UNKNOWN') as regime,
                label, realized_return_pct as retPct, mae_pct as maePct, mfe_pct as mfePct
         FROM signal_dataset
         WHERE outcome_status = 'LABELLED'`
      )
      .all() as any[];

    if (rows.length > 0) {
      const grouped = new Map<string, any[]>();
      for (const r of rows) {
        if (!grouped.has(r.regime)) grouped.set(r.regime, []);
        grouped.get(r.regime)!.push(r);
      }
      return Array.from(grouped.entries())
        .map(([regime, items]) => {
          const n = items.length;
          const wins = items.filter((i) => Number(i.label) === 1 || Number(i.retPct) > 0).length;
          const avgRet = items.reduce((a, i) => a + Number(i.retPct || 0), 0) / n;
          const avgMae = items.reduce((a, i) => a + Number(i.maePct || 0), 0) / n;
          const avgMfe = items.reduce((a, i) => a + Number(i.mfePct || 0), 0) / n;
          return {
            regime,
            sampleCount: n,
            wins,
            winRatePct: round((wins / n) * 100, 1),
            expectancyPct: round(avgRet, 3),
            avgMaePct: round(avgMae, 3),
            avgMfePct: round(avgMfe, 3),
          };
        })
        .sort((a, b) => b.sampleCount - a.sampleCount);
    }

    // Fallback to closed trades market_conditions when no labelled signal_dataset rows exist yet
    const tradeRows = db
      .prepare(
        `SELECT COALESCE(NULLIF(market_conditions, ''), 'UNKNOWN') as regime,
                pnl, pnl_pct as pnlPct, COALESCE(mae_pct, 0) as maePct, COALESCE(mfe_pct, 0) as mfePct
         FROM trades WHERE account_id = 'paper_primary'`
      )
      .all() as any[];
    const grouped = new Map<string, any[]>();
    for (const r of tradeRows) {
      if (!grouped.has(r.regime)) grouped.set(r.regime, []);
      grouped.get(r.regime)!.push(r);
    }
    return Array.from(grouped.entries()).map(([regime, items]) => {
      const n = items.length;
      const wins = items.filter((i) => Number(i.pnl) > 0).length;
      return {
        regime,
        sampleCount: n,
        wins,
        winRatePct: round((wins / n) * 100, 1),
        expectancyPct: round(items.reduce((a, i) => a + Number(i.pnlPct || 0), 0) / n, 3),
        avgMaePct: round(items.reduce((a, i) => a + Number(i.maePct || 0), 0) / n, 3),
        avgMfePct: round(items.reduce((a, i) => a + Number(i.mfePct || 0), 0) / n, 3),
      };
    });
  } catch {
    return [];
  }
}

export function getPaperFillQualityMetrics() {
  try {
    const execRows = db
      .prepare(
        `SELECT id, symbol, side, order_type as orderType, requested_qty as requestedQty, filled_qty as filledQty,
                signal_price as signalPrice, fill_price as fillPrice, spread_cost as spreadCost,
                slippage_cost as slippageCost, impact_cost as impactCost, fee,
                total_friction_bps as totalFrictionBps, latency_ms as latencyMs, status, created_at as createdAt
         FROM execution_simulations
         ORDER BY created_at DESC
         LIMIT 200`
      )
      .all() as any[];

    const tradeSlipRows = db
      .prepare(
        `SELECT id, symbol, side, signal_price as signalPrice, exit_price as fillPrice,
                fill_slippage_bps as slippageBps, fees as fee, exit_date as createdAt
         FROM trades
         WHERE account_id = 'paper_primary' AND signal_price IS NOT NULL
         ORDER BY exit_date DESC
         LIMIT 100`
      )
      .all() as any[];

    const slipBpsList: number[] = [];
    let totalFeesUsd = 0;
    let totalSlippageCostUsd = 0;
    let partialCount = 0;
    let rejectedCount = 0;

    const fills: Array<{
      id: string;
      symbol: string;
      side: string;
      signalPrice: number;
      fillPrice: number;
      slippageBps: number;
      totalFrictionBps: number;
      feeUsd: number;
      status: string;
      createdAt: string;
    }> = [];

    for (const r of execRows) {
      if (r.status === 'REJECTED') {
        rejectedCount++;
        continue;
      }
      if (r.status === 'PARTIAL') partialCount++;
      const sigP = Number(r.signalPrice || 0);
      const fillP = Number(r.fillPrice || 0);
      const bps = sigP > 0 ? round((Math.abs(fillP - sigP) / sigP) * 10000, 2) : Number(r.totalFrictionBps || 0);
      slipBpsList.push(bps);
      totalFeesUsd += Number(r.fee || 0);
      totalSlippageCostUsd += Number(r.slippageCost || 0) + Number(r.spreadCost || 0) + Number(r.impactCost || 0);
      if (fills.length < 25) {
        fills.push({
          id: r.id,
          symbol: r.symbol,
          side: r.side,
          signalPrice: round(sigP, 4),
          fillPrice: round(fillP, 4),
          slippageBps: bps,
          totalFrictionBps: round(Number(r.totalFrictionBps || bps), 2),
          feeUsd: round(Number(r.fee || 0), 2),
          status: r.status,
          createdAt: r.createdAt,
        });
      }
    }

    if (fills.length === 0 && tradeSlipRows.length > 0) {
      for (const t of tradeSlipRows) {
        const bps = Number(t.slippageBps || 0);
        slipBpsList.push(bps);
        totalFeesUsd += Number(t.fee || 0);
        if (fills.length < 25) {
          fills.push({
            id: t.id,
            symbol: t.symbol,
            side: t.side || 'SELL',
            signalPrice: round(Number(t.signalPrice || 0), 4),
            fillPrice: round(Number(t.fillPrice || 0), 4),
            slippageBps: round(bps, 2),
            totalFrictionBps: round(bps, 2),
            feeUsd: round(Number(t.fee || 0), 2),
            status: 'FILLED',
            createdAt: t.createdAt,
          });
        }
      }
    }

    const avgSlippageBps =
      slipBpsList.length > 0 ? round(slipBpsList.reduce((a, b) => a + b, 0) / slipBpsList.length, 2) : 0;

    return {
      totalEvaluatedFills: slipBpsList.length,
      partialFillCount: partialCount,
      rejectedCount,
      avgSlippageBps,
      medianSlippageBps: round(median(slipBpsList), 2),
      p95SlippageBps: round(percentile(slipBpsList, 95), 2),
      totalFeesUsd: round(totalFeesUsd, 2),
      totalSlippageAndSpreadUsd: round(totalSlippageCostUsd, 2),
      recentFills: fills,
    };
  } catch {
    return {
      totalEvaluatedFills: 0,
      partialFillCount: 0,
      rejectedCount: 0,
      avgSlippageBps: 0,
      medianSlippageBps: 0,
      p95SlippageBps: 0,
      totalFeesUsd: 0,
      totalSlippageAndSpreadUsd: 0,
      recentFills: [],
    };
  }
}

export function getChallengersAndEvents() {
  try {
    const challengers = db
      .prepare(`SELECT * FROM strategy_challengers ORDER BY started_at DESC LIMIT 30`)
      .all()
      .map((r: any) => ({
        id: r.id,
        strategyId: r.strategy_id,
        strategyName: r.strategy_name,
        incumbentVersion: Number(r.incumbent_version),
        candidateVersion: Number(r.candidate_version),
        candidateLabel: r.candidate_label,
        status: r.status,
        sizeMultiplier: Number(r.size_multiplier),
        minLiveTrades: Number(r.min_live_trades),
        tradesCompleted: Number(r.trades_completed),
        winsCount: Number(r.wins_count),
        winRatePct: r.trades_completed > 0 ? round((Number(r.wins_count) / Number(r.trades_completed)) * 100, 1) : 0,
        challengerPnl: round(Number(r.challenger_pnl || 0), 2),
        challengerExpectancy:
          r.trades_completed > 0 ? round(Number(r.challenger_pnl || 0) / Number(r.trades_completed), 2) : 0,
        incumbentExpectancy: round(Number(r.incumbent_expectancy || 0), 2),
        startedAt: r.started_at,
        completedAt: r.completed_at || null,
        rollbackReason: r.rollback_reason || null,
      }));

    const activeChallengers = challengers.filter((c) => c.status === 'CHALLENGER');
    const promotionsAndRollbacks = challengers
      .filter((c) => c.status === 'ADOPTED' || c.status === 'ROLLED_BACK')
      .map((c) => ({
        id: c.id,
        entity: c.strategyName,
        kind: c.status === 'ADOPTED' ? 'PROMOTION' : 'ROLLBACK',
        fromVersion: c.incumbentVersion,
        toVersion: c.candidateVersion,
        summary:
          c.status === 'ADOPTED'
            ? `Adopted candidate v${c.candidateVersion} after ${c.tradesCompleted} live trades ($${c.challengerPnl} PnL)`
            : `Rolled back v${c.candidateVersion}: ${c.rollbackReason || 'underperformed or drift degraded'}`,
        timestamp: c.completedAt || c.startedAt,
      }));

    return { activeChallengers, challengers, promotionsAndRollbacks };
  } catch {
    return { activeChallengers: [], challengers: [], promotionsAndRollbacks: [] };
  }
}

export function getWeeklyReviews(limit = 10): WeeklyReviewPayload[] {
  try {
    const rows = db
      .prepare(`SELECT * FROM research_reports WHERE role = 'WEEKLY_PERFORMANCE_REVIEW' ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as any[];
    return rows.map((r) => {
      const parsed = JSON.parse(r.report_json || '{}');
      return {
        id: r.id,
        createdAt: r.created_at,
        windowDays: parsed.windowDays ?? 7,
        source: parsed.source || 'manual',
        metrics: parsed.metrics || {},
        strategyRecommendations: parsed.strategyRecommendations || [],
        regimeRecommendations: parsed.regimeRecommendations || [],
        sections: {
          observedData: parsed.observedData || '',
          interpretation: parsed.interpretation || '',
          counterargument: parsed.counterargument || '',
          riskFactors: parsed.riskFactors || '',
          scenarios: parsed.scenarios || '',
          confidence: parsed.confidence || '',
          actionStatus: parsed.actionStatus || '',
        },
      };
    });
  } catch {
    return [];
  }
}

export function generateWeeklyPerformanceReview(options?: {
  windowDays?: number;
  source?: 'manual' | 'scheduled';
}): WeeklyReviewPayload {
  const windowDays = Math.max(1, Math.min(90, Number(options?.windowDays ?? 7)));
  const source = options?.source === 'scheduled' ? 'scheduled' : 'manual';
  const sinceIso = new Date(Date.now() - windowDays * 86_400_000).toISOString();

  let trades = db
    .prepare(
      `SELECT id, symbol, strategy_id as strategyId, strategy_name as strategyName,
              pnl, pnl_pct as pnlPct, fees, fill_slippage_bps as fillSlippageBps,
              COALESCE(allocated_usd, entry_price * qty) as allocatedUsd,
              mae_pct as maePct, mfe_pct as mfePct, exit_date as exitDate
       FROM trades
       WHERE account_id = 'paper_primary' AND exit_date >= ?
       ORDER BY exit_date DESC`
    )
    .all(sinceIso) as any[];

  // If no trades fell strictly inside windowDays, inspect available recent history while reporting accurately
  const usedFallbackAllTrades = trades.length === 0;
  if (usedFallbackAllTrades) {
    trades = db
      .prepare(
        `SELECT id, symbol, strategy_id as strategyId, strategy_name as strategyName,
                pnl, pnl_pct as pnlPct, fees, fill_slippage_bps as fillSlippageBps,
                COALESCE(allocated_usd, entry_price * qty) as allocatedUsd,
                mae_pct as maePct, mfe_pct as mfePct, exit_date as exitDate
         FROM trades
         WHERE account_id = 'paper_primary'
         ORDER BY exit_date DESC
         LIMIT 200`
      )
      .all() as any[];
  }

  const tradesCount = trades.length;
  const winsCount = trades.filter((t) => Number(t.pnl) > 0).length;
  const lossesCount = trades.filter((t) => Number(t.pnl) < 0).length;
  const hitRatePct = tradesCount > 0 ? round((winsCount / tradesCount) * 100, 1) : 0;

  const grossWinUsd = round(
    trades.filter((t) => Number(t.pnl) > 0).reduce((a, t) => a + Number(t.pnl), 0),
    2
  );
  const grossLossUsd = round(
    Math.abs(trades.filter((t) => Number(t.pnl) < 0).reduce((a, t) => a + Number(t.pnl), 0)),
    2
  );
  const netPnlUsd = round(
    trades.reduce((a, t) => a + Number(t.pnl || 0), 0),
    2
  );
  const expectancyUsd = tradesCount > 0 ? round(netPnlUsd / tradesCount, 2) : 0;
  const expectancyPct =
    tradesCount > 0 ? round(trades.reduce((a, t) => a + Number(t.pnlPct || 0), 0) / tradesCount, 3) : 0;
  const profitFactor = grossLossUsd > 0 ? round(grossWinUsd / grossLossUsd, 2) : grossWinUsd > 0 ? 9.99 : 0;

  // Compute MAE/MFE from trades or labelled signal_dataset fallback
  const signalExtremes = db
    .prepare(
      `SELECT mae_pct as maePct, mfe_pct as mfePct
       FROM signal_dataset
       WHERE outcome_status = 'LABELLED' AND mae_pct IS NOT NULL AND mfe_pct IS NOT NULL
         ${usedFallbackAllTrades ? '' : 'AND timestamp >= ?'}
       LIMIT 500`
    )
    .all(...(usedFallbackAllTrades ? [] : [sinceIso])) as any[];

  const maeList: number[] = trades
    .filter((t) => t.maePct !== null && t.maePct !== undefined)
    .map((t) => Number(t.maePct));
  const mfeList: number[] = trades
    .filter((t) => t.mfePct !== null && t.mfePct !== undefined)
    .map((t) => Number(t.mfePct));

  if (maeList.length === 0 && signalExtremes.length > 0) {
    for (const se of signalExtremes) {
      maeList.push(Number(se.maePct || 0));
      mfeList.push(Number(se.mfePct || 0));
    }
  }

  const avgMaePct = maeList.length > 0 ? round(maeList.reduce((a, b) => a + b, 0) / maeList.length, 3) : 0;
  const avgMfePct = mfeList.length > 0 ? round(mfeList.reduce((a, b) => a + b, 0) / mfeList.length, 3) : 0;
  const maxMaePct = maeList.length > 0 ? round(Math.min(...maeList), 3) : 0;
  const maxMfePct = mfeList.length > 0 ? round(Math.max(...mfeList), 3) : 0;

  // Cost drag across fees + execution slippage
  const totalFeesUsd = round(
    trades.reduce((a, t) => a + Number(t.fees || 0), 0),
    2
  );
  const fillQual = getPaperFillQualityMetrics();
  const totalSlippageUsd = round(
    fillQual.totalSlippageAndSpreadUsd > 0
      ? fillQual.totalSlippageAndSpreadUsd
      : trades.reduce((a, t) => a + (Number(t.allocatedUsd || 0) * Number(t.fillSlippageBps || 0)) / 10000, 0),
    2
  );
  const costDragUsd = round(totalFeesUsd + totalSlippageUsd, 2);
  const grossTotal = grossWinUsd + grossLossUsd;
  const costDragPctOfGross = grossTotal > 0 ? round((costDragUsd / grossTotal) * 100, 2) : 0;
  const avgFillSlippageBps =
    tradesCount > 0 && trades.some((t) => Number(t.fillSlippageBps || 0) > 0)
      ? round(trades.reduce((a, t) => a + Number(t.fillSlippageBps || 0), 0) / tradesCount, 2)
      : fillQual.avgSlippageBps;

  const stratPerf = getPerStrategyPerformance();
  const strategyRecommendations = stratPerf.map((s) => {
    let recommendation: 'ENABLE' | 'KEEP_ENABLED' | 'DISABLE' = s.enabled ? 'KEEP_ENABLED' : 'ENABLE';
    let reason = 'Insufficient sample size (< 10 trades); continue collecting paper evidence.';
    if (s.driftState === 'SUSPENDED' || s.driftState === 'DEGRADED') {
      recommendation = 'DISABLE';
      reason = `Strategy drift state is ${s.driftState}; keep paused until revalidated.`;
    } else if (s.trades >= 10 && (s.expectancyUsd < 0 || s.profitFactor < 1.0)) {
      recommendation = 'DISABLE';
      reason = `Negative expectancy ($${s.expectancyUsd}/trade, PF ${s.profitFactor}) across ${s.trades} trades.`;
    } else if (!s.enabled && s.trades >= 10 && s.expectancyUsd > 0 && s.profitFactor >= 1.15) {
      recommendation = 'ENABLE';
      reason = `Positive expectancy ($${s.expectancyUsd}/trade, PF ${s.profitFactor}); eligible to enable.`;
    } else if (s.trades > 0) {
      reason = `Net $${s.netPnlUsd}, win rate ${s.winRatePct}%, PF ${s.profitFactor}.`;
    }
    return {
      strategyId: s.strategyId,
      strategyName: s.strategyName,
      recommendation,
      reason,
      trades: s.trades,
      expectancyUsd: s.expectancyUsd,
      profitFactor: s.profitFactor,
    };
  });

  const regimePerf = getPerRegimePerformance();
  const regimeRecommendations = regimePerf.map((r) => {
    let recommendation: 'ENABLE' | 'KEEP_ENABLED' | 'DISABLE' = 'KEEP_ENABLED';
    let reason = 'Sample size building.';
    if (r.regime === 'HIGH_VOLATILITY_BEAR' || (r.sampleCount >= 10 && r.expectancyPct < -0.15)) {
      recommendation = 'DISABLE';
      reason = `Adverse regime expectancy (${r.expectancyPct}%, win rate ${r.winRatePct}%) over ${r.sampleCount} samples.`;
    } else if (r.sampleCount >= 10 && r.expectancyPct > 0.1) {
      recommendation = 'ENABLE';
      reason = `Favorable regime expectancy (${r.expectancyPct}%, win rate ${r.winRatePct}%).`;
    } else if (r.sampleCount > 0) {
      reason = `${r.winRatePct}% hit rate, ${r.expectancyPct}% expectancy across ${r.sampleCount} sample(s).`;
    }
    return {
      regime: r.regime,
      recommendation,
      reason,
      samples: r.sampleCount,
      winRatePct: r.winRatePct,
      expectancyPct: r.expectancyPct,
    };
  });

  const metrics = {
    tradesCount,
    winsCount,
    lossesCount,
    hitRatePct,
    expectancyUsd,
    expectancyPct,
    profitFactor,
    netPnlUsd,
    grossWinUsd,
    grossLossUsd,
    avgMaePct,
    avgMfePct,
    maxMaePct,
    maxMfePct,
    costDragUsd,
    totalFeesUsd,
    totalSlippageUsd,
    costDragPctOfGross,
    avgFillSlippageBps,
  };

  const disabledStrats = strategyRecommendations.filter((r) => r.recommendation === 'DISABLE').map((r) => r.strategyName);
  const disabledRegimes = regimeRecommendations.filter((r) => r.recommendation === 'DISABLE').map((r) => r.regime);

  const sections = {
    observedData: `Window: ${usedFallbackAllTrades ? 'All Available Trades' : `Last ${windowDays}d`}. Closed Trades: ${tradesCount} (${winsCount}W / ${lossesCount}L, Hit Rate ${hitRatePct}%). Net P&L: $${netPnlUsd}, Expectancy: $${expectancyUsd}/trade (${expectancyPct}%), Profit Factor: ${profitFactor}. MAE avg/max: ${avgMaePct}% / ${maxMaePct}%. MFE avg/max: ${avgMfePct}% / ${maxMfePct}%. Cost Drag: $${costDragUsd} (Fees $${totalFeesUsd} + Slippage $${totalSlippageUsd}, avg ${avgFillSlippageBps} bps).`,
    interpretation: `Evaluated ${strategyRecommendations.length} strategies and ${regimeRecommendations.length} regime buckets. Disable candidates — Strategies: ${disabledStrats.length ? disabledStrats.join(', ') : 'None'}; Regimes: ${disabledRegimes.length ? disabledRegimes.join(', ') : 'None'}.`,
    counterargument:
      tradesCount < 30
        ? `Sample count (${tradesCount} trades) is below 30; expectancy and profit factor carry wide sampling error.`
        : 'Out-of-sample regime shifts or spread expansion can compress historical profit factor rapidly.',
    riskFactors: `Execution friction consumed ${costDragPctOfGross}% of gross volume ($${costDragUsd}); avg fill slippage vs signal price is ${avgFillSlippageBps} bps.`,
    scenarios:
      'Keep DISABLE recommendations paused while running meta-model shadow evaluation; re-enable only after walk-forward + 20-trade challenger confirmation passes.',
    confidence: tradesCount >= 30 ? 'Medium-High (sample >= 30 trades)' : 'Low-Medium (sample < 30 trades)',
    actionStatus: 'READ-ONLY ADVISORY REPORT — Stored in research_reports; deterministic Risk Engine holds authority.',
  };

  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const storedJson = {
    windowDays,
    source,
    metrics,
    strategyRecommendations,
    regimeRecommendations,
    ...sections,
  };

  db.prepare(`
    INSERT INTO research_reports (id, role, prompt, report_json, tools_used_json, model, created_at)
    VALUES (?, 'WEEKLY_PERFORMANCE_REVIEW', ?, ?, ?, 'deterministic-weekly-reviewer', ?)
  `).run(
    id,
    `Weekly Automated Performance Review (${windowDays}d, ${source})`,
    JSON.stringify(storedJson),
    JSON.stringify(['trades', 'execution_simulations', 'signal_dataset', 'strategy_challengers', 'strategies']),
    createdAt
  );

  addAuditLog(
    source === 'scheduled' ? 'system' : 'user',
    'WEEKLY_PERFORMANCE_REVIEW',
    id,
    `Trades=${tradesCount}, HitRate=${hitRatePct}%, Exp=$${expectancyUsd}, PF=${profitFactor}, CostDrag=$${costDragUsd}`
  );
  addSystemLog(
    'INFO',
    'WeeklyReview',
    `Generated weekly performance review (${source})`,
    `Trades=${tradesCount}, Hit=${hitRatePct}%, Expectancy=$${expectancyUsd}, PF=${profitFactor}`
  );

  return {
    id,
    createdAt,
    windowDays,
    source,
    metrics,
    strategyRecommendations,
    regimeRecommendations,
    sections,
  };
}

export function maybeRunWeeklyPerformanceReview(): WeeklyReviewPayload | null {
  try {
    const last = db
      .prepare(`SELECT created_at FROM research_reports WHERE role = 'WEEKLY_PERFORMANCE_REVIEW' ORDER BY created_at DESC LIMIT 1`)
      .get() as { created_at: string } | undefined;
    if (last?.created_at) {
      const ageMs = Date.now() - new Date(last.created_at).getTime();
      if (ageMs < SEVEN_DAYS_MS) {
        return null;
      }
    }
    const tradeCountRow = db
      .prepare(`SELECT COUNT(*) as c FROM trades WHERE account_id = 'paper_primary'`)
      .get() as { c: number };
    const signalCountRow = db.prepare(`SELECT COUNT(*) as c FROM signal_dataset`).get() as { c: number };
    if (Number(tradeCountRow?.c || 0) === 0 && Number(signalCountRow?.c || 0) === 0) {
      return null;
    }
    return generateWeeklyPerformanceReview({ windowDays: 7, source: 'scheduled' });
  } catch {
    return null;
  }
}

export function getLearningOverview() {
  const readiness = marketData.getRealDataReadiness(DEFAULT_TRAIN_SYMBOLS, '1D');
  const mdStatus = marketData.getStatus();
  const meta = getMetaStatus();
  const { activeChallengers, challengers, promotionsAndRollbacks } = getChallengersAndEvents();
  const strategyPerformance = getPerStrategyPerformance();
  const regimePerformance = getPerRegimePerformance();
  const fillQuality = getPaperFillQualityMetrics();
  const weeklyReviews = getWeeklyReviews(8);

  return {
    generatedAt: new Date().toISOString(),
    dataReadiness: {
      ...readiness,
      persistedBarsTotal: mdStatus.persistedBarsTotal,
    },
    metaModel: meta,
    activeChallengers,
    challengers,
    promotionsAndRollbacks,
    strategyPerformance,
    regimePerformance,
    fillQuality,
    weeklyReviews,
    latestWeeklyReview: weeklyReviews[0] || null,
  };
}
