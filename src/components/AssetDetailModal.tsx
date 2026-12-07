import React, { useEffect, useState } from 'react';
import { X, TrendingUp, BookmarkPlus, ArrowUpRight, ShieldAlert } from 'lucide-react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import { apiFetch } from '../lib/api';
import { formatPrice, formatPct, formatVolume, cn } from '../lib/format';
import { InfoTooltip } from './InfoTooltip';

interface AssetDetailModalProps {
  symbol: string | null;
  onClose: () => void;
  onTradeSymbol: (symbol: string, price: number, stopLoss?: number | null, takeProfit?: number | null) => void;
}

export const AssetDetailModal: React.FC<AssetDetailModalProps> = ({ symbol, onClose, onTradeSymbol }) => {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [timeframe, setTimeframe] = useState('1D');
  const [error, setError] = useState('');
  const [watchlists, setWatchlists] = useState<any[]>([]);
  const [selectedWl, setSelectedWl] = useState('');
  const [addedMsg, setAddedMsg] = useState('');

  useEffect(() => {
    if (!symbol) return;
    setLoading(true);
    setError('');
    setAddedMsg('');
    Promise.all([
      apiFetch(`/api/assets/${encodeURIComponent(symbol)}?timeframe=${timeframe}&days=120`),
      apiFetch(`/api/watchlists`),
    ])
      .then(([assetRes, wlRes]) => {
        setData(assetRes);
        const wls = wlRes.watchlists || [];
        setWatchlists(wls);
        if (wls.length > 0 && !selectedWl) setSelectedWl(wls[0].id);
      })
      .catch((err) => setError(err.message || 'Failed to load asset analysis'))
      .finally(() => setLoading(false));
  }, [symbol, timeframe]);

  if (!symbol) return null;

  const handleAddWatchlist = async () => {
    if (!selectedWl || !symbol) return;
    try {
      await apiFetch(`/api/watchlists/${selectedWl}/items`, {
        method: 'POST',
        body: JSON.stringify({ symbol }),
      });
      setAddedMsg('Added to watchlist');
    } catch (err: any) {
      setAddedMsg(err.message);
    }
  };

  const ind = data?.indicators || {};
  const ranking = data?.ranking || {};
  const bars = data?.bars || [];

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/70 backdrop-blur-sm sm:p-4">
      <div className="w-full max-w-4xl max-h-[92vh] overflow-y-auto rounded-t-2xl sm:rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] shadow-2xl">
        {/* Sticky Header */}
        <div className="sticky top-0 z-10 flex items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-[#0F1623]/95 backdrop-blur-md px-5 py-3.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <h2 className="text-lg font-bold text-slate-900 dark:text-white tracking-tight truncate">
                {symbol}
              </h2>
              {data?.meta?.name && (
                <span className="text-sm text-slate-500 dark:text-slate-400 truncate">
                  {data.meta.name}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              <span>{data?.meta?.assetClass?.toUpperCase() || 'ASSET'}</span>
              <span>·</span>
              <span>{data?.meta?.sector || 'Market'}</span>
              <span>·</span>
              <span>{data?.isSimulated ? 'Demo Simulated OHLCV' : 'Live API Feed'}</span>
            </div>
          </div>

          <button
            onClick={onClose}
            aria-label="Close detail"
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-800 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-6">
          {loading ? (
            <div className="space-y-4">
              <div className="h-10 w-48 bg-slate-200 dark:bg-slate-800 rounded animate-pulse" />
              <div className="h-64 w-full bg-slate-200 dark:bg-slate-800 rounded-lg animate-pulse" />
            </div>
          ) : error ? (
            <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-500">
              {error}
            </div>
          ) : (
            <>
              {/* Price & Quick Actions */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <div className="flex items-baseline gap-3">
                    <span className="text-3xl font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                      {formatPrice(ind.close)}
                    </span>
                    <span
                      className={cn(
                        'text-sm font-mono font-semibold tabular-nums',
                        ind.dailyChangePct >= 0 ? 'text-emerald-500' : 'text-red-500'
                      )}
                    >
                      {formatPct(ind.dailyChangePct)}
                    </span>
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                    Opportunity Score:{' '}
                    <span className="font-mono font-semibold text-sky-500">{ranking.opportunityScore}/100</span>
                    <span className="mx-1.5">·</span>
                    Signal: <span className="font-semibold text-slate-800 dark:text-slate-200">{ranking.signal}</span>
                    <span className="mx-1.5">·</span>
                    Trend: <span className="text-slate-700 dark:text-slate-300">{ind.trend}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center rounded-lg border border-slate-200 dark:border-slate-800 p-0.5 bg-slate-100 dark:bg-slate-900">
                    {['1D', '1H', '15M'].map((tf) => (
                      <button
                        key={tf}
                        onClick={() => setTimeframe(tf)}
                        className={cn(
                          'px-2.5 py-1 text-xs font-medium rounded-md transition-colors',
                          timeframe === tf
                            ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                            : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                        )}
                      >
                        {tf}
                      </button>
                    ))}
                  </div>

                  <button
                    onClick={() => {
                      const rec = (data?.strategyEvaluations || []).find((s: any) => s.action === 'BUY');
                      onTradeSymbol(symbol, ind.close, rec?.stopLoss, rec?.takeProfit);
                      onClose();
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 transition-colors min-h-[40px]"
                  >
                    <ArrowUpRight className="w-4 h-4" />
                    Paper Trade
                  </button>
                </div>
              </div>

              {/* Price Chart */}
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#090D16] p-3">
                <div className="h-60 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={bars}>
                      <defs>
                        <linearGradient id="assetPriceGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#38BDF8" stopOpacity={0.28} />
                          <stop offset="95%" stopColor="#38BDF8" stopOpacity={0.0} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.12)" />
                      <XAxis dataKey="timestamp" tick={{ fontSize: 11, fill: '#64748B' }} minTickGap={24} />
                      <YAxis
                        domain={['auto', 'auto']}
                        tick={{ fontSize: 11, fill: '#64748B' }}
                        tickFormatter={(v) => `$${v}`}
                        width={62}
                      />
                      <Tooltip
                        contentStyle={{
                          backgroundColor: '#0F1623',
                          borderColor: '#1E293B',
                          borderRadius: '8px',
                          fontSize: '12px',
                          color: '#F1F5F9',
                        }}
                      />
                      <Area type="monotone" dataKey="close" stroke="#38BDF8" strokeWidth={2} fill="url(#assetPriceGrad)" />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              </div>

              {/* Indicator Grid */}
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white mb-2.5 flex items-center gap-2">
                  <TrendingUp className="w-4 h-4 text-sky-500" />
                  Python Quantitative Indicators
                </h3>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {[
                    { label: 'RSI (14)', val: ind.rsi14, tip: 'Relative Strength Index: <30 suggests oversold, >70 overbought.' },
                    { label: 'Relative Volume', val: `${ind.relativeVolume}x`, tip: 'Current volume divided by 20-bar average volume.' },
                    { label: 'MACD Hist', val: ind.macdHistogram, tip: 'Momentum histogram showing convergence/divergence of EMAs.' },
                    { label: 'Trend Strength', val: `${ind.trendStrength}/100`, tip: 'Composite directional alignment across SMA20, SMA50, and SMA200.' },
                    { label: 'ATR (14)', val: `${formatPrice(ind.atr14)} (${ind.atrPct}%)`, tip: 'Average True Range measures daily price volatility for stop-loss sizing.' },
                    { label: 'Volatility (Ann.)', val: `${ind.volatilityPct}%`, tip: 'Annualized 20-day log-return standard deviation.' },
                    { label: 'vs SMA 50', val: formatPct(ind.priceVsSma50Pct), tip: 'Percentage distance above or below the 50-bar simple moving average.' },
                    { label: 'Rel Strength vs SPY', val: formatPct(ind.relativeStrengthBench), tip: '20-day return minus SPY benchmark 20-day return.' },
                  ].map((m) => (
                    <div key={m.label} className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 bg-slate-50/60 dark:bg-slate-900/40">
                      <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center">
                        <span>{m.label}</span>
                        <InfoTooltip text={m.tip} />
                      </div>
                      <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-white">
                        {m.val ?? '—'}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Ranking Reasons & Strategy Evaluations */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-4">
                  <h4 className="text-sm font-semibold text-slate-900 dark:text-white mb-2">
                    Reasons for Ranking ({ranking.opportunityScore}/100)
                  </h4>
                  <ul className="space-y-1.5 text-xs text-slate-600 dark:text-slate-300">
                    {(ranking.reasons || []).map((r: string, idx: number) => (
                      <li key={idx} className="flex items-start gap-2">
                        <span className="text-sky-500 font-mono">•</span>
                        <span>{r}</span>
                      </li>
                    ))}
                  </ul>
                  <div className="mt-4 pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2">
                    <select
                      value={selectedWl}
                      onChange={(e) => setSelectedWl(e.target.value)}
                      className="flex-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 text-xs text-slate-900 dark:text-slate-100"
                    >
                      {watchlists.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.name}
                        </option>
                      ))}
                    </select>
                    <button
                      onClick={handleAddWatchlist}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs font-medium text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      <BookmarkPlus className="w-3.5 h-3.5" />
                      Save
                    </button>
                  </div>
                  {addedMsg && <p className="mt-1.5 text-xs text-emerald-500">{addedMsg}</p>}
                </div>

                <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-4">
                  <h4 className="text-sm font-semibold text-slate-900 dark:text-white mb-2 flex items-center gap-1.5">
                    <ShieldAlert className="w-4 h-4 text-amber-500" />
                    Strategy Signal Breakdown
                  </h4>
                  <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                    {(data?.strategyEvaluations || []).map((ev: any) => (
                      <div key={ev.strategyId} className="flex items-start justify-between gap-2 text-xs border-b border-slate-100 dark:border-slate-800/70 pb-2 last:border-none">
                        <div>
                          <div className="font-medium text-slate-800 dark:text-slate-200">{ev.strategyName}</div>
                          <div className="text-slate-500 dark:text-slate-400 mt-0.5">{ev.reason}</div>
                        </div>
                        <span
                          className={cn(
                            'font-mono font-semibold shrink-0',
                            ev.action === 'BUY'
                              ? 'text-emerald-500'
                              : ev.action === 'SELL'
                              ? 'text-red-500'
                              : 'text-slate-400'
                          )}
                        >
                          {ev.action}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              <div className="text-xs text-slate-500 dark:text-slate-400 border-t border-slate-200 dark:border-slate-800 pt-3">
                Volume: <span className="font-mono">{formatVolume(ind.volume)}</span>
                <span className="mx-2">·</span>
                Dist 20D High: <span className="font-mono">{formatPct(ind.distHigh20Pct)}</span>
                <span className="mx-2">·</span>
                Dist 52W High: <span className="font-mono">{formatPct(ind.distHigh252Pct)}</span>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
