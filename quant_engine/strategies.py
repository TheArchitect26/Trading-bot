"""Modular Quantitative Strategy Engine (7 Core Strategies + Custom Parameterized Rules)."""
from __future__ import annotations
from typing import Any, Dict, List, Optional
from .indicators import atr, bollinger_bands, compute_all_indicators, ema, rsi, sma

DEFAULT_STRATEGIES: List[Dict[str, Any]] = [
    {
        "id": "strat_momentum",
        "key": "momentum",
        "name": "Adaptive Momentum",
        "description": "Identifies assets exhibiting strong multi-week price performance supported by expanding relative volume and confirmed moving average trend alignment.",
        "entryConditions": "20D Return >= minReturn20dPct, Relative Volume >= minRvol, Close > SMA(50), RSI between rsiMin and rsiMax.",
        "exitConditions": "Close < SMA(20) or RSI > 80 or Stop-Loss / Take-Profit triggered.",
        "indicators": ["SMA 20", "SMA 50", "RSI 14", "Relative Volume", "20D Return"],
        "timeframe": "1D",
        "parameters": {
            "minReturn20dPct": 4.0,
            "minRvol": 1.15,
            "rsiMin": 50,
            "rsiMax": 74,
            "stopLossPct": 3.5,
            "takeProfitPct": 9.0,
            "atrStopMult": 2.0,
        },
        "riskRules": {
            "requireTrendConfirmation": True,
            "maxVolatilityPct": 85.0,
            "minLiquidityVol": 500000,
        },
        "enabled": True,
        "version": 1,
    },
    {
        "id": "strat_trend",
        "key": "trend_following",
        "name": "Dual-EMA Trend Following",
        "description": "Captures sustained directional trends using fast and slow exponential moving averages filtered by long-term 200-bar trend regime.",
        "entryConditions": "EMA(fast) > EMA(slow), Close > SMA(200), Trend Strength >= minTrendStrength.",
        "exitConditions": "EMA(fast) crosses below EMA(slow) or Close < EMA(slow).",
        "indicators": ["EMA 12", "EMA 26", "SMA 200", "Trend Strength"],
        "timeframe": "1D",
        "parameters": {
            "fastPeriod": 12,
            "slowPeriod": 26,
            "minTrendStrength": 58,
            "stopLossPct": 4.0,
            "takeProfitPct": 12.0,
            "atrStopMult": 2.5,
        },
        "riskRules": {
            "requireTrendConfirmation": True,
            "maxVolatilityPct": 80.0,
        },
        "enabled": True,
        "version": 1,
    },
    {
        "id": "strat_breakout",
        "key": "breakout",
        "name": "Volatility Range Breakout",
        "description": "Detects assets breaking above N-bar resistance channels or consolidation zones with confirming volume expansion.",
        "entryConditions": "Close > N-bar High, Relative Volume >= minRvol, Close > SMA(50).",
        "exitConditions": "Close drops back below breakout threshold or Stop-Loss / Take-Profit triggered.",
        "indicators": ["20-Bar High Channel", "Relative Volume", "ATR 14", "SMA 50"],
        "timeframe": "1D",
        "parameters": {
            "lookbackBars": 20,
            "minRvol": 1.25,
            "stopLossPct": 3.0,
            "takeProfitPct": 10.0,
            "atrStopMult": 2.0,
        },
        "riskRules": {
            "requireVolumeConfirmation": True,
            "maxVolatilityPct": 90.0,
        },
        "enabled": True,
        "version": 1,
    },
    {
        "id": "strat_mean_reversion",
        "key": "mean_reversion",
        "name": "Bollinger Mean Reversion",
        "description": "Identifies statistically oversold pullbacks deviating below historical Bollinger averages while longer-term structure remains intact.",
        "entryConditions": "Bollinger Z-Score <= zScoreEntry, RSI <= rsiOversold, Close > SMA(200) * 0.92.",
        "exitConditions": "Price reverts to Bollinger Middle Band (SMA 20) or RSI >= rsiExit.",
        "indicators": ["Bollinger Bands (20, 2)", "Z-Score", "RSI 14", "SMA 200"],
        "timeframe": "1D",
        "parameters": {
            "bbPeriod": 20,
            "zScoreEntry": -1.65,
            "rsiOversold": 36,
            "rsiExit": 58,
            "stopLossPct": 3.5,
            "takeProfitPct": 6.5,
            "atrStopMult": 1.8,
        },
        "riskRules": {
            "noAveragingDown": True,
            "maxVolatilityPct": 75.0,
        },
        "enabled": False,
        "version": 1,
    },
    {
        "id": "strat_rsi",
        "key": "rsi_strategy",
        "name": "Filtered RSI Regime",
        "description": "Uses configurable RSI oversold/overbought thresholds gated by a 50-bar moving average trend filter to avoid catching falling knives.",
        "entryConditions": "RSI(period) <= oversold and Close > SMA(trendFilterPeriod).",
        "exitConditions": "RSI(period) >= overbought or Stop-Loss / Take-Profit triggered.",
        "indicators": ["RSI", "SMA Trend Filter", "ATR 14"],
        "timeframe": "1D",
        "parameters": {
            "rsiPeriod": 14,
            "oversold": 38,
            "overbought": 72,
            "trendFilterPeriod": 50,
            "stopLossPct": 3.5,
            "takeProfitPct": 8.0,
            "atrStopMult": 2.0,
        },
        "riskRules": {
            "requireTrendFilter": True,
        },
        "enabled": False,
        "version": 1,
    },
    {
        "id": "strat_ma_cross",
        "key": "ma_crossover",
        "name": "Configurable MA Crossover",
        "description": "Classic systematic crossover between configurable Fast and Slow moving averages with MACD momentum confirmation.",
        "entryConditions": "Fast MA > Slow MA (with recent bullish cross or spread expansion) and MACD Histogram > 0.",
        "exitConditions": "Fast MA crosses below Slow MA or Stop-Loss / Take-Profit triggered.",
        "indicators": ["Fast SMA/EMA", "Slow SMA/EMA", "MACD Histogram"],
        "timeframe": "1D",
        "parameters": {
            "fastPeriod": 10,
            "slowPeriod": 30,
            "maType": "EMA",
            "stopLossPct": 4.0,
            "takeProfitPct": 10.0,
            "atrStopMult": 2.2,
        },
        "riskRules": {
            "requireMacdConfirm": True,
        },
        "enabled": True,
        "version": 1,
    },
    {
        "id": "strat_rel_strength",
        "key": "relative_strength",
        "name": "Benchmark Relative Strength",
        "description": "Ranks and trades leaders demonstrating persistent excess alpha relative to the SPY benchmark with positive trend momentum.",
        "entryConditions": "20D Excess Return vs SPY >= minExcessReturnPct, Trend Strength >= 55, Close > SMA(50).",
        "exitConditions": "Relative Strength vs SPY turns negative or Close < SMA(20).",
        "indicators": ["20D Relative Strength vs SPY", "SMA 20", "SMA 50", "Trend Strength"],
        "timeframe": "1D",
        "parameters": {
            "minExcessReturnPct": 3.5,
            "minTrendStrength": 55,
            "stopLossPct": 3.5,
            "takeProfitPct": 11.0,
            "atrStopMult": 2.0,
        },
        "riskRules": {
            "benchmark": "SPY",
        },
        "enabled": True,
        "version": 1,
    },
]


def evaluate_strategy_on_bars(
    strategy: Dict[str, Any],
    bars: List[Dict[str, Any]],
    benchmark_bars: Optional[List[Dict[str, Any]]] = None,
    has_open_position: bool = False,
    precomputed_ind: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Evaluate a strategy purely on the provided historical bars slice (no look-ahead)."""
    if len(bars) < 35:
        return {
            "action": "HOLD",
            "confidence": 0.0,
            "reason": "Insufficient historical bars for reliable indicator calculation.",
            "stopLoss": None,
            "takeProfit": None,
        }

    key = strategy.get("key", "momentum")
    params = strategy.get("parameters", {})
    closes = [float(b["close"]) for b in bars]
    highs = [float(b["high"]) for b in bars]
    last_close = closes[-1]

    if precomputed_ind is not None:
        ind = precomputed_ind
    else:
        bench_closes = [float(b["close"]) for b in benchmark_bars] if benchmark_bars else None
        ind = compute_all_indicators(bars, bench_closes)
    atr_val = float(ind.get("atr14") or (last_close * 0.02))

    sl_pct = float(params.get("stopLossPct", 3.5)) / 100.0
    tp_pct = float(params.get("takeProfitPct", 9.0)) / 100.0
    atr_mult = float(params.get("atrStopMult", 2.0))
    # Conservative stop-loss: tighter of fixed % or ATR-based stop, bounded >= 1%
    stop_dist = max(last_close * 0.01, min(last_close * sl_pct, atr_val * atr_mult))
    stop_loss = round(last_close - stop_dist, 4)
    take_profit = round(last_close * (1.0 + tp_pct), 4)

    action = "HOLD"
    confidence = 0.0
    reason = "Conditions not met."

    if key == "momentum":
        min_ret20 = float(params.get("minReturn20dPct", 4.0))
        min_rvol = float(params.get("minRvol", 1.15))
        rsi_min = float(params.get("rsiMin", 50))
        rsi_max = float(params.get("rsiMax", 74))

        ret20 = ind["ret20dPct"]
        rvol = ind["relativeVolume"]
        rsi14 = ind["rsi14"]
        sma20 = ind["sma20"] or last_close
        sma50 = ind["sma50"] or last_close

        if has_open_position:
            if last_close < sma20 or rsi14 > 80:
                action = "SELL"
                confidence = 0.78
                reason = f"Momentum exit: price ({last_close:.2f}) fell below SMA20 ({sma20:.2f}) or RSI overbought ({rsi14:.1f})."
        else:
            if ret20 >= min_ret20 and rvol >= min_rvol and last_close > sma50 and rsi_min <= rsi14 <= rsi_max:
                action = "BUY"
                confidence = min(0.95, 0.58 + (ret20 - min_ret20) * 0.02 + (rvol - 1.0) * 0.12)
                reason = f"Momentum entry: 20D return +{ret20:.1f}%, RVOL {rvol:.2f}x, RSI {rsi14:.1f} above SMA50."

    elif key == "trend_following":
        fast_p = int(params.get("fastPeriod", 12))
        slow_p = int(params.get("slowPeriod", 26))
        min_ts = float(params.get("minTrendStrength", 58))
        e_fast = ema(closes, fast_p)[-1]
        e_slow = ema(closes, slow_p)[-1]
        sma200 = ind["sma200"] or (ind["sma50"] or last_close)
        ts = ind["trendStrength"]

        if e_fast is not None and e_slow is not None:
            if has_open_position:
                if e_fast < e_slow or last_close < e_slow:
                    action = "SELL"
                    confidence = 0.76
                    reason = f"Trend exit: EMA({fast_p}) {e_fast:.2f} weakened below EMA({slow_p}) {e_slow:.2f}."
            else:
                if e_fast > e_slow and last_close > sma200 and ts >= min_ts:
                    action = "BUY"
                    confidence = min(0.92, 0.55 + (ts - min_ts) * 0.01)
                    reason = f"Trend entry: EMA({fast_p}) > EMA({slow_p}), price above SMA200, strength {ts:.0f}/100."

    elif key == "breakout":
        lb = int(params.get("lookbackBars", 20))
        min_rvol = float(params.get("minRvol", 1.25))
        prior_high = max(highs[-(lb + 1) : -1]) if len(highs) > lb else max(highs[:-1])
        sma50 = ind["sma50"] or last_close
        rvol = ind["relativeVolume"]

        if has_open_position:
            if last_close < (ind["sma20"] or last_close * 0.96):
                action = "SELL"
                confidence = 0.74
                reason = f"Breakout exit: failed to hold SMA20 support ({ind['sma20']})."
        else:
            if last_close > prior_high and rvol >= min_rvol and last_close >= sma50:
                action = "BUY"
                confidence = min(0.94, 0.62 + (rvol - 1.0) * 0.15)
                reason = f"Breakout entry: closed at {last_close:.2f} above {lb}-bar resistance {prior_high:.2f} on {rvol:.2f}x volume."

    elif key == "mean_reversion":
        bb_p = int(params.get("bbPeriod", 20))
        z_entry = float(params.get("zScoreEntry", -1.65))
        rsi_os = float(params.get("rsiOversold", 36))
        rsi_ex = float(params.get("rsiExit", 58))
        bb = bollinger_bands(closes, bb_p, 2.0)
        z = bb["zscore"][-1] or 0.0
        mid = bb["middle"][-1] or last_close
        rsi14 = ind["rsi14"]
        sma200 = ind["sma200"] or (ind["sma50"] or last_close)

        if has_open_position:
            if last_close >= mid or rsi14 >= rsi_ex:
                action = "SELL"
                confidence = 0.80
                reason = f"Mean reversion target reached: price {last_close:.2f} reverted to BB middle {mid:.2f} (RSI {rsi14:.1f})."
        else:
            if z <= z_entry and rsi14 <= rsi_os and last_close >= sma200 * 0.90:
                action = "BUY"
                confidence = min(0.90, 0.60 + abs(z - z_entry) * 0.15)
                reason = f"Mean reversion entry: Z-Score {z:.2f} <= {z_entry}, oversold RSI {rsi14:.1f}."

    elif key == "rsi_strategy":
        r_p = int(params.get("rsiPeriod", 14))
        os_lvl = float(params.get("oversold", 38))
        ob_lvl = float(params.get("overbought", 72))
        tf_p = int(params.get("trendFilterPeriod", 50))
        r_val = rsi(closes, r_p)[-1] or 50.0
        tf_ma = sma(closes, tf_p)[-1] or last_close

        if has_open_position:
            if r_val >= ob_lvl:
                action = "SELL"
                confidence = 0.77
                reason = f"RSI exit: RSI({r_p}) reached overbought threshold ({r_val:.1f} >= {ob_lvl})."
        else:
            if r_val <= os_lvl and last_close > tf_ma:
                action = "BUY"
                confidence = min(0.88, 0.58 + (os_lvl - r_val) * 0.02)
                reason = f"RSI entry: RSI({r_p}) oversold at {r_val:.1f} while holding above SMA({tf_p})."

    elif key == "ma_crossover":
        fast_p = int(params.get("fastPeriod", 10))
        slow_p = int(params.get("slowPeriod", 30))
        ma_type = str(params.get("maType", "EMA")).upper()
        fn = ema if ma_type == "EMA" else sma
        f_arr = fn(closes, fast_p)
        s_arr = fn(closes, slow_p)
        if len(f_arr) >= 2 and f_arr[-1] is not None and s_arr[-1] is not None and f_arr[-2] is not None and s_arr[-2] is not None:
            spread_now = f_arr[-1] - s_arr[-1]
            spread_prev = f_arr[-2] - s_arr[-2]
            if has_open_position:
                if spread_now < 0:
                    action = "SELL"
                    confidence = 0.79
                    reason = f"MA Crossover exit: {ma_type}({fast_p}) crossed below {ma_type}({slow_p})."
            else:
                if spread_now > 0 and (spread_prev <= 0 or (ind["macdHistogram"] > 0 and spread_now > spread_prev)):
                    action = "BUY"
                    confidence = 0.72
                    reason = f"MA Crossover entry: {ma_type}({fast_p}) > {ma_type}({slow_p}) with positive MACD histogram."

    elif key == "relative_strength":
        min_ex = float(params.get("minExcessReturnPct", 3.5))
        min_ts = float(params.get("minTrendStrength", 55))
        rs = ind["relativeStrengthBench"]
        ts = ind["trendStrength"]
        sma50 = ind["sma50"] or last_close
        sma20 = ind["sma20"] or last_close

        if has_open_position:
            if rs < -1.0 or last_close < sma20:
                action = "SELL"
                confidence = 0.75
                reason = f"Relative strength exit: excess return vs SPY dropped to {rs:.1f}%."
        else:
            if rs >= min_ex and ts >= min_ts and last_close > sma50:
                action = "BUY"
                confidence = min(0.92, 0.60 + (rs - min_ex) * 0.025)
                reason = f"Relative strength entry: +{rs:.1f}% vs SPY (20D), trend strength {ts:.0f}/100."

    else:
        # Generic custom strategy handler using indicator parameters
        rsi_max = float(params.get("rsiMax", 70))
        rsi_min = float(params.get("rsiMin", 35))
        min_mom = float(params.get("minMomentum", 55))
        if has_open_position and ind["rsi14"] > rsi_max + 8:
            action = "SELL"
            confidence = 0.72
            reason = f"Custom exit: RSI {ind['rsi14']:.1f} exceeded ceiling."
        elif not has_open_position and rsi_min <= ind["rsi14"] <= rsi_max and ind["momentumScore"] >= min_mom:
            action = "BUY"
            confidence = 0.68
            reason = f"Custom rule entry: Momentum {ind['momentumScore']:.0f}, RSI {ind['rsi14']:.1f}."

    return {
        "action": action,
        "confidence": round(confidence, 2),
        "reason": reason,
        "price": round(last_close, 4),
        "stopLoss": stop_loss if action == "BUY" else None,
        "takeProfit": take_profit if action == "BUY" else None,
        "indicators": {
            "rsi14": ind["rsi14"],
            "sma20": ind["sma20"],
            "sma50": ind["sma50"],
            "macdHistogram": ind["macdHistogram"],
            "relativeVolume": ind["relativeVolume"],
            "trendStrength": ind["trendStrength"],
            "atr14": ind["atr14"],
        },
    }
