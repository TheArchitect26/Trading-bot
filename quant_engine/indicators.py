"""Pure-Python technical analysis indicator engine (optional NumPy acceleration when available)."""
from __future__ import annotations
import math
from typing import Any, Dict, List, Optional


def sma(values: List[float], period: int) -> List[Optional[float]]:
    out: List[Optional[float]] = [None] * len(values)
    if period <= 0 or len(values) < period:
        return out
    window_sum = sum(values[:period])
    out[period - 1] = window_sum / period
    for i in range(period, len(values)):
        window_sum += values[i] - values[i - period]
        out[i] = window_sum / period
    return out


def ema(values: List[float], period: int) -> List[Optional[float]]:
    out: List[Optional[float]] = [None] * len(values)
    if period <= 0 or len(values) < period:
        return out
    k = 2.0 / (period + 1)
    seed = sum(values[:period]) / period
    out[period - 1] = seed
    prev = seed
    for i in range(period, len(values)):
        curr = (values[i] - prev) * k + prev
        out[i] = curr
        prev = curr
    return out


def rsi(closes: List[float], period: int = 14) -> List[Optional[float]]:
    out: List[Optional[float]] = [None] * len(closes)
    if len(closes) <= period:
        return out
    gains: List[float] = []
    losses: List[float] = []
    for i in range(1, period + 1):
        delta = closes[i] - closes[i - 1]
        gains.append(max(delta, 0.0))
        losses.append(max(-delta, 0.0))
    avg_gain = sum(gains) / period
    avg_loss = sum(losses) / period
    if avg_loss == 0:
        out[period] = 100.0
    else:
        rs = avg_gain / avg_loss
        out[period] = 100.0 - (100.0 / (1.0 + rs))
    for i in range(period + 1, len(closes)):
        delta = closes[i] - closes[i - 1]
        gain = max(delta, 0.0)
        loss = max(-delta, 0.0)
        avg_gain = (avg_gain * (period - 1) + gain) / period
        avg_loss = (avg_loss * (period - 1) + loss) / period
        if avg_loss == 0:
            out[i] = 100.0
        else:
            rs = avg_gain / avg_loss
            out[i] = 100.0 - (100.0 / (1.0 + rs))
    return out


def macd(
    closes: List[float], fast: int = 12, slow: int = 26, signal: int = 9
) -> Dict[str, List[Optional[float]]]:
    ema_fast = ema(closes, fast)
    ema_slow = ema(closes, slow)
    macd_line: List[Optional[float]] = [None] * len(closes)
    valid_vals: List[float] = []
    valid_indices: List[int] = []
    for i in range(len(closes)):
        if ema_fast[i] is not None and ema_slow[i] is not None:
            val = ema_fast[i] - ema_slow[i]  # type: ignore[operator]
            macd_line[i] = val
            valid_vals.append(val)
            valid_indices.append(i)
    signal_line: List[Optional[float]] = [None] * len(closes)
    histogram: List[Optional[float]] = [None] * len(closes)
    if len(valid_vals) >= signal:
        sig_ema = ema(valid_vals, signal)
        for idx_pos, bar_idx in enumerate(valid_indices):
            if sig_ema[idx_pos] is not None:
                signal_line[bar_idx] = sig_ema[idx_pos]
                histogram[bar_idx] = (macd_line[bar_idx] or 0.0) - (sig_ema[idx_pos] or 0.0)
    return {"macd": macd_line, "signal": signal_line, "histogram": histogram}


def bollinger_bands(
    closes: List[float], period: int = 20, num_std: float = 2.0
) -> Dict[str, List[Optional[float]]]:
    mid = sma(closes, period)
    upper: List[Optional[float]] = [None] * len(closes)
    lower: List[Optional[float]] = [None] * len(closes)
    zscore: List[Optional[float]] = [None] * len(closes)
    for i in range(period - 1, len(closes)):
        m = mid[i]
        if m is None:
            continue
        window = closes[i - period + 1 : i + 1]
        var = sum((x - m) ** 2 for x in window) / period
        sd = math.sqrt(var)
        upper[i] = m + num_std * sd
        lower[i] = m - num_std * sd
        zscore[i] = (closes[i] - m) / sd if sd > 1e-9 else 0.0
    return {"upper": upper, "middle": mid, "lower": lower, "zscore": zscore}


def atr(bars: List[Dict[str, Any]], period: int = 14) -> List[Optional[float]]:
    n = len(bars)
    out: List[Optional[float]] = [None] * n
    if n <= period:
        return out
    trs: List[float] = [bars[0]["high"] - bars[0]["low"]]
    for i in range(1, n):
        h = bars[i]["high"]
        l = bars[i]["low"]
        pc = bars[i - 1]["close"]
        tr = max(h - l, abs(h - pc), abs(l - pc))
        trs.append(tr)
    first_atr = sum(trs[1 : period + 1]) / period
    out[period] = first_atr
    prev = first_atr
    for i in range(period + 1, n):
        curr = (prev * (period - 1) + trs[i]) / period
        out[i] = curr
        prev = curr
    return out


def compute_all_indicators(
    bars: List[Dict[str, Any]], benchmark_closes: Optional[List[float]] = None
) -> Dict[str, Any]:
    """Compute a complete technical indicator snapshot at the latest bar (no look-ahead)."""
    if not bars or len(bars) < 2:
        return {}
    closes = [float(b["close"]) for b in bars]
    highs = [float(b["high"]) for b in bars]
    lows = [float(b["low"]) for b in bars]
    volumes = [float(b["volume"]) for b in bars]
    n = len(bars)
    last_close = closes[-1]
    prev_close = closes[-2]
    daily_change_pct = ((last_close - prev_close) / prev_close * 100.0) if prev_close > 0 else 0.0

    sma20_arr = sma(closes, 20)
    sma50_arr = sma(closes, 50)
    sma200_arr = sma(closes, 200)
    ema12_arr = ema(closes, 12)
    ema26_arr = ema(closes, 26)
    ema50_arr = ema(closes, 50)
    rsi14_arr = rsi(closes, 14)
    macd_dict = macd(closes, 12, 26, 9)
    bb_dict = bollinger_bands(closes, 20, 2.0)
    atr14_arr = atr(bars, 14)

    # Volatility (20-day annualized log return stdev %)
    vol_window = min(21, n)
    rets: List[float] = []
    for i in range(n - vol_window + 1, n):
        if i > 0 and closes[i - 1] > 0 and closes[i] > 0:
            rets.append(math.log(closes[i] / closes[i - 1]))
    if len(rets) >= 2:
        mean_r = sum(rets) / len(rets)
        var_r = sum((r - mean_r) ** 2 for r in rets) / (len(rets) - 1)
        volatility_pct = math.sqrt(var_r) * math.sqrt(252.0) * 100.0
    else:
        volatility_pct = 0.0

    # Relative Volume (last volume vs 20-bar avg excluding last bar)
    vol_lookback = volumes[-21:-1] if n > 21 else volumes[:-1]
    avg_vol = (sum(vol_lookback) / len(vol_lookback)) if vol_lookback else (volumes[-1] or 1.0)
    rvol = (volumes[-1] / avg_vol) if avg_vol > 0 else 1.0

    # VWAP over last 20 bars
    vwap_num = 0.0
    vwap_den = 0.0
    for b in bars[-20:]:
        tp = (float(b["high"]) + float(b["low"]) + float(b["close"])) / 3.0
        v = float(b["volume"])
        vwap_num += tp * v
        vwap_den += v
    vwap_20 = (vwap_num / vwap_den) if vwap_den > 0 else last_close

    # Distance from 20-bar & 52-week (252-bar) highs and lows
    h20 = max(highs[-21:-1]) if n > 21 else max(highs[:-1])
    l20 = min(lows[-21:-1]) if n > 21 else min(lows[:-1])
    h252 = max(highs[-252:]) if n >= 2 else max(highs)
    l252 = min(lows[-252:]) if n >= 2 else min(lows)

    dist_high_20_pct = ((last_close - h20) / h20 * 100.0) if h20 > 0 else 0.0
    dist_high_252_pct = ((last_close - h252) / h252 * 100.0) if h252 > 0 else 0.0
    dist_low_252_pct = ((last_close - l252) / l252 * 100.0) if l252 > 0 else 0.0

    # Multi-period returns for momentum
    ret_5d = ((last_close / closes[-6]) - 1.0) * 100.0 if n >= 6 and closes[-6] > 0 else daily_change_pct
    ret_20d = ((last_close / closes[-21]) - 1.0) * 100.0 if n >= 21 and closes[-21] > 0 else ret_5d
    ret_60d = ((last_close / closes[-61]) - 1.0) * 100.0 if n >= 61 and closes[-61] > 0 else ret_20d

    # Trend Strength (0..100) based on EMA alignment + directional consistency + slope
    sma20_v = sma20_arr[-1]
    sma50_v = sma50_arr[-1]
    sma200_v = sma200_arr[-1]
    ema12_v = ema12_arr[-1]
    ema26_v = ema26_arr[-1]
    atr14_v = atr14_arr[-1] or (last_close * 0.02)
    atr_pct = (atr14_v / last_close * 100.0) if last_close > 0 else 2.0

    trend_score = 50.0
    if sma20_v and sma50_v:
        if last_close > sma20_v > sma50_v:
            trend_score += 22.0
        elif last_close < sma20_v < sma50_v:
            trend_score -= 22.0
    if sma200_v:
        trend_score += 12.0 if last_close > sma200_v else -12.0
    if ema12_v and ema26_v:
        trend_score += 10.0 if ema12_v > ema26_v else -10.0
    if abs(ret_20d) > 2.0:
        trend_score += max(-15.0, min(15.0, ret_20d * 0.8))
    trend_strength = max(0.0, min(100.0, trend_score))

    if trend_strength >= 65:
        trend_label = "Strong Uptrend"
    elif trend_strength >= 54:
        trend_label = "Uptrend"
    elif trend_strength <= 35:
        trend_label = "Strong Downtrend"
    elif trend_strength <= 46:
        trend_label = "Downtrend"
    else:
        trend_label = "Consolidation"

    # Breakout detection: close above prior 20-bar high with positive volume
    is_breakout = last_close > h20 and rvol >= 1.15
    is_breakdown = last_close < l20 and rvol >= 1.15

    # Momentum composite (0..100)
    mom_raw = 50.0 + ret_5d * 1.4 + ret_20d * 0.9 + (rvol - 1.0) * 8.0
    momentum_score = max(0.0, min(100.0, mom_raw))

    # Relative Strength vs Benchmark
    rs_vs_bench = 0.0
    if benchmark_closes and len(benchmark_closes) >= 21 and n >= 21:
        b_ret20 = ((benchmark_closes[-1] / benchmark_closes[-21]) - 1.0) * 100.0 if benchmark_closes[-21] > 0 else 0.0
        rs_vs_bench = ret_20d - b_ret20

    return {
        "close": round(last_close, 4),
        "prevClose": round(prev_close, 4),
        "dailyChangePct": round(daily_change_pct, 2),
        "volume": round(volumes[-1], 2),
        "avgVolume20": round(avg_vol, 2),
        "relativeVolume": round(rvol, 2),
        "sma20": round(sma20_v, 4) if sma20_v is not None else None,
        "sma50": round(sma50_v, 4) if sma50_v is not None else None,
        "sma200": round(sma200_v, 4) if sma200_v is not None else None,
        "ema12": round(ema12_v, 4) if ema12_v is not None else None,
        "ema26": round(ema26_v, 4) if ema26_v is not None else None,
        "ema50": round(ema50_arr[-1], 4) if ema50_arr[-1] is not None else None,
        "rsi14": round(rsi14_arr[-1], 2) if rsi14_arr[-1] is not None else 50.0,
        "macd": round(macd_dict["macd"][-1], 4) if macd_dict["macd"][-1] is not None else 0.0,
        "macdSignal": round(macd_dict["signal"][-1], 4) if macd_dict["signal"][-1] is not None else 0.0,
        "macdHistogram": round(macd_dict["histogram"][-1], 4) if macd_dict["histogram"][-1] is not None else 0.0,
        "bbUpper": round(bb_dict["upper"][-1], 4) if bb_dict["upper"][-1] is not None else None,
        "bbMiddle": round(bb_dict["middle"][-1], 4) if bb_dict["middle"][-1] is not None else None,
        "bbLower": round(bb_dict["lower"][-1], 4) if bb_dict["lower"][-1] is not None else None,
        "bbZScore": round(bb_dict["zscore"][-1], 2) if bb_dict["zscore"][-1] is not None else 0.0,
        "atr14": round(atr14_v, 4),
        "atrPct": round(atr_pct, 2),
        "volatilityPct": round(volatility_pct, 2),
        "vwap20": round(vwap_20, 4),
        "priceVsSma50Pct": round(((last_close - sma50_v) / sma50_v * 100.0), 2) if sma50_v else 0.0,
        "priceVsSma200Pct": round(((last_close - sma200_v) / sma200_v * 100.0), 2) if sma200_v else 0.0,
        "distHigh20Pct": round(dist_high_20_pct, 2),
        "distHigh252Pct": round(dist_high_252_pct, 2),
        "distLow252Pct": round(dist_low_252_pct, 2),
        "ret5dPct": round(ret_5d, 2),
        "ret20dPct": round(ret_20d, 2),
        "ret60dPct": round(ret_60d, 2),
        "trendStrength": round(trend_strength, 1),
        "trend": trend_label,
        "momentumScore": round(momentum_score, 1),
        "relativeStrengthBench": round(rs_vs_bench, 2),
        "isBreakout": is_breakout,
        "isBreakdown": is_breakdown,
    }
