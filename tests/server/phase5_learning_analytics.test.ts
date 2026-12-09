import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

test('Phase 5 Learning Analytics: overview, paper fill slippage, weekly performance review persistence & idempotency', async () => {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-phase5-'));
  const prevCwd = process.cwd();
  const prevPythonPath = process.env.PYTHONPATH;

  process.env.PYTHONPATH = prevPythonPath ? `${repoRoot}:${prevPythonPath}` : repoRoot;
  process.chdir(tmpDir);

  let pythonEngine: { shutdown: () => void } | null = null;
  try {
    const dbMod = await import('../../server/db');
    const pbMod = await import('../../server/pythonBridge');
    pythonEngine = pbMod.pythonEngine;
    const analyticsMod = await import('../../server/learningAnalytics');

    dbMod.initSchema();
    await dbMod.seedInitialData();

    const now = new Date().toISOString();

    // 1. Execute a paper buy + sell cycle to test signal_price, fill_slippage_bps, mae_pct, mfe_pct tracking
    dbMod.executePaperOrderTx({
      clientOrderId: 'p5_buy_1',
      symbol: 'SPY',
      side: 'BUY',
      orderType: 'MARKET',
      qty: 10,
      marketPrice: 500,
      signalPrice: 500,
      strategyId: 'strat_momentum',
      strategyName: 'Momentum Breakout',
      tradingStyle: 'DAY_TRADING',
      feeBps: 5,
      slippageBps: 5,
    });
    dbMod.db
      .prepare(`UPDATE positions SET high_water_price = 512 WHERE account_id = 'paper_primary' AND symbol = 'SPY'`)
      .run();

    const exitFill = dbMod.executePaperOrderTx({
      clientOrderId: 'p5_sell_1',
      symbol: 'SPY',
      side: 'SELL',
      orderType: 'MARKET',
      qty: 10,
      marketPrice: 508,
      signalPrice: 508,
      strategyId: 'strat_momentum',
      strategyName: 'Momentum Breakout',
      tradingStyle: 'DAY_TRADING',
      feeBps: 5,
      slippageBps: 5,
    });
    assert.ok(!exitFill.duplicate && 'closedTrade' in exitFill && exitFill.closedTrade);

    // 2. Seed additional closed trades & execution_simulations across two strategies + negative regime rows
    const insTrade = dbMod.db.prepare(`
      INSERT INTO trades (
        id, account_id, symbol, strategy_id, strategy_name, side, entry_date, entry_price,
        exit_date, exit_price, qty, fees, pnl, pnl_pct, duration_hours, entry_signal, exit_reason,
        stop_loss, take_profit, risk_reward, bot_reasoning, market_conditions, notes, is_simulated,
        trading_style, allocated_usd, hold_minutes, exit_category, data_source, signal_price, fill_slippage_bps, mae_pct, mfe_pct
      ) VALUES (?, 'paper_primary', ?, ?, ?, 'LONG', ?, ?, ?, ?, 10, ?, ?, ?, 1.0, 'paper_trade', 'EXIT', 95, 110, 1.5, 'test', ?, '', 0, 'DAY_TRADING', 1000, 45, 'TAKE_PROFIT', 'live_api', ?, ?, ?, ?)
    `);

    for (let i = 0; i < 12; i++) {
      insTrade.run(
        randomUUID(),
        'NVDA',
        'strat_mean_rev',
        'RSI Mean Reversion',
        now,
        100,
        now,
        98,
        1.0,
        -21,
        -2.1,
        'HIGH_VOLATILITY_BEAR',
        100,
        7.5,
        -2.6,
        0.4
      );
    }

    dbMod.db
      .prepare(
        `INSERT INTO execution_simulations (
          id, order_id, client_order_id, symbol, side, order_type, requested_qty, filled_qty,
          signal_price, order_price, fill_price, spread_cost, slippage_cost, impact_cost, fee,
          total_friction_bps, latency_ms, status, rejection_reason, created_at
        ) VALUES (?, NULL, 'sim_exec_1', 'SPY', 'BUY', 'MARKET', 10, 10, 500.0, 500.0, 500.3, 0.5, 2.5, 0.2, 2.5, 11.0, 42, 'FILLED', NULL, ?)`
      )
      .run(randomUUID(), now);

    // 3. Seed a SHADOW meta-model version with calibration + feature importances and a live challenger
    dbMod.db
      .prepare(
        `INSERT INTO model_versions (
          id, version, model_type, status, train_start, train_end, sample_count, threshold,
          metrics_json, calibration_json, feature_importances_json, artifact_json,
          shadow_trades_evaluated, shadow_model_expectancy, shadow_baseline_expectancy, shadow_beats_baseline, created_at
        ) VALUES (?, 1, 'regularized_logreg', 'SHADOW', '2026-01-01', '2026-06-01', 220, 0.56, ?, ?, ?, '{}', 18, 0.42, 0.18, 0, ?)`
      )
      .run(
        randomUUID(),
        JSON.stringify({ oosAuc: 0.64, oosBrierScore: 0.21, oosEce: 0.04 }),
        JSON.stringify([
          { binStart: 0.4, binEnd: 0.5, binCenter: 0.45, avgPredictedProb: 0.46, empiricalWinRate: 0.44, count: 40 },
          { binStart: 0.5, binEnd: 0.6, binCenter: 0.55, avgPredictedProb: 0.56, empiricalWinRate: 0.58, count: 65 },
        ]),
        JSON.stringify({ rsi14: 0.28, relativeVolume: 0.22, trendStrength: 0.19 }),
        now
      );

    dbMod.db
      .prepare(
        `INSERT INTO strategy_challengers (
          id, strategy_id, strategy_name, incumbent_version, candidate_version, candidate_label,
          candidate_params_json, incumbent_params_json, holdout_window_key, incumbent_expectancy,
          size_multiplier, min_live_trades, trades_completed, wins_count, challenger_pnl, status, started_at
        ) VALUES (?, 'strat_momentum', 'Momentum Breakout', 1, 2, 'Epoch #1', '{}', '{}', 'holdout_1', 0.2, 0.5, 20, 8, 5, 120.5, 'CHALLENGER', ?)`
      )
      .run(randomUUID(), now);

    // 4. Verify Learning Overview structure & metrics
    const overview = analyticsMod.getLearningOverview();
    assert.ok(overview.dataReadiness);
    assert.equal(overview.metaModel.versions.length, 1);
    assert.equal(overview.metaModel.versions[0].calibration.length, 2);
    assert.equal(overview.activeChallengers.length, 1);
    assert.ok(overview.fillQuality.totalEvaluatedFills >= 1);
    assert.ok(overview.fillQuality.avgSlippageBps > 0);
    assert.ok(overview.strategyPerformance.some((s) => s.strategyId === 'strat_momentum' && s.trades >= 1));

    // 5. Generate Weekly Performance Review & verify metrics + recommendations + persistence
    const review = analyticsMod.generateWeeklyPerformanceReview({ windowDays: 7, source: 'manual' });
    assert.ok(review.id);
    assert.ok(review.metrics.tradesCount >= 13);
    assert.ok(review.metrics.costDragUsd > 0);
    assert.ok(review.metrics.avgMfePct !== 0 || review.metrics.avgMaePct !== 0);

    const meanRevRec = review.strategyRecommendations.find((r) => r.strategyId === 'strat_mean_rev');
    assert.equal(meanRevRec?.recommendation, 'DISABLE');

    const bearRegimeRec = review.regimeRecommendations.find((r) => r.regime === 'HIGH_VOLATILITY_BEAR');
    assert.equal(bearRegimeRec?.recommendation, 'DISABLE');

    const stored = dbMod.db
      .prepare(`SELECT role, model FROM research_reports WHERE id = ?`)
      .get(review.id) as any;
    assert.equal(stored?.role, 'WEEKLY_PERFORMANCE_REVIEW');

    // 6. Scheduler idempotency: running maybeRunWeeklyPerformanceReview within 7 days must skip
    const skipped = analyticsMod.maybeRunWeeklyPerformanceReview();
    assert.equal(skipped, null);
  } finally {
    try {
      pythonEngine?.shutdown();
    } catch {
      // ignore
    }
    process.chdir(prevCwd);
    if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prevPythonPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
