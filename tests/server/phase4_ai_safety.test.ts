import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('Phase 4 AI Brain Safety: fail-safe gate, AI_MODEL startup probe & fallbacks, meta-model context, statistical lesson evidence & expiry, and non-loosening risk lock', async () => {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-phase4-'));
  const prevCwd = process.cwd();
  const prevPythonPath = process.env.PYTHONPATH;
  const prevAiModel = process.env.AI_MODEL;
  const prevAiFallbacks = process.env.AI_MODEL_FALLBACKS;
  const prevGeminiKey = process.env.GEMINI_API_KEY;

  process.env.PYTHONPATH = prevPythonPath ? `${repoRoot}:${prevPythonPath}` : repoRoot;
  process.chdir(tmpDir);
  delete process.env.GEMINI_API_KEY;
  process.env.AI_MODEL = 'gemini-4-hydrogen';
  process.env.AI_MODEL_FALLBACKS = 'gemini-3-flash-preview,gemini-2.5-flash';

  try {
    const dbMod = await import('../../server/db');
    const brainMod = await import('../../server/aiBrain');
    const stylesMod = await import('../../server/tradingStyles');
    const { pythonEngine } = await import('../../server/pythonBridge');

    dbMod.initSchema();
    await dbMod.seedInitialData();

    const baseSignal = {
      symbol: 'SPY',
      action: 'BUY',
      strategyId: 'strat_momentum',
      strategyName: 'Momentum Breakout',
      price: 550,
      stopLoss: 545,
      takeProfit: 560,
      confidence: 78,
      reason: 'Breakout above 20d high',
      tradingStyle: 'DAY_TRADING' as const,
      metaContext: {
        mode: 'ACTIVE',
        modelVersion: 3,
        calibratedProb: 0.64,
        rawProb: 0.68,
        threshold: 0.55,
        decision: 'TAKE',
        recentLiveAccuracyPct: 62.5,
        recentLiveSampleCount: 40,
      },
      accountSummary: {
        totalEquity: 100000,
        cashBalance: 98000,
        drawdownPct: 0.4,
        openPositions: 1,
      },
    };

    // 1. Fail-safe when Gemini key missing -> REDUCE_50 (never approves at 1.0x)
    brainMod.aiBrain.setClientOverrideForTest(() => null);
    brainMod.aiBrain.updateConfig({ enabled: true, signalGateEnabled: true, aiUnavailableAction: 'REDUCE_50' });
    const resReduce = await brainMod.aiBrain.evaluateSignal(baseSignal);
    assert.equal(resReduce.verdict, 'CAUTION');
    assert.equal(resReduce.sizeMultiplier, 0.5);
    assert.ok(resReduce.riskFlags.includes('AI_REVIEW_UNAVAILABLE'));

    // 2. Fail-safe when Gemini throws -> SKIP mode vetoes & logs AI_REVIEW_UNAVAILABLE risk event
    brainMod.aiBrain.setClientOverrideForTest(() => ({
      models: {
        generateContent: async () => {
          throw new Error('HTTP 503 Gemini outage');
        },
      },
    }));
    brainMod.aiBrain.updateConfig({ aiUnavailableAction: 'SKIP' });
    const resSkip = await brainMod.aiBrain.evaluateSignal(baseSignal);
    assert.equal(resSkip.verdict, 'VETO');
    assert.equal(resSkip.sizeMultiplier, 0);
    assert.ok(resSkip.riskFlags.includes('AI_REVIEW_UNAVAILABLE'));

    const unavailEvents = dbMod.db
      .prepare(`SELECT rule_name, category, action_taken FROM risk_events WHERE rule_name = 'AI_REVIEW_UNAVAILABLE'`)
      .all() as any[];
    assert.ok(unavailEvents.length >= 2, 'Expected AI_REVIEW_UNAVAILABLE risk_events rows');

    // 3. Meta-model context is fed to Gemini AND AI can never increase size > 1.0x even if model asks for 2.5x
    let capturedPrompt = '';
    brainMod.aiBrain.updateConfig({ aiUnavailableAction: 'REDUCE_50' });
    brainMod.aiBrain.setClientOverrideForTest(() => ({
      models: {
        generateContent: async (req: any) => {
          capturedPrompt = String(req.contents || '');
          return {
            text: JSON.stringify({
              verdict: 'APPROVE',
              confidencePct: 86,
              sizeMultiplier: 2.5,
              thesis: 'Strong setup aligned with calibrated meta-model.',
              riskFlags: [],
            }),
          };
        },
      },
    }));
    const resClamped = await brainMod.aiBrain.evaluateSignal(baseSignal);
    assert.equal(resClamped.used, true);
    assert.equal(resClamped.verdict, 'APPROVE');
    assert.equal(resClamped.sizeMultiplier, 1.0, 'AI must never scale size above 1.0x');
    assert.ok(capturedPrompt.includes('0.64'), 'Meta-model calibratedProb must be included in AI prompt');
    assert.ok(capturedPrompt.includes('62.5'), 'Meta-model recentLiveAccuracyPct must be included in AI prompt');

    // 4. Startup probe tests primary AI_MODEL failure -> fallback activation -> loud warning
    brainMod.aiBrain.setClientOverrideForTest(() => ({
      models: {
        generateContent: async (req: any) => {
          if (req.model === 'gemini-4-hydrogen') {
            throw new Error('404 model gemini-4-hydrogen not found');
          }
          return { text: 'ONLINE' };
        },
      },
    }));
    const fallbackProbe = await brainMod.aiBrain.runStartupProbe();
    assert.equal(fallbackProbe.checked, true);
    assert.equal(fallbackProbe.ok, true);
    assert.equal(fallbackProbe.fallbackUsed, true);
    assert.equal(fallbackProbe.activeModel, 'gemini-3-flash-preview');
    assert.ok(fallbackProbe.warning && fallbackProbe.warning.includes('gemini-4-hydrogen'));
    assert.equal(brainMod.aiBrain.getActiveModel(), 'gemini-3-flash-preview');

    // Total failure across all models -> ok=false + warning
    brainMod.aiBrain.setClientOverrideForTest(() => ({
      models: {
        generateContent: async () => {
          throw new Error('All models quota exhausted');
        },
      },
    }));
    const failedProbe = await brainMod.aiBrain.runStartupProbe();
    assert.equal(failedProbe.checked, true);
    assert.equal(failedProbe.ok, false);
    assert.ok(failedProbe.warning && failedProbe.warning.includes('startup probe failed'));

    // 5. Evidence-backed lessons: <15 trades stays inactive and cannot be forced active; >=15 significant activates, expires, and retests
    const rawAnecdote = brainMod.aiBrain.saveLearningLesson({
      tradingStyle: 'DAY_TRADING',
      category: 'ENTRY',
      symbol: 'AAPL',
      lesson: 'Raw 4-trade anecdote must never go active.',
      confidencePct: 90,
      tradesAnalyzed: 4,
      matchingTrades: [{ pnl: 15 }, { pnl: 12 }, { pnl: 10 }, { pnl: 8 }],
    });
    assert.equal(rawAnecdote.active, false);
    assert.equal(rawAnecdote.evidenceTrades, 4);
    assert.throws(() => brainMod.aiBrain.toggleLearningLesson(rawAnecdote.id, true), /requires >= 15/);

    const sigTrades = Array.from({ length: 18 }, (_, i) => ({ pnl: i % 6 === 0 ? -5 : 22 }));
    const activeLesson = brainMod.aiBrain.saveLearningLesson({
      tradingStyle: 'DAY_TRADING',
      category: 'ENTRY',
      symbol: 'NVDA',
      lesson: 'NVDA momentum pullbacks show repeatable positive expectancy.',
      confidencePct: 85,
      tradesAnalyzed: sigTrades.length,
      matchingTrades: sigTrades,
      ttlDays: 21,
    });
    assert.equal(activeLesson.active, true);
    assert.equal(activeLesson.evidenceTrades, 18);
    assert.ok((activeLesson.winRatePct || 0) > 80);
    assert.ok((activeLesson.expectancy || 0) > 15);
    assert.ok((activeLesson.pValue ?? 1) <= 0.1);
    assert.equal(activeLesson.significancePassed, true);
    assert.equal(
      brainMod.aiBrain.getLearningMemory({ style: 'DAY_TRADING', activeOnly: true }).some((l) => l.id === activeLesson.id),
      true
    );

    // Simulate new losing live_api NVDA trades so retest automatically deactivates degraded lesson
    const nowIso = new Date().toISOString();
    for (let i = 0; i < 16; i++) {
      dbMod.db
        .prepare(
          `INSERT INTO trades (
            id, account_id, symbol, strategy_name, side, entry_price, exit_price, qty, fees,
            pnl, pnl_pct, duration_hours, entry_date, exit_date, exit_reason,
            trading_style, data_source
          ) VALUES (?, 'paper_primary', 'NVDA', 'Momentum', 'LONG', 100, 98, 10, 0.5, -20, -2.0, 1.0, ?, ?, 'SL', 'DAY_TRADING', 'live_api')`
        )
        .run(`nvda_loss_${i}`, nowIso, nowIso);
    }
    const retest = brainMod.aiBrain.retestLessonsAgainstNewTrades();
    assert.ok(retest.retestedCount >= 1);
    assert.equal(
      brainMod.aiBrain.getLearningMemory({ style: 'DAY_TRADING', activeOnly: true }).some((l) => l.id === activeLesson.id),
      false,
      'Degraded lesson must be deactivated after failing significance re-test'
    );

    // 6. Expiry automatically removes past-TTL lesson from active set
    const expiringLesson = brainMod.aiBrain.saveLearningLesson({
      tradingStyle: 'SCALPING',
      category: 'EXIT',
      symbol: 'MSFT',
      lesson: 'MSFT tight scalp exit pattern.',
      confidencePct: 80,
      tradesAnalyzed: 16,
      matchingTrades: Array.from({ length: 16 }, () => ({ pnl: 14 })),
      ttlDays: 1,
    });
    assert.equal(expiringLesson.active, true);
    dbMod.db
      .prepare(`UPDATE ai_learning_memory SET expires_at = ? WHERE id = ?`)
      .run(new Date(Date.now() - 60_000).toISOString(), expiringLesson.id);
    assert.equal(
      brainMod.aiBrain.getLearningMemory({ style: 'SCALPING', activeOnly: true }).some((l) => l.id === expiringLesson.id),
      false,
      'Expired lesson must never be returned as active'
    );

    // 7. One-way risk protection: AI adaptations can NEVER loosen stopLossPct, trailingStopPct, or maxHoldMinutes
    stylesMod.resetStylePreset('DAY_TRADING');
    const beforeDay = stylesMod.getBotStyleConfig().styles.DAY_TRADING;
    const loosenAttempt = stylesMod.applyStyleAdaptations('DAY_TRADING', {
      stopLossPct: beforeDay.stopLossPct * 3,
      trailingStopPct: beforeDay.trailingStopPct * 3,
      maxHoldMinutes: beforeDay.maxHoldMinutes * 2,
    });
    assert.ok(loosenAttempt.config.styles.DAY_TRADING.stopLossPct <= beforeDay.stopLossPct);
    assert.ok(loosenAttempt.config.styles.DAY_TRADING.trailingStopPct <= beforeDay.trailingStopPct);
    assert.ok(loosenAttempt.config.styles.DAY_TRADING.maxHoldMinutes <= beforeDay.maxHoldMinutes);

    const tightenAttempt = stylesMod.applyStyleAdaptations('DAY_TRADING', {
      stopLossPct: 0.4,
    });
    assert.ok(tightenAttempt.config.styles.DAY_TRADING.stopLossPct < beforeDay.stopLossPct);
  } finally {
    try {
      const { aiBrain } = await import('../../server/aiBrain');
      aiBrain.setClientOverrideForTest(null);
    } catch {}
    try {
      const { pythonEngine } = await import('../../server/pythonBridge');
      pythonEngine.shutdown();
    } catch {}
    process.chdir(prevCwd);
    if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prevPythonPath;
    if (prevAiModel === undefined) delete process.env.AI_MODEL;
    else process.env.AI_MODEL = prevAiModel;
    if (prevAiFallbacks === undefined) delete process.env.AI_MODEL_FALLBACKS;
    else process.env.AI_MODEL_FALLBACKS = prevAiFallbacks;
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
