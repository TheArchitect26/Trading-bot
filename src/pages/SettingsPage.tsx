import React, { useEffect, useState } from 'react';
import { Save } from 'lucide-react';
import { apiFetch } from '../lib/api';

interface SettingsPageProps {
  onBrandNameChange: (name: string) => void;
  onThemeChange: (theme: 'dark' | 'light') => void;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({ onBrandNameChange, onThemeChange }) => {
  const [settings, setSettings] = useState<Record<string, any> | null>(null);
  const [activeTab, setActiveTab] = useState<'general' | 'trading' | 'ai' | 'notifications' | 'security'>('general');
  const [savedMsg, setSavedMsg] = useState('');

  useEffect(() => {
    apiFetch('/api/settings').then((res) => setSettings(res.settings || {}));
  }, []);

  if (!settings) {
    return <div className="h-64 rounded-xl bg-slate-200 dark:bg-slate-800/60 animate-pulse" />;
  }

  const updateCat = (cat: string, field: string, value: any) => {
    setSettings({
      ...settings,
      [cat]: { ...(settings[cat] || {}), [field]: value },
    });
  };

  const handleSave = async () => {
    setSavedMsg('');
    const payload = settings[activeTab] || {};
    await apiFetch(`/api/settings/${activeTab}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    if (activeTab === 'general') {
      if (payload.appName) onBrandNameChange(payload.appName);
      if (payload.theme) onThemeChange(payload.theme);
    }
    setSavedMsg(`Saved ${activeTab} settings.`);
  };

  const cur = settings[activeTab] || {};

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-1.5">
        {(
          [
            { id: 'general', label: 'General & Branding' },
            { id: 'trading', label: 'Paper Trading' },
            { id: 'ai', label: 'AI Analyst' },
            { id: 'notifications', label: 'Notifications' },
            { id: 'security', label: 'Security & Safety' },
          ] as const
        ).map((t) => (
          <button
            key={t.id}
            onClick={() => {
              setActiveTab(t.id);
              setSavedMsg('');
            }}
            className={`px-3.5 py-2 rounded-lg text-xs font-medium min-h-[38px] ${
              activeTab === t.id
                ? 'bg-sky-500 text-slate-950 font-semibold'
                : 'border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] text-slate-600 dark:text-slate-300'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-5 space-y-4">
        {activeTab === 'general' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <label>
              <span className="text-slate-500">Application Name (White-label ready)</span>
              <input
                value={cur.appName || 'QuantPilot'}
                onChange={(e) => updateCat('general', 'appName', e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
              />
            </label>
            <label>
              <span className="text-slate-500">Theme</span>
              <select
                value={cur.theme || 'dark'}
                onChange={(e) => updateCat('general', 'theme', e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
              >
                <option value="dark">Dark Financial Interface (Default)</option>
                <option value="light">Light Interface</option>
              </select>
            </label>
            <label>
              <span className="text-slate-500">Display Currency</span>
              <select
                value={cur.currency || 'USD'}
                onChange={(e) => updateCat('general', 'currency', e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
              >
                <option value="USD">USD ($)</option>
                <option value="EUR">EUR (€)</option>
                <option value="GBP">GBP (£)</option>
              </select>
            </label>
            <label>
              <span className="text-slate-500">Timezone</span>
              <input
                value={cur.timezone || 'America/New_York'}
                onChange={(e) => updateCat('general', 'timezone', e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
              />
            </label>
          </div>
        )}

        {activeTab === 'trading' && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
            <label>
              <span className="text-slate-500">Default Timeframe</span>
              <select
                value={cur.defaultTimeframe || '1D'}
                onChange={(e) => updateCat('trading', 'defaultTimeframe', e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
              >
                <option value="1D">1D (Daily)</option>
                <option value="1H">1H (Hourly)</option>
                <option value="15M">15M (Intraday)</option>
              </select>
            </label>
            <label>
              <span className="text-slate-500">Bot Scan Interval (seconds)</span>
              <input
                type="number"
                min={10}
                value={cur.scanIntervalSec ?? 30}
                onChange={(e) => updateCat('trading', 'scanIntervalSec', Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
              />
            </label>
            <label>
              <span className="text-slate-500">Simulated Fee (bps)</span>
              <input
                type="number"
                step="0.5"
                value={cur.feeBps ?? 5}
                onChange={(e) => updateCat('trading', 'feeBps', Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
              />
            </label>
            <label>
              <span className="text-slate-500">Simulated Slippage (bps)</span>
              <input
                type="number"
                step="0.5"
                value={cur.slippageBps ?? 5}
                onChange={(e) => updateCat('trading', 'slippageBps', Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
              />
            </label>
            <label className="flex items-center gap-2 pt-5">
              <input
                type="checkbox"
                checked={Boolean(cur.paperAutoExecute)}
                onChange={(e) => updateCat('trading', 'paperAutoExecute', e.target.checked)}
              />
              <span>Allow Bot Auto-Execute in Paper Mode</span>
            </label>
          </div>
        )}

        {activeTab === 'ai' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <label>
              <span className="text-slate-500">Active AI Model</span>
              <input
                disabled
                value={cur.model || 'gemini-4-hydrogen'}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 px-3 py-2 font-mono"
              />
            </label>
            <label>
              <span className="text-slate-500">Analysis Depth</span>
              <select
                value={cur.analysisDepth || 'institutional'}
                onChange={(e) => updateCat('ai', 'analysisDepth', e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
              >
                <option value="concise">Concise Summary</option>
                <option value="institutional">Institutional Breakdown</option>
              </select>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={Boolean(cur.autoSummarizeNews)}
                onChange={(e) => updateCat('ai', 'autoSummarizeNews', e.target.checked)}
              />
              <span>Auto-summarize market news when AI is configured</span>
            </label>
          </div>
        )}

        {activeTab === 'notifications' && (
          <div className="space-y-3 text-xs">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={Boolean(cur.inApp)}
                onChange={(e) => updateCat('notifications', 'inApp', e.target.checked)}
              />
              <span>In-App Real-Time Notifications</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={Boolean(cur.browserPush)}
                onChange={(e) => updateCat('notifications', 'browserPush', e.target.checked)}
              />
              <span>Browser Push Alerts</span>
            </label>
            <p className="text-slate-500">
              Telegram and Email/Webhook credentials are configured securely via server environment variables (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `ALERT_WEBHOOK_URL`).
            </p>
          </div>
        )}

        {activeTab === 'security' && (
          <div className="space-y-3 text-xs">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={Boolean(cur.liveTradingLocked)}
                disabled
              />
              <span>Live Real-Money Execution Locked (Enforced in initial build)</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={Boolean(cur.auditLogging)}
                onChange={(e) => updateCat('security', 'auditLogging', e.target.checked)}
              />
              <span>Immutable Configuration & Order Audit Logging</span>
            </label>
            <label className="block max-w-xs">
              <span className="text-slate-500">Session Timeout (minutes)</span>
              <input
                type="number"
                value={cur.sessionTimeoutMin ?? 60}
                onChange={(e) => updateCat('security', 'sessionTimeoutMin', Number(e.target.value))}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 font-mono"
              />
            </label>
          </div>
        )}

        <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <span className="text-xs text-emerald-500 font-medium">{savedMsg}</span>
          <button
            onClick={handleSave}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 min-h-[38px]"
          >
            <Save className="w-3.5 h-3.5" />
            Save Settings
          </button>
        </div>
      </div>
    </div>
  );
};
