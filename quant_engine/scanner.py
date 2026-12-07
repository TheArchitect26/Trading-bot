"""Automated Market Scanning & 0-100 Opportunity Ranking Engine."""
from __future__ import annotations
from typing import Any, Dict, List, Optional
from .indicators import compute_all_indicators
from .market_sim import ASSET_UNIVERSE, generate_ohlcv


def score_asset(ind: Dict[str, Any], meta: Dict[str, Any]) -> Dict[str, Any]:
    """Compute a transparent 0-100 opportunity score with explicit itemized reasons."""
    score = 40.0
    reasons: List[str] = []

    rsi14 = ind.get("rsi14", 50.0)
    rvol = ind.get("relativeVolume", 1.0)
    trend_str = ind.get("trendStrength", 50.0)
    mom = ind.get("momentumScore", 50.0)
    macd_hist = ind.get("macdHistogram", 0.0)
    is_breakout = bool(ind.get("isBreakout", False))
    rs_bench = ind.get("relativeStrengthBench", 0.0)
    dist_high20 = ind.get("distHigh20Pct", 0.0)
    p_vs_50 = ind.get("priceVsSma50Pct", 0.0)

    # Trend alignment (up to +20)
    if trend_str >= 68:
        score += 18
        reasons.append(f"Confirmed uptrend (strength {trend_str:.0f}/100)")
    elif trend_str >= 55:
        score += 10
        reasons.append(f"Positive trend structure ({trend_str:.0f}/100)")
    elif trend_str <= 35:
        score -= 14
        reasons.append(f"Bearish trend pressure ({trend_str:.0f}/100)")

    # Momentum & Relative Strength (up to +18)
    if mom >= 68:
        score += 14
        reasons.append(f"Strong price momentum ({mom:.0f}/100)")
    elif mom >= 56:
        score += 7
    elif mom <= 35:
        score -= 8

    if rs_bench >= 3.0:
        score += 8
        reasons.append(f"Outperforming SPY by +{rs_bench:.1f}% (20D)")
    elif rs_bench <= -5.0:
        score -= 6

    # Volume expansion (up to +14)
    if rvol >= 1.5:
        score += 13
        reasons.append(f"Volume expansion ({rvol:.2f}x 20D avg)")
    elif rvol >= 1.2:
        score += 7
        reasons.append(f"Above-average volume ({rvol:.2f}x)")

    # Breakout & Price vs MAs
    if is_breakout:
        score += 12
        reasons.append("20-day resistance breakout on volume")
    elif -2.0 <= dist_high20 <= 0.0 and p_vs_50 > 0:
        score += 5
        reasons.append("Coiling near 20-day high above SMA50")

    # RSI & MACD confirmation
    if 52 <= rsi14 <= 70:
        score += 7
        reasons.append(f"Constructive RSI ({rsi14:.1f})")
    elif 25 <= rsi14 <= 34:
        score += 8
        reasons.append(f"Mean-reversion oversold zone (RSI {rsi14:.1f})")
    elif rsi14 > 78:
        score -= 7
        reasons.append(f"Overbought RSI ({rsi14:.1f}) raises pullback risk")

    if macd_hist > 0:
        score += 5
        reasons.append("Positive MACD histogram")
    elif macd_hist < 0:
        score -= 4

    final_score = round(max(0.0, min(100.0, score)), 1)

    if final_score >= 76 and trend_str >= 55:
        signal = "STRONG BUY"
    elif final_score >= 64:
        signal = "BUY"
    elif final_score >= 48:
        signal = "WATCH"
    elif final_score <= 34:
        signal = "AVOID"
    else:
        signal = "NEUTRAL"

    if not reasons:
        reasons.append("Balanced technical profile with no extreme triggers")

    return {
        "opportunityScore": final_score,
        "signal": signal,
        "reasons": reasons[:4],
    }


def run_scan(
    filters: Optional[Dict[str, Any]] = None,
    external_bars: Optional[Dict[str, List[Dict[str, Any]]]] = None,
    tick_seed_offset: float = 0.0,
) -> Dict[str, Any]:
    """Scan asset universe, compute indicators, rank 0-100, and apply filters."""
    f = filters or {}
    external_bars = external_bars or {}

    bench_bars = external_bars.get("SPY") or generate_ohlcv("SPY", days=260, timeframe=f.get("timeframe", "1D"))
    bench_closes = [float(b["close"]) for b in bench_bars]

    results: List[Dict[str, Any]] = []
    asset_class_filter = f.get("assetClass", "all")
    search = str(f.get("search", "")).strip().upper()
    tf = str(f.get("timeframe", "1D"))

    for meta in ASSET_UNIVERSE:
        sym = meta["symbol"]
        if asset_class_filter != "all" and meta["assetClass"] != asset_class_filter:
            continue
        if search and search not in sym.upper() and search not in meta["name"].upper() and search not in meta["sector"].upper():
            continue

        is_ext = sym in external_bars and len(external_bars[sym]) >= 30
        if is_ext:
            bars = external_bars[sym]
            source = str(f.get("providerName", "massive"))
            is_sim = False
        else:
            jitter = ((hash(sym) % 11) - 5) * 0.0004 * tick_seed_offset
            bars = generate_ohlcv(sym, days=260, timeframe=tf, tick_jitter=jitter)
            source = "demo_sim"
            is_sim = True

        ind = compute_all_indicators(bars, bench_closes)
        if not ind:
            continue

        # Apply numeric filters
        price = ind["close"]
        if f.get("minPrice") is not None and price < float(f["minPrice"]):
            continue
        if f.get("maxPrice") is not None and price > float(f["maxPrice"]):
            continue
        if f.get("minChangePct") is not None and ind["dailyChangePct"] < float(f["minChangePct"]):
            continue
        if f.get("maxChangePct") is not None and ind["dailyChangePct"] > float(f["maxChangePct"]):
            continue
        if f.get("minMarketCapB") is not None and meta["marketCapB"] < float(f["minMarketCapB"]):
            continue
        if f.get("minVolume") is not None and ind["volume"] < float(f["minVolume"]):
            continue
        if f.get("minRvol") is not None and ind["relativeVolume"] < float(f["minRvol"]):
            continue
        if f.get("minRsi") is not None and ind["rsi14"] < float(f["minRsi"]):
            continue
        if f.get("maxRsi") is not None and ind["rsi14"] > float(f["maxRsi"]):
            continue
        if f.get("macdBullish") and ind["macdHistogram"] <= 0:
            continue
        if f.get("breakoutOnly") and not ind["isBreakout"]:
            continue
        if f.get("aboveSma50") and ind["priceVsSma50Pct"] <= 0:
            continue
        if f.get("aboveSma200") and ind["priceVsSma200Pct"] <= 0:
            continue
        if f.get("minTrendStrength") is not None and ind["trendStrength"] < float(f["minTrendStrength"]):
            continue
        if f.get("minVolatility") is not None and ind["volatilityPct"] < float(f["minVolatility"]):
            continue
        if f.get("minRelStrength") is not None and ind["relativeStrengthBench"] < float(f["minRelStrength"]):
            continue

        ranked = score_asset(ind, meta)
        if f.get("minScore") is not None and ranked["opportunityScore"] < float(f["minScore"]):
            continue

        results.append({
            "symbol": sym,
            "name": meta["name"],
            "assetClass": meta["assetClass"],
            "sector": meta["sector"],
            "marketCapB": meta["marketCapB"],
            "lastPrice": price,
            "dailyChangePct": ind["dailyChangePct"],
            "volume": ind["volume"],
            "relativeVolume": ind["relativeVolume"],
            "rsi14": ind["rsi14"],
            "macd": ind["macd"],
            "macdSignal": ind["macdSignal"],
            "macdHistogram": ind["macdHistogram"],
            "sma20": ind["sma20"],
            "sma50": ind["sma50"],
            "sma200": ind["sma200"],
            "atrPct": ind["atrPct"],
            "trend": ind["trend"],
            "trendStrength": ind["trendStrength"],
            "momentumScore": ind["momentumScore"],
            "volatilityPct": ind["volatilityPct"],
            "priceVsSma50Pct": ind["priceVsSma50Pct"],
            "priceVsSma200Pct": ind["priceVsSma200Pct"],
            "distHigh20Pct": ind["distHigh20Pct"],
            "distHigh252Pct": ind["distHigh252Pct"],
            "relativeStrengthBench": ind["relativeStrengthBench"],
            "isBreakout": ind["isBreakout"],
            "opportunityScore": ranked["opportunityScore"],
            "signal": ranked["signal"],
            "reasons": ranked["reasons"],
            "source": source,
            "isSimulated": is_sim,
            "timestamp": bars[-1]["timestamp"],
        })

    sort_by = str(f.get("sortBy", "opportunityScore"))
    sort_dir = str(f.get("sortDir", "desc"))
    reverse = sort_dir != "asc"
    results.sort(key=lambda r: r.get(sort_by, 0) or 0, reverse=reverse)

    return {
        "items": results,
        "totalScanned": len(ASSET_UNIVERSE),
        "matchedCount": len(results),
        "timeframe": tf,
        "isSimulated": all(r["isSimulated"] for r in results) if results else True,
    }
