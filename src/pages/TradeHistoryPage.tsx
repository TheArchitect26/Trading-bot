import React, { useEffect, useState } from 'react';
import { apiFetch } from '../lib/api';
import { formatCurrency, formatPrice, formatSignedCurrency, formatPct, cn } from '../lib/format';

export const TradeHistoryPage: React.FC = () => {
  const [trades, setTrades] = useState<any[]>([]);
  const [symbolFilter, setSymbolFilter] = useState('');
  const [strategyFilter, setStrategyFilter] = useState('');
  const [outcomeFilter, setOutcomeFilter] = useState('');
  const [selectedTrade, setSelectedTrade] = useState<any>(null);
  const [noteDraft, setNoteDraft] = useState('');

  const load = async () => {
    const qs = new URLSearchParams();
    if (symbolFilter) qs.set('symbol', symbolFilter);
    if (strategyFilter) qs.set('strategy', strategyFilter);
    if (outcomeFilter) qs.set('outcome', outcomeFilter);
    const res = await apiFetch(`/api/trades?${qs.toString()}`);
    setTrades(res.trades || []);
  };

  useEffect(() => {
    load();
  }, [symbolFilter, strategyFilter, outcomeFilter]);

  const strategies = Array.from(new Set(trades.map((t) => t.strategy_name).filter(Boolean)));

  const handleSaveNote = async () => {
    if (!selectedTrade) return;
    await apiFetch(`/api/trades/${selectedTrade.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ notes: noteDraft }),
    });
    setSelectedTrade({ ...selectedTrade, notes: noteDraft });
    load();
  };

  return (
    <div className="space-y-4">
      {/* Filters */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 flex flex-wrap items-center gap-3 text-xs">
        <input
          value={symbolFilter}
          onChange={(e) => setSymbolFilter(e.target.value.toUpperCase())}
          placeholder="Filter symbol (e.g. NVDA)"
          className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2 w-40 font-mono uppercase"
        />
        <select
          value={strategyFilter}
          onChange={(e) => setStrategyFilter(e.target.value)}
          className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
        >
          <option value="">All Strategies</option>
          {strategies.map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <select
          value={outcomeFilter}
          onChange={(e) => setOutcomeFilter(e.target.value)}
          className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-2"
        >
          <option value="">All Outcomes</option>
          <option value="win">Winning Trades</option>
          <option value="loss">Losing Trades</option>
        </select>
        <span className="ml-auto text-slate-500 font-mono">{trades.length} recorded trades</span>
      </div>

      {/* Trade Journal Table */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left bg-slate-50/70 dark:bg-[#0C111D]">
                <th className="px-4 py-2.5">Asset & Strategy</th>
                <th className="px-3 py-2.5">Entry</th>
                <th className="px-3 py-2.5">Exit</th>
                <th className="px-3 py-2.5 text-right">Size</th>
                <th className="px-3 py-2.5 text-right">Fees</th>
                <th className="px-3 py-2.5 text-right">P&L</th>
                <th className="px-3 py-2.5 text-right">Duration</th>
                <th className="px-3 py-2.5">Exit Reason</th>
              </tr>
            </thead>
            <tbody>
              {trades.map((tr) => (
                <tr
                  key={tr.id}
                  onClick={() => {
                    setSelectedTrade(tr);
                    setNoteDraft(tr.notes || '');
                  }}
                  className="border-b border-slate-100 dark:border-slate-800/60 hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer"
                >
                  <td className="px-4 py-3">
                    <div className="font-semibold text-slate-900 dark:text-white">{tr.symbol}</div>
                    <div className="text-[11px] text-slate-500">{tr.strategy_name}</div>
                  </td>
                  <td className="px-3 py-3 font-mono text-slate-500">
                    <div>{formatPrice(tr.entry_price)}</div>
                    <div className="text-[10px]">{new Date(tr.entry_date).toLocaleDateString()}</div>
                  </td>
                  <td className="px-3 py-3 font-mono text-slate-500">
                    <div>{formatPrice(tr.exit_price)}</div>
                    <div className="text-[10px]">{new Date(tr.exit_date).toLocaleDateString()}</div>
                  </td>
                  <td className="px-3 py-3 text-right font-mono">{tr.qty}</td>
                  <td className="px-3 py-3 text-right font-mono text-slate-500">{formatCurrency(tr.fees)}</td>
                  <td className={cn('px-3 py-3 text-right font-mono font-semibold', tr.pnl >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                    {formatSignedCurrency(tr.pnl)} ({formatPct(tr.pnl_pct)})
                  </td>
                  <td className="px-3 py-3 text-right font-mono text-slate-500">{tr.duration_hours}h</td>
                  <td className="px-3 py-3 text-slate-600 dark:text-slate-300">{tr.exit_reason}</td>
                </tr>
              ))}
              {trades.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-slate-500">No trades match the current filters.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Trade Detail Drawer / Modal */}
      {selectedTrade && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <div>
                <h3 className="text-base font-bold">{selectedTrade.symbol} Trade Analysis</h3>
                <p className="text-xs text-slate-500">{selectedTrade.strategy_name} · {selectedTrade.status}</p>
              </div>
              <span className={cn('font-mono font-bold text-sm', selectedTrade.pnl >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                {formatSignedCurrency(selectedTrade.pnl)} ({formatPct(selectedTrade.pnl_pct)})
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div><span className="text-slate-500">Entry Signal:</span> <div className="mt-0.5 font-medium">{selectedTrade.entry_signal}</div></div>
              <div><span className="text-slate-500">Exit Reason:</span> <div className="mt-0.5 font-medium">{selectedTrade.exit_reason}</div></div>
              <div><span className="text-slate-500">Stop-Loss / Take-Profit:</span> <div className="mt-0.5 font-mono">{selectedTrade.stop_loss ? formatPrice(selectedTrade.stop_loss) : '—'} / {selectedTrade.take_profit ? formatPrice(selectedTrade.take_profit) : '—'}</div></div>
              <div><span className="text-slate-500">Risk/Reward & Regime:</span> <div className="mt-0.5 font-mono">{selectedTrade.risk_reward || '—'}R · {selectedTrade.market_conditions}</div></div>
            </div>

            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 text-xs bg-slate-50 dark:bg-slate-900/50">
              <div className="font-semibold mb-1">Bot / Execution Reasoning</div>
              <p className="text-slate-600 dark:text-slate-300">{selectedTrade.bot_reasoning}</p>
            </div>

            <div className="text-xs">
              <label className="block text-slate-500 mb-1">Trader Journal Notes</label>
              <textarea
                rows={3}
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                placeholder="Record post-trade review notes..."
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 p-2.5"
              />
            </div>

            <div className="flex justify-end gap-2">
              <button onClick={() => setSelectedTrade(null)} className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs">
                Close
              </button>
              <button onClick={handleSaveNote} className="px-4 py-2 rounded-lg bg-sky-500 text-slate-950 text-xs font-semibold">
                Save Notes
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
