import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('Phase 7 & 8: Read-only AI structured reports, hypothesis memory, catalyst windows, and reproducible briefings', async () => {
  const repoRoot = process.cwd();
  const tmpDir = mkdtempSync(path.join(tmpdir(), 'qp-p78-'));
  process.chdir(tmpDir);
  process.env.PYTHONPATH = repoRoot;
  process.env.QUANTPILOT_DB_PATH = path.join(tmpDir, 'test_p78.db');

  let pyBridge: any;
  try {
    const dbMod = await import('../../server/db');
    pyBridge = await import('../../server/pythonBridge');
    const aiMod = await import('../../server/aiAnalyst');
    const resMod = await import('../../server/researchService');

    dbMod.initSchema();
    dbMod.seedInitialData();

    const initialOrderCount = (dbMod.db.prepare(`SELECT COUNT(*) as c FROM orders`).get() as { c: number }).c;

    // 1. Structured 7-section report via read-only tools
    const report = await aiMod.generateStructuredResearchReport(
      'RISK OFFICER',
      'Audit current portfolio concentration and risk state'
    );
    assert.equal(report.role, 'RISK OFFICER');
    assert.ok(report.sections.observedData.length > 10);
    assert.ok(report.sections.interpretation.length > 10);
    assert.ok(report.sections.counterargument.length > 10);
    assert.ok(report.sections.riskFactors.length > 10);
    assert.ok(report.sections.scenarios.length > 10);
    assert.ok(report.sections.confidence.length > 3);
    assert.match(report.sections.actionStatus, /READ-ONLY|No trades executed/i);

    const postOrderCount = (dbMod.db.prepare(`SELECT COUNT(*) as c FROM orders`).get() as { c: number }).c;
    assert.equal(postOrderCount, initialOrderCount, 'AI Researcher must remain strictly read-only');

    // 2. Catalyst check returns window & explicit coverage notice
    const catCheck = resMod.checkUpcomingCatalysts('NVDA', 120);
    assert.ok(catCheck.coverageNotice.includes('never guarantees'));
    assert.ok(Array.isArray(catCheck.events));

    // 3. Reproducible Daily & EOD Briefings
    const daily = resMod.generateDeterministicBriefing('DAILY_BRIEFING');
    const eod = resMod.generateDeterministicBriefing('EOD_REPORT');
    assert.equal(daily.reportType, 'DAILY_BRIEFING');
    assert.equal(eod.reportType, 'EOD_REPORT');
    assert.match(daily.markdownBody, /Portfolio Snapshot/);
    assert.match(eod.markdownBody, /End-of-Day/);
  } finally {
    if (pyBridge?.pythonEngine?.shutdown) {
      pyBridge.pythonEngine.shutdown();
    }
    process.chdir(repoRoot);
    delete process.env.QUANTPILOT_DB_PATH;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
