import React, { useEffect, useState } from 'react';
import { Play, Pause, Square, RotateCcw, OctagonAlert, Zap, XCircle, Cpu, ArrowUpRight, Clock } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { formatCurrency, formatPrice, formatSignedCurrency, formatTimeAgo, cn } from '../lib/format';

function formatCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${Math.max(1, mins)}m`;
}

interface PaperTradingPageProps {
  prefillOrder?: { symbol: string; price: number; stopLoss?: number | null; takeProfit?: number | null } | null;
  liveRefreshTick: number;
  onBotAction: () => void;
}

export const PaperTradingPage: React.FC<PaperTradingPageProps> = ({
  prefillOrder,
  liveRefreshTick,
  onBotAction,
}) => {
  const [paperData, setPaperData] = useState<any>(null);
  const [bot, setBot] = useState<any>(null);
  const [execQuality, setExecQuality] = useState<any>(null);
  const [training, setTraining] = useState<any>(null);
  const [trainDuration, setTrainDuration] = useState<number>(7);
  const [trainInterval, setTrainInterval] = useState<number>(5);
  const [trainAutoPromote, setTrainAutoPromote] = useState<boolean>(true);
  const [trainRunBot, setTrainRunBot] = useState<boolean>(true);
  const [trainBusy, setTrainBusy] = useState<boolean>(false);
  const [trainErr, setTrainErr] = useState<string | null>(null);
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

  const load = async () => {
    const [pRes, bRes, eqRes, trRes] = await Promise.all([
      apiFetch('/api/paper/account'),
      apiFetch('/api/bot/state'),
      apiFetch('/api/execution/quality').catch(() => null),
      apiFetch('/api/training/status').catch(() => null),
    ]);
    setPaperData(pRes);
    setBot(bRes);
    setExecQuality(eqRes);
    if (trRes) setTraining(trRes);
  };

  useEffect(() => {
    load();
  }, [liveRefreshTick]);

  useEffect(() => {
    if (prefillOrder) {
      setOrderForm((f) => ({
        ...f,
        symbol: prefillOrder.symbol,
        limitPrice: String(prefillOrder.price),
        stopLoss: prefillOrder.stopLoss ? String(prefillOrder.stopLoss) : String(Number((prefillOrder.price * 0.96).toFixed(2))),
        takeProfit: prefillOrder.takeProfit ? String(prefillOrder.takeProfit) : String(Number((prefillOrder.price * 1.09).toFixed(2))),
      }));
    }
  }, [prefillOrder]);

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
      load();
      onBotAction();
    } catch (err: any) {
      setOrderMsg({ type: 'err', text: err.message });
    } finally {
      setSubmitting(false);
    }
  };

  const handleBotCmd = async (endpoint: string) => {
    await apiFetch(`/api/bot/${endpoint}`, { method: 'POST' });
    await load();
    onBotAction();
  };

  const handleTrainCmd = async (endpoint: 'start' | 'pause' | 'resume' | 'stop' | 'epoch-now') => {
    setTrainBusy(true);
    setTrainErr(null);
    try {
      const res = await apiFetch(`/api/training/${endpoint}`, {
        method: 'POST',
        body:
          endpoint === 'start'
            ? JSON.stringify({
                durationDays: trainDuration,
                intervalMinutes: trainInterval,
                autoPromote: trainAutoPromote,
                runPaperBot: trainRunBot,
              })
            : undefined,
      });
      setTraining(res);
      await load();
      onBotAction();
    } catch (err: any) {
      setTrainErr(err.message || 'Training command failed');
    } finally {
      setTrainBusy(false);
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
      load();
      onBotAction();
    } catch (err: any) {
      setOrderMsg({ type: 'err', text: err.message });
    }
  };

  const acct = paperData?.account;
  const orders = paperData?.orders || [];

  const tSess = training?.session;
  const tIters = training?.iterations || [];
  const tEpochBusy = Boolean(training?.isEpochRunning);
  const tStatus = tSess?.status || 'IDLE';

  return (
    <div className="space-y-5">
      {/* 7-Day Autonomous Self-Training Engine */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <Cpu className="w-4 h-4 text-sky-500 shrink-0" />
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                7-Day Autonomous Self-Training Engine
              </h2>
              <span
                className={cn(
                  'font-mono text-xs font-bold px-2 py-0.5 rounded border',
                  tStatus === 'RUNNING'
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500'
                    : tStatus === 'PAUSED'
                    ? 'border-amber-500/40 bg-amber-500/10 text-amber-500'
                    : tStatus === 'COMPLETED'
                    ? 'border-sky-500/40 bg-sky-500/10 text-sky-500'
                    : 'border-slate-300 dark:border-slate-700 text-slate-500'
                )}
              >
                {tStatus}
              </span>
              {tEpochBusy && (
                <span className="font-mono text-[11px] text-sky-500 animate-pulse">
                  Evaluating Epoch...
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {tSess?.summary ||
                'Continuously evaluates walk-forward strategy variants, promotes audited risk-adjusted winners, and runs automated paper trading nonstop for the selected campaign window.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {tStatus !== 'RUNNING' && tStatus !== 'PAUSED' ? (
              <button
                type="button"
                disabled={trainBusy}
                onClick={() => handleTrainCmd('start')}
                className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50 min-h-[40px]"
              >
                <Play className="w-3.5 h-3.5" />
                Start {trainDuration}-Day Auto-Training
              </button>
            ) : tStatus === 'PAUSED' ? (
              <button
                type="button"
                disabled={trainBusy}
                onClick={() => handleTrainCmd('resume')}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50 min-h-[40px]"
              >
                <Play className="w-3.5 h-3.5" />
                Resume Campaign
              </button>
            ) : (
              <button
                type="button"
                disabled={trainBusy}
                onClick={() => handleTrainCmd('pause')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2 text-xs font-semibold text-amber-500 hover:bg-amber-500/20 disabled:opacity-50 min-h-[40px]"
              >
                <Pause className="w-3.5 h-3.5" />
                Pause
              </button>
            )}

            {(tStatus === 'RUNNING' || tStatus === 'PAUSED') && (
              <>
                <button
                  type="button"
                  disabled={trainBusy}
                  onClick={() => handleTrainCmd('stop')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 min-h-[40px]"
                >
                  <Square className="w-3.5 h-3.5" />
                  Stop
                </button>
                <button
                  type="button"
                  disabled={trainBusy || tEpochBusy}
                  onClick={() => handleTrainCmd('epoch-now')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs font-semibold text-sky-500 hover:bg-sky-500/20 disabled:opacity-50 min-h-[40px]"
                >
                  <Zap className="w-3.5 h-3.5" />
                  Run Epoch Now
                </button>
              </>
            )}
          </div>
        </div>

        {/* Campaign Configuration (editable when idle/stopped/completed) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <label className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 flex flex-col justify-between">
            <span className="text-slate-500">Campaign Duration</span>
            <select
              disabled={tStatus === 'RUNNING' || tStatus === 'PAUSED'}
              value={tStatus === 'RUNNING' || tStatus === 'PAUSED' ? tSess?.durationDays : trainDuration}
              onChange={(e) => setTrainDuration(Number(e.target.value))}
              className="mt-1 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1.5 font-mono disabled:opacity-60"
            >
              <option value={1}>1 Day (24h)</option>
              <option value={3}>3 Days (72h)</option>
              <option value={7}>7 Days (168h Non-Stop)</option>
              <option value={14}>14 Days (336h)</option>
            </select>
          </label>

          <label className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 flex flex-col justify-between">
            <span className="text-slate-500">Walk-Forward Epoch Interval</span>
            <select
              disabled={tStatus === 'RUNNING' || tStatus === 'PAUSED'}
              value={tStatus === 'RUNNING' || tStatus === 'PAUSED' ? tSess?.intervalMinutes : trainInterval}
              onChange={(e) => setTrainInterval(Number(e.target.value))}
              className="mt-1 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1.5 font-mono disabled:opacity-60"
            >
              <option value={2}>Every 2 min (Fast)</option>
              <option value={5}>Every 5 min (Balanced)</option>
              <option value={15}>Every 15 min</option>
              <option value={30}>Every 30 min</option>
            </select>
          </label>

          <label className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 flex items-center justify-between gap-2 cursor-pointer">
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">Auto-Promote Winners</div>
              <div className="text-[11px] text-slate-500">Pass OOS &amp; DD gates only</div>
            </div>
            <input
              type="checkbox"
              disabled={tStatus === 'RUNNING' || tStatus === 'PAUSED'}
              checked={tStatus === 'RUNNING' || tStatus === 'PAUSED' ? Boolean(tSess?.autoPromote) : trainAutoPromote}
              onChange={(e) => setTrainAutoPromote(e.target.checked)}
              className="h-4 w-4 accent-sky-500"
            />
          </label>

          <label className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 flex items-center justify-between gap-2 cursor-pointer">
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">Run Paper Bot Non-Stop</div>
              <div className="text-[11px] text-slate-500">Sync execution with Kill Switch</div>
            </div>
            <input
              type="checkbox"
              disabled={tStatus === 'RUNNING' || tStatus === 'PAUSED'}
              checked={tStatus === 'RUNNING' || tStatus === 'PAUSED' ? Boolean(tSess?.runPaperBot) : trainRunBot}
              onChange={(e) => setTrainRunBot(e.target.checked)}
              className="h-4 w-4 accent-emerald-500"
            />
          </label>
        </div>

        {/* Countdown & Progress */}
        {tSess && (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 text-slate-500">
                  <Clock className="w-3.5 h-3.5 text-sky-500" />
                  {tStatus === 'RUNNING'
                    ? `${formatCountdown(tSess.remainingMs)} remaining until ${new Date(tSess.targetEndAt).toLocaleString()}`
                    : tStatus === 'COMPLETED'
                    ? `Completed ${tSess.durationDays}-day campaign`
                    : `Target end: ${new Date(tSess.targetEndAt).toLocaleString()}`}
                </span>
                <span className="font-mono font-semibold text-slate-900 dark:text-white">
                  {tSess.progressPct}%
                </span>
              </div>
              <div className="h-2 w-full rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                <div
                  className={cn(
                    'h-full transition-all duration-500',
                    tStatus === 'COMPLETED' ? 'bg-sky-500' : 'bg-emerald-500'
                  )}
                  style={{ width: `${Math.min(100, Math.max(2, tSess.progressPct || 0))}%` }}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                <span className="text-slate-500">Epochs Run</span>
                <div className="mt-0.5 font-mono font-semibold text-sm text-slate-900 dark:text-white">
                  {tSess.epochsCompleted}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                <span className="text-slate-500">Strategies Upgraded</span>
                <div className="mt-0.5 font-mono font-semibold text-sm text-emerald-500">
                  {tSess.promotionsCount}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                <span className="text-slate-500">Bot Cycles</span>
                <div className="mt-0.5 font-mono font-semibold text-sm text-slate-900 dark:text-white">
                  {tSess.botCyclesCompleted ?? 0}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                <span className="text-slate-500">Next Epoch</span>
                <div className="mt-0.5 font-mono text-xs text-slate-700 dark:text-slate-300">
                  {tSess.nextEpochAt ? new Date(tSess.nextEpochAt).toLocaleTimeString() : '—'}
                </div>
              </div>
            </div>
          </div>
        )}

        {trainErr && (
          <div className="rounded-lg bg-red-500/10 border border-red-500/30 p-2.5 text-xs text-red-500">
            {trainErr}
          </div>
        )}

        <p className="text-[11px] text-slate-500">
          State &amp; remaining duration persist in SQLite WAL and resume automatically across server restarts. Continuous 24/7 execution requires keeping the backend process active rather than idling to sleep.
        </p>

        {/* Training Epoch History Table */}
        {tIters.length > 0 && (
          <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
            <h3 className="text-xs font-semibold text-slate-500 mb-2">
              Walk-Forward Training Epoch History
            </h3>
            <div className="overflow-x-auto max-h-60">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                    <th className="py-2 pr-2">Epoch</th>
                    <th className="py-2 pr-2">Strategy</th>
                    <th className="py-2 pr-2">Regime</th>
                    <th className="py-2 pr-2 text-right">Score Δ</th>
                    <th className="py-2 pr-2 text-right">OOS Sharpe / Ret / DD</th>
                    <th className="py-2 pr-2 text-right">Verdict</th>
                    <th className="py-2 text-right">Outcome</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 font-mono tabular-nums">
                  {tIters.map((it: any) => (
                    <tr key={it.id}>
                      <td className="py-2 pr-2 text-slate-500">#{it.epochNum}</td>
                      <td className="py-2 pr-2 font-sans font-medium text-slate-900 dark:text-white whitespace-nowrap">
                        {it.strategyName}
                      </td>
                      <td className="py-2 pr-2 text-[11px] text-slate-400">{it.regimeContext}</td>
                      <td className="py-2 pr-2 text-right whitespace-nowrap">
                        {it.incumbentScore} →{' '}
                        <span className={it.candidateScore > it.incumbentScore ? 'text-emerald-500 font-semibold' : ''}>
                          {it.candidateScore}
                        </span>
                      </td>
                      <td className="py-2 pr-2 text-right whitespace-nowrap">
                        {it.candidateOosSharpe} / {it.candidateOosReturnPct}% / -{it.candidateOosDrawdownPct}%
                      </td>
                      <td
                        className={cn(
                          'py-2 pr-2 text-right font-semibold',
                          it.verdict === 'PASS'
                            ? 'text-emerald-500'
                            : it.verdict === 'CONDITIONAL'
                            ? 'text-amber-500'
                            : 'text-red-500'
                        )}
                      >
                        {it.verdict}
                      </td>
                      <td className="py-2 text-right whitespace-nowrap">
                        {it.promoted ? (
                          <span className="inline-flex items-center gap-0.5 text-emerald-500 font-semibold">
                            <ArrowUpRight className="w-3 h-3" />
                            Promoted v{it.newVersion}
                          </span>
                        ) : (
                          <span className="text-slate-400">Kept v{it.previousVersion}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Automated Trading Bot Control Centre */}
      {bot && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
            <div>
              <div className="flex items-center gap-2.5">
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
                  onClick={() => handleBotCmd('start')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 min-h-[40px]"
                >
                  <Play className="w-3.5 h-3.5" />
                  Start Bot
                </button>
              ) : bot.status === 'PAUSED' ? (
                <button
                  onClick={() => handleBotCmd('resume')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 min-h-[40px]"
                >
                  <Play className="w-3.5 h-3.5" />
                  Resume
                </button>
              ) : (
                <button
                  onClick={() => handleBotCmd('pause')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2 text-xs font-semibold text-amber-500 hover:bg-amber-500/20 min-h-[40px]"
                >
                  <Pause className="w-3.5 h-3.5" />
                  Pause
                </button>
              )}

              <button
                onClick={() => handleBotCmd('stop')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 min-h-[40px]"
              >
                <Square className="w-3.5 h-3.5" />
                Stop
              </button>

              <button
                onClick={() => handleBotCmd('scan-now')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs font-semibold text-sky-500 hover:bg-sky-500/20 min-h-[40px]"
              >
                <Zap className="w-3.5 h-3.5" />
                Run Scan Cycle
              </button>

              <button
                onClick={() => handleBotCmd('kill-switch')}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-2 text-xs font-semibold text-white hover:bg-red-500 min-h-[40px]"
              >
                <OctagonAlert className="w-3.5 h-3.5" />
                Kill Switch
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs">
            <div>
              <span className="text-slate-500">Current Strategy</span>
              <div className="mt-0.5 font-medium text-slate-900 dark:text-white">{bot.currentStrategy}</div>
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
              <span className="text-slate-500">Trades Today / Errors</span>
              <div className="mt-0.5 font-mono">{bot.tradeCountToday} / {bot.errorCount}</div>
            </div>
            <div>
              <span className="text-slate-500">Today's Paper P&L</span>
              <div className={cn('mt-0.5 font-mono font-semibold', bot.todayPnl >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                {formatSignedCurrency(bot.todayPnl)}
              </div>
            </div>
          </div>

          {/* Bot Decision Logs */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2">
            <div>
              <h3 className="text-xs font-semibold text-slate-500 mb-2">Recent Signals & Risk Verdicts</h3>
              <div className="max-h-44 overflow-y-auto space-y-2 text-xs">
                {(bot.recentSignals || []).length === 0 ? (
                  <p className="text-slate-500">Click "Run Scan Cycle" or "Start Bot" to generate strategy signals.</p>
                ) : (
                  bot.recentSignals.map((sig: any) => (
                    <div key={sig.id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                      <div className="flex items-center justify-between font-medium">
                        <span>{sig.action} {sig.symbol} @ {formatPrice(sig.price)}</span>
                        <span className={cn('font-mono text-[11px]', sig.risk_approved ? 'text-emerald-500' : 'text-red-500')}>
                          {sig.risk_approved ? 'RISK APPROVED' : 'RISK VETOED'}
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
              <h3 className="text-xs font-semibold text-slate-500 mb-2">Bot Execution & Audit Logs</h3>
              <div className="max-h-44 overflow-y-auto space-y-1.5 text-xs font-mono">
                {(bot.logs || []).map((l: any) => (
                  <div key={l.id} className="border-b border-slate-100 dark:border-slate-800/60 pb-1">
                    <span className="text-slate-400">{new Date(l.created_at).toLocaleTimeString()}</span>{' '}
                    <span className={l.level === 'ERROR' ? 'text-red-500' : l.level === 'WARN' ? 'text-amber-500' : 'text-sky-500'}>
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

      {/* Manual Paper Order Ticket + Account Summary */}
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
          <h3 className="text-sm font-semibold mb-3">Paper Orders & Execution Fills</h3>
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
                            load();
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

      {/* Execution Quality Simulator Telemetry */}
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
