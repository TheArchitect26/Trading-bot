import React, { useEffect, useState } from 'react';
import { Compass, RefreshCw, Search, ShieldCheck } from 'lucide-react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import { apiFetch } from '../lib/api';
import { cn, formatPrice } from '../lib/format';

function regimeTone(regime: string) {
  if (regime === 'STRONG_BULLISH' || regime === 'WEAK_BULLISH') return 'text-emerald-500';
  if (regime === 'STRONG_BEARISH' || regime === 'RISK_OFF') return 'text-red-500';
  if (regime === 'HIGH_VOLATILITY' || regime === 'WEAK_BEARISH' || regime === 'TRANSITION') return 'text-amber-500';
  return 'text-sky-500';
}

export const RegimeIntelligencePage: React.FC = () => {
  const [data, setData] = useState<any>(null);
  const [customSymbol, setCustomSymbol] = useState('NVDA');
  const [customTimeframe, setCustomTimeframe] = useState('1D');
  const [customResult, setCustomResult] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/regime/overview');
      setData(res);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const analyzeCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customSymbol.trim()) return;
    setAnalyzing(true);
    try {
      const res = await apiFetch('/api/regime/analyze', {
        method: 'POST',
        body: JSON.stringify({ symbol: customSymbol.trim().toUpperCase(), timeframe: customTimeframe }),
      });
      setCustomResult(res);
      await load();
    } finally {
      setAnalyzing(false);
    }
  };

  if (loading && !data) {
    return <div className="h-64 rounded-xl bg-slate-200 dark:bg-slate-800/60 animate-pulse" />;
  }

  const primary = data?.primary;

  return (
    <div className="space-y-5">
      {/* Header Banner */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-white">
            <Compass className="w-4 h-4 text-sky-500" />
            <span>Causal Market Regime Classification Engine</span>
            <span className="font-mono text-[11px] text-slate-500">{data?.version}</span>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Zero-look-ahead classification gating strategy eligibility and position-sizing risk multipliers. Deterministic Risk Engine retains final veto authority.
          </p>
        </div>

        <button
          onClick={load}
          className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 self-start lg:self-auto min-h-[40px]"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Recompute Regimes
        </button>
      </div>

      {/* Primary Benchmark KPIs */}
      {primary && (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
            <div className="text-xs text-slate-500">SPY Primary Regime</div>
            <div className={cn('mt-1 text-base font-bold font-mono', regimeTone(primary.regime))}>
              {primary.regime}
            </div>
            <div className="mt-1 text-[11px] font-mono text-slate-500">
              Confidence {(primary.confidence * 100).toFixed(0)}% · {primary.isSimulated ? 'Demo Sim' : 'Live'}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
            <div className="text-xs text-slate-500">Volatility Class</div>
            <div className="mt-1 text-base font-bold font-mono text-slate-900 dark:text-white">
              {primary.volatilityClass}
            </div>
            <div className="mt-1 text-[11px] font-mono text-slate-500">
              ATR {primary.metrics?.atrPercentile}th pctile · Vol {primary.metrics?.realizedVolPct}%
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
            <div className="text-xs text-slate-500">Risk Environment</div>
            <div className={cn('mt-1 text-base font-bold font-mono', primary.riskEnvironment === 'RISK_ON' ? 'text-emerald-500' : primary.riskEnvironment === 'RISK_OFF' ? 'text-red-500' : 'text-amber-500')}>
              {primary.riskEnvironment}
            </div>
            <div className="mt-1 text-[11px] font-mono text-slate-500">
              Risk Multiplier {(primary.riskMultiplier * 100).toFixed(0)}%
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
            <div className="text-xs text-slate-500">Universe Breadth</div>
            <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
              {data.breadthPct}%
            </div>
            <div className="mt-1 text-[11px] text-slate-500">
              Above SMA50 ({data.universeCount} assets)
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
            <div className="text-xs text-slate-500">ADX(14) & Trend</div>
            <div className="mt-1 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-white">
              {primary.metrics?.adx14} · {primary.trendStrength}/100
            </div>
            <div className="mt-1 text-[11px] font-mono text-slate-500">
              +DI {primary.metrics?.plusDi} / -DI {primary.metrics?.minusDi}
            </div>
          </div>
        </div>
      )}

      {/* Strategy Suitability + Custom Asset Regime Probe */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {primary && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-3">
            <h3 className="text-sm font-semibold flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-sky-500" />
              Strategy Suitability & Rationale ({primary.symbol})
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/8 p-3">
                <div className="font-semibold text-emerald-500 mb-1">Suitable Strategies</div>
                <div className="font-mono text-[11px] text-slate-700 dark:text-slate-300 space-y-0.5">
                  {(primary.suitableStrategies || []).length === 0 ? 'Cash / Defensive Hold' : primary.suitableStrategies.map((s: string) => <div key={s}>{s}</div>)}
                </div>
              </div>
              <div className="rounded-lg border border-red-500/30 bg-red-500/8 p-3">
                <div className="font-semibold text-red-500 mb-1">Blocked / Unsuitable</div>
                <div className="font-mono text-[11px] text-slate-700 dark:text-slate-300 space-y-0.5">
                  {(primary.unsuitableStrategies || []).length === 0 ? 'None blocked' : primary.unsuitableStrategies.map((s: string) => <div key={s}>{s}</div>)}
                </div>
              </div>
            </div>
            <div className="text-xs space-y-1 text-slate-600 dark:text-slate-300 pt-1">
              {(primary.reasons || []).map((r: string, i: number) => (
                <div key={i}>• {r}</div>
              ))}
            </div>
          </div>
        )}

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-3">
          <h3 className="text-sm font-semibold">Single-Asset Multi-Timeframe Regime Inspector</h3>
          <form onSubmit={analyzeCustom} className="flex flex-wrap items-center gap-2 text-xs">
            <input
              value={customSymbol}
              onChange={(e) => setCustomSymbol(e.target.value.toUpperCase())}
              placeholder="Symbol e.g. NVDA"
              className="w-28 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono uppercase"
            />
            <select
              value={customTimeframe}
              onChange={(e) => setCustomTimeframe(e.target.value)}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
            >
              <option value="1D">1D</option>
              <option value="1H">1H</option>
              <option value="15M">15M</option>
            </select>
            <button
              type="submit"
              disabled={analyzing}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 font-semibold text-slate-950 hover:bg-sky-400 min-h-[38px]"
            >
              <Search className="w-3.5 h-3.5" />
              {analyzing ? 'Classifying...' : 'Analyze Regime'}
            </button>
          </form>

          {customResult ? (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 text-xs space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-mono font-bold">{customResult.symbol} · {customResult.timeframe}</span>
                <span className={cn('font-mono font-bold', regimeTone(customResult.regime))}>
                  {customResult.regime} ({(customResult.confidence * 100).toFixed(0)}%)
                </span>
              </div>
              <div className="text-[11px] font-mono text-slate-500">
                Vol: {customResult.volatilityClass} · Risk Env: {customResult.riskEnvironment} · Multiplier {(customResult.riskMultiplier * 100).toFixed(0)}%
              </div>
              {(customResult.reasons || []).map((r: string, i: number) => (
                <div key={i} className="text-[11px] text-slate-600 dark:text-slate-300">• {r}</div>
              ))}
            </div>
          ) : (
            <div className="space-y-1.5 text-xs">
              <div className="text-slate-500">SPY Multi-Timeframe Alignment:</div>
              <div className="grid grid-cols-3 gap-2">
                {(data?.multiTimeframe || []).map((m: any) => (
                  <div key={m.timeframe} className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                    <div className="font-mono text-[11px] text-slate-500">{m.timeframe}</div>
                    <div className={cn('font-mono text-xs font-bold mt-0.5', regimeTone(m.regime))}>{m.regime}</div>
                    <div className="text-[11px] text-slate-500 mt-0.5">Mult {(m.riskMultiplier * 100).toFixed(0)}%</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Benchmark Rolling Regime History Chart + Cross-Asset Table */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
          <h3 className="text-sm font-semibold mb-3">Causal SPY Regime Risk Multiplier Timeline</h3>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={data?.history || []}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.12)" />
                <XAxis dataKey="date" tick={{ fontSize: 10, fill: '#64748B' }} minTickGap={16} />
                <YAxis domain={[0, 1.1]} tick={{ fontSize: 10, fill: '#64748B' }} width={36} />
                <Tooltip contentStyle={{ backgroundColor: '#0F1623', borderColor: '#1E293B', fontSize: 12 }} />
                <Area type="stepAfter" dataKey="riskMultiplier" name="Risk Multiplier" stroke="#38BDF8" fill="#38BDF8" fillOpacity={0.18} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
          <h3 className="text-sm font-semibold mb-3">Cross-Asset Benchmark Regimes</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                  <th className="py-1.5">Symbol</th>
                  <th className="py-1.5 text-right">Close</th>
                  <th className="py-1.5">Regime</th>
                  <th className="py-1.5">Vol Class</th>
                  <th className="py-1.5 text-right">Risk Mult</th>
                </tr>
              </thead>
              <tbody>
                {(data?.assets || []).map((a: any) => (
                  <tr key={a.symbol} className="border-b border-slate-100 dark:border-slate-800/60">
                    <td className="py-2 font-mono font-semibold">{a.symbol}</td>
                    <td className="py-2 text-right font-mono">{formatPrice(a.metrics?.close)}</td>
                    <td className={cn('py-2 font-mono font-semibold', regimeTone(a.regime))}>{a.regime}</td>
                    <td className="py-2 font-mono text-slate-500">{a.volatilityClass}</td>
                    <td className="py-2 text-right font-mono">{(a.riskMultiplier * 100).toFixed(0)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};
