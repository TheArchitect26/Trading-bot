import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('Trading styles, $2,000 USD cap, trailing stop / time-stop exits, daily ROI scorecard, and Gemini learning memory', async () => {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-styles-'));
  const prevPythonPath = process.env.PYTHONPATH;
  process.env.PYTHONPATH = prevPythonPath ? `${repoRoot}:${prevPythonPath}` : repoRoot;
  process.chdir(tmpDir);

  try {
    const dbMod = await import('../../server/db');
    const stylesMod = await import('../../server/tradingStyles');
    const botMod = await import('../../server/botEngine');
    const brainMod = await import('../../server/aiBrain');
    const { pythonEngine } = await import('../../server/pythonBridge');
    const { getMigrationHistory } = await import('../../server/migrations');

    dbMod.initSchema();
    await dbMod.seedInitialData();

    // 1. Verify v12 migration applied cleanly and table/columns exist
    const history = getMigrationHistory(dbMod.db) as Array<{ version: number; name: string }>;
    assert.ok(history.some((m) => m.version === 12 && m.name === 'v12_trading_styles_and_learning'));

    const posCols = (dbMod.db.prepare(`PRAGMA table_info(positions)`).all() as Array<{ name: string }>).map((c) => c.name);
    for (const col of ['trading_style', 'high_water_price', 'trailing_stop_pct', 'max_hold_minutes']) {
      assert.ok(posCols.includes(col), `positions missing column ${col}`);
    }
    const tradeCols = (dbMod.db.prepare(`PRAGMA table_info(trades)`).all() as Array<{ name: string }>).map((c) => c.name);
    for (const col of ['trading_style', 'allocated_usd', 'hold_minutes', 'exit_category']) {
      assert.ok(tradeCols.includes(col), `trades missing column ${col}`);
    }

    // 2. Default config is DAY_TRADING with $2,000 USD TOTAL_ACTIVE cap
    const def = stylesMod.getBotStyleConfig();
    assert.equal(def.activeStyle, 'DAY_TRADING');
    assert.equal(def.capitalBudgetUsd, 2000);
    assert.equal(def.allocationScope, 'TOTAL_ACTIVE');
    assert.equal(def.autoAdaptEnabled, true);

    // 3. Switching styles & clamping out-of-range inputs
    const scalpCfg = stylesMod.updateBotStyleConfig({
      activeStyle: 'SCALPING',
      capitalBudgetUsd: 999999, // must clamp to 50000
      styleParams: {
        takeProfitPct: 50, // must clamp to SCALPING max 1.5
        stopLossPct: 0.01, // must clamp to SCALPING min 0.10
        maxHoldMinutes: 999, // must clamp to SCALPING max 60
      },
    });
    assert.equal(scalpCfg.activeStyle, 'SCALPING');
    assert.equal(scalpCfg.capitalBudgetUsd, 50000);
    assert.equal(scalpCfg.styles.SCALPING.takeProfitPct, 1.5);
    assert.equal(scalpCfg.styles.SCALPING.stopLossPct, 0.1);
    assert.equal(scalpCfg.styles.SCALPING.maxHoldMinutes, 60);

    // Restore $2,000 cap in DAY_TRADING
    const resetCfg = stylesMod.resetStylePreset('SCALPING');
    assert.equal(resetCfg.styles.SCALPING.takeProfitPct, 0.35);
    const dayCfg = stylesMod.updateBotStyleConfig({ activeStyle: 'DAY_TRADING', capitalBudgetUsd: 2000, allocationScope: 'TOTAL_ACTIVE' });
    assert.equal(dayCfg.capitalBudgetUsd, 2000);

    // 4. Slot budget strictly enforces $2,000 TOTAL_ACTIVE cap
    const slot1 = botMod.computeSlotBudgetUsd({
      styleConfig: dayCfg,
      deployedUsd: 0,
      openPositionsCount: 0,
      cashBalance: 100000,
    });
    assert.equal(slot1.slotBudgetUsd, 500); // $2,000 / 4 slots = $500

    const slotNearCap = botMod.computeSlotBudgetUsd({
      styleConfig: dayCfg,
      deployedUsd: 1970,
      openPositionsCount: 3,
      cashBalance: 98030,
    });
    assert.equal(slotNearCap.slotBudgetUsd, 0); // only $30 left (< $50 min slot)

    // PER_TRADE scope allows up to $2,000 per slot
    const perTradeCfg = stylesMod.updateBotStyleConfig({ allocationScope: 'PER_TRADE' });
    const slotPerTrade = botMod.computeSlotBudgetUsd({
      styleConfig: perTradeCfg,
      deployedUsd: 2000,
      openPositionsCount: 1,
      cashBalance: 98000,
    });
    assert.equal(slotPerTrade.slotBudgetUsd, 2000);
    stylesMod.updateBotStyleConfig({ allocationScope: 'TOTAL_ACTIVE' });

    // 5. Python risk_engine supports fractional shares when allowFractional=true (e.g., $500 of $580 SPY)
    const fracCheck = await pythonEngine.call('risk_check', {
      order: {
        symbol: 'SPY',
        side: 'BUY',
        qty: 0.8621,
        allowFractional: true,
        price: 580,
        stopLoss: 576.8,
        takeProfit: 585.2,
      },
      account: { totalEquity: 100000, cashBalance: 100000, dailyPnl: 0, peakEquity: 100000 },
      positions: [],
      pendingOrders: [],
      riskConfig: dbMod.getSetting('risk', {}),
      assetMeta: { sector: 'ETF', assetClass: 'etf', atrPct: 1.0 },
      recentState: { consecutiveLosses: 0, inCooldown: false },
    });
    assert.equal(fracCheck.approved, true);
    assert.equal(fracCheck.adjustedQty, 0.8621);

    // 6. Trailing stop ratchets upward & triggers TRAILING_STOP on pullback
    const styleP = dayCfg.styles.DAY_TRADING;
    const nowMs = Date.now();
    const trailUp = botMod.evaluatePositionExit({
      pos: {
        symbol: 'NVDA',
        avg_entry_price: 100,
        current_price: 100.8,
        stop_loss: 99.45,
        take_profit: 101.5,
        high_water_price: 100,
        trailing_stop_pct: 0.45,
        max_hold_minutes: 180,
        opened_at: new Date(nowMs - 10 * 60000).toISOString(),
      },
      styleParams: styleP,
      nowMs,
    });
    assert.equal(trailUp.shouldExit, false);
    assert.equal(trailUp.stopRatcheted, true);
    assert.ok(trailUp.newStopLoss !== null && trailUp.newStopLoss > 100.3);

    const trailHit = botMod.evaluatePositionExit({
      pos: {
        symbol: 'NVDA',
        avg_entry_price: 100,
        current_price: 100.2,
        stop_loss: trailUp.newStopLoss,
        take_profit: 101.5,
        high_water_price: trailUp.newHighWater,
        trailing_stop_pct: 0.45,
        max_hold_minutes: 180,
        opened_at: new Date(nowMs - 15 * 60000).toISOString(),
      },
      styleParams: styleP,
      nowMs,
    });
    assert.equal(trailHit.shouldExit, true);
    assert.equal(trailHit.exitCategory, 'TRAILING_STOP');

    // 7. Max-hold time-stop closes expired scalp/day trade so it never turns into a long hold
    const timeStop = botMod.evaluatePositionExit({
      pos: {
        symbol: 'AAPL',
        avg_entry_price: 200,
        current_price: 200.1,
        stop_loss: 199.5,
        take_profit: 200.7,
        high_water_price: 200.1,
        trailing_stop_pct: 0.2,
        max_hold_minutes: 15,
        opened_at: new Date(nowMs - 20 * 60000).toISOString(),
      },
      styleParams: stylesMod.STYLE_PRESETS.SCALPING.defaults as any,
      nowMs,
    });
    assert.equal(timeStop.shouldExit, true);
    assert.equal(timeStop.exitCategory, 'TIME_STOP');

    // 8. Closed fractional trade populates daily profit scorecard measured against $2,000 budget
    dbMod.executePaperOrderTx({
      clientOrderId: 'style_buy_1',
      symbol: 'SPY',
      side: 'BUY',
      orderType: 'MARKET',
      qty: 2,
      marketPrice: 500, // $1,000 deployed (within $2,000 cap)
      stopLoss: 497,
      takeProfit: 505,
      assetClass: 'etf',
      sector: 'Index',
      source: 'bot_auto',
      tradingStyle: 'DAY_TRADING',
      trailingStopPct: 0.45,
      maxHoldMinutes: 180,
      feeBps: 0,
      slippageBps: 0,
    });
    const sellRes = dbMod.executePaperOrderTx({
      clientOrderId: 'style_sell_1',
      symbol: 'SPY',
      side: 'SELL',
      orderType: 'MARKET',
      qty: 2,
      marketPrice: 510, // +$20 profit = +1.00% ROI on $2,000 budget
      source: 'bot_exit',
      tradingStyle: 'DAY_TRADING',
      exitCategory: 'TAKE_PROFIT',
      feeBps: 0,
      slippageBps: 0,
    });
    assert.equal(sellRes.duplicate, false);
    assert.ok('closedTrade' in sellRes && sellRes.closedTrade);
    assert.equal(sellRes.closedTrade.realizedPnl, 20);
    assert.equal(sellRes.closedTrade.exitCategory, 'TAKE_PROFIT');

    const perf = stylesMod.getDailyBudgetPerformance(2000);
    assert.equal(perf.today.closedTrades, 1);
    assert.equal(perf.today.wins, 1);
    assert.equal(perf.today.realizedPnl, 20);
    assert.equal(perf.today.roiOnBudgetPct, 1);
    assert.equal(perf.today.exitBreakdown.TAKE_PROFIT, 1);
    assert.equal(perf.history.length, 1);

    // 9. Bounded Gemini micro-adaptation steps gently and NEVER mutates global risk engine locks
    const riskBefore = JSON.stringify(dbMod.getSetting('risk', {}));
    const adapt = stylesMod.applyStyleAdaptations('DAY_TRADING', {
      takeProfitPct: 9.0, // extreme proposal — must step gently (<= +25% of 0.90 = 1.13)
      stopLossPct: 0.1, // extreme proposal — must step gently (>= -25% of 0.55 = 0.41)
      avoidSymbols: ['BAD1'],
      preferSymbols: ['SPY'],
    });
    assert.ok(adapt.changes.length >= 2);
    assert.ok(adapt.config.styles.DAY_TRADING.takeProfitPct <= 1.2);
    assert.ok(adapt.config.styles.DAY_TRADING.stopLossPct >= 0.4);
    assert.deepEqual(adapt.config.styles.DAY_TRADING.avoidSymbols, ['BAD1']);
    assert.deepEqual(adapt.config.styles.DAY_TRADING.preferredSymbols, ['SPY']);
    assert.equal(JSON.stringify(dbMod.getSetting('risk', {})), riskBefore);

    // 10. Learning memory persistence: anecdotes (<15 trades) stay inactive; >=15 statistically significant trades activate
    const anecdote = brainMod.aiBrain.saveLearningLesson({
      tradingStyle: 'DAY_TRADING',
      category: 'EXIT',
      symbol: 'SPY',
      lesson: 'Single-trade anecdote should remain inactive until proven.',
      confidencePct: 82,
      tradesAnalyzed: 1,
      appliedChanges: adapt.changes,
    });
    assert.equal(anecdote.active, false);
    assert.equal(brainMod.aiBrain.getLearningMemory({ style: 'DAY_TRADING', activeOnly: true }).length, 0);

    const provenTrades = Array.from({ length: 16 }, (_, idx) => ({ pnl: idx % 5 === 0 ? -6 : 18 }));
    const saved = brainMod.aiBrain.saveLearningLesson({
      tradingStyle: 'DAY_TRADING',
      category: 'EXIT',
      symbol: 'SPY',
      lesson: 'Lock profits at +0.9% on SPY morning pushes before mid-day fade.',
      confidencePct: 84,
      tradesAnalyzed: provenTrades.length,
      matchingTrades: provenTrades,
      appliedChanges: adapt.changes,
    });
    assert.equal(saved.active, true);
    assert.equal(saved.evidenceTrades, 16);
    assert.equal(saved.significancePassed, true);
    assert.equal(brainMod.aiBrain.getLearningMemory({ style: 'DAY_TRADING', activeOnly: true }).length, 1);

    brainMod.aiBrain.toggleLearningLesson(saved.id, false);
    assert.equal(brainMod.aiBrain.getLearningMemory({ style: 'DAY_TRADING', activeOnly: true }).length, 0);

    const cleared = brainMod.aiBrain.clearLearningMemory('DAY_TRADING');
    assert.equal(cleared, 2);

    pythonEngine.shutdown();
  } finally {
    process.chdir(repoRoot);
    if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prevPythonPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
