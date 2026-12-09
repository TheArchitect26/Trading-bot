import React, { useEffect, useState } from 'react';
import {
  Play,
  Pause,
  Square,
  RotateCcw,
  OctagonAlert,
  Zap,
  XCircle,
  BrainCircuit,
  SlidersHorizontal,
  TrendingUp,
  Clock,
  Layers,
  Check,
  Archive,
  Trash2,
  LogOut,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { formatCurrency, formatPrice, formatSignedCurrency, formatTimeAgo, cn } from '../lib/format';

type TradingStyle = 'SCALPING' | 'DAY_TRADING' | 'LONG_HOLDING';
type AllocationScope = 'TOTAL_ACTIVE' | 'PER_TRADE';

interface PaperTradingPageProps {
  prefillOrder?: { symbol: string; price: number; stopLoss?: number | null; takeProfit?: number | null } | null;
  liveRefreshTick: number;
  onBotAction: () => void;
}

const STYLE_META: Record<TradingStyle, { label: string; short: string; badge: string }> = {
  SCALPING: {
    label: 'Scalping',
    short: 'Micro-profits · 2–15m holds · fast exits',
    badge: 'FAST',
  },
  DAY_TRADING: {
    label: 'Day Trading',
    short: 'Many small intraday gains · flat by close',
    badge: 'INTRADAY',
  },
  LONG_HOLDING: {
    label: 'Long Holding',
    short: 'Multi-day swing & trend holds · wider stops',
    badge: 'SWING',
  },
};

function formatHoldDuration(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '0m';
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h < 24) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

export const PaperTradingPage: React.FC<PaperTradingPageProps> = ({
  prefillOrder,
  liveRefreshTick,
  onBotAction,
}) => {
  const [paperData, setPaperData] = useState<any>(null);
  const [bot, setBot] = useState<any>(null);
  const [styleData, setStyleData] = useState<any>(null);
  const [brain, setBrain] = useState<any>(null);
  const [execQuality, setExecQuality] = useState<any>(null);

  // Editable style / budget drafts
  const [budgetDraft, setBudgetDraft] = useState<string>('2000');
  const [scopeDraft, setScopeDraft] = useState<AllocationScope>('TOTAL_ACTIVE');
  const [autoAdaptDraft, setAutoAdaptDraft] = useState<boolean>(true);
  const [learnEveryDraft, setLearnEveryDraft] = useState<number>(2);
  const [paramsDraft, setParamsDraft] = useState<any>(null);
  const [showAdvancedParams, setShowAdvancedParams] = useState<boolean>(false);
  const [styleSaving, setStyleSaving] = useState<boolean>(false);
  const [styleMsg, setStyleMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Live learning controls
  const [learningBusy, setLearningBusy] = useState<boolean>(false);
  const [learningMsg, setLearningMsg] = useState<{ type: 'ok' | 'err' | 'info'; text: string } | null>(null);
  const [confirmClearLessons, setConfirmClearLessons] = useState<boolean>(false);

  // Flatten-all control
  const [flattenBusy, setFlattenBusy] = useState<boolean>(false);
  const [botBusy, setBotBusy] = useState<boolean>(false);
  const [botMsg, setBotMsg] = useState<{ type: 'ok' | 'err' | 'info'; text: string } | null>(null);

  // Manual paper order ticket
  const [orderForm, setOrderForm] = useState({
    symbol: 'NVDA',
    side: 'BUY' as 'BUY' | 'SELL',
    orderType: 'MARKET' as 'MARKET' | 'LIMIT',
    qty: '10',
    limitPrice: '',
    stopLoss: '135',
    takeProfit: '158',
  });
  const [orderMsg, setOrderMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [showResetModal, setShowResetModal] = useState(false);
  const [resetPhrase, setResetPhrase] = useState('');

  const syncDraftsFromConfig = (cfg: any) => {
    if (!cfg) return;
    setBudgetDraft(String(cfg.capitalBudgetUsd ?? 2000));
    setScopeDraft(cfg.allocationScope === 'PER_TRADE' ? 'PER_TRADE' : 'TOTAL_ACTIVE');
    setAutoAdaptDraft(cfg.autoAdaptEnabled !== false);
    setLearnEveryDraft(Number(cfg.learnEveryNTrades ?? 2));
    const active = (cfg.activeStyle || 'DAY_TRADING') as TradingStyle;
    if (cfg.styles?.[active]) {
      setParamsDraft({ ...cfg.styles[active] });
    }
  };

  const load = async (forceSyncDrafts = false) => {
    const [pRes, bRes, sRes, brRes, eqRes] = await Promise.all([
      apiFetch('/api/paper/account'),
      apiFetch('/api/bot/state'),
      apiFetch('/api/bot/style').catch(() => null),
      apiFetch('/api/brain/status').catch(() => null),
      apiFetch('/api/execution/quality').catch(() => null),
    ]);
    setPaperData(pRes);
    setBot(bRes);
    if (sRes) {
      setStyleData(sRes);
      if (forceSyncDrafts || !paramsDraft) {
        syncDraftsFromConfig(sRes.config);
      }
    }
    if (brRes) setBrain(brRes);
    if (eqRes) setExecQuality(eqRes);
  };

  useEffect(() => {
    load(false);
  }, [liveRefreshTick]);

  // Fallback polling whenever the bot loop is active so status & trades stay live even if WS drops in an iframe
  const botStatusValue = bot?.status;
  useEffect(() => {
    if (!botStatusValue || ['STOPPED', 'PAUSED', 'OFFLINE', 'ERROR'].includes(botStatusValue)) {
      return;
    }
    const id = window.setInterval(() => {
      void load(false);
    }, 3500);
    return () => window.clearInterval(id);
  }, [botStatusValue]);

  useEffect(() => {
    if (prefillOrder) {
      setOrderForm((f) => ({
        ...f,
        symbol: prefillOrder.symbol,
        limitPrice: String(prefillOrder.price),
        stopLoss: prefillOrder.stopLoss
          ? String(prefillOrder.stopLoss)
          : String(Number((prefillOrder.price * 0.994).toFixed(2))),
        takeProfit: prefillOrder.takeProfit
          ? String(prefillOrder.takeProfit)
          : String(Number((prefillOrder.price * 1.009).toFixed(2))),
      }));
    }
  }, [prefillOrder]);

  const handleSwitchStyle = async (nextStyle: TradingStyle) => {
    setStyleSaving(true);
    setStyleMsg(null);
    try {
      const res = await apiFetch('/api/bot/style', {
        method: 'PUT',
        body: JSON.stringify({ activeStyle: nextStyle }),
      });
      setStyleData({ config: res.config, presets: res.presets, dailyPerformance: res.dailyPerformance });
      setBot(res.botState);
      syncDraftsFromConfig(res.config);
      setStyleMsg({
        type: 'ok',
        text: `Switched to ${STYLE_META[nextStyle].label} mode (scan every ${res.config.styles[nextStyle].scanIntervalSec}s, TP +${res.config.styles[nextStyle].takeProfitPct}%, SL -${res.config.styles[nextStyle].stopLossPct}%).`,
      });
      onBotAction();
    } catch (err: any) {
      setStyleMsg({ type: 'err', text: err.message || 'Failed to switch trading style' });
    } finally {
      setStyleSaving(false);
    }
  };

  const handleSaveStyleConfig = async () => {
    if (!styleData?.config) return;
    setStyleSaving(true);
    setStyleMsg(null);
    try {
      const parsedBudget = Number(budgetDraft);
      const res = await apiFetch('/api/bot/style', {
        method: 'PUT',
        body: JSON.stringify({
          activeStyle: styleData.config.activeStyle,
          capitalBudgetUsd: Number.isFinite(parsedBudget) ? parsedBudget : 2000,
          allocationScope: scopeDraft,
          autoAdaptEnabled: autoAdaptDraft,
          learnEveryNTrades: learnEveryDraft,
          styleParams: paramsDraft
            ? {
                scanIntervalSec: Number(paramsDraft.scanIntervalSec),
                takeProfitPct: Number(paramsDraft.takeProfitPct),
                stopLossPct: Number(paramsDraft.stopLossPct),
                trailingStopPct: Number(paramsDraft.trailingStopPct),
                maxHoldMinutes: Number(paramsDraft.maxHoldMinutes),
                maxConcurrentPositions: Number(paramsDraft.maxConcurrentPositions),
                maxTradesPerDay: Number(paramsDraft.maxTradesPerDay),
                minOpportunityScore: Number(paramsDraft.minOpportunityScore),
                cooldownMinutesAfterLoss: Number(paramsDraft.cooldownMinutesAfterLoss),
                flattenEndOfDay: Boolean(paramsDraft.flattenEndOfDay),
              }
            : undefined,
        }),
      });
      setStyleData({ config: res.config, presets: res.presets, dailyPerformance: res.dailyPerformance });
      setBot(res.botState);
      syncDraftsFromConfig(res.config);
      setStyleMsg({
        type: 'ok',
        text: `Saved ${STYLE_META[res.config.activeStyle as TradingStyle].label} settings with $${res.config.capitalBudgetUsd.toLocaleString()} USD cap.`,
      });
      onBotAction();
    } catch (err: any) {
      setStyleMsg({ type: 'err', text: err.message || 'Failed to save style settings' });
    } finally {
      setStyleSaving(false);
    }
  };

  const handleResetStyleDefaults = async () => {
    if (!styleData?.config) return;
    setStyleSaving(true);
    setStyleMsg(null);
    try {
      const active = styleData.config.activeStyle as TradingStyle;
      const res = await apiFetch('/api/bot/style/reset', {
        method: 'POST',
        body: JSON.stringify({ style: active }),
      });
      setStyleData((prev: any) => ({ ...prev, config: res.config, presets: res.presets }));
      setBot(res.botState);
      syncDraftsFromConfig(res.config);
      setStyleMsg({ type: 'ok', text: `Reset ${STYLE_META[active].label} parameters to default preset.` });
      onBotAction();
    } catch (err: any) {
      setStyleMsg({ type: 'err', text: err.message || 'Reset failed' });
    } finally {
      setStyleSaving(false);
    }
  };

  const handleLearnNow = async () => {
    setLearningBusy(true);
    setLearningMsg(null);
    try {
      const res = await apiFetch('/api/brain/learn-now', {
        method: 'POST',
        body: JSON.stringify({ style: styleData?.config?.activeStyle }),
      });
      if (res.status) setBrain(res.status);
      if (res.styleConfig) {
        setStyleData((prev: any) => (prev ? { ...prev, config: res.styleConfig } : prev));
        syncDraftsFromConfig(res.styleConfig);
      }
      if (res.skipped) {
        setLearningMsg({ type: res.ok ? 'info' : 'err', text: res.reason || 'Learning cycle skipped.' });
      } else if (res.ok) {
        const count = res.lessonsSaved?.length ?? 0;
        const changes = res.appliedChanges?.length ?? 0;
        setLearningMsg({
          type: 'ok',
          text: `Gemini analyzed ${res.tradesAnalyzed} demo trade(s), saved ${count} lesson(s)${changes > 0 ? `, and applied ${changes} bounded style update(s)` : ''}.`,
        });
      } else {
        setLearningMsg({ type: 'err', text: res.reason || 'Learning cycle failed.' });
      }
      await load(true);
    } catch (err: any) {
      setLearningMsg({ type: 'err', text: err.message || 'Failed to run Gemini learning cycle.' });
    } finally {
      setLearningBusy(false);
    }
  };

  const handleToggleLesson = async (id: string, nextActive: boolean) => {
    try {
      await apiFetch(`/api/brain/learning/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ active: nextActive }),
      });
      await load(false);
    } catch (err: any) {
      setLearningMsg({ type: 'err', text: err.message || 'Failed to update lesson state.' });
    }
  };

  const handleClearLessons = async () => {
    try {
      const active = styleData?.config?.activeStyle;
      await apiFetch(`/api/brain/learning${active ? `?style=${active}` : ''}`, { method: 'DELETE' });
      setConfirmClearLessons(false);
      setLearningMsg({ type: 'info', text: `Cleared learned lessons for ${active ? STYLE_META[active as TradingStyle].label : 'all styles'}.` });
      await load(false);
    } catch (err: any) {
      setLearningMsg({ type: 'err', text: err.message || 'Failed to clear learned lessons.' });
    }
  };

  const handleBotCmd = async (endpoint: string) => {
    setBotBusy(true);
    setBotMsg(null);
    try {
      const res = await apiFetch(`/api/bot/${endpoint}`, { method: 'POST' });
      if (res && typeof res === 'object' && 'status' in res) {
        setBot(res);
      }
      await load(false);
      onBotAction();

      if (endpoint === 'start' || endpoint === 'resume') {
        setBotMsg({ type: 'ok', text: 'Automated bot started — running first market scan and trade check.' });
        window.setTimeout(() => { void load(false); }, 2200);
        window.setTimeout(() => { void load(false); }, 5500);
      } else if (endpoint === 'scan-now') {
        setBotMsg({ type: 'info', text: 'Manual scan & execution cycle completed.' });
      } else if (endpoint === 'pause') {
        setBotMsg({ type: 'info', text: 'Bot paused — open stops remain protected.' });
      } else if (endpoint === 'stop') {
        setBotMsg({ type: 'info', text: 'Bot stopped cleanly.' });
      } else if (endpoint === 'kill-switch') {
        setBotMsg({ type: 'err', text: 'Emergency Kill Switch activated — pending orders cancelled.' });
      }
    } catch (err: any) {
      setBotMsg({ type: 'err', text: err.message || `Bot command (${endpoint}) failed` });
    } finally {
      setBotBusy(false);
    }
  };

  const handleFlattenAll = async () => {
    setFlattenBusy(true);
    setOrderMsg(null);
    try {
      const res = await apiFetch('/api/bot/flatten-all', {
        method: 'POST',
        body: JSON.stringify({ reason: 'User clicked Flatten All in Paper Trading Control Centre' }),
      });
      setOrderMsg({
        type: 'ok',
        text:
          res.closedCount > 0
            ? `Flattened ${res.closedCount} open position(s) · Net realized P&L: ${formatSignedCurrency(res.totalRealizedPnl)}`
            : 'No open positions to close.',
      });
      await load(false);
      onBotAction();
    } catch (err: any) {
      setOrderMsg({ type: 'err', text: err.message || 'Flatten all failed' });
    } finally {
      setFlattenBusy(false);
    }
  };

  const handleQuickClosePosition = async (pos: any) => {
    setSubmitting(true);
    setOrderMsg(null);
    try {
      await apiFetch('/api/paper/orders', {
        method: 'POST',
        body: JSON.stringify({
          symbol: pos.symbol,
          side: 'SELL',
          orderType: 'MARKET',
          qty: pos.qty,
          reasoning: 'Quick manual close from open positions strip',
        }),
      });
      await load(false);
      onBotAction();
    } catch (err: any) {
      setOrderMsg({ type: 'err', text: err.message || `Failed to close ${pos.symbol}` });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setOrderMsg(null);
    try {
      const res = await apiFetch('/api/paper/orders', {
        method: 'POST',
        body: JSON.stringify({
          symbol: orderForm.symbol.toUpperCase(),
          side: orderForm.side,
          orderType: orderForm.orderType,
          qty: Number(orderForm.qty),
          limitPrice: orderForm.orderType === 'LIMIT' ? Number(orderForm.limitPrice) : null,
          stopLoss: orderForm.stopLoss ? Number(orderForm.stopLoss) : null,
          takeProfit: orderForm.takeProfit ? Number(orderForm.takeProfit) : null,
        }),
      });
      setOrderMsg({
        type: 'ok',
        text: `Order ${res.result.status}: ${orderForm.side} ${res.riskCheck.adjustedQty || orderForm.qty} ${orderForm.symbol} ${res.result.fillPrice ? `@ $${res.result.fillPrice}` : ''}`,
      });
      await load(false);
      onBotAction();
    } catch (err: any) {
      setOrderMsg({ type: 'err', text: err.message });
    } finally {
      setSubmitting(false);
    }
  };

  const handleReset = async () => {
    try {
      await apiFetch('/api/paper/reset', {
        method: 'POST',
        body: JSON.stringify({ confirmText: resetPhrase, startingBalance: 100000 }),
      });
      setShowResetModal(false);
      setResetPhrase('');
      await load(true);
      onBotAction();
    } catch (err: any) {
      setOrderMsg({ type: 'err', text: err.message });
    }
  };

  const acct = paperData?.account;
  const positions = acct?.positions || [];
  const orders = paperData?.orders || [];
  const styleCfg = styleData?.config || bot?.styleConfig;
  const activeStyle: TradingStyle = styleCfg?.activeStyle || 'DAY_TRADING';
  const activeParams = styleCfg?.styles?.[activeStyle];
  const perf = bot?.dailyPerformance || styleData?.dailyPerformance;
  const budgetUsd = Number(perf?.budgetUsd ?? styleCfg?.capitalBudgetUsd ?? 2000);
  const lessons = brain?.learning?.lessons || [];
  const activeLessonsCount = Number(brain?.learning?.activeLessons ?? 0);

  return (
    <div className="space-y-5">
      {/* 1. Live $2,000 USD Capital Cap & Daily Profit Scorecard */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 flex flex-col justify-between">
          <div className="flex items-center justify-between text-[11px] uppercase tracking-wider text-slate-500">
            <span>Deployed Capital</span>
            <span className="font-mono text-sky-500 font-semibold">
              {styleCfg?.allocationScope === 'PER_TRADE' ? 'PER TRADE' : 'ACTIVE CAP'}
            </span>
          </div>
          <div className="mt-1.5 font-mono text-lg font-bold tabular-nums text-slate-900 dark:text-white">
            {formatCurrency(perf?.deployedUsd ?? 0)}
            <span className="text-xs font-normal text-slate-500"> / {formatCurrency(budgetUsd)}</span>
          </div>
          <div className="mt-2 h-1.5 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              className="h-full bg-sky-500 transition-all duration-300"
              style={{ width: `${Math.min(100, Math.max(0, Number(perf?.budgetUtilizationPct ?? 0)))}%` }}
            />
          </div>
          <div className="mt-1.5 text-[11px] text-slate-500 font-mono">
            {formatCurrency(perf?.remainingBudgetUsd ?? budgetUsd)} free · Pool {formatCurrency(acct?.totalEquity ?? 100000)}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-500">Today Net P&amp;L</div>
          <div
            className={cn(
              'mt-1.5 font-mono text-xl font-bold tabular-nums',
              (perf?.today?.netPnl ?? 0) >= 0 ? 'text-emerald-500' : 'text-red-500'
            )}
          >
            {formatSignedCurrency(perf?.today?.netPnl ?? 0)}
          </div>
          <div className="mt-1 text-xs font-mono tabular-nums">
            <span className={cn('font-semibold', (perf?.today?.roiOnBudgetPct ?? 0) >= 0 ? 'text-emerald-500' : 'text-red-500')}>
              {(perf?.today?.roiOnBudgetPct ?? 0) >= 0 ? '+' : ''}
              {(perf?.today?.roiOnBudgetPct ?? 0).toFixed(2)}%
            </span>{' '}
            <span className="text-slate-500">on ${budgetUsd.toLocaleString()}</span>
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
            Realized {formatSignedCurrency(perf?.today?.realizedPnl ?? 0)} · Open {formatSignedCurrency(perf?.today?.unrealizedPnl ?? 0)}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-500">Trades Today</div>
          <div className="mt-1.5 font-mono text-xl font-bold tabular-nums text-slate-900 dark:text-white">
            {perf?.today?.closedTrades ?? 0}
            <span className="text-xs font-normal text-slate-500"> closed · {perf?.today?.botEntriesToday ?? 0}/{perf?.today?.maxTradesPerDay ?? 20} entries</span>
          </div>
          <div className="mt-1 text-xs font-mono text-slate-600 dark:text-slate-300">
            <span className="text-emerald-500">{perf?.today?.wins ?? 0}W</span> /{' '}
            <span className="text-red-500">{perf?.today?.losses ?? 0}L</span> ·{' '}
            <strong>{(perf?.today?.winRatePct ?? 0).toFixed(1)}%</strong> win rate
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
            {positions.length} open now
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-500">Avg Profit / Hold</div>
          <div
            className={cn(
              'mt-1.5 font-mono text-xl font-bold tabular-nums',
              (perf?.today?.avgProfitPerTrade ?? 0) >= 0 ? 'text-emerald-500' : 'text-red-500'
            )}
          >
            {formatSignedCurrency(perf?.today?.avgProfitPerTrade ?? 0)}
          </div>
          <div className="mt-1 text-xs font-mono text-slate-600 dark:text-slate-300 flex items-center gap-1">
            <Clock className="w-3 h-3 text-slate-400" />
            Avg hold: <strong>{formatHoldDuration(perf?.today?.avgHoldMinutes ?? 0)}</strong>
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
            Fees today: {formatCurrency(perf?.today?.fees ?? 0)}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
          <div className="text-[11px] uppercase tracking-wider text-slate-500">All-Time on ${budgetUsd.toLocaleString()}</div>
          <div
            className={cn(
              'mt-1.5 font-mono text-xl font-bold tabular-nums',
              (perf?.allTime?.cumulativeRealizedPnl ?? 0) >= 0 ? 'text-emerald-500' : 'text-red-500'
            )}
          >
            {formatSignedCurrency(perf?.allTime?.cumulativeRealizedPnl ?? 0)}
          </div>
          <div className="mt-1 text-xs font-mono">
            <span className={cn('font-semibold', (perf?.allTime?.cumulativeRoiOnBudgetPct ?? 0) >= 0 ? 'text-emerald-500' : 'text-red-500')}>
              {(perf?.allTime?.cumulativeRoiOnBudgetPct ?? 0) >= 0 ? '+' : ''}
              {(perf?.allTime?.cumulativeRoiOnBudgetPct ?? 0).toFixed(2)}%
            </span>{' '}
            <span className="text-slate-500">across {perf?.allTime?.totalTrades ?? 0} trades</span>
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono">
            Avg/day {formatSignedCurrency(perf?.allTime?.avgDailyPnl ?? 0)} ({perf?.allTime?.tradingDays ?? 0}d)
          </div>
        </div>
      </div>

      {/* 2. Trading Style Switcher (Scalping / Day Trading / Long Holding) & $2,000 Budget Controls */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3.5">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Layers className="w-4 h-4 text-sky-500 shrink-0" />
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                Trading Style &amp; Investment Cap
              </h2>
              <span className="font-mono text-[11px] font-semibold px-2 py-0.5 rounded border border-sky-500/40 bg-sky-500/10 text-sky-500">
                {STYLE_META[activeStyle].label.toUpperCase()}
              </span>
              {activeParams?.adaptationCount > 0 && (
                <span className="font-mono text-[11px] px-2 py-0.5 rounded border border-emerald-500/30 bg-emerald-500/10 text-emerald-500">
                  Gemini tuned {activeParams.adaptationCount}×
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Switch live between rapid Scalping, intraday Day Trading, or multi-day Long Holding. Paper demo pool is $100,000 while active bot risk stays capped to your USD budget.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowAdvancedParams((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 self-start lg:self-auto"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            {showAdvancedParams ? 'Hide Fine Controls' : 'Tune TP / SL / Holds'}
          </button>
        </div>

        {/* 1-Click Style Mode Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {(['SCALPING', 'DAY_TRADING', 'LONG_HOLDING'] as TradingStyle[]).map((st) => {
            const isSelected = activeStyle === st;
            const p = styleCfg?.styles?.[st];
            return (
              <button
                key={st}
                type="button"
                disabled={styleSaving}
                onClick={() => handleSwitchStyle(st)}
                className={cn(
                  'text-left rounded-xl border p-3.5 transition-all',
                  isSelected
                    ? 'border-sky-500 bg-sky-500/10 ring-1 ring-sky-500/30'
                    : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 bg-slate-50/60 dark:bg-slate-900/40'
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-1.5">
                    {isSelected && <Check className="w-3.5 h-3.5 text-sky-500" />}
                    {STYLE_META[st].label}
                  </span>
                  <span
                    className={cn(
                      'font-mono text-[10px] font-bold px-1.5 py-0.5 rounded border',
                      isSelected
                        ? 'border-sky-500/50 text-sky-500'
                        : 'border-slate-300 dark:border-slate-700 text-slate-500'
                    )}
                  >
                    {STYLE_META[st].badge}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                  {STYLE_META[st].short}
                </p>
                {p && (
                  <div className="mt-2.5 pt-2 border-t border-slate-200/70 dark:border-slate-800 flex flex-wrap gap-x-3 gap-y-1 text-[11px] font-mono tabular-nums text-slate-700 dark:text-slate-300">
                    <span className="text-emerald-500">TP +{p.takeProfitPct}%</span>
                    <span className="text-red-400">SL -{p.stopLossPct}%</span>
                    <span>Trail {p.trailingStopPct}%</span>
                    <span>{p.maxHoldMinutes > 0 ? `Max ${formatHoldDuration(p.maxHoldMinutes)}` : 'No timeout'}</span>
                    <span>{p.scanIntervalSec}s scan</span>
                  </div>
                )}
              </button>
            );
          })}
        </div>

        {/* Budget & Gemini Learning Controls */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-slate-500">Investment Budget (USD)</span>
              <span className="font-mono text-[10px] text-slate-400">$100–$50k</span>
            </div>
            <input
              type="number"
              min={100}
              max={50000}
              step={100}
              value={budgetDraft}
              onChange={(e) => setBudgetDraft(e.target.value)}
              className="w-full rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-1.5 font-mono font-semibold"
            />
            <div className="flex flex-wrap gap-1">
              {[500, 1000, 2000, 5000].map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => setBudgetDraft(String(v))}
                  className={cn(
                    'px-1.5 py-0.5 rounded font-mono text-[10px] border',
                    Number(budgetDraft) === v
                      ? 'border-sky-500 text-sky-500 bg-sky-500/10'
                      : 'border-slate-200 dark:border-slate-700 text-slate-500 hover:text-slate-200'
                  )}
                >
                  ${v.toLocaleString()}
                </button>
              ))}
            </div>
          </div>

          <label className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 flex flex-col justify-between">
            <span className="text-slate-500">Budget Cap Mode</span>
            <select
              value={scopeDraft}
              onChange={(e) => setScopeDraft(e.target.value as AllocationScope)}
              className="mt-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1.5 font-mono"
            >
              <option value="TOTAL_ACTIVE">Total Active Cap (split across slots)</option>
              <option value="PER_TRADE">Per-Trade Cap (each trade up to cap)</option>
            </select>
            <span className="mt-1 text-[10px] text-slate-500">
              Fractional shares enabled automatically so ${Number(budgetDraft || 2000).toLocaleString()} fits any stock, ETF, or crypto.
            </span>
          </label>

          <label className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 flex items-center justify-between gap-2 cursor-pointer">
            <div>
              <div className="font-semibold text-slate-900 dark:text-white">Gemini Auto-Adapt</div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                Auto-tune TP/SL, hold time &amp; symbol bias inside safe bounds after closes
              </div>
            </div>
            <input
              type="checkbox"
              checked={autoAdaptDraft}
              onChange={(e) => setAutoAdaptDraft(e.target.checked)}
              className="h-4 w-4 accent-emerald-500 shrink-0"
            />
          </label>

          <label className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 flex flex-col justify-between">
            <span className="text-slate-500">Learn Frequency</span>
            <select
              value={learnEveryDraft}
              onChange={(e) => setLearnEveryDraft(Number(e.target.value))}
              className="mt-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1.5 font-mono"
            >
              <option value={1}>After every closed trade</option>
              <option value={2}>Every 2 closed trades (Recommended)</option>
              <option value={3}>Every 3 closed trades</option>
              <option value={5}>Every 5 closed trades</option>
            </select>
            <span className="mt-1 text-[10px] text-slate-500">
              {bot?.closedSinceLastLearn ?? 0}/{learnEveryDraft} closes until next auto-review
            </span>
          </label>
        </div>

        {/* Fine Style Parameter Controls */}
        {showAdvancedParams && paramsDraft && (
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 p-3.5 space-y-3">
            <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">
              Fine Parameters — {STYLE_META[activeStyle].label} Mode
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 text-xs">
              <label>
                <span className="text-slate-500">Take Profit (%)</span>
                <input
                  type="number"
                  step="0.05"
                  value={paramsDraft.takeProfitPct}
                  onChange={(e) => setParamsDraft({ ...paramsDraft, takeProfitPct: e.target.value })}
                  className="mt-1 w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-500">Stop Loss (%)</span>
                <input
                  type="number"
                  step="0.05"
                  value={paramsDraft.stopLossPct}
                  onChange={(e) => setParamsDraft({ ...paramsDraft, stopLossPct: e.target.value })}
                  className="mt-1 w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-500">Trailing Stop (%)</span>
                <input
                  type="number"
                  step="0.05"
                  value={paramsDraft.trailingStopPct}
                  onChange={(e) => setParamsDraft({ ...paramsDraft, trailingStopPct: e.target.value })}
                  className="mt-1 w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-500">Max Hold (min · 0=off)</span>
                <input
                  type="number"
                  step="1"
                  value={paramsDraft.maxHoldMinutes}
                  onChange={(e) => setParamsDraft({ ...paramsDraft, maxHoldMinutes: e.target.value })}
                  className="mt-1 w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-500">Scan Interval (sec)</span>
                <input
                  type="number"
                  step="5"
                  value={paramsDraft.scanIntervalSec}
                  onChange={(e) => setParamsDraft({ ...paramsDraft, scanIntervalSec: e.target.value })}
                  className="mt-1 w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-500">Max Concurrent Slots</span>
                <input
                  type="number"
                  min={1}
                  max={5}
                  value={paramsDraft.maxConcurrentPositions}
                  onChange={(e) => setParamsDraft({ ...paramsDraft, maxConcurrentPositions: e.target.value })}
                  className="mt-1 w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-500">Max Trades / Day</span>
                <input
                  type="number"
                  step="1"
                  value={paramsDraft.maxTradesPerDay}
                  onChange={(e) => setParamsDraft({ ...paramsDraft, maxTradesPerDay: e.target.value })}
                  className="mt-1 w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-500">Min Opportunity Score</span>
                <input
                  type="number"
                  step="1"
                  value={paramsDraft.minOpportunityScore}
                  onChange={(e) => setParamsDraft({ ...paramsDraft, minOpportunityScore: e.target.value })}
                  className="mt-1 w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-500">Loss Cooldown (min)</span>
                <input
                  type="number"
                  step="1"
                  value={paramsDraft.cooldownMinutesAfterLoss}
                  onChange={(e) => setParamsDraft({ ...paramsDraft, cooldownMinutesAfterLoss: e.target.value })}
                  className="mt-1 w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 font-mono"
                />
              </label>
              <label className="flex items-center gap-2 pt-4 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(paramsDraft.flattenEndOfDay)}
                  onChange={(e) => setParamsDraft({ ...paramsDraft, flattenEndOfDay: e.target.checked })}
                  className="h-4 w-4 accent-sky-500"
                />
                <span className="text-slate-700 dark:text-slate-300">Flatten equities EOD</span>
              </label>
            </div>
          </div>
        )}

        {/* Active symbol bias learned by Gemini */}
        {((activeParams?.preferredSymbols?.length ?? 0) > 0 || (activeParams?.avoidSymbols?.length ?? 0) > 0) && (
          <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono">
            {(activeParams?.preferredSymbols?.length ?? 0) > 0 && (
              <span className="text-emerald-500">
                Preferred: <strong>{activeParams.preferredSymbols.join(', ')}</strong>
              </span>
            )}
            {(activeParams?.avoidSymbols?.length ?? 0) > 0 && (
              <span className="text-red-400">
                Avoiding: <strong>{activeParams.avoidSymbols.join(', ')}</strong>
              </span>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={styleSaving}
              onClick={handleSaveStyleConfig}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
            >
              <Check className="w-3.5 h-3.5" />
              {styleSaving ? 'Saving...' : 'Save Budget & Style'}
            </button>
            <button
              type="button"
              disabled={styleSaving}
              onClick={handleResetStyleDefaults}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Reset {STYLE_META[activeStyle].label} Defaults
            </button>
          </div>
          {styleMsg && (
            <span className={cn('text-xs', styleMsg.type === 'ok' ? 'text-emerald-500' : 'text-red-500')}>
              {styleMsg.text}
            </span>
          )}
        </div>
      </div>

      {/* 3. Automated Paper Bot Control Centre */}
      {bot && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-base font-bold text-slate-900 dark:text-white">Automated Paper Bot Control Centre</h2>
                <span
                  className={cn(
                    'font-mono text-xs font-bold',
                    bot.killSwitchActive || bot.status === 'ERROR'
                      ? 'text-red-500'
                      : bot.status === 'STOPPED' || bot.status === 'PAUSED'
                      ? 'text-slate-500'
                      : 'text-emerald-500'
                  )}
                >
                  {bot.killSwitchActive ? 'KILL SWITCH ACTIVE' : bot.status}
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">{bot.currentActivity}</p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {['STOPPED', 'OFFLINE', 'ERROR'].includes(bot.status) ? (
                <button
                  disabled={botBusy}
                  onClick={() => handleBotCmd('start')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50 min-h-[40px]"
                >
                  <Play className="w-3.5 h-3.5" />
                  Start Bot
                </button>
              ) : bot.status === 'PAUSED' ? (
                <button
                  disabled={botBusy}
                  onClick={() => handleBotCmd('resume')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50 min-h-[40px]"
                >
                  <Play className="w-3.5 h-3.5" />
                  Resume
                </button>
              ) : (
                <button
                  disabled={botBusy}
                  onClick={() => handleBotCmd('pause')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2 text-xs font-semibold text-amber-500 hover:bg-amber-500/20 disabled:opacity-50 min-h-[40px]"
                >
                  <Pause className="w-3.5 h-3.5" />
                  Pause
                </button>
              )}

              <button
                disabled={botBusy}
                onClick={() => handleBotCmd('stop')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 min-h-[40px]"
              >
                <Square className="w-3.5 h-3.5" />
                Stop
              </button>

              <button
                disabled={botBusy}
                onClick={() => handleBotCmd('scan-now')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs font-semibold text-sky-500 hover:bg-sky-500/20 disabled:opacity-50 min-h-[40px]"
              >
                <Zap className="w-3.5 h-3.5" />
                Run Scan Cycle
              </button>

              {positions.length > 0 && (
                <button
                  disabled={flattenBusy}
                  onClick={handleFlattenAll}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-semibold text-amber-500 hover:bg-amber-500/20 disabled:opacity-50 min-h-[40px]"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  {flattenBusy ? 'Closing...' : `Flatten All (${positions.length})`}
                </button>
              )}

              <button
                disabled={botBusy}
                onClick={() => handleBotCmd('kill-switch')}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-2 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-50 min-h-[40px]"
              >
                <OctagonAlert className="w-3.5 h-3.5" />
                Kill Switch
              </button>
            </div>
          </div>

          {botMsg && (
            <div
              className={cn(
                'rounded-lg border px-3 py-2 text-xs',
                botMsg.type === 'ok'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
                  : botMsg.type === 'err'
                  ? 'border-red-500/30 bg-red-500/10 text-red-500'
                  : 'border-sky-500/30 bg-sky-500/10 text-sky-400'
              )}
            >
              {botMsg.text}
            </div>
          )}

          {(bot.lastCycleError || bot.systemControl?.newEntriesBlocked || bot.systemControl?.responseLevel === 'HARD_STOP') && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-400">
              <strong>{bot.lastCycleError ? 'Last Cycle Error:' : `Entry Lock (${bot.systemControl?.responseLevel}):`}</strong>{' '}
              {bot.lastCycleError || bot.systemControl?.blockReason || 'New entries are temporarily paused by risk governance.'}
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-6 gap-3 text-xs">
            <div>
              <span className="text-slate-500">Active Mode</span>
              <div className="mt-0.5 font-medium text-slate-900 dark:text-white">{bot.activeStyleLabel || STYLE_META[activeStyle].label}</div>
            </div>
            <div>
              <span className="text-slate-500">Data Feed</span>
              <div className={cn('mt-0.5 font-mono font-semibold', bot.marketFeedMode === 'live_api' ? 'text-emerald-500' : 'text-amber-500')}>
                {bot.marketFeedMode === 'live_api' ? 'LIVE MARKET' : 'DEMO SIM'}
              </div>
            </div>
            <div>
              <span className="text-slate-500">Last Scan</span>
              <div className="mt-0.5 font-mono">{formatTimeAgo(bot.lastScanAt)}</div>
            </div>
            <div>
              <span className="text-slate-500">Scan Interval</span>
              <div className="mt-0.5 font-mono">{bot.scanIntervalSec}s</div>
            </div>
            <div>
              <span className="text-slate-500">Entries / Errors</span>
              <div className="mt-0.5 font-mono">{bot.tradeCountToday} / {bot.errorCount}</div>
            </div>
            <div>
              <span className="text-slate-500">Gemini Brain</span>
              <div className={cn('mt-0.5 font-mono font-semibold', brain?.active ? 'text-emerald-500' : 'text-amber-500')}>
                {brain?.active ? `ONLINE · ${activeLessonsCount} rules` : 'STANDBY'}
              </div>
            </div>
          </div>

          {bot.lastRunDiagnostics && (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800/80 bg-slate-50/70 dark:bg-slate-900/40 px-3 py-2 text-[11px] font-mono text-slate-600 dark:text-slate-300 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span>Scanned: <strong>{bot.lastRunDiagnostics.scannedCount}</strong></span>
                <span>Candidates: <strong>{bot.lastRunDiagnostics.candidatesTotal}</strong></span>
                <span className="text-emerald-500">Entries: <strong>{bot.lastRunDiagnostics.entriesPlaced}</strong></span>
                <span>Exits: <strong>{bot.lastRunDiagnostics.exitsPlaced}</strong></span>
                {bot.lastRunDiagnostics.vetoedRisk > 0 && <span className="text-amber-500">Risk Vetoes: {bot.lastRunDiagnostics.vetoedRisk}</span>}
                {bot.lastRunDiagnostics.vetoedAi > 0 && <span className="text-amber-500">AI Vetoes: {bot.lastRunDiagnostics.vetoedAi}</span>}
                {bot.lastRunDiagnostics.vetoedRegime > 0 && <span className="text-amber-500">Regime Skips: {bot.lastRunDiagnostics.vetoedRegime}</span>}
                {bot.lastRunDiagnostics.skippedBudget > 0 && <span className="text-sky-400">Budget Full: {bot.lastRunDiagnostics.skippedBudget}</span>}
                {bot.lastRunDiagnostics.rejectedExec > 0 && <span className="text-red-400">Exec Rejected: {bot.lastRunDiagnostics.rejectedExec}</span>}
              </div>
              {bot.lastRunDiagnostics.topReason && (
                <span className="text-amber-400 font-sans">Hold reason: {bot.lastRunDiagnostics.topReason}</span>
              )}
            </div>
          )}

          {/* Open Positions Strip with Live Hold Timer & Trailing Stop */}
          {positions.length > 0 && (
            <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
              <h3 className="text-xs font-semibold text-slate-500 mb-2">
                Open Intraday / Paper Positions ({positions.length})
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                      <th className="py-1.5 pr-2">Symbol</th>
                      <th className="py-1.5 pr-2">Style</th>
                      <th className="py-1.5 pr-2 text-right">Qty</th>
                      <th className="py-1.5 pr-2 text-right">Value</th>
                      <th className="py-1.5 pr-2 text-right">Entry → Live</th>
                      <th className="py-1.5 pr-2 text-right">SL / TP</th>
                      <th className="py-1.5 pr-2 text-right">Hold</th>
                      <th className="py-1.5 pr-2 text-right">Unrealized</th>
                      <th className="py-1.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 font-mono tabular-nums">
                    {positions.map((pos: any) => (
                      <tr key={pos.id}>
                        <td className="py-2 pr-2 font-sans font-semibold text-slate-900 dark:text-white">{pos.symbol}</td>
                        <td className="py-2 pr-2 text-[11px] text-slate-500">{String(pos.tradingStyle || 'DAY_TRADING').replace('_', ' ')}</td>
                        <td className="py-2 pr-2 text-right">{pos.qty}</td>
                        <td className="py-2 pr-2 text-right">{formatCurrency(pos.marketValue)}</td>
                        <td className="py-2 pr-2 text-right whitespace-nowrap">
                          {formatPrice(pos.avgEntryPrice)} → {formatPrice(pos.currentPrice)}
                        </td>
                        <td className="py-2 pr-2 text-right whitespace-nowrap text-[11px]">
                          <span className="text-red-400">{pos.stopLoss ? formatPrice(pos.stopLoss) : '—'}</span>
                          {' / '}
                          <span className="text-emerald-500">{pos.takeProfit ? formatPrice(pos.takeProfit) : '—'}</span>
                        </td>
                        <td className="py-2 pr-2 text-right whitespace-nowrap text-[11px] text-slate-400">
                          {formatHoldDuration(pos.holdMinutes || 0)}
                          {pos.maxHoldMinutes > 0 ? ` / ${formatHoldDuration(pos.maxHoldMinutes)}` : ''}
                        </td>
                        <td className={cn('py-2 pr-2 text-right font-semibold whitespace-nowrap', pos.unrealizedPnl >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                          {formatSignedCurrency(pos.unrealizedPnl)} ({pos.unrealizedPnlPct >= 0 ? '+' : ''}{pos.unrealizedPnlPct}%)
                        </td>
                        <td className="py-2 text-right">
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => handleQuickClosePosition(pos)}
                            className="text-[11px] font-sans font-medium text-amber-500 hover:underline disabled:opacity-40"
                          >
                            Close
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Bot Decision Logs */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2">
            <div>
              <h3 className="text-xs font-semibold text-slate-500 mb-2">Recent Signals &amp; Risk / Gemini Verdicts</h3>
              <div className="max-h-44 overflow-y-auto space-y-2 text-xs">
                {(bot.recentSignals || []).length === 0 ? (
                  <p className="text-slate-500">Click &quot;Run Scan Cycle&quot; or &quot;Start Bot&quot; to begin scanning in {STYLE_META[activeStyle].label} mode.</p>
                ) : (
                  bot.recentSignals.map((sig: any) => (
                    <div key={sig.id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                      <div className="flex items-center justify-between font-medium">
                        <span>{sig.action} {sig.symbol} @ {formatPrice(sig.price)}</span>
                        <span className={cn('font-mono text-[11px]', sig.risk_approved ? 'text-emerald-500' : 'text-red-500')}>
                          {sig.risk_approved ? 'APPROVED' : 'VETOED'}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 mt-0.5">{sig.strategy_name} · {sig.reasoning}</div>
                      {sig.risk_notes && <div className="text-[11px] text-amber-500 mt-0.5">{sig.risk_notes}</div>}
                    </div>
                  ))
                )}
              </div>
            </div>
            <div>
              <h3 className="text-xs font-semibold text-slate-500 mb-2">Bot &amp; Gemini Execution Logs</h3>
              <div className="max-h-44 overflow-y-auto space-y-1.5 text-xs font-mono">
                {(bot.logs || []).map((l: any) => (
                  <div key={l.id} className="border-b border-slate-100 dark:border-slate-800/60 pb-1">
                    <span className="text-slate-400">{new Date(l.created_at).toLocaleTimeString()}</span>{' '}
                    <span className={l.level === 'ERROR' ? 'text-red-500' : l.level === 'WARN' ? 'text-amber-500' : l.component === 'AIBrain' ? 'text-emerald-500' : 'text-sky-500'}>
                      [{l.component}]
                    </span>{' '}
                    <span className="text-slate-700 dark:text-slate-300">{l.message}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 4. Gemini 4 Flash Continuous Live Learning Memory */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <BrainCircuit className="w-4 h-4 text-emerald-500 shrink-0" />
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                Gemini 4 Flash Live Learning Brain
              </h2>
              <span
                className={cn(
                  'font-mono text-[11px] font-semibold px-2 py-0.5 rounded border',
                  brain?.active
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500'
                    : 'border-amber-500/40 bg-amber-500/10 text-amber-500'
                )}
              >
                {brain?.active ? 'LEARNING ACTIVE' : brain?.configured ? 'PAUSED' : 'KEY NOT SET'}
              </span>
              <span className="text-[11px] font-mono text-slate-500">
                {activeLessonsCount} active rule{activeLessonsCount === 1 ? '' : 's'}
                {brain?.learning?.lastLearnedAt ? ` · updated ${formatTimeAgo(brain.learning.lastLearnedAt)}` : ''}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Instead of 7-day offline loops, Gemini trains directly on your closed demo trades — saving durable rules injected into every future BUY review and applying small, bounded style tweaks.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={learningBusy}
              onClick={handleLearnNow}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
            >
              <BrainCircuit className="w-3.5 h-3.5" />
              {learningBusy ? 'Analyzing Trades...' : 'Learn & Adapt Now'}
            </button>
            {lessons.length > 0 && !confirmClearLessons && (
              <button
                type="button"
                onClick={() => setConfirmClearLessons(true)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-2 text-xs text-slate-500 hover:text-red-500"
                title="Clear learned lessons for active style"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
            {confirmClearLessons && (
              <div className="inline-flex items-center gap-1.5 text-xs">
                <button
                  type="button"
                  onClick={handleClearLessons}
                  className="rounded-lg bg-red-600 px-2.5 py-1.5 font-semibold text-white hover:bg-red-500"
                >
                  Confirm Clear
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClearLessons(false)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 px-2 py-1.5"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </div>

        {learningMsg && (
          <div
            className={cn(
              'rounded-lg border p-2.5 text-xs',
              learningMsg.type === 'ok'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
                : learningMsg.type === 'err'
                ? 'border-red-500/30 bg-red-500/10 text-red-500'
                : 'border-sky-500/30 bg-sky-500/10 text-sky-400'
            )}
          >
            {learningMsg.text}
          </div>
        )}

        {lessons.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-800 py-6 px-4 text-center text-xs text-slate-500">
            No lessons saved yet. Start the bot to execute demo trades — Gemini automatically learns every {styleCfg?.learnEveryNTrades ?? 2} closed trade(s), or click <strong>Learn &amp; Adapt Now</strong> after your first closed trade.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-72 overflow-y-auto">
            {lessons.map((l: any) => (
              <div
                key={l.id}
                className={cn(
                  'rounded-lg border p-3 text-xs space-y-1.5',
                  l.active
                    ? 'border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/40'
                    : 'border-slate-200/60 dark:border-slate-800/40 opacity-55'
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                    <span className="font-bold px-1.5 py-0.5 rounded border border-sky-500/40 text-sky-500">
                      {l.category}
                    </span>
                    <span className="text-slate-500">{String(l.tradingStyle).replace('_', ' ')}</span>
                    {l.symbol && <span className="font-semibold text-slate-900 dark:text-white">{l.symbol}</span>}
                    <span className="text-emerald-500">{l.confidencePct}% conf</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleToggleLesson(l.id, !l.active)}
                    className="inline-flex items-center gap-1 text-[10px] text-slate-400 hover:text-slate-200"
                    title={l.active ? 'Archive lesson' : 'Restore lesson'}
                  >
                    <Archive className="w-3 h-3" />
                    {l.active ? 'Active' : 'Archived'}
                  </button>
                </div>
                <p className="text-slate-700 dark:text-slate-200 leading-relaxed">{l.lesson}</p>
                {Array.isArray(l.appliedChanges) && l.appliedChanges.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1 font-mono text-[10px] text-emerald-500">
                    {l.appliedChanges.map((ch: any, idx: number) => (
                      <span key={idx} className="rounded bg-emerald-500/10 border border-emerald-500/20 px-1.5 py-0.5">
                        {ch.key}: {JSON.stringify(ch.before)} → {JSON.stringify(ch.after)}
                      </span>
                    ))}
                  </div>
                )}
                <div className="text-[10px] font-mono text-slate-500">
                  From {l.tradesAnalyzed} trade{l.tradesAnalyzed === 1 ? '' : 's'} · {formatTimeAgo(l.createdAt)}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 5. Day-by-Day Profit Scorecard Table on $2,000 Budget */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <TrendingUp className="w-4 h-4 text-emerald-500" />
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              Daily Profit History (Measured on ${budgetUsd.toLocaleString()} USD Budget)
            </h3>
          </div>
          {perf?.today?.exitBreakdown && (
            <div className="flex flex-wrap gap-2.5 text-[11px] font-mono text-slate-500">
              <span>TP: <strong className="text-emerald-500">{perf.today.exitBreakdown.TAKE_PROFIT || 0}</strong></span>
              <span>Trail: <strong className="text-emerald-400">{perf.today.exitBreakdown.TRAILING_STOP || 0}</strong></span>
              <span>SL: <strong className="text-red-400">{perf.today.exitBreakdown.STOP_LOSS || 0}</strong></span>
              <span>Timeout: <strong className="text-amber-500">{perf.today.exitBreakdown.TIME_STOP || 0}</strong></span>
              <span>Manual: <strong>{perf.today.exitBreakdown.MANUAL || 0}</strong></span>
            </div>
          )}
        </div>

        {/* Per-Style Summary Bar */}
        {Array.isArray(perf?.styleBreakdown) && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs font-mono">
            {perf.styleBreakdown.map((sb: any) => (
              <div key={sb.style} className="rounded-lg border border-slate-200 dark:border-slate-800 px-3 py-2 flex items-center justify-between">
                <div>
                  <div className="font-sans font-semibold text-slate-800 dark:text-slate-200">
                    {STYLE_META[sb.style as TradingStyle]?.label || sb.style}
                  </div>
                  <div className="text-[10px] text-slate-500">
                    {sb.trades} trades · {sb.winRatePct}% WR · avg {formatHoldDuration(sb.avgHoldMin)}
                  </div>
                </div>
                <div className="text-right">
                  <div className={cn('font-bold', sb.netPnl >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                    {formatSignedCurrency(sb.netPnl)}
                  </div>
                  <div className="text-[10px] text-slate-500">
                    {sb.roiOnBudgetPct >= 0 ? '+' : ''}{sb.roiOnBudgetPct}% ROI
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="overflow-x-auto max-h-64">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                <th className="py-2 pr-2">Date (UTC)</th>
                <th className="py-2 pr-2">Primary Style</th>
                <th className="py-2 pr-2 text-right">Trades</th>
                <th className="py-2 pr-2 text-right">W / L</th>
                <th className="py-2 pr-2 text-right">Win %</th>
                <th className="py-2 pr-2 text-right">Avg Hold</th>
                <th className="py-2 pr-2 text-right">Fees</th>
                <th className="py-2 pr-2 text-right">Net P&amp;L</th>
                <th className="py-2 pr-2 text-right">ROI / ${budgetUsd.toLocaleString()}</th>
                <th className="py-2 text-right">ROI / $100k</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 font-mono tabular-nums">
              {(perf?.history || []).map((row: any) => (
                <tr key={row.date}>
                  <td className="py-2 pr-2 font-semibold text-slate-900 dark:text-white">{row.date}</td>
                  <td className="py-2 pr-2 font-sans text-slate-500">{STYLE_META[row.dominantStyle as TradingStyle]?.label || row.dominantStyle}</td>
                  <td className="py-2 pr-2 text-right">{row.trades}</td>
                  <td className="py-2 pr-2 text-right">
                    <span className="text-emerald-500">{row.wins}</span>/<span className="text-red-400">{row.losses}</span>
                  </td>
                  <td className="py-2 pr-2 text-right">{row.winRatePct}%</td>
                  <td className="py-2 pr-2 text-right text-slate-400">{formatHoldDuration(row.avgHoldMinutes)}</td>
                  <td className="py-2 pr-2 text-right text-slate-500">{formatCurrency(row.fees)}</td>
                  <td className={cn('py-2 pr-2 text-right font-semibold', row.realizedPnl >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                    {formatSignedCurrency(row.realizedPnl)}
                  </td>
                  <td className={cn('py-2 pr-2 text-right font-semibold', row.roiOnBudgetPct >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                    {row.roiOnBudgetPct >= 0 ? '+' : ''}{row.roiOnBudgetPct}%
                  </td>
                  <td className="py-2 text-right text-slate-400">
                    {row.roiOnAccountPct >= 0 ? '+' : ''}{row.roiOnAccountPct}%
                  </td>
                </tr>
              ))}
              {(perf?.history || []).length === 0 && (
                <tr>
                  <td colSpan={10} className="py-6 text-center text-slate-500 font-sans">
                    No closed demo trades recorded yet. As trades close each day, your daily profit &amp; ROI on ${budgetUsd.toLocaleString()} will accumulate here.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 6. Manual Paper Order Ticket + Orders & Fills Table */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <form
          onSubmit={handleSubmitOrder}
          className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-3"
        >
          <div className="flex items-center justify-between pb-2 border-b border-slate-200 dark:border-slate-800">
            <h3 className="text-sm font-semibold">Paper Order Ticket</h3>
            <span className="text-[11px] font-mono text-amber-500">Simulated Fill + Risk Check</span>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {(['BUY', 'SELL'] as const).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setOrderForm({ ...orderForm, side: s })}
                className={cn(
                  'py-2 rounded-lg text-xs font-semibold border transition-colors min-h-[40px]',
                  orderForm.side === s
                    ? s === 'BUY'
                      ? 'bg-emerald-500 border-emerald-500 text-slate-950'
                      : 'bg-red-500 border-red-500 text-white'
                    : 'border-slate-200 dark:border-slate-700 text-slate-500'
                )}
              >
                {s}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-3 text-xs">
            <label>
              <span className="text-slate-500">Symbol</span>
              <input
                required
                value={orderForm.symbol}
                onChange={(e) => setOrderForm({ ...orderForm, symbol: e.target.value.toUpperCase() })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono uppercase"
              />
            </label>
            <label>
              <span className="text-slate-500">Order Type</span>
              <select
                value={orderForm.orderType}
                onChange={(e) => setOrderForm({ ...orderForm, orderType: e.target.value as 'MARKET' | 'LIMIT' })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
              >
                <option value="MARKET">MARKET</option>
                <option value="LIMIT">LIMIT</option>
              </select>
            </label>

            <label>
              <span className="text-slate-500">Quantity</span>
              <input
                required
                type="number"
                step="any"
                min="0.0001"
                value={orderForm.qty}
                onChange={(e) => setOrderForm({ ...orderForm, qty: e.target.value })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
              />
            </label>

            {orderForm.orderType === 'LIMIT' ? (
              <label>
                <span className="text-slate-500">Limit Price ($)</span>
                <input
                  required
                  type="number"
                  step="any"
                  value={orderForm.limitPrice}
                  onChange={(e) => setOrderForm({ ...orderForm, limitPrice: e.target.value })}
                  className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
                />
              </label>
            ) : (
              <div className="flex flex-col justify-end pb-2 text-[11px] text-slate-500">
                Buying Power: <span className="font-mono text-slate-900 dark:text-white">{formatCurrency(acct?.buyingPower)}</span>
              </div>
            )}

            <label>
              <span className="text-slate-500">Stop-Loss ($)</span>
              <input
                type="number"
                step="any"
                value={orderForm.stopLoss}
                onChange={(e) => setOrderForm({ ...orderForm, stopLoss: e.target.value })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
              />
            </label>

            <label>
              <span className="text-slate-500">Take-Profit ($)</span>
              <input
                type="number"
                step="any"
                value={orderForm.takeProfit}
                onChange={(e) => setOrderForm({ ...orderForm, takeProfit: e.target.value })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
              />
            </label>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-sky-500 py-2.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 min-h-[42px]"
          >
            {submitting ? 'Validating Risk & Executing...' : `Submit Paper ${orderForm.side} Order`}
          </button>

          {orderMsg && (
            <div className={cn('rounded-lg p-2.5 text-xs', orderMsg.type === 'ok' ? 'bg-emerald-500/10 text-emerald-500' : 'bg-red-500/10 text-red-500')}>
              {orderMsg.text}
            </div>
          )}

          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <span className="text-[11px] text-slate-500">Isolated Paper Ledger</span>
            <button
              type="button"
              onClick={() => setShowResetModal(true)}
              className="inline-flex items-center gap-1 text-xs text-red-500 hover:underline"
            >
              <RotateCcw className="w-3 h-3" />
              Reset Paper Account
            </button>
          </div>
        </form>

        {/* Orders & Fills Table */}
        <div className="lg:col-span-2 rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
          <h3 className="text-sm font-semibold mb-3">Paper Orders &amp; Execution Fills</h3>
          <div className="overflow-x-auto max-h-96">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                  <th className="py-2">Time</th>
                  <th className="py-2">Symbol</th>
                  <th className="py-2">Side / Type</th>
                  <th className="py-2 text-right">Qty</th>
                  <th className="py-2 text-right">Price</th>
                  <th className="py-2 text-right">Fee</th>
                  <th className="py-2 text-right">Status</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((o: any) => (
                  <tr key={o.id} className="border-b border-slate-100 dark:border-slate-800/60">
                    <td className="py-2 font-mono text-slate-500 whitespace-nowrap">{new Date(o.created_at).toLocaleTimeString()}</td>
                    <td className="py-2 font-semibold">{o.symbol}</td>
                    <td className={cn('py-2 font-mono', o.side === 'BUY' ? 'text-emerald-500' : 'text-red-500')}>
                      {o.side} · {o.order_type}
                    </td>
                    <td className="py-2 text-right font-mono">{o.qty}</td>
                    <td className="py-2 text-right font-mono">{formatPrice(o.filled_price || o.limit_price)}</td>
                    <td className="py-2 text-right font-mono text-slate-500">{formatCurrency(o.fee)}</td>
                    <td className="py-2 text-right whitespace-nowrap">
                      <span className={cn('font-mono font-semibold', o.status === 'FILLED' ? 'text-emerald-500' : o.status === 'PENDING' ? 'text-amber-500' : 'text-slate-400')}>
                        {o.status}
                      </span>
                      {o.status === 'PENDING' && (
                        <button
                          onClick={async () => {
                            await apiFetch(`/api/paper/orders/${o.id}/cancel`, { method: 'POST' });
                            load(false);
                          }}
                          className="ml-2 text-red-500 hover:underline inline-flex items-center"
                          title="Cancel pending order"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {orders.length === 0 && (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-500">
                      No paper orders recorded yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* 7. Execution Quality Simulator Telemetry */}
      {execQuality && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                Execution Quality &amp; Market Friction Telemetry
              </h3>
              <p className="text-xs text-slate-500">
                Simulated spread, market impact, latency, liquidity participation caps, and signal-vs-fill slippage tracking.
              </p>
            </div>
            <div className="flex flex-wrap gap-3 text-xs font-mono tabular-nums">
              <span>Orders: <strong>{execQuality.summary?.ordersCount ?? 0}</strong></span>
              <span>Avg Friction: <strong className="text-amber-500">{execQuality.summary?.avgSlippageBps ?? 0} bps</strong></span>
              <span>Avg Latency: <strong>{execQuality.summary?.avgLatencyMs ?? 0} ms</strong></span>
              <span>Partials/Rej: <strong>{execQuality.summary?.partialFills ?? 0}/{execQuality.summary?.rejectedOrExpired ?? 0}</strong></span>
              <span>Total Friction: <strong className="text-red-400">{formatCurrency(execQuality.summary?.totalFrictionDollars ?? 0)}</strong></span>
            </div>
          </div>

          <div className="overflow-x-auto max-h-56">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                  <th className="py-2">Symbol</th>
                  <th className="py-2">Side / Type</th>
                  <th className="py-2 text-right">Req / Fill Qty</th>
                  <th className="py-2 text-right">Signal → Fill</th>
                  <th className="py-2 text-right">Spread + Slip + Impact</th>
                  <th className="py-2 text-right">Latency</th>
                  <th className="py-2 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 font-mono tabular-nums">
                {(execQuality.simulations || []).map((sim: any) => (
                  <tr key={sim.id}>
                    <td className="py-2 font-semibold">{sim.symbol}</td>
                    <td className="py-2">{sim.side} · {sim.order_type}</td>
                    <td className="py-2 text-right">{sim.requested_qty} / {sim.filled_qty}</td>
                    <td className="py-2 text-right">
                      {formatPrice(sim.signal_price)} → {formatPrice(sim.fill_price)}
                    </td>
                    <td className="py-2 text-right text-amber-500">
                      {sim.total_friction_bps} bps (${(Number(sim.spread_cost || 0) + Number(sim.slippage_cost || 0) + Number(sim.impact_cost || 0)).toFixed(2)})
                    </td>
                    <td className="py-2 text-right">{sim.latency_ms} ms</td>
                    <td className={cn('py-2 text-right font-semibold', sim.status === 'FILLED' ? 'text-emerald-500' : sim.status === 'PARTIAL' ? 'text-amber-500' : 'text-red-500')}>
                      {sim.status}
                    </td>
                  </tr>
                ))}
                {(execQuality.simulations || []).length === 0 && (
                  <tr>
                    <td colSpan={7} className="py-6 text-center text-slate-500 font-sans">
                      No simulated execution telemetry yet. Submit a paper order or run a bot scan cycle.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Confirm Paper Account Reset Modal */}
      {showResetModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-5 space-y-4">
            <h3 className="text-base font-bold text-slate-900 dark:text-white">Confirm Paper Account Reset</h3>
            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              This clears all simulated positions, orders, fills, and trade history and resets paper cash to $100,000.00. Type <strong>RESET PAPER ACCOUNT</strong> below to confirm.
            </p>
            <input
              value={resetPhrase}
              onChange={(e) => setResetPhrase(e.target.value)}
              placeholder="RESET PAPER ACCOUNT"
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-xs font-mono"
            />
            <div className="flex justify-end gap-2">
              <button onClick={() => setShowResetModal(false)} className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs">
                Cancel
              </button>
              <button
                onClick={handleReset}
                disabled={resetPhrase !== 'RESET PAPER ACCOUNT'}
                className="px-4 py-2 rounded-lg bg-red-600 disabled:opacity-40 text-white text-xs font-semibold"
              >
                Reset Account
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
