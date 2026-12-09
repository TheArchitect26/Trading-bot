import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function makeDailyBars(count: number, startClose = 100) {
  const out = [];
  const startMs = Date.UTC(2025, 0, 1);
  let px = startClose;
  for (let i = 0; i < count; i++) {
    const ts = new Date(startMs + i * 86400_000).toISOString().slice(0, 10);
    const o = px;
    const c = Number((px * (1 + ((i % 5) - 2) * 0.004)).toFixed(2));
    const h = Number((Math.max(o, c) * 1.01).toFixed(2));
    const l = Number((Math.min(o, c) * 0.99).toFixed(2));
    out.push({ timestamp: ts, open: o, high: h, low: l, close: c, volume: 1_500_000 + i * 1000 });
    px = c;
  }
  return out;
}

test('Phase 1: market_bars persistence, readiness gate, prioritised queue, backoff & simulated-learning block', async () => {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-p1-'));
  const prevPythonPath = process.env.PYTHONPATH;
  const prevMassive = process.env.MASSIVE_API_KEY;
  delete process.env.MASSIVE_API_KEY;
  process.env.PYTHONPATH = prevPythonPath ? `${repoRoot}:${prevPythonPath}` : repoRoot;
  process.chdir(tmpDir);

  try {
    const dbMod = await import('../../server/db');
    const mdMod = await import('../../server/providers/marketData');
    const trainerMod = await import('../../server/autoTrainer');
    const brainMod = await import('../../server/aiBrain');
    const { pythonEngine } = await import('../../server/pythonBridge');
    const { getMigrationHistory } = await import('../../server/migrations');

    dbMod.initSchema();
    await dbMod.seedInitialData();

    // 1. Verify v13 migration applied cleanly
    const hist = getMigrationHistory(dbMod.db) as Array<{ version: number; name: string }>;
    assert.ok(hist.some((m) => m.version === 13 && m.name === 'v13_market_bars_and_data_gates'));

    // 2. Strictly refuse persisting demo_sim or simulated bars into market_bars
    assert.throws(() => {
      mdMod.marketData.persistRealBars('SPY', '1D', makeDailyBars(10), 'demo_sim');
    }, /simulated/i);

    assert.throws(() => {
      mdMod.marketData.persistRealBars(
        'SPY',
        '1D',
        [{ timestamp: '2026-01-02', open: 100, high: 101, low: 99, close: 100.5, volume: 1000, isSimulated: true }],
        'massive'
      );
    }, /simulated/i);

    // 3. Persist real bars idempotently (unique symbol+timeframe+timestamp) and read back chronologically
    const bars260 = makeDailyBars(260, 450);
    const saved = mdMod.marketData.persistRealBars('SPY', '1D', bars260, 'massive');
    assert.equal(saved, 260);
    // Upsert overlapping slice should not create duplicate rows
    mdMod.marketData.persistRealBars('SPY', '1D', bars260.slice(-30), 'massive');
    const persisted = mdMod.marketData.getPersistedBars('SPY', '1D', 500);
    assert.equal(persisted.length, 260);
    assert.ok(persisted[0].timestamp < persisted[259].timestamp);

    // 4. Without Massive enabled, trainer & data readiness MUST pause cleanly
    const readinessPaused = mdMod.marketData.getRealDataReadiness(['SPY', 'NVDA'], '1D', 250);
    assert.equal(readinessPaused.ready, false);
    assert.equal(readinessPaused.paused, true);
    assert.match(readinessPaused.reason, /Training paused: no live data/i);

    const epochPaused = await trainerMod.autoTrainer.runEpochIfReady({ symbols: ['SPY', 'NVDA'] });
    assert.equal(epochPaused.paused, true);
    assert.equal(epochPaused.status, 'PAUSED_NO_LIVE_DATA');
    assert.match(epochPaused.reason, /Training paused: no live data/i);

    const pausedLogs = dbMod.db
      .prepare(`SELECT message FROM system_logs WHERE component = 'AutoTrainer' ORDER BY created_at DESC LIMIT 3`)
      .all() as Array<{ message: string }>;
    assert.ok(pausedLogs.some((l) => l.message.includes('Training paused: no live data')));

    // 5. Prioritised queue puts open positions (1) before watchlists (2) before scanner (3)
    dbMod.executePaperOrderTx({
      clientOrderId: 'p1_pos_1',
      symbol: 'TSLA',
      side: 'BUY',
      orderType: 'MARKET',
      qty: 1,
      marketPrice: 250,
      source: 'manual',
      dataSource: 'demo_sim',
    });
    const queue = mdMod.marketData.prioritizeSymbols(['AMZN', 'AAPL', 'TSLA']);
    // AAPL is in seeded wl_general watchlist -> priority 2; AMZN is scanner only -> priority 3; TSLA open position -> priority 1
    assert.deepEqual(
      queue.map((q) => [q.symbol, q.priority]),
      [
        ['TSLA', 1],
        ['AAPL', 2],
        ['AMZN', 3],
      ]
    );

    // 6. Rate-limit helper checks: timeframe intervals & exponential backoff with jitter
    assert.ok(mdMod.getMinRefreshMsForTimeframe('1m') < mdMod.getMinRefreshMsForTimeframe('15m'));
    assert.ok(mdMod.getMinRefreshMsForTimeframe('15m') < mdMod.getMinRefreshMsForTimeframe('1H'));
    const b1 = mdMod.computeBackoffWithJitterMs(1, null);
    const b3 = mdMod.computeBackoffWithJitterMs(3, null);
    assert.ok(b1 >= 10_000 && b1 <= 30_000);
    assert.ok(b3 >= 40_000 && b3 <= 100_000);

    // 7. Data-quality gate opens only when live is enabled AND all target symbols have >= 250 real bars
    process.env.MASSIVE_API_KEY = 'test-key-placeholder-for-gate';
    mdMod.marketData.persistRealBars('NVDA', '1D', makeDailyBars(100, 120), 'massive');
    const partialReady = mdMod.marketData.getRealDataReadiness(['SPY', 'NVDA'], '1D', 250);
    assert.equal(partialReady.ready, false);
    assert.match(partialReady.reason, /NVDA: 100\/250/);

    mdMod.marketData.persistRealBars('NVDA', '1D', makeDailyBars(255, 120), 'massive');
    const fullReady = mdMod.marketData.getRealDataReadiness(['SPY', 'NVDA'], '1D', 250);
    assert.equal(fullReady.ready, true);
    assert.equal(fullReady.paused, false);

    // 8. Closed demo_sim trades MUST NEVER trigger AI lesson creation even when live key exists
    dbMod.executePaperOrderTx({
      clientOrderId: 'p1_pos_sell_1',
      symbol: 'TSLA',
      side: 'SELL',
      orderType: 'MARKET',
      qty: 1,
      marketPrice: 255,
      source: 'manual',
      dataSource: 'demo_sim',
    });
    const learnRes = await brainMod.aiBrain.learnFromClosedTrades({ force: true });
    assert.equal(learnRes.skipped, true);
    assert.match(learnRes.reason || '', /Training paused: no live data/i);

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
