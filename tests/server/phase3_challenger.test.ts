import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('Phase 3: Challenger confirmation adopts after 20 live paper trades and auto-rolls back via drift.py on degradation', async () => {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-p3-'));
  const prevPythonPath = process.env.PYTHONPATH;
  process.env.PYTHONPATH = prevPythonPath ? `${repoRoot}:${prevPythonPath}` : repoRoot;
  process.chdir(tmpDir);

  try {
    const dbMod = await import('../../server/db');
    const chMod = await import('../../server/challengerManager');
    const { pythonEngine } = await import('../../server/pythonBridge');
    const { getMigrationHistory } = await import('../../server/migrations');

    dbMod.initSchema();
    await dbMod.seedInitialData();

    const hist = getMigrationHistory(dbMod.db) as Array<{ version: number; name: string }>;
    assert.ok(hist.some((m) => m.version === 15 && m.name === 'v15_challenger_and_evidence_lessons'));

    const beforeStrat = dbMod.db.prepare(`SELECT version, parameters_json FROM strategies WHERE id = 'strat_momentum'`).get() as any;
    const incumbentParams = JSON.parse(beforeStrat.parameters_json);
    const candidateParams = { ...incumbentParams, stopLossPct: 2.75, takeProfitPct: 9.5 };

    // 1. Register Challenger (incumbent remains live at full size until confirmed)
    const ch1 = chMod.registerChallenger({
      strategyId: 'strat_momentum',
      strategyName: 'Adaptive Momentum',
      incumbentVersion: beforeStrat.version,
      candidateLabel: 'BoundedSearch E1-C14',
      candidateParams,
      incumbentParams,
      holdoutWindowKey: 'strat_momentum:1D:2025-01-01:2025-04-01',
      validationSummary: { outOfSample: { winRatePct: 58, sharpeRatio: 1.4 } },
    });

    assert.equal(ch1.status, 'CHALLENGER');
    assert.equal(ch1.sizeMultiplier, 0.5);
    assert.equal(ch1.minLiveTrades, 20);

    // Incumbent parameters in strategies table must still match before confirmation
    const midStrat = dbMod.db.prepare(`SELECT version, parameters_json FROM strategies WHERE id = 'strat_momentum'`).get() as any;
    assert.equal(midStrat.version, beforeStrat.version);
    assert.deepEqual(JSON.parse(midStrat.parameters_json), incumbentParams);

    // 2. Simulate 20 winning live paper trades linked to Challenger
    let lastStatus = 'CHALLENGER';
    for (let i = 0; i < 20; i++) {
      const buyFill = dbMod.executePaperOrderTx({
        clientOrderId: `p3_win_buy_${i}`,
        symbol: 'NVDA',
        side: 'BUY',
        orderType: 'MARKET',
        qty: 2,
        marketPrice: 100,
        strategyId: 'strat_momentum',
        strategyName: 'Adaptive Momentum',
        dataSource: 'live_api',
        challengerId: ch1.id,
      });
      assert.equal(buyFill.duplicate, false);

      const sellFill = dbMod.executePaperOrderTx({
        clientOrderId: `p3_win_sell_${i}`,
        symbol: 'NVDA',
        side: 'SELL',
        orderType: 'MARKET',
        qty: 2,
        marketPrice: 104,
        strategyId: 'strat_momentum',
        strategyName: 'Adaptive Momentum',
        dataSource: 'live_api',
        challengerId: ch1.id,
      });
      assert.equal(sellFill.duplicate, false);
      assert.ok('closedTrade' in sellFill && sellFill.closedTrade);
      assert.equal(sellFill.closedTrade!.challengerId, ch1.id);

      const evalRes = await chMod.recordChallengerTradeAndEvaluate({
        tradeId: sellFill.closedTrade!.id,
        challengerId: ch1.id,
        strategyId: 'strat_momentum',
        realizedPnl: sellFill.closedTrade!.realizedPnl,
      });
      lastStatus = evalRes.status;
    }

    assert.equal(lastStatus, 'ADOPTED');
    const afterAdoptStrat = dbMod.db.prepare(`SELECT version, parameters_json FROM strategies WHERE id = 'strat_momentum'`).get() as any;
    assert.equal(afterAdoptStrat.version, ch1.candidateVersion);
    assert.equal(JSON.parse(afterAdoptStrat.parameters_json).stopLossPct, 2.75);
    assert.equal(chMod.getActiveChallenger('strat_momentum'), null);

    // 3. Register a second challenger and simulate severe degradation -> drift.py must auto-rollback
    const badParams = { ...candidateParams, stopLossPct: 5.5 };
    const ch2 = chMod.registerChallenger({
      strategyId: 'strat_momentum',
      strategyName: 'Adaptive Momentum',
      incumbentVersion: afterAdoptStrat.version,
      candidateLabel: 'Degraded Challenger',
      candidateParams: badParams,
      incumbentParams: candidateParams,
      validationSummary: { outOfSample: { winRatePct: 65, sharpeRatio: 1.8 } },
    });

    let rolledBack = false;
    for (let i = 0; i < 8; i++) {
      dbMod.executePaperOrderTx({
        clientOrderId: `p3_loss_buy_${i}`,
        symbol: 'AAPL',
        side: 'BUY',
        orderType: 'MARKET',
        qty: 100,
        marketPrice: 200,
        strategyId: 'strat_momentum',
        strategyName: 'Adaptive Momentum',
        dataSource: 'live_api',
        challengerId: ch2.id,
      });
      const sellFill = dbMod.executePaperOrderTx({
        clientOrderId: `p3_loss_sell_${i}`,
        symbol: 'AAPL',
        side: 'SELL',
        orderType: 'MARKET',
        qty: 100,
        marketPrice: 185,
        strategyId: 'strat_momentum',
        strategyName: 'Adaptive Momentum',
        dataSource: 'live_api',
        challengerId: ch2.id,
      });
      const evalRes = await chMod.recordChallengerTradeAndEvaluate({
        tradeId: ('closedTrade' in sellFill && sellFill.closedTrade ? sellFill.closedTrade.id : ''),
        challengerId: ch2.id,
        strategyId: 'strat_momentum',
        realizedPnl: ('closedTrade' in sellFill && sellFill.closedTrade ? sellFill.closedTrade.realizedPnl : -1500),
      });
      if (evalRes.status === 'ROLLED_BACK') {
        rolledBack = true;
        break;
      }
    }

    assert.equal(rolledBack, true);
    const stratAfterRollback = dbMod.db.prepare(`SELECT version, parameters_json FROM strategies WHERE id = 'strat_momentum'`).get() as any;
    // Incumbent v2 must remain untouched after rollback
    assert.equal(stratAfterRollback.version, ch1.candidateVersion);
    assert.equal(JSON.parse(stratAfterRollback.parameters_json).stopLossPct, 2.75);

    const driftEvents = dbMod.db.prepare(`SELECT * FROM strategy_drift_events WHERE new_state = 'ROLLED_BACK'`).all();
    assert.ok(driftEvents.length >= 1);

    pythonEngine.shutdown();
  } finally {
    process.chdir(repoRoot);
    if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prevPythonPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
