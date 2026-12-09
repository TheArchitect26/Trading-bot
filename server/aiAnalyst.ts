import { FunctionDeclaration, Type } from '@google/genai';
import { randomUUID } from 'crypto';
import { addAuditLog, addSystemLog, db, getPaperAccountSummary, getSetting } from './db';
import { marketData } from './providers/marketData';
import { botEngine } from './botEngine';
import { pythonEngine } from './pythonBridge';
import { checkUpcomingCatalysts } from './researchService';
import {
  aiBrain,
  extractJsonText,
  isAnyAiProviderConfigured,
  type OpenRouterMessage,
  type OpenRouterToolDef,
} from './aiBrain';
import { getBotStyleConfig, getDailyBudgetPerformance } from './tradingStyles';
import { getMetaStatus } from './metaLabeling';

export type AIResearchRole = 'MARKET ANALYST' | 'STRATEGY RESEARCHER' | 'RISK OFFICER' | 'PERFORMANCE REVIEWER';

export interface StructuredResearchReport {
  id: string;
  role: AIResearchRole;
  prompt: string;
  sections: {
    observedData: string;
    interpretation: string;
    counterargument: string;
    riskFactors: string;
    scenarios: string;
    confidence: string;
    actionStatus: string;
  };
  toolsUsed: string[];
  model: string;
  createdAt: string;
}

function convertSchemaToJsonSchema(schema: any): Record<string, any> {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  const typeMap: Record<string, string> = {
    [Type.OBJECT]: 'object',
    [Type.STRING]: 'string',
    [Type.INTEGER]: 'integer',
    [Type.NUMBER]: 'number',
    [Type.BOOLEAN]: 'boolean',
    [Type.ARRAY]: 'array',
  };
  const rawType = String(schema.type || 'OBJECT');
  const out: Record<string, any> = {
    type: typeMap[rawType] || rawType.toLowerCase(),
  };
  if (schema.description) out.description = schema.description;
  if (schema.properties && typeof schema.properties === 'object') {
    const props: Record<string, any> = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      props[k] = convertSchemaToJsonSchema(v);
    }
    out.properties = props;
  } else if (out.type === 'object') {
    out.properties = {};
  }
  if (schema.items) out.items = convertSchemaToJsonSchema(schema.items);
  if (Array.isArray(schema.required)) out.required = schema.required;
  return out;
}

function getOpenRouterToolDefs(): OpenRouterToolDef[] {
  return TOOL_DECLARATIONS.map((td) => ({
    type: 'function',
    function: {
      name: td.name || '',
      description: td.description || '',
      parameters: convertSchemaToJsonSchema(td.parameters),
    },
  }));
}

// Strict read-only research tools — NEVER execute trades or mutate risk limits.
const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_portfolio_summary',
    description: 'Read-only: Fetch paper portfolio cash, total equity, realized/unrealized P&L, drawdown, and open positions.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'get_market_scan_top',
    description: 'Read-only: Fetch top-ranked market opportunities from the Python quantitative scanner with technical indicators.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        limit: { type: Type.INTEGER, description: 'Number of top ranked assets to return (default 10).' },
        assetClass: { type: Type.STRING, description: 'Optional filter: all, stock, etf, or crypto.' },
      },
    },
  },
  {
    name: 'get_asset_analysis',
    description: 'Read-only: Fetch detailed technical indicators, ranking rationale, and strategy evaluations for a specific symbol.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        symbol: { type: Type.STRING, description: 'Ticker symbol e.g. NVDA, SPY, BTC-USD.' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_trade_history',
    description: 'Read-only: Fetch recent closed paper trades including P&L, entry/exit reasons, holding time, and win/loss metrics.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        limit: { type: Type.INTEGER, description: 'Maximum trades to fetch (default 15).' },
      },
    },
  },
  {
    name: 'get_risk_and_bot_status',
    description: 'Read-only: Fetch active deterministic risk management limits, recent risk events, strategy health, and bot activity.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'get_recent_backtests_and_news',
    description: 'Read-only: Fetch recent saved backtest results and latest market news headlines.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'get_regime_and_validation',
    description: 'Read-only: Fetch latest Market Regime detections, Strategy Validation verdicts, and Strategy Drift snapshots.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'get_portfolio_risk_intel',
    description: 'Read-only: Fetch portfolio correlation matrix, volatility, beta vs SPY, Herfindahl concentration, and Monte Carlo runs.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'get_catalysts_and_hypotheses',
    description: 'Read-only: Fetch tracked market catalysts/macro events, execution quality friction summary, and saved research hypotheses.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'get_training_and_brain_status',
    description: 'Read-only: Fetch active trading style (Scalping / Day Trading / Long Holding), $2,000 budget daily profit scorecard, Gemini AI Brain learned lessons & recent decisions, and live external API connection statuses.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
];

export async function executeReadOnlyResearchTool(name: string, args: Record<string, any> = {}): Promise<any> {
  if (name === 'get_portfolio_summary') {
    const summary = getPaperAccountSummary();
    const mdStatus = marketData.getStatus();
    return { ...summary, dataMode: mdStatus.mode };
  }
  if (name === 'get_market_scan_top') {
    const limit = Math.min(25, Math.max(1, Number(args.limit || 10)));
    const scan = await marketData.scanMarket({ assetClass: args.assetClass || 'all' });
    return {
      mode: marketData.getStatus().mode,
      totalScanned: scan.totalScanned,
      topOpportunities: (scan.items || []).slice(0, limit),
    };
  }
  if (name === 'get_asset_analysis') {
    const sym = String(args.symbol || 'SPY').toUpperCase();
    const detail = await marketData.getAssetDetail(sym, '1D', 90);
    return {
      symbol: detail.symbol,
      meta: detail.meta,
      indicators: detail.indicators,
      ranking: detail.ranking,
      strategyEvaluations: detail.strategyEvaluations,
      catalystWindow: checkUpcomingCatalysts(sym, 48),
      isSimulated: detail.isSimulated,
    };
  }
  if (name === 'get_trade_history') {
    const limit = Math.min(40, Math.max(1, Number(args.limit || 15)));
    const trades = db.prepare(`SELECT * FROM trades ORDER BY exit_date DESC LIMIT ?`).all(limit);
    return { trades };
  }
  if (name === 'get_risk_and_bot_status') {
    const riskConfig = getSetting('risk', {});
    const riskEvents = db.prepare(`SELECT * FROM risk_events ORDER BY created_at DESC LIMIT 12`).all();
    const strategies = db.prepare(`SELECT id, name, key, enabled, version, timeframe, drift_state, revalidation_required FROM strategies`).all();
    const bot = botEngine.getState();
    return {
      riskConfig,
      riskEvents,
      strategies,
      botStatus: { status: bot.status, activity: bot.currentActivity, lastScanAt: bot.lastScanAt, recentSignals: bot.recentSignals.slice(0, 8) },
    };
  }
  if (name === 'get_recent_backtests_and_news') {
    const backtests = db.prepare(`SELECT id, strategy_name, strategy_version, symbols_json, timeframe, period_days, metrics_json, created_at FROM backtests ORDER BY created_at DESC LIMIT 5`).all();
    const news = db.prepare(`SELECT headline, summary, source, symbols_json, sentiment, is_simulated, published_at FROM news_articles ORDER BY published_at DESC LIMIT 8`).all();
    return { backtests, news };
  }
  if (name === 'get_regime_and_validation') {
    const regimes = db.prepare(`SELECT symbol, timeframe, regime, confidence, risk_environment, risk_multiplier, computed_at FROM market_regimes ORDER BY computed_at DESC LIMIT 8`).all();
    const validations = db.prepare(`SELECT strategy_name, strategy_version, verdict, verdict_reasons_json, created_at FROM strategy_validation_runs ORDER BY created_at DESC LIMIT 5`).all();
    const healthSnapshots = db.prepare(`SELECT strategy_name, health_state, rolling_sharpe, rolling_win_rate_pct, rolling_profit_factor, rolling_drawdown_pct, computed_at FROM strategy_health_snapshots ORDER BY computed_at DESC LIMIT 8`).all();
    return { regimes, validations, healthSnapshots };
  }
  if (name === 'get_portfolio_risk_intel') {
    const account = getPaperAccountSummary();
    const riskCfg = getSetting('risk', {});
    const intel = await pythonEngine.call('portfolio_intelligence', {
      account: { totalEquity: account.totalEquity, cashBalance: account.cashBalance, dailyPnl: account.dailyPnl, peakEquity: account.peakEquity },
      positions: account.positions,
      riskConfig: riskCfg,
    });
    const monteCarloRuns = db.prepare(`SELECT source_label, method, seed, simulations, breach_dd_prob, ruin_prob, created_at FROM monte_carlo_runs ORDER BY created_at DESC LIMIT 3`).all();
    return { metrics: intel.metrics, riskBudget: intel.riskBudget, monteCarloRuns };
  }
  if (name === 'get_catalysts_and_hypotheses') {
    const events = db.prepare(`SELECT event_type, symbol, title, event_date, impact_level, is_simulated FROM market_events ORDER BY event_date ASC LIMIT 10`).all();
    const hypotheses = db.prepare(`SELECT id, title, scope, thesis, expected_regime, target_metric, status, updated_at FROM research_hypotheses ORDER BY updated_at DESC LIMIT 8`).all();
    const execCount = (db.prepare(`SELECT COUNT(*) as c FROM execution_simulations`).get() as { c: number }).c;
    return { events, hypotheses, executionSimCount: execCount };
  }
  if (name === 'get_training_and_brain_status') {
    const styleConfig = getBotStyleConfig();
    const dailyPerformance = getDailyBudgetPerformance();
    const activeLessons = aiBrain.getLearningMemory({ activeOnly: true, limit: 12 });
    const recentDecisions = db
      .prepare(`SELECT source, symbol, strategy_name, ai_verdict, confidence_pct, size_multiplier, thesis, created_at FROM ai_brain_decisions ORDER BY created_at DESC LIMIT 10`)
      .all();
    const connections = db.prepare(`SELECT provider, mode, enabled, status, last_checked_at, last_error FROM broker_connections`).all();
    return {
      marketData: marketData.getStatus(),
      connections,
      tradingStyleConfig: {
        activeStyle: styleConfig.activeStyle,
        capitalBudgetUsd: styleConfig.capitalBudgetUsd,
        allocationScope: styleConfig.allocationScope,
        autoAdaptEnabled: styleConfig.autoAdaptEnabled,
        learnEveryNTrades: styleConfig.learnEveryNTrades,
        activeParams: styleConfig.styles[styleConfig.activeStyle],
      },
      dailyPerformance: {
        date: dailyPerformance.date,
        deployedUsd: dailyPerformance.deployedUsd,
        remainingBudgetUsd: dailyPerformance.remainingBudgetUsd,
        today: dailyPerformance.today,
        allTime: dailyPerformance.allTime,
      },
      activeLearnedLessons: activeLessons,
      recentBrainDecisions: recentDecisions,
      metaModel: getMetaStatus(),
      aiProbeStatus: aiBrain.getProbeStatus(),
    };
  }
  return { error: `Unknown read-only research tool: ${name}` };
}

const ROLE_INSTRUCTIONS: Record<AIResearchRole, string> = {
  'MARKET ANALYST': 'Focus on market regime, sector breadth, scanner leaders, and catalyst timing.',
  'STRATEGY RESEARCHER': 'Focus on walk-forward validation verdicts, parameter stability, regime fit, and strategy drift.',
  'RISK OFFICER': 'Focus on deterministic risk limits, drawdown/daily loss budgets, correlation concentration, data integrity, and tail risk.',
  'PERFORMANCE REVIEWER': 'Focus on closed trade attribution, win/loss expectancy, execution slippage/friction, and hypothesis outcomes.',
};

const RESEARCH_SYSTEM_INSTRUCTION = `You are QuantPilot AI Researcher operating inside an institutional-grade quantitative paper-trading research system.

STRICT EPISTEMIC & GOVERNANCE RULES:
1. You are STRICTLY READ-ONLY. You cannot execute trades, cancel orders, change risk limits, or modify strategy parameters. Never claim an order was executed or a risk limit overridden.
2. Ground every quantitative figure strictly in tool outputs. Never fabricate prices, P&L, Sharpe ratios, or news events. Explicitly state when data is Demo Simulated vs Live API.
3. Every structured research response MUST contain ALL 7 mandatory sections clearly labeled:
   - OBSERVED DATA
   - INTERPRETATION
   - COUNTERARGUMENT
   - RISK FACTORS
   - SCENARIOS
   - CONFIDENCE
   - ACTION STATUS (Always state clearly that no autonomous action was taken and deterministic risk engine holds final authority.)`;

export async function askAiAnalyst(prompt: string, conversationId = 'default', role: AIResearchRole = 'MARKET ANALYST') {
  const userMsgId = randomUUID();
  const now = new Date().toISOString();

  db.prepare(`INSERT INTO ai_messages (id, conversation_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)`)
    .run(userMsgId, conversationId, `[${role}] ${prompt}`, now);

  if (!aiBrain.canUseAnyAi()) {
    throw new Error(
      'Neither GEMINI_API_KEY nor OPENROUTER_API_KEY is configured in environment secrets. Use the Structured Research generator below for deterministic tool-backed reports, or set GEMINI_API_KEY / OPENROUTER_API_KEY in Secrets.'
    );
  }

  const ai = aiBrain.getGeminiClient();
  const historyRows = db
    .prepare(`SELECT role, content FROM ai_messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 8`)
    .all(conversationId) as Array<{ role: string; content: string }>;
  const chronological = historyRows.reverse();

  const roleSys = `${RESEARCH_SYSTEM_INSTRUCTION}\n\nACTIVE RESEARCH ROLE: ${role} — ${ROLE_INSTRUCTIONS[role]}`;
  let replyText = '';
  let modelUsed = aiBrain.getActiveModel();
  let providerUsed: 'gemini' | 'openrouter' = 'gemini';
  const toolsUsed: string[] = [];
  let geminiErr: any = null;

  if (ai && !aiBrain.isGeminiInCooldown()) {
    try {
      const geminiModel = aiBrain.getActiveModel();
      const contents: any[] = chronological.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));

      let response = await ai.models.generateContent({
        model: geminiModel,
        contents,
        config: {
          systemInstruction: roleSys,
          tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
        },
      });

      for (let step = 0; step < 3; step++) {
        const fCalls = response.functionCalls;
        if (!fCalls || fCalls.length === 0) break;

        const modelContent = response.candidates?.[0]?.content;
        if (modelContent) contents.push(modelContent);

        const responseParts: any[] = [];
        for (const fc of fCalls) {
          const fnName = fc.name || '';
          toolsUsed.push(fnName);
          const toolOutput = await executeReadOnlyResearchTool(fnName, (fc.args as Record<string, any>) || {});
          responseParts.push({
            functionResponse: {
              id: fc.id,
              name: fnName,
              response: { result: toolOutput },
            },
          });
        }

        contents.push({ role: 'user', parts: responseParts });
        response = await ai.models.generateContent({
          model: geminiModel,
          contents,
          config: {
            systemInstruction: roleSys,
            tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
          },
        });
      }

      replyText = response.text || 'Unable to generate analysis response.';
      modelUsed = geminiModel;
      providerUsed = 'gemini';
    } catch (err: any) {
      geminiErr = err;
      aiBrain.markGeminiRateLimitedIfQuota(err);
      if (!aiBrain.isOpenRouterAvailable()) {
        throw err;
      }
      addSystemLog(
        'WARN',
        'AIAnalyst',
        'Gemini chat failed — failing over to OpenRouter',
        err?.message || String(err)
      );
    }
  } else if (!aiBrain.isOpenRouterAvailable()) {
    throw new Error('Gemini is in cooldown and OpenRouter fallback is not available.');
  }

  if (!replyText && aiBrain.isOpenRouterAvailable()) {
    const orTools = getOpenRouterToolDefs();
    const orMessages: OpenRouterMessage[] = [
      { role: 'system', content: roleSys },
      ...chronological.map((m) => ({
        role: (m.role === 'assistant' ? 'assistant' : 'user') as 'assistant' | 'user',
        content: m.content,
      })),
    ];

    let orRes = await aiBrain.callOpenRouterChat({
      messages: orMessages,
      tools: orTools,
      timeoutMs: 15_000,
    });

    for (let step = 0; step < 3; step++) {
      if (!orRes.toolCalls || orRes.toolCalls.length === 0) break;

      orMessages.push({
        role: 'assistant',
        content: orRes.text || null,
        tool_calls: orRes.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments },
        })),
      });

      for (const tc of orRes.toolCalls) {
        let parsedArgs: Record<string, any> = {};
        try {
          parsedArgs = tc.arguments ? JSON.parse(tc.arguments) : {};
        } catch {
          parsedArgs = {};
        }
        toolsUsed.push(tc.name);
        const toolOutput = await executeReadOnlyResearchTool(tc.name, parsedArgs);
        orMessages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.name,
          content: JSON.stringify({ result: toolOutput }),
        });
      }

      orRes = await aiBrain.callOpenRouterChat({
        messages: orMessages,
        tools: orTools,
        timeoutMs: 15_000,
      });
    }

    replyText = orRes.text || 'Unable to generate analysis response.';
    modelUsed = `openrouter:${orRes.modelUsed}`;
    providerUsed = 'openrouter';
    if (geminiErr) {
      addSystemLog('INFO', 'AIAnalyst', `AI Analyst answered via ${modelUsed}`, 'Fallback succeeded');
    }
  }

  const assistantMsgId = randomUUID();
  const dedupedTools = [...new Set(toolsUsed)];
  db.prepare(`INSERT INTO ai_messages (id, conversation_id, role, content, tools_used_json, created_at) VALUES (?, ?, 'assistant', ?, ?, ?)`)
    .run(assistantMsgId, conversationId, replyText, JSON.stringify(dedupedTools), new Date().toISOString());

  return {
    id: assistantMsgId,
    role: 'assistant',
    researchRole: role,
    content: replyText,
    toolsUsed: dedupedTools,
    model: modelUsed,
    provider: providerUsed,
    createdAt: new Date().toISOString(),
  };
}

export async function generateStructuredResearchReport(
  role: AIResearchRole,
  prompt: string
): Promise<StructuredResearchReport> {
  const id = randomUUID();
  const now = new Date().toISOString();

  // Always gather authoritative read-only telemetry first so report is grounded regardless of LLM availability
  const toolsUsed = [
    'get_portfolio_summary',
    'get_risk_and_bot_status',
    'get_regime_and_validation',
    'get_portfolio_risk_intel',
    'get_catalysts_and_hypotheses',
  ];
  const [port, riskBot, regVal, portIntel, catHyp] = await Promise.all([
    executeReadOnlyResearchTool('get_portfolio_summary'),
    executeReadOnlyResearchTool('get_risk_and_bot_status'),
    executeReadOnlyResearchTool('get_regime_and_validation'),
    executeReadOnlyResearchTool('get_portfolio_risk_intel'),
    executeReadOnlyResearchTool('get_catalysts_and_hypotheses'),
  ]);

  let sections: StructuredResearchReport['sections'];
  let modelUsed = 'deterministic-tool-synthesis';

  if (aiBrain.canUseAnyAi()) {
    try {
      const genRes = await aiBrain.generateWithFallback({
        contents: `Role: ${role} (${ROLE_INSTRUCTIONS[role]})\nResearch Prompt: ${prompt}\n\nReturn JSON with exact keys {"observedData": string, "interpretation": string, "counterargument": string, "riskFactors": string, "scenarios": string, "confidence": string, "actionStatus": string}.\n\nVerified Read-Only System Telemetry JSON:\n${JSON.stringify({
          portfolio: { totalEquity: port.totalEquity, cashBalance: port.cashBalance, drawdownPct: port.drawdownPct, openPositions: (port.positions || []).length, dataMode: port.dataMode },
          regimes: (regVal.regimes || []).slice(0, 4),
          validations: regVal.validations || [],
          healthSnapshots: regVal.healthSnapshots || [],
          riskMetrics: portIntel.metrics || {},
          riskBudget: portIntel.riskBudget || {},
          openRiskEvents: (riskBot.riskEvents || []).slice(0, 5),
          catalysts: (catHyp.events || []).slice(0, 4),
        })}`,
        systemInstruction: RESEARCH_SYSTEM_INSTRUCTION,
        responseMimeType: 'application/json',
        jsonMode: true,
        timeoutMs: 15_000,
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            observedData: { type: Type.STRING },
            interpretation: { type: Type.STRING },
            counterargument: { type: Type.STRING },
            riskFactors: { type: Type.STRING },
            scenarios: { type: Type.STRING },
            confidence: { type: Type.STRING },
            actionStatus: { type: Type.STRING },
          },
          required: ['observedData', 'interpretation', 'counterargument', 'riskFactors', 'scenarios', 'confidence', 'actionStatus'],
        },
      });
      const parsed = JSON.parse(extractJsonText(genRes.text || '{}') || '{}');
      if (parsed.observedData && parsed.interpretation && parsed.actionStatus) {
        sections = parsed;
        modelUsed = genRes.model;
      } else {
        throw new Error('Incomplete schema output');
      }
    } catch {
      sections = buildDeterministicFallbackSections(role, prompt, port, regVal, portIntel, riskBot, catHyp);
    }
  } else {
    sections = buildDeterministicFallbackSections(role, prompt, port, regVal, portIntel, riskBot, catHyp);
  }

  db.prepare(`
    INSERT INTO research_reports (id, role, prompt, report_json, tools_used_json, model, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, role, prompt, JSON.stringify(sections), JSON.stringify(toolsUsed), modelUsed, now);

  addAuditLog('ai_researcher', 'RESEARCH_REPORT_CREATED', role, `Model=${modelUsed} | Tools=${toolsUsed.length}`);
  return { id, role, prompt, sections, toolsUsed, model: modelUsed, createdAt: now };
}

function buildDeterministicFallbackSections(
  role: AIResearchRole,
  prompt: string,
  port: any,
  regVal: any,
  portIntel: any,
  riskBot: any,
  catHyp: any
): StructuredResearchReport['sections'] {
  const topReg = regVal.regimes?.[0];
  const openPosCount = (port.positions || []).length;
  const openRiskCount = (riskBot.riskEvents || []).filter((e: any) => e.resolution_state !== 'RESOLVED').length;
  return {
    observedData: `Data Mode: ${port.dataMode}. Paper Equity: $${Number(port.totalEquity || 0).toFixed(2)}, Cash: $${Number(port.cashBalance || 0).toFixed(2)}, Open Positions: ${openPosCount}, Drawdown: -${port.drawdownPct || 0}%. Latest Regime: ${topReg ? `${topReg.symbol} ${topReg.regime} (${topReg.confidence}% conf)` : 'Not yet evaluated'}. Open Risk Events: ${openRiskCount}.`,
    interpretation: `[${role}] Synthesizing read-only telemetry for "${prompt}": Portfolio volatility is ${portIntel.metrics?.portfolioVolatilityPct ?? 0}% with beta ${portIntel.metrics?.portfolioBetaVsSpy ?? 0} vs SPY and Herfindahl index ${portIntel.metrics?.herfindahlIndex ?? 0}. ${(regVal.validations || []).length} validation runs and ${(catHyp.events || []).length} tracked catalyst events exist in persistence.`,
    counterargument: 'Simulated market paths and limited live paper trade history reduce statistical confidence; historical regime relationships can break abruptly during macro surprises.',
    riskFactors: `Active risk constraints enforce ${riskBot.riskConfig?.maxDailyLossPct ?? 2}% daily loss cap, ${riskBot.riskConfig?.maxPortfolioDrawdownPct ?? 5}% max drawdown, and ${(catHyp.events || []).filter((e: any) => e.impact_level === 'HIGH').length} upcoming HIGH-impact reference catalysts.`,
    scenarios: 'Bull/Base Scenario: Regime persists with controlled volatility allowing validated strategies normal sizing. Bear/Stress Scenario: Correlation spikes above 0.80 or high-impact catalyst gap triggers deterministic Risk Engine caps.',
    confidence: `Medium-Low (Deterministic telemetry summary; AI providers ${isAnyAiProviderConfigured() ? 'in fallback' : 'not configured'}).`,
    actionStatus: 'READ-ONLY ADVISORY ONLY — No trades executed, no orders modified, and no deterministic risk limits altered.',
  };
}

export async function summarizeNewsWithAI(articleIds?: unknown) {
  if (!aiBrain.canUseAnyAi()) {
    throw new Error('GEMINI_API_KEY / OPENROUTER_API_KEY is not configured in environment secrets.');
  }
  const cleanIds = Array.isArray(articleIds)
    ? articleIds
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0 && id.length <= 128)
        .map((id) => id.trim())
        .slice(0, 12)
    : [];
  const rows = cleanIds.length > 0
    ? (db.prepare(`SELECT * FROM news_articles WHERE id IN (${cleanIds.map(() => '?').join(',')})`).all(...cleanIds) as any[])
    : (db.prepare(`SELECT * FROM news_articles ORDER BY published_at DESC LIMIT 6`).all() as any[]);

  if (rows.length === 0) return [];

  const promptPayload = rows.map((r) => ({
    id: r.id,
    headline: r.headline,
    summary: r.summary,
    source: r.source,
    symbols: JSON.parse(r.symbols_json || '[]'),
  }));

  const genRes = await aiBrain.generateWithFallback({
    contents: `Analyze these financial news items. For each item, provide a concise factual summary (1-2 sentences), classify sentiment strictly as Bullish, Bearish, or Neutral, and list relevant tickers. Clearly keep factual summary distinct from sentiment interpretation. Respond ONLY with a valid JSON array of objects containing keys "id", "aiSummary", "sentiment", and "relevantAssets". Input JSON:\n${JSON.stringify(promptPayload)}`,
    responseMimeType: 'application/json',
    jsonMode: false,
    timeoutMs: 15_000,
    responseSchema: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          aiSummary: { type: Type.STRING },
          sentiment: { type: Type.STRING },
          relevantAssets: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: ['id', 'aiSummary', 'sentiment'],
      },
    },
  });

  const rawParsed = JSON.parse(extractJsonText(genRes.text || '[]') || '[]');
  const parsed = Array.isArray(rawParsed)
    ? rawParsed
    : Array.isArray(rawParsed?.items)
    ? rawParsed.items
    : Array.isArray(rawParsed?.articles)
    ? rawParsed.articles
    : [];
  const upd = db.prepare(`UPDATE news_articles SET ai_summary = ?, sentiment = ? WHERE id = ?`);
  for (const item of parsed) {
    const cleanSent = ['Bullish', 'Bearish', 'Neutral'].includes(item.sentiment) ? item.sentiment : 'Neutral';
    upd.run(item.aiSummary, cleanSent, item.id);
  }
  return parsed;
}
