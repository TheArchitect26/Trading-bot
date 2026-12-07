import React, { useEffect, useState } from 'react';
import { Plus, Trash2, ArrowUp, ArrowDown, Edit3, Check } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { formatPrice, formatPct, formatVolume, cn } from '../lib/format';

interface WatchlistsPageProps {
  onOpenAsset: (symbol: string) => void;
}

export const WatchlistsPage: React.FC<WatchlistsPageProps> = ({ onOpenAsset }) => {
  const [watchlists, setWatchlists] = useState<any[]>([]);
  const [activeId, setActiveId] = useState('');
  const [newListName, setNewListName] = useState('');
  const [renameMode, setRenameMode] = useState(false);
  const [renameVal, setRenameVal] = useState('');
  const [addSymbol, setAddSymbol] = useState('');
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [noteForm, setNoteForm] = useState({ notes: '', targetPrice: '', alertCondition: '' });
  const [compareMode, setCompareMode] = useState(false);

  const load = async () => {
    const res = await apiFetch('/api/watchlists');
    const lists = res.watchlists || [];
    setWatchlists(lists);
    if (lists.length > 0 && (!activeId || !lists.some((w: any) => w.id === activeId))) {
      setActiveId(lists[0].id);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const current = watchlists.find((w) => w.id === activeId) || watchlists[0];

  const handleCreateList = async () => {
    if (!newListName.trim()) return;
    const res = await apiFetch('/api/watchlists', {
      method: 'POST',
      body: JSON.stringify({ name: newListName.trim() }),
    });
    setNewListName('');
    await load();
    setActiveId(res.id);
  };

  const handleRename = async () => {
    if (!current || !renameVal.trim()) return;
    await apiFetch(`/api/watchlists/${current.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: renameVal.trim() }),
    });
    setRenameMode(false);
    load();
  };

  const handleDeleteList = async () => {
    if (!current || current.isDefault) return;
    await apiFetch(`/api/watchlists/${current.id}`, { method: 'DELETE' });
    setActiveId('');
    load();
  };

  const handleAddSymbol = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!current || !addSymbol.trim()) return;
    await apiFetch(`/api/watchlists/${current.id}/items`, {
      method: 'POST',
      body: JSON.stringify({ symbol: addSymbol.trim().toUpperCase() }),
    });
    setAddSymbol('');
    load();
  };

  const handleMove = async (idx: number, dir: -1 | 1) => {
    if (!current) return;
    const arr = [...current.items];
    const target = idx + dir;
    if (target < 0 || target >= arr.length) return;
    [arr[idx], arr[target]] = [arr[target], arr[idx]];
    await apiFetch(`/api/watchlists/${current.id}/reorder`, {
      method: 'POST',
      body: JSON.stringify({ orderedItemIds: arr.map((x) => x.id) }),
    });
    load();
  };

  const handleSaveItemMeta = async (itemId: string) => {
    if (!current) return;
    await apiFetch(`/api/watchlists/${current.id}/items/${itemId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        notes: noteForm.notes,
        targetPrice: noteForm.targetPrice ? Number(noteForm.targetPrice) : null,
        alertCondition: noteForm.alertCondition,
      }),
    });
    setEditingItemId(null);
    load();
  };

  return (
    <div className="space-y-4">
      {/* Watchlist Tabs + Create */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {watchlists.map((wl) => (
            <button
              key={wl.id}
              onClick={() => setActiveId(wl.id)}
              className={cn(
                'px-3.5 py-2 rounded-lg text-xs font-medium transition-colors whitespace-nowrap min-h-[38px]',
                wl.id === current?.id
                  ? 'bg-sky-500 text-slate-950 font-semibold'
                  : 'border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              )}
            >
              {wl.name} ({wl.items.length})
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <input
            type="text"
            value={newListName}
            onChange={(e) => setNewListName(e.target.value)}
            placeholder="New watchlist name..."
            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs w-44"
          />
          <button
            onClick={handleCreateList}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 min-h-[38px]"
          >
            <Plus className="w-3.5 h-3.5" />
            Create
          </button>
        </div>
      </div>

      {current && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-4">
          {/* Active Watchlist Header */}
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
            <div>
              {renameMode ? (
                <div className="flex items-center gap-2">
                  <input
                    value={renameVal}
                    onChange={(e) => setRenameVal(e.target.value)}
                    className="rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-1 text-sm font-semibold"
                  />
                  <button onClick={handleRename} className="p-1.5 text-emerald-500">
                    <Check className="w-4 h-4" />
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-bold text-slate-900 dark:text-white">{current.name}</h2>
                  <button
                    onClick={() => {
                      setRenameVal(current.name);
                      setRenameMode(true);
                    }}
                    className="text-slate-400 hover:text-sky-500 p-1"
                    title="Rename watchlist"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>
                  {!current.isDefault && (
                    <button onClick={handleDeleteList} className="text-slate-400 hover:text-red-500 p-1" title="Delete watchlist">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              )}
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{current.description || 'Custom asset watchlist'}</p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => setCompareMode((v) => !v)}
                className={cn(
                  'px-3 py-2 rounded-lg text-xs font-medium border min-h-[38px]',
                  compareMode
                    ? 'border-sky-500 bg-sky-500/10 text-sky-500'
                    : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                )}
              >
                {compareMode ? 'Standard View' : 'Compare Assets'}
              </button>
              <form onSubmit={handleAddSymbol} className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={addSymbol}
                  onChange={(e) => setAddSymbol(e.target.value)}
                  placeholder="Add ticker (e.g. NVDA)"
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 text-xs w-40 uppercase"
                />
                <button type="submit" className="rounded-lg bg-sky-500 px-3 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 min-h-[38px]">
                  Add
                </button>
              </form>
            </div>
          </div>

          {/* Compare Assets View or Standard Watchlist Table */}
          {compareMode ? (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                    <th className="py-2 pr-3">Metric</th>
                    {current.items.map((it: any) => (
                      <th key={it.id} className="py-2 px-3 text-right font-semibold text-slate-900 dark:text-white">
                        {it.symbol}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="font-mono tabular-nums">
                  {[
                    { label: 'Last Price', fn: (m: any) => formatPrice(m?.lastPrice) },
                    { label: 'Daily Change', fn: (m: any) => formatPct(m?.dailyChangePct) },
                    { label: 'Opportunity Score', fn: (m: any) => `${m?.opportunityScore ?? '—'}/100` },
                    { label: 'RSI (14)', fn: (m: any) => m?.rsi14 ?? '—' },
                    { label: 'Relative Volume', fn: (m: any) => `${m?.relativeVolume ?? '—'}x` },
                    { label: 'Trend Strength', fn: (m: any) => `${m?.trendStrength ?? '—'}/100` },
                    { label: 'Volatility (Ann.)', fn: (m: any) => `${m?.volatilityPct ?? '—'}%` },
                    { label: 'Rel Strength vs SPY', fn: (m: any) => formatPct(m?.relativeStrengthBench) },
                  ].map((row) => (
                    <tr key={row.label} className="border-b border-slate-100 dark:border-slate-800/60">
                      <td className="py-2.5 pr-3 font-sans text-slate-500">{row.label}</td>
                      {current.items.map((it: any) => (
                        <td key={it.id} className="py-2.5 px-3 text-right">
                          {row.fn(it.market)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                    <th className="py-2 px-2">Order</th>
                    <th className="py-2 px-2">Symbol</th>
                    <th className="py-2 px-2 text-right">Price</th>
                    <th className="py-2 px-2 text-right">24h %</th>
                    <th className="py-2 px-2 text-right">RSI</th>
                    <th className="py-2 px-2 text-right">Vol / RVOL</th>
                    <th className="py-2 px-2 text-right">Score</th>
                    <th className="py-2 px-2">Target & Notes</th>
                    <th className="py-2 px-2 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {current.items.map((item: any, idx: number) => {
                    const m = item.market || {};
                    const isEditing = editingItemId === item.id;
                    return (
                      <tr key={item.id} className="border-b border-slate-100 dark:border-slate-800/60 hover:bg-slate-50/70 dark:hover:bg-slate-800/30">
                        <td className="py-2.5 px-2 whitespace-nowrap">
                          <button onClick={() => handleMove(idx, -1)} className="p-1 text-slate-400 hover:text-sky-500" aria-label="Move up">
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button onClick={() => handleMove(idx, 1)} className="p-1 text-slate-400 hover:text-sky-500" aria-label="Move down">
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                        </td>
                        <td className="py-2.5 px-2 cursor-pointer" onClick={() => onOpenAsset(item.symbol)}>
                          <div className="font-semibold text-sky-500 hover:underline">{item.symbol}</div>
                          <div className="text-[11px] text-slate-500 truncate max-w-[130px]">{m.name || 'Custom Asset'}</div>
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums">{formatPrice(m.lastPrice)}</td>
                        <td className={cn('py-2.5 px-2 text-right font-mono tabular-nums', (m.dailyChangePct || 0) >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                          {formatPct(m.dailyChangePct)}
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums">{m.rsi14 ?? '—'}</td>
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums text-slate-500">
                          {formatVolume(m.volume)} · {m.relativeVolume ?? '—'}x
                        </td>
                        <td className="py-2.5 px-2 text-right font-mono font-bold text-sky-500">{m.opportunityScore ?? '—'}</td>
                        <td className="py-2.5 px-2 min-w-[200px]">
                          {isEditing ? (
                            <div className="space-y-1">
                              <div className="flex gap-1">
                                <input
                                  type="number"
                                  step="any"
                                  placeholder="Target $"
                                  value={noteForm.targetPrice}
                                  onChange={(e) => setNoteForm({ ...noteForm, targetPrice: e.target.value })}
                                  className="w-24 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1 text-xs"
                                />
                                <input
                                  type="text"
                                  placeholder="Alert condition"
                                  value={noteForm.alertCondition}
                                  onChange={(e) => setNoteForm({ ...noteForm, alertCondition: e.target.value })}
                                  className="flex-1 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1 text-xs"
                                />
                              </div>
                              <div className="flex gap-1">
                                <input
                                  type="text"
                                  placeholder="Custom note..."
                                  value={noteForm.notes}
                                  onChange={(e) => setNoteForm({ ...noteForm, notes: e.target.value })}
                                  className="flex-1 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1 text-xs"
                                />
                                <button onClick={() => handleSaveItemMeta(item.id)} className="px-2 py-1 rounded bg-emerald-500 text-slate-950 font-semibold">
                                  Save
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              {item.targetPrice && <span className="font-mono text-amber-500 mr-2">Target {formatPrice(item.targetPrice)}</span>}
                              {item.alertCondition && <span className="mr-2">({item.alertCondition})</span>}
                              <span>{item.notes || 'No notes'}</span>
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-2 text-right whitespace-nowrap">
                          <button
                            onClick={() => {
                              setEditingItemId(item.id);
                              setNoteForm({
                                notes: item.notes || '',
                                targetPrice: item.targetPrice != null ? String(item.targetPrice) : '',
                                alertCondition: item.alertCondition || '',
                              });
                            }}
                            className="p-1.5 text-slate-400 hover:text-sky-500"
                            title="Edit notes & target"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={async () => {
                              await apiFetch(`/api/watchlists/${current.id}/items/${item.id}`, { method: 'DELETE' });
                              load();
                            }}
                            className="p-1.5 text-slate-400 hover:text-red-500"
                            title="Remove from watchlist"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {current.items.length === 0 && (
                    <tr>
                      <td colSpan={9} className="py-8 text-center text-slate-500">
                        This watchlist is empty. Add a symbol above to start tracking.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
