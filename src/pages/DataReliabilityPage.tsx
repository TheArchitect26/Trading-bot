import React, { useEffect, useState } from 'react';
import { Database, ShieldAlert, CheckCircle2, RefreshCw, HardDriveDownload, AlertTriangle } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { cn, formatTimeAgo } from '../lib/format';

export const DataReliabilityPage: React.FC = () => {
  const [reliability, setReliability] = useState<any>(null);
  const [quality, setQuality] = useState<any>(null);
  const [recoveryReport, setRecoveryReport] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');

  const loadAll = async () => {
    const [relRes, dqRes] = await Promise.all([
      apiFetch('/api/system/reliability'),
      apiFetch('/api/data-quality'),
    ]);
    setReliability(relRes);
    setQuality(dqRes);
    if (relRes?.snapshots?.[0]?.details?.steps) {
      setRecoveryReport({
        ok: relRes.snapshots[0].overall_status === 'HEALTHY',
        reconciliationOk: relRes.snapshots[0].reconciliationOk,
        responseLevel: relRes.snapshots[0].response_level,
        ranAt: relRes.snapshots[0].created_at,
        steps: relRes.snapshots[0].details.steps,
      });
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const runRecoveryCheck = async () => {
    setBusy(true);
    setStatusMsg('');
    try {
      const rep = await apiFetch('/api/system/recovery-check', { method: 'POST' });
      setRecoveryReport(rep);
      setStatusMsg(`10-step startup recovery verification completed (${rep.responseLevel}).`);
      await loadAll();
    } finally {
      setBusy(false);
    }
  };

  const runUniverseAudit = async () => {
    setBusy(true);
    setStatusMsg('');
    try {
      const res = await apiFetch('/api/data-quality/audit', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setQuality((prev: any) => ({ ...prev, audit: res.audit }));
      setStatusMsg(`Audited ${res.audit.checkedCount} assets (Avg quality ${res.audit.averageQualityScore}/100).`);
      await loadAll();
    } finally {
      setBusy(false);
    }
  };

  const createBackup = async () => {
    setBusy(true);
    setStatusMsg('');
    try {
      const res = await apiFetch('/api/system/backup', { method: 'POST' });
      setStatusMsg(`Verified SQLite snapshot saved: ${res.backup.filePath} (${res.backup.verified ? 'integrity ok' : 'check failed'}).`);
      await loadAll();
    } finally {
      setBusy(false);
    }
  };

  const updateResponseLevel = async (responseLevel: string, newEntriesBlocked: boolean) => {
    setBusy(true);
    try {
      await apiFetch('/api/system/response-level', {
        method: 'POST',
        body: JSON.stringify({
          responseLevel,
          newEntriesBlocked,
          blockReason: newEntriesBlocked ? 'Operator locked new entries from Data & Reliability console' : '',
        }),
      });
      await loadAll();
    } finally {
      setBusy(false);
    }
  };

  if (!reliability || !quality) {
    return <div className="h-64 rounded-xl bg-slate-200 dark:bg-slate-800/60 animate-pulse" />;
  }

  const ctrl = reliability.control;
  const audit = quality.audit;

  return (
    <div className="space-y-5">
      {/* Top Control & Integrity Summary */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-white">
            <Database className="w-4 h-4 text-sky-500" />
            <span>Data Integrity Gate & System Recovery State</span>
            <span
              className={cn(
                'ml-1 font-mono text-xs font-bold uppercase',
                ctrl.responseLevel === 'NORMAL'
                  ? 'text-emerald-500'
                  : ctrl.responseLevel === 'CAUTION'
                  ? 'text-amber-500'
                  : 'text-red-500'
              )}
            >
              {ctrl.responseLevel}
            </span>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {ctrl.newEntriesBlocked
              ? `New paper entries are BLOCKED (${ctrl.blockReason || 'integrity/recovery gate'}). Open-position stop monitoring remains active.`
              : 'All market data structural checks and SQLite ledger reconciliations passed. New entries permitted subject to deterministic risk rules.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={runRecoveryCheck}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 min-h-[40px]"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Run 10-Step Recovery
          </button>
          <button
            onClick={runUniverseAudit}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 min-h-[40px]"
          >
            <ShieldAlert className="w-3.5 h-3.5" />
            Full Data Audit
          </button>
          <button
            onClick={createBackup}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 min-h-[40px]"
          >
            <HardDriveDownload className="w-3.5 h-3.5" />
            Verify & Backup DB
          </button>
          {ctrl.newEntriesBlocked ? (
            <button
              onClick={() => updateResponseLevel('NORMAL', false)}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs font-semibold text-emerald-500 hover:bg-emerald-500/20 min-h-[40px]"
            >
              Restore NORMAL Gate
            </button>
          ) : (
            <button
              onClick={() => updateResponseLevel('RESTRICTED', true)}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-semibold text-amber-500 hover:bg-amber-500/20 min-h-[40px]"
            >
              Lock New Entries
            </button>
          )}
        </div>
      </div>

      {statusMsg && (
        <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 px-4 py-2.5 text-xs text-sky-400">
          {statusMsg}
        </div>
      )}

      {/* Telemetry KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
          <div className="text-xs text-slate-500">Data Integrity Score</div>
          <div className="mt-1 text-xl font-bold font-mono tabular-nums text-emerald-500">
            {audit?.averageQualityScore ?? 100}/100
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            State: {audit?.overallState || 'HEALTHY'} · {audit?.checkedCount || 0} feeds checked
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
          <div className="text-xs text-slate-500">Reconciliation Status</div>
          <div className={cn('mt-1 text-xl font-bold font-mono', ctrl.reconciliationStatus === 'OK' ? 'text-emerald-500' : 'text-red-500')}>
            {ctrl.reconciliationStatus}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            Last recovery {formatTimeAgo(ctrl.lastRecoveryAt)}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
          <div className="text-xs text-slate-500">Bot & Worker Heartbeat</div>
          <div className={cn('mt-1 text-xl font-bold font-mono', reliability.heartbeats.workerAlive ? 'text-emerald-500' : 'text-amber-500')}>
            {reliability.heartbeats.workerAlive ? 'ALIVE' : 'STANDBY'}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            Bot: {reliability.heartbeats.botStatus} · Worker {formatTimeAgo(reliability.heartbeats.workerHeartbeatAt)}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
          <div className="text-xs text-slate-500">Schema Migrations</div>
          <div className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-white">
            v{reliability.migrations?.length ? reliability.migrations[reliability.migrations.length - 1].version : 0}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">
            {reliability.backups?.filter((b: any) => b.verified).length || 0} verified DB backup(s)
          </div>
        </div>
      </div>

      {/* 10-Step Recovery Sequence & Market Feed Audit */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
          <h3 className="text-sm font-semibold mb-3">10-Step Startup Recovery & Reconciliation Sequence</h3>
          <div className="space-y-2">
            {(recoveryReport?.steps || []).map((st: any) => (
              <div key={st.key} className="flex items-start justify-between gap-3 border-b border-slate-100 dark:border-slate-800/60 pb-2 text-xs">
                <div className="min-w-0">
                  <div className="font-medium text-slate-800 dark:text-slate-200">
                    <span className="font-mono text-slate-400 mr-1.5">{String(st.step).padStart(2, '0')}</span>
                    {st.label}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5">{st.details}</div>
                </div>
                <span
                  className={cn(
                    'font-mono text-[11px] font-bold shrink-0',
                    st.status === 'PASS' ? 'text-emerald-500' : st.status === 'WARN' ? 'text-amber-500' : 'text-red-500'
                  )}
                >
                  {st.status}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-4">
          <div>
            <h3 className="text-sm font-semibold mb-3">Feed Integrity Matrix</h3>
            <div className="overflow-x-auto max-h-60">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                    <th className="py-1.5">Symbol</th>
                    <th className="py-1.5">Source</th>
                    <th className="py-1.5 text-right">Bars</th>
                    <th className="py-1.5 text-right">Score</th>
                    <th className="py-1.5 text-right">State</th>
                  </tr>
                </thead>
                <tbody>
                  {(audit?.results || []).map((r: any) => (
                    <tr key={r.symbol} className="border-b border-slate-100 dark:border-slate-800/60">
                      <td className="py-1.5 font-mono font-semibold">{r.symbol}</td>
                      <td className="py-1.5 text-slate-500">{r.isSimulated ? 'Demo Sim' : 'Live Feed'}</td>
                      <td className="py-1.5 text-right font-mono tabular-nums">{r.barsChecked}</td>
                      <td className="py-1.5 text-right font-mono tabular-nums">{r.qualityScore}</td>
                      <td className={cn('py-1.5 text-right font-mono font-semibold', r.state === 'HEALTHY' ? 'text-emerald-500' : r.state === 'WARNING' ? 'text-amber-500' : 'text-red-500')}>
                        {r.state}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div>
            <h3 className="text-sm font-semibold mb-2">Verified Database Backups</h3>
            {(reliability.backups || []).length === 0 ? (
              <p className="text-xs text-slate-500">No runtime backup snapshots recorded yet. Click "Verify & Backup DB" above.</p>
            ) : (
              <div className="space-y-1.5 text-xs font-mono">
                {reliability.backups.slice(0, 6).map((b: any) => (
                  <div key={b.id} className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800/60 pb-1">
                    <span className="truncate text-slate-700 dark:text-slate-300">{b.file_path}</span>
                    <span className="flex items-center gap-2 shrink-0 text-[11px]">
                      <span className="text-slate-500">{Math.round(b.size_bytes / 1024)} KB</span>
                      <span className={b.verified ? 'text-emerald-500' : 'text-red-500'}>
                        {b.verified ? <CheckCircle2 className="w-3.5 h-3.5 inline" /> : <AlertTriangle className="w-3.5 h-3.5 inline" />}
                      </span>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Data Quality Anomaly Log */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
        <h3 className="text-sm font-semibold mb-3">Detected Data Quality Incidents</h3>
        {(quality.events || []).length === 0 ? (
          <p className="text-xs text-slate-500">No data anomalies or stale-feed rejections logged.</p>
        ) : (
          <div className="space-y-2 text-xs">
            {quality.events.map((ev: any) => (
              <div key={ev.id} className="border-b border-slate-100 dark:border-slate-800/60 pb-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <span className="font-mono font-bold text-red-500 mr-2">{ev.state}</span>
                  <span className="font-mono font-semibold">{ev.symbol}</span>
                  <span className="text-slate-500 ml-2">({ev.provider} · Score {ev.quality_score}/100)</span>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    {(ev.issues || []).map((i: any) => i.message).join(' | ')}
                  </div>
                </div>
                <span className="font-mono text-[11px] text-slate-400 shrink-0">{ev.action_taken}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
