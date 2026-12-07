import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('Phase 1: Versioned migrations, 10-step startup recovery, reconciliation lock, and backup verification', async () => {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-phase1-'));
  const prevPythonPath = process.env.PYTHONPATH;
  process.env.PYTHONPATH = prevPythonPath ? `${repoRoot}:${prevPythonPath}` : repoRoot;
  process.chdir(tmpDir);

  try {
    const dbMod = await import('../../server/db');
    const migMod = await import('../../server/migrations');
    const recMod = await import('../../server/recovery');
    const mdMod = await import('../../server/providers/marketData');

    dbMod.initSchema();
    await dbMod.seedInitialData();

    // Verify migration ledger recorded v1
    const history = migMod.getMigrationHistory(dbMod.db) as Array<{ version: number; name: string }>;
    assert.ok(history.some((m) => m.version === 1));

    // Normal 10-step startup recovery passes
    const recOk = await recMod.runStartupRecovery();
    assert.equal(recOk.ok, true);
    assert.equal(recOk.reconciliationOk, true);
    assert.equal(recOk.newEntriesBlocked, false);
    assert.equal(recOk.steps.length, 10);

    // Corrupted market bars trigger INVALID state and block new entries
    const badBars = Array.from({ length: 25 }, (_, i) => ({
      timestamp: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`,
      open: 100,
      high: i === 5 ? 90 : 102,
      low: i === 5 ? 105 : 99,
      close: 101,
      volume: 10000,
    }));
    const dqRes = await mdMod.marketData.recordAndCheckIntegrity('NVDA', 'test_feed', badBars, true);
    assert.equal(dqRes.criticalFailure, true);
    assert.equal(recMod.getSystemControlState().newEntriesBlocked, true);
    assert.equal(recMod.getSystemControlState().responseLevel, 'RESTRICTED');

    // Verified backup succeeds
    const backupRec = await recMod.createVerifiedBackup('manual');
    assert.equal(backupRec.verified, true);
    assert.ok(backupRec.sizeBytes > 0);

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
