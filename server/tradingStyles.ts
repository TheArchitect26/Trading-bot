import { addAuditLog, db, getPaperAccountSummary, getSetting, setSetting } from './db';

export type TradingStyle = 'SCALPING' | 'DAY_TRADING' | 'LONG_HOLDING';
export type AllocationScope = 'TOTAL_ACTIVE' | 'PER_TRADE';

export interface StyleParameters {
  scanIntervalSec: number;
  takeProfitPct: number;
  stopLossPct: number;
  trailingStopPct: number;
  maxHoldMinutes: number; // 0 = no forced time-stop (multi-day hold)
  maxConcurrentPositions: number;
  maxTradesPerDay: number;
  minOpportunityScore: number;
  cooldownMinutesAfterLoss: number;
  maxOrdersPerCycle: number;
  flattenEndOfDay: boolean;
  preferredSymbols: string[];
  avoidSymbols: string[];
  adaptationCount: number;
  lastAdaptedAt: string | null;
}

export interface StyleBounds {
  label: string;
  tagline: string;
  description: string;
  defaults: Omit<StyleParameters, 'preferredSymbols' | 'avoidSymbols' | 'adaptationCount' | 'lastAdaptedAt'>;
  bounds: {
    scanIntervalSec: [number, number];
    takeProfitPct: [number, number];
    stopLossPct: [number, number];
    trailingStopPct: [number, number];
    maxHoldMinutes: [number, number];
    maxConcurrentPositions: [number, number];
    maxTradesPerDay: [number, number];
    minOpportunityScore: [number, number];
    cooldownMinutesAfterLoss: [number, number];
    maxOrdersPerCycle: [number, number];
  };
}

export interface BotStyleConfig {
  activeStyle: TradingStyle;
  capitalBudgetUsd: number;
  allocationScope: AllocationScope;
  autoAdaptEnabled: boolean;
  learnEveryNTrades: number;
  styles: Record<TradingStyle, StyleParameters>;
  updatedAt: string;
}

export const TRADING_STYLES: TradingStyle[] = ['SCALPING', 'DAY_TRADING', 'LONG_HOLDING'];

export const STYLE_PRESETS: Record<TradingStyle, StyleBounds> = {
  SCALPING: {
    label: 'Scalping',
    tagline: 'Rapid micro-profits · 2–15 min holds',
    description: 'High-frequency micro-momentum and pullback trades targeting quick small wins with tight stops and strict time exits.',
    defaults: {
      scanIntervalSec: 15,
      takeProfitPct: 0.35,
      stopLossPct: 0.25,
      trailingStopPct: 0.20,
      maxHoldMinutes: 15,
      maxConcurrentPositions: 4,
      maxTradesPerDay: 40,
      minOpportunityScore: 52,
      cooldownMinutesAfterLoss: 2,
      maxOrdersPerCycle: 2,
      flattenEndOfDay: true,
    },
    bounds: {
      scanIntervalSec: [10, 60],
      takeProfitPct: [0.15, 1.5],
      stopLossPct: [0.10, 1.0],
      trailingStopPct: [0.08, 0.8],
      maxHoldMinutes: [2, 60],
      maxConcurrentPositions: [1, 5],
      maxTradesPerDay: [5, 100],
      minOpportunityScore: [40, 80],
      cooldownMinutesAfterLoss: [0, 30],
      maxOrdersPerCycle: [1, 3],
    },
  },
  DAY_TRADING: {
    label: 'Day Trading',
    tagline: 'Intraday profits · Flat by close',
    description: 'Active intraday trades capturing multiple small-to-medium moves per session with trailing stops and zero overnight equity holds.',
    defaults: {
      scanIntervalSec: 45,
      takeProfitPct: 0.90,
      stopLossPct: 0.55,
      trailingStopPct: 0.45,
      maxHoldMinutes: 180,
      maxConcurrentPositions: 4,
      maxTradesPerDay: 20,
      minOpportunityScore: 56,
      cooldownMinutesAfterLoss: 5,
      maxOrdersPerCycle: 2,
      flattenEndOfDay: true,
    },
    bounds: {
      scanIntervalSec: [15, 300],
      takeProfitPct: [0.35, 3.0],
      stopLossPct: [0.20, 2.0],
      trailingStopPct: [0.15, 1.5],
      maxHoldMinutes: [15, 480],
      maxConcurrentPositions: [1, 5],
      maxTradesPerDay: [3, 60],
      minOpportunityScore: [42, 82],
      cooldownMinutesAfterLoss: [0, 60],
      maxOrdersPerCycle: [1, 3],
    },
  },
  LONG_HOLDING: {
    label: 'Long Holding',
    tagline: 'Multi-day swing & trend holds',
    description: 'Patient swing and trend-following positions with wider stops, larger targets, and no forced intraday timeout.',
    defaults: {
      scanIntervalSec: 900,
      takeProfitPct: 8.0,
      stopLossPct: 3.5,
      trailingStopPct: 3.0,
      maxHoldMinutes: 0,
      maxConcurrentPositions: 5,
      maxTradesPerDay: 6,
      minOpportunityScore: 65,
      cooldownMinutesAfterLoss: 60,
      maxOrdersPerCycle: 2,
      flattenEndOfDay: false,
    },
    bounds: {
      scanIntervalSec: [60, 3600],
      takeProfitPct: [3.0, 25.0],
      stopLossPct: [1.5, 10.0],
      trailingStopPct: [1.0, 10.0],
      maxHoldMinutes: [0, 43200],
      maxConcurrentPositions: [1, 5],
      maxTradesPerDay: [1, 20],
      minOpportunityScore: [50, 90],
      cooldownMinutesAfterLoss: [0, 240],
      maxOrdersPerCycle: [1, 3],
    },
  },
};

export const BUDGET_BOUNDS_USD: [number, number] = [100, 50000];
export const DEFAULT_CAPITAL_BUDGET_USD = 2000;

function clamp(val: unknown, [min, max]: [number, number], fallback: number, decimals = 2): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return decimals === 0 ? Math.round(clamped) : Number(clamped.toFixed(decimals));
}

function sanitizeSymbols(val: unknown, maxCount = 10): string[] {
  if (!Array.isArray(val)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of val) {
    const clean = String(item || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9.\-]/g, '');
    if (clean && clean.length <= 12 && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
      if (out.length >= maxCount) break;
    }
  }
  return out;
}

export function isValidTradingStyle(v: unknown): v is TradingStyle {
  return v === 'SCALPING' || v === 'DAY_TRADING' || v === 'LONG_HOLDING';
}

export function normalizeStyleParams(style: TradingStyle, raw?: Partial<StyleParameters>): StyleParameters {
  const preset = STYLE_PRESETS[style];
  const d = preset.defaults;
  const b = preset.bounds;
  const src = raw || {};

  const stopLossPct = clamp(src.stopLossPct, b.stopLossPct, d.stopLossPct, 2);
  let takeProfitPct = clamp(src.takeProfitPct, b.takeProfitPct, d.takeProfitPct, 2);
  // Keep healthy minimum reward-to-risk (>= 1.1x SL for scalping/day, >= 1.5x for long)
  const minRatio = style === 'LONG_HOLDING' ? 1.5 : 1.1;
  if (takeProfitPct < stopLossPct * minRatio) {
    takeProfitPct = clamp(stopLossPct * minRatio, b.takeProfitPct, d.takeProfitPct, 2);
  }

  const preferredSymbols = sanitizeSymbols(src.preferredSymbols, 8);
  const avoidSet = new Set(sanitizeSymbols(src.avoidSymbols, 8));
  // Never keep the same symbol in both preferred and avoid
  const cleanPreferred = preferredSymbols.filter((s) => !avoidSet.has(s));

  return {
    scanIntervalSec: clamp(src.scanIntervalSec, b.scanIntervalSec, d.scanIntervalSec, 0),
    takeProfitPct,
    stopLossPct,
    trailingStopPct: clamp(src.trailingStopPct, b.trailingStopPct, d.trailingStopPct, 2),
    maxHoldMinutes: clamp(src.maxHoldMinutes, b.maxHoldMinutes, d.maxHoldMinutes, 0),
    maxConcurrentPositions: clamp(src.maxConcurrentPositions, b.maxConcurrentPositions, d.maxConcurrentPositions, 0),
    maxTradesPerDay: clamp(src.maxTradesPerDay, b.maxTradesPerDay, d.maxTradesPerDay, 0),
    minOpportunityScore: clamp(src.minOpportunityScore, b.minOpportunityScore, d.minOpportunityScore, 0),
    cooldownMinutesAfterLoss: clamp(src.cooldownMinutesAfterLoss, b.cooldownMinutesAfterLoss, d.cooldownMinutesAfterLoss, 0),
    maxOrdersPerCycle: clamp(src.maxOrdersPerCycle, b.maxOrdersPerCycle, d.maxOrdersPerCycle, 0),
    flattenEndOfDay: typeof src.flattenEndOfDay === 'boolean' ? src.flattenEndOfDay : d.flattenEndOfDay,
    preferredSymbols: cleanPreferred,
    avoidSymbols: Array.from(avoidSet),
    adaptationCount: Math.max(0, Math.round(Number(src.adaptationCount || 0))),
    lastAdaptedAt: typeof src.lastAdaptedAt === 'string' && src.lastAdaptedAt ? src.lastAdaptedAt : null,
  };
}

export function buildDefaultBotStyleConfig(): BotStyleConfig {
  return {
    activeStyle: 'DAY_TRADING',
    capitalBudgetUsd: DEFAULT_CAPITAL_BUDGET_USD,
    allocationScope: 'TOTAL_ACTIVE',
    autoAdaptEnabled: true,
    learnEveryNTrades: 2,
    styles: {
      SCALPING: normalizeStyleParams('SCALPING'),
      DAY_TRADING: normalizeStyleParams('DAY_TRADING'),
      LONG_HOLDING: normalizeStyleParams('LONG_HOLDING'),
    },
    updatedAt: new Date().toISOString(),
  };
}

export function getBotStyleConfig(): BotStyleConfig {
  const raw = getSetting<Record<string, any> | null>('bot_style', null);
  if (!raw || typeof raw !== 'object') {
    return buildDefaultBotStyleConfig();
  }
  const activeStyle: TradingStyle = isValidTradingStyle(raw.activeStyle) ? raw.activeStyle : 'DAY_TRADING';
  const allocationScope: AllocationScope = raw.allocationScope === 'PER_TRADE' ? 'PER_TRADE' : 'TOTAL_ACTIVE';
  const rawStyles = (raw.styles && typeof raw.styles === 'object' ? raw.styles : {}) as Record<string, any>;

  return {
    activeStyle,
    capitalBudgetUsd: clamp(raw.capitalBudgetUsd, BUDGET_BOUNDS_USD, DEFAULT_CAPITAL_BUDGET_USD, 0),
    allocationScope,
    autoAdaptEnabled: raw.autoAdaptEnabled !== false,
    learnEveryNTrades: clamp(raw.learnEveryNTrades, [1, 10], 2, 0),
    styles: {
      SCALPING: normalizeStyleParams('SCALPING', rawStyles.SCALPING),
      DAY_TRADING: normalizeStyleParams('DAY_TRADING', rawStyles.DAY_TRADING),
      LONG_HOLDING: normalizeStyleParams('LONG_HOLDING', rawStyles.LONG_HOLDING),
    },
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
  };
}

export function updateBotStyleConfig(
  patch: {
    activeStyle?: TradingStyle;
    capitalBudgetUsd?: number;
    allocationScope?: AllocationScope;
    autoAdaptEnabled?: boolean;
    learnEveryNTrades?: number;
    styleParams?: Partial<StyleParameters>;
    targetStyle?: TradingStyle;
  },
  actor = 'user'
): BotStyleConfig {
  const current = getBotStyleConfig();
  const nextActive: TradingStyle = isValidTradingStyle(patch.activeStyle) ? patch.activeStyle : current.activeStyle;
  const editStyle: TradingStyle = isValidTradingStyle(patch.targetStyle) ? patch.targetStyle : nextActive;

  const nextStyles: Record<TradingStyle, StyleParameters> = {
    SCALPING: { ...current.styles.SCALPING },
    DAY_TRADING: { ...current.styles.DAY_TRADING },
    LONG_HOLDING: { ...current.styles.LONG_HOLDING },
  };

  if (patch.styleParams && typeof patch.styleParams === 'object') {
    nextStyles[editStyle] = normalizeStyleParams(editStyle, {
      ...nextStyles[editStyle],
      ...patch.styleParams,
    });
  }

  const next: BotStyleConfig = {
    activeStyle: nextActive,
    capitalBudgetUsd:
      patch.capitalBudgetUsd !== undefined
        ? clamp(patch.capitalBudgetUsd, BUDGET_BOUNDS_USD, current.capitalBudgetUsd, 0)
        : current.capitalBudgetUsd,
    allocationScope:
      patch.allocationScope === 'PER_TRADE' || patch.allocationScope === 'TOTAL_ACTIVE'
        ? patch.allocationScope
        : current.allocationScope,
    autoAdaptEnabled:
      typeof patch.autoAdaptEnabled === 'boolean' ? patch.autoAdaptEnabled : current.autoAdaptEnabled,
    learnEveryNTrades:
      patch.learnEveryNTrades !== undefined
        ? clamp(patch.learnEveryNTrades, [1, 10], current.learnEveryNTrades, 0)
        : current.learnEveryNTrades,
    styles: nextStyles,
    updatedAt: new Date().toISOString(),
  };

  setSetting('bot_style', 'trading', next);

  // Sync legacy trading.scanIntervalSec so bot telemetry stays aligned
  const tradingCfg = getSetting<Record<string, any>>('trading', {});
  setSetting('trading', 'trading', {
    ...tradingCfg,
    scanIntervalSec: next.styles[next.activeStyle].scanIntervalSec,
  });

  addAuditLog(
    actor,
    'BOT_STYLE_UPDATE',
    'bot_style',
    JSON.stringify({
      activeStyle: next.activeStyle,
      capitalBudgetUsd: next.capitalBudgetUsd,
      allocationScope: next.allocationScope,
      autoAdaptEnabled: next.autoAdaptEnabled,
      editedStyle: patch.styleParams ? editStyle : undefined,
    })
  );

  return next;
}

export interface StyleAdaptationDiff {
  key: string;
  before: any;
  after: any;
}

/**
 * Applies bounded, modest micro-adaptations proposed by Gemini 4 Flash after live paper trades.
 * Never touches global Python risk engine locks (noLeverage, liveTradingLocked, maxDailyLossPct, maxPortfolioDrawdownPct).
 */
export function applyStyleAdaptations(
  style: TradingStyle,
  proposed: {
    takeProfitPct?: number;
    stopLossPct?: number;
    trailingStopPct?: number;
    minOpportunityScore?: number;
    maxHoldMinutes?: number;
    preferSymbols?: string[];
    avoidSymbols?: string[];
  },
  actor = 'ai_brain'
): { config: BotStyleConfig; changes: StyleAdaptationDiff[] } {
  const current = getBotStyleConfig();
  const prev = current.styles[style];
  const preset = STYLE_PRESETS[style];

  // Limit per-cycle step change so Gemini adapts smoothly instead of whipsawing
  const stepBound = (curVal: number, propVal: unknown, maxStepFraction: number, bounds: [number, number], decimals = 2): number => {
    const n = Number(propVal);
    if (!Number.isFinite(n)) return curVal;
    const maxDelta = Math.max(decimals === 0 ? 1 : 0.05, Math.abs(curVal) * maxStepFraction);
    const nudged = curVal + Math.max(-maxDelta, Math.min(maxDelta, n - curVal));
    return clamp(nudged, bounds, curVal, decimals);
  };

  const merged: Partial<StyleParameters> = { ...prev };
  // One-way risk protection: AI adaptations/lessons may NEVER loosen risk limits
  // (stopLossPct, trailingStopPct, and maxHoldMinutes cannot exceed previous values).
  if (proposed.stopLossPct !== undefined) {
    const stepped = stepBound(prev.stopLossPct, proposed.stopLossPct, 0.25, preset.bounds.stopLossPct, 2);
    merged.stopLossPct = Math.min(prev.stopLossPct, stepped);
  }
  if (proposed.takeProfitPct !== undefined) {
    merged.takeProfitPct = stepBound(prev.takeProfitPct, proposed.takeProfitPct, 0.25, preset.bounds.takeProfitPct, 2);
  }
  if (proposed.trailingStopPct !== undefined) {
    const stepped = stepBound(prev.trailingStopPct, proposed.trailingStopPct, 0.25, preset.bounds.trailingStopPct, 2);
    merged.trailingStopPct = Math.min(prev.trailingStopPct, stepped);
  }
  if (proposed.minOpportunityScore !== undefined) {
    const n = Number(proposed.minOpportunityScore);
    if (Number.isFinite(n)) {
      const nudged = prev.minOpportunityScore + Math.max(-4, Math.min(4, Math.round(n - prev.minOpportunityScore)));
      merged.minOpportunityScore = clamp(nudged, preset.bounds.minOpportunityScore, prev.minOpportunityScore, 0);
    }
  }
  if (proposed.maxHoldMinutes !== undefined && style !== 'LONG_HOLDING') {
    const stepped = stepBound(prev.maxHoldMinutes, proposed.maxHoldMinutes, 0.30, preset.bounds.maxHoldMinutes, 0);
    merged.maxHoldMinutes = Math.min(prev.maxHoldMinutes, stepped);
  }
  if (Array.isArray(proposed.preferSymbols)) {
    merged.preferredSymbols = sanitizeSymbols([...proposed.preferSymbols, ...prev.preferredSymbols], 6);
  }
  if (Array.isArray(proposed.avoidSymbols)) {
    merged.avoidSymbols = sanitizeSymbols([...proposed.avoidSymbols, ...prev.avoidSymbols], 6);
  }

  const normalized = normalizeStyleParams(style, merged);

  const trackKeys: Array<keyof StyleParameters> = [
    'takeProfitPct',
    'stopLossPct',
    'trailingStopPct',
    'minOpportunityScore',
    'maxHoldMinutes',
    'preferredSymbols',
    'avoidSymbols',
  ];

  const changes: StyleAdaptationDiff[] = [];
  for (const k of trackKeys) {
    const before = prev[k];
    const after = normalized[k];
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changes.push({ key: k, before, after });
    }
  }

  if (changes.length === 0) {
    return { config: current, changes: [] };
  }

  const now = new Date().toISOString();
  normalized.adaptationCount = (prev.adaptationCount || 0) + 1;
  normalized.lastAdaptedAt = now;

  const next: BotStyleConfig = {
    ...current,
    styles: {
      ...current.styles,
      [style]: normalized,
    },
    updatedAt: now,
  };

  setSetting('bot_style', 'trading', next);
  addAuditLog(actor, 'AI_STYLE_ADAPTATION', `bot_style:${style}`, JSON.stringify(changes));
  return { config: next, changes };
}

export function resetStylePreset(style: TradingStyle, actor = 'user'): BotStyleConfig {
  const current = getBotStyleConfig();
  const resetParams = normalizeStyleParams(style);
  const next: BotStyleConfig = {
    ...current,
    styles: {
      ...current.styles,
      [style]: resetParams,
    },
    updatedAt: new Date().toISOString(),
  };
  setSetting('bot_style', 'trading', next);

  if (next.activeStyle === style) {
    const tradingCfg = getSetting<Record<string, any>>('trading', {});
    setSetting('trading', 'trading', {
      ...tradingCfg,
      scanIntervalSec: resetParams.scanIntervalSec,
    });
  }

  addAuditLog(actor, 'BOT_STYLE_RESET', `bot_style:${style}`, `Reset ${style} parameters to safe defaults`);
  return next;
}

export interface DailyPerformanceRow {
  date: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  realizedPnl: number;
  fees: number;
  roiOnBudgetPct: number;
  roiOnAccountPct: number;
  avgProfitPerTrade: number;
  avgHoldMinutes: number;
  dominantStyle: string;
}

export function getDailyBudgetPerformance(overrideBudgetUsd?: number) {
  const cfg = getBotStyleConfig();
  const budgetUsd = Math.max(100, Number(overrideBudgetUsd ?? cfg.capitalBudgetUsd ?? DEFAULT_CAPITAL_BUDGET_USD));
  const account = getPaperAccountSummary();
  const startingBalance = Math.max(1, Number(account.startingBalance || 100000));
  const todayKey = new Date().toISOString().slice(0, 10);

  const deployedUsd = Number(
    (account.positions || []).reduce((acc: number, p: any) => acc + Math.max(0, Number(p.marketValue || 0)), 0).toFixed(2)
  );
  const unrealizedPnl = Number(
    (account.positions || []).reduce((acc: number, p: any) => acc + Number(p.unrealizedPnl || 0), 0).toFixed(2)
  );
  const remainingBudgetUsd =
    cfg.allocationScope === 'TOTAL_ACTIVE'
      ? Number(Math.max(0, budgetUsd - deployedUsd).toFixed(2))
      : Number(Math.min(budgetUsd, account.cashBalance).toFixed(2));
  const budgetUtilizationPct =
    cfg.allocationScope === 'TOTAL_ACTIVE'
      ? Number(Math.min(100, (deployedUsd / budgetUsd) * 100).toFixed(1))
      : Number(Math.min(100, (deployedUsd / Math.max(1, budgetUsd * cfg.styles[cfg.activeStyle].maxConcurrentPositions)) * 100).toFixed(1));

  // Query closed paper trades from last 30 days
  const allTrades = db
    .prepare(
      `SELECT id, symbol, pnl, pnl_pct, fees, duration_hours, exit_date, exit_reason,
              COALESCE(trading_style, 'DAY_TRADING') as trading_style,
              COALESCE(hold_minutes, duration_hours * 60.0) as hold_minutes,
              COALESCE(exit_category, 'MANUAL') as exit_category,
              COALESCE(allocated_usd, entry_price * qty) as allocated_usd
       FROM trades
       WHERE account_id = 'paper_primary'
       ORDER BY exit_date DESC
       LIMIT 1000`
    )
    .all() as any[];

  const byDay = new Map<string, any[]>();
  const byStyle = new Map<string, { style: string; trades: number; wins: number; netPnl: number; avgHoldMin: number; totalHold: number }>();

  const exitBreakdownToday: Record<string, number> = {
    TAKE_PROFIT: 0,
    TRAILING_STOP: 0,
    STOP_LOSS: 0,
    TIME_STOP: 0,
    EOD_FLATTEN: 0,
    MANUAL: 0,
  };

  for (const t of allTrades) {
    const day = String(t.exit_date || '').slice(0, 10) || todayKey;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day)!.push(t);

    const st = String(t.trading_style || 'DAY_TRADING');
    if (!byStyle.has(st)) byStyle.set(st, { style: st, trades: 0, wins: 0, netPnl: 0, avgHoldMin: 0, totalHold: 0 });
    const sb = byStyle.get(st)!;
    sb.trades += 1;
    if (Number(t.pnl) > 0) sb.wins += 1;
    sb.netPnl = Number((sb.netPnl + Number(t.pnl || 0)).toFixed(2));
    sb.totalHold += Number(t.hold_minutes || 0);

    if (day === todayKey) {
      const cat = String(t.exit_category || 'MANUAL').toUpperCase();
      exitBreakdownToday[cat] = (exitBreakdownToday[cat] || 0) + 1;
    }
  }

  const todayTrades = byDay.get(todayKey) || [];
  const todayWins = todayTrades.filter((t) => Number(t.pnl) > 0).length;
  const todayLosses = todayTrades.filter((t) => Number(t.pnl) < 0).length;
  const todayRealizedPnl = Number(todayTrades.reduce((a, t) => a + Number(t.pnl || 0), 0).toFixed(2));
  const todayFees = Number(todayTrades.reduce((a, t) => a + Number(t.fees || 0), 0).toFixed(2));
  const todayNetPnl = Number((todayRealizedPnl + unrealizedPnl).toFixed(2));
  const todayAvgHoldMin =
    todayTrades.length > 0
      ? Number((todayTrades.reduce((a, t) => a + Number(t.hold_minutes || 0), 0) / todayTrades.length).toFixed(1))
      : 0;

  // Count total bot BUY entries opened today for maxTradesPerDay enforcement
  const botEntriesTodayRow = db
    .prepare(
      `SELECT COUNT(*) as c FROM orders
       WHERE account_id = 'paper_primary'
         AND side = 'BUY'
         AND status = 'FILLED'
         AND source = 'bot_auto'
         AND substr(created_at, 1, 10) = ?`
    )
    .get(todayKey) as { c: number } | undefined;
  const botEntriesToday = Number(botEntriesTodayRow?.c || 0);

  const history: DailyPerformanceRow[] = Array.from(byDay.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .slice(0, 30)
    .map(([date, rows]) => {
      const wins = rows.filter((r) => Number(r.pnl) > 0).length;
      const losses = rows.filter((r) => Number(r.pnl) < 0).length;
      const realizedPnl = Number(rows.reduce((a, r) => a + Number(r.pnl || 0), 0).toFixed(2));
      const fees = Number(rows.reduce((a, r) => a + Number(r.fees || 0), 0).toFixed(2));
      const avgHoldMinutes = Number(
        (rows.reduce((a, r) => a + Number(r.hold_minutes || 0), 0) / Math.max(1, rows.length)).toFixed(1)
      );
      const styleCounts: Record<string, number> = {};
      for (const r of rows) {
        const s = String(r.trading_style || 'DAY_TRADING');
        styleCounts[s] = (styleCounts[s] || 0) + 1;
      }
      const dominantStyle = Object.entries(styleCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || cfg.activeStyle;
      return {
        date,
        trades: rows.length,
        wins,
        losses,
        winRatePct: rows.length > 0 ? Number(((wins / rows.length) * 100).toFixed(1)) : 0,
        realizedPnl,
        fees,
        roiOnBudgetPct: Number(((realizedPnl / budgetUsd) * 100).toFixed(2)),
        roiOnAccountPct: Number(((realizedPnl / startingBalance) * 100).toFixed(3)),
        avgProfitPerTrade: Number((realizedPnl / Math.max(1, rows.length)).toFixed(2)),
        avgHoldMinutes,
        dominantStyle,
      };
    });

  const styleBreakdown = TRADING_STYLES.map((st) => {
    const row = byStyle.get(st);
    if (!row) {
      return { style: st, trades: 0, wins: 0, winRatePct: 0, netPnl: 0, roiOnBudgetPct: 0, avgHoldMin: 0 };
    }
    return {
      style: st,
      trades: row.trades,
      wins: row.wins,
      winRatePct: row.trades > 0 ? Number(((row.wins / row.trades) * 100).toFixed(1)) : 0,
      netPnl: row.netPnl,
      roiOnBudgetPct: Number(((row.netPnl / budgetUsd) * 100).toFixed(2)),
      avgHoldMin: row.trades > 0 ? Number((row.totalHold / row.trades).toFixed(1)) : 0,
    };
  });

  const cumulativeRealizedPnl = Number(allTrades.reduce((a, t) => a + Number(t.pnl || 0), 0).toFixed(2));
  const avgDailyPnl = history.length > 0 ? Number((cumulativeRealizedPnl / history.length).toFixed(2)) : 0;

  return {
    date: todayKey,
    activeStyle: cfg.activeStyle,
    budgetUsd,
    allocationScope: cfg.allocationScope,
    accountStartingBalance: startingBalance,
    accountEquity: account.totalEquity,
    accountCash: account.cashBalance,
    openPositionsCount: account.positions.length,
    deployedUsd,
    remainingBudgetUsd,
    budgetUtilizationPct,
    today: {
      closedTrades: todayTrades.length,
      botEntriesToday,
      maxTradesPerDay: cfg.styles[cfg.activeStyle].maxTradesPerDay,
      wins: todayWins,
      losses: todayLosses,
      winRatePct: todayTrades.length > 0 ? Number(((todayWins / todayTrades.length) * 100).toFixed(1)) : 0,
      realizedPnl: todayRealizedPnl,
      unrealizedPnl,
      netPnl: todayNetPnl,
      fees: todayFees,
      roiOnBudgetPct: Number(((todayNetPnl / budgetUsd) * 100).toFixed(2)),
      realizedRoiOnBudgetPct: Number(((todayRealizedPnl / budgetUsd) * 100).toFixed(2)),
      roiOnAccountPct: Number(((todayNetPnl / startingBalance) * 100).toFixed(3)),
      avgProfitPerTrade: todayTrades.length > 0 ? Number((todayRealizedPnl / todayTrades.length).toFixed(2)) : 0,
      avgHoldMinutes: todayAvgHoldMin,
      exitBreakdown: exitBreakdownToday,
    },
    allTime: {
      totalTrades: allTrades.length,
      cumulativeRealizedPnl,
      cumulativeRoiOnBudgetPct: Number(((cumulativeRealizedPnl / budgetUsd) * 100).toFixed(2)),
      tradingDays: history.length,
      avgDailyPnl,
      avgDailyRoiOnBudgetPct: Number(((avgDailyPnl / budgetUsd) * 100).toFixed(2)),
    },
    styleBreakdown,
    history,
  };
}
