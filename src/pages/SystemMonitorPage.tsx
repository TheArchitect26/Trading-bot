import React, { useEffect, useState } from 'react';
import { RefreshCw, Activity, AlertTriangle } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { formatTimeAgo, cn } from '../lib/format';

export const SystemMonitorPage: React.FC = () => {
  const [health, setHealth] = useState<any>(null);

  const load = async () => {
    const res = await apiFetch('/api/system/health');
    setHealth(res);
  };

  useEffect(() => {
    load();
  }, []);

  if (!health) {
    return <div className="h-64 rounded-xl bg-slate-200 dark:bg-slate-800/60 animate-pulse" />;
  }

  const trainerPaused = Boolean(health.trainer?.paused);
  const aiProbe = health.aiProvider?.probeStatus;
  const aiProbeAlert = Boolean(aiProbe?.warning || (aiProbe?.checked && !aiProbe?.ok));
  const aiProbeFailedAll = Boolean(aiProbe?.checked && !aiProbe?.ok);

  const services = [
    { name: 'Node Express Backend', status: health.backend.status, detail: `Port ${health.backend.port} · Uptime ${health.backend.uptimeSec}s` },
    { name: 'SQLite WAL Database', status: health.database.status, detail: health.database.path },
    { name: 'Python Quant Engine', status: health.pythonEngine.status, detail: `${health.pythonEngine.engine} · ${health.pythonEngine.universeSize} assets` },
    {
      name: 'Market Data Feed',
      status: health.marketData.mode,
      detail: `${health.marketData.provider} · Rate ${health.marketData.rateLimitRemaining}/${health.marketData.rateLimitMax} · ${health.marketData.persistedBarsTotal ?? 0} real bars`,
    },
    {
      name: 'Auto-Trainer Gate',
      status: health.trainer?.status || 'PAUSED_NO_LIVE_DATA',
      detail: `${health.trainer?.readiness?.symbolsReady ?? 0}/${health.trainer?.readiness?.symbolsTotal ?? 0} symbols >= ${health.trainer?.minBarsRequired ?? 250} real bars`,
    },
    {
      name: 'AI Brain Provider',
      status: health.aiProvider.status,
      detail: `Active: ${health.aiProvider.model}${
        aiProbe?.fallbackUsed ? ` (fallback from ${health.aiProvider.configuredModel})` : ''
      } · OpenRouter: ${
        health.aiProvider.openRouterConfigured
          ? health.aiProvider.activeProvider === 'openrouter'
            ? 'ACTIVE'
            : health.aiProvider.openRouterProbe?.ok
            ? 'READY'
            : 'STANDBY'
          : 'NOT SET'
      }`,
    },
    { name: 'Automated Bot Worker', status: health.bot.status, detail: `Errors: ${health.bot.errorCount} · Last scan ${formatTimeAgo(health.bot.lastScanAt)}` },
    { name: 'WebSocket Stream', status: 'connected', detail: `${health.websocket.connectedClients} active browser client(s)` },
  ];

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div className="text-xs text-slate-500 flex items-center gap-2">
          <Activity className="w-4 h-4 text-sky-500" />
          <span>Real-time infrastructure telemetry, provider health, and immutable audit trail</span>
        </div>
        <button
          onClick={load}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          Refresh Health
        </button>
      </div>

      {trainerPaused && (
        <div
          role="status"
          className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-700 dark:text-amber-300 flex items-start gap-2.5"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
          <div>
            <div className="font-bold">Training paused: no live data</div>
            <div className="mt-0.5 opacity-90">{health.trainer?.reason}</div>
          </div>
        </div>
      )}

      {aiProbeAlert && (
        <div
          role="alert"
          className={cn(
            'rounded-xl border p-3.5 text-xs flex items-start gap-2.5',
            aiProbeFailedAll
              ? 'border-red-500/50 bg-red-500/10 text-red-700 dark:text-red-300'
              : 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
          )}
        >
          <AlertTriangle className={cn('w-4 h-4 shrink-0 mt-0.5', aiProbeFailedAll ? 'text-red-500' : 'text-amber-500')} />
          <div>
            <div className="font-bold">
              {aiProbeFailedAll
                ? 'AI Model Probe Failed — Fail-Safe Sizing Active'
                : 'AI Model Primary Probe Failed — Fallback Model Active'}
            </div>
            <div className="mt-0.5 opacity-95">
              {aiProbe?.warning || `AI model probe unsuccessful for ${health.aiProvider?.configuredModel}.`}
            </div>
            <div className="mt-1 text-[11px] opacity-80">
              Configured: {health.aiProvider?.configuredModel} · Active: {health.aiProvider?.model} · OpenRouter:{' '}
              {health.aiProvider?.openRouterConfigured ? health.aiProvider?.openRouterModel : 'not set'} · Fallbacks:{' '}
              {(health.aiProvider?.fallbackModels || []).join(', ') || 'none'}
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {services.map((s) => {
          const good = ['healthy', 'ok', 'connected', 'configured', 'live_api', 'READY', 'COMPLETED', 'SCANNING', 'MANAGING_POSITION'].includes(s.status);
          return (
            <div key={s.name} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
              <div className="text-xs text-slate-500">{s.name}</div>
              <div className={cn('mt-1 text-sm font-mono font-bold uppercase', good ? 'text-emerald-500' : 'text-amber-500')}>
                {s.status}
              </div>
              <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 truncate">{s.detail}</div>
            </div>
          );
        })}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
          <h3 className="text-sm font-semibold mb-3">Application & Error Logs</h3>
          <div className="max-h-80 overflow-y-auto space-y-2 text-xs font-mono">
            {(health.logs || []).map((l: any) => (
              <div key={l.id} className="border-b border-slate-100 dark:border-slate-800/60 pb-1.5">
                <span className="text-slate-400">{new Date(l.created_at).toLocaleTimeString()}</span>{' '}
                <span className={l.level === 'ERROR' ? 'text-red-500' : l.level === 'WARN' ? 'text-amber-500' : 'text-emerald-500'}>
                  {l.level}
                </span>{' '}
                <span className="text-sky-500">[{l.component}]</span> {l.message}
                {l.details && <div className="text-[11px] text-slate-500 pl-4">{l.details}</div>}
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
          <h3 className="text-sm font-semibold mb-3">Security & Configuration Audit Trail</h3>
          <div className="max-h-80 overflow-y-auto space-y-2 text-xs font-mono">
            {(health.auditLogs || []).length === 0 ? (
              <p className="text-slate-500 font-sans">No audit mutations recorded in this session yet.</p>
            ) : (
              health.auditLogs.map((a: any) => (
                <div key={a.id} className="border-b border-slate-100 dark:border-slate-800/60 pb-1.5">
                  <span className="text-slate-400">{new Date(a.created_at).toLocaleTimeString()}</span>{' '}
                  <span className="text-sky-500">{a.action}</span>{' '}
                  <span className="text-slate-700 dark:text-slate-300">({a.target})</span>
                  {a.details && <div className="text-[11px] text-slate-500 pl-4">{a.details}</div>}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
