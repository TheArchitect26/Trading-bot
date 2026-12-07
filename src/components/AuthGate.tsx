import React, { useState } from 'react';
import { Lock, ShieldCheck, KeyRound, Eye, EyeOff, AlertCircle, Loader2 } from 'lucide-react';
import { apiFetch } from '../lib/api';

export interface AuthStatusPayload {
  configured: boolean;
  source: 'env' | 'claimed' | 'unclaimed';
  requiresSetup: boolean;
  minPasscodeLength: number;
  sessionTtlHours: number;
  authenticated?: boolean;
}

interface AuthGateProps {
  appName: string;
  status: AuthStatusPayload;
  onAuthenticated: (token: string, nextStatus?: AuthStatusPayload) => void;
}

export const AuthGate: React.FC<AuthGateProps> = ({ appName, status, onAuthenticated }) => {
  const isSetup = status.requiresSetup;
  const minLen = status.minPasscodeLength || 10;

  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmed = passcode.trim();
    if (!trimmed) {
      setError('Please enter your passcode.');
      return;
    }
    if (isSetup) {
      if (trimmed.length < minLen) {
        setError(`Passcode must be at least ${minLen} characters long.`);
        return;
      }
      if (trimmed !== confirmPasscode.trim()) {
        setError('Passcodes do not match.');
        return;
      }
    }

    setSubmitting(true);
    try {
      if (isSetup) {
        const res = await apiFetch<{ ok: boolean; token: string; status?: AuthStatusPayload }>('/api/auth/setup', {
          method: 'POST',
          body: JSON.stringify({ passcode: trimmed }),
          skipAuthCallback: true,
        });
        setPasscode('');
        setConfirmPasscode('');
        onAuthenticated(res.token, res.status);
      } else {
        const res = await apiFetch<{ ok: boolean; token: string }>('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ passcode: trimmed }),
          skipAuthCallback: true,
        });
        setPasscode('');
        onAuthenticated(res.token);
      }
    } catch (err: any) {
      setError(err?.message || 'Unable to verify passcode.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#090D16] text-slate-900 dark:text-slate-100 p-4">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0C111D] p-6 sm:p-8 shadow-2xl">
        <div className="flex items-center gap-3 mb-6">
          <img src="/icon.svg" alt="" className="w-10 h-10 rounded-lg shrink-0" />
          <div className="min-w-0">
            <h1 className="font-display text-lg font-bold tracking-tight text-slate-900 dark:text-white truncate">
              {appName}
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {isSetup ? 'First-Run Owner Protection' : 'Private Quant Workstation'}
            </p>
          </div>
        </div>

        <div className="mb-5 flex items-start gap-2.5 rounded-xl border border-sky-500/25 bg-sky-500/10 p-3.5 text-xs text-sky-700 dark:text-sky-300 leading-relaxed">
          {isSetup ? (
            <>
              <KeyRound className="w-4 h-4 mt-0.5 shrink-0" />
              <div>
                <span className="font-semibold">Claim owner access:</span> Set a strong passcode ({minLen}+ characters) to lock this server immediately. For production deploys on Railway, you can also set <code className="font-mono">ADMIN_PASSCODE</code> in server variables.
              </div>
            </>
          ) : (
            <>
              <ShieldCheck className="w-4 h-4 mt-0.5 shrink-0" />
              <div>
                All trading controls, live streams, and API connections are locked behind your owner passcode. Sessions are kept in memory only ({status.sessionTtlHours}h limit).
              </div>
            </>
          )}
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="qp-passcode"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
            >
              {isSetup ? 'Create Owner Passcode' : 'Owner Passcode'}
            </label>
            <div className="relative">
              <input
                id="qp-passcode"
                type={showPasscode ? 'text' : 'password'}
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
                autoComplete={isSetup ? 'new-password' : 'current-password'}
                autoFocus
                placeholder={isSetup ? `At least ${minLen} characters` : 'Enter owner passcode'}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#090D16] px-3.5 py-2.5 pr-11 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:border-sky-500 focus:outline-none focus:ring-2 focus:ring-sky-500/20"
              />
              <button
                type="button"
                onClick={() => setShowPasscode((v) => !v)}
                aria-label={showPasscode ? 'Hide passcode' : 'Show passcode'}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 min-h-[36px] min-w-[36px] flex items-center justify-center text-slate-500 hover:text-slate-700 dark:hover:text-slate-200"
              >
                {showPasscode ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {isSetup && (
            <div>
              <label
                htmlFor="qp-passcode-confirm"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              >
                Confirm Passcode
              </label>
              <input
                id="qp-passcode-confirm"
                type={showPasscode ? 'text' : 'password'}
                value={confirmPasscode}
                onChange={(e) => setConfirmPasscode(e.target.value)}
                autoComplete="new-password"
                placeholder="Re-enter passcode"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#090D16] px-3.5 py-2.5 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:border-sky-500 focus:outline-none focus:ring-2 focus:ring-sky-500/20"
              />
            </div>
          )}

          {error && (
            <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-600 dark:text-red-300">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-60 px-4 py-2.5 text-sm font-semibold text-white transition-colors"
          >
            {submitting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>{isSetup ? 'Locking Server…' : 'Unlocking…'}</span>
              </>
            ) : (
              <>
                <Lock className="w-4 h-4" />
                <span>{isSetup ? 'Save Passcode & Unlock' : 'Unlock Workstation'}</span>
              </>
            )}
          </button>
        </form>

        <div className="mt-6 pt-4 border-t border-slate-200 dark:border-slate-800/80 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
          <span>Paper Trading Only</span>
          <span className="font-mono">
            {status.source === 'env' ? 'Env Passcode' : status.source === 'claimed' ? 'Owner Claimed' : 'One-Time Setup'}
          </span>
        </div>
      </div>
    </div>
  );
};
