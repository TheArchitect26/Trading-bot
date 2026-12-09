import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('OpenRouter automatic fallback: env aliases, 429 Gemini failover, cooldown, AI Analyst tool calls, and total-outage fail-safe', async () => {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-openrouter-'));
  const prevCwd = process.cwd();
  const prevPythonPath = process.env.PYTHONPATH;

  const trackedEnvKeys = [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'OPENROUTER_API_KEY',
    'OPEN_ROUTER_API_KEY',
    'OPENROUTER_KEY',
    'OPENROUTE_API_KEY',
    'OPEN_ROUTE_API_KEY',
    'AI_FALLBACK_API_KEY',
    'OPENROUTER_MODEL',
  ];
  const savedEnv: Record<string, string | undefined> = {};
  for (const k of trackedEnvKeys) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }

  process.env.PYTHONPATH = prevPythonPath ? `${repoRoot}:${prevPythonPath}` : repoRoot;
  process.chdir(tmpDir);

  try {
    const dbMod = await import('../../server/db');
    const brainMod = await import('../../server/aiBrain');
    const analystMod = await import('../../server/aiAnalyst');
    const { marketData } = await import('../../server/providers/marketData');
    const { pythonEngine } = await import('../../server/pythonBridge');

    dbMod.initSchema();
    await dbMod.seedInitialData();

    // 1. Env alias resolution & sk-or token detection
    process.env.OPENROUTE_API_KEY = 'sk-or-v1-alias-test-token-1234';
    assert.equal(brainMod.isOpenRouterConfigured(), true);
    assert.equal(brainMod.resolveOpenRouterApiKey().sourceVar, 'OPENROUTE_API_KEY');
    assert.equal(brainMod.isAnyAiProviderConfigured(), true);
    delete process.env.OPENROUTE_API_KEY;

    // Putting an sk-or-v1-* token inside GEMINI_API_KEY should NOT confuse Gemini and MUST auto-detect as OpenRouter
    process.env.GEMINI_API_KEY = 'sk-or-v1-pasted-into-gemini-var';
    assert.equal(brainMod.isGeminiConfigured(), false);
    assert.equal(brainMod.isOpenRouterConfigured(), true);
    assert.equal(brainMod.resolveOpenRouterApiKey().sourceVar, 'GEMINI_API_KEY');
    delete process.env.GEMINI_API_KEY;

    // Restore clean Gemini + OpenRouter keys for failover tests
    process.env.GEMINI_API_KEY = 'AIzaTestGeminiKeyForFailover';
    process.env.OPENROUTER_API_KEY = 'sk-or-v1-test-fallback-key';
    process.env.OPENROUTER_MODEL = 'google/gemini-2.5-flash';

    let geminiCalls = 0;
    let openRouterCalls = 0;

    brainMod.aiBrain.updateConfig({
      enabled: true,
      signalGateEnabled: true,
      learningEnabled: true,
      aiUnavailableAction: 'REDUCE_50',
    });
    brainMod.aiBrain.resetRateLimitCooldownForTest();

    // Gemini throws 429 RESOURCE_EXHAUSTED
    brainMod.aiBrain.setClientOverrideForTest(() => ({
      models: {
        generateContent: async () => {
          geminiCalls++;
          const err: any = new Error('429 RESOURCE_EXHAUSTED: Gemini quota limit exceeded');
          err.status = 429;
          throw err;
        },
      },
    }));

    brainMod.aiBrain.setOpenRouterOverrideForTest(async (req) => {
      openRouterCalls++;
      // Verify tool-calling loop in askAiAnalyst
      if (req.tools && req.tools.length > 0 && !req.messages.some((m) => m.role === 'tool')) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'call_port_1',
              name: 'get_portfolio_summary',
              arguments: '{}',
            },
          ],
          modelUsed: 'google/gemini-2.5-flash',
        };
      }
      if (req.tools && req.tools.length > 0 && req.messages.some((m) => m.role === 'tool')) {
        return {
          text: 'OBSERVED DATA: Portfolio verified via OpenRouter fallback.\nACTION STATUS: Read-only advisory.',
          toolCalls: [],
          modelUsed: 'google/gemini-2.5-flash',
        };
      }
      const promptText = JSON.stringify(req.messages);
      if (promptText.includes('Evaluate this paper BUY signal')) {
        return {
          text: JSON.stringify({
            verdict: 'APPROVE',
            confidencePct: 82,
            sizeMultiplier: 3.0, // Must be clamped <= 1.0x!
            thesis: 'OpenRouter fallback verified breakout.',
            riskFlags: ['MOMENTUM_OK'],
          }),
          toolCalls: [],
          modelUsed: 'google/gemini-2.5-flash',
        };
      }
      if (promptText.includes('financial news items')) {
        const newsRow = dbMod.db.prepare(`SELECT id FROM news_articles LIMIT 1`).get() as { id?: string } | undefined;
        return {
          text: JSON.stringify([
            {
              id: newsRow?.id || 'news_1',
              aiSummary: 'Factual OpenRouter summary.',
              sentiment: 'Bullish',
              relevantAssets: ['NVDA'],
            },
          ]),
          toolCalls: [],
          modelUsed: 'google/gemini-2.5-flash',
        };
      }
      if (promptText.includes('Verified Read-Only System Telemetry JSON')) {
        return {
          text: JSON.stringify({
            observedData: 'Observed paper portfolio telemetry via OpenRouter.',
            interpretation: 'Controlled risk profile.',
            counterargument: 'Sample remains small.',
            riskFactors: 'Daily loss cap 2%.',
            scenarios: 'Base vs stress.',
            confidence: 'Medium via OpenRouter fallback.',
            actionStatus: 'READ-ONLY ADVISORY ONLY.',
          }),
          toolCalls: [],
          modelUsed: 'google/gemini-2.5-flash',
        };
      }
      if (promptText.includes('Analyze these recent closed demo trades')) {
        return {
          text: JSON.stringify({
            summary: 'Live pattern review completed via OpenRouter.',
            confidencePct: 78,
            lessons: [
              {
                category: 'ENTRY',
                symbol: 'NVDA',
                lesson: 'Confirm volume expansion before momentum entries.',
                confidencePct: 76,
              },
            ],
          }),
          toolCalls: [],
          modelUsed: 'google/gemini-2.5-flash',
        };
      }
      return {
        text: JSON.stringify({
          stance: 'CONSTRUCTIVE',
          confidencePct: 75,
          thesis: 'OpenRouter fallback pulse healthy.',
          riskFlags: [],
        }),
        toolCalls: [],
        modelUsed: 'google/gemini-2.5-flash',
      };
    });

    const baseSignal = {
      symbol: 'NVDA',
      action: 'BUY',
      strategyId: 'strat_momentum',
      strategyName: 'Momentum',
      price: 120,
      stopLoss: 118,
      takeProfit: 124,
      confidence: 80,
      reason: 'Breakout volume',
      tradingStyle: 'SCALPING' as const,
      accountSummary: { totalEquity: 100000, cashBalance: 98000, drawdownPct: 0.2, openPositions: 1 },
    };

    // 2. evaluateSignal triggers Gemini 429 -> seamless failover to OpenRouter + size cap <= 1.0x + cooldown activation
    const sig1 = await brainMod.aiBrain.evaluateSignal(baseSignal);
    assert.equal(sig1.used, true);
    assert.equal(sig1.verdict, 'APPROVE');
    assert.equal(sig1.sizeMultiplier, 1.0, 'OpenRouter fallback must never scale size > 1.0x');
    assert.ok(sig1.riskFlags.includes('OPENROUTER_FALLBACK'));
    assert.equal(geminiCalls, 1);
    assert.equal(openRouterCalls, 1);
    assert.equal(brainMod.aiBrain.isGeminiInCooldown(), true);

    const lastDecision = dbMod.db
      .prepare(`SELECT model, risk_flags_json FROM ai_brain_decisions ORDER BY created_at DESC LIMIT 1`)
      .get() as any;
    assert.equal(lastDecision.model, 'openrouter:google/gemini-2.5-flash');
    assert.ok(String(lastDecision.risk_flags_json).includes('OPENROUTER_FALLBACK'));

    // Second signal during 5m cooldown skips Gemini & goes straight to OpenRouter
    const sig2 = await brainMod.aiBrain.evaluateSignal(baseSignal);
    assert.equal(sig2.used, true);
    assert.equal(geminiCalls, 1, 'Gemini must not be spammed during 5m rate-limit cooldown');
    assert.equal(openRouterCalls, 2);

    // 3. Status & startup probe report active OpenRouter fallback cleanly without leaking secrets
    const status = brainMod.aiBrain.getStatus();
    assert.equal(status.configured, true);
    assert.equal(status.geminiConfigured, true);
    assert.equal(status.openRouterConfigured, true);
    assert.equal(status.activeProvider, 'openrouter');
    assert.ok(!JSON.stringify(status).includes('sk-or-v1-'), 'Secret token must never appear in getStatus()');

    brainMod.aiBrain.resetRateLimitCooldownForTest();
    const probe = await brainMod.aiBrain.runStartupProbe();
    assert.equal(probe.ok, true);
    assert.equal(probe.activeProvider, 'openrouter');
    assert.equal(probe.fallbackUsed, true);
    assert.equal(probe.activeModel, 'openrouter:google/gemini-2.5-flash');

    const connTest = await brainMod.aiBrain.testConnection();
    assert.equal(connTest.ok, true);
    assert.equal(connTest.provider, 'openrouter');

    // 4. runLivePulse & learnFromClosedTrades via OpenRouter fallback
    const pulse = await brainMod.aiBrain.runLivePulse();
    assert.equal(pulse.ok, true);
    assert.equal(pulse.provider, 'openrouter');
    assert.equal(pulse.model, 'openrouter:google/gemini-2.5-flash');

    // Mock marketData.isLiveEnabled() and seed a live_api trade so learnFromClosedTrades executes
    const origIsLive = marketData.isLiveEnabled.bind(marketData);
    (marketData as any).isLiveEnabled = () => true;
    try {
      const nowIso = new Date().toISOString();
      dbMod.db
        .prepare(
          `INSERT INTO trades (
            id, account_id, symbol, strategy_name, side, entry_price, exit_price, qty, fees,
            pnl, pnl_pct, duration_hours, entry_date, exit_date, exit_reason,
            trading_style, data_source
          ) VALUES ('or_live_trade_1', 'paper_primary', 'NVDA', 'Momentum', 'LONG', 100, 102, 10, 0.5, 19.5, 1.95, 0.5, ?, ?, 'TP', 'SCALPING', 'live_api')`
        )
        .run(nowIso, nowIso);

      const learnRes = await brainMod.aiBrain.learnFromClosedTrades({ force: true, style: 'SCALPING' });
      assert.equal(learnRes.ok, true);
      assert.ok((learnRes.lessonsSaved?.length || 0) >= 1);
      assert.equal(learnRes.lessonsSaved?.[0]?.model, 'openrouter:google/gemini-2.5-flash');
    } finally {
      (marketData as any).isLiveEnabled = origIsLive;
    }

    // 5. AI Analyst (chat tool loop + structured research report + news summary) falls back to OpenRouter
    const chatRes = await analystMod.askAiAnalyst('Summarize my portfolio status.', 'openrouter_test_conv', 'MARKET ANALYST');
    assert.equal(chatRes.provider, 'openrouter');
    assert.equal(chatRes.model, 'openrouter:google/gemini-2.5-flash');
    assert.ok(chatRes.toolsUsed.includes('get_portfolio_summary'));
    assert.ok(chatRes.content.includes('OpenRouter fallback'));

    const reportRes = await analystMod.generateStructuredResearchReport('RISK OFFICER', 'Check drawdown');
    assert.equal(reportRes.model, 'openrouter:google/gemini-2.5-flash');
    assert.ok(reportRes.sections.observedData.includes('OpenRouter'));

    const firstArticle = dbMod.db.prepare(`SELECT id FROM news_articles LIMIT 1`).get() as { id?: string } | undefined;
    if (firstArticle?.id) {
      const newsRes = await analystMod.summarizeNewsWithAI([firstArticle.id]);
      assert.equal(newsRes.length, 1);
      assert.equal(newsRes[0].sentiment, 'Bullish');
    }

    // 6. Total outage when BOTH Gemini and OpenRouter fail -> Phase 4 REDUCE_50 fail-safe + AI_REVIEW_UNAVAILABLE
    brainMod.aiBrain.resetRateLimitCooldownForTest();
    brainMod.aiBrain.setOpenRouterOverrideForTest(async () => {
      throw new Error('OpenRouter 503 outage');
    });
    const bothFailed = await brainMod.aiBrain.evaluateSignal(baseSignal);
    assert.equal(bothFailed.used, false);
    assert.equal(bothFailed.verdict, 'CAUTION');
    assert.equal(bothFailed.sizeMultiplier, 0.5);
    assert.ok(bothFailed.riskFlags.includes('AI_REVIEW_UNAVAILABLE'));
  } finally {
    try {
      const { aiBrain } = await import('../../server/aiBrain');
      aiBrain.setClientOverrideForTest(null);
      aiBrain.setOpenRouterOverrideForTest(undefined);
      aiBrain.resetRateLimitCooldownForTest();
    } catch {}
    try {
      const { pythonEngine } = await import('../../server/pythonBridge');
      pythonEngine.shutdown();
    } catch {}
    process.chdir(prevCwd);
    if (prevPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prevPythonPath;
    for (const k of trackedEnvKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
