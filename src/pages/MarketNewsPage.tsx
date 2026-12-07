import React, { useEffect, useState } from 'react';
import { Sparkles, ExternalLink, Search, Calendar, Plus } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { cn, safeExternalHref } from '../lib/format';

export const MarketNewsPage: React.FC = () => {
  const [articles, setArticles] = useState<any[]>([]);
  const [catalysts, setCatalysts] = useState<any[]>([]);
  const [coverageNotice, setCoverageNotice] = useState('');
  const [search, setSearch] = useState('');
  const [sentiment, setSentiment] = useState('all');
  const [summarizing, setSummarizing] = useState(false);
  const [aiError, setAiError] = useState('');
  const [showAddCat, setShowAddCat] = useState(false);
  const [newCat, setNewCat] = useState({
    eventType: 'EARNINGS',
    symbol: 'NVDA',
    title: '',
    eventDate: new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 16),
    impactLevel: 'HIGH',
    notes: '',
  });

  const load = async () => {
    const qs = new URLSearchParams();
    if (search) qs.set('search', search);
    if (sentiment !== 'all') qs.set('sentiment', sentiment);
    const [newsRes, catRes] = await Promise.all([
      apiFetch(`/api/news?${qs.toString()}`),
      apiFetch('/api/catalysts').catch(() => ({ events: [], windowStatus: {} })),
    ]);
    setArticles(newsRes.articles || []);
    setCatalysts(catRes.events || []);
    setCoverageNotice(catRes.windowStatus?.coverageNotice || '');
  };

  useEffect(() => {
    load();
  }, [sentiment]);

  const handleSummarize = async () => {
    setSummarizing(true);
    setAiError('');
    try {
      await apiFetch('/api/news/summarize', {
        method: 'POST',
        body: JSON.stringify({ articleIds: articles.slice(0, 6).map((a) => a.id) }),
      });
      await load();
    } catch (err: any) {
      setAiError(err.message);
    } finally {
      setSummarizing(false);
    }
  };

  const handleAddCatalyst = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCat.title.trim()) return;
    await apiFetch('/api/catalysts', {
      method: 'POST',
      body: JSON.stringify(newCat),
    });
    setShowAddCat(false);
    setNewCat({ ...newCat, title: '', notes: '' });
    await load();
  };

  return (
    <div className="space-y-5">
      {/* Market Catalyst & Macro Event Calendar */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
              <Calendar className="w-4 h-4 text-sky-500" />
              Market Catalyst &amp; Event Risk Calendar
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {coverageNotice || 'Tracks macro prints, FOMC, earnings, dividends, and rebalances with pre-event sizing awareness.'}
            </p>
          </div>
          <button
            onClick={() => setShowAddCat((s) => !s)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Event
          </button>
        </div>

        {showAddCat && (
          <form onSubmit={handleAddCatalyst} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 text-xs pt-2 border-t border-slate-200 dark:border-slate-800">
            <input
              required
              value={newCat.title}
              onChange={(e) => setNewCat({ ...newCat, title: e.target.value })}
              placeholder="Event title (e.g. AAPL Earnings)"
              className="lg:col-span-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2"
            />
            <input
              value={newCat.symbol}
              onChange={(e) => setNewCat({ ...newCat, symbol: e.target.value.toUpperCase() })}
              placeholder="Symbol / MACRO"
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono uppercase"
            />
            <input
              type="datetime-local"
              value={newCat.eventDate}
              onChange={(e) => setNewCat({ ...newCat, eventDate: e.target.value })}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-2 font-mono"
            />
            <div className="flex gap-2">
              <select
                value={newCat.impactLevel}
                onChange={(e) => setNewCat({ ...newCat, impactLevel: e.target.value })}
                className="flex-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-2"
              >
                <option value="HIGH">HIGH</option>
                <option value="MEDIUM">MEDIUM</option>
                <option value="LOW">LOW</option>
              </select>
              <button type="submit" className="rounded-lg bg-sky-500 px-3 py-2 font-semibold text-slate-950">
                Save
              </button>
            </div>
          </form>
        )}

        {catalysts.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-200 dark:border-slate-800 py-5 px-4 text-center text-xs text-slate-500">
            No catalyst events scheduled. Click <span className="font-medium text-slate-700 dark:text-slate-300">Add Event</span> to track earnings, CPI, or FOMC dates.
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
            {catalysts.slice(0, 8).map((c) => (
              <div key={c.id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 space-y-1">
                <div className="flex items-center justify-between font-mono text-[11px]">
                  <span className="font-bold text-sky-500">{c.symbol} · {c.event_type}</span>
                  <span
                    className={cn(
                      'font-semibold',
                      c.impact_level === 'HIGH' ? 'text-red-500' : c.impact_level === 'MEDIUM' ? 'text-amber-500' : 'text-slate-400'
                    )}
                  >
                    {c.impact_level}
                  </span>
                </div>
                <div className="font-medium text-slate-900 dark:text-white leading-snug">{c.title}</div>
                <div className="text-[11px] font-mono text-slate-500">
                  {new Date(c.event_date).toLocaleDateString()} · {c.is_simulated ? 'Simulated Schedule' : c.source}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Market News Filter Bar */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 flex-1">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && load()}
              placeholder="Search headlines or tickers..."
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 pl-9 pr-3 py-2 text-xs"
            />
          </div>
          <select
            value={sentiment}
            onChange={(e) => setSentiment(e.target.value)}
            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-xs"
          >
            <option value="all">All Sentiment</option>
            <option value="Bullish">Bullish</option>
            <option value="Neutral">Neutral</option>
            <option value="Bearish">Bearish</option>
          </select>
        </div>

        <button
          onClick={handleSummarize}
          disabled={summarizing}
          className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 min-h-[38px]"
        >
          <Sparkles className="w-3.5 h-3.5" />
          {summarizing ? 'Analyzing News...' : 'AI Summarize & Classify'}
        </button>
      </div>

      <div className="text-xs text-slate-500 dark:text-slate-400">
        Factual news items are separated from AI sentiment classification. News sentiment is informational only and never triggers automated trades.
      </div>
      {aiError && <div className="rounded-lg bg-amber-500/10 border border-amber-500/30 p-3 text-xs text-amber-500">{aiError}</div>}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {articles.map((a) => (
          <article key={a.id} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 flex flex-col justify-between gap-3">
            <div>
              <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500">
                <span>
                  {a.source} · {new Date(a.publishedAt).toLocaleString()} {a.isSimulated ? '· Demo Feed' : ''}
                </span>
                <span
                  className={cn(
                    'font-mono font-semibold',
                    a.sentiment === 'Bullish' ? 'text-emerald-500' : a.sentiment === 'Bearish' ? 'text-red-500' : 'text-slate-400'
                  )}
                >
                  {a.sentiment}
                </span>
              </div>
              <h3 className="mt-1.5 text-sm font-bold text-slate-900 dark:text-white leading-snug">{a.headline}</h3>
              <p className="mt-1.5 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">{a.summary}</p>
              {a.aiSummary && (
                <div className="mt-2.5 pt-2.5 border-t border-slate-100 dark:border-slate-800 text-xs text-sky-600 dark:text-sky-400">
                  <span className="font-semibold">AI Interpretation:</span> {a.aiSummary}
                </div>
              )}
            </div>
            <div className="flex items-center justify-between pt-2 border-t border-slate-100 dark:border-slate-800/60 text-xs">
              <span className="font-mono text-slate-500">{(a.symbols || []).join(', ') || 'Macro'}</span>
              {safeExternalHref(a.url) !== '#' ? (
                <a
                  href={safeExternalHref(a.url)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-sky-500 hover:underline"
                >
                  Source <ExternalLink className="w-3 h-3" />
                </a>
              ) : (
                <span className="text-slate-400">Source N/A</span>
              )}
            </div>
          </article>
        ))}
      </div>
    </div>
  );
};
