import React, { useEffect, useState } from 'react';
import { Save, Plus, History, PlayCircle, Shield, Activity, RefreshCw, Cpu, Zap, Play } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { cn, formatCurrency } from '../lib/format';

interface StrategyLabPageProps {
  onRunBacktestForStrategy: (strategyId: string) => void;
  onValidateStrategy?: (strategyId: string) => void;
}

export const StrategyLabPage: React.FC<StrategyLabPageProps> = ({
  onRunBacktestForStrategy,
  onValidateStrategy,
}) => {
  const [strategies, setStrategies] = useState<any[]>([]);
  const [healthList, setHealthList] = useState<any[]>([]);
  const [training, setTraining] = useState<any>(null);
  const [trainerBusy, setTrainerBusy] = useState(false);
  const [revalidating, setRevalidating] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [paramDraft, setParamDraft] = useState<Record<string, any>>({});
  const [timeframeDraft, setTimeframeDraft] = useState('1D');
  const [changeNote, setChangeNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [newStrat, setNewStrat] = useState({
    name: '',
    description: '',
    entryConditions: 'RSI between 40 and 70, Momentum >= 60',
    exitConditions: 'Stop-Loss 3.5% or Take-Profit 9.0%',
    timeframe: '1D',
  });

  const load = async () => {
    const [res, healthRes, trRes] = await Promise.all([
      apiFetch('/api/strategies'),
      apiFetch('/api/strategies/health').catch(() => ({ strategies: [] })),
      apiFetch('/api/training/status').catch(() => null),
    ]);
    const list = res.strategies || [];
    setStrategies(list);
    setHealthList(healthRes.strategies || []);
    if (trRes) setTraining(trRes);
    if (list.length > 0 && (!selectedId || !list.some((s: any) => s.id === selectedId))) {
      setSelectedId(list[0].id);
      setParamDraft(list[0].parameters || {});
      setTimeframeDraft(list[0].timeframe || '1D');
    }
  };

  useEffect(() => {
    load();
  }, []);

  const current = strategies.find((s) => s.id === selectedId);
  const currentHealth = healthList.find((h) => h.strategyId === selectedId);

  const handleRevalidate = async (id: string) => {
    setRevalidating(id);
    setMsg('');
    try {
      const res = await apiFetch(`/api/strategies/${id}/revalidate`, { method: 'POST' });
      setMsg(
        res.restored
          ? `Revalidation ${res.validation?.verdict}: strategy health restored.`
          : `Revalidation ${res.validation?.verdict}: strategy remains restricted.`
      );
      await load();
    } finally {
      setRevalidating(null);
    }
  };

  const selectStrategy = (s: any) => {
    setSelectedId(s.id);
    setParamDraft({ ...(s.parameters || {}) });
    setTimeframeDraft(s.timeframe || '1D');
    setChangeNote('');
    setMsg('');
  };

  const handleToggleEnabled = async (s: any) => {
    await apiFetch(`/api/strategies/${s.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !s.enabled }),
    });
    load();
  };

  const handleSaveVersion = async () => {
    if (!current) return;
    setSaving(true);
    setMsg('');
    try {
      const res = await apiFetch(`/api/strategies/${current.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          timeframe: timeframeDraft,
          parameters: paramDraft,
          changeNote: changeNote.trim() || 'Parameter tuning update',
        }),
      });
      setChangeNote('');
      setMsg(`Saved version v${res.version}`);
      await load();
    } finally {
      setSaving(false);
    }
  };

  const handleCreateCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newStrat.name.trim()) return;
    const res = await apiFetch('/api/strategies', {
      method: 'POST',
      body: JSON.stringify({
        ...newStrat,
        key: 'custom',
        parameters: { rsiMin: 40, rsiMax: 70, minMomentum: 58, stopLossPct: 3.5, takeProfitPct: 9.0 },
      }),
    });
    setShowCreate(false);
    setNewStrat({ name: '', description: '', entryConditions: '', exitConditions: '', timeframe: '1D' });
    await load();
    setSelectedId(res.id);
  };

  const handleQuickTrain = async (mode: 'start' | 'epoch-now') => {
    setTrainerBusy(true);
    setMsg('');
    try {
      const res = await apiFetch(`/api/training/${mode}`, {
        method: 'POST',
        body:
          mode === 'start'
            ? JSON.stringify({ durationDays: 7, intervalMinutes: 5, autoPromote: true, runPaperBot: true })
            : undefined,
      });
      setTraining(res);
      await load();
      setMsg(
        mode === 'start'
          ? 'Started 7-day autonomous walk-forward self-training campaign.'
          : 'Completed manual self-training epoch across candidate variants.'
      );
    } catch (err: any) {
      setMsg(err.message || 'Auto-trainer action failed');
    } finally {
      setTrainerBusy(false);
    }
  };

  const tSess = training?.session;

  return (
    <div className="space-y-4">
      {/* Compact Autonomous Self-Training Status Bar */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start sm:items-center gap-2.5 text-xs">
          <Cpu className="w-4 h-4 text-sky-500 shrink-0 mt-0.5 sm:mt-0" />
          <div>
            <span className="font-semibold text-slate-900 dark:text-white">
              Autonomous Self-Trainer:{' '}
            </span>
            <span
              className={cn(
                'font-mono font-bold',
                tSess?.status === 'RUNNING'
                  ? 'text-emerald-500'
                  : tSess?.status === 'PAUSED'
                  ? 'text-amber-500'
                  : 'text-slate-500'
              )}
            >
              {tSess?.status || 'IDLE'}
            </span>
            {tSess && (
              <span className="text-slate-500 dark:text-slate-400 ml-2">
                · {tSess.epochsCompleted} epochs · {tSess.promotionsCount} upgrades ({tSess.progressPct}%)
              </span>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {tSess?.status === 'RUNNING' ? (
            <button
              type="button"
              disabled={trainerBusy || Boolean(training?.isEpochRunning)}
              onClick={() => handleQuickTrain('epoch-now')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs font-semibold text-sky-500 hover:bg-sky-500/20 disabled:opacity-50"
            >
              <Zap className="w-3.5 h-3.5" />
              Run Epoch Now
            </button>
          ) : (
            <button
              type="button"
              disabled={trainerBusy}
              onClick={() => handleQuickTrain('start')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-500 hover:bg-emerald-500/20 disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5" />
              Start 7-Day Auto-Train
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
          <Shield className="w-4 h-4 text-sky-500 shrink-0" />
          <span>Every parameter change is versioned and audited. AI cannot silently alter live strategies.</span>
        </div>
        <button
          onClick={() => setShowCreate(true)}
          className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 self-start sm:self-auto min-h-[38px]"
        >
          <Plus className="w-3.5 h-3.5" />
          New Custom Strategy
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* Strategy List */}
        <div className="space-y-2">
          {strategies.map((s) => (
            <div
              key={s.id}
              onClick={() => selectStrategy(s)}
              className={cn(
                'rounded-xl border p-3.5 cursor-pointer transition-colors',
                s.id === current?.id
                  ? 'border-sky-500 bg-sky-500/8 dark:bg-sky-500/10'
                  : 'border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] hover:border-slate-300 dark:hover:border-slate-700'
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="font-semibold text-sm text-slate-900 dark:text-white truncate">{s.name}</div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleToggleEnabled(s);
                  }}
                  className={cn(
                    'px-2.5 py-1 rounded-md text-[11px] font-mono font-semibold border',
                    s.enabled
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500'
                      : 'border-slate-300 dark:border-slate-700 text-slate-500'
                  )}
                >
                  {s.enabled ? 'ENABLED' : 'DISABLED'}
                </button>
              </div>
              <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                v{s.version} · {s.timeframe} · {s.indicators?.slice(0, 3).join(', ')}
              </div>
            </div>
          ))}
        </div>

        {/* Strategy Editor & Version History */}
        {current && (
          <div className="lg:col-span-2 rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-5 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
              <div>
                <h2 className="text-lg font-bold text-slate-900 dark:text-white">{current.name}</h2>
                <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 leading-relaxed">{current.description}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {onValidateStrategy && (
                  <button
                    onClick={() => onValidateStrategy(current.id)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs font-semibold text-emerald-500 hover:bg-emerald-500/20 min-h-[38px]"
                  >
                    Validate v{current.version}
                  </button>
                )}
                <button
                  onClick={() => onRunBacktestForStrategy(current.id)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs font-semibold text-sky-500 hover:bg-sky-500/20 min-h-[38px]"
                >
                  <PlayCircle className="w-4 h-4" />
                  Backtest v{current.version}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 bg-slate-50/70 dark:bg-slate-900/40">
                <div className="font-semibold text-slate-800 dark:text-slate-200 mb-1">Entry Conditions</div>
                <p className="text-slate-600 dark:text-slate-400 leading-relaxed">{current.entryConditions}</p>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 bg-slate-50/70 dark:bg-slate-900/40">
                <div className="font-semibold text-slate-800 dark:text-slate-200 mb-1">Exit Conditions</div>
                <p className="text-slate-600 dark:text-slate-400 leading-relaxed">{current.exitConditions}</p>
              </div>
            </div>

            {/* Parameter Sliders / Inputs */}
            <div>
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Visual Parameter Configuration</h3>
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-slate-500">Timeframe:</span>
                  <select
                    value={timeframeDraft}
                    onChange={(e) => setTimeframeDraft(e.target.value)}
                    className="rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-1 font-mono"
                  >
                    {['1D', '1H', '15M'].map((tf) => (
                      <option key={tf} value={tf}>
                        {tf}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                {Object.entries(paramDraft).map(([k, val]) => (
                  <label key={k} className="block rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                    <span className="text-slate-500 dark:text-slate-400 block mb-1">{k}</span>
                    {typeof val === 'number' ? (
                      <input
                        type="number"
                        step="any"
                        value={val}
                        onChange={(e) => setParamDraft({ ...paramDraft, [k]: Number(e.target.value) })}
                        className="w-full rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-1.5 font-mono text-slate-900 dark:text-white"
                      />
                    ) : (
                      <input
                        type="text"
                        value={String(val)}
                        onChange={(e) => setParamDraft({ ...paramDraft, [k]: e.target.value })}
                        className="w-full rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-1.5 font-mono text-slate-900 dark:text-white"
                      />
                    )}
                  </label>
                ))}
              </div>

              <div className="mt-4 flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
                <input
                  type="text"
                  value={changeNote}
                  onChange={(e) => setChangeNote(e.target.value)}
                  placeholder="Version change note (e.g. tightened stop-loss to 3.0%)"
                  className="flex-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-xs"
                />
                <button
                  onClick={handleSaveVersion}
                  disabled={saving}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 min-h-[38px]"
                >
                  <Save className="w-3.5 h-3.5" />
                  {saving ? 'Saving...' : `Save as v${current.version + 1}`}
                </button>
              </div>
              {msg && <p className="mt-2 text-xs text-emerald-500 font-medium">{msg}</p>}
            </div>

            {/* Version History */}
            <div className="pt-4 border-t border-slate-200 dark:border-slate-800">
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-2 flex items-center gap-1.5">
                <History className="w-4 h-4 text-slate-400" />
                Saved Version History
              </h3>
              <div className="space-y-2 max-h-44 overflow-y-auto text-xs">
                {(current.versions || []).map((v: any) => (
                  <div key={v.id} className="flex items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-800/60 pb-2 last:border-none">
                    <div>
                      <span className="font-mono font-semibold text-sky-500">v{v.version}</span>
                      <span className="mx-2 text-slate-400">·</span>
                      <span className="text-slate-700 dark:text-slate-300">{v.changeNote}</span>
                    </div>
                    <span className="font-mono text-[11px] text-slate-500 shrink-0">
                      {new Date(v.createdAt).toLocaleString()}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {/* Strategy Health & Drift Diagnostics */}
            {currentHealth && (
              <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                    <Activity className="w-4 h-4 text-sky-500" />
                    Strategy Health &amp; Drift Diagnostics
                  </h3>
                  <div className="flex items-center gap-2">
                    <span
                      className={cn(
                        'font-mono text-xs font-semibold px-2.5 py-0.5 rounded border',
                        currentHealth.healthState === 'HEALTHY'
                          ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500'
                          : currentHealth.healthState === 'WARNING'
                          ? 'border-amber-500/40 bg-amber-500/10 text-amber-500'
                          : currentHealth.healthState === 'INSUFFICIENT_DATA'
                          ? 'border-slate-500/40 bg-slate-500/10 text-slate-400'
                          : 'border-red-500/40 bg-red-500/10 text-red-500'
                      )}
                    >
                      {currentHealth.healthState}
                    </span>
                    <button
                      type="button"
                      disabled={revalidating === current.id}
                      onClick={() => handleRevalidate(current.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      <RefreshCw className={cn('w-3 h-3', revalidating === current.id && 'animate-spin')} />
                      Revalidate
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs">
                  <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                    <div className="text-[11px] text-slate-500">Rolling Sharpe / Sortino</div>
                    <div className="mt-0.5 font-mono font-semibold">
                      {currentHealth.rollingMetrics?.sharpe ?? 0} / {currentHealth.rollingMetrics?.sortino ?? 0}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                    <div className="text-[11px] text-slate-500">Win Rate (Base)</div>
                    <div className="mt-0.5 font-mono font-semibold">
                      {currentHealth.rollingMetrics?.winRatePct ?? 0}%
                      {currentHealth.baseline?.winRatePct != null && (
                        <span className="text-slate-500 font-normal"> ({currentHealth.baseline.winRatePct}%)</span>
                      )}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                    <div className="text-[11px] text-slate-500">Profit Factor</div>
                    <div className="mt-0.5 font-mono font-semibold">{currentHealth.rollingMetrics?.profitFactor ?? 0}</div>
                  </div>
                  <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                    <div className="text-[11px] text-slate-500">Expectancy / Trade</div>
                    <div className="mt-0.5 font-mono font-semibold">
                      {formatCurrency(currentHealth.rollingMetrics?.expectancy ?? 0)}
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                    <div className="text-[11px] text-slate-500">Rolling Drawdown</div>
                    <div className="mt-0.5 font-mono font-semibold text-amber-500">
                      -{currentHealth.rollingMetrics?.drawdownPct ?? 0}%
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                    <div className="text-[11px] text-slate-500">Sample Trades</div>
                    <div className="mt-0.5 font-mono font-semibold">{currentHealth.sampleTrades ?? 0}</div>
                  </div>
                </div>

                <ul className="text-[11px] text-slate-500 dark:text-slate-400 list-disc pl-4 space-y-0.5">
                  {(currentHealth.reasons || []).map((r: string, i: number) => (
                    <li key={i}>{r}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Create Custom Strategy Modal */}
      {showCreate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <form
            onSubmit={handleCreateCustom}
            className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-5 space-y-4 shadow-2xl"
          >
            <h3 className="text-base font-bold text-slate-900 dark:text-white">Create Custom Strategy</h3>
            <div className="space-y-3 text-xs">
              <label className="block">
                <span className="text-slate-500">Strategy Name</span>
                <input
                  required
                  value={newStrat.name}
                  onChange={(e) => setNewStrat({ ...newStrat, name: e.target.value })}
                  placeholder="e.g. Swing Momentum Alpha"
                  className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
                />
              </label>
              <label className="block">
                <span className="text-slate-500">Description</span>
                <textarea
                  rows={2}
                  value={newStrat.description}
                  onChange={(e) => setNewStrat({ ...newStrat, description: e.target.value })}
                  className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
                />
              </label>
              <label className="block">
                <span className="text-slate-500">Entry Conditions</span>
                <input
                  value={newStrat.entryConditions}
                  onChange={(e) => setNewStrat({ ...newStrat, entryConditions: e.target.value })}
                  className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
                />
              </label>
              <label className="block">
                <span className="text-slate-500">Exit Conditions</span>
                <input
                  value={newStrat.exitConditions}
                  onChange={(e) => setNewStrat({ ...newStrat, exitConditions: e.target.value })}
                  className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
                />
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowCreate(false)}
                className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium"
              >
                Cancel
              </button>
              <button type="submit" className="px-4 py-2 rounded-lg bg-sky-500 text-slate-950 text-xs font-semibold">
                Create Strategy
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
