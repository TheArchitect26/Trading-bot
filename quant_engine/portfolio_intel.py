"""Portfolio Intelligence Engine: Correlation Matrix, Volatility, Beta, Herfindahl & Exposure Analysis."""
from __future__ import annotations
import math
from typing import Any, Dict, List
from .market_sim import ASSET_UNIVERSE, generate_ohlcv
from .regime import classify_regime


def _daily_returns(bars: List[Dict[str, Any]], lookback: int = 60) -> List[float]:
    closes = [float(b["close"]) for b in bars[-(lookback + 1):]]
    if len(closes) < 3:
        return []
    rets: List[float] = []
    for i in range(1, len(closes)):
        if closes[i - 1] > 0:
            rets.append((closes[i] - closes[i - 1]) / closes[i - 1])
    return rets


def _pearson(x: List[float], y: List[float]) -> float:
    n = min(len(x), len(y))
    if n < 5:
        return 0.0
    xs = x[-n:]
    ys = y[-n:]
    mx = sum(xs) / n
    my = sum(ys) / n
    num = sum((a - mx) * (b - my) for a, b in zip(xs, ys))
    dx = math.sqrt(sum((a - mx) ** 2 for a in xs))
    dy = math.sqrt(sum((b - my) ** 2 for b in ys))
    if dx < 1e-12 or dy < 1e-12:
        return 0.0
    return max(-1.0, min(1.0, round(num / (dx * dy), 3)))


def _std(xs: List[float]) -> float:
    if len(xs) < 2:
        return 0.0
    m = sum(xs) / len(xs)
    return math.sqrt(sum((x - m) ** 2 for x in xs) / (len(xs) - 1))


def analyze_portfolio_intelligence(params: Dict[str, Any]) -> Dict[str, Any]:
    """Compute pairwise/rolling correlations, portfolio vol, beta vs SPY, HHI, and multi-dimension exposures."""
    positions: List[Dict[str, Any]] = params.get("positions") or []
    account: Dict[str, Any] = params.get("account") or {}
    risk_config: Dict[str, Any] = params.get("riskConfig") or {}
    external_bars: Dict[str, List[Dict[str, Any]]] = params.get("externalBars") or {}
    candidate_symbol = str(params.get("candidateSymbol") or "").upper().strip()

    total_equity = max(1.0, float(account.get("totalEquity", account.get("cashBalance", 100000.0))))
    cash_balance = float(account.get("cashBalance", total_equity))
    daily_pnl = float(account.get("dailyPnl", 0.0))
    peak_equity = max(total_equity, float(account.get("peakEquity", total_equity)))

    pos_symbols = [str(p.get("symbol", "")).upper() for p in positions if float(p.get("qty", 0)) > 0]
    matrix_symbols: List[str] = []
    for s in pos_symbols + ([candidate_symbol] if candidate_symbol else []) + ["SPY"]:
        if s and s not in matrix_symbols:
            matrix_symbols.append(s)

    if len(matrix_symbols) == 1:
        matrix_symbols.extend(["NVDA", "AAPL", "TLT"])

    bars_map: Dict[str, List[Dict[str, Any]]] = {}
    ret_60: Dict[str, List[float]] = {}
    ret_20: Dict[str, List[float]] = {}
    for sym in matrix_symbols:
        bars = external_bars.get(sym) or generate_ohlcv(sym, days=120, timeframe="1D")
        bars_map[sym] = bars
        ret_60[sym] = _daily_returns(bars, 60)
        ret_20[sym] = _daily_returns(bars, 20)

    # Pairwise correlation matrix (60D) & rolling 20D matrix
    matrix_60: Dict[str, Dict[str, float]] = {}
    matrix_20: Dict[str, Dict[str, float]] = {}
    pair_values: List[float] = []
    max_pos_corr = 0.0
    max_corr_pair = ""

    for a in matrix_symbols:
        matrix_60[a] = {}
        matrix_20[a] = {}
        for b in matrix_symbols:
            c60 = 1.0 if a == b else _pearson(ret_60[a], ret_60[b])
            c20 = 1.0 if a == b else _pearson(ret_20[a], ret_20[b])
            matrix_60[a][b] = c60
            matrix_20[a][b] = c20
            if a < b and a in pos_symbols and b in pos_symbols:
                pair_values.append(c60)
                if abs(c60) > abs(max_pos_corr):
                    max_pos_corr = c60
                    max_corr_pair = f"{a}/{b}"

    avg_corr = round(sum(pair_values) / len(pair_values), 3) if pair_values else 0.0

    # Portfolio weighted daily return stream, volatility & beta vs SPY
    spy_rets = ret_60["SPY"]
    weights_by_sym: Dict[str, float] = {}
    for p in positions:
        sym = str(p.get("symbol", "")).upper()
        mv = float(p.get("marketValue", float(p.get("qty", 0)) * float(p.get("currentPrice", 0))))
        if mv > 0:
            weights_by_sym[sym] = weights_by_sym.get(sym, 0.0) + (mv / total_equity)

    n_rets = min([len(spy_rets)] + [len(ret_60[s]) for s in weights_by_sym] if weights_by_sym else [len(spy_rets)])
    port_rets: List[float] = []
    if n_rets >= 5 and weights_by_sym:
        for idx in range(-n_rets, 0):
            day_r = sum(w * ret_60[s][idx] for s, w in weights_by_sym.items())
            port_rets.append(day_r)
        port_vol_ann = round(_std(port_rets) * math.sqrt(252.0) * 100.0, 2)
        spy_slice = spy_rets[-n_rets:]
        spy_var = (_std(spy_slice) ** 2)
        if spy_var > 1e-12:
            mp = sum(port_rets) / n_rets
            ms = sum(spy_slice) / n_rets
            cov = sum((p_r - mp) * (s_r - ms) for p_r, s_r in zip(port_rets, spy_slice)) / (n_rets - 1)
            port_beta = round(cov / spy_var, 2)
        else:
            port_beta = 0.0
    else:
        port_vol_ann = 0.0
        port_beta = 0.0

    # Herfindahl Concentration Index (0 to 1 over invested weights; also equity-scaled)
    invested_total = sum(weights_by_sym.values())
    if invested_total > 1e-9:
        norm_weights = [w / invested_total for w in weights_by_sym.values()]
        hhi_invested = round(sum(w * w for w in norm_weights), 3)
        effective_bets = round(1.0 / max(0.01, hhi_invested), 2)
    else:
        hhi_invested = 0.0
        effective_bets = 0.0

    # Multi-dimensional exposures
    exposures: List[Dict[str, Any]] = []
    sector_totals: Dict[str, float] = {}
    strategy_totals: Dict[str, float] = {}
    asset_class_totals: Dict[str, float] = {}
    regime_totals: Dict[str, float] = {}

    for p in positions:
        sym = str(p.get("symbol", "")).upper()
        mv = float(p.get("marketValue", float(p.get("qty", 0)) * float(p.get("currentPrice", 0))))
        if mv <= 0:
            continue
        meta = next((a for a in ASSET_UNIVERSE if a["symbol"] == sym), {"sector": p.get("sector", "Other"), "assetClass": "stock"})
        sector = str(p.get("sector") or meta.get("sector") or "Other")
        strat = str(p.get("strategyName") or "Manual")
        ac = str(meta.get("assetClass") or ("crypto" if "-USD" in sym else "stock"))
        reg = classify_regime(bars_map.get(sym, generate_ohlcv(sym, days=120)), symbol=sym)["regime"]

        sector_totals[sector] = sector_totals.get(sector, 0.0) + mv
        strategy_totals[strat] = strategy_totals.get(strat, 0.0) + mv
        asset_class_totals[ac] = asset_class_totals.get(ac, 0.0) + mv
        regime_totals[reg] = regime_totals.get(reg, 0.0) + mv

        exposures.append({
            "dimension": "asset",
            "bucket": sym,
            "marketValue": round(mv, 2),
            "weightPct": round(mv / total_equity * 100.0, 2),
        })

    for dim, mapping in [
        ("sector", sector_totals),
        ("strategy", strategy_totals),
        ("assetClass", asset_class_totals),
        ("regime", regime_totals),
    ]:
        for bucket, mv in sorted(mapping.items(), key=lambda kv: kv[1], reverse=True):
            exposures.append({
                "dimension": dim,
                "bucket": bucket,
                "marketValue": round(mv, 2),
                "weightPct": round(mv / total_equity * 100.0, 2),
            })

    exposures.append({
        "dimension": "currency",
        "bucket": "USD",
        "marketValue": round(total_equity, 2),
        "weightPct": 100.0,
    })

    # Risk budget & correlation-aware sizing recommendation
    max_daily_pct = float(risk_config.get("maxDailyLossPct", 2.0))
    max_dd_pct = float(risk_config.get("maxPortfolioDrawdownPct", 5.0))
    min_cash_pct = float(risk_config.get("minCashReservePct", 20.0))
    max_invested_pct = max(0.0, 100.0 - min_cash_pct)

    daily_loss_used = max(0.0, (-daily_pnl / total_equity * 100.0)) if daily_pnl < 0 else 0.0
    dd_used = max(0.0, ((peak_equity - total_equity) / peak_equity * 100.0))
    invested_pct = round(invested_total * 100.0, 2)

    candidate_corr_max = 0.0
    if candidate_symbol and pos_symbols:
        candidate_corr_max = max(abs(matrix_60.get(candidate_symbol, {}).get(s, 0.0)) for s in pos_symbols)
    sizing_multiplier = 1.0
    ref_corr = candidate_corr_max if candidate_symbol else abs(max_pos_corr)
    if ref_corr >= 0.80:
        sizing_multiplier = 0.50
    elif ref_corr >= 0.65:
        sizing_multiplier = 0.75

    return {
        "symbols": matrix_symbols,
        "positionSymbols": pos_symbols,
        "correlationMatrix60D": matrix_60,
        "correlationMatrix20D": matrix_20,
        "metrics": {
            "averageCorrelation": avg_corr,
            "maxPairwiseCorrelation": round(max_pos_corr, 3),
            "maxCorrPair": max_corr_pair or "N/A",
            "portfolioVolatilityPct": port_vol_ann,
            "portfolioBetaVsSpy": port_beta,
            "herfindahlIndex": hhi_invested,
            "effectiveIndependentBets": effective_bets,
            "investedPct": invested_pct,
            "cashPct": round(cash_balance / total_equity * 100.0, 2),
            "correlationSizingMultiplier": sizing_multiplier,
        },
        "riskBudget": {
            "capitalDeployedPct": invested_pct,
            "capitalBudgetMaxPct": max_invested_pct,
            "dailyLossUsedPct": round(daily_loss_used, 2),
            "dailyLossLimitPct": max_daily_pct,
            "drawdownUsedPct": round(dd_used, 2),
            "drawdownLimitPct": max_dd_pct,
            "openPositions": len(pos_symbols),
            "maxOpenPositions": int(risk_config.get("maxOpenPositions", 5)),
        },
        "exposures": exposures,
    }
