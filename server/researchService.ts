import { randomUUID } from 'crypto';
import { db, getPaperAccountSummary } from './db';
import { marketData } from './providers/marketData';
import { getSystemControlState } from './recovery';

export function ensureSeededCatalysts() {
  // Intentionally empty: do not fabricate simulated catalyst schedule rows.
  // Catalyst events are added explicitly by the user or live provider integrations.
}

export function checkUpcomingCatalysts(symbol: string, lookaheadHours = 48) {
  const now = Date.now();
  const upper = symbol.toUpperCase();
  const events = db
    .prepare(`SELECT * FROM market_events WHERE symbol IN (?, 'MACRO', 'SPY') ORDER BY event_date ASC`)
    .all(upper) as any[];

  const activeWindowEvents = events.filter((e) => {
    const t = new Date(e.event_date).getTime();
    const winMs = Math.max(lookaheadHours, Number(e.risk_window_hours || 24)) * 3600_000;
    return t >= now - 6 * 3600_000 && t <= now + winMs;
  });

  const hasHighImpact = activeWindowEvents.some((e) => e.impact_level === 'HIGH');
  return {
    symbol: upper,
    inEventRiskWindow: activeWindowEvents.length > 0,
    highImpactRisk: hasHighImpact,
    events: activeWindowEvents,
    coverageNotice:
      'Calendar reflects only user-entered or integrated catalyst events. An empty calendar never guarantees absence of real-world market catalysts.',
  };
}

export function generateDeterministicBriefing(reportType: 'DAILY_BRIEFING' | 'EOD_REPORT' = 'DAILY_BRIEFING') {
  const now = new Date().toISOString();
  const sessionDate = now.slice(0, 10);
  const account = getPaperAccountSummary();
  const sysCtrl = getSystemControlState();
  const mdStatus = marketData.getStatus();
  const regimes = db.prepare(`SELECT symbol, timeframe, regime, confidence, risk_environment, risk_multiplier, computed_at FROM market_regimes ORDER BY computed_at DESC LIMIT 6`).all() as any[];
  const openRiskEvents = db.prepare(`SELECT category, severity, rule_name, symbol, details, created_at FROM risk_events WHERE COALESCE(resolution_state, 'OPEN') = 'OPEN' ORDER BY created_at DESC LIMIT 8`).all() as any[];
  const recentTrades = db.prepare(`SELECT symbol, strategy_name, pnl, pnl_pct, exit_reason, exit_date FROM trades ORDER BY exit_date DESC LIMIT 8`).all() as any[];
  const upcomingCatalysts = db.prepare(`SELECT event_type, symbol, title, event_date, impact_level, is_simulated FROM market_events ORDER BY event_date ASC LIMIT 6`).all() as any[];
  const hypotheses = db.prepare(`SELECT title, scope, status, target_metric FROM research_hypotheses ORDER BY updated_at DESC LIMIT 5`).all() as any[];

  const spyRegime = regimes.find((r) => r.symbol === 'SPY') || regimes[0];

  const summary = {
    reportType,
    sessionDate,
    generatedAt: now,
    dataMode: mdStatus.mode,
    systemResponseLevel: sysCtrl.responseLevel,
    equity: account.totalEquity,
    cashBalance: account.cashBalance,
    dailyPnl: account.dailyPnl,
    unrealizedPnl: account.unrealizedPnl,
    realizedPnl: account.realizedPnl,
    drawdownPct: account.drawdownPct,
    openPositionsCount: account.positions.length,
    spyRegime: spyRegime ? `${spyRegime.regime} (${spyRegime.confidence}% conf)` : 'UNKNOWN',
    openRiskEventsCount: openRiskEvents.length,
    recentTradesCount: recentTrades.length,
    upcomingCatalystsCount: upcomingCatalysts.length,
  };

  const lines = [
    `# QuantPilot ${reportType === 'EOD_REPORT' ? 'End-of-Day Attribution & Risk Report' : 'Pre-Session / Intraday Daily Briefing'}`,
    `Generated: ${now} · Data Mode: ${mdStatus.mode} · Control State: ${sysCtrl.responseLevel}`,
    '',
    '## Portfolio Snapshot (Observed)',
    `- Total Paper Equity: $${account.totalEquity.toFixed(2)} | Cash: $${account.cashBalance.toFixed(2)} | Open Positions: ${account.positions.length}`,
    `- Daily P&L: $${account.dailyPnl.toFixed(2)} | Unrealized: $${account.unrealizedPnl.toFixed(2)} | Realized: $${account.realizedPnl.toFixed(2)} | Drawdown: -${account.drawdownPct.toFixed(2)}%`,
    '',
    '## Market Regime & Risk Controls',
    `- Benchmark Regime (SPY): ${spyRegime ? `${spyRegime.regime} (${spyRegime.risk_environment}, sizing ${spyRegime.risk_multiplier}x)` : 'Not yet evaluated in session'}`,
    `- Unresolved Risk Events: ${openRiskEvents.length}${openRiskEvents.length ? ` (${openRiskEvents.map((e) => e.category || e.rule_name).join(', ')})` : ''}`,
    '',
    '## Recent Closed Trades & Execution',
    ...(recentTrades.length
      ? recentTrades.map((t) => `- ${t.symbol} (${t.strategy_name}): $${Number(t.pnl).toFixed(2)} (${t.pnl_pct}%) · ${t.exit_reason}`)
      : ['- No closed paper trades recorded yet.']),
    '',
    '## Tracked Catalysts & Hypotheses',
    ...(upcomingCatalysts.slice(0, 4).map((c) => `- [${c.impact_level}] ${c.symbol}: ${c.title} (${c.event_date.slice(0, 10)})`)),
    ...(hypotheses.length ? hypotheses.map((h) => `- Hypothesis [${h.status}]: ${h.title} (${h.target_metric})`) : []),
    '',
    'Disclosure: Paper portfolio telemetry only. Simulated feeds and reference catalyst schedules do not represent live execution or guaranteed market schedules.',
  ];

  const markdownBody = lines.join('\n');
  const id = randomUUID();
  db.prepare(`
    INSERT INTO daily_briefings (id, report_type, session_date, summary_json, markdown_body, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, reportType, sessionDate, JSON.stringify(summary), markdownBody, now);

  return { id, reportType, sessionDate, summary, markdownBody, createdAt: now };
}
