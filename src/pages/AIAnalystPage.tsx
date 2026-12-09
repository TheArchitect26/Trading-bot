import React, { useEffect, useState } from 'react';
import {
  Send,
  Trash2,
  BrainCircuit,
  AlertTriangle,
  FileText,
  Lightbulb,
  CalendarCheck,
  Shield,
  Plus,
  Zap,
  Activity,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { cn } from '../lib/format';

type AIRole = 'MARKET ANALYST' | 'STRATEGY RESEARCHER' | 'RISK OFFICER' | 'PERFORMANCE REVIEWER';

const ROLES: AIRole[] = ['MARKET ANALYST', 'STRATEGY RESEARCHER', 'RISK OFFICER', 'PERFORMANCE REVIEWER'];

const SUGGESTED_PROMPTS: Record<AIRole, string[]> = {
  'MARKET ANALYST': [
    'Summarize current market regime, top scanner momentum leaders, and upcoming catalysts.',
    'Analyze breadth and volatility conditions across SPY, QQQ, and BTC-USD.',
  ],
  'STRATEGY RESEARCHER': [
    'Evaluate strategy validation verdicts, walk-forward robustness, and drift status.',
    'Compare active strategies against current market regime suitability.',
  ],
  'RISK OFFICER': [
    'Audit portfolio correlation concentration, risk budget usage, and unresolved risk events.',
    'Assess tail-sequence drawdown exposure from Monte Carlo and data integrity status.',
  ],
  'PERFORMANCE REVIEWER': [
    'Attribute closed trade P&L, execution slippage/friction costs, and win/loss expectancy.',
    'Review open research hypotheses against observed validation and paper outcomes.',
  ],
};

const SECTION_LABELS: Array<{ key: string; title: string }> = [
  { key: 'observedData', title: '1. OBSERVED DATA' },
  { key: 'interpretation', title: '2. INTERPRETATION' },
  { key: 'counterargument', title: '3. COUNTERARGUMENT' },
  { key: 'riskFactors', title: '4. RISK FACTORS' },
  { key: 'scenarios', title: '5. SCENARIOS' },
  { key: 'confidence', title: '6. CONFIDENCE' },
  { key: 'actionStatus', title: '7. ACTION STATUS' },
];

export const AIAnalystPage: React.FC = () => {
  const [tab, setTab] = useState<'brain' | 'researcher' | 'hypotheses' | 'briefings'>('brain');
  const [brain, setBrain] = useState<any>(null);
  const [pulseLoading, setPulseLoading] = useState(false);
  const [activeRole, setActiveRole] = useState<AIRole>('MARKET ANALYST');
  const [messages, setMessages] = useState<any[]>([]);
  const [reports, setReports] = useState<any[]>([]);
  const [selectedReport, setSelectedReport] = useState<any>(null);
  const [hypotheses, setHypotheses] = useState<any[]>([]);
  const [briefings, setBriefings] = useState<any[]>([]);
  const [configured, setConfigured] = useState(true);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [genLoading, setGenLoading] = useState(false);
  const [error, setError] = useState('');

  const [newHyp, setNewHyp] = useState({
    title: '',
    scope: 'STRAT_MOMENTUM',
    thesis: '',
    expectedRegime: 'STRONG_BULLISH',
    targetMetric: 'OOS Sharpe >= 0.8',
  });

  const loadAll = async () => {
    const [histRes, repRes, hypRes, brfRes, brainRes] = await Promise.all([
      apiFetch('/api/ai/history'),
      apiFetch('/api/ai/reports').catch(() => ({ reports: [] })),
      apiFetch('/api/research/hypotheses').catch(() => ({ hypotheses: [] })),
      apiFetch('/api/reports/briefings').catch(() => ({ briefings: [] })),
      apiFetch('/api/brain/status').catch(() => null),
    ]);
    setMessages(histRes.messages || []);
    setConfigured(Boolean(histRes.configured || brainRes?.configured));
    const rList = repRes.reports || [];
    setReports(rList);
    if (rList.length > 0 && !selectedReport) setSelectedReport(rList[0]);
    setHypotheses(hypRes.hypotheses || []);
    setBriefings(brfRes.briefings || []);
    if (brainRes) setBrain(brainRes);
  };

  const handleToggleBrain = async (patch: Record<string, boolean | number>) => {
    setError('');
    try {
      const res = await apiFetch('/api/brain/config', {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      if (res.status) setBrain(res.status);
    } catch (err: any) {
      setError(err.message || 'Failed to update AI Brain settings');
    }
  };

  const handleRunPulse = async () => {
    setPulseLoading(true);
    setError('');
    try {
      const res = await apiFetch('/api/brain/pulse', { method: 'POST' });
      if (res.status) setBrain(res.status);
      else await loadAll();
    } catch (err: any) {
      setError(err.message || 'AI Brain pulse failed');
    } finally {
      setPulseLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleGenerateStructured = async (customPrompt?: string) => {
    setGenLoading(true);
    setError('');
    try {
      const prompt =
        customPrompt ||
        input.trim() ||
        `Generate a full 7-section ${activeRole} report grounded in live QuantPilot telemetry.`;
      const res = await apiFetch('/api/ai/research', {
        method: 'POST',
        body: JSON.stringify({ role: activeRole, prompt }),
      });
      setSelectedReport(res);
      await loadAll();
    } catch (err: any) {
      setError(err.message || 'Structured research generation failed');
    } finally {
      setGenLoading(false);
    }
  };

  const sendChatPrompt = async (text: string) => {
    if (!text.trim() || loading) return;
    setError('');
    const optimistic = {
      id: `tmp_${Date.now()}`,
      role: 'user',
      content: `[${activeRole}] ${text.trim()}`,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimistic]);
    setInput('');
    setLoading(true);
    try {
      const reply = await apiFetch('/api/ai/chat', {
        method: 'POST',
        body: JSON.stringify({ prompt: text.trim(), role: activeRole }),
      });
      setMessages((prev) => [...prev, reply]);
    } catch (err: any) {
      setError(err.message || 'AI Analyst chat failed');
    } finally {
      setLoading(false);
    }
  };

  const handleCreateHypothesis = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newHyp.title.trim() || !newHyp.thesis.trim()) return;
    await apiFetch('/api/research/hypotheses', {
      method: 'POST',
      body: JSON.stringify(newHyp),
    });
    setNewHyp({
      title: '',
      scope: 'STRAT_MOMENTUM',
      thesis: '',
      expectedRegime: 'STRONG_BULLISH',
      targetMetric: 'OOS Sharpe >= 0.8',
    });
    await loadAll();
  };

  const handleRecordOutcome = async (id: string, resultStatus: string) => {
    await apiFetch(`/api/research/hypotheses/${id}/outcome`, {
      method: 'POST',
      body: JSON.stringify({
        resultStatus,
        observedValue: new Date().toISOString().slice(0, 10),
        summary: `Marked ${resultStatus} from Research Memory workspace.`,
      }),
    });
    await loadAll();
  };

  const handleGenerateBriefing = async (reportType: 'DAILY_BRIEFING' | 'EOD_REPORT') => {
    setGenLoading(true);
    try {
      await apiFetch('/api/reports/briefings', {
        method: 'POST',
        body: JSON.stringify({ reportType }),
      });
      await loadAll();
    } finally {
      setGenLoading(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header & Tabs */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold flex items-center gap-2 text-slate-900 dark:text-white">
            <BrainCircuit className="w-4 h-4 text-sky-500" />
            QuantPilot AI Brain &amp; Research Lab
            {brain?.active && (
              <span className="font-mono text-[11px] font-bold px-2 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-emerald-500">
                CONNECTED · {brain.modelLabel}
              </span>
            )}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 flex items-center gap-1.5">
            <Shield className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
            Pre-trade signal gating + continuous live demo-trade learning · Deterministic Python Risk Engine &amp; capital cap hold final authority
          </p>
        </div>

        <div className="flex flex-wrap gap-2 text-xs">
          {[
            { id: 'brain', label: `AI Brain Co-Pilot (${brain?.stats?.total ?? 0})`, icon: Activity },
            { id: 'researcher', label: 'AI Researcher (4 Roles)', icon: BrainCircuit },
            { id: 'hypotheses', label: `Hypotheses (${hypotheses.length})`, icon: Lightbulb },
            { id: 'briefings', label: `Briefings (${briefings.length})`, icon: CalendarCheck },
          ].map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                onClick={() => setTab(t.id as any)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-lg px-3 py-2 font-medium border transition-colors min-h-[38px]',
                  tab === t.id
                    ? 'bg-sky-500 border-sky-500 text-slate-950 font-semibold'
                    : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                )}
              >
                <Icon className="w-3.5 h-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>
      </div>

      {!configured && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-300 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>
            <strong>GEMINI_API_KEY</strong> is not set in the running container: active AI Brain and chat are on standby, while <strong>Structured 7-Section Reports</strong> &amp; <strong>Daily/EOD Briefings</strong> generate deterministic tool-backed telemetry reports. Add <code>GEMINI_API_KEY</code> (or <code>GOOGLE_API_KEY</code>) to your service <strong>Variables</strong> and click <strong>Deploy / Restart</strong> to activate.
          </span>
        </div>
      )}

      {/* TAB 0: ACTIVE AI BRAIN CO-PILOT */}
      {tab === 'brain' && (
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  Autonomous AI Co-Pilot Controls
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  {brain?.authorityNotice || 'Reviews BUY signals (approve, scale down, or veto) and learns continuously from closed demo trades.'}
                </p>
              </div>
              <button
                type="button"
                disabled={pulseLoading || !configured}
                onClick={handleRunPulse}
                className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50 self-start sm:self-auto"
              >
                <Zap className="w-3.5 h-3.5" />
                {pulseLoading ? 'Thinking Across Live APIs...' : 'Run Live Brain Pulse'}
              </button>
            </div>

            {error && <div className="text-xs text-red-500 rounded-lg bg-red-500/10 p-3">{error}</div>}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <label className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 flex items-center justify-between gap-2 cursor-pointer">
                <div>
                  <div className="font-semibold text-slate-900 dark:text-white">Master AI Brain Switch</div>
                  <div className="text-[11px] text-slate-500">Connect Gemini to live bot &amp; learning</div>
                </div>
                <input
                  type="checkbox"
                  checked={Boolean(brain?.config?.enabled)}
                  onChange={(e) => handleToggleBrain({ enabled: e.target.checked })}
                  className="h-4 w-4 accent-emerald-500"
                />
              </label>

              <label className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 flex items-center justify-between gap-2 cursor-pointer">
                <div>
                  <div className="font-semibold text-slate-900 dark:text-white">Pre-Trade Signal Gate</div>
                  <div className="text-[11px] text-slate-500">APPROVE / CAUTION / VETO BUY signals</div>
                </div>
                <input
                  type="checkbox"
                  checked={Boolean(brain?.config?.signalGateEnabled)}
                  onChange={(e) => handleToggleBrain({ signalGateEnabled: e.target.checked })}
                  className="h-4 w-4 accent-sky-500"
                />
              </label>

              <label className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 flex items-center justify-between gap-2 cursor-pointer">
                <div>
                  <div className="font-semibold text-slate-900 dark:text-white">Live Trade Learning</div>
                  <div className="text-[11px] text-slate-500">Extract rules &amp; tune active style after closes</div>
                </div>
                <input
                  type="checkbox"
                  checked={Boolean(brain?.config?.learningEnabled ?? brain?.config?.trainingGuidanceEnabled)}
                  onChange={(e) => handleToggleBrain({ learningEnabled: e.target.checked })}
                  className="h-4 w-4 accent-sky-500"
                />
              </label>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs font-mono">
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                <div className="text-[11px] text-slate-500 font-sans">Approvals</div>
                <div className="text-sm font-bold text-emerald-500">{brain?.stats?.approvals ?? 0}</div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                <div className="text-[11px] text-slate-500 font-sans">Cautions (Scaled)</div>
                <div className="text-sm font-bold text-amber-500">{brain?.stats?.cautions ?? 0}</div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                <div className="text-[11px] text-slate-500 font-sans">Vetoes</div>
                <div className="text-sm font-bold text-red-500">{brain?.stats?.vetoes ?? 0}</div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                <div className="text-[11px] text-slate-500 font-sans">Active Lessons</div>
                <div className="text-sm font-bold text-sky-500">{brain?.learning?.activeLessons ?? 0}</div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5">
                <div className="text-[11px] text-slate-500 font-sans">Live Pulses</div>
                <div className="text-sm font-bold text-slate-900 dark:text-white">{brain?.stats?.pulses ?? 0}</div>
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-3">
            <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wide">
              Audited AI Brain Decision Log
            </h3>
            {(brain?.decisions || []).length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-500">
                No AI Brain decisions logged yet. Click <strong>Run Live Brain Pulse</strong> or start the Paper Bot to begin live learning on your demo account.
              </div>
            ) : (
              <div className="space-y-2.5 max-h-[28rem] overflow-y-auto text-xs">
                {brain.decisions.map((d: any) => (
                  <div key={d.id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={cn(
                            'font-mono text-[11px] font-bold px-2 py-0.5 rounded border',
                            d.aiVerdict === 'APPROVE'
                              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500'
                              : d.aiVerdict === 'CAUTION'
                              ? 'border-amber-500/40 bg-amber-500/10 text-amber-500'
                              : d.aiVerdict === 'VETO'
                              ? 'border-red-500/40 bg-red-500/10 text-red-500'
                              : 'border-sky-500/40 bg-sky-500/10 text-sky-400'
                          )}
                        >
                          {d.aiVerdict}
                        </span>
                        <span className="font-mono text-[11px] text-slate-500">{d.source}</span>
                        {d.symbol && <span className="font-semibold text-slate-900 dark:text-white">{d.symbol}</span>}
                        {d.strategyName && <span className="text-slate-500">· {d.strategyName}</span>}
                        {d.action && !d.symbol && <span className="font-mono text-slate-400">· {d.action}</span>}
                      </div>
                      <span className="font-mono text-[11px] text-slate-500">
                        {d.confidencePct}% conf · {d.latencyMs}ms · {new Date(d.createdAt).toLocaleTimeString()}
                      </span>
                    </div>
                    <p className="text-slate-700 dark:text-slate-300 leading-relaxed">{d.thesis}</p>
                    {(d.riskFlags?.length > 0 || d.suggestedParams) && (
                      <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-slate-500 pt-0.5">
                        {d.aiVerdict === 'CAUTION' && (
                          <span className="text-amber-500">Size: {d.sizeMultiplier}x</span>
                        )}
                        {d.riskFlags?.map((f: string, idx: number) => (
                          <span key={idx} className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800">
                            {f}
                          </span>
                        ))}
                        {d.suggestedParams && (
                          <span className="text-sky-400">
                            Params: {JSON.stringify(d.suggestedParams)}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 1: AI RESEARCHER */}
      {tab === 'researcher' && (
        <div className="space-y-4">
          {/* Role Switcher */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-2 text-xs">
              {ROLES.map((r) => (
                <button
                  key={r}
                  onClick={() => setActiveRole(r)}
                  className={cn(
                    'rounded-lg px-3 py-1.5 font-mono font-semibold border transition-colors',
                    activeRole === r
                      ? 'border-sky-500 bg-sky-500/15 text-sky-400'
                      : 'border-slate-200 dark:border-slate-800 text-slate-500'
                  )}
                >
                  {r}
                </button>
              ))}
            </div>
            <button
              onClick={() => handleGenerateStructured()}
              disabled={genLoading}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 min-h-[38px]"
            >
              <FileText className="w-3.5 h-3.5" />
              {genLoading ? 'Synthesizing 7-Section Report...' : `Generate ${activeRole} Report`}
            </button>
          </div>

          <div className="flex flex-wrap gap-2">
            {SUGGESTED_PROMPTS[activeRole].map((p) => (
              <button
                key={p}
                onClick={() => handleGenerateStructured(p)}
                className="text-left rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] hover:border-sky-500/50 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-300"
              >
                {p}
              </button>
            ))}
          </div>

          {error && <div className="text-xs text-red-500 rounded-lg bg-red-500/10 p-3">{error}</div>}

          {/* 7-Section Structured Research Report Viewer */}
          {selectedReport && selectedReport.sections && (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-200 dark:border-slate-800">
                <div className="text-xs">
                  <span className="font-mono font-bold text-sky-500">{selectedReport.role}</span>
                  <span className="mx-2 text-slate-400">·</span>
                  <span className="text-slate-500 font-mono">{selectedReport.model}</span>
                </div>
                <div className="text-[11px] font-mono text-slate-500">
                  Tools: {(selectedReport.toolsUsed || []).join(', ')}
                </div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                {SECTION_LABELS.map((sec) => (
                  <div
                    key={sec.key}
                    className={cn(
                      'rounded-lg border border-slate-200 dark:border-slate-800 p-3 bg-slate-50/70 dark:bg-slate-900/40',
                      sec.key === 'actionStatus' && 'md:col-span-2 border-emerald-500/30 bg-emerald-500/5'
                    )}
                  >
                    <div className="font-mono text-[11px] font-bold text-slate-700 dark:text-slate-200 mb-1">
                      {sec.title}
                    </div>
                    <div className="text-slate-600 dark:text-slate-300 leading-relaxed whitespace-pre-wrap">
                      {selectedReport.sections[sec.key]}
                    </div>
                  </div>
                ))}
              </div>
              {reports.length > 1 && (
                <div className="flex flex-wrap gap-2 pt-2 border-t border-slate-200 dark:border-slate-800 text-[11px]">
                  <span className="text-slate-500">Saved reports:</span>
                  {reports.slice(0, 5).map((r) => (
                    <button
                      key={r.id}
                      onClick={() => setSelectedReport(r)}
                      className={cn('font-mono hover:underline', selectedReport?.id === r.id ? 'text-sky-400 font-semibold' : 'text-slate-500')}
                    >
                      {r.role} ({new Date(r.createdAt).toLocaleTimeString()})
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Grounded Interactive Q&A Thread */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wide">
                Grounded Q&amp;A Thread ({activeRole})
              </h3>
              <button
                onClick={async () => {
                  await apiFetch('/api/ai/clear', { method: 'POST' });
                  setMessages([]);
                }}
                className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-300"
              >
                <Trash2 className="w-3.5 h-3.5" /> Clear
              </button>
            </div>
            <div className="max-h-64 overflow-y-auto space-y-3">
              {messages.map((m) => (
                <div
                  key={m.id}
                  className={cn(
                    'rounded-xl p-3 text-xs leading-relaxed whitespace-pre-wrap',
                    m.role === 'user'
                      ? 'ml-auto max-w-2xl bg-sky-500/15 border border-sky-500/30'
                      : 'mr-auto max-w-3xl bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800'
                  )}
                >
                  <div className="text-[11px] font-semibold mb-1 text-slate-500">
                    {m.role === 'user' ? 'You' : 'QuantPilot AI Researcher'}
                    {m.toolsUsed?.length > 0 && (
                      <span className="ml-2 font-mono text-sky-500">· Tools: {m.toolsUsed.join(', ')}</span>
                    )}
                  </div>
                  {m.content}
                </div>
              ))}
              {loading && (
                <div className="text-xs text-slate-500 font-mono animate-pulse">
                  Querying read-only portfolio &amp; quantitative tools...
                </div>
              )}
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                sendChatPrompt(input);
              }}
              className="flex items-center gap-2 pt-2"
            >
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder={`Ask ${activeRole} a read-only analytical question...`}
                className="flex-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3.5 py-2.5 text-xs focus:outline-none focus:border-sky-500"
              />
              <button
                type="submit"
                disabled={loading || !input.trim()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-sky-500 px-4 py-2.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-40"
              >
                <Send className="w-3.5 h-3.5" />
                Ask
              </button>
            </form>
          </div>
        </div>
      )}

      {/* TAB 2: RESEARCH HYPOTHESIS MEMORY */}
      {tab === 'hypotheses' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <form
            onSubmit={handleCreateHypothesis}
            className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-3 text-xs"
          >
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
              <Plus className="w-4 h-4 text-sky-500" /> Log Quant Hypothesis
            </h3>
            <label className="block">
              <span className="text-slate-500">Hypothesis Title</span>
              <input
                required
                value={newHyp.title}
                onChange={(e) => setNewHyp({ ...newHyp, title: e.target.value })}
                placeholder="e.g. Momentum outperforms in Strong Bullish regimes"
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
              />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label>
                <span className="text-slate-500">Scope / Strategy</span>
                <input
                  value={newHyp.scope}
                  onChange={(e) => setNewHyp({ ...newHyp, scope: e.target.value })}
                  className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
                />
              </label>
              <label>
                <span className="text-slate-500">Expected Regime</span>
                <input
                  value={newHyp.expectedRegime}
                  onChange={(e) => setNewHyp({ ...newHyp, expectedRegime: e.target.value })}
                  className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
                />
              </label>
            </div>
            <label className="block">
              <span className="text-slate-500">Success Metric</span>
              <input
                value={newHyp.targetMetric}
                onChange={(e) => setNewHyp({ ...newHyp, targetMetric: e.target.value })}
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
              />
            </label>
            <label className="block">
              <span className="text-slate-500">Falsifiable Thesis</span>
              <textarea
                required
                rows={3}
                value={newHyp.thesis}
                onChange={(e) => setNewHyp({ ...newHyp, thesis: e.target.value })}
                placeholder="Describe testable assumptions and failure criteria..."
                className="mt-1 w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
              />
            </label>
            <button type="submit" className="w-full rounded-lg bg-sky-500 py-2 font-semibold text-slate-950 hover:bg-sky-400">
              Save Hypothesis
            </button>
          </form>

          <div className="lg:col-span-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-3">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Tracked Research Hypotheses</h3>
            {hypotheses.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-500">
                No hypotheses logged yet. Record falsifiable strategy/regime hypotheses to track outcomes over time.
              </div>
            ) : (
              <div className="space-y-3 text-xs">
                {hypotheses.map((h) => (
                  <div key={h.id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900 dark:text-white">{h.title}</span>
                      <span
                        className={cn(
                          'font-mono text-[11px] font-bold px-2 py-0.5 rounded border',
                          h.status === 'CONFIRMED'
                            ? 'border-emerald-500/40 text-emerald-500 bg-emerald-500/10'
                            : h.status === 'REFUTED'
                            ? 'border-red-500/40 text-red-500 bg-red-500/10'
                            : 'border-sky-500/40 text-sky-400 bg-sky-500/10'
                        )}
                      >
                        {h.status}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono text-slate-500">
                      {h.scope} · Regime: {h.expected_regime} · Target: {h.target_metric}
                    </div>
                    <p className="text-slate-600 dark:text-slate-300">{h.thesis}</p>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <span className="text-[11px] text-slate-500">Record outcome:</span>
                      {(['CONFIRMED', 'REFUTED', 'INCONCLUSIVE'] as const).map((st) => (
                        <button
                          key={st}
                          onClick={() => handleRecordOutcome(h.id, st)}
                          className="rounded border border-slate-300 dark:border-slate-700 px-2 py-0.5 text-[11px] font-mono hover:bg-slate-100 dark:hover:bg-slate-800"
                        >
                          {st}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: REPRODUCIBLE DAILY & EOD BRIEFINGS */}
      {tab === 'briefings' && (
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-slate-500">
              Generate reproducible, timestamped briefings directly from portfolio, regime, catalyst, and risk persistence.
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => handleGenerateBriefing('DAILY_BRIEFING')}
                disabled={genLoading}
                className="rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400"
              >
                Generate Daily Briefing
              </button>
              <button
                onClick={() => handleGenerateBriefing('EOD_REPORT')}
                disabled={genLoading}
                className="rounded-lg border border-sky-500/40 bg-sky-500/10 px-3.5 py-2 text-xs font-semibold text-sky-400 hover:bg-sky-500/20"
              >
                Generate EOD Attribution Report
              </button>
            </div>
          </div>

          <div className="space-y-3">
            {briefings.length === 0 ? (
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-8 text-center text-xs text-slate-500">
                No briefings generated yet. Click above to snapshot the current session.
              </div>
            ) : (
              briefings.map((b) => (
                <div key={b.id} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-2">
                  <div className="flex items-center justify-between text-xs border-b border-slate-200 dark:border-slate-800 pb-2">
                    <span className="font-mono font-bold text-sky-500">{b.reportType}</span>
                    <span className="font-mono text-slate-500">{new Date(b.createdAt).toLocaleString()}</span>
                  </div>
                  <pre className="text-xs font-mono text-slate-700 dark:text-slate-300 whitespace-pre-wrap leading-relaxed">
                    {b.markdownBody}
                  </pre>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};
