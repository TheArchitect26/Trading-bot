import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('Isolated SQLite schema initialization, seeding, and idempotent paper order execution', async () => {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-baseline-'));
  const prevPythonPath = process.env.PYTHONPATH;
  process.env.PYTHONPATH = prevPythonPath ? `${repoRoot}:${prevPythonPath}` : repoRoot;
  process.chdir(tmpDir);

  try {
    const dbMod = await import('../../server/db');
    dbMod.initSchema();
    await dbMod.seedInitialData();

    const summary = dbMod.getPaperAccountSummary();
    assert.equal(summary.id, 'paper_primary');
    assert.equal(summary.accountType, 'paper');
    assert.equal(summary.totalEquity, 100000);
    assert.equal(summary.cashBalance, 100000);
    assert.equal(summary.realizedPnl, 0);
    assert.equal(summary.positions.length, 0);

    const clientOrderId = 'test_idem_order_001';
    const first = dbMod.executePaperOrderTx({
      clientOrderId,
      symbol: 'AAPL',
      side: 'BUY',
      orderType: 'MARKET',
      qty: 5,
      marketPrice: 220,
      stopLoss: 210,
      takeProfit: 245,
      assetClass: 'stock',
      sector: 'Technology',
      source: 'test',
    });
    assert.equal(first.duplicate, false);
    assert.ok('status' in first && first.status === 'FILLED');

    // Repeat with same clientOrderId must be idempotent
    const second = dbMod.executePaperOrderTx({
      clientOrderId,
      symbol: 'AAPL',
      side: 'BUY',
      orderType: 'MARKET',
      qty: 5,
      marketPrice: 220,
      stopLoss: 210,
      takeProfit: 245,
      assetClass: 'stock',
      sector: 'Technology',
      source: 'test',
    });
    assert.equal(second.duplicate, true);

    const after = dbMod.getPaperAccountSummary();
    assert.equal(after.positions.length, 1);
    dbMod.db.close();
  } finally {
    const pyMod = await import('../../server/pythonBridge');
    pyMod.pythonEngine.shutdown();
    process.chdir(repoRoot);
    if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prevPythonPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
