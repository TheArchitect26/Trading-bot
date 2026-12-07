import React, { useEffect, useState } from 'react';
import { Bell, Plus, Trash2, CheckCheck } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { cn } from '../lib/format';

export const AlertsPage: React.FC<{ onReadNotifications: () => void }> = ({ onReadNotifications }) => {
  const [alerts, setAlerts] = useState<any[]>([]);
  const [notifications, setNotifications] = useState<any[]>([]);
  const [form, setForm] = useState({
    name: '',
    symbol: 'NVDA',
    conditionType: 'price_level',
    operator: '>=',
    threshold: '150',
    channelInApp: true,
    channelTelegram: false,
    channelEmail: false,
    channelPush: false,
  });

  const load = async () => {
    const res = await apiFetch('/api/alerts');
    setAlerts(res.alerts || []);
    setNotifications(res.notifications || []);
  };

  useEffect(() => {
    load();
  }, []);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim()) return;
    await apiFetch('/api/alerts', {
      method: 'POST',
      body: JSON.stringify({
        ...form,
        threshold: form.threshold ? Number(form.threshold) : null,
      }),
    });
    setForm({ ...form, name: '' });
    load();
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
      {/* Alert Rule Builder & Active Rules */}
      <div className="space-y-4">
        <form onSubmit={handleCreate} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-3">
          <h2 className="text-sm font-semibold flex items-center gap-2">
            <Plus className="w-4 h-4 text-sky-500" />
            Create Alert Rule
          </h2>
          <div className="grid grid-cols-2 gap-3 text-xs">
            <label className="col-span-2">
              <span className="text-slate-500">Alert Name</span>
              <input
                required
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="e.g. NVDA Breakout Trigger"
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
              />
            </label>
            <label>
              <span className="text-slate-500">Condition</span>
              <select
                value={form.conditionType}
                onChange={(e) => setForm({ ...form, conditionType: e.target.value })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2"
              >
                <option value="price_level">Price Level ($)</option>
                <option value="pct_move">Daily % Move</option>
                <option value="rsi_level">RSI (14) Level</option>
                <option value="breakout">20D Volume Breakout</option>
                <option value="portfolio_drawdown">Portfolio Drawdown (%)</option>
              </select>
            </label>
            <label>
              <span className="text-slate-500">Symbol (if asset rule)</span>
              <input
                value={form.symbol}
                onChange={(e) => setForm({ ...form, symbol: e.target.value.toUpperCase() })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono uppercase"
              />
            </label>
            <label>
              <span className="text-slate-500">Operator</span>
              <select
                value={form.operator}
                onChange={(e) => setForm({ ...form, operator: e.target.value })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
              >
                <option value=">=">&gt;= (Above)</option>
                <option value="<=">&lt;= (Below)</option>
              </select>
            </label>
            <label>
              <span className="text-slate-500">Threshold</span>
              <input
                type="number"
                step="any"
                value={form.threshold}
                onChange={(e) => setForm({ ...form, threshold: e.target.value })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
              />
            </label>
          </div>
          <div className="flex flex-wrap gap-4 pt-1 text-xs">
            {[
              { key: 'channelInApp', label: 'In-App' },
              { key: 'channelTelegram', label: 'Telegram' },
              { key: 'channelEmail', label: 'Email / Webhook' },
              { key: 'channelPush', label: 'Browser Push' },
            ].map((ch) => (
              <label key={ch.key} className="inline-flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={(form as any)[ch.key]}
                  onChange={(e) => setForm({ ...form, [ch.key]: e.target.checked })}
                />
                <span>{ch.label}</span>
              </label>
            ))}
          </div>
          <button type="submit" className="w-full rounded-lg bg-sky-500 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400">
            Save Alert Rule
          </button>
        </form>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-2.5">
          <h3 className="text-sm font-semibold">Configured Alert Rules ({alerts.length})</h3>
          {alerts.map((al) => (
            <div key={al.id} className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 p-3 text-xs">
              <div>
                <div className="font-semibold text-slate-900 dark:text-white">{al.name}</div>
                <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                  {al.symbol || 'PORTFOLIO'} · {al.condition_type} {al.operator} {al.threshold ?? ''}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={async () => {
                    await apiFetch(`/api/alerts/${al.id}`, {
                      method: 'PATCH',
                      body: JSON.stringify({ enabled: !al.enabled }),
                    });
                    load();
                  }}
                  className={cn(
                    'px-2 py-1 rounded text-[11px] font-mono border',
                    al.enabled ? 'border-emerald-500/40 text-emerald-500' : 'border-slate-400 text-slate-400'
                  )}
                >
                  {al.enabled ? 'ON' : 'OFF'}
                </button>
                <button
                  onClick={async () => {
                    await apiFetch(`/api/alerts/${al.id}`, { method: 'DELETE' });
                    load();
                  }}
                  className="text-slate-400 hover:text-red-500 p-1"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Notification Feed */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-3">
        <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
          <h3 className="text-sm font-semibold flex items-center gap-2">
            <Bell className="w-4 h-4 text-amber-500" />
            Notification Feed
          </h3>
          <button
            onClick={async () => {
              await apiFetch('/api/notifications/read-all', { method: 'POST' });
              await load();
              onReadNotifications();
            }}
            className="inline-flex items-center gap-1 text-xs text-sky-500 hover:underline"
          >
            <CheckCheck className="w-3.5 h-3.5" />
            Mark all read
          </button>
        </div>

        <div className="space-y-2.5 max-h-[540px] overflow-y-auto">
          {notifications.map((n) => (
            <div
              key={n.id}
              className={cn(
                'rounded-lg border p-3 text-xs',
                n.is_read
                  ? 'border-slate-200 dark:border-slate-800/70 opacity-75'
                  : 'border-sky-500/40 bg-sky-500/5'
              )}
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-900 dark:text-white">{n.title}</span>
                <span className="text-[11px] font-mono text-slate-500">{new Date(n.created_at).toLocaleString()}</span>
              </div>
              <p className="mt-1 text-slate-600 dark:text-slate-300">{n.message}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
