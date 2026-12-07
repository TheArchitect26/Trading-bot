import React, { useEffect, useState } from 'react';
import { Search, SlidersHorizontal, RefreshCw, BookmarkPlus, Trash2 } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { formatPrice, formatPct, formatVolume, cn } from '../lib/format';
import { InfoTooltip } from '../components/InfoTooltip';

interface ScannerPageProps {
  onOpenAsset: (symbol: string) => void;
}

export const ScannerPage: React.FC<ScannerPageProps> = ({ onOpenAsset }) => {
  const [items, setItems] = useState<any[]>([]);
  const [presets, setPresets] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [showFilters, setShowFilters] = useState(false);
  const [presetName, setPresetName] = useState('');
  const [autoFreqSec, setAutoFreqSec] = useState(0);

  const [filters, setFilters] = useState<Record<string, any>>({
    assetClass: 'all',
    search: '',
    timeframe: '1D',
    minPrice: '',
    maxPrice: '',
    minChangePct: '',
    minRvol: '',
    minRsi: '',
    maxRsi: '',
    minScore: '',
    minTrendStrength: '',
    minRelStrength: '',
    macdBullish: false,
    breakoutOnly: false,
    aboveSma50: false,
    aboveSma200: false,
    sortBy: 'opportunityScore',
    sortDir: 'desc',
  });

  const runScan = async (customFilters = filters) => {
    setLoading(true);
    try {
      const clean: Record<string, any> = {};
      for (const [k, v] of Object.entries(customFilters)) {
        if (v !== '' && v !== null && v !== undefined) clean[k] = v;
      }
      const res = await apiFetch('/api/scanner/run', {
        method: 'POST',
        body: JSON.stringify(clean),
      });
      setItems(res.items || []);
    } finally {
      setLoading(false);
    }
  };

  const loadPresets = async () => {
    const res = await apiFetch('/api/scanner/presets');
    setPresets(res.presets || []);
  };

  useEffect(() => {
    runScan();
    loadPresets();
  }, []);

  useEffect(() => {
    if (!autoFreqSec) return;
    const id = setInterval(() => {
      runScan();
    }, autoFreqSec * 1000);
    return () => clearInterval(id);
  }, [autoFreqSec, filters]);

  const toggleSort = (col: string) => {
    const next = {
      ...filters,
      sortBy: col,
      sortDir: filters.sortBy === col && filters.sortDir === 'desc' ? 'asc' : 'desc',
    };
    setFilters(next);
    runScan(next);
  };

  const handleSavePreset = async () => {
    if (!presetName.trim()) return;
    await apiFetch('/api/scanner/presets', {
      method: 'POST',
      body: JSON.stringify({ name: presetName.trim(), filters }),
    });
    setPresetName('');
    loadPresets();
  };

  return (
    <div className="space-y-4">
      {/* Controls Toolbar */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] p-4 space-y-3">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center rounded-lg border border-slate-200 dark:border-slate-800 p-0.5 bg-slate-100 dark:bg-slate-900">
              {[
                { id: 'all', label: 'All Assets' },
                { id: 'stock', label: 'Stocks' },
                { id: 'etf', label: 'ETFs' },
                { id: 'crypto', label: 'Crypto' },
              ].map((t) => (
                <button
                  key={t.id}
                  onClick={() => {
                    const next = { ...filters, assetClass: t.id };
                    setFilters(next);
                    runScan(next);
                  }}
                  className={cn(
                    'px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap',
                    filters.assetClass === t.id
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                      : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                  )}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={filters.search}
                onChange={(e) => setFilters({ ...filters, search: e.target.value })}
                onKeyDown={(e) => e.key === 'Enter' && runScan()}
                placeholder="Search symbol, name, sector..."
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 pl-9 pr-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-sky-500"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={autoFreqSec}
              onChange={(e) => setAutoFreqSec(Number(e.target.value))}
              aria-label="Scan scheduler interval"
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 text-xs text-slate-700 dark:text-slate-200 min-h-[38px]"
            >
              <option value={0}>Scheduler: Manual</option>
              <option value={15}>Auto Scan: 15s</option>
              <option value={30}>Auto Scan: 30s</option>
              <option value={60}>Auto Scan: 60s</option>
            </select>

            <button
              onClick={() => setShowFilters((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 min-h-[38px]"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              Filters
            </button>

            <button
              onClick={() => runScan()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 min-h-[38px]"
            >
              <RefreshCw className={cn('w-3.5 h-3.5', loading && 'animate-spin')} />
              Run Scan
            </button>
          </div>
        </div>

        {/* Presets Bar */}
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800/70">
          <span className="text-[11px] text-slate-500">Presets:</span>
          {presets.map((p) => (
            <div key={p.id} className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2 py-1">
              <button
                onClick={() => {
                  const next = { ...filters, ...p.filters };
                  setFilters(next);
                  runScan(next);
                }}
                className="text-xs font-medium text-slate-700 dark:text-slate-200 hover:text-sky-500"
              >
                {p.name}
              </button>
              <button
                onClick={async () => {
                  await apiFetch(`/api/scanner/presets/${p.id}`, { method: 'DELETE' });
                  loadPresets();
                }}
                className="text-slate-400 hover:text-red-500 ml-1"
                aria-label={`Delete preset ${p.name}`}
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          ))}
          <div className="flex items-center gap-1.5 ml-auto">
            <input
              type="text"
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              placeholder="Save preset name..."
              className="rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-1 text-xs w-36"
            />
            <button
              onClick={handleSavePreset}
              className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <BookmarkPlus className="w-3.5 h-3.5" />
              Save
            </button>
          </div>
        </div>

        {/* Expandable Quantitative Filters */}
        {showFilters && (
          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3 text-xs">
            {[
              { key: 'minScore', label: 'Min Score (0-100)' },
              { key: 'minPrice', label: 'Min Price ($)' },
              { key: 'maxPrice', label: 'Max Price ($)' },
              { key: 'minChangePct', label: 'Min Daily %' },
              { key: 'minRvol', label: 'Min RVOL (e.g. 1.2)' },
              { key: 'minRsi', label: 'Min RSI (14)' },
              { key: 'maxRsi', label: 'Max RSI (14)' },
              { key: 'minTrendStrength', label: 'Min Trend (0-100)' },
              { key: 'minRelStrength', label: 'Min Rel Str vs SPY' },
            ].map((fld) => (
              <label key={fld.key} className="block">
                <span className="text-slate-500 dark:text-slate-400">{fld.label}</span>
                <input
                  type="number"
                  step="any"
                  value={filters[fld.key]}
                  onChange={(e) => setFilters({ ...filters, [fld.key]: e.target.value })}
                  className="mt-1 w-full rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-2.5 py-1.5 font-mono"
                />
              </label>
            ))}
            <div className="col-span-2 sm:col-span-4 lg:col-span-3 flex flex-wrap items-center gap-4 pt-3">
              {[
                { key: 'breakoutOnly', label: '20D Breakout Only' },
                { key: 'macdBullish', label: 'MACD Bullish' },
                { key: 'aboveSma50', label: 'Above SMA 50' },
                { key: 'aboveSma200', label: 'Above SMA 200' },
              ].map((chk) => (
                <label key={chk.key} className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(filters[chk.key])}
                    onChange={(e) => setFilters({ ...filters, [chk.key]: e.target.checked })}
                    className="rounded border-slate-400"
                  />
                  <span>{chk.label}</span>
                </label>
              ))}
              <button
                onClick={() => runScan()}
                className="ml-auto px-3 py-1.5 rounded-md bg-sky-500 text-slate-950 font-semibold"
              >
                Apply Filters
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Results Table */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800/90 bg-white dark:bg-[#0F1623] overflow-hidden">
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
          <span>
            Showing <strong className="text-slate-900 dark:text-white font-mono">{items.length}</strong> ranked assets · Click any row for full Python technical breakdown
          </span>
          <span className="font-mono">Simulated Demo OHLCV unless Massive connected</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 text-left bg-slate-50/70 dark:bg-[#0C111D]">
                <th className="px-4 py-2.5 font-medium">Asset</th>
                <th className="px-3 py-2.5 font-medium text-right cursor-pointer" onClick={() => toggleSort('lastPrice')}>Price</th>
                <th className="px-3 py-2.5 font-medium text-right cursor-pointer" onClick={() => toggleSort('dailyChangePct')}>Change</th>
                <th className="px-3 py-2.5 font-medium text-right cursor-pointer" onClick={() => toggleSort('volume')}>Volume</th>
                <th className="px-3 py-2.5 font-medium text-right cursor-pointer" onClick={() => toggleSort('relativeVolume')}>
                  RVOL <InfoTooltip text="Relative Volume vs 20-day average." />
                </th>
                <th className="px-3 py-2.5 font-medium text-right cursor-pointer" onClick={() => toggleSort('rsi14')}>RSI</th>
                <th className="px-3 py-2.5 font-medium">Trend</th>
                <th className="px-3 py-2.5 font-medium text-right cursor-pointer" onClick={() => toggleSort('momentumScore')}>Mom</th>
                <th className="px-3 py-2.5 font-medium text-right cursor-pointer" onClick={() => toggleSort('volatilityPct')}>Vol %</th>
                <th className="px-3 py-2.5 font-medium text-right cursor-pointer" onClick={() => toggleSort('opportunityScore')}>Score</th>
                <th className="px-3 py-2.5 font-medium">Signal & Reasons</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr
                  key={item.symbol}
                  onClick={() => onOpenAsset(item.symbol)}
                  className="border-b border-slate-100 dark:border-slate-800/60 hover:bg-slate-50 dark:hover:bg-slate-800/40 cursor-pointer"
                >
                  <td className="px-4 py-3 whitespace-nowrap">
                    <div className="font-semibold text-slate-900 dark:text-white">{item.symbol}</div>
                    <div className="text-[11px] text-slate-500 truncate max-w-[150px]">
                      {item.name} · {item.assetClass.toUpperCase()}
                    </div>
                  </td>
                  <td className="px-3 py-3 text-right font-mono tabular-nums">{formatPrice(item.lastPrice)}</td>
                  <td className={cn('px-3 py-3 text-right font-mono tabular-nums font-medium', item.dailyChangePct >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                    {formatPct(item.dailyChangePct)}
                  </td>
                  <td className="px-3 py-3 text-right font-mono tabular-nums text-slate-500">{formatVolume(item.volume)}</td>
                  <td className="px-3 py-3 text-right font-mono tabular-nums">{item.relativeVolume}x</td>
                  <td className="px-3 py-3 text-right font-mono tabular-nums">{item.rsi14}</td>
                  <td className="px-3 py-3 whitespace-nowrap text-slate-700 dark:text-slate-300">{item.trend}</td>
                  <td className="px-3 py-3 text-right font-mono tabular-nums">{item.momentumScore}</td>
                  <td className="px-3 py-3 text-right font-mono tabular-nums">{item.volatilityPct}%</td>
                  <td className="px-3 py-3 text-right font-mono tabular-nums font-bold text-sky-500">{item.opportunityScore}</td>
                  <td className="px-3 py-3 min-w-[220px]">
                    <div className={cn(
                      'font-mono font-semibold text-[11px]',
                      item.signal.includes('BUY') ? 'text-emerald-500' : item.signal === 'AVOID' ? 'text-red-500' : 'text-slate-600 dark:text-slate-300'
                    )}>
                      {item.signal}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[260px]">
                      {(item.reasons || [])[0]}
                    </div>
                  </td>
                </tr>
              ))}
              {!loading && items.length === 0 && (
                <tr>
                  <td colSpan={11} className="py-10 text-center text-slate-500">
                    No assets matched the current filter criteria. Try relaxing RSI or RVOL thresholds.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
