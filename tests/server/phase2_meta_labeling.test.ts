import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function makeRealBars(count: number, startClose = 100) {
  const out = [];
  const startMs = Date.UTC(2024, 0, 1);
  let px = startClose;
  for (let i = 0; i < count; i++) {
    const ts = new Date(startMs + i * 86400_000).toISOString().slice(0, 10);
    const o = px;
    const step = i % 3 === 0 ? -0.008 : 0.012;
    const c = Number((px * (1 + step)).toFixed(2));
    const h = Number((Math.max(o, c) * 1.015).toFixed(2));
    const l = Number((Math.min(o, c) * 0.985).toFixed(2));
    out.push({ timestamp: ts, open: o, high: h, low: l, close: c, volume: 1_800_000 + i * 500 });
    px = c;
  }
  return out;
}

test('Phase 2: signal_dataset logging, triple-barrier labeling, <200 shadow gate, >=200 retrain & 30-trade shadow promotion', async () => {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-p2-'));
  const prevPythonPath = process.env.PYTHONPATH;
  const prevMassive = process.env.MASSIVE_API_KEY;
  process.env.MASSIVE_API_KEY = 'phase2-live-key';
  process.env.PYTHONPATH = prevPythonPath ? `${repoRoot}:${prevPythonPath}` : repoRoot;
  process.chdir(tmpDir);

  try {
    const dbMod = await import('../../server/db');
    const mdMod = await import('../../server/providers/marketData');
    const metaMod = await import('../../server/metaLabeling');
    const { pythonEngine } = await import('../../server/pythonBridge');
    const { getMigrationHistory } = await import('../../server/migrations');

    dbMod.initSchema();
    await dbMod.seedInitialData();

    const hist = getMigrationHistory(dbMod.db) as Array<{ version: number; name: string }>;
    assert.ok(hist.some((m) => m.version === 14 && m.name === 'v14_meta_labeling_and_models'));

    // Persist 260 real bars for AAPL and SPY so triple-barrier labeling has bar ground-truth
    const aaplBars = makeRealBars(260, 150);
    const spyBars = makeRealBars(260, 450);
    mdMod.marketData.persistRealBars('AAPL', '1D', aaplBars, 'massive');
    mdMod.marketData.persistRealBars('SPY', '1D', spyBars, 'massive');

    // 1. Insert 60 PENDING live_api signals (taken, risk-vetoed, skipped) -> below 200 -> shadow collecting
    for (let i = 30; i < 90; i++) {
      const bar = aaplBars[i];
      const features = await metaMod.extractSignalFeatures({
        symbol: 'AAPL',
        timeframe: '1D',
        sector: 'Technology',
        timestamp: bar.timestamp,
        bars: aaplBars.slice(0, i + 1),
        benchmarkBars: spyBars.slice(0, i + 1),
      });
      const isRiskVeto = i % 5 === 0;
      const isAiVeto = i % 7 === 0;
      metaMod.recordSignalDatasetEntry({
        timestamp: bar.timestamp,
        symbol: 'AAPL',
        timeframe: '1D',
        strategyId: 'strat_momentum',
        strategyName: 'Adaptive Momentum',
        action: 'BUY',
        regime: 'LOW_VOL_BULL',
        sector: 'Technology',
        assetClass: 'stock',
        dataSource: 'live_api',
        entryPrice: bar.close,
        stopLoss: Number((bar.close * 0.975).toFixed(2)),
        takeProfit: Number((bar.close * 1.035).toFixed(2)),
        features,
        riskDecision: isRiskVeto ? 'VETOED' : 'APPROVED',
        riskApproved: !isRiskVeto,
        aiVerdict: isAiVeto ? 'VETO' : 'APPROVE',
        finalActionStatus: isRiskVeto ? 'VETOED_RISK' : isAiVeto ? 'VETOED_AI' : 'TAKEN',
      });
    }

    const labelRes1 = await metaMod.labelPendingSignalsFromMarketBars({ horizonBars: 10 });
    assert.equal(labelRes1.checked, 60);
    assert.equal(labelRes1.newlyLabelled, 60);

    const retrainBelow = await metaMod.retrainMetaModelIfReady({ minSamples: 200 });
    assert.equal(retrainBelow.mode, 'SHADOW_COLLECTING');
    assert.equal(retrainBelow.labelledSamples, 60);

    // 2. Add 180 more synthetic labelled real-data samples so we pass 200 threshold (240 total)
    const stmt = dbMod.db.prepare(`
      INSERT INTO signal_dataset (
        id, timestamp, symbol, timeframe, strategy_id, strategy_name, action, regime,
        sector, asset_class, data_source, entry_price, stop_loss, take_profit, features_json,
        risk_decision, risk_approved, ai_verdict, outcome_status, label, triple_barrier_outcome,
        realized_return_pct, mae_pct, mfe_pct, horizon_bars, labelled_at, final_action_status, created_at
      ) VALUES (?, ?, 'MSFT', '1D', 'strat_momentum', 'Adaptive Momentum', 'BUY', 'LOW_VOL_BULL',
        'Technology', 'stock', 'live_api', 200, 195, 210, ?, 'APPROVED', 1, 'APPROVE', 'LABELLED', ?, ?, ?, -0.8, 3.2, 10, ?, 'TAKEN', ?)
    `);
    const baseMs = Date.UTC(2024, 5, 1);
    const insMany = dbMod.db.transaction(() => {
      for (let k = 0; k < 180; k++) {
        const ts = new Date(baseMs + k * 86400_000).toISOString().slice(0, 10);
        const good = k % 2 === 0;
        const feats = {
          rsi14: good ? 60 : 32,
          macd: good ? 0.9 : -0.7,
          macdHist: good ? 0.3 : -0.3,
          bbPctB: good ? 0.72 : 0.25,
          zScore: good ? 0.7 : -0.9,
          atrPct: 1.6,
          relativeVolume: good ? 1.55 : 0.75,
          trendStrength: good ? 76 : 36,
          relStrengthVsSpy: good ? 3.1 : -2.2,
          ret1dPct: good ? 0.8 : -0.6,
          ret5dPct: good ? 2.5 : -1.9,
          ret20dPct: good ? 6.2 : -4.1,
          volatilityRank: 44,
          timeOfDay: 16,
          dayOfWeek: k % 5,
          sectorCode: 1,
        };
        const nowIso = new Date().toISOString();
        stmt.run(
          `p2_lbl_${k}`,
          ts,
          JSON.stringify(feats),
          good ? 1 : 0,
          good ? 'WIN' : 'LOSS',
          good ? 2.4 : -1.8,
          nowIso,
          ts
        );
      }
    });
    insMany();

    const retrainReady = await metaMod.retrainMetaModelIfReady({ minSamples: 200, minShadowTrades: 30, force: true });
    assert.equal(retrainReady.ok, true);
    assert.ok(retrainReady.modelVersion && retrainReady.modelVersion >= 1);
    // Should enter SHADOW mode first because <30 post-creation shadow trades exist yet!
    const statusShadow = metaMod.getMetaStatus();
    assert.ok(statusShadow.shadowModel);
    assert.equal(statusShadow.activeModel, null);

    // 3. Evaluate >= 30 shadow-mode labelled signals that outperform baseline net of costs -> auto-promotes to ACTIVE!
    const shadowCreatedAt = statusShadow.shadowModel!.createdAt;
    const shadowStmt = dbMod.db.prepare(`
      INSERT INTO signal_dataset (
        id, timestamp, symbol, timeframe, strategy_id, strategy_name, action, regime,
        sector, asset_class, data_source, entry_price, stop_loss, take_profit, features_json,
        risk_decision, risk_approved, ai_verdict, outcome_status, label, triple_barrier_outcome,
        realized_return_pct, mae_pct, mfe_pct, horizon_bars, labelled_at, final_action_status, created_at
      ) VALUES (?, ?, 'NVDA', '1D', 'strat_momentum', 'Adaptive Momentum', 'BUY', 'LOW_VOL_BULL',
        'Semiconductors', 'stock', 'live_api', 120, 117, 126, ?, 'APPROVED', 1, 'APPROVE', 'LABELLED', ?, ?, ?, -0.5, 4.0, 10, ?, 'TAKEN', ?)
    `);
    const insShadow = dbMod.db.transaction(() => {
      const shStartMs = Date.UTC(2025, 2, 1);
      for (let k = 0; k < 34; k++) {
        const ts = new Date(shStartMs + k * 86400_000).toISOString().slice(0, 10);
        const good = k % 2 === 0;
        const feats = {
          rsi14: good ? 61 : 31,
          macd: good ? 0.95 : -0.8,
          macdHist: good ? 0.32 : -0.32,
          bbPctB: good ? 0.74 : 0.22,
          zScore: good ? 0.75 : -0.95,
          atrPct: 1.5,
          relativeVolume: good ? 1.6 : 0.7,
          trendStrength: good ? 78 : 34,
          relStrengthVsSpy: good ? 3.5 : -2.4,
          ret1dPct: good ? 0.9 : -0.7,
          ret5dPct: good ? 2.7 : -2.0,
          ret20dPct: good ? 6.8 : -4.4,
          volatilityRank: 42,
          timeOfDay: 16,
          dayOfWeek: k % 5,
          sectorCode: 2,
        };
        const createdIso = new Date(Date.parse(shadowCreatedAt) + 1000 + k * 100).toISOString();
        shadowStmt.run(
          `p2_sh_${k}`,
          ts,
          JSON.stringify(feats),
          good ? 1 : 0,
          good ? 'WIN' : 'LOSS',
          good ? 2.9 : -2.5,
          createdIso,
          createdIso
        );
      }
    });
    insShadow();

    const promo = await metaMod.evaluateShadowPromotion(30);
    assert.equal(promo.promoted, true, promo.reason);
    const statusActive = metaMod.getMetaStatus();
    assert.ok(statusActive.activeModel);
    assert.equal(statusActive.activeModel.version, statusShadow.shadowModel!.version);
    assert.ok((statusActive.activeModel.shadowTradesEvaluated || 0) >= 30);

    // 4. Verify live inference filtering & fractional Kelly cap <= 0.25
    const predGood = await metaMod.evaluateSignalWithMetaModel({
      features: {
        rsi14: 61, macd: 0.95, macdHist: 0.32, bbPctB: 0.74, zScore: 0.75, atrPct: 1.5,
        relativeVolume: 1.6, trendStrength: 78, relStrengthVsSpy: 3.5, ret1dPct: 0.9,
        ret5dPct: 2.7, ret20dPct: 6.8, volatilityRank: 42, timeOfDay: 16, dayOfWeek: 2, sectorCode: 2,
      },
      entryPrice: 120,
      stopLoss: 117,
      takeProfit: 126,
      dataSource: 'live_api',
    });
    assert.equal(predGood.mode, 'ACTIVE');
    assert.equal(predGood.decision, 'TAKE');
    assert.ok(predGood.kellyFraction <= 0.25);

    const predBad = await metaMod.evaluateSignalWithMetaModel({
      features: {
        rsi14: 30, macd: -0.9, macdHist: -0.35, bbPctB: 0.2, zScore: -1.1, atrPct: 1.5,
        relativeVolume: 0.7, trendStrength: 32, relStrengthVsSpy: -2.8, ret1dPct: -0.9,
        ret5dPct: -2.4, ret20dPct: -5.0, volatilityRank: 42, timeOfDay: 16, dayOfWeek: 2, sectorCode: 2,
      },
      entryPrice: 120,
      stopLoss: 117,
      takeProfit: 126,
      dataSource: 'live_api',
    });
    assert.equal(predBad.decision, 'SKIP');
    assert.equal(predBad.shouldFilterOut, true);

    pythonEngine.shutdown();
  } finally {
    process.chdir(repoRoot);
    if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prevPythonPath;
    if (prevMassive === undefined) delete process.env.MASSIVE_API_KEY;
    else process.env.MASSIVE_API_KEY = prevMassive;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
