import React, { useEffect, useState } from 'react';
import { RefreshCw, Network, ShieldAlert, Gauge } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { cn, formatCurrency, formatPct } from '../lib/format';

export const PortfolioRiskPage: React.FC = () => {
  const [data, setData] = useState<any>(null);
  const [candidateSymbol, setCandidateSymbol] = useState('');
  const [windowMode, setWindowMode] = useState<'60D' | '20D'>('60D');
  const [loading, setLoading] = useState(true);

  const load = async (cand = candidateSymbol) => {
    setLoading(true);
    try {
      const q = cand.trim() ? `?candidateSymbol=${encodeURIComponent(cand.trim().toUpperCase())}` : '';
      const res = await apiFetch(`/api/portfolio/intelligence${q}`);
      setData(res);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  if (loading && !data) {
    return <div className="h-64 rounded-xl bg-slate-200 dark:bg-slate-800/60 animate-pulse" />;
  }

  const m = data?.metrics || {};
  const rb = data?.riskBudget || {};
  const symbols: string[] = data?.symbols || [];
  const matrix = windowMode === '60D' ? data?.correlationMatrix60D || {} : data?.correlationMatrix20D || {};
  const exposures: any[] = data?.exposures || [];

  const corrBadge = (val: number, same: boolean) => {
    if (same) return 'bg-slate-800 text-slate-400 border-slate-700';
    if (val >= 0.8) return 'bg-red-500/25 text-red-400 border-red-500/40';
    if (val >= 0.55) return 'bg-amber-500/20 text-amber-400 border-amber-500/35';
    if (val <= -0.25) return 'bg-emerald-500/20 text-emerald-400 border-emerald-500/35';
    return 'bg-sky-500/10 text-sky-400 border-sky-500/25';
  };

  const renderDimGroup = (dim: string, label: string) => {
    const items = exposures.filter((e) => e.dimension === dim);
    return (
      <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-2.5">
        <h3 className="text-xs font-semibold text-slate-900 dark:text-white uppercase tracking-wide">{label}</h3>
        {items.length === 0 ? (
          <div className="text-xs text-slate-500">100% Cash — No active allocation in this dimension.</div>
        ) : (
          <div className="space-y-2 text-xs">
            {items.map((item) => (
              <div key={item.bucket}>
                <div className="flex justify-between font-mono tabular-nums mb-1">
                  <span className="text-slate-700 dark:text-slate-200 font-medium">{item.bucket}</span>
                  <span className="text-slate-500">
                    {formatCurrency(item.marketValue)} ({item.weightPct}%)
                  </span>
                </div>
                <div className="h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-sky-500"
                    style={{ width: `${Math.min(100, item.weightPct)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-5">
      {/* Header / Candidate Correlation Stress Tester */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <Network className="w-4 h-4 text-sky-500" />
            Portfolio Intelligence & Correlation Risk
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Pairwise & rolling correlations, annualized volatility, beta vs SPY, Herfindahl concentration, and risk budget consumption.
          </p>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            load(candidateSymbol);
          }}
          className="flex flex-wrap items-center gap-2 text-xs"
        >
          <input
            value={candidateSymbol}
            onChange={(e) => setCandidateSymbol(e.target.value)}
            placeholder="Test candidate (e.g. AMD)"
            className="w-44 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono uppercase"
          />
          <button
            type="submit"
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-2 font-semibold text-slate-950 hover:bg-sky-400 min-h-[38px]"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', loading && 'animate-spin')} />
            Compute
          </button>
        </form>
      </div>

      {/* Institutional Metrics KPI Row */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {[
          { label: 'Portfolio Vol (Ann.)', val: `${m.portfolioVolatilityPct ?? 0}%` },
          { label: 'Beta vs SPY', val: String(m.portfolioBetaVsSpy ?? 0) },
          {
            label: 'Avg Correlation',
            val: String(m.averageCorrelation ?? 0),
            tone: (m.averageCorrelation ?? 0) > 0.7 ? 'warn' : 'ok',
          },
          {
            label: 'Max Pairwise Corr',
            val: `${m.maxPairwiseCorrelation ?? 0} (${m.maxCorrPair || 'N/A'})`,
            tone: Math.abs(m.maxPairwiseCorrelation ?? 0) >= 0.8 ? 'warn' : 'ok',
          },
          {
            label: 'Herfindahl Index',
            val: `${m.herfindahlIndex ?? 0} (${m.effectiveIndependentBets ?? 0} bets)`,
          },
          {
            label: 'Corr Sizing Scale',
            val: `${Math.round((m.correlationSizingMultiplier ?? 1) * 100)}%`,
            tone: (m.correlationSizingMultiplier ?? 1) < 1 ? 'warn' : 'ok',
          },
        ].map((k) => (
          <div key={k.label} className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-3.5">
            <div className="text-[11px] text-slate-500">{k.label}</div>
            <div
              className={cn(
                'mt-1 text-sm font-bold font-mono tabular-nums truncate',
                k.tone === 'warn' ? 'text-amber-500' : k.tone === 'ok' ? 'text-emerald-500' : 'text-slate-900 dark:text-white'
              )}
            >
              {k.val}
            </div>
          </div>
        ))}
      </div>

      {/* Correlation Heatmap + Risk Budget */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
              Pairwise Daily Return Correlation Matrix ({windowMode})
            </h3>
            <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden text-xs font-mono">
              {(['60D', '20D'] as const).map((w) => (
                <button
                  key={w}
                  onClick={() => setWindowMode(w)}
                  className={cn(
                    'px-2.5 py-1',
                    windowMode === w ? 'bg-sky-500 text-slate-950 font-semibold' : 'text-slate-500'
                  )}
                >
                  {w}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs font-mono tabular-nums">
              <thead>
                <tr className="text-slate-500">
                  <th className="py-1.5 px-2 text-left">Symbol</th>
                  {symbols.map((s) => (
                    <th key={s} className="py-1.5 px-2 text-center">
                      {s}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {symbols.map((rowSym) => (
                  <tr key={rowSym}>
                    <td className="py-1.5 px-2 font-semibold text-slate-900 dark:text-white">{rowSym}</td>
                    {symbols.map((colSym) => {
                      const val = Number(matrix?.[rowSym]?.[colSym] ?? 0);
                      return (
                        <td key={colSym} className="p-1">
                          <div
                            className={cn(
                              'rounded border px-2 py-1.5 text-center font-semibold',
                              corrBadge(val, rowSym === colSym)
                            )}
                          >
                            {val.toFixed(2)}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-[11px] text-slate-500">
            Pairwise correlation &gt;= 0.70 triggers automatic correlation-aware sizing reduction; &gt;= 0.85 triggers deterministic Risk Engine veto.
          </p>
        </div>

        {/* Risk Budget Consumption */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-4">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <Gauge className="w-4 h-4 text-sky-500" />
            Risk Budget Consumption
          </h3>

          {[
            {
              label: 'Capital Deployed vs 80% Cap',
              used: rb.capitalDeployedPct ?? 0,
              limit: rb.capitalBudgetMaxPct ?? 80,
              unit: '%',
            },
            {
              label: 'Daily Loss Budget',
              used: rb.dailyLossUsedPct ?? 0,
              limit: rb.dailyLossLimitPct ?? 2,
              unit: '%',
            },
            {
              label: 'Drawdown Budget',
              used: rb.drawdownUsedPct ?? 0,
              limit: rb.drawdownLimitPct ?? 5,
              unit: '%',
            },
            {
              label: 'Position Slots',
              used: rb.openPositions ?? 0,
              limit: rb.maxOpenPositions ?? 5,
              unit: '',
            },
          ].map((b) => {
            const pct = b.limit > 0 ? Math.min(100, (b.used / b.limit) * 100) : 0;
            return (
              <div key={b.label} className="text-xs space-y-1">
                <div className="flex justify-between">
                  <span className="text-slate-500">{b.label}</span>
                  <span className="font-mono tabular-nums font-semibold">
                    {b.used}
                    {b.unit} / {b.limit}
                    {b.unit}
                  </span>
                </div>
                <div className="h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                  <div
                    className={cn(
                      'h-full',
                      pct >= 85 ? 'bg-red-500' : pct >= 60 ? 'bg-amber-500' : 'bg-emerald-500'
                    )}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
            );
          })}

          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 text-sky-500 shrink-0 mt-0.5" />
            <span>
              Deterministic risk controls enforce cash reserve ({(m.cashPct ?? 100).toFixed(1)}% cash), max single asset (15%), and max sector exposure (30%).
            </span>
          </div>
        </div>
      </div>

      {/* Multi-Dimensional Exposure Breakdown */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        {renderDimGroup('sector', 'By Sector')}
        {renderDimGroup('strategy', 'By Strategy')}
        {renderDimGroup('assetClass', 'By Asset Class')}
        {renderDimGroup('regime', 'By Market Regime')}
      </div>
    </div>
  );
};
