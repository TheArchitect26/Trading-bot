import React, { useEffect, useState } from 'react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  BarChart,
  Bar,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import { RefreshCw, ArrowUpRight, Play, Square, BrainCircuit } from 'lucide-react';
import { apiFetch } from '../lib/api';
import {
  formatCurrency,
  formatPrice,
  formatSignedCurrency,
  formatPct,
  formatTimeAgo,
  cn,
} from '../lib/format';
import { NavModuleId } from '../config/brand';
import { InfoTooltip } from '../components/InfoTooltip';

interface OverviewPageProps {
  onOpenAsset: (symbol: string) => void;
  onNavigate: (mod: NavModuleId) => void;
  liveRefreshTick: number;
}

const ALLOC_COLORS = ['#38BDF8', '#10B981', '#F59E0B', '#A855F7', '#EC4899', '#64748B'];

export const OverviewPage: React.FC<OverviewPageProps> = ({
  onOpenAsset,
  onNavigate,
  liveRefreshTick,
}) => {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [botBusy, setBotBusy] = useState(false);
  const [botErr, setBotErr] = useState('');

  const load = async () => {
    try {
      setError('');
      const res = await apiFetch('/api/overview');
      setData(res);
    } catch (err: any) {
      setError(err.message || 'Failed to load overview');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [liveRefreshTick]);

  const overviewBotStatus = data?.botStatus?.status;
  useEffect(() => {
    if (!overviewBotStatus || ['STOPPED', 'PAUSED', 'OFFLINE', 'ERROR'].includes(overviewBotStatus)) {
      return;
    }
    const id = window.setInterval(() => {
      void load();
    }, 4500);
    return () => window.clearInterval(id);
  }, [overviewBotStatus]);

  const handleToggleBot = async () => {
    const canStart = ['STOPPED', 'PAUSED', 'OFFLINE', 'ERROR'].includes(data?.botStatus?.status || 'STOPPED');
    setBotBusy(true);
    setBotErr('');
    try {
      await apiFetch(canStart ? '/api/bot/start' : '/api/bot/stop', { method: 'POST' });
      await load();
      if (canStart) {
        window.setTimeout(() => { void load(); }, 2500);
        window.setTimeout(() => { void load(); }, 5500);
      }
    } catch (err: any) {
      setBotErr(err.message || 'Failed to toggle bot state');
    } finally {
      setBotBusy(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="h-24 rounded-xl bg-slate-200 dark:bg-slate-800/60 animate-pulse" />
          ))}
        </div>
        <div className="h-72 rounded-xl bg-slate-200 dark:bg-slate-800/60 animate-pulse" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-5 text-sm text-red-500 flex items-center justify-between">
        <span>{error}</span>
        <button onClick={load} className="px-3 py-1.5 rounded-lg bg-red-500 text-white text-xs font-medium">
          Retry
        </button>
      </div>
    );
  }

  const acct = data.account;
  const m = data.metrics;
  const curve = data.equityCurve || [];
  const positions = acct.positions || [];

  const allocationData = [
    { name: 'Cash Reserve', value: acct.cashBalance },
    ...positions.map((p: any) => ({ name: p.symbol, value: p.marketValue })),
  ].filter((x) => x.value > 0);

  return (
    <div className="space-y-6">
      {/* Top Action & Simulation Notice Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
        <div>
          <div className="text-xs text-slate-500 dark:text-slate-400">
            Paper Account · {data.dataMode === 'live_api' ? 'Massive Live Market Feed' : 'Demo Simulated Market Data'}
            {data._fromOfflineCache && ` · Cached (${formatTimeAgo(data._cachedAt)})`}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            disabled={botBusy}
            onClick={handleToggleBot}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold min-h-[38px] disabled:opacity-50',
              ['STOPPED', 'PAUSED', 'OFFLINE', 'ERROR'].includes(data.botStatus.status)
                ? 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
                : 'border border-amber-500/40 bg-amber-500/10 text-amber-500 hover:bg-amber-500/20'
            )}
          >
            {['STOPPED', 'PAUSED', 'OFFLINE', 'ERROR'].includes(data.botStatus.status) ? (
              <>
                <Play className="w-3.5 h-3.5" /> {botBusy ? 'Starting...' : 'Start Bot'}
              </>
            ) : (
              <>
                <Square className="w-3.5 h-3.5" /> {botBusy ? 'Stopping...' : 'Stop Bot'}
              </>
            )}
          </button>
          <button
            onClick={() => onNavigate('ai_analyst')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 min-h-[38px]"
          >
            <BrainCircuit className="w-3.5 h-3.5 text-sky-500" />
            Ask AI Analyst
          </button>
          <button
            onClick={load}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 min-h-[38px]"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>
      </div>
      {botErr && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-500">
          {botErr}
        </div>
      )}

      {/* Primary KPI Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        {[
          { label: 'Total Portfolio Value', val: formatCurrency(acct.totalEquity), sub: `Start ${formatCurrency(acct.startingBalance)}` },
          { label: 'Available Cash', val: formatCurrency(acct.cashBalance), sub: `Buying power ${formatCurrency(acct.buyingPower)}` },
          {
            label: 'Daily P&L',
            val: formatSignedCurrency(acct.dailyPnl),
            sub: `Drawdown ${acct.drawdownPct.toFixed(2)}%`,
            tone: acct.dailyPnl >= 0 ? 'pos' : 'neg',
          },
          {
            label: 'Total Return',
            val: `${formatSignedCurrency(acct.totalPnl)} (${formatPct(acct.returnPct)})`,
            sub: `Realized ${formatSignedCurrency(acct.realizedPnl)}`,
            tone: acct.totalPnl >= 0 ? 'pos' : 'neg',
          },
          {
            label: 'Unrealized P&L',
            val: formatSignedCurrency(acct.unrealizedPnl),
            sub: `${positions.length} active · ${m.openOrdersCount} open orders`,
            tone: acct.unrealizedPnl >= 0 ? 'pos' : 'neg',
          },
        ].map((k) => (
          <div
            key={k.label}
            className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4"
          >
            <div className="text-xs text-slate-500 dark:text-slate-400">{k.label}</div>
            <div
              className={cn(
                'mt-1.5 text-lg sm:text-xl font-bold font-mono tabular-nums truncate',
                k.tone === 'pos'
                  ? 'text-emerald-500'
                  : k.tone === 'neg'
                  ? 'text-red-500'
                  : 'text-slate-900 dark:text-white'
              )}
            >
              {k.val}
            </div>
            <div className="mt-1 text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
              {k.sub}
            </div>
          </div>
        ))}
      </div>

      {/* Secondary Performance & Risk Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {[
          { label: 'Win Rate', val: `${m.winRate}%`, tip: 'Percentage of closed paper trades with positive net P&L.' },
          { label: 'Profit Factor', val: String(m.profitFactor), tip: 'Gross profits divided by gross losses across closed trades.' },
          { label: 'Avg Winning Trade', val: formatCurrency(m.avgWin), tip: 'Mean net dollar gain on winning trades.' },
          { label: 'Avg Losing Trade', val: `-${formatCurrency(m.avgLoss)}`, tip: 'Mean net dollar loss on losing trades.' },
          { label: 'Risk Exposure', val: `${m.riskExposurePct}%`, tip: 'Invested market value divided by total paper equity.' },
          { label: 'Bot Status', val: data.botStatus.killSwitchActive ? 'KILLED' : data.botStatus.status, tip: 'Current state of the automated paper-trading engine.' },
        ].map((stat) => (
          <div
            key={stat.label}
            className="rounded-lg border border-slate-200 dark:border-slate-800/80 bg-white/70 dark:bg-[#0C111D] px-3.5 py-2.5"
          >
            <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center">
              <span className="truncate">{stat.label}</span>
              <InfoTooltip text={stat.tip} />
            </div>
            <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
              {stat.val}
            </div>
          </div>
        ))}
      </div>

      {/* Market Regime Intelligence Strip */}
      {data.marketRegime && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-slate-500">Benchmark Regime (SPY):</span>
            <span className="font-mono font-bold text-sky-500">{data.marketRegime.regime}</span>
            <span className="font-mono text-slate-500">Vol: {data.marketRegime.volatilityClass}</span>
            <span className="font-mono text-slate-500">Env: {data.marketRegime.riskEnvironment}</span>
            <span className="font-mono text-slate-500">Risk Mult: {(data.marketRegime.riskMultiplier * 100).toFixed(0)}%</span>
          </div>
          <button
            onClick={() => onNavigate('regime')}
            className="text-sky-500 hover:underline font-medium self-start sm:self-auto"
          >
            Open Regime Intelligence
          </button>
        </div>
      )}

      {/* Charts Row: Equity Curve + Portfolio Allocation */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Portfolio Equity Curve</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">Daily paper equity progression (USD)</p>
            </div>
            <span className="text-xs font-mono text-slate-500 dark:text-slate-400">{curve.length} sessions</span>
          </div>
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={curve}>
                <defs>
                  <linearGradient id="eqCurveGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#10B981" stopOpacity={0.28} />
                    <stop offset="95%" stopColor="#10B981" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.12)" />
                <XAxis dataKey="date" tick={{ fontSize: 11, fill: '#64748B' }} minTickGap={20} />
                <YAxis
                  domain={['auto', 'auto']}
                  tick={{ fontSize: 11, fill: '#64748B' }}
                  tickFormatter={(v) => `$${(v / 1000).toFixed(1)}k`}
                  width={56}
                />
                <Tooltip
                  contentStyle={{ backgroundColor: '#0F1623', borderColor: '#1E293B', borderRadius: 8, fontSize: 12, color: '#F1F5F9' }}
                  formatter={(v: any) => [formatCurrency(Number(v)), 'Equity']}
                />
                <Area type="monotone" dataKey="equity" stroke="#10B981" strokeWidth={2} fill="url(#eqCurveGrad)" />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 flex flex-col">
          <div className="mb-2">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Portfolio Allocation</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">Cash vs active paper positions</p>
          </div>
          <div className="h-44 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie data={allocationData} dataKey="value" nameKey="name" innerRadius={42} outerRadius={68} paddingAngle={2}>
                  {allocationData.map((_: any, idx: number) => (
                    <Cell key={idx} fill={ALLOC_COLORS[idx % ALLOC_COLORS.length]} />
                  ))}
                </Pie>
                <Tooltip
                  contentStyle={{ backgroundColor: '#0F1623', borderColor: '#1E293B', borderRadius: 8, fontSize: 12, color: '#F1F5F9' }}
                  formatter={(v: any) => formatCurrency(Number(v))}
                />
              </PieChart>
            </ResponsiveContainer>
          </div>
          <div className="mt-2 space-y-1.5 text-xs">
            {allocationData.map((a, idx) => (
              <div key={a.name} className="flex items-center justify-between">
                <span className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
                  <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: ALLOC_COLORS[idx % ALLOC_COLORS.length] }} />
                  {a.name}
                </span>
                <span className="font-mono tabular-nums text-slate-900 dark:text-white">
                  {((a.value / Math.max(1, acct.totalEquity)) * 100).toFixed(1)}%
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Daily Performance Bar Chart & P&L Calendar */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white mb-1">Daily Performance</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">Session-by-session simulated daily P&L</p>
          <div className="h-48 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={curve.slice(-20)}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.12)" />
                <XAxis dataKey="date" tick={{ fontSize: 10, fill: '#64748B' }} tickFormatter={(d) => d.slice(5)} />
                <YAxis tick={{ fontSize: 10, fill: '#64748B' }} width={46} />
                <Tooltip
                  contentStyle={{ backgroundColor: '#0F1623', borderColor: '#1E293B', borderRadius: 8, fontSize: 12, color: '#F1F5F9' }}
                  formatter={(v: any) => [formatSignedCurrency(Number(v)), 'Daily P&L']}
                />
                <Bar dataKey="dailyPnl">
                  {curve.slice(-20).map((entry: any, idx: number) => (
                    <Cell key={idx} fill={entry.dailyPnl >= 0 ? '#10B981' : '#EF4444'} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">P&L Calendar</h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">Recent 30 trading days</p>
            </div>
            <span className="text-xs font-mono text-slate-500">Green = Gain · Red = Loss</span>
          </div>
          <div className="grid grid-cols-6 sm:grid-cols-10 gap-1.5">
            {curve.slice(-30).map((day: any) => {
              const pos = day.dailyPnl >= 0;
              return (
                <div
                  key={day.date}
                  title={`${day.date}: ${formatSignedCurrency(day.dailyPnl)}`}
                  className={cn(
                    'rounded-md p-1.5 text-center border text-[10px] font-mono tabular-nums',
                    pos
                      ? 'bg-emerald-500/12 border-emerald-500/30 text-emerald-500'
                      : 'bg-red-500/12 border-red-500/30 text-red-500'
                  )}
                >
                  <div className="text-[9px] opacity-75">{day.date.slice(5)}</div>
                  <div className="font-semibold truncate">{day.dailyPnl >= 0 ? `+${Math.round(day.dailyPnl)}` : Math.round(day.dailyPnl)}</div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Top Momentum Opportunities + Current Positions */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Top Momentum Opportunities</h2>
            <button onClick={() => onNavigate('scanner')} className="text-xs text-sky-500 hover:underline">
              Open Scanner
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                  <th className="py-2 font-medium">Asset</th>
                  <th className="py-2 font-medium text-right">Price</th>
                  <th className="py-2 font-medium text-right">24h</th>
                  <th className="py-2 font-medium text-right">Score</th>
                  <th className="py-2 font-medium text-right">Signal</th>
                </tr>
              </thead>
              <tbody>
                {(data.topOpportunities || []).map((item: any) => (
                  <tr
                    key={item.symbol}
                    onClick={() => onOpenAsset(item.symbol)}
                    className="border-b border-slate-100 dark:border-slate-800/60 hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer"
                  >
                    <td className="py-2.5">
                      <div className="font-semibold text-slate-900 dark:text-white">{item.symbol}</div>
                      <div className="text-[11px] text-slate-500 truncate max-w-[140px]">{item.name}</div>
                    </td>
                    <td className="py-2.5 text-right font-mono tabular-nums">{formatPrice(item.lastPrice)}</td>
                    <td className={cn('py-2.5 text-right font-mono tabular-nums', item.dailyChangePct >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                      {formatPct(item.dailyChangePct)}
                    </td>
                    <td className="py-2.5 text-right font-mono font-semibold text-sky-500">{item.opportunityScore}</td>
                    <td className="py-2.5 text-right font-mono font-medium text-slate-700 dark:text-slate-200">{item.signal}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Current Paper Positions</h2>
            <button onClick={() => onNavigate('portfolio')} className="text-xs text-sky-500 hover:underline">
              View Portfolio
            </button>
          </div>
          {positions.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-500">
              No active paper positions. Place a paper trade or start the automated bot.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                    <th className="py-2 font-medium">Symbol</th>
                    <th className="py-2 font-medium text-right">Qty</th>
                    <th className="py-2 font-medium text-right">Entry</th>
                    <th className="py-2 font-medium text-right">Mark</th>
                    <th className="py-2 font-medium text-right">Unrealized P&L</th>
                  </tr>
                </thead>
                <tbody>
                  {positions.map((p: any) => (
                    <tr
                      key={p.id}
                      onClick={() => onOpenAsset(p.symbol)}
                      className="border-b border-slate-100 dark:border-slate-800/60 hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer"
                    >
                      <td className="py-2.5">
                        <div className="font-semibold text-slate-900 dark:text-white">{p.symbol}</div>
                        <div className="text-[11px] text-slate-500">{p.strategyName || 'Manual'}</div>
                      </td>
                      <td className="py-2.5 text-right font-mono tabular-nums">{p.qty}</td>
                      <td className="py-2.5 text-right font-mono tabular-nums">{formatPrice(p.avgEntryPrice)}</td>
                      <td className="py-2.5 text-right font-mono tabular-nums">{formatPrice(p.currentPrice)}</td>
                      <td className={cn('py-2.5 text-right font-mono tabular-nums font-semibold', p.unrealizedPnl >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                        {formatSignedCurrency(p.unrealizedPnl)} ({formatPct(p.unrealizedPnlPct)})
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Bottom Widgets: Market Overview, Signals, Strategy Status, Recent Trades & Alerts */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {/* Market Overview & Strategy Status */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-2">Market Overview</h3>
            <div className="grid grid-cols-2 gap-2">
              {(data.marketOverview || []).map((bm: any) => (
                <button
                  key={bm.symbol}
                  onClick={() => onOpenAsset(bm.symbol)}
                  className="text-left rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 hover:border-sky-500/40 transition-colors"
                >
                  <div className="flex items-center justify-between text-xs font-semibold">
                    <span>{bm.symbol}</span>
                    <ArrowUpRight className="w-3.5 h-3.5 text-slate-400" />
                  </div>
                  <div className="mt-1 text-sm font-mono tabular-nums text-slate-900 dark:text-white">
                    {formatPrice(bm.lastPrice)}
                  </div>
                  <div className={cn('text-[11px] font-mono tabular-nums', bm.dailyChangePct >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                    {formatPct(bm.dailyChangePct)}
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div className="pt-3 border-t border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Strategy Status</h3>
              <button onClick={() => onNavigate('strategies')} className="text-xs text-sky-500 hover:underline">
                Manage
              </button>
            </div>
            <div className="space-y-1.5 text-xs">
              {(data.strategies || []).slice(0, 5).map((s: any) => (
                <div key={s.id} className="flex items-center justify-between py-1">
                  <span className="text-slate-700 dark:text-slate-300 truncate">{s.name}</span>
                  <span className={cn('font-mono text-[11px]', s.enabled ? 'text-emerald-500' : 'text-slate-400')}>
                    {s.enabled ? `ACTIVE · v${s.version}` : 'DISABLED'}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Recently Generated Signals & Bot Controls */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between mb-2.5">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Recent Bot Signals</h3>
              <button onClick={() => onNavigate('paper_trading')} className="text-xs text-sky-500 hover:underline">
                Bot Control
              </button>
            </div>
            {(data.recentSignals || []).length === 0 ? (
              <p className="text-xs text-slate-500 py-4">
                No bot signals generated yet. Start the bot or run a manual scan cycle in Paper Trading.
              </p>
            ) : (
              <div className="space-y-2.5">
                {data.recentSignals.slice(0, 4).map((sig: any) => (
                  <div key={sig.id} className="border-b border-slate-100 dark:border-slate-800/60 pb-2 text-xs last:border-none">
                    <div className="flex items-center justify-between font-medium">
                      <span className="text-slate-900 dark:text-white">
                        {sig.action} {sig.symbol} @ {formatPrice(sig.price)}
                      </span>
                      <span className={cn('font-mono text-[11px]', sig.risk_approved ? 'text-emerald-500' : 'text-amber-500')}>
                        {sig.risk_approved ? 'APPROVED' : 'VETOED'}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                      {sig.strategy_name} · {sig.reasoning}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="mt-4 pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
            <span className="text-xs text-slate-500 truncate">{data.botStatus.currentActivity}</span>
            <button
              disabled={botBusy}
              onClick={handleToggleBot}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-1.5 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0 disabled:opacity-50"
            >
              {['STOPPED', 'PAUSED', 'OFFLINE', 'ERROR'].includes(data.botStatus.status) ? (
                <>
                  <Play className="w-3 h-3 text-emerald-500" /> Start Bot
                </>
              ) : (
                <>
                  <Square className="w-3 h-3 text-amber-500" /> Stop Bot
                </>
              )}
            </button>
          </div>
        </div>

        {/* Latest Alerts & Recent Trades */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-4">
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Latest Alerts</h3>
              <button onClick={() => onNavigate('alerts')} className="text-xs text-sky-500 hover:underline">
                All Alerts
              </button>
            </div>
            <div className="space-y-2 text-xs">
              {(data.latestAlerts || []).slice(0, 3).map((al: any) => (
                <div key={al.id} className="border-b border-slate-100 dark:border-slate-800/60 pb-1.5 last:border-none">
                  <div className="font-medium text-slate-800 dark:text-slate-200">{al.title}</div>
                  <div className="text-[11px] text-slate-500 truncate">{al.message}</div>
                </div>
              ))}
            </div>
          </div>

          <div className="pt-3 border-t border-slate-200 dark:border-slate-800">
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Recent Closed Trades</h3>
              <button onClick={() => onNavigate('trades')} className="text-xs text-sky-500 hover:underline">
                Journal
              </button>
            </div>
            <div className="space-y-1.5 text-xs">
              {(data.recentTrades || []).slice(0, 4).map((tr: any) => (
                <div key={tr.id} className="flex items-center justify-between">
                  <span className="text-slate-700 dark:text-slate-300">
                    {tr.symbol} · <span className="text-slate-500">{tr.exit_reason}</span>
                  </span>
                  <span className={cn('font-mono tabular-nums font-semibold', tr.pnl >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                    {formatSignedCurrency(tr.pnl)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
