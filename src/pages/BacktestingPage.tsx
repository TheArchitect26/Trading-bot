import React, { useEffect, useState } from 'react';
import { Play, AlertCircle, Dice5 } from 'lucide-react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  LineChart,
  Line,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Legend,
} from 'recharts';
import { apiFetch } from '../lib/api';
import { formatCurrency, formatPrice, formatSignedCurrency, formatPct, cn } from '../lib/format';

interface BacktestingPageProps {
  initialStrategyId?: string;
}

export const BacktestingPage: React.FC<BacktestingPageProps> = ({ initialStrategyId }) => {
  const [strategies, setStrategies] = useState<any[]>([]);
  const [savedRuns, setSavedRuns] = useState<any[]>([]);
  const [activeResult, setActiveResult] = useState<any>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');

  const [mcResult, setMcResult] = useState<any>(null);
  const [mcRuns, setMcRuns] = useState<any[]>([]);
  const [mcRunning, setMcRunning] = useState(false);
  const [mcError, setMcError] = useState('');
  const [mcConfig, setMcConfig] = useState({
    method: 'block_bootstrap',
    simulations: 500,
    blockSize: 3,
    horizonTrades: 50,
    seed: 42,
    source: 'active_backtest',
  });

  const [form, setForm] = useState({
    strategyId: initialStrategyId || 'strat_momentum',
    symbolsText: 'NVDA, AAPL, MSFT, META',
    timeframe: '1D',
    periodDays: 200,
    initialCapital: 100000,
    feeBps: 5,
    slippageBps: 5,
    positionSizePct: 20,
    stopLossPct: 3.5,
    takeProfitPct: 9.0,
    trailingStopPct: 0,
    maxOpenPositions: 4,
  });

  const loadMeta = async () => {
    const [stratRes, btRes, mcRes] = await Promise.all([
      apiFetch('/api/strategies'),
      apiFetch('/api/backtests'),
      apiFetch('/api/monte-carlo/runs').catch(() => ({ runs: [] })),
    ]);
    setStrategies(stratRes.strategies || []);
    const runs = btRes.backtests || [];
    setSavedRuns(runs);
    if (runs.length > 0 && !activeResult) {
      setActiveResult(runs[0].result);
    }
    const mRuns = mcRes.runs || [];
    setMcRuns(mRuns);
    if (mRuns.length > 0 && !mcResult) {
      setMcResult(mRuns[0]);
    }
  };

  useEffect(() => {
    loadMeta();
  }, []);

  useEffect(() => {
    if (initialStrategyId) setForm((f) => ({ ...f, strategyId: initialStrategyId }));
  }, [initialStrategyId]);

  const handleRun = async (e: React.FormEvent) => {
    e.preventDefault();
    setRunning(true);
    setError('');
    try {
      const symbols = form.symbolsText
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const res = await apiFetch('/api/backtests/run', {
        method: 'POST',
        body: JSON.stringify({ ...form, symbols }),
      });
      setActiveResult(res);
      loadMeta();
    } catch (err: any) {
      setError(err.message || 'Backtest failed');
    } finally {
      setRunning(false);
    }
  };

  const handleRunMonteCarlo = async (e: React.FormEvent) => {
    e.preventDefault();
    setMcRunning(true);
    setMcError('');
    try {
      const payload: any = {
        method: mcConfig.method,
        simulations: mcConfig.simulations,
        blockSize: mcConfig.blockSize,
        horizonTrades: mcConfig.horizonTrades,
        seed: mcConfig.seed,
        initialCapital: form.initialCapital,
        positionWeight: form.positionSizePct / 100,
        strategyId: form.strategyId,
      };
      if (mcConfig.source === 'active_backtest' && activeResult?.trades?.length) {
        payload.trades = activeResult.trades;
        payload.sourceLabel = `${activeResult.strategyName || 'Active Backtest'} (${activeResult.trades.length} trades)`;
      } else {
        payload.source = mcConfig.source;
      }
      const res = await apiFetch('/api/monte-carlo/run', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setMcResult(res);
      loadMeta();
    } catch (err: any) {
      setMcError(err.message || 'Monte Carlo simulation failed');
    } finally {
      setMcRunning(false);
    }
  };

  const m = activeResult?.metrics;

  return (
    <div className="space-y-5">
      {/* Configuration Form */}
      <form
        onSubmit={handleRun}
        className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-4"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Python Event-Driven Backtest Configuration
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Strict zero-look-ahead simulation (next-bar open execution with fees & slippage)
            </p>
          </div>
          <button
            type="submit"
            disabled={running}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 min-h-[40px]"
          >
            <Play className="w-3.5 h-3.5" />
            {running ? 'Running Python Engine...' : 'Run Backtest'}
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
          <label className="col-span-2 sm:col-span-1">
            <span className="text-slate-500">Strategy</span>
            <select
              value={form.strategyId}
              onChange={(e) => setForm({ ...form, strategyId: e.target.value })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2"
            >
              {strategies.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} (v{s.version})
                </option>
              ))}
            </select>
          </label>

          <label className="col-span-2">
            <span className="text-slate-500">Asset / Basket (comma-separated)</span>
            <input
              value={form.symbolsText}
              onChange={(e) => setForm({ ...form, symbolsText: e.target.value })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono uppercase"
            />
          </label>

          <label>
            <span className="text-slate-500">Period (Bars)</span>
            <input
              type="number"
              min={30}
              max={300}
              value={form.periodDays}
              onChange={(e) => setForm({ ...form, periodDays: Number(e.target.value) })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-500">Starting Capital ($)</span>
            <input
              type="number"
              min={1000}
              value={form.initialCapital}
              onChange={(e) => setForm({ ...form, initialCapital: Number(e.target.value) })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-500">Position Size (%)</span>
            <input
              type="number"
              min={1}
              max={100}
              value={form.positionSizePct}
              onChange={(e) => setForm({ ...form, positionSizePct: Number(e.target.value) })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-500">Fee (bps)</span>
            <input
              type="number"
              min={0}
              step="0.5"
              value={form.feeBps}
              onChange={(e) => setForm({ ...form, feeBps: Number(e.target.value) })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-500">Slippage (bps)</span>
            <input
              type="number"
              min={0}
              step="0.5"
              value={form.slippageBps}
              onChange={(e) => setForm({ ...form, slippageBps: Number(e.target.value) })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-500">Stop-Loss (%)</span>
            <input
              type="number"
              min={0.5}
              step="0.5"
              value={form.stopLossPct}
              onChange={(e) => setForm({ ...form, stopLossPct: Number(e.target.value) })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-500">Take-Profit (%)</span>
            <input
              type="number"
              min={1}
              step="0.5"
              value={form.takeProfitPct}
              onChange={(e) => setForm({ ...form, takeProfitPct: Number(e.target.value) })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-500">Trailing Stop (%)</span>
            <input
              type="number"
              min={0}
              step="0.5"
              value={form.trailingStopPct}
              onChange={(e) => setForm({ ...form, trailingStopPct: Number(e.target.value) })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
            />
          </label>

          <label>
            <span className="text-slate-500">Max Open Positions</span>
            <input
              type="number"
              min={1}
              max={15}
              value={form.maxOpenPositions}
              onChange={(e) => setForm({ ...form, maxOpenPositions: Number(e.target.value) })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
            />
          </label>
        </div>
        {error && <div className="text-xs text-red-500">{error}</div>}
      </form>

      {/* Backtest Results */}
      {activeResult && m && (
        <>
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-600 dark:text-amber-300 flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{activeResult.disclosure}</span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
            {[
              { label: 'Total Return', val: formatPct(m.totalReturnPct), tone: m.totalReturnPct >= 0 ? 'pos' : 'neg' },
              { label: 'CAGR (Ann.)', val: formatPct(m.cagrPct), tone: m.cagrPct >= 0 ? 'pos' : 'neg' },
              { label: 'Max Drawdown', val: `-${m.maxDrawdownPct}%`, tone: 'neg' },
              { label: 'Sharpe / Sortino', val: `${m.sharpeRatio} / ${m.sortinoRatio}` },
              { label: 'Win Rate', val: `${m.winRatePct}% (${m.numTrades})` },
              { label: 'Profit Factor', val: String(m.profitFactor) },
              { label: 'Exposure / Hold', val: `${m.exposurePct}% · ${m.avgHoldingBars}b` },
            ].map((k) => (
              <div key={k.label} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-3">
                <div className="text-[11px] text-slate-500">{k.label}</div>
                <div
                  className={cn(
                    'mt-1 text-sm font-bold font-mono tabular-nums',
                    k.tone === 'pos' ? 'text-emerald-500' : k.tone === 'neg' ? 'text-red-500' : 'text-slate-900 dark:text-white'
                  )}
                >
                  {k.val}
                </div>
              </div>
            ))}
          </div>

          {/* Equity Curve vs Benchmark & Drawdown */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
              <h3 className="text-sm font-semibold mb-3">Equity Curve vs SPY Benchmark</h3>
              <div className="h-60">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={activeResult.equityCurve}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.12)" />
                    <XAxis dataKey="date" tick={{ fontSize: 10, fill: '#64748B' }} minTickGap={24} />
                    <YAxis domain={['auto', 'auto']} tick={{ fontSize: 10, fill: '#64748B' }} tickFormatter={(v) => `$${(v / 1000).toFixed(0)}k`} width={48} />
                    <Tooltip contentStyle={{ backgroundColor: '#0F1623', borderColor: '#1E293B', fontSize: 12 }} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Area type="monotone" dataKey="equity" name="Strategy" stroke="#38BDF8" fill="#38BDF8" fillOpacity={0.18} strokeWidth={2} />
                    <Area type="monotone" dataKey="benchmarkEquity" name="SPY Buy & Hold" stroke="#94A3B8" fill="transparent" strokeDasharray="4 4" strokeWidth={1.5} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
              <h3 className="text-sm font-semibold mb-3">Drawdown (%) & Trade Distribution</h3>
              <div className="h-60">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={activeResult.equityCurve}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.12)" />
                    <XAxis dataKey="date" tick={{ fontSize: 10, fill: '#64748B' }} minTickGap={24} />
                    <YAxis tick={{ fontSize: 10, fill: '#64748B' }} tickFormatter={(v) => `${v}%`} width={42} />
                    <Tooltip contentStyle={{ backgroundColor: '#0F1623', borderColor: '#1E293B', fontSize: 12 }} />
                    <Area type="monotone" dataKey="drawdownPct" name="Drawdown %" stroke="#EF4444" fill="#EF4444" fillOpacity={0.22} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>

          {/* Monthly Returns + Trade Return Distribution */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
              <h3 className="text-sm font-semibold mb-3">Monthly Returns (%)</h3>
              <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 text-xs font-mono">
                {(activeResult.monthlyReturns || []).map((mr: any) => (
                  <div
                    key={mr.month}
                    className={cn(
                      'rounded-lg border p-2 text-center',
                      mr.returnPct >= 0
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
                        : 'border-red-500/30 bg-red-500/10 text-red-500'
                    )}
                  >
                    <div className="text-[10px] opacity-75">{mr.month}</div>
                    <div className="font-semibold">{formatPct(mr.returnPct)}</div>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
              <h3 className="text-sm font-semibold mb-3">Trade Return Distribution</h3>
              <div className="h-44">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={activeResult.tradeDistribution}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.12)" />
                    <XAxis dataKey="bucket" tick={{ fontSize: 10, fill: '#64748B' }} />
                    <YAxis allowDecimals={false} tick={{ fontSize: 10, fill: '#64748B' }} width={32} />
                    <Tooltip contentStyle={{ backgroundColor: '#0F1623', borderColor: '#1E293B', fontSize: 12 }} />
                    <Bar dataKey="count" name="Trades" fill="#38BDF8" />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>

          {/* Detailed Trade List */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold">Simulated Trade Ledger ({activeResult.trades?.length || 0} trades)</h3>
              <span className="text-xs font-mono text-slate-500">
                Best {formatCurrency(m.bestTradeDollars)} · Worst {formatCurrency(m.worstTradeDollars)} · Avg {formatSignedCurrency(m.avgTradeDollars)}
              </span>
            </div>
            <div className="overflow-x-auto max-h-72">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                    <th className="py-2">Symbol</th>
                    <th className="py-2">Entry</th>
                    <th className="py-2">Exit</th>
                    <th className="py-2 text-right">Qty</th>
                    <th className="py-2 text-right">Net P&L</th>
                    <th className="py-2">Exit Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {(activeResult.trades || []).map((t: any, i: number) => (
                    <tr key={i} className="border-b border-slate-100 dark:border-slate-800/60">
                      <td className="py-2 font-semibold">{t.symbol}</td>
                      <td className="py-2 font-mono text-slate-500">{t.entryDate} @ {formatPrice(t.entryPrice)}</td>
                      <td className="py-2 font-mono text-slate-500">{t.exitDate} @ {formatPrice(t.exitPrice)}</td>
                      <td className="py-2 text-right font-mono">{t.qty}</td>
                      <td className={cn('py-2 text-right font-mono font-semibold', t.pnl >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                        {formatSignedCurrency(t.pnl)} ({formatPct(t.pnlPct)})
                      </td>
                      <td className="py-2 text-slate-500">{t.exitReason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* Strategy Version Comparison Table */}
      {savedRuns.length > 0 && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
          <h3 className="text-sm font-semibold mb-3">Saved Backtest Runs Comparison</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                  <th className="py-2">Strategy</th>
                  <th className="py-2">Symbols</th>
                  <th className="py-2 text-right">Return</th>
                  <th className="py-2 text-right">Sharpe</th>
                  <th className="py-2 text-right">Max DD</th>
                  <th className="py-2 text-right">Win Rate</th>
                  <th className="py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {savedRuns.map((run) => (
                  <tr key={run.id} className="border-b border-slate-100 dark:border-slate-800/60">
                    <td className="py-2 font-medium">{run.strategyName} (v{run.strategyVersion})</td>
                    <td className="py-2 font-mono text-slate-500">{(run.symbols || []).join(', ')}</td>
                    <td className={cn('py-2 text-right font-mono', run.metrics.totalReturnPct >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                      {formatPct(run.metrics.totalReturnPct)}
                    </td>
                    <td className="py-2 text-right font-mono">{run.metrics.sharpeRatio}</td>
                    <td className="py-2 text-right font-mono text-red-500">-{run.metrics.maxDrawdownPct}%</td>
                    <td className="py-2 text-right font-mono">{run.metrics.winRatePct}%</td>
                    <td className="py-2 text-right">
                      <button
                        onClick={() => setActiveResult(run.result)}
                        className="text-sky-500 hover:underline font-medium"
                      >
                        Load
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {/* Monte Carlo Risk & Tail-Sequence Simulator */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-4">
        <form onSubmit={handleRunMonteCarlo} className="space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-slate-200 dark:border-slate-800">
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                <Dice5 className="w-4 h-4 text-sky-500" />
                Monte Carlo Tail-Risk & Stress Simulator
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Seeded trade-sequence & block bootstrap stress distribution (not a return forecast)
              </p>
            </div>
            <button
              type="submit"
              disabled={mcRunning}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 min-h-[38px]"
            >
              {mcRunning ? 'Simulating...' : 'Run Monte Carlo'}
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
            <label>
              <span className="text-slate-500">Trade Source</span>
              <select
                value={mcConfig.source}
                onChange={(e) => setMcConfig({ ...mcConfig, source: e.target.value })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2"
              >
                <option value="active_backtest">Active Backtest</option>
                <option value="paper_trades">Paper Trade Ledger</option>
              </select>
            </label>
            <label>
              <span className="text-slate-500">Method</span>
              <select
                value={mcConfig.method}
                onChange={(e) => setMcConfig({ ...mcConfig, method: e.target.value })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2"
              >
                <option value="block_bootstrap">Block Bootstrap</option>
                <option value="trade_shuffle">Trade Shuffle</option>
              </select>
            </label>
            <label>
              <span className="text-slate-500">Simulations</span>
              <input
                type="number"
                min={100}
                max={2000}
                step={100}
                value={mcConfig.simulations}
                onChange={(e) => setMcConfig({ ...mcConfig, simulations: Number(e.target.value) })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
              />
            </label>
            <label>
              <span className="text-slate-500">Block Size</span>
              <input
                type="number"
                min={1}
                max={10}
                value={mcConfig.blockSize}
                onChange={(e) => setMcConfig({ ...mcConfig, blockSize: Number(e.target.value) })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
              />
            </label>
            <label>
              <span className="text-slate-500">Horizon (Trades)</span>
              <input
                type="number"
                min={10}
                max={250}
                value={mcConfig.horizonTrades}
                onChange={(e) => setMcConfig({ ...mcConfig, horizonTrades: Number(e.target.value) })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
              />
            </label>
            <label>
              <span className="text-slate-500">RNG Seed</span>
              <input
                type="number"
                value={mcConfig.seed}
                onChange={(e) => setMcConfig({ ...mcConfig, seed: Number(e.target.value) })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
              />
            </label>
          </div>
          {mcError && <div className="text-xs text-red-500">{mcError}</div>}
        </form>

        {mcResult && mcResult.percentiles && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
                <div className="text-slate-500">P50 Equity</div>
                <div className="mt-1 font-mono font-bold text-slate-900 dark:text-white tabular-nums">
                  {formatCurrency(mcResult.percentiles.terminalEquity?.p50 || 0)}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
                <div className="text-slate-500">P5 / P95 Equity</div>
                <div className="mt-1 font-mono font-semibold text-slate-700 dark:text-slate-300 tabular-nums text-[11px]">
                  {formatCurrency(mcResult.percentiles.terminalEquity?.p5 || 0)} / {formatCurrency(mcResult.percentiles.terminalEquity?.p95 || 0)}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
                <div className="text-slate-500">P95 Max Drawdown</div>
                <div className="mt-1 font-mono font-bold text-red-500 tabular-nums">
                  -{mcResult.percentiles.maxDrawdownPct?.p95 ?? 0}%
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
                <div className="text-slate-500">P95 Losing Streak</div>
                <div className="mt-1 font-mono font-bold text-amber-500 tabular-nums">
                  {mcResult.percentiles.maxLosingStreak?.p95 ?? 0} trades
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
                <div className="text-slate-500">P(Max DD Breach)</div>
                <div className="mt-1 font-mono font-bold text-amber-500 tabular-nums">
                  {mcResult.probabilities?.maxDrawdownBreachPct ?? 0}%
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
                <div className="text-slate-500">P(Risk of Ruin)</div>
                <div className="mt-1 font-mono font-bold text-red-500 tabular-nums">
                  {mcResult.probabilities?.riskOfRuinPct ?? 0}%
                </div>
              </div>
            </div>

            {mcResult.fanCurve?.length > 0 && (
              <div className="h-56">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={mcResult.fanCurve}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.12)" />
                    <XAxis dataKey="tradeStep" tick={{ fontSize: 10, fill: '#64748B' }} />
                    <YAxis domain={['auto', 'auto']} tick={{ fontSize: 10, fill: '#64748B' }} tickFormatter={(v) => `$${(v / 1000).toFixed(0)}k`} width={48} />
                    <Tooltip contentStyle={{ backgroundColor: '#0F1623', borderColor: '#1E293B', fontSize: 12 }} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Line type="monotone" dataKey="p95" name="P95" stroke="#10B981" dot={false} strokeDasharray="3 3" />
                    <Line type="monotone" dataKey="p75" name="P75" stroke="#38BDF8" dot={false} />
                    <Line type="monotone" dataKey="p50" name="Median (P50)" stroke="#F8FAFC" strokeWidth={2} dot={false} />
                    <Line type="monotone" dataKey="p25" name="P25" stroke="#F59E0B" dot={false} />
                    <Line type="monotone" dataKey="p5" name="P5 Tail" stroke="#EF4444" dot={false} strokeDasharray="3 3" />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            )}

            <p className="text-[11px] text-slate-500">
              {mcResult.disclosure} (Seed {mcResult.seed} · {mcResult.simulations} paths · {mcResult.sampleTrades} source trades)
            </p>
          </div>
        )}

        {mcRuns.length > 1 && (
          <div className="text-xs text-slate-500 flex flex-wrap gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
            <span>Recent MC runs:</span>
            {mcRuns.slice(0, 5).map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => setMcResult(r)}
                className="font-mono text-sky-500 hover:underline"
              >
                {r.sourceLabel} (seed {r.seed})
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
