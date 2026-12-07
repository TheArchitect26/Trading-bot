import React, { useEffect, useState } from 'react';
import { ShieldCheck, Save, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { cn } from '../lib/format';

export const RiskManagementPage: React.FC = () => {
  const [status, setStatus] = useState<any>(null);
  const [config, setConfig] = useState<Record<string, any>>({});
  const [savedMsg, setSavedMsg] = useState('');
  const [catFilter, setCatFilter] = useState('ALL');
  const [stateFilter, setStateFilter] = useState('ALL');

  const load = async (cat = catFilter, st = stateFilter) => {
    const params = new URLSearchParams();
    if (cat !== 'ALL') params.set('category', cat);
    if (st !== 'ALL') params.set('status', st);
    const res = await apiFetch(`/api/risk/status?${params.toString()}`);
    setStatus(res);
    setConfig(res.config || {});
  };

  useEffect(() => {
    load();
  }, [catFilter, stateFilter]);

  const handleResolve = async (id: string) => {
    await apiFetch(`/api/risk/events/${id}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ note: 'Reviewed in Unified Risk Event Center' }),
    });
    await load();
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavedMsg('');
    await apiFetch('/api/risk/config', {
      method: 'PUT',
      body: JSON.stringify(config),
    });
    setSavedMsg('Risk limits saved & enforced immediately in Python Risk Engine.');
    load();
  };

  if (!status) {
    return <div className="h-64 rounded-xl bg-slate-200 dark:bg-slate-800/60 animate-pulse" />;
  }

  const m = status.metrics;

  return (
    <div className="space-y-5">
      {/* Authority Notice */}
      <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-4 text-xs text-slate-800 dark:text-slate-200 flex items-start gap-2.5">
        <ShieldCheck className="w-5 h-5 text-sky-500 shrink-0" />
        <div>
          <div className="font-semibold">Independent Deterministic Veto Authority</div>
          <p className="mt-0.5 text-slate-600 dark:text-slate-300">
            Every manual and automated order is validated by the Python Risk Engine before execution. Neither strategies nor the AI Analyst can override these hard limits.
          </p>
        </div>
      </div>

      {/* Live Utilization Gauges */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          { label: 'Daily Loss Utilization', cur: `${m.dailyLossPct}%`, max: `${m.maxDailyLossPct}%`, pct: (m.dailyLossPct / Math.max(0.1, m.maxDailyLossPct)) * 100 },
          { label: 'Portfolio Drawdown', cur: `${m.drawdownPct}%`, max: `${m.maxPortfolioDrawdownPct}%`, pct: (m.drawdownPct / Math.max(0.1, m.maxPortfolioDrawdownPct)) * 100 },
          { label: 'Open Positions', cur: String(m.openPositions), max: String(m.maxOpenPositions), pct: (m.openPositions / Math.max(1, m.maxOpenPositions)) * 100 },
          { label: 'Cash Reserve Buffer', cur: `${m.cashReservePct}%`, max: `Min ${m.minCashReservePct}%`, pct: m.cashReservePct, invertWarn: true },
        ].map((g) => (
          <div key={g.label} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
            <div className="text-xs text-slate-500">{g.label}</div>
            <div className="mt-1 flex items-baseline justify-between font-mono">
              <span className="text-lg font-bold text-slate-900 dark:text-white">{g.cur}</span>
              <span className="text-xs text-slate-500">Limit {g.max}</span>
            </div>
            <div className="mt-2 h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
              <div
                className={cn(
                  'h-full rounded-full transition-all',
                  g.invertWarn
                    ? g.pct < m.minCashReservePct ? 'bg-red-500' : 'bg-emerald-500'
                    : g.pct >= 80 ? 'bg-red-500' : g.pct >= 50 ? 'bg-amber-500' : 'bg-emerald-500'
                )}
                style={{ width: `${Math.min(100, Math.max(4, g.pct))}%` }}
              />
            </div>
          </div>
        ))}
      </div>

      {/* Editable Risk Configuration + Risk Veto Events */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <form onSubmit={handleSave} className="lg:col-span-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
            <h3 className="text-sm font-semibold">Configurable Risk Controls</h3>
            <button type="submit" className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400">
              <Save className="w-3.5 h-3.5" />
              Save Limits
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
            {[
              { key: 'maxRiskPerTradePct', label: 'Max Risk / Trade (%)' },
              { key: 'maxDailyLossPct', label: 'Max Daily Loss (%)' },
              { key: 'maxPortfolioDrawdownPct', label: 'Max Drawdown (%)' },
              { key: 'maxPositionSizePct', label: 'Max Position Size (%)' },
              { key: 'maxOpenPositions', label: 'Max Open Positions' },
              { key: 'maxAssetExposurePct', label: 'Max Asset Exposure (%)' },
              { key: 'maxSectorExposurePct', label: 'Max Sector Exposure (%)' },
              { key: 'maxSimultaneousOrders', label: 'Max Pending Orders' },
              { key: 'minCashReservePct', label: 'Min Cash Reserve (%)' },
              { key: 'cooldownMinutesAfterLoss', label: 'Loss Cooldown (min)' },
              { key: 'maxConsecutiveLosses', label: 'Max Consec. Losses' },
              { key: 'maxVolatilityAtrPct', label: 'Max Volatility ATR (%)' },
            ].map((fld) => (
              <label key={fld.key}>
                <span className="text-slate-500 dark:text-slate-400">{fld.label}</span>
                <input
                  type="number"
                  step="any"
                  value={config[fld.key] ?? ''}
                  onChange={(e) => setConfig({ ...config, [fld.key]: Number(e.target.value) })}
                  className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
                />
              </label>
            ))}
          </div>

          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
            {[
              { key: 'requireStopLoss', label: 'Mandatory Stop-Loss' },
              { key: 'requireTakeProfit', label: 'Recommend Take-Profit' },
              { key: 'noLeverage', label: 'No Leverage (Cash Only)' },
              { key: 'noAveragingDown', label: 'No Automatic Averaging Down' },
              { key: 'noUnrestrictedShorting', label: 'Block Unrestricted Shorting' },
              { key: 'tradingSessionOnly', label: 'Restrict to Regular Session' },
            ].map((chk) => (
              <label key={chk.key} className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(config[chk.key])}
                  onChange={(e) => setConfig({ ...config, [chk.key]: e.target.checked })}
                />
                <span>{chk.label}</span>
              </label>
            ))}
          </div>
          {savedMsg && <p className="text-xs text-emerald-500 font-medium">{savedMsg}</p>}
        </form>

        {/* Unified Risk Event Center */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold flex items-center gap-1.5">
              <AlertTriangle className="w-4 h-4 text-amber-500" />
              Unified Risk Event Center
            </h3>
            {status.systemControl && (
              <span
                className={cn(
                  'font-mono text-[11px] font-bold px-2 py-0.5 rounded border',
                  status.systemControl.responseLevel === 'NORMAL'
                    ? 'border-emerald-500/40 text-emerald-500 bg-emerald-500/10'
                    : 'border-red-500/40 text-red-500 bg-red-500/10'
                )}
              >
                {status.systemControl.responseLevel}
              </span>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2 text-xs">
            <select
              value={catFilter}
              onChange={(e) => setCatFilter(e.target.value)}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1.5"
            >
              {[
                'ALL',
                'PRE_TRADE_VETO',
                'CORRELATION_LIMIT',
                'STRATEGY_DEGRADATION',
                'DATA_STALE',
                'DATA_MISMATCH',
                'ORDER_RECONCILIATION_FAILURE',
                'BOT_HEARTBEAT_FAILURE',
              ].map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            <select
              value={stateFilter}
              onChange={(e) => setStateFilter(e.target.value)}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1.5"
            >
              <option value="ALL">All Statuses</option>
              <option value="OPEN">Open Only</option>
              <option value="RESOLVED">Resolved</option>
            </select>
          </div>

          <div className="space-y-2.5 max-h-96 overflow-y-auto text-xs">
            {(status.events || []).length === 0 ? (
              <p className="text-slate-500">No risk events matching active filters.</p>
            ) : (
              status.events.map((ev: any) => (
                <div key={ev.id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 space-y-1">
                  <div className="flex items-center justify-between font-mono text-[11px] gap-2">
                    <span className={ev.severity === 'CRITICAL' ? 'text-red-500 font-bold' : 'text-amber-500 font-semibold'}>
                      {ev.category || ev.rule_name} {ev.symbol ? `· ${ev.symbol}` : ''}
                    </span>
                    <span className="text-slate-400 shrink-0">{new Date(ev.created_at).toLocaleTimeString()}</span>
                  </div>
                  <div className="text-slate-600 dark:text-slate-300">{ev.details}</div>
                  <div className="flex items-center justify-between pt-1">
                    <span className="font-mono text-[10px] text-slate-500">{ev.affected_entity || ev.rule_name || 'RiskEngine'}</span>
                    {ev.resolution_state === 'RESOLVED' ? (
                      <span className="inline-flex items-center gap-1 text-[11px] text-emerald-500 font-mono">
                        <CheckCircle2 className="w-3 h-3" /> Resolved
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleResolve(ev.id)}
                        className="text-[11px] text-sky-500 hover:underline font-medium"
                      >
                        Resolve
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
