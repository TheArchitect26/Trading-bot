import React, { useEffect, useState } from 'react';
import { CheckCircle2, AlertTriangle, XCircle, Play, ShieldAlert, Layers, RefreshCw } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { cn, formatPct, formatCurrency } from '../lib/format';

interface ValidationCenterPageProps {
  initialStrategyId?: string;
}

export const ValidationCenterPage: React.FC<ValidationCenterPageProps> = ({ initialStrategyId }) => {
  const [strategies, setStrategies] = useState<any[]>([]);
  const [runs, setRuns] = useState<any[]>([]);
  const [selectedRun, setSelectedRun] = useState<any | null>(null);

  const [strategyId, setStrategyId] = useState(initialStrategyId || 'strat_momentum');
  const [symbolsText, setSymbolsText] = useState('NVDA, AAPL, MSFT, SPY');
  const [folds, setFolds] = useState(3);
  const [periodDays, setPeriodDays] = useState(260);
  const [feeBps, setFeeBps] = useState(5);
  const [slippageBps, setSlippageBps] = useState(5);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (initialStrategyId) setStrategyId(initialStrategyId);
  }, [initialStrategyId]);

  const load = async () => {
    const [stRes, runRes] = await Promise.all([apiFetch('/api/strategies'), apiFetch('/api/validation/runs')]);
    setStrategies(stRes.strategies || []);
    const list = runRes.runs || [];
    setRuns(list);
    if (list.length > 0 && !selectedRun) {
      setSelectedRun(list[0]);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleRun = async (e: React.FormEvent) => {
    e.preventDefault();
    setRunning(true);
    setError('');
    try {
      const symbols = symbolsText
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const res = await apiFetch('/api/validation/run', {
        method: 'POST',
        body: JSON.stringify({
          strategyId,
          symbols,
          walkForwardFolds: folds,
          periodDays,
          feeBps,
          slippageBps,
        }),
      });
      setSelectedRun(res);
      await load();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setRunning(false);
    }
  };

  const verdictStyle = (verdict: string) => {
    switch (verdict) {
      case 'PASS':
        return { box: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500', icon: CheckCircle2 };
      case 'CONDITIONAL':
        return { box: 'border-amber-500/40 bg-amber-500/10 text-amber-500', icon: AlertTriangle };
      case 'FAIL':
        return { box: 'border-red-500/40 bg-red-500/10 text-red-500', icon: XCircle };
      default:
        return { box: 'border-slate-500/40 bg-slate-500/10 text-slate-400', icon: ShieldAlert };
    }
  };

  // Build 2D matrix axes from sensitivityGrid
  const slVals = Array.from(new Set((selectedRun?.sensitivityGrid || []).map((c: any) => c.stopLossPct))).sort(
    (a: any, b: any) => a - b
  ) as number[];
  const tpVals = Array.from(new Set((selectedRun?.sensitivityGrid || []).map((c: any) => c.takeProfitPct))).sort(
    (a: any, b: any) => a - b
  ) as number[];

  const cellColor = (ret: number) => {
    if (ret >= 6) return 'bg-emerald-500/30 border-emerald-500/50 text-emerald-300';
    if (ret > 0) return 'bg-emerald-500/15 border-emerald-500/30 text-emerald-400';
    if (ret > -3) return 'bg-amber-500/15 border-amber-500/30 text-amber-400';
    return 'bg-red-500/20 border-red-500/40 text-red-400';
  };

  return (
    <div className="space-y-4">
      {/* Config Form */}
      <form
        onSubmit={handleRun}
        className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-3"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Institutional Strategy Validation Suite
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Causal rolling walk-forward folds, 70/30 OOS split, 2x fee/slippage stress test, and 2D parameter stability heatmap.
            </p>
          </div>
          <button
            type="submit"
            disabled={running}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 min-h-[40px] shrink-0"
          >
            {running ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
            {running ? 'Validating...' : 'Run Validation Suite'}
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 text-xs">
          <label className="lg:col-span-2 block">
            <span className="text-slate-500 dark:text-slate-400 block mb-1">Strategy</span>
            <select
              value={strategyId}
              onChange={(e) => setStrategyId(e.target.value)}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2"
            >
              {strategies.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} (v{s.version})
                </option>
              ))}
            </select>
          </label>
          <label className="lg:col-span-2 block">
            <span className="text-slate-500 dark:text-slate-400 block mb-1">Test Universe (comma-separated)</span>
            <input
              value={symbolsText}
              onChange={(e) => setSymbolsText(e.target.value)}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono uppercase"
            />
          </label>
          <label className="block">
            <span className="text-slate-500 dark:text-slate-400 block mb-1">WF Folds</span>
            <select
              value={folds}
              onChange={(e) => setFolds(Number(e.target.value))}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
            >
              {[2, 3, 4, 5].map((f) => (
                <option key={f} value={f}>
                  {f} Folds
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="text-slate-500 dark:text-slate-400 block mb-1">Window (Bars)</span>
            <input
              type="number"
              min={180}
              max={320}
              value={periodDays}
              onChange={(e) => setPeriodDays(Number(e.target.value))}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-500">
          <label className="inline-flex items-center gap-1.5">
            <span>Fee (bps):</span>
            <input
              type="number"
              min={0}
              max={50}
              value={feeBps}
              onChange={(e) => setFeeBps(Number(e.target.value))}
              className="w-16 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1 font-mono"
            />
          </label>
          <label className="inline-flex items-center gap-1.5">
            <span>Slippage (bps):</span>
            <input
              type="number"
              min={0}
              max={50}
              value={slippageBps}
              onChange={(e) => setSlippageBps(Number(e.target.value))}
              className="w-16 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1 font-mono"
            />
          </label>
        </div>
        {error && <div className="text-xs text-red-500">{error}</div>}
      </form>

      {selectedRun && (
        <div className="space-y-4">
          {/* Verdict Banner */}
          {(() => {
            const st = verdictStyle(selectedRun.verdict);
            const VIcon = st.icon;
            return (
              <div className={cn('rounded-xl border p-4 space-y-2', st.box)}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-bold text-sm">
                    <VIcon className="w-5 h-5" />
                    <span>
                      {selectedRun.strategyName} v{selectedRun.strategyVersion} — Verdict: {selectedRun.verdict}
                    </span>
                  </div>
                  <span className="font-mono text-xs opacity-90">
                    {selectedRun.symbols?.join(', ')} · {selectedRun.timeframe}
                  </span>
                </div>
                <ul className="text-xs space-y-1 list-disc pl-5 text-slate-800 dark:text-slate-200">
                  {(selectedRun.verdictReasons || []).map((r: string, i: number) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              </div>
            );
          })()}

          {/* IS vs OOS vs 2x Friction Stress */}
          {selectedRun.summary?.inSample && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {[
                { label: 'In-Sample (70%)', data: selectedRun.summary.inSample },
                { label: 'Out-of-Sample (30%)', data: selectedRun.summary.outOfSample },
                { label: '2x Friction Stress (OOS)', data: selectedRun.summary.stress2xFriction },
              ].map((blk) => (
                <div
                  key={blk.label}
                  className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 text-xs space-y-2"
                >
                  <div className="font-semibold text-slate-900 dark:text-white">{blk.label}</div>
                  <div className="grid grid-cols-2 gap-y-1.5 font-mono tabular-nums">
                    <span className="text-slate-500">Return</span>
                    <span className={cn('text-right font-semibold', blk.data.returnPct >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                      {formatPct(blk.data.returnPct)}
                    </span>
                    <span className="text-slate-500">Sharpe</span>
                    <span className="text-right text-slate-900 dark:text-white">{blk.data.sharpeRatio}</span>
                    <span className="text-slate-500">Max DD</span>
                    <span className="text-right text-amber-500">{blk.data.maxDrawdownPct}%</span>
                    <span className="text-slate-500">Win Rate</span>
                    <span className="text-right text-slate-900 dark:text-white">{blk.data.winRatePct}%</span>
                    <span className="text-slate-500">Trades</span>
                    <span className="text-right text-slate-900 dark:text-white">{blk.data.numTrades}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Walk-Forward Folds Table */}
          {selectedRun.walkForwardFolds?.length > 0 && (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-3 flex items-center gap-2">
                <Layers className="w-4 h-4 text-sky-500" />
                Walk-Forward Chronological Folds (Zero-Leakage OOS)
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="text-slate-500 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-2 text-left">Fold</th>
                      <th className="py-2 text-left">Train Window</th>
                      <th className="py-2 text-left">Test Window</th>
                      <th className="py-2 text-right">Tuned SL</th>
                      <th className="py-2 text-right">IS Sharpe</th>
                      <th className="py-2 text-right">OOS Return</th>
                      <th className="py-2 text-right">OOS Sharpe</th>
                      <th className="py-2 text-right">OOS DD</th>
                      <th className="py-2 text-right">OOS Trades</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 font-mono tabular-nums">
                    {selectedRun.walkForwardFolds.map((f: any) => (
                      <tr key={f.fold}>
                        <td className="py-2 font-semibold">#{f.fold}</td>
                        <td className="py-2 text-slate-500">{f.trainRange}</td>
                        <td className="py-2 text-slate-700 dark:text-slate-300">{f.testRange}</td>
                        <td className="py-2 text-right">{f.selectedStopLossPct}%</td>
                        <td className="py-2 text-right">{f.inSampleSharpe}</td>
                        <td className={cn('py-2 text-right font-semibold', f.outOfSampleReturnPct >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                          {formatPct(f.outOfSampleReturnPct)}
                        </td>
                        <td className="py-2 text-right">{f.outOfSampleSharpe}</td>
                        <td className="py-2 text-right text-amber-500">{f.outOfSampleDrawdownPct}%</td>
                        <td className="py-2 text-right">{f.outOfSampleTrades}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 2D Parameter Sensitivity Matrix + Regime Breakdown */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {slVals.length > 0 && tpVals.length > 0 && (
              <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                    2D Sensitivity Matrix (Stop-Loss × Take-Profit)
                  </h3>
                  <span className="font-mono text-xs text-slate-500">
                    {selectedRun.summary?.parameterStabilityPct ?? 0}% profitable cells
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs font-mono tabular-nums">
                    <thead>
                      <tr className="text-slate-500">
                        <th className="py-1.5 px-2 text-left">SL \ TP</th>
                        {tpVals.map((tp) => (
                          <th key={tp} className="py-1.5 px-2 text-center">
                            TP {tp}%
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {slVals.map((sl) => (
                        <tr key={sl}>
                          <td className="py-1.5 px-2 font-semibold text-slate-500">SL {sl}%</td>
                          {tpVals.map((tp) => {
                            const cell = selectedRun.sensitivityGrid.find(
                              (c: any) => c.stopLossPct === sl && c.takeProfitPct === tp
                            );
                            if (!cell) return <td key={tp} className="p-1">—</td>;
                            return (
                              <td key={tp} className="p-1">
                                <div className={cn('rounded-md border px-2 py-1.5 text-center', cellColor(cell.returnPct))}>
                                  <div className="font-semibold">{formatPct(cell.returnPct)}</div>
                                  <div className="text-[10px] opacity-80">SR {cell.sharpeRatio}</div>
                                </div>
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-3">
                Performance Breakdown by Market Regime
              </h3>
              {(selectedRun.regimePerformance || []).length === 0 ? (
                <div className="text-xs text-slate-500 py-6 text-center">No trade regime samples in window.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="text-slate-500 border-b border-slate-200 dark:border-slate-800">
                      <tr>
                        <th className="py-2 text-left">Regime</th>
                        <th className="py-2 text-right">Trades</th>
                        <th className="py-2 text-right">Win Rate</th>
                        <th className="py-2 text-right">Net P&L</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 font-mono tabular-nums">
                      {selectedRun.regimePerformance.map((rp: any) => (
                        <tr key={rp.regime}>
                          <td className="py-2 font-semibold text-slate-800 dark:text-slate-200">{rp.regime}</td>
                          <td className="py-2 text-right">{rp.trades}</td>
                          <td className="py-2 text-right">{rp.winRatePct}%</td>
                          <td className={cn('py-2 text-right font-semibold', rp.netPnl >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                            {formatCurrency(rp.netPnl)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <p className="mt-3 text-[11px] text-slate-500 leading-relaxed">
                {selectedRun.disclosure ||
                  'Simulated walk-forward & sensitivity validation results remain simulated and do not guarantee future performance.'}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Historical Validation Runs */}
      {runs.length > 0 && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-3">Saved Validation History</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-slate-500 border-b border-slate-200 dark:border-slate-800">
                <tr>
                  <th className="py-2 text-left">Strategy</th>
                  <th className="py-2 text-left">Verdict</th>
                  <th className="py-2 text-right">OOS Return</th>
                  <th className="py-2 text-right">WF Sharpe</th>
                  <th className="py-2 text-right">Stability</th>
                  <th className="py-2 text-right">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
                {runs.map((r) => (
                  <tr
                    key={r.id}
                    onClick={() => setSelectedRun(r)}
                    className={cn(
                      'cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40',
                      selectedRun?.id === r.id && 'bg-sky-500/5'
                    )}
                  >
                    <td className="py-2 font-medium text-slate-900 dark:text-white">
                      {r.strategyName} <span className="font-mono text-slate-500">v{r.strategyVersion}</span>
                    </td>
                    <td className="py-2 font-mono font-semibold">{r.verdict}</td>
                    <td className="py-2 text-right font-mono tabular-nums">
                      {formatPct(r.summary?.outOfSample?.returnPct ?? 0)}
                    </td>
                    <td className="py-2 text-right font-mono tabular-nums">
                      {r.summary?.avgWalkForwardSharpe ?? 0}
                    </td>
                    <td className="py-2 text-right font-mono tabular-nums">
                      {r.summary?.parameterStabilityPct ?? 0}%
                    </td>
                    <td className="py-2 text-right font-mono text-slate-500">
                      {new Date(r.createdAt).toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
