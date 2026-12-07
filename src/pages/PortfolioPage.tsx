import React, { useEffect, useState } from 'react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import { ShieldCheck, X } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { formatCurrency, formatPrice, formatSignedCurrency, formatPct, cn } from '../lib/format';

interface PortfolioPageProps {
  onOpenAsset: (symbol: string) => void;
  liveRefreshTick: number;
  onNavigate?: (id: any) => void;
}

export const PortfolioPage: React.FC<PortfolioPageProps> = ({ onOpenAsset, liveRefreshTick, onNavigate }) => {
  const [overview, setOverview] = useState<any>(null);
  const [closingSym, setClosingSym] = useState<string | null>(null);

  const load = async () => {
    const res = await apiFetch('/api/overview');
    setOverview(res);
  };

  useEffect(() => {
    load();
  }, [liveRefreshTick]);

  const handleClosePosition = async (pos: any) => {
    setClosingSym(pos.symbol);
    try {
      await apiFetch('/api/paper/orders', {
        method: 'POST',
        body: JSON.stringify({
          symbol: pos.symbol,
          side: 'SELL',
          orderType: 'MARKET',
          qty: pos.qty,
        }),
      });
      await load();
    } finally {
      setClosingSym(null);
    }
  };

  if (!overview) {
    return <div className="h-64 rounded-xl bg-slate-200 dark:bg-slate-800/60 animate-pulse" />;
  }

  const acct = overview.account;
  const positions = acct.positions || [];
  const curve = overview.equityCurve || [];

  // Aggregate sector exposure
  const sectorMap = new Map<string, number>();
  for (const p of positions) {
    sectorMap.set(p.sector || 'Other', (sectorMap.get(p.sector || 'Other') || 0) + p.marketValue);
  }
  const sectorData = Array.from(sectorMap.entries()).map(([sector, value]) => ({
    sector,
    value: Number(value.toFixed(2)),
    pct: acct.totalEquity > 0 ? Number(((value / acct.totalEquity) * 100).toFixed(1)) : 0,
  }));

  const cashPct = acct.totalEquity > 0 ? (acct.cashBalance / acct.totalEquity) * 100 : 100;
  const maxPosPct = positions.reduce((mx: number, p: any) => Math.max(mx, p.allocationPct || 0), 0);

  return (
    <div className="space-y-5">
      {/* Top Account Summary */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {[
          { label: 'Total Account Value', val: formatCurrency(acct.totalEquity) },
          { label: 'Available Cash', val: `${formatCurrency(acct.cashBalance)} (${cashPct.toFixed(1)}%)` },
          { label: 'Invested Capital', val: formatCurrency(acct.investedValue) },
          { label: 'Unrealized P&L', val: formatSignedCurrency(acct.unrealizedPnl), tone: acct.unrealizedPnl >= 0 ? 'pos' : 'neg' },
          { label: 'Realized P&L', val: formatSignedCurrency(acct.realizedPnl), tone: acct.realizedPnl >= 0 ? 'pos' : 'neg' },
          { label: 'Portfolio Return', val: formatPct(acct.returnPct), tone: acct.returnPct >= 0 ? 'pos' : 'neg' },
        ].map((k) => (
          <div key={k.label} className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-3.5">
            <div className="text-[11px] text-slate-500">{k.label}</div>
            <div className={cn('mt-1 text-base font-bold font-mono tabular-nums', k.tone === 'pos' ? 'text-emerald-500' : k.tone === 'neg' ? 'text-red-500' : 'text-slate-900 dark:text-white')}>
              {k.val}
            </div>
          </div>
        ))}
      </div>

      {/* Positions Table */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h2 className="text-sm font-semibold">Open Paper Positions ({positions.length})</h2>
          <div className="flex items-center gap-3">
            {onNavigate && (
              <button
                onClick={() => onNavigate('portfolio_risk')}
                className="text-xs font-medium text-sky-500 hover:underline"
              >
                Correlation &amp; Risk Matrix →
              </button>
            )}
            <span className="text-xs text-slate-500 hidden sm:inline">Click any symbol for chart &amp; indicators</span>
          </div>
        </div>
        {positions.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-500">No open positions in the paper portfolio.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 text-left">
                  <th className="py-2">Symbol</th>
                  <th className="py-2">Sector / Strategy</th>
                  <th className="py-2 text-right">Qty</th>
                  <th className="py-2 text-right">Avg Entry</th>
                  <th className="py-2 text-right">Current</th>
                  <th className="py-2 text-right">Market Value</th>
                  <th className="py-2 text-right">Weight</th>
                  <th className="py-2 text-right">SL / TP</th>
                  <th className="py-2 text-right">Unrealized P&L</th>
                  <th className="py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {positions.map((p: any) => (
                  <tr key={p.id} className="border-b border-slate-100 dark:border-slate-800/60 hover:bg-slate-50 dark:hover:bg-slate-800/30">
                    <td className="py-2.5 font-semibold text-sky-500 cursor-pointer hover:underline" onClick={() => onOpenAsset(p.symbol)}>
                      {p.symbol}
                    </td>
                    <td className="py-2.5">
                      <div>{p.sector}</div>
                      <div className="text-[11px] text-slate-500">{p.strategyName || 'Manual'}</div>
                    </td>
                    <td className="py-2.5 text-right font-mono">{p.qty}</td>
                    <td className="py-2.5 text-right font-mono">{formatPrice(p.avgEntryPrice)}</td>
                    <td className="py-2.5 text-right font-mono">{formatPrice(p.currentPrice)}</td>
                    <td className="py-2.5 text-right font-mono">{formatCurrency(p.marketValue)}</td>
                    <td className="py-2.5 text-right font-mono">{p.allocationPct}%</td>
                    <td className="py-2.5 text-right font-mono text-slate-500">
                      {p.stopLoss ? formatPrice(p.stopLoss) : '—'} / {p.takeProfit ? formatPrice(p.takeProfit) : '—'}
                    </td>
                    <td className={cn('py-2.5 text-right font-mono font-semibold', p.unrealizedPnl >= 0 ? 'text-emerald-500' : 'text-red-500')}>
                      {formatSignedCurrency(p.unrealizedPnl)} ({formatPct(p.unrealizedPnlPct)})
                    </td>
                    <td className="py-2.5 text-right">
                      <button
                        disabled={closingSym === p.symbol}
                        onClick={() => handleClosePosition(p)}
                        className="inline-flex items-center gap-1 rounded border border-red-500/40 bg-red-500/10 px-2 py-1 text-[11px] font-medium text-red-500 hover:bg-red-500/20"
                      >
                        <X className="w-3 h-3" />
                        {closingSym === p.symbol ? 'Closing...' : 'Close'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Historical Performance + Sector Exposure + Health */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4">
          <h3 className="text-sm font-semibold mb-3">Historical Portfolio Performance</h3>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={curve}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.12)" />
                <XAxis dataKey="date" tick={{ fontSize: 10, fill: '#64748B' }} minTickGap={20} />
                <YAxis domain={['auto', 'auto']} tick={{ fontSize: 10, fill: '#64748B' }} tickFormatter={(v) => `$${(v / 1000).toFixed(0)}k`} width={48} />
                <Tooltip contentStyle={{ backgroundColor: '#0F1623', borderColor: '#1E293B', fontSize: 12 }} />
                <Area type="monotone" dataKey="equity" stroke="#38BDF8" fill="#38BDF8" fillOpacity={0.16} strokeWidth={2} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F1623] p-4 space-y-4">
          <div>
            <h3 className="text-sm font-semibold mb-2">Sector Exposure</h3>
            {sectorData.length === 0 ? (
              <p className="text-xs text-slate-500">100% Cash — No sector exposure.</p>
            ) : (
              <div className="h-36">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={sectorData} layout="vertical">
                    <XAxis type="number" hide />
                    <YAxis type="category" dataKey="sector" width={90} tick={{ fontSize: 11, fill: '#94A3B8' }} />
                    <Tooltip contentStyle={{ backgroundColor: '#0F1623', borderColor: '#1E293B', fontSize: 12 }} formatter={(v: any) => formatCurrency(Number(v))} />
                    <Bar dataKey="value" fill="#38BDF8" radius={[0, 4, 4, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>

          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 text-xs space-y-2">
            <div className="font-semibold flex items-center gap-1.5 text-slate-900 dark:text-white">
              <ShieldCheck className="w-4 h-4 text-emerald-500" />
              Portfolio Health Analysis
            </div>
            <div className="flex justify-between">
              <span className="text-slate-500">Cash Buffer</span>
              <span className={cn('font-mono', cashPct >= 20 ? 'text-emerald-500' : 'text-amber-500')}>{cashPct.toFixed(1)}% (min 20%)</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-500">Largest Position</span>
              <span className={cn('font-mono', maxPosPct <= 15 ? 'text-emerald-500' : 'text-amber-500')}>{maxPosPct.toFixed(1)}% (cap 15%)</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-500">Current Drawdown</span>
              <span className={cn('font-mono', acct.drawdownPct < 3 ? 'text-emerald-500' : 'text-red-500')}>-{acct.drawdownPct.toFixed(2)}%</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
