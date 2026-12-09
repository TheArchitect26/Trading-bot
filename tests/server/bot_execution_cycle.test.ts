import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('Automated bot executes fractional budget trades, recovers from ERROR, and records diagnostics cleanly', async () => {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-bot-exec-'));
  const prevPythonPath = process.env.PYTHONPATH;
  const prevMassiveKey = process.env.MASSIVE_API_KEY;
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.PYTHONPATH = prevPythonPath ? `${repoRoot}:${prevPythonPath}` : repoRoot;
  delete process.env.MASSIVE_API_KEY;
  delete process.env.GEMINI_API_KEY;
  process.chdir(tmpDir);

  try {
    const dbMod = await import('../../server/db');
    const stylesMod = await import('../../server/tradingStyles');
    const botMod = await import('../../server/botEngine');
    const { pythonEngine } = await import('../../server/pythonBridge');

    dbMod.initSchema();
    await dbMod.seedInitialData();

    // Ensure AI unavailable fails safely in REDUCE_50 mode so bot still executes scaled paper trades
    dbMod.setSetting('trading', 'trading', {
      ...dbMod.getSetting('trading', {}),
      paperAutoExecute: true,
      aiUnavailableMode: 'REDUCE_50',
    });

    // Switch to SCALPING with $2,000 USD TOTAL_ACTIVE cap and fast setups
    stylesMod.updateBotStyleConfig({
      activeStyle: 'SCALPING',
      capitalBudgetUsd: 2000,
      allocationScope: 'TOTAL_ACTIVE',
      styleParams: {
        minOpportunityScore: 30,
        maxConcurrentPositions: 4,
        maxOrdersPerCycle: 2,
      },
    });

    // Simulate previous ERROR status and confirm start() clears it into active loop and clean stop()
    dbMod.db.prepare(`UPDATE bot_state SET status = 'ERROR', current_activity = 'Previous transient failure' WHERE id = 'bot_primary'`).run();
    const startedState = botMod.botEngine.start();
    assert.equal(startedState.activeLoop, true);
    assert.notEqual(startedState.status, 'ERROR');
    assert.equal(startedState.marketFeedMode, 'demo_sim');

    // Clear timer immediately after verifying activeLoop so we control cycle execution deterministically
    botMod.botEngine.clearTimersOnly();

    // Run cycle explicitly (waiting for any async start runCycle to finish first)
    let guard = 0;
    while (botMod.botEngine.getState().isCycleRunning && guard < 100) {
      await new Promise((r) => setTimeout(r, 50));
      guard++;
    }

    let acctAfter = dbMod.getPaperAccountSummary();
    if (acctAfter.positions.length === 0) {
      await botMod.botEngine.runCycle();
      acctAfter = dbMod.getPaperAccountSummary();
    }

    const postState = botMod.botEngine.getState();
    assert.ok(postState.lastRunDiagnostics, 'lastRunDiagnostics should be recorded');
    assert.ok(postState.lastRunDiagnostics.scannedCount > 0, 'scan should inspect assets');
    assert.ok(postState.lastRunDiagnostics.candidatesTotal > 0, 'candidates should be generated');
    assert.ok(acctAfter.positions.length >= 1, `expected >= 1 open paper position, got 0 (topReason=${postState.lastRunDiagnostics.topReason})`);

    // Budget cap MUST hold ($2,000 cap across open positions)
    const totalDeployed = acctAfter.positions.reduce((acc: number, p: any) => acc + Number(p.marketValue || 0), 0);
    assert.ok(totalDeployed <= 2050, `expected total deployed <= ~$2,000 cap, got ${totalDeployed}`);

    // All demo_sim cycle fills & signals must be strictly tagged as demo_sim (never live_api)
    const sigSources = dbMod.db.prepare(`SELECT DISTINCT data_source FROM signals`).all() as Array<{ data_source: string }>;
    assert.ok(sigSources.length > 0);
    for (const row of sigSources) {
      assert.equal(row.data_source, 'demo_sim');
    }

    // Flatten open position and verify closed trade stays marked demo_sim (never promoted to active live AI rules)
    const flatRes = await botMod.botEngine.flattenAllPositions('Test flatten exit');
    assert.ok(flatRes.closedCount >= 1);
    const closedRows = dbMod.db.prepare(`SELECT data_source FROM trades WHERE account_id = 'paper_primary'`).all() as Array<{ data_source: string }>;
    assert.ok(closedRows.length >= 1);
    for (const tr of closedRows) {
      assert.equal(tr.data_source, 'demo_sim');
    }

    const stoppedState = botMod.botEngine.stop();
    assert.equal(stoppedState.status, 'STOPPED');
    assert.equal(stoppedState.activeLoop, false);
    botMod.botEngine.clearTimersOnly();

    pythonEngine.shutdown();
  } finally {
    process.chdir(repoRoot);
    if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prevPythonPath;
    if (prevMassiveKey !== undefined) process.env.MASSIVE_API_KEY = prevMassiveKey;
    if (prevGeminiKey !== undefined) process.env.GEMINI_API_KEY = prevGeminiKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
