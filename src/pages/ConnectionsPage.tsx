import React, { useEffect, useState } from 'react';
import { PlugZap, CheckCircle2, ShieldAlert, Lock, Trash2, BrainCircuit, RefreshCw, Bell } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { cn } from '../lib/format';

export const ConnectionsPage: React.FC = () => {
  const [data, setData] = useState<any>(null);
  const [massiveForm, setMassiveForm] = useState({ apiKey: '', baseUrl: 'https://api.massive.com', wsUrl: 'wss://socket.massive.com' });
  const [snapForm, setSnapForm] = useState({ clientId: '', consumerKey: '' });
  const [statusMsg, setStatusMsg] = useState<Record<string, string>>({});
  const [connectingAll, setConnectingAll] = useState(false);

  const load = async () => {
    const res = await apiFetch('/api/connections');
    setData(res);
  };

  useEffect(() => {
    load();
  }, []);

  const saveAndTest = async (provider: string, config: any, credentials: any) => {
    setStatusMsg((prev) => ({ ...prev, [provider]: 'Saving & testing...' }));
    try {
      await apiFetch(`/api/connections/${provider}`, {
        method: 'POST',
        body: JSON.stringify({ enabled: true, config, credentials }),
      });
      const testRes = await apiFetch(`/api/connections/${provider}/test`, {
        method: 'POST',
        body: JSON.stringify({ ...credentials, ...config }),
      });
      setStatusMsg((prev) => ({ ...prev, [provider]: testRes.message || 'Checked' }));
      await load();
    } catch (err: any) {
      setStatusMsg((prev) => ({ ...prev, [provider]: err.message }));
    }
  };

  const disconnectProvider = async (provider: string) => {
    setStatusMsg((prev) => ({ ...prev, [provider]: 'Clearing saved credentials...' }));
    try {
      const res = await apiFetch(`/api/connections/${provider}`, { method: 'DELETE' });
      setStatusMsg((prev) => ({ ...prev, [provider]: res.message || 'Disconnected and cleared vault credentials.' }));
      await load();
    } catch (err: any) {
      setStatusMsg((prev) => ({ ...prev, [provider]: err.message }));
    }
  };

  const connectAll = async () => {
    setConnectingAll(true);
    try {
      const res = await apiFetch('/api/connections/connect-all', { method: 'POST' });
      const r = res.results || {};
      setStatusMsg({
        massive: r.massive?.message || '',
        snaptrade: r.snaptrade?.message || '',
        gemini: r.gemini?.message || '',
      });
      await load();
    } catch (err: any) {
      setStatusMsg((prev) => ({ ...prev, all: err.message }));
    } finally {
      setConnectingAll(false);
    }
  };

  if (!data) {
    return <div className="h-64 rounded-xl bg-slate-200 dark:bg-slate-800/60 animate-pulse" />;
  }

  const conns = data.connections || [];
  const brokers = data.brokers || [];
  const getConn = (p: string) => conns.find((c: any) => c.provider === p);
  const massiveConn = getConn('massive');
  const snapConn = getConn('snaptrade');

  const brain = data.aiBrain;
  const notifs = data.notifications || {};

  return (
    <div className="space-y-5">
      {/* Unified Live API & AI Brain Hub */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
          <div>
            <h2 className="text-sm font-bold flex items-center gap-2 text-slate-900 dark:text-white">
              <BrainCircuit className="w-4 h-4 text-sky-500" />
              QuantPilot AI Brain &amp; Live API Status Hub
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Environment secrets auto-connect on startup. Keys remain exclusively on the server.
            </p>
          </div>
          <button
            type="button"
            disabled={connectingAll}
            onClick={connectAll}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50 self-start sm:self-auto"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', connectingAll && 'animate-spin')} />
            {connectingAll ? 'Verifying All APIs...' : 'Connect & Test All APIs'}
          </button>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
            <div className="text-[11px] text-slate-500">AI Brain ({brain?.modelLabel || 'Gemini'})</div>
            <div className={cn('mt-1 font-mono font-bold', brain?.connected ? 'text-emerald-500' : brain?.configured ? 'text-amber-500' : 'text-slate-400')}>
              {brain?.active ? 'ACTIVE CO-PILOT' : brain?.configured ? 'STANDBY' : 'NOT SET'}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">{brain?.stats?.total ?? 0} decisions logged</div>
            <div className="text-[10px] font-mono text-slate-500 mt-0.5 truncate">
              OpenRouter Fallback:{' '}
              <span
                className={cn(
                  brain?.activeProvider === 'openrouter'
                    ? 'text-sky-500 font-semibold'
                    : brain?.openRouterProbe?.ok
                    ? 'text-emerald-500 font-semibold'
                    : brain?.openRouterConfigured
                    ? 'text-amber-500 font-semibold'
                    : 'text-slate-400'
                )}
              >
                {brain?.activeProvider === 'openrouter'
                  ? 'ACTIVE'
                  : brain?.openRouterProbe?.checked
                  ? brain?.openRouterProbe?.ok
                    ? 'READY'
                    : 'ERROR'
                  : brain?.openRouterConfigured
                  ? 'CONFIGURED'
                  : 'NOT SET'}
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
            <div className="text-[11px] text-slate-500">Massive Data</div>
            <div className={cn('mt-1 font-mono font-bold', massiveConn?.status === 'connected' ? 'text-emerald-500' : massiveConn?.status === 'error' ? 'text-red-500' : 'text-amber-500')}>
              {massiveConn?.status === 'connected' ? 'CONNECTED' : (massiveConn?.status || 'DEMO').toUpperCase()}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">{data.marketData.mode === 'live_api' ? 'Live Feed' : 'Simulated'}</div>
          </div>

          <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
            <div className="text-[11px] text-slate-500">SnapTrade</div>
            <div className={cn('mt-1 font-mono font-bold', snapConn?.status === 'connected' ? 'text-emerald-500' : snapConn?.status === 'error' ? 'text-red-500' : 'text-slate-400')}>
              {(snapConn?.status || 'not_configured').toUpperCase()}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">Read-Only Holdings</div>
          </div>

          <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
            <div className="text-[11px] text-slate-500 inline-flex items-center gap-1"><Bell className="w-3 h-3" /> Alerts Relay</div>
            <div className={cn('mt-1 font-mono font-bold', notifs.telegramConfigured || notifs.webhookConfigured ? 'text-emerald-500' : 'text-slate-400')}>
              {notifs.telegramConfigured ? 'TELEGRAM' : notifs.webhookConfigured ? 'WEBHOOK' : 'IN-APP ONLY'}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {notifs.telegramConfigured && notifs.webhookConfigured ? '+ Webhook' : 'Server push ready'}
            </div>
          </div>
        </div>

        {(statusMsg.gemini || statusMsg.all || brain?.lastError) && (
          <div className="text-xs text-slate-600 dark:text-slate-300 font-mono">
            {statusMsg.gemini || statusMsg.all || brain?.lastError}
          </div>
        )}
      </div>

      <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-700 dark:text-amber-300 flex items-start gap-2.5">
        <Lock className="w-4 h-4 shrink-0 mt-0.5" />
        <div>
          <div className="font-semibold">Server-Side Encrypted Credential Vault & Paper Safety Lock</div>
          <p className="mt-0.5">
            API keys entered here are encrypted with AES-256-GCM on the Node server and never returned to frontend bundles. For persistent keys across server restarts, set <span className="font-mono">SESSION_SECRET</span> or provider keys in the environment Secrets panel. Real-money live trading and transfers are disabled in this build.
          </p>
        </div>
      </div>

      {/* Massive Market Data */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
          <div>
            <h2 className="text-sm font-bold flex items-center gap-2">
              <PlugZap className="w-4 h-4 text-sky-500" />
              Massive Market Data Integration
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Supports historical OHLCV, quotes, aggregates, market status, news, and WebSocket streaming via provider abstraction.
            </p>
          </div>
          <span className={cn('font-mono text-xs font-semibold', massiveConn?.status === 'connected' ? 'text-emerald-500' : 'text-amber-500')}>
            {massiveConn?.status === 'connected' ? 'CONNECTED' : 'DEMO FALLBACK'}
          </span>
        </div>

        {massiveConn?.credentialsUnreadable && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-500">
            Stored Massive API key could not be decrypted (server encryption key rotated or ephemeral). Please re-enter and save your API key.
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <label>
            <span className="text-slate-500">
              Massive API Key {massiveConn?.hasCredentials ? `(${massiveConn?.credentialsSource === 'env' ? 'Env Secret Active' : 'Saved in Vault'})` : ''}
            </span>
            <input
              type="password"
              value={massiveForm.apiKey}
              onChange={(e) => setMassiveForm({ ...massiveForm, apiKey: e.target.value })}
              placeholder="Stored server-side only"
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
            />
          </label>
          <label>
            <span className="text-slate-500">REST Base URL</span>
            <input
              value={massiveForm.baseUrl}
              onChange={(e) => setMassiveForm({ ...massiveForm, baseUrl: e.target.value })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
            />
          </label>
          <label>
            <span className="text-slate-500">WebSocket URL</span>
            <input
              value={massiveForm.wsUrl}
              onChange={(e) => setMassiveForm({ ...massiveForm, wsUrl: e.target.value })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-slate-500">{statusMsg.massive || data.marketData.lastError || `Rate limit: ${data.marketData.rateLimitRemaining}/${data.marketData.rateLimitMax}`}</span>
          <div className="flex items-center gap-2">
            {(massiveConn?.hasCredentials || massiveConn?.credentialsUnreadable) && (
              <button
                onClick={() => disconnectProvider('massive')}
                className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 px-3 py-2 text-xs font-semibold text-red-500 hover:bg-red-500/10"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Disconnect
              </button>
            )}
            <button
              onClick={() =>
                saveAndTest(
                  'massive',
                  { baseUrl: massiveForm.baseUrl, wsUrl: massiveForm.wsUrl },
                  massiveForm.apiKey ? { apiKey: massiveForm.apiKey } : {}
                )
              }
              className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400"
            >
              Save & Test Massive
            </button>
          </div>
        </div>
      </div>

      {/* SnapTrade Brokerage Aggregation */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-5 space-y-4">
        <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
          <div>
            <h3 className="text-sm font-bold">SnapTrade Brokerage Aggregation</h3>
            <p className="text-xs text-slate-500">Read-only holdings &amp; account status (unsupported ops disabled)</p>
          </div>
          <span className={cn('font-mono text-xs uppercase font-semibold', snapConn?.status === 'connected' ? 'text-emerald-500' : 'text-slate-400')}>
            {snapConn?.status || 'not_configured'}
          </span>
        </div>

        {snapConn?.credentialsUnreadable && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-500">
            Stored SnapTrade credentials need to be re-entered due to key rotation.
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <label className="block">
            <span className="text-slate-500">
              SnapTrade Client ID {snapConn?.hasCredentials ? `(${snapConn?.credentialsSource === 'env' ? 'Env Secret Active' : 'Saved in Vault'})` : ''}
            </span>
            <input
              value={snapForm.clientId}
              onChange={(e) => setSnapForm({ ...snapForm, clientId: e.target.value })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
            />
          </label>
          <label className="block">
            <span className="text-slate-500">SnapTrade Consumer Key</span>
            <input
              type="password"
              value={snapForm.consumerKey}
              onChange={(e) => setSnapForm({ ...snapForm, consumerKey: e.target.value })}
              className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={cn('text-xs', (statusMsg.snaptrade || snapConn?.lastError) && snapConn?.status === 'error' ? 'text-red-500' : 'text-slate-500')}>
            {statusMsg.snaptrade || snapConn?.lastError || 'Order execution & transfers disabled.'}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            {(snapConn?.hasCredentials || snapConn?.credentialsUnreadable) && (
              <button
                onClick={() => disconnectProvider('snaptrade')}
                className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 px-2.5 py-2 text-xs font-semibold text-red-500 hover:bg-red-500/10"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Clear
              </button>
            )}
            <button
              onClick={() =>
                saveAndTest(
                  'snaptrade',
                  { readOnlyAggregation: true },
                  snapForm.clientId ? { clientId: snapForm.clientId, consumerKey: snapForm.consumerKey } : {}
                )
              }
              className="rounded-lg border border-slate-300 dark:border-slate-700 px-3.5 py-2 text-xs font-semibold hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
            >
              Test SnapTrade
            </button>
          </div>
        </div>
      </div>

      {/* Explicit Broker Capability Matrix */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
        <h3 className="text-sm font-semibold mb-3">Brokerage Capability & Safety Matrix</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                <th className="py-2">Provider</th>
                <th className="py-2">Mode</th>
                <th className="py-2">Paper Trading</th>
                <th className="py-2">Holdings Read</th>
                <th className="py-2">Live Trades</th>
                <th className="py-2">Deposits/Withdrawals</th>
              </tr>
            </thead>
            <tbody>
              {brokers.map((b: any) => (
                <tr key={b.provider} className="border-b border-slate-100 dark:border-slate-800/60">
                  <td className="py-2.5 font-medium">{b.label}</td>
                  <td className="py-2.5 font-mono text-slate-500">{b.mode}</td>
                  <td className="py-2.5">{b.capabilities.paperTrading ? <CheckCircle2 className="w-4 h-4 text-emerald-500" /> : 'Disabled'}</td>
                  <td className="py-2.5">{b.capabilities.positionsRead ? <CheckCircle2 className="w-4 h-4 text-emerald-500" /> : 'Not Configured'}</td>
                  <td className="py-2.5 text-amber-500 inline-flex items-center gap-1"><ShieldAlert className="w-3.5 h-3.5" /> Locked</td>
                  <td className="py-2.5 text-slate-400">Disabled</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
