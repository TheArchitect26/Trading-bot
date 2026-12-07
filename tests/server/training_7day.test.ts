import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function waitUntilEpochIdle(trainingEngine: { getStatus: () => { isEpochRunning: boolean } }, timeoutMs = 45000) {
  const start = Date.now();
  while (trainingEngine.getStatus().isEpochRunning) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for training epoch to settle');
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('Autonomous 7-Day Self-Training: migration v8, lifecycle, epoch execution, pause/resume, and restart recovery', async () => {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-train7d-'));
  const prevPythonPath = process.env.PYTHONPATH;
  process.env.PYTHONPATH = prevPythonPath ? `${repoRoot}:${prevPythonPath}` : repoRoot;
  process.chdir(tmpDir);

  try {
    const dbMod = await import('../../server/db');
    const migMod = await import('../../server/migrations');
    const recMod = await import('../../server/recovery');
    const trainMod = await import('../../server/trainingEngine');
    const botMod = await import('../../server/botEngine');

    dbMod.initSchema();
    await dbMod.seedInitialData();
    await recMod.runStartupRecovery();

    // Verify migration v8 exists
    const history = migMod.getMigrationHistory(dbMod.db) as Array<{ version: number; name: string }>;
    assert.ok(history.some((m) => m.version === 8 && m.name === 'v8_autonomous_self_training'));

    // 1. Start 7-day campaign
    const started = trainMod.trainingEngine.start({
      durationDays: 7,
      intervalMinutes: 5,
      autoPromote: true,
      runPaperBot: true,
    });
    assert.ok(started.session);
    assert.equal(started.session.status, 'RUNNING');
    assert.equal(started.session.durationDays, 7);

    // Target end must be ~7 days ahead
    const deltaDays =
      (new Date(started.session.targetEndAt).getTime() - new Date(started.session.startedAt).getTime()) /
      86_400_000;
    assert.ok(Math.abs(deltaDays - 7) < 0.01);

    // Bot should auto-start when runPaperBot is enabled
    const botAfterStart = botMod.botEngine.getState();
    assert.notEqual(botAfterStart.status, 'STOPPED');

    // Wait for initial Epoch #1 kicked off by start() to complete
    await waitUntilEpochIdle(trainMod.trainingEngine);

    const afterEpoch1 = trainMod.trainingEngine.getStatus();
    assert.ok(afterEpoch1.session);
    assert.ok(afterEpoch1.session.epochsCompleted >= 1);
    assert.ok(afterEpoch1.iterations.length >= 1);

    // Trigger an explicit second epoch
    await trainMod.trainingEngine.runEpoch();
    const afterEpoch2 = trainMod.trainingEngine.getStatus();
    assert.ok((afterEpoch2.session?.epochsCompleted || 0) >= 2);

    // 2. Simulate server restart while RUNNING: clear timers only -> SQLite stays RUNNING -> resumeOnBoot recovers
    trainMod.trainingEngine.clearTimersOnly();
    botMod.botEngine.clearTimersOnly();
    await trainMod.trainingEngine.resumeOnBoot();
    const afterReboot = trainMod.trainingEngine.getStatus();
    assert.equal(afterReboot.session?.status, 'RUNNING');
    await waitUntilEpochIdle(trainMod.trainingEngine);

    // 3. Pause & Resume
    const paused = trainMod.trainingEngine.pause();
    assert.equal(paused.session?.status, 'PAUSED');

    const resumed = trainMod.trainingEngine.resume();
    assert.equal(resumed.session?.status, 'RUNNING');
    await waitUntilEpochIdle(trainMod.trainingEngine);

    // 4. Clean stop
    const stopped = trainMod.trainingEngine.stop();
    assert.equal(stopped.session?.status, 'STOPPED');
    botMod.botEngine.stop();

    dbMod.db.close();
  } finally {
    const trainMod = await import('../../server/trainingEngine');
    const botMod = await import('../../server/botEngine');
    const pyMod = await import('../../server/pythonBridge');
    trainMod.trainingEngine.clearTimersOnly();
    botMod.botEngine.clearTimersOnly();
    pyMod.pythonEngine.shutdown();
    process.chdir(repoRoot);
    if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prevPythonPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
