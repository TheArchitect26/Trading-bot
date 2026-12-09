import { randomUUID } from 'crypto';
import {
  db,
  addAuditLog,
  addSystemLog,
  executePaperOrderTx,
  getPaperAccountSummary,
  getSetting,
} from './db';
import { pythonEngine } from './pythonBridge';
import { marketData } from './providers/marketData';
import { dispatchNotification } from './providers/notifications';
import { getSystemControlState, recordRiskEventV2 } from './recovery';
import { checkUpcomingCatalysts } from './researchService';
import { aiBrain } from './aiBrain';
import {
  evaluateSignalWithMetaModel,
  extractSignalFeatures,
  getRecentMetaAccuracy,
  recordSignalDatasetEntry,
} from './metaLabeling';
import {
  getActiveChallenger,
  recordChallengerTradeAndEvaluate,
  type ChallengerRecord,
} from './challengerManager';
import {
  getBotStyleConfig,
  getDailyBudgetPerformance,
  STYLE_PRESETS,
  type BotStyleConfig,
  type StyleParameters,
  type TradingStyle,
} from './tradingStyles';

export type BotStateStatus =
  | 'OFFLINE'
  | 'STOPPED'
  | 'SCANNING'
  | 'ANALYSING'
  | 'SIGNAL_GENERATED'
  | 'RISK_CHECK'
  | 'ORDER_PENDING'
  | 'POSITION_OPEN'
  | 'MANAGING_POSITION'
  | 'EXITING'
  | 'PAUSED'
  | 'ERROR';

type BotBroadcastFn = (event: string, payload: any) => void;

const MIN_SLOT_BUDGET_USD = 50;

function isUsEquityEodWindow(now: Date): boolean {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return false; // weekend
  const minutesUtc = now.getUTCHours() * 60 + now.getUTCMinutes();
  // US regular close is 20:00 UTC (EDT) or 21:00 UTC (EST); flatten near 20:50–21:15 UTC
  return minutesUtc >= 20 * 60 + 50 && minutesUtc <= 21 * 60 + 15;
}

/**
 * Pure helper for computing slot allocation budget strictly respecting the configured USD capital cap.
 */
export function computeSlotBudgetUsd(params: {
  styleConfig: BotStyleConfig;
  deployedUsd: number;
  openPositionsCount: number;
  cashBalance: number;
}): { slotBudgetUsd: number; remainingBudgetUsd: number; reason?: string } {
  const { styleConfig, deployedUsd, openPositionsCount, cashBalance } = params;
  const activeParams = styleConfig.styles[styleConfig.activeStyle];
  const budgetCap = styleConfig.capitalBudgetUsd;

  if (openPositionsCount >= activeParams.maxConcurrentPositions) {
    return {
      slotBudgetUsd: 0,
      remainingBudgetUsd: Math.max(0, Number((budgetCap - deployedUsd).toFixed(2))),
      reason: `Max concurrent positions reached for ${activeParams.maxConcurrentPositions} slot(s).`,
    };
  }

  if (styleConfig.allocationScope === 'PER_TRADE') {
    const slot = Math.min(budgetCap, cashBalance);
    if (slot < MIN_SLOT_BUDGET_USD) {
      return { slotBudgetUsd: 0, remainingBudgetUsd: Number(slot.toFixed(2)), reason: 'Insufficient cash for minimum $50 slot.' };
    }
    return { slotBudgetUsd: Number(slot.toFixed(2)), remainingBudgetUsd: Number(slot.toFixed(2)) };
  }

  // TOTAL_ACTIVE (default): total active market value across all open bot positions <= capitalBudgetUsd
  const remainingBudgetUsd = Math.max(0, Number((budgetCap - deployedUsd).toFixed(2)));
  if (remainingBudgetUsd < MIN_SLOT_BUDGET_USD) {
    return {
      slotBudgetUsd: 0,
      remainingBudgetUsd,
      reason: `Active capital cap reached ($${deployedUsd.toFixed(2)} / $${budgetCap.toFixed(2)} USD deployed).`,
    };
  }

  const openSlotsLeft = Math.max(1, activeParams.maxConcurrentPositions - openPositionsCount);
  const equalSlice = budgetCap / Math.max(1, activeParams.maxConcurrentPositions);
  const dynamicSlice = remainingBudgetUsd / openSlotsLeft;
  const slot = Math.min(remainingBudgetUsd, cashBalance, Math.max(equalSlice, dynamicSlice));

  if (slot < MIN_SLOT_BUDGET_USD) {
    return { slotBudgetUsd: 0, remainingBudgetUsd, reason: 'Remaining budget below $50 minimum order size.' };
  }
  return { slotBudgetUsd: Number(slot.toFixed(2)), remainingBudgetUsd };
}

/**
 * Pure helper evaluating trailing stop ratchet and exit condition for an open position.
 */
export function evaluatePositionExit(params: {
  pos: {
    symbol: string;
    asset_class?: string;
    avg_entry_price: number;
    current_price: number;
    stop_loss: number | null;
    take_profit: number | null;
    high_water_price?: number | null;
    trailing_stop_pct?: number | null;
    max_hold_minutes?: number | null;
    opened_at: string;
  };
  styleParams: StyleParameters;
  nowMs?: number;
}): {
  newHighWater: number;
  newStopLoss: number | null;
  stopRatcheted: boolean;
  shouldExit: boolean;
  exitCategory: 'TAKE_PROFIT' | 'TRAILING_STOP' | 'STOP_LOSS' | 'TIME_STOP' | 'EOD_FLATTEN' | null;
  exitReason: string | null;
  holdMinutes: number;
} {
  const { pos, styleParams } = params;
  const nowMs = params.nowMs ?? Date.now();
  const curP = Number(pos.current_price);
  const entry = Number(pos.avg_entry_price);
  const prevHigh = Number(pos.high_water_price ?? Math.max(entry, curP));
  const newHighWater = Number(Math.max(prevHigh, curP).toFixed(4));

  const trailPct =
    pos.trailing_stop_pct !== undefined && pos.trailing_stop_pct !== null && Number(pos.trailing_stop_pct) > 0
      ? Number(pos.trailing_stop_pct)
      : Number(styleParams.trailingStopPct || 0);

  let effectiveStop = pos.stop_loss !== null && pos.stop_loss !== undefined ? Number(pos.stop_loss) : null;
  let stopRatcheted = false;

  // Ratchet trailing stop strictly upward once price moves past entry + trailingStopPct
  if (trailPct > 0 && entry > 0 && newHighWater >= entry * (1 + trailPct / 100)) {
    const candidateStop = Number((newHighWater * (1 - trailPct / 100)).toFixed(4));
    if (candidateStop > (effectiveStop ?? 0)) {
      effectiveStop = candidateStop;
      stopRatcheted = true;
    }
  }

  const openedMs = new Date(pos.opened_at).getTime();
  const holdMinutes = Number.isFinite(openedMs) ? Math.max(0, (nowMs - openedMs) / 60000) : 0;
  const maxHold =
    pos.max_hold_minutes !== undefined && pos.max_hold_minutes !== null
      ? Number(pos.max_hold_minutes)
      : Number(styleParams.maxHoldMinutes || 0);

  // 1. Stop-Loss / Trailing Stop (highest priority)
  if (effectiveStop !== null && curP <= effectiveStop) {
    const isTrailing = effectiveStop > entry * 1.0001;
    return {
      newHighWater,
      newStopLoss: effectiveStop,
      stopRatcheted,
      shouldExit: true,
      exitCategory: isTrailing ? 'TRAILING_STOP' : 'STOP_LOSS',
      exitReason: isTrailing
        ? `Trailing-Stop locked profit at $${curP.toFixed(2)} (Trail SL $${effectiveStop.toFixed(2)}, High $${newHighWater.toFixed(2)})`
        : `Stop-Loss triggered at $${curP.toFixed(2)} (SL $${effectiveStop.toFixed(2)})`,
      holdMinutes,
    };
  }

  // 2. Take-Profit
  if (pos.take_profit !== null && pos.take_profit !== undefined && curP >= Number(pos.take_profit)) {
    return {
      newHighWater,
      newStopLoss: effectiveStop,
      stopRatcheted,
      shouldExit: true,
      exitCategory: 'TAKE_PROFIT',
      exitReason: `Take-Profit target hit at $${curP.toFixed(2)} (TP $${Number(pos.take_profit).toFixed(2)})`,
      holdMinutes,
    };
  }

  // 3. Max Hold Timeout (prevents scalps & day trades from becoming accidental long holds)
  if (maxHold > 0 && holdMinutes >= maxHold) {
    const pnlPct = entry > 0 ? ((curP - entry) / entry) * 100 : 0;
    return {
      newHighWater,
      newStopLoss: effectiveStop,
      stopRatcheted,
      shouldExit: true,
      exitCategory: 'TIME_STOP',
      exitReason: `Max hold limit reached (${Math.round(holdMinutes)}m / ${maxHold}m) — auto-closed at $${curP.toFixed(2)} (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%)`,
      holdMinutes,
    };
  }

  // 4. End-of-day equity flatten (keeps intraday accounts flat overnight)
  const isCrypto = pos.asset_class === 'crypto' || pos.symbol.includes('-USD');
  if (styleParams.flattenEndOfDay && !isCrypto && isUsEquityEodWindow(new Date(nowMs))) {
    return {
      newHighWater,
      newStopLoss: effectiveStop,
      stopRatcheted,
      shouldExit: true,
      exitCategory: 'EOD_FLATTEN',
      exitReason: `End-of-day intraday flatten at $${curP.toFixed(2)} (no overnight equity holds)`,
      holdMinutes,
    };
  }

  return {
    newHighWater,
    newStopLoss: effectiveStop,
    stopRatcheted,
    shouldExit: false,
    exitCategory: null,
    exitReason: null,
    holdMinutes,
  };
}

/**
 * Generates fast intraday scalp / day-trade candidates from scanner items so the bot
 * catches frequent small moves even when daily swing strategies are quiet.
 */
function buildIntradayCandidates(params: {
  scanItems: any[];
  openSymbols: Set<string>;
  existingSignalSymbols: Set<string>;
  style: TradingStyle;
  styleParams: StyleParameters;
}): any[] {
  const { scanItems, openSymbols, existingSignalSymbols, style, styleParams } = params;
  if (style === 'LONG_HOLDING') return [];

  const avoidSet = new Set(styleParams.avoidSymbols.map((s) => s.toUpperCase()));
  const preferSet = new Set(styleParams.preferredSymbols.map((s) => s.toUpperCase()));

  const candidates: Array<{ score: number; signal: any }> = [];

  for (const item of scanItems || []) {
    const sym = String(item.symbol || '').toUpperCase();
    if (!sym || openSymbols.has(sym) || existingSignalSymbols.has(sym) || avoidSet.has(sym)) continue;

    const price = Number(item.lastPrice || 0);
    if (!Number.isFinite(price) || price <= 0) continue;

    const rawScore = Number(item.opportunityScore ?? 0);
    const prefBonus = preferSet.has(sym) ? 8 : 0;
    const effectiveScore = rawScore + prefBonus;
    if (effectiveScore < styleParams.minOpportunityScore) continue;

    const rsi = Number(item.rsi14 ?? 50);
    const chg = Number(item.dailyChangePct ?? 0);
    const relVol = Number(item.relativeVolume ?? 1.0);
    const atrPct = Number(item.atrPct ?? 1.2);

    // Filter out extreme blow-off tops (overbought traps) or crashing knives
    if (rsi > 76 || rsi < 22) continue;
    if (chg < -6.5 || chg > 11.0) continue;

    let setupLabel = '';
    let setupBoost = 0;

    if (style === 'SCALPING') {
      if (rsi >= 26 && rsi <= 44) {
        setupLabel = 'Micro Dip Pullback';
        setupBoost = 5;
      } else if (chg > 0.15 && rsi >= 45 && rsi <= 68 && relVol >= 0.85) {
        setupLabel = 'Micro Momentum Burst';
        setupBoost = 6;
      } else if (item.isBreakout || relVol >= 1.15) {
        setupLabel = 'Volume Breakout Scalp';
        setupBoost = 7;
      } else if (effectiveScore >= styleParams.minOpportunityScore) {
        setupLabel = 'Balanced Liquidity Scalp';
        setupBoost = 2;
      } else {
        continue;
      }
    } else {
      // DAY_TRADING
      if (rsi >= 28 && rsi <= 46 && chg > -3.5) {
        setupLabel = 'Intraday Mean-Reversion Dip';
        setupBoost = 5;
      } else if (chg > 0.3 && rsi >= 48 && rsi <= 69 && relVol >= 0.9) {
        setupLabel = 'Intraday Trend Continuation';
        setupBoost = 6;
      } else if (item.isBreakout) {
        setupLabel = 'Intraday Range Breakout';
        setupBoost = 7;
      } else if (effectiveScore >= styleParams.minOpportunityScore) {
        setupLabel = 'Intraday Balanced Momentum';
        setupBoost = 2;
      } else {
        continue;
      }
    }

    const sl = Number((price * (1 - styleParams.stopLossPct / 100)).toFixed(4));
    const tp = Number((price * (1 + styleParams.takeProfitPct / 100)).toFixed(4));
    const confidence = Math.min(92, Math.max(52, Math.round(effectiveScore + setupBoost)));
    const isSimulated = item.isSimulated !== false;

    candidates.push({
      score: effectiveScore + setupBoost + (isSimulated ? 0 : 4),
      signal: {
        symbol: sym,
        strategyId: style === 'SCALPING' ? 'intraday_scalper' : 'intraday_daytrader',
        strategyName: `${STYLE_PRESETS[style].label} · ${setupLabel}`,
        action: 'BUY',
        confidence,
        price,
        stopLoss: sl,
        takeProfit: tp,
        atrPct,
        sector: item.sector || 'Other',
        assetClass: item.assetClass || (sym.includes('-USD') ? 'crypto' : 'stock'),
        isIntradaySynthetic: true,
        isSimulated,
        dataSource: isSimulated ? 'demo_sim' : 'live_api',
        indicators: { rsi14: rsi, relativeVolume: relVol, volume: item.volume || 2_500_000 },
        reason: `${setupLabel}: score ${rawScore.toFixed(0)}${prefBonus ? ' (+pref)' : ''}, RSI ${rsi.toFixed(1)}, move ${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%, relVol ${relVol.toFixed(2)}x · TP +${styleParams.takeProfitPct}% / SL -${styleParams.stopLossPct}% / max ${styleParams.maxHoldMinutes}m`,
      },
    });
  }

  return candidates
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map((c) => c.signal);
}

class AutomatedBotEngine {
  private timer: NodeJS.Timeout | null = null;
  private isCycleRunning = false;
  private closedSinceLastLearn = 0;
  private lastCycleError: string | null = null;
  private lastRunDiagnostics: {
    finishedAt: string | null;
    scannedCount: number;
    candidatesTotal: number;
    entriesPlaced: number;
    exitsPlaced: number;
    vetoedRisk: number;
    vetoedAi: number;
    vetoedRegime: number;
    vetoedDrift: number;
    vetoedMeta: number;
    skippedBudget: number;
    skippedSystem: number;
    rejectedExec: number;
    dailyCapReached: boolean;
    topReason: string | null;
  } | null = null;
  private broadcaster: BotBroadcastFn = () => {};
  private onKillSwitchHook: (() => void) | null = null;

  public setBroadcaster(fn: BotBroadcastFn) {
    this.broadcaster = fn;
  }

  public setOnKillSwitch(fn: () => void) {
    this.onKillSwitchHook = fn;
  }

  public clearTimersOnly() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public broadcastState() {
    this.broadcaster('bot:state', this.getState());
  }

  /**
   * Called whenever the user switches trading style or updates scan interval.
   * Smoothly re-arms the active timer without stopping the bot.
   */
  public syncIntervalWithStyle() {
    const styleCfg = getBotStyleConfig();
    const activeParams = styleCfg.styles[styleCfg.activeStyle];
    const intervalSec = Math.max(10, Number(activeParams.scanIntervalSec || 45));
    db.prepare(`UPDATE bot_state SET scan_interval_sec = ?, updated_at = ? WHERE id = 'bot_primary'`)
      .run(intervalSec, new Date().toISOString());

    if (this.timer) {
      clearInterval(this.timer);
      const nextScanAt = new Date(Date.now() + intervalSec * 1000).toISOString();
      db.prepare(`UPDATE bot_state SET next_scan_at = ?, current_activity = ? WHERE id = 'bot_primary'`)
        .run(
          nextScanAt,
          `Active in ${STYLE_PRESETS[styleCfg.activeStyle].label} mode ($${styleCfg.capitalBudgetUsd.toLocaleString()} cap · ${intervalSec}s scan)`
        );
      this.timer = setInterval(() => {
        void this.runCycle();
      }, intervalSec * 1000);
      addSystemLog(
        'INFO',
        'BotEngine',
        `Switched live bot loop to ${STYLE_PRESETS[styleCfg.activeStyle].label}`,
        `Scan ${intervalSec}s · TP +${activeParams.takeProfitPct}% · SL -${activeParams.stopLossPct}% · Cap $${styleCfg.capitalBudgetUsd}`
      );
    }

    this.broadcaster('bot:state', this.getState());
  }

  public resumeOnBoot() {
    const row = db.prepare(`SELECT status, kill_switch_active FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    if (!row || row.kill_switch_active) return;
    const activeStatuses = ['SCANNING', 'ANALYSING', 'SIGNAL_GENERATED', 'RISK_CHECK', 'ORDER_PENDING', 'POSITION_OPEN', 'MANAGING_POSITION', 'EXITING'];
    if (activeStatuses.includes(row.status)) {
      addSystemLog('INFO', 'BotEngine', 'Auto-resuming automated paper bot after restart', `Previous state: ${row.status}`);
      this.start();
    }
  }

  public getState() {
    const row = db.prepare(`SELECT * FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    const recentRuns = db.prepare(`SELECT * FROM bot_runs ORDER BY started_at DESC LIMIT 10`).all() as any[];
    const recentSignals = db.prepare(`SELECT * FROM signals ORDER BY created_at DESC LIMIT 20`).all() as any[];
    const logs = db
      .prepare(`SELECT * FROM system_logs WHERE component IN ('BotEngine', 'RiskEngine', 'PaperEngine', 'AIBrain') ORDER BY created_at DESC LIMIT 40`)
      .all() as any[];
    const account = getPaperAccountSummary();
    const styleConfig = getBotStyleConfig();
    const dailyPerformance = getDailyBudgetPerformance(styleConfig.capitalBudgetUsd);
    const activeParams = styleConfig.styles[styleConfig.activeStyle];

    return {
      status: (row?.status || 'STOPPED') as BotStateStatus,
      currentActivity: row?.current_activity || 'Idle',
      currentStrategy: row?.current_strategy || `${STYLE_PRESETS[styleConfig.activeStyle].label} Engine`,
      lastScanAt: row?.last_scan_at || null,
      nextScanAt: row?.next_scan_at || null,
      scanIntervalSec: activeParams.scanIntervalSec,
      tradeCountToday: dailyPerformance.today.botEntriesToday,
      closedTradesToday: dailyPerformance.today.closedTrades,
      errorCount: row?.error_count || 0,
      killSwitchActive: Boolean(row?.kill_switch_active),
      todayPnl: dailyPerformance.today.netPnl,
      accountDailyPnl: account.dailyPnl,
      activeStyle: styleConfig.activeStyle,
      activeStyleLabel: STYLE_PRESETS[styleConfig.activeStyle].label,
      capitalBudgetUsd: styleConfig.capitalBudgetUsd,
      deployedUsd: dailyPerformance.deployedUsd,
      remainingBudgetUsd: dailyPerformance.remainingBudgetUsd,
      closedSinceLastLearn: this.closedSinceLastLearn,
      activeLoop: Boolean(this.timer),
      isCycleRunning: this.isCycleRunning,
      lastCycleError: this.lastCycleError,
      lastRunDiagnostics: this.lastRunDiagnostics,
      systemControl: getSystemControlState(),
      marketFeedMode: marketData.isLiveEnabled() ? 'live_api' : 'demo_sim',
      marketStatus: marketData.getStatus(),
      styleConfig,
      dailyPerformance,
      updatedAt: row?.updated_at || new Date().toISOString(),
      recentRuns,
      recentSignals,
      logs,
    };
  }

  private setState(
    status: BotStateStatus,
    activity: string,
    extra?: Partial<{
      currentStrategy: string;
      lastScanAt: string;
      nextScanAt: string | null;
      errorCountInc: boolean;
      tradeCountInc: boolean;
    }>
  ) {
    const now = new Date().toISOString();
    const cur = db.prepare(`SELECT * FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    const errCount = (cur?.error_count || 0) + (extra?.errorCountInc ? 1 : 0);
    const trCount = (cur?.trade_count_today || 0) + (extra?.tradeCountInc ? 1 : 0);

    db.prepare(`
      UPDATE bot_state
      SET status = ?, current_activity = ?,
          current_strategy = COALESCE(?, current_strategy),
          last_scan_at = COALESCE(?, last_scan_at),
          next_scan_at = ?,
          error_count = ?,
          trade_count_today = ?,
          heartbeat_at = ?,
          updated_at = ?
      WHERE id = 'bot_primary'
    `).run(
      status,
      activity,
      extra?.currentStrategy ?? null,
      extra?.lastScanAt ?? null,
      extra?.nextScanAt !== undefined ? extra.nextScanAt : cur?.next_scan_at ?? null,
      errCount,
      trCount,
      now,
      now
    );

    this.broadcaster('bot:state', this.getState());
  }

  private maybeTriggerLearning(styleCfg: BotStyleConfig, triggerTradeId?: string) {
    this.closedSinceLastLearn += 1;
    if (this.closedSinceLastLearn >= styleCfg.learnEveryNTrades) {
      this.closedSinceLastLearn = 0;
      void aiBrain
        .learnFromClosedTrades({
          triggerTradeId,
          style: styleCfg.activeStyle,
        })
        .catch((err) => {
          addSystemLog('WARN', 'AIBrain', 'Background learning call error', err?.message || String(err));
        });
    }
  }

  public start() {
    const row = db.prepare(`SELECT * FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    if (row?.kill_switch_active) {
      db.prepare(`UPDATE bot_state SET kill_switch_active = 0 WHERE id = 'bot_primary'`).run();
      addAuditLog('user', 'KILL_SWITCH_RESET', 'bot_primary', 'Kill switch cleared on bot start');
    }
    const styleCfg = getBotStyleConfig();
    const activeParams = styleCfg.styles[styleCfg.activeStyle];
    const intervalSec = Math.max(10, Number(activeParams.scanIntervalSec || 45));
    db.prepare(`UPDATE bot_state SET scan_interval_sec = ? WHERE id = 'bot_primary'`).run(intervalSec);

    if (this.timer) clearInterval(this.timer);
    const label = STYLE_PRESETS[styleCfg.activeStyle].label;
    this.setState(
      'SCANNING',
      `Bot started in ${label} mode ($${styleCfg.capitalBudgetUsd.toLocaleString()} USD cap · ${intervalSec}s scan)`,
      { currentStrategy: `${label} Engine` }
    );
    addSystemLog(
      'INFO',
      'BotEngine',
      `Automated paper bot started (${label})`,
      `Budget: $${styleCfg.capitalBudgetUsd} (${styleCfg.allocationScope}) · Scan: ${intervalSec}s · TP +${activeParams.takeProfitPct}% / SL -${activeParams.stopLossPct}%`
    );
    addAuditLog('user', 'BOT_START', 'bot_primary', `${styleCfg.activeStyle} · Cap $${styleCfg.capitalBudgetUsd} · Interval ${intervalSec}s`);

    void this.runCycle();
    this.timer = setInterval(() => {
      void this.runCycle();
    }, intervalSec * 1000);

    return this.getState();
  }

  public pause() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.setState('PAUSED', 'Paused by user — monitoring suspended (existing stops preserved)', { nextScanAt: null });
    addSystemLog('INFO', 'BotEngine', 'Bot paused by user');
    return this.getState();
  }

  public resume() {
    const row = db.prepare(`SELECT * FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    if (row?.kill_switch_active) {
      throw new Error('Cannot resume while Emergency Kill Switch is active. Use Start to reset kill switch.');
    }
    return this.start();
  }

  public stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.setState('STOPPED', 'Stopped by user — idle in Paper Mode', { nextScanAt: null });
    addSystemLog('INFO', 'BotEngine', 'Bot stopped cleanly');
    return this.getState();
  }

  public async flattenAllPositions(reason = 'Manual flatten-all requested by user', exitCategory: 'MANUAL' | 'EOD_FLATTEN' = 'MANUAL') {
    const tradingCfg = getSetting<Record<string, any>>('trading', { feeBps: 5, slippageBps: 5 });
    const styleCfg = getBotStyleConfig();
    const openPositions = db.prepare(`SELECT * FROM positions WHERE account_id = 'paper_primary'`).all() as any[];

    if (openPositions.length === 0) {
      return { ok: true, closedCount: 0, totalRealizedPnl: 0, closed: [], state: this.getState() };
    }

    const closed: any[] = [];
    let totalRealizedPnl = 0;

    for (const pos of openPositions) {
      const curP = Number(pos.current_price || pos.avg_entry_price);
      const hasLivePosBars =
        marketData.isLiveEnabled() && marketData.getPersistedBars(pos.symbol, '1D', 30).length >= 30;
      const fill = executePaperOrderTx({
        clientOrderId: `flatten_${pos.symbol}_${Date.now()}_${randomUUID().slice(0, 6)}`,
        symbol: pos.symbol,
        side: 'SELL',
        orderType: 'MARKET',
        qty: pos.qty,
        marketPrice: curP,
        strategyId: pos.strategy_id,
        strategyName: pos.strategy_name,
        source: 'bot_flatten',
        reasoning: reason,
        feeBps: tradingCfg.feeBps,
        slippageBps: tradingCfg.slippageBps,
        tradingStyle: pos.trading_style || styleCfg.activeStyle,
        exitCategory,
        dataSource: hasLivePosBars ? 'live_api' : 'demo_sim',
        signalPrice: curP,
      });
      if (!fill.duplicate && 'closedTrade' in fill && fill.closedTrade) {
        closed.push(fill.closedTrade);
        totalRealizedPnl = Number((totalRealizedPnl + fill.closedTrade.realizedPnl).toFixed(2));
        this.maybeTriggerLearning(styleCfg, fill.closedTrade.id);
        if (fill.closedTrade.challengerId) {
          void recordChallengerTradeAndEvaluate({
            tradeId: fill.closedTrade.id,
            challengerId: fill.closedTrade.challengerId,
            strategyId: fill.closedTrade.strategyId,
            realizedPnl: fill.closedTrade.realizedPnl,
          }).catch(() => {});
        }
      }
    }

    addAuditLog('user', 'BOT_FLATTEN_ALL', 'paper_primary', `Closed ${closed.length} position(s), net P&L $${totalRealizedPnl.toFixed(2)} (${reason})`);
    addSystemLog('INFO', 'PaperEngine', `Flattened ${closed.length} open paper position(s)`, `Net realized P&L: ${totalRealizedPnl >= 0 ? '+' : ''}$${totalRealizedPnl.toFixed(2)}`);

    const postAcct = getPaperAccountSummary();
    this.broadcaster('market:update', { account: postAcct });
    this.broadcaster('bot:state', this.getState());

    return { ok: true, closedCount: closed.length, totalRealizedPnl, closed, state: this.getState() };
  }

  public async emergencyKillSwitch() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const now = new Date().toISOString();
    const cancelled = db.prepare(`UPDATE orders SET status = 'CANCELLED' WHERE account_id = 'paper_primary' AND status = 'PENDING'`).run();
    db.prepare(`UPDATE bot_state SET kill_switch_active = 1, status = 'STOPPED', current_activity = 'EMERGENCY KILL SWITCH ACTIVATED — All pending orders cancelled', next_scan_at = NULL, updated_at = ? WHERE id = 'bot_primary'`).run(now);

    db.prepare(`INSERT INTO risk_events (id, severity, rule_name, symbol, action_taken, details, created_at) VALUES (?, 'CRITICAL', 'EMERGENCY_KILL_SWITCH', NULL, 'HALTED_BOT_AND_CANCELLED_ORDERS', ?, ?)`)
      .run(randomUUID(), `Kill switch triggered. ${cancelled.changes} pending orders cancelled.`, now);

    addSystemLog('WARN', 'BotEngine', 'Emergency Kill Switch activated', `${cancelled.changes} pending orders cancelled`);
    addAuditLog('user', 'EMERGENCY_KILL_SWITCH', 'bot_primary', `Cancelled ${cancelled.changes} pending orders`);

    await dispatchNotification({
      severity: 'error',
      title: 'Emergency Kill Switch Activated',
      message: `Bot halted immediately and ${cancelled.changes} pending paper orders were cancelled.`,
      sendTelegram: true,
      sendEmailWebhook: true,
    });

    this.onKillSwitchHook?.();
    this.broadcaster('bot:state', this.getState());
    return this.getState();
  }

  public async runCycle() {
    const curState = db.prepare(`SELECT * FROM bot_state WHERE id = 'bot_primary'`).get() as any;
    if (this.isCycleRunning || curState?.kill_switch_active) return;
    this.isCycleRunning = true;
    const runId = randomUUID();
    const startedAt = new Date().toISOString();

    let scannedCount = 0;
    let signalsCount = 0;
    let ordersPlaced = 0;
    let vetoedCount = 0;
    let exitsCount = 0;
    const diag = {
      vetoedRisk: 0,
      vetoedAi: 0,
      vetoedRegime: 0,
      vetoedDrift: 0,
      vetoedMeta: 0,
      skippedBudget: 0,
      skippedSystem: 0,
      rejectedExec: 0,
      dailyCapReached: false,
      reasons: [] as string[],
    };
    const pushDiagReason = (r: string) => {
      if (r && diag.reasons.length < 5 && !diag.reasons.includes(r)) {
        diag.reasons.push(r);
      }
    };

    try {
      this.lastCycleError = null;
      const tradingCfg = getSetting<Record<string, any>>('trading', { feeBps: 5, slippageBps: 5, paperAutoExecute: true });
      const riskCfg = getSetting<Record<string, any>>('risk', {});
      const styleCfg = getBotStyleConfig();
      const activeStyle = styleCfg.activeStyle;
      const styleParams = styleCfg.styles[activeStyle];
      const styleLabel = STYLE_PRESETS[activeStyle].label;
      const intervalSec = Math.max(10, Number(styleParams.scanIntervalSec || 45));

      marketData.advanceDemoTick();
      this.setState('SCANNING', `[${styleLabel}] Scanning universe & indicators ($${styleCfg.capitalBudgetUsd.toLocaleString()} cap)...`);

      const openPositionsPre = db.prepare(`SELECT symbol FROM positions WHERE account_id = 'paper_primary'`).all() as Array<{ symbol: string }>;
      const priorityExtras = ['SPY', 'BTC-USD', ...openPositionsPre.map((p) => p.symbol)];
      const { scanResult: scanRes, externalBars: scanExternalBars } = await marketData.scanMarketWithBars({}, priorityExtras);
      scannedCount = scanRes.totalScanned || 0;
      const priceMap = new Map<string, any>();
      for (const item of scanRes.items || []) {
        priceMap.set(item.symbol, item);
      }

      // 1. Update live mark-to-market prices on open paper positions
      const openPositions = db.prepare(`SELECT * FROM positions WHERE account_id = 'paper_primary'`).all() as any[];
      const markNow = new Date().toISOString();
      for (const pos of openPositions) {
        const latest = priceMap.get(pos.symbol);
        if (latest && Number.isFinite(Number(latest.lastPrice)) && Number(latest.lastPrice) > 0) {
          db.prepare(`UPDATE positions SET current_price = ?, updated_at = ? WHERE id = ?`)
            .run(latest.lastPrice, markNow, pos.id);
        }
      }

      // 2. Manage trailing stops, TP/SL, max-hold time-stops, and EOD flatten
      if (openPositions.length > 0) {
        this.setState('MANAGING_POSITION', `[${styleLabel}] Checking ${openPositions.length} open position(s) for TP/SL/Trail/Timeout...`);
      }
      const refreshedPositions = db.prepare(`SELECT * FROM positions WHERE account_id = 'paper_primary'`).all() as any[];
      for (const pos of refreshedPositions) {
        const evalExit = evaluatePositionExit({ pos, styleParams });

        // Persist updated high-water mark & ratcheted trailing stop
        if (evalExit.newHighWater !== pos.high_water_price || evalExit.stopRatcheted) {
          db.prepare(`UPDATE positions SET high_water_price = ?, stop_loss = ?, updated_at = ? WHERE id = ?`)
            .run(evalExit.newHighWater, evalExit.newStopLoss, new Date().toISOString(), pos.id);
          if (evalExit.stopRatcheted) {
            addSystemLog(
              'INFO',
              'BotEngine',
              `Ratcheted trailing stop on ${pos.symbol} -> $${evalExit.newStopLoss?.toFixed(2)}`,
              `High-water $${evalExit.newHighWater.toFixed(2)} · Entry $${Number(pos.avg_entry_price).toFixed(2)}`
            );
          }
        }

        if (evalExit.shouldExit && evalExit.exitReason && evalExit.exitCategory) {
          this.setState('EXITING', `[${styleLabel}] Closing ${pos.symbol}: ${evalExit.exitReason}`);
          const exitClientId = `bot_exit_${pos.symbol}_${Date.now()}_${randomUUID().slice(0, 6)}`;
          const scanItemForPos = priceMap.get(pos.symbol);
          const posHasLiveBars = Boolean(scanExternalBars?.[pos.symbol]?.length) || (scanItemForPos ? !scanItemForPos.isSimulated : false);
          const fill = executePaperOrderTx({
            clientOrderId: exitClientId,
            symbol: pos.symbol,
            side: 'SELL',
            orderType: 'MARKET',
            qty: pos.qty,
            marketPrice: pos.current_price,
            strategyId: pos.strategy_id,
            strategyName: pos.strategy_name,
            source: 'bot_exit',
            reasoning: evalExit.exitReason,
            feeBps: tradingCfg.feeBps,
            slippageBps: tradingCfg.slippageBps,
            tradingStyle: pos.trading_style || activeStyle,
            exitCategory: evalExit.exitCategory,
            dataSource: posHasLiveBars ? 'live_api' : 'demo_sim',
            signalPrice: pos.current_price,
          });
          if (!fill.duplicate) {
            ordersPlaced++;
            exitsCount++;
            const closed = 'closedTrade' in fill ? fill.closedTrade : null;
            const pnlStr = closed ? ` · P&L ${closed.realizedPnl >= 0 ? '+' : ''}$${closed.realizedPnl.toFixed(2)} (${closed.pnlPct >= 0 ? '+' : ''}${closed.pnlPct}%)` : '';
            addSystemLog('INFO', 'PaperEngine', `Bot closed ${pos.symbol} [${evalExit.exitCategory}]`, `${evalExit.exitReason}${pnlStr}`);
            await dispatchNotification({
              severity: evalExit.exitCategory === 'TAKE_PROFIT' || evalExit.exitCategory === 'TRAILING_STOP' ? 'success' : 'warning',
              title: `Closed ${pos.symbol} (${evalExit.exitCategory.replace('_', ' ')})`,
              message: `${evalExit.exitReason}${pnlStr}`,
              symbol: pos.symbol,
            });
            if (closed) {
              this.maybeTriggerLearning(styleCfg, closed.id);
              if (closed.challengerId) {
                void recordChallengerTradeAndEvaluate({
                  tradeId: closed.id,
                  challengerId: closed.challengerId,
                  strategyId: closed.strategyId,
                  realizedPnl: closed.realizedPnl,
                }).catch(() => {});
              }
            }
          }
        }
      }

      // 3. Evaluate enabled Python strategies + intraday candidates (routing active challengers at reduced size)
      this.setState('ANALYSING', `[${styleLabel}] Evaluating strategies & intraday setups...`);
      const activeChallengers = new Map<string, ChallengerRecord>();
      const strategies = db
        .prepare(`SELECT id, key, name, timeframe, parameters_json, risk_rules_json, enabled, drift_state, revalidation_required FROM strategies WHERE enabled = 1`)
        .all()
        .map((s: any) => {
          const ch = getActiveChallenger(s.id);
          if (ch) activeChallengers.set(s.id, ch);
          return {
            id: s.id,
            key: s.key,
            name: s.name,
            timeframe: s.timeframe,
            parameters: ch ? ch.candidateParams : JSON.parse(s.parameters_json),
            riskRules: JSON.parse(s.risk_rules_json),
            enabled: Boolean(s.enabled),
            driftState: s.drift_state || 'INSUFFICIENT_DATA',
            revalidationRequired: Boolean(s.revalidation_required),
          };
        });

      const activeAccount = getPaperAccountSummary();
      const openSymbols = activeAccount.positions.map((p: any) => p.symbol);
      const openSymbolSet = new Set<string>(openSymbols.map((s: string) => s.toUpperCase()));
      const pendingOrders = db.prepare(`SELECT * FROM orders WHERE account_id = 'paper_primary' AND status = 'PENDING'`).all() as any[];

      // Reuse live bars already fetched in scanMarketWithBars; load persisted DB bars for any extra top scan items
      let liveExternalBars = scanExternalBars;
      if (marketData.isLiveEnabled()) {
        const storedExtra = marketData.getStoredRealBarsBatch(
          Array.from(new Set(['SPY', 'BTC-USD', ...openSymbols, ...(scanRes.items || []).slice(0, 12).map((i: any) => i.symbol)])),
          '1D',
          300
        );
        const mergedBars: Record<string, any[]> = { ...storedExtra, ...(scanExternalBars || {}) };
        if (Object.keys(mergedBars).length > 0) {
          liveExternalBars = mergedBars;
        }
      }

      const evalRes = await pythonEngine.call<{ signals: any[] }>('evaluate_strategies', {
        strategies,
        symbols: Array.from(new Set([...openSymbols, ...(scanRes.items || []).slice(0, 20).map((i: any) => i.symbol)])),
        openSymbols,
        externalBars: liveExternalBars,
        tickOffset: marketData.advanceDemoTick() * 0.25,
      });

      const avoidSet = new Set(styleParams.avoidSymbols.map((s) => s.toUpperCase()));
      const preferSet = new Set(styleParams.preferredSymbols.map((s) => s.toUpperCase()));

      // Normalize Python confidence (0-1 -> 0-100) across all styles and calibrate BUY TP/SL for Scalping/Day Trading
      const strategySignals = (evalRes.signals || [])
        .filter((s: any) => !(s.action === 'BUY' && avoidSet.has(String(s.symbol || '').toUpperCase())))
        .map((s: any) => {
          const rawConf = Number(s.confidence ?? 0.6);
          const normConf = rawConf > 0 && rawConf <= 1 ? Math.round(rawConf * 100) : Math.round(rawConf);
          const prefBoost = preferSet.has(String(s.symbol || '').toUpperCase()) ? 6 : 0;
          const isSim = s.isSimulated !== undefined ? Boolean(s.isSimulated) : !Boolean(liveExternalBars?.[s.symbol]?.length);
          const baseConf = Math.min(95, Math.max(40, normConf + prefBoost));

          if (s.action === 'BUY' && (activeStyle === 'SCALPING' || activeStyle === 'DAY_TRADING')) {
            const px = Number(s.price || 0);
            return {
              ...s,
              confidence: baseConf,
              isSimulated: isSim,
              dataSource: isSim ? 'demo_sim' : 'live_api',
              stopLoss: Number((px * (1 - styleParams.stopLossPct / 100)).toFixed(4)),
              takeProfit: Number((px * (1 + styleParams.takeProfitPct / 100)).toFixed(4)),
              reason: `${s.reason} [${styleLabel} TP +${styleParams.takeProfitPct}% / SL -${styleParams.stopLossPct}% / max ${styleParams.maxHoldMinutes}m]`,
            };
          }
          return {
            ...s,
            confidence: baseConf,
            isSimulated: isSim,
            dataSource: isSim ? 'demo_sim' : 'live_api',
          };
        });

      const existingSigSymbols = new Set<string>(strategySignals.map((s: any) => String(s.symbol || '').toUpperCase()));
      const intradaySignals = buildIntradayCandidates({
        scanItems: scanRes.items || [],
        openSymbols: openSymbolSet,
        existingSignalSymbols: existingSigSymbols,
        style: activeStyle,
        styleParams,
      });

      const signals = [...strategySignals, ...intradaySignals].sort((a: any, b: any) => {
        // Prioritize actionable SELL exits first, then live-data signals / confidence
        if (a.action !== b.action) return a.action === 'SELL' ? -1 : 1;
        return Number(b.confidence || 0) - Number(a.confidence || 0);
      });
      signalsCount = signals.length;

      // 4. Evaluate Market Regime (SPY equities/ETF benchmark & BTC-USD crypto benchmark)
      const [eqRegime, cryptoRegime] = await Promise.all([
        pythonEngine.call('detect_regime', { symbol: 'SPY', timeframe: '1D', externalBars: liveExternalBars }),
        pythonEngine.call('detect_regime', { symbol: 'BTC-USD', timeframe: '1D', externalBars: liveExternalBars }),
      ]);
      const insRegime = db.prepare(`
        INSERT INTO market_regimes (
          id, symbol, timeframe, regime, confidence, trend_strength, volatility_class, risk_environment,
          risk_multiplier, suitable_strategies_json, unsuitable_strategies_json, reasons_json, metrics_json,
          config_version, is_simulated, computed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const regNow = new Date().toISOString();
      for (const r of [eqRegime, cryptoRegime]) {
        if (!r?.regime) continue;
        insRegime.run(
          randomUUID(),
          r.symbol,
          r.timeframe,
          r.regime,
          r.confidence,
          r.trendStrength,
          r.volatilityClass,
          r.riskEnvironment,
          r.riskMultiplier,
          JSON.stringify(r.suitableStrategies || []),
          JSON.stringify(r.unsuitableStrategies || []),
          JSON.stringify(r.reasons || []),
          JSON.stringify(r.metrics || {}),
          r.version || 'regime_v2.0',
          r.isSimulated ? 1 : 0,
          regNow
        );
      }

      // 5. Today's loss streak & active style cooldown (reset streak cleanly at new UTC day)
      const todayKey = new Date().toISOString().slice(0, 10);
      const todayLastTrades = db
        .prepare(`SELECT pnl, exit_date FROM trades WHERE account_id = 'paper_primary' AND substr(exit_date, 1, 10) = ? ORDER BY exit_date DESC LIMIT 8`)
        .all(todayKey) as any[];
      let consecutiveLosses = 0;
      for (const tr of todayLastTrades) {
        if (tr.pnl < 0) consecutiveLosses++;
        else break;
      }
      const lastLossTime = todayLastTrades[0] && todayLastTrades[0].pnl < 0 ? new Date(todayLastTrades[0].exit_date).getTime() : 0;
      const cooldownMins = Number(styleParams.cooldownMinutesAfterLoss ?? riskCfg.cooldownMinutesAfterLoss ?? 5);
      const inCooldown = cooldownMins > 0 && lastLossTime > 0 && Date.now() - lastLossTime < cooldownMins * 60000;

      const stratKeyById = new Map<string, string>(strategies.map((s) => [s.id, s.key]));
      const stratMetaById = new Map<string, any>(strategies.map((s) => [s.id, s]));

      let entriesPlacedThisCycle = 0;
      const dailyPerfStart = getDailyBudgetPerformance(styleCfg.capitalBudgetUsd);
      let entriesToday = dailyPerfStart.today.botEntriesToday;

      // 6. Process top candidate signals (try up to 18 ranked candidates so early vetoes don't block valid trades)
      let excessLogged = 0;
      for (const sig of signals.slice(0, 18)) {
        const isCrypto = sig.assetClass === 'crypto' || String(sig.symbol || '').includes('-USD');
        const stratObj = stratMetaById.get(sig.strategyId);
        const sigRegime = isCrypto ? cryptoRegime : eqRegime;
        const regimeLabel = sigRegime?.regime || 'UNKNOWN';
        const sigIsSimulated = sig.isSimulated !== undefined ? Boolean(sig.isSimulated) : !Boolean(liveExternalBars?.[sig.symbol]?.length);
        const sigDataSource: 'live_api' | 'demo_sim' =
          !sigIsSimulated && Boolean(liveExternalBars?.[sig.symbol]?.length) ? 'live_api' : 'demo_sim';
        const sigFeatures = await extractSignalFeatures({
          symbol: sig.symbol,
          timeframe: stratObj?.timeframe || '1D',
          sector: sig.sector,
          bars: liveExternalBars?.[sig.symbol],
          benchmarkBars: liveExternalBars?.SPY,
          fallbackIndicators: sig.indicators,
        });
        const metaPred =
          sig.action === 'BUY'
            ? await evaluateSignalWithMetaModel({
                features: sigFeatures,
                entryPrice: sig.price,
                stopLoss: sig.stopLoss,
                takeProfit: sig.takeProfit,
                dataSource: sigDataSource,
              })
            : null;

        if (sig.action === 'BUY' && entriesPlacedThisCycle >= styleParams.maxOrdersPerCycle) {
          recordSignalDatasetEntry({
            symbol: sig.symbol,
            timeframe: stratObj?.timeframe || '1D',
            strategyId: sig.strategyId,
            strategyName: sig.strategyName,
            action: sig.action,
            regime: regimeLabel,
            sector: sig.sector,
            assetClass: sig.assetClass,
            dataSource: sigDataSource,
            entryPrice: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            features: sigFeatures,
            riskDecision: 'SKIPPED',
            riskApproved: false,
            riskNotes: 'Max orders per cycle reached',
            metaPrediction: metaPred,
            finalActionStatus: 'SKIPPED',
          });
          excessLogged++;
          if (excessLogged >= 2) break;
          continue;
        }

        if (sig.action === 'BUY' && entriesToday >= styleParams.maxTradesPerDay) {
          diag.dailyCapReached = true;
          pushDiagReason(`Daily trade limit reached (${entriesToday}/${styleParams.maxTradesPerDay})`);
          recordSignalDatasetEntry({
            symbol: sig.symbol,
            timeframe: stratObj?.timeframe || '1D',
            strategyId: sig.strategyId,
            strategyName: sig.strategyName,
            action: sig.action,
            regime: regimeLabel,
            sector: sig.sector,
            assetClass: sig.assetClass,
            dataSource: sigDataSource,
            entryPrice: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            features: sigFeatures,
            riskDecision: 'SKIPPED',
            riskApproved: false,
            riskNotes: `Daily trade cap reached (${entriesToday}/${styleParams.maxTradesPerDay})`,
            metaPrediction: metaPred,
            finalActionStatus: 'SKIPPED',
          });
          addSystemLog(
            'INFO',
            'BotEngine',
            `Daily trade cap reached (${entriesToday}/${styleParams.maxTradesPerDay}) in ${styleLabel} mode`,
            'Monitoring open positions only until next UTC session.'
          );
          break;
        }

        // Skip if US equity EOD flatten window is active in intraday mode
        if (sig.action === 'BUY' && styleParams.flattenEndOfDay && !isCrypto && isUsEquityEodWindow(new Date())) {
          pushDiagReason('US equity EOD flatten window active');
          recordSignalDatasetEntry({
            symbol: sig.symbol,
            timeframe: stratObj?.timeframe || '1D',
            strategyId: sig.strategyId,
            strategyName: sig.strategyName,
            action: sig.action,
            regime: regimeLabel,
            sector: sig.sector,
            assetClass: sig.assetClass,
            dataSource: sigDataSource,
            entryPrice: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            features: sigFeatures,
            riskDecision: 'SKIPPED',
            riskApproved: false,
            riskNotes: 'EOD equity flatten window active',
            metaPrediction: metaPred,
            finalActionStatus: 'SKIPPED',
          });
          continue;
        }

        // Skip if already a pending order for symbol
        if (pendingOrders.some((o) => o.symbol === sig.symbol)) {
          recordSignalDatasetEntry({
            symbol: sig.symbol,
            timeframe: stratObj?.timeframe || '1D',
            strategyId: sig.strategyId,
            strategyName: sig.strategyName,
            action: sig.action,
            regime: regimeLabel,
            sector: sig.sector,
            assetClass: sig.assetClass,
            dataSource: sigDataSource,
            entryPrice: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            features: sigFeatures,
            riskDecision: 'SKIPPED',
            riskApproved: false,
            riskNotes: 'Pending order already exists for symbol',
            metaPrediction: metaPred,
            finalActionStatus: 'SKIPPED',
          });
          continue;
        }

        this.setState('SIGNAL_GENERATED', `[${styleLabel}] ${sig.action} candidate ${sig.symbol} via ${sig.strategyName}`, {
          currentStrategy: sig.strategyName,
        });

        if (sig.action === 'BUY' && stratObj && (stratObj.revalidationRequired || stratObj.driftState === 'SUSPENDED' || stratObj.driftState === 'DEGRADED')) {
          vetoedCount++;
          diag.vetoedDrift++;
          pushDiagReason(`DriftGuard blocked ${sig.strategyName} (${stratObj.driftState})`);
          recordSignalDatasetEntry({
            symbol: sig.symbol,
            timeframe: stratObj?.timeframe || '1D',
            strategyId: sig.strategyId,
            strategyName: sig.strategyName,
            action: sig.action,
            regime: regimeLabel,
            sector: sig.sector,
            assetClass: sig.assetClass,
            dataSource: sigDataSource,
            entryPrice: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            features: sigFeatures,
            riskDecision: 'VETOED',
            riskApproved: false,
            riskNotes: `DriftGuard blocked (${stratObj.driftState})`,
            metaPrediction: metaPred,
            finalActionStatus: 'VETOED_DRIFT',
          });
          addSystemLog(
            'WARN',
            'DriftGuard',
            `Blocked BUY ${sig.symbol} (${sig.strategyName})`,
            `Strategy state=${stratObj.driftState}; revalidation required before resuming entries.`
          );
          continue;
        }

        if (sig.action === 'BUY') {
          const isRiskOff = sigRegime?.riskEnvironment === 'RISK_OFF' || sigRegime?.regime === 'HIGH_VOLATILITY_BEAR';
          if (isRiskOff) {
            vetoedCount++;
            diag.vetoedRegime++;
            pushDiagReason(`Regime ${regimeLabel} is RISK_OFF for ${sig.symbol}`);
            recordSignalDatasetEntry({
              symbol: sig.symbol,
              timeframe: stratObj?.timeframe || '1D',
              strategyId: sig.strategyId,
              strategyName: sig.strategyName,
              action: sig.action,
              regime: regimeLabel,
              sector: sig.sector,
              assetClass: sig.assetClass,
              dataSource: sigDataSource,
              entryPrice: sig.price,
              stopLoss: sig.stopLoss,
              takeProfit: sig.takeProfit,
              features: sigFeatures,
              riskDecision: 'VETOED',
              riskApproved: false,
              riskNotes: `Regime RISK_OFF (${regimeLabel})`,
              metaPrediction: metaPred,
              finalActionStatus: 'VETOED_REGIME',
            });
            addSystemLog(
              'INFO',
              'BotEngine',
              `Regime filter blocked BUY ${sig.symbol} (${sigRegime?.regime})`,
              `Risk environment is ${sigRegime?.riskEnvironment}`
            );
            continue;
          }
          // For LONG_HOLDING, strictly enforce Python strategy unsuitable list; for SCALPING/DAY_TRADING allow quick setups in non-RISK_OFF regimes
          if (activeStyle === 'LONG_HOLDING') {
            const sKey = stratKeyById.get(sig.strategyId) || '';
            const unsuitableList: string[] = sigRegime?.unsuitableStrategies || [];
            if (sKey && unsuitableList.includes(sKey)) {
              vetoedCount++;
              diag.vetoedRegime++;
              pushDiagReason(`Regime ${regimeLabel} unsuitable for ${sig.strategyName}`);
              recordSignalDatasetEntry({
                symbol: sig.symbol,
                timeframe: stratObj?.timeframe || '1D',
                strategyId: sig.strategyId,
                strategyName: sig.strategyName,
                action: sig.action,
                regime: regimeLabel,
                sector: sig.sector,
                assetClass: sig.assetClass,
                dataSource: sigDataSource,
                entryPrice: sig.price,
                stopLoss: sig.stopLoss,
                takeProfit: sig.takeProfit,
                features: sigFeatures,
                riskDecision: 'VETOED',
                riskApproved: false,
                riskNotes: `Regime unsuitable for strategy (${regimeLabel})`,
                metaPrediction: metaPred,
                finalActionStatus: 'VETOED_REGIME',
              });
              addSystemLog(
                'INFO',
                'BotEngine',
                `Regime filter skipped BUY ${sig.symbol} (${sig.strategyName})`,
                `Current ${sigRegime.symbol} regime=${sigRegime.regime} (${sigRegime.riskEnvironment})`
              );
              continue;
            }
          }
        }

        // ACTIVE Meta-Model threshold filter (shadow mode logs predictions without blocking baseline)
        if (sig.action === 'BUY' && metaPred?.mode === 'ACTIVE' && metaPred.shouldFilterOut) {
          vetoedCount++;
          diag.vetoedMeta++;
          pushDiagReason(`Meta-model filtered ${sig.symbol} (P=${((metaPred.calibratedProb || 0) * 100).toFixed(0)}%)`);
          recordSignalDatasetEntry({
            symbol: sig.symbol,
            timeframe: stratObj?.timeframe || '1D',
            strategyId: sig.strategyId,
            strategyName: sig.strategyName,
            action: sig.action,
            regime: regimeLabel,
            sector: sig.sector,
            assetClass: sig.assetClass,
            dataSource: sigDataSource,
            entryPrice: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            features: sigFeatures,
            riskDecision: 'SKIPPED',
            riskApproved: false,
            riskNotes: `Meta-model v${metaPred.modelVersion} filtered P(win)=${metaPred.calibratedProb} < ${metaPred.threshold}`,
            metaPrediction: metaPred,
            finalActionStatus: 'VETOED_META',
          });
          addSystemLog(
            'INFO',
            'MetaModel',
            `Filtered BUY ${sig.symbol} via meta-model v${metaPred.modelVersion}`,
            `Calibrated P(win)=${((metaPred.calibratedProb || 0) * 100).toFixed(1)}% below threshold ${((metaPred.threshold || 0.55) * 100).toFixed(1)}%`
          );
          continue;
        }

        const freshAccount = getPaperAccountSummary();
        const existingPos = freshAccount.positions.find((p: any) => p.symbol === sig.symbol);

        // Enforce strict $2,000 USD capital budget cap & concurrent slots for BUYs
        let targetQty = 0;
        let slotBudgetUsd = 0;
        if (sig.action === 'BUY') {
          if (existingPos) {
            recordSignalDatasetEntry({
              symbol: sig.symbol,
              timeframe: stratObj?.timeframe || '1D',
              strategyId: sig.strategyId,
              strategyName: sig.strategyName,
              action: sig.action,
              regime: regimeLabel,
              sector: sig.sector,
              assetClass: sig.assetClass,
              dataSource: sigDataSource,
              entryPrice: sig.price,
              stopLoss: sig.stopLoss,
              takeProfit: sig.takeProfit,
              features: sigFeatures,
              riskDecision: 'SKIPPED',
              riskApproved: false,
              riskNotes: 'Position already open for symbol',
              metaPrediction: metaPred,
              finalActionStatus: 'SKIPPED',
            });
            continue; // Avoid stacking duplicate intraday lots on the same symbol
          }
          const deployedUsd = freshAccount.positions.reduce((a: number, p: any) => a + Math.max(0, Number(p.marketValue || 0)), 0);
          const alloc = computeSlotBudgetUsd({
            styleConfig: styleCfg,
            deployedUsd,
            openPositionsCount: freshAccount.positions.length,
            cashBalance: freshAccount.cashBalance,
          });
          if (alloc.slotBudgetUsd < MIN_SLOT_BUDGET_USD) {
            diag.skippedBudget++;
            pushDiagReason(alloc.reason || 'Active capital budget full');
            recordSignalDatasetEntry({
              symbol: sig.symbol,
              timeframe: stratObj?.timeframe || '1D',
              strategyId: sig.strategyId,
              strategyName: sig.strategyName,
              action: sig.action,
              regime: regimeLabel,
              sector: sig.sector,
              assetClass: sig.assetClass,
              dataSource: sigDataSource,
              entryPrice: sig.price,
              stopLoss: sig.stopLoss,
              takeProfit: sig.takeProfit,
              features: sigFeatures,
              riskDecision: 'SKIPPED',
              riskApproved: false,
              riskNotes: alloc.reason || 'Budget fully deployed',
              metaPrediction: metaPred,
              finalActionStatus: 'SKIPPED_BUDGET',
            });
            addSystemLog('INFO', 'BotEngine', `Budget gate paused new BUY ${sig.symbol}`, alloc.reason || 'Budget fully deployed');
            continue;
          }
          const sigChallenger = activeChallengers.get(sig.strategyId) || null;
          const challengerScale = sigChallenger ? Math.max(0.25, Math.min(0.75, sigChallenger.sizeMultiplier)) : 1.0;
          const kellyScale = metaPred?.mode === 'ACTIVE' ? Math.max(0.25, Math.min(1.0, metaPred.slotSizeMultiplier)) : 1.0;
          slotBudgetUsd = Number((alloc.slotBudgetUsd * kellyScale * challengerScale).toFixed(2));
          const minOrderUsd = sigChallenger ? MIN_SLOT_BUDGET_USD * 0.5 : MIN_SLOT_BUDGET_USD;
          if (slotBudgetUsd < minOrderUsd) {
            slotBudgetUsd = Math.min(alloc.slotBudgetUsd, minOrderUsd);
          }
          targetQty = Number((slotBudgetUsd / Number(sig.price)).toFixed(4));
          if (targetQty <= 0) continue;
        } else if (existingPos) {
          targetQty = existingPos.qty;
        } else {
          continue;
        }

        this.setState('RISK_CHECK', `[${styleLabel}] Python risk veto check for ${sig.symbol} ($${slotBudgetUsd.toFixed(0)} slot)...`);

        const catalystCheck = sig.action === 'BUY' ? checkUpcomingCatalysts(sig.symbol, 24) : { highImpactRisk: false, events: [] };
        const catalystMult = catalystCheck.highImpactRisk ? 0.5 : 1.0;
        if (catalystCheck.highImpactRisk) {
          targetQty = Number((targetQty * catalystMult).toFixed(4));
          slotBudgetUsd = Number((targetQty * Number(sig.price)).toFixed(2));
          addSystemLog(
            'INFO',
            'CatalystGuard',
            `Pre-event risk window active for ${sig.symbol}`,
            `Scaling slot 0.5x to $${slotBudgetUsd.toFixed(0)} due to ${catalystCheck.events.map((e: any) => e.title).join(', ')}`
          );
        }

        const driftRiskMult = stratObj?.driftState === 'WARNING' ? 0.5 : 1.0;
        const regimeIsLive = Boolean(sigRegime && !sigRegime.isSimulated && marketData.isLiveEnabled());
        const regimeRiskMult = sig.action === 'BUY' && regimeIsLive && sigRegime?.riskMultiplier ? sigRegime.riskMultiplier : 1.0;
        const combinedMult = Math.min(1.0, driftRiskMult * regimeRiskMult * catalystMult);
        const regimeAdjRiskCfg =
          sig.action === 'BUY' && combinedMult < 1.0
            ? {
                ...riskCfg,
                maxRiskPerTradePct: Number((Number(riskCfg.maxRiskPerTradePct || 0.5) * combinedMult).toFixed(3)),
              }
            : riskCfg;

        let candidateMaxCorrelation = 0;
        if (sig.action === 'BUY' && freshAccount.positions.length > 0) {
          try {
            const portIntel = await pythonEngine.call('portfolio_intelligence', {
              account: { totalEquity: freshAccount.totalEquity, cashBalance: freshAccount.cashBalance },
              positions: freshAccount.positions,
              riskConfig: regimeAdjRiskCfg,
              candidateSymbol: sig.symbol,
              externalBars: liveExternalBars,
            });
            const row = portIntel.correlationMatrix60D?.[sig.symbol] || {};
            for (const p of freshAccount.positions) {
              if (p.symbol !== sig.symbol) {
                candidateMaxCorrelation = Math.max(candidateMaxCorrelation, Math.abs(Number(row[p.symbol] || 0)));
              }
            }
          } catch {
            // Non-blocking fallback
          }
        }

        const riskCheck = await pythonEngine.call('risk_check', {
          order: {
            symbol: sig.symbol,
            side: sig.action,
            qty: targetQty,
            allowFractional: true,
            price: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            atrPct: sig.atrPct,
          },
          account: {
            totalEquity: freshAccount.totalEquity,
            cashBalance: freshAccount.cashBalance,
            dailyPnl: freshAccount.dailyPnl,
            peakEquity: freshAccount.peakEquity,
          },
          positions: freshAccount.positions,
          pendingOrders,
          riskConfig: regimeAdjRiskCfg,
          assetMeta: { sector: sig.sector, assetClass: sig.assetClass, atrPct: sig.atrPct },
          recentState: { consecutiveLosses, inCooldown, candidateMaxCorrelation },
        });

        // Double-clamp so order NEVER exceeds EITHER the Python Risk Engine OR the $2,000 USD budget slot
        const cappedQty =
          sig.action === 'BUY'
            ? Number(Math.min(Number(riskCheck.adjustedQty || 0), targetQty).toFixed(4))
            : Number(riskCheck.adjustedQty || 0);

        const sigId = randomUUID();
        const activeChallengerForSig = sig.action === 'BUY' ? activeChallengers.get(sig.strategyId) || null : null;
        const riskNotesText = (riskCheck.violations || []).concat(riskCheck.warnings || []).join(' | ');
        db.prepare(`
          INSERT INTO signals (id, symbol, strategy_id, strategy_name, action, confidence, price, stop_loss, take_profit, reasoning, risk_approved, risk_notes, data_source, challenger_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          sigId,
          sig.symbol,
          sig.strategyId,
          sig.strategyName,
          sig.action,
          sig.confidence,
          sig.price,
          sig.stopLoss,
          sig.takeProfit,
          sig.reason,
          riskCheck.approved ? 1 : 0,
          riskNotesText,
          sigDataSource,
          activeChallengerForSig?.id || null,
          new Date().toISOString()
        );

        if (!riskCheck.approved) {
          vetoedCount++;
          diag.vetoedRisk++;
          const detail = (riskCheck.violations || []).join('; ');
          pushDiagReason(detail || `Risk engine vetoed ${sig.symbol}`);
          recordSignalDatasetEntry({
            signalId: sigId,
            symbol: sig.symbol,
            timeframe: stratObj?.timeframe || '1D',
            strategyId: sig.strategyId,
            strategyName: sig.strategyName,
            action: sig.action,
            regime: regimeLabel,
            sector: sig.sector,
            assetClass: sig.assetClass,
            dataSource: sigDataSource,
            entryPrice: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            features: sigFeatures,
            riskDecision: 'VETOED',
            riskApproved: false,
            riskNotes: detail,
            metaPrediction: metaPred,
            finalActionStatus: 'VETOED_RISK',
          });
          db.prepare(`INSERT INTO risk_events (id, severity, rule_name, symbol, action_taken, details, created_at) VALUES (?, 'WARNING', 'PRE_TRADE_VETO', ?, 'ORDER_REJECTED', ?, ?)`)
            .run(randomUUID(), sig.symbol, detail, new Date().toISOString());
          addSystemLog('WARN', 'RiskEngine', `Vetoed ${sig.action} ${sig.symbol}`, detail);
          continue;
        }

        if (!tradingCfg.paperAutoExecute || cappedQty <= 0) {
          pushDiagReason(!tradingCfg.paperAutoExecute ? 'Paper auto-execute disabled in settings' : `Risk-capped qty is 0 for ${sig.symbol}`);
          recordSignalDatasetEntry({
            signalId: sigId,
            symbol: sig.symbol,
            timeframe: stratObj?.timeframe || '1D',
            strategyId: sig.strategyId,
            strategyName: sig.strategyName,
            action: sig.action,
            regime: regimeLabel,
            sector: sig.sector,
            assetClass: sig.assetClass,
            dataSource: sigDataSource,
            entryPrice: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            features: sigFeatures,
            riskDecision: 'APPROVED',
            riskApproved: true,
            riskNotes: riskNotesText || 'Auto-execute disabled or cappedQty=0',
            metaPrediction: metaPred,
            finalActionStatus: 'SKIPPED',
          });
          continue;
        }

        const ctrl = getSystemControlState();
        if (sig.action === 'BUY' && (ctrl.newEntriesBlocked || ctrl.responseLevel === 'HARD_STOP')) {
          vetoedCount++;
          diag.skippedSystem++;
          pushDiagReason(`System control (${ctrl.responseLevel}): ${ctrl.blockReason || 'New entries paused'}`);
          recordSignalDatasetEntry({
            signalId: sigId,
            symbol: sig.symbol,
            timeframe: stratObj?.timeframe || '1D',
            strategyId: sig.strategyId,
            strategyName: sig.strategyName,
            action: sig.action,
            regime: regimeLabel,
            sector: sig.sector,
            assetClass: sig.assetClass,
            dataSource: sigDataSource,
            entryPrice: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            features: sigFeatures,
            riskDecision: 'VETOED',
            riskApproved: false,
            riskNotes: `System state ${ctrl.responseLevel}`,
            metaPrediction: metaPred,
            finalActionStatus: 'SKIPPED_SYSTEM',
          });
          addSystemLog(
            'WARN',
            'RiskEngine',
            `Blocked new BUY ${sig.symbol} due to system state ${ctrl.responseLevel}`,
            ctrl.blockReason || 'New entries blocked'
          );
          continue;
        }

        // Gemini 4 Flash Pre-Trade Brain Gate (style-aware + uses active learned lessons)
        let aiReviewedQty = cappedQty;
        let aiNote = '';
        let aiVerdictTag: 'APPROVE' | 'CAUTION' | 'VETO' | 'UNAVAILABLE' | 'NOT_RUN' = 'NOT_RUN';
        let aiConfTag: number | null = null;
        if (sig.action === 'BUY') {
          const headlineRows = db
            .prepare(`SELECT headline FROM news_articles WHERE symbols_json LIKE ? OR published_at IS NOT NULL ORDER BY published_at DESC LIMIT 3`)
            .all(`%${sig.symbol}%`) as Array<{ headline: string }>;
          const livePerf = getDailyBudgetPerformance(styleCfg.capitalBudgetUsd);
          const metaAcc = getRecentMetaAccuracy(metaPred?.modelVersion ?? null);
          const aiReview = await aiBrain.evaluateSignal({
            symbol: sig.symbol,
            action: sig.action,
            strategyId: sig.strategyId,
            strategyName: sig.strategyName,
            price: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            confidence: sig.confidence,
            reason: sig.reason,
            atrPct: sig.atrPct,
            sector: sig.sector,
            assetClass: sig.assetClass,
            tradingStyle: activeStyle,
            allocatedUsd: Number((cappedQty * Number(sig.price)).toFixed(2)),
            budgetUsd: styleCfg.capitalBudgetUsd,
            todayStats: {
              closedTrades: livePerf.today.closedTrades,
              botEntriesToday: livePerf.today.botEntriesToday,
              maxTradesPerDay: livePerf.today.maxTradesPerDay,
              netPnl: livePerf.today.netPnl,
              roiOnBudgetPct: livePerf.today.roiOnBudgetPct,
              winRatePct: livePerf.today.winRatePct,
            },
            regime: sigRegime
              ? { regime: sigRegime.regime, confidence: sigRegime.confidence, riskEnvironment: sigRegime.riskEnvironment }
              : undefined,
            catalystTitles: (catalystCheck.events || []).map((e: any) => e.title),
            metaContext: metaPred
              ? {
                  mode: metaPred.mode,
                  modelVersion: metaPred.modelVersion,
                  calibratedProb: metaPred.calibratedProb,
                  rawProb: metaPred.rawProb,
                  threshold: metaPred.threshold,
                  decision: metaPred.decision,
                  recentLiveAccuracyPct: metaPred.recentLiveAccuracyPct ?? metaAcc.accuracyPct,
                  recentLiveSampleCount: metaAcc.sampleCount,
                }
              : undefined,
            accountSummary: {
              totalEquity: freshAccount.totalEquity,
              cashBalance: freshAccount.cashBalance,
              drawdownPct: freshAccount.drawdownPct,
              openPositions: freshAccount.positions.length,
            },
            recentHeadlines: headlineRows.map((h) => h.headline),
          });
          aiVerdictTag = aiReview.riskFlags?.includes('AI_REVIEW_UNAVAILABLE') ? 'UNAVAILABLE' : aiReview.verdict;
          aiConfTag = aiReview.confidencePct;
          const clampedAiMult = Math.max(0, Math.min(1, Number(aiReview.sizeMultiplier ?? 1)));
          if (aiReview.used || aiReview.verdict === 'VETO' || clampedAiMult < 1) {
            aiNote = ` | Gemini ${aiReview.verdict} (${aiReview.confidencePct}%): ${aiReview.thesis}`;
            const shortAi = `AI ${aiReview.verdict} (${aiReview.confidencePct}%): ${aiReview.thesis}`;
            db.prepare(`UPDATE signals SET risk_notes = CASE WHEN risk_notes = '' THEN ? ELSE risk_notes || ' | ' || ? END WHERE id = ?`)
              .run(shortAi, shortAi, sigId);

            if (aiReview.verdict === 'VETO' || clampedAiMult <= 0) {
              vetoedCount++;
              diag.vetoedAi++;
              pushDiagReason(`Gemini VETO on ${sig.symbol}: ${aiReview.thesis}`);
              recordSignalDatasetEntry({
                signalId: sigId,
                symbol: sig.symbol,
                timeframe: stratObj?.timeframe || '1D',
                strategyId: sig.strategyId,
                strategyName: sig.strategyName,
                action: sig.action,
                regime: regimeLabel,
                sector: sig.sector,
                assetClass: sig.assetClass,
                dataSource: sigDataSource,
                entryPrice: sig.price,
                stopLoss: sig.stopLoss,
                takeProfit: sig.takeProfit,
                features: sigFeatures,
                riskDecision: 'APPROVED',
                riskApproved: true,
                riskNotes: riskNotesText,
                aiVerdict: aiVerdictTag,
                aiConfidencePct: aiConfTag,
                metaPrediction: metaPred,
                finalActionStatus: 'VETOED_AI',
              });
              db.prepare(`UPDATE signals SET risk_approved = 0 WHERE id = ?`).run(sigId);
              addSystemLog('WARN', 'AIBrain', `Vetoed BUY ${sig.symbol} (${aiReview.confidencePct}% conf)`, aiReview.thesis);
              continue;
            }
            if (clampedAiMult < 1) {
              aiReviewedQty = Math.min(cappedQty, Number((cappedQty * clampedAiMult).toFixed(4)));
              if (aiReviewedQty * Number(sig.price) < MIN_SLOT_BUDGET_USD * 0.5) {
                recordSignalDatasetEntry({
                  signalId: sigId,
                  symbol: sig.symbol,
                  timeframe: stratObj?.timeframe || '1D',
                  strategyId: sig.strategyId,
                  strategyName: sig.strategyName,
                  action: sig.action,
                  regime: regimeLabel,
                  sector: sig.sector,
                  assetClass: sig.assetClass,
                  dataSource: sigDataSource,
                  entryPrice: sig.price,
                  stopLoss: sig.stopLoss,
                  takeProfit: sig.takeProfit,
                  features: sigFeatures,
                  riskDecision: 'APPROVED',
                  riskApproved: true,
                  riskNotes: 'Post-AI scaled notional below minimum lot size',
                  aiVerdict: aiVerdictTag,
                  aiConfidencePct: aiConfTag,
                  metaPrediction: metaPred,
                  finalActionStatus: 'SKIPPED_BUDGET',
                });
                continue;
              }
              addSystemLog(
                'INFO',
                'AIBrain',
                `Scaled BUY ${sig.symbol} size by ${clampedAiMult}x ($${(aiReviewedQty * Number(sig.price)).toFixed(0)})`,
                aiReview.thesis
              );
            }
          }
        }

        const finalNotional = Number((aiReviewedQty * Number(sig.price)).toFixed(2));
        this.setState(
          'ORDER_PENDING',
          `[${styleLabel}] Executing paper ${sig.action} ${aiReviewedQty} ${sig.symbol} (~$${finalNotional.toFixed(0)})...`
        );

        const dedupBucketMs = activeStyle === 'LONG_HOLDING' ? 60000 : 15000;
        const clientOrdId = `bot_${activeStyle}_${sig.symbol}_${Math.floor(Date.now() / dedupBucketMs)}`;
        const simExec = await pythonEngine.call('simulate_execution', {
          order: {
            symbol: sig.symbol,
            side: sig.action,
            orderType: 'MARKET',
            qty: aiReviewedQty,
            allowFractional: true,
            signalPrice: sig.price,
          },
          market: { price: sig.price, volume: sig.indicators?.volume || 2_500_000, assetClass: sig.assetClass },
          config: { feeBps: tradingCfg.feeBps ?? 5, slippageBps: tradingCfg.slippageBps ?? 5, allowFractional: true },
        });

        const execSimId = randomUUID();
        db.prepare(`
          INSERT INTO execution_simulations (
            id, order_id, client_order_id, symbol, side, order_type, requested_qty, filled_qty,
            signal_price, order_price, fill_price, spread_cost, slippage_cost, impact_cost, fee,
            total_friction_bps, latency_ms, status, rejection_reason, created_at
          ) VALUES (?, NULL, ?, ?, ?, 'MARKET', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          execSimId,
          clientOrdId,
          sig.symbol,
          sig.action,
          simExec.requestedQty,
          simExec.filledQty,
          simExec.signalPrice,
          simExec.orderPrice,
          simExec.fillPrice,
          simExec.spreadCost,
          simExec.slippageCost,
          simExec.impactCost,
          simExec.fee,
          simExec.totalFrictionBps,
          simExec.latencyMs,
          simExec.status,
          simExec.rejectionReason || null,
          new Date().toISOString()
        );

        if (simExec.status === 'REJECTED' || simExec.filledQty <= 0) {
          vetoedCount++;
          diag.rejectedExec++;
          pushDiagReason(simExec.rejectionReason || `Execution rejected ${sig.symbol}`);
          recordSignalDatasetEntry({
            signalId: sigId,
            symbol: sig.symbol,
            timeframe: stratObj?.timeframe || '1D',
            strategyId: sig.strategyId,
            strategyName: sig.strategyName,
            action: sig.action,
            regime: regimeLabel,
            sector: sig.sector,
            assetClass: sig.assetClass,
            dataSource: sigDataSource,
            entryPrice: sig.price,
            stopLoss: sig.stopLoss,
            takeProfit: sig.takeProfit,
            features: sigFeatures,
            riskDecision: 'APPROVED',
            riskApproved: true,
            riskNotes: simExec.rejectionReason || 'Execution simulation rejected',
            aiVerdict: aiVerdictTag,
            aiConfidencePct: aiConfTag,
            metaPrediction: metaPred,
            finalActionStatus: 'REJECTED_EXEC',
          });
          addSystemLog('WARN', 'ExecutionSim', `Execution rejected ${sig.action} ${sig.symbol}`, simExec.rejectionReason || '');
          continue;
        }

        const execQty = sig.action === 'BUY' ? Number(Math.min(Number(simExec.filledQty), aiReviewedQty).toFixed(4)) : simExec.filledQty;

        const fillRes = executePaperOrderTx({
          clientOrderId: clientOrdId,
          symbol: sig.symbol,
          side: sig.action,
          orderType: 'MARKET',
          qty: execQty,
          marketPrice: sig.price,
          stopLoss: sig.stopLoss,
          takeProfit: sig.takeProfit,
          strategyId: sig.strategyId,
          strategyName: sig.strategyName,
          assetClass: sig.assetClass,
          sector: sig.sector,
          source: 'bot_auto',
          reasoning: `[${styleLabel}] ${sig.reason} | Slot $${(execQty * Number(sig.price)).toFixed(0)} / $${styleCfg.capitalBudgetUsd} cap · Exec ${simExec.status} (${simExec.totalFrictionBps}bps)${aiNote}`,
          riskResult: riskCheck,
          feeBps: tradingCfg.feeBps,
          slippageBps: Math.max(Number(tradingCfg.slippageBps ?? 5), Number(simExec.totalFrictionBps || 5) - Number(tradingCfg.feeBps ?? 5)),
          tradingStyle: activeStyle,
          trailingStopPct: styleParams.trailingStopPct,
          maxHoldMinutes: styleParams.maxHoldMinutes,
          exitCategory: sig.action === 'SELL' ? 'MANUAL' : undefined,
          dataSource: sigDataSource,
          signalPrice: sig.price,
          challengerId: activeChallengerForSig?.id || null,
        });

        recordSignalDatasetEntry({
          signalId: sigId,
          symbol: sig.symbol,
          timeframe: stratObj?.timeframe || '1D',
          strategyId: sig.strategyId,
          strategyName: sig.strategyName,
          action: sig.action,
          regime: regimeLabel,
          sector: sig.sector,
          assetClass: sig.assetClass,
          dataSource: sigDataSource,
          entryPrice: sig.price,
          stopLoss: sig.stopLoss,
          takeProfit: sig.takeProfit,
          features: sigFeatures,
          riskDecision: 'APPROVED',
          riskApproved: true,
          riskNotes: riskNotesText,
          aiVerdict: aiVerdictTag,
          aiConfidencePct: aiConfTag,
          metaPrediction: metaPred,
          finalActionStatus: 'TAKEN',
        });

        if (!fillRes.duplicate) {
          const filledAt = 'fillPrice' in fillRes && fillRes.fillPrice ? fillRes.fillPrice : simExec.fillPrice;
          ordersPlaced++;
          if (sig.action === 'BUY') {
            entriesPlacedThisCycle++;
            entriesToday++;
          } else if ('closedTrade' in fillRes && fillRes.closedTrade) {
            exitsCount++;
            this.maybeTriggerLearning(styleCfg, fillRes.closedTrade.id);
            if (fillRes.closedTrade.challengerId) {
              void recordChallengerTradeAndEvaluate({
                tradeId: fillRes.closedTrade.id,
                challengerId: fillRes.closedTrade.challengerId,
                strategyId: fillRes.closedTrade.strategyId,
                realizedPnl: fillRes.closedTrade.realizedPnl,
              }).catch(() => {});
            }
          }
          this.setState(
            'POSITION_OPEN',
            `[${styleLabel}] Filled ${sig.action} ${execQty} ${sig.symbol} @ $${filledAt} (~$${(execQty * Number(filledAt)).toFixed(0)})`,
            { tradeCountInc: sig.action === 'BUY' }
          );
          addSystemLog(
            'INFO',
            'PaperEngine',
            `Auto-filled ${sig.action} ${execQty} ${sig.symbol} [${styleLabel}]`,
            `Notional ~$${(execQty * Number(filledAt)).toFixed(2)} · TP $${sig.takeProfit ?? '-'} · SL $${sig.stopLoss ?? '-'}`
          );
          await dispatchNotification({
            severity: 'info',
            title: `Bot ${sig.action}: ${sig.symbol} (${styleLabel})`,
            message: `${execQty} @ $${filledAt} (~$${(execQty * Number(filledAt)).toFixed(0)})`,
            symbol: sig.symbol,
          });
        }
      }

      // 7. Evaluate Strategy Health & Drift across enabled base strategies
      const curAcct = getPaperAccountSummary();
      for (const st of strategies) {
        const stTrades = db
          .prepare(`SELECT pnl, pnl_pct as pnlPct, exit_date as exitDate FROM trades WHERE account_id = 'paper_primary' AND strategy_id = ? ORDER BY exit_date ASC`)
          .all(st.id) as any[];
        const latestVal = db
          .prepare(`SELECT summary_json FROM strategy_validation_runs WHERE strategy_id = ? ORDER BY created_at DESC LIMIT 1`)
          .get(st.id) as any;
        const valBaseline = latestVal ? JSON.parse(latestVal.summary_json || '{}').outOfSample : undefined;
        const driftRes = await pythonEngine.call('evaluate_strategy_drift', {
          strategy: { id: st.id, name: st.name },
          trades: stTrades,
          validationBaseline: valBaseline,
          accountEquity: curAcct.totalEquity,
        });
        const nowDrift = new Date().toISOString();
        db.prepare(`
          INSERT INTO strategy_health_snapshots (
            id, strategy_id, strategy_name, health_state, sample_trades, rolling_sharpe, rolling_sortino,
            rolling_win_rate_pct, rolling_profit_factor, rolling_expectancy, rolling_drawdown_pct,
            baseline_win_rate_pct, baseline_sharpe, drift_score, reasons_json, computed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          randomUUID(),
          st.id,
          st.name,
          driftRes.healthState,
          driftRes.sampleTrades,
          driftRes.rollingMetrics.sharpe,
          driftRes.rollingMetrics.sortino,
          driftRes.rollingMetrics.winRatePct,
          driftRes.rollingMetrics.profitFactor,
          driftRes.rollingMetrics.expectancy,
          driftRes.rollingMetrics.drawdownPct,
          driftRes.baseline?.winRatePct ?? null,
          driftRes.baseline?.sharpeRatio ?? null,
          driftRes.driftScore,
          JSON.stringify(driftRes.reasons || []),
          nowDrift
        );
        db.prepare(`UPDATE strategies SET drift_state = ?, revalidation_required = ? WHERE id = ?`)
          .run(driftRes.healthState, driftRes.requiresRevalidation ? 1 : 0, st.id);
        if (driftRes.healthState !== st.driftState && (driftRes.healthState === 'DEGRADED' || driftRes.healthState === 'SUSPENDED')) {
          db.prepare(`
            INSERT INTO strategy_drift_events (id, strategy_id, strategy_name, previous_state, new_state, severity, details, requires_revalidation, resolved, created_at)
            VALUES (?, ?, ?, ?, ?, 'CRITICAL', ?, 1, 0, ?)
          `).run(randomUUID(), st.id, st.name, st.driftState, driftRes.healthState, (driftRes.reasons || []).join('; '), nowDrift);
          recordRiskEventV2({
            category: 'STRATEGY_DEGRADATION',
            severity: 'CRITICAL',
            ruleName: 'STRATEGY_DRIFT_GUARD',
            affectedEntity: st.name,
            actionTaken: 'ENTRIES_LOCKED_REVALIDATION_REQUIRED',
            details: `${st.name} transitioned ${st.driftState} -> ${driftRes.healthState}: ${(driftRes.reasons || []).join('; ')}`,
            responseLevel: 'CAUTION',
          });
        }
      }

      // 8. Evaluate User Alerts
      await this.evaluateAlerts(scanRes.items || [], getPaperAccountSummary());

      const finishedAt = new Date().toISOString();
      const nextScanAt = this.timer ? new Date(Date.now() + intervalSec * 1000).toISOString() : null;
      const topReason = entriesPlacedThisCycle > 0 ? null : diag.reasons[0] || (signalsCount === 0 ? 'No setups cleared min opportunity score' : null);

      this.lastRunDiagnostics = {
        finishedAt,
        scannedCount,
        candidatesTotal: signalsCount,
        entriesPlaced: entriesPlacedThisCycle,
        exitsPlaced: exitsCount,
        vetoedRisk: diag.vetoedRisk,
        vetoedAi: diag.vetoedAi,
        vetoedRegime: diag.vetoedRegime,
        vetoedDrift: diag.vetoedDrift,
        vetoedMeta: diag.vetoedMeta,
        skippedBudget: diag.skippedBudget,
        skippedSystem: diag.skippedSystem,
        rejectedExec: diag.rejectedExec,
        dailyCapReached: diag.dailyCapReached,
        topReason,
      };

      db.prepare(`
        INSERT INTO bot_runs (id, started_at, finished_at, status, scanned_count, signals_count, orders_placed, vetoed_count, summary)
        VALUES (?, ?, ?, 'COMPLETED', ?, ?, ?, ?, ?)
      `).run(
        runId,
        startedAt,
        finishedAt,
        scannedCount,
        signalsCount,
        ordersPlaced,
        vetoedCount,
        `[${styleLabel}] Scanned ${scannedCount} assets, ${signalsCount} candidates, ${entriesPlacedThisCycle} entries, ${exitsCount} exits, ${vetoedCount} vetoes.${topReason ? ` (${topReason})` : ''}`
      );

      // Update today's snapshot
      const postAcct = getPaperAccountSummary();
      db.prepare(`
        INSERT INTO portfolio_snapshots (id, account_id, date, equity, cash, daily_pnl, is_simulated)
        VALUES (?, 'paper_primary', ?, ?, ?, ?, 1)
        ON CONFLICT(account_id, date) DO UPDATE SET equity = excluded.equity, cash = excluded.cash, daily_pnl = excluded.daily_pnl
      `).run(`snap_${todayKey}`, todayKey, postAcct.totalEquity, postAcct.cashBalance, postAcct.dailyPnl);

      const postPerf = getDailyBudgetPerformance(styleCfg.capitalBudgetUsd);
      if (this.timer) {
        const statusTarget: BotStateStatus = postAcct.positions.length > 0 ? 'MANAGING_POSITION' : 'SCANNING';
        const activitySuffix =
          entriesPlacedThisCycle === 0 && postAcct.positions.length === 0 && topReason
            ? ` · Hold: ${topReason}`
            : '';
        this.setState(
          statusTarget,
          `[${styleLabel}] $${postPerf.deployedUsd.toFixed(0)}/$${styleCfg.capitalBudgetUsd} deployed · Today ${postPerf.today.netPnl >= 0 ? '+' : ''}$${postPerf.today.netPnl.toFixed(2)} (${postPerf.today.roiOnBudgetPct >= 0 ? '+' : ''}${postPerf.today.roiOnBudgetPct}%)${activitySuffix} · Next scan in ${intervalSec}s`,
          { lastScanAt: finishedAt, nextScanAt }
        );
      } else {
        this.setState(
          'STOPPED',
          `[${styleLabel}] Manual scan complete (${signalsCount} candidates, ${ordersPlaced} fills, ${exitsCount} exits)${topReason ? ` — ${topReason}` : ''}.`,
          { lastScanAt: finishedAt, nextScanAt: null }
        );
      }

      this.broadcaster('market:update', {
        account: postAcct,
        scanSummary: { scannedCount, signalsCount, ordersPlaced, exitsCount, vetoedCount, style: activeStyle, topReason, timestamp: finishedAt },
      });
    } catch (err: any) {
      this.lastCycleError = err?.message || String(err);
      addSystemLog('ERROR', 'BotEngine', 'Bot cycle encountered error', this.lastCycleError ?? undefined);
      this.setState('ERROR', `Error: ${this.lastCycleError}`, { errorCountInc: true });
    } finally {
      this.isCycleRunning = false;
    }
  }

  private async evaluateAlerts(scanItems: any[], account: any) {
    const alerts = db.prepare(`SELECT * FROM alerts WHERE enabled = 1`).all() as any[];
    const bySymbol = new Map<string, any>();
    for (const item of scanItems) bySymbol.set(item.symbol, item);

    const nowMs = Date.now();
    for (const al of alerts) {
      if (al.last_triggered_at && nowMs - new Date(al.last_triggered_at).getTime() < 15 * 60000) {
        continue;
      }

      let triggered = false;
      let msg = '';
      const asset = al.symbol ? bySymbol.get(al.symbol) : null;

      if (al.condition_type === 'price_level' && asset) {
        triggered = al.operator === '>=' ? asset.lastPrice >= al.threshold : asset.lastPrice <= al.threshold;
        msg = `${al.symbol} price $${asset.lastPrice.toFixed(2)} crossed ${al.operator} $${al.threshold}`;
      } else if (al.condition_type === 'pct_move' && asset) {
        triggered = Math.abs(asset.dailyChangePct) >= al.threshold;
        msg = `${al.symbol} moved ${asset.dailyChangePct >= 0 ? '+' : ''}${asset.dailyChangePct}% today`;
      } else if (al.condition_type === 'rsi_level' && asset) {
        triggered = al.operator === '<=' ? asset.rsi14 <= al.threshold : asset.rsi14 >= al.threshold;
        msg = `${al.symbol} RSI(14) at ${asset.rsi14} (${al.operator} ${al.threshold})`;
      } else if (al.condition_type === 'breakout' && asset) {
        triggered = Boolean(asset.isBreakout);
        msg = `${al.symbol} triggered 20-day volume breakout at $${asset.lastPrice.toFixed(2)}`;
      } else if (al.condition_type === 'portfolio_drawdown') {
        triggered = account.drawdownPct >= al.threshold;
        msg = `Portfolio drawdown reached ${account.drawdownPct.toFixed(2)}% (alert threshold ${al.threshold}%)`;
      }

      if (triggered) {
        db.prepare(`UPDATE alerts SET last_triggered_at = ? WHERE id = ?`).run(new Date().toISOString(), al.id);
        await dispatchNotification({
          alertId: al.id,
          severity: al.condition_type === 'portfolio_drawdown' ? 'warning' : 'info',
          title: `Alert: ${al.name}`,
          message: msg,
          symbol: al.symbol,
          sendTelegram: Boolean(al.channel_telegram),
          sendEmailWebhook: Boolean(al.channel_email),
        });
      }
    }
  }
}

export const botEngine = new AutomatedBotEngine();
