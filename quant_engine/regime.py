"""Institutional Market Regime Classification Engine (Causal / Zero Look-Ahead)."""
from __future__ import annotations
import math
from typing import Any, Dict, List, Optional
from .indicators import atr, compute_all_indicators, ema, rsi, sma
from .market_sim import ASSET_UNIVERSE, generate_ohlcv

REGIME_VERSION = "regime_v2.0"

REGIME_LABELS = (
    "STRONG_BULLISH",
    "WEAK_BULLISH",
    "STRONG_BEARISH",
    "WEAK_BEARISH",
    "RANGE_BOUND",
    "HIGH_VOLATILITY",
    "VOLATILITY_COMPRESSION",
    "TRANSITION",
    "RISK_OFF",
    "UNKNOWN",
)

STRATEGY_SUITABILITY: Dict[str, Dict[str, List[str]]] = {
    "STRONG_BULLISH": {
        "suitable": ["momentum", "trend_following", "breakout", "ma_crossover", "relative_strength"],
        "unsuitable": ["mean_reversion"],
    },
    "WEAK_BULLISH": {
        "suitable": ["trend_following", "ma_crossover", "relative_strength", "rsi_strategy"],
        "unsuitable": [],
    },
    "STRONG_BEARISH": {
        "suitable": [],
        "unsuitable": ["momentum", "breakout", "trend_following", "ma_crossover", "relative_strength"],
    },
    "WEAK_BEARISH": {
        "suitable": ["mean_reversion", "rsi_strategy"],
        "unsuitable": ["momentum", "breakout"],
    },
    "RANGE_BOUND": {
        "suitable": ["mean_reversion", "rsi_strategy"],
        "unsuitable": ["trend_following", "ma_crossover"],
    },
    "HIGH_VOLATILITY": {
        "suitable": ["mean_reversion", "breakout"],
        "unsuitable": ["momentum"],
    },
    "VOLATILITY_COMPRESSION": {
        "suitable": ["breakout", "mean_reversion"],
        "unsuitable": [],
    },
    "TRANSITION": {
        "suitable": ["rsi_strategy", "relative_strength"],
        "unsuitable": ["trend_following"],
    },
    "RISK_OFF": {
        "suitable": [],
        "unsuitable": ["momentum", "breakout", "trend_following", "ma_crossover"],
    },
    "UNKNOWN": {
        "suitable": [],
        "unsuitable": ["momentum", "breakout", "trend_following", "mean_reversion", "rsi_strategy", "ma_crossover", "relative_strength"],
    },
}


def compute_adx(bars: List[Dict[str, Any]], period: int = 14) -> Dict[str, float]:
    """Wilder ADX(14) + DI+/DI- strictly from historical bars."""
    n = len(bars)
    if n <= period + 2:
        return {"adx": 18.0, "plusDi": 20.0, "minusDi": 20.0}

    trs: List[float] = []
    plus_dm: List[float] = []
    minus_dm: List[float] = []
    for i in range(1, n):
        h = float(bars[i]["high"])
        l = float(bars[i]["low"])
        ph = float(bars[i - 1]["high"])
        pl = float(bars[i - 1]["low"])
        pc = float(bars[i - 1]["close"])

        tr = max(h - l, abs(h - pc), abs(l - pc))
        up_move = h - ph
        down_move = pl - l
        pdm = up_move if (up_move > down_move and up_move > 0) else 0.0
        mdm = down_move if (down_move > up_move and down_move > 0) else 0.0

        trs.append(tr)
        plus_dm.append(pdm)
        minus_dm.append(mdm)

    if len(trs) < period:
        return {"adx": 18.0, "plusDi": 20.0, "minusDi": 20.0}

    sm_tr = sum(trs[:period])
    sm_pdm = sum(plus_dm[:period])
    sm_mdm = sum(minus_dm[:period])

    dx_list: List[float] = []
    plus_di = 0.0
    minus_di = 0.0
    for i in range(period, len(trs)):
        sm_tr = sm_tr - (sm_tr / period) + trs[i]
        sm_pdm = sm_pdm - (sm_pdm / period) + plus_dm[i]
        sm_mdm = sm_mdm - (sm_mdm / period) + minus_dm[i]
        plus_di = (100.0 * sm_pdm / sm_tr) if sm_tr > 1e-9 else 0.0
        minus_di = (100.0 * sm_mdm / sm_tr) if sm_tr > 1e-9 else 0.0
        denom = plus_di + minus_di
        dx = (100.0 * abs(plus_di - minus_di) / denom) if denom > 1e-9 else 0.0
        dx_list.append(dx)

    if not dx_list:
        return {"adx": 18.0, "plusDi": round(plus_di, 1), "minusDi": round(minus_di, 1)}

    if len(dx_list) <= period:
        adx_val = sum(dx_list) / len(dx_list)
    else:
        adx_val = sum(dx_list[:period]) / period
        for d in dx_list[period:]:
            adx_val = ((adx_val * (period - 1)) + d) / period

    return {"adx": round(adx_val, 2), "plusDi": round(plus_di, 2), "minusDi": round(minus_di, 2)}


def _percentile_rank(series: List[float], current: float) -> float:
    if not series:
        return 50.0
    below = sum(1 for x in series if x <= current)
    return round((below / len(series)) * 100.0, 1)


def classify_regime(
    bars: List[Dict[str, Any]],
    symbol: str = "SPY",
    timeframe: str = "1D",
    benchmark_bars: Optional[List[Dict[str, Any]]] = None,
    breadth_pct: Optional[float] = None,
    vix_proxy: Optional[float] = None,
    is_simulated: bool = True,
) -> Dict[str, Any]:
    """Classify current market regime using ONLY bars up to the latest point (no look-ahead)."""
    if not bars or len(bars) < 35:
        suit = STRATEGY_SUITABILITY["UNKNOWN"]
        return {
            "symbol": symbol,
            "timeframe": timeframe,
            "regime": "UNKNOWN",
            "confidence": 0.0,
            "trendStrength": 0.0,
            "volatilityClass": "NORMAL",
            "riskEnvironment": "CAUTIOUS",
            "riskMultiplier": 0.5,
            "suitableStrategies": suit["suitable"],
            "unsuitableStrategies": suit["unsuitable"],
            "reasons": ["Insufficient bar history (< 35 bars) for regime classification."],
            "metrics": {},
            "version": REGIME_VERSION,
            "timestamp": bars[-1]["timestamp"] if bars else None,
            "isSimulated": is_simulated,
        }

    bench_closes = [float(b["close"]) for b in benchmark_bars] if benchmark_bars else None
    ind = compute_all_indicators(bars, bench_closes)
    adx_info = compute_adx(bars, 14)

    closes = [float(b["close"]) for b in bars]
    atr_arr = atr(bars, 14)
    atr_pct_hist: List[float] = []
    for i in range(len(bars)):
        if atr_arr[i] is not None and closes[i] > 0:
            atr_pct_hist.append((atr_arr[i] / closes[i]) * 100.0)  # type: ignore[operator]

    cur_atr_pct = float(ind.get("atrPct", 2.0))
    atr_percentile = _percentile_rank(atr_pct_hist[-120:], cur_atr_pct) if atr_pct_hist else 50.0

    # Realized 20D volatility
    vol_pct = float(ind.get("volatilityPct", 20.0))
    if vix_proxy is not None:
        effective_vol = max(vol_pct, float(vix_proxy))
    else:
        effective_vol = vol_pct

    if atr_percentile >= 82.0 or effective_vol >= 42.0:
        vol_class = "EXTREME"
    elif atr_percentile >= 68.0 or effective_vol >= 28.0:
        vol_class = "ELEVATED"
    elif atr_percentile <= 22.0:
        vol_class = "COMPRESSED"
    elif atr_percentile <= 38.0:
        vol_class = "LOW"
    else:
        vol_class = "NORMAL"

    last_close = closes[-1]
    sma20 = ind.get("sma20") or last_close
    sma50 = ind.get("sma50") or last_close
    sma200 = ind.get("sma200") or sma50
    ema12 = ind.get("ema12") or last_close
    ema26 = ind.get("ema26") or last_close
    rsi14 = float(ind.get("rsi14", 50.0))
    ret20 = float(ind.get("ret20dPct", 0.0))
    ret5 = float(ind.get("ret5dPct", 0.0))
    rvol = float(ind.get("relativeVolume", 1.0))
    adx_val = adx_info["adx"]
    plus_di = adx_info["plusDi"]
    minus_di = adx_info["minusDi"]
    trend_str = float(ind.get("trendStrength", 50.0))

    reasons: List[str] = []

    # Check RISK_OFF first (broad drawdown + high vol or weak breadth + flight to safety)
    risk_off_triggers = 0
    if last_close < sma200 and ret20 <= -5.0:
        risk_off_triggers += 1
    if vol_class == "EXTREME" and last_close < sma50:
        risk_off_triggers += 1
    if breadth_pct is not None and breadth_pct < 30.0:
        risk_off_triggers += 1
        reasons.append(f"Weak universe breadth ({breadth_pct:.1f}% above SMA50)")

    # Determine Regime deterministically
    if risk_off_triggers >= 2 or (last_close < sma200 and ret20 <= -7.5 and vol_class in ("ELEVATED", "EXTREME")):
        regime = "RISK_OFF"
        risk_env = "RISK_OFF"
        risk_mult = 0.35
        confidence = min(0.95, 0.65 + 0.1 * risk_off_triggers)
        reasons.append(f"Price below SMA200 with {ret20:.1f}% 20D drawdown and {vol_class} volatility")
    elif vol_class == "EXTREME" and adx_val < 28:
        regime = "HIGH_VOLATILITY"
        risk_env = "CAUTIOUS"
        risk_mult = 0.60
        confidence = 0.78
        reasons.append(f"ATR percentile at {atr_percentile:.0f}th pctile (realized vol {vol_pct:.1f}%) without clean directional ADX")
    elif vol_class == "COMPRESSED" and adx_val < 20 and abs(ret20) < 4.5:
        regime = "VOLATILITY_COMPRESSION"
        risk_env = "NEUTRAL"
        risk_mult = 0.90
        confidence = 0.76
        reasons.append(f"ATR compressed to {atr_percentile:.0f}th percentile with ADX {adx_val:.1f} (coiling range)")
    elif last_close > sma20 > sma50 and last_close > sma200 and ema12 > ema26 and adx_val >= 22 and plus_di > minus_di and ret20 > 2.5:
        regime = "STRONG_BULLISH"
        risk_env = "RISK_ON"
        risk_mult = 1.0
        confidence = min(0.95, 0.68 + (adx_val - 22) * 0.01 + (trend_str - 60) * 0.005)
        reasons.append(f"Full MA alignment (Close > SMA20 > SMA50 > SMA200), ADX {adx_val:.1f} (+DI {plus_di:.1f} > -DI {minus_di:.1f})")
    elif last_close < sma20 < sma50 and last_close < sma200 and ema12 < ema26 and adx_val >= 22 and minus_di > plus_di and ret20 < -2.5:
        regime = "STRONG_BEARISH"
        risk_env = "RISK_OFF"
        risk_mult = 0.40
        confidence = min(0.94, 0.68 + (adx_val - 22) * 0.01)
        reasons.append(f"Bearish MA alignment (Close < SMA20 < SMA50 < SMA200), ADX {adx_val:.1f} (-DI {minus_di:.1f} > +DI {plus_di:.1f})")
    elif adx_val < 20 and abs(ret20) <= 3.5 and abs((last_close - sma50) / max(0.01, sma50) * 100.0) <= 3.0:
        regime = "RANGE_BOUND"
        risk_env = "NEUTRAL"
        risk_mult = 0.85
        confidence = 0.75
        reasons.append(f"Low directional trend strength (ADX {adx_val:.1f}) and tight 20D drift ({ret20:+.1f}%)")
    elif (last_close > sma50 and ret5 < -1.5 and ema12 < ema26) or (last_close < sma50 and ret5 > 1.5 and ema12 > ema26):
        regime = "TRANSITION"
        risk_env = "CAUTIOUS"
        risk_mult = 0.65
        confidence = 0.66
        reasons.append(f"Conflicting short/medium momentum (5D {ret5:+.1f}% vs SMA50, EMA12/26 crossover shift)")
    elif last_close >= sma50 or (ema12 > ema26 and trend_str >= 52):
        regime = "WEAK_BULLISH"
        risk_env = "RISK_ON" if vol_class in ("LOW", "NORMAL") else "NEUTRAL"
        risk_mult = 0.85 if vol_class != "ELEVATED" else 0.70
        confidence = 0.72
        reasons.append(f"Constructive trend above SMA50 (strength {trend_str:.0f}/100, RSI {rsi14:.1f})")
    elif last_close < sma50:
        regime = "WEAK_BEARISH"
        risk_env = "CAUTIOUS"
        risk_mult = 0.55
        confidence = 0.70
        reasons.append(f"Trading below SMA50 with soft momentum (20D {ret20:+.1f}%, RSI {rsi14:.1f})")
    else:
        regime = "TRANSITION"
        risk_env = "NEUTRAL"
        risk_mult = 0.70
        confidence = 0.60
        reasons.append("Mixed trend and volatility regime signals.")

    reasons.append(f"ATR(14) {cur_atr_pct:.2f}% ({atr_percentile:.0f}th pctile · {vol_class}), RVOL {rvol:.2f}x")
    suit = STRATEGY_SUITABILITY[regime]

    return {
        "symbol": symbol,
        "timeframe": timeframe,
        "regime": regime,
        "confidence": round(max(0.1, min(0.99, confidence)), 2),
        "trendStrength": round(trend_str, 1),
        "volatilityClass": vol_class,
        "riskEnvironment": risk_env,
        "riskMultiplier": round(risk_mult, 2),
        "suitableStrategies": suit["suitable"],
        "unsuitableStrategies": suit["unsuitable"],
        "reasons": reasons,
        "metrics": {
            "close": round(last_close, 4),
            "adx14": adx_val,
            "plusDi": plus_di,
            "minusDi": minus_di,
            "atrPct": cur_atr_pct,
            "atrPercentile": atr_percentile,
            "realizedVolPct": round(vol_pct, 2),
            "rsi14": round(rsi14, 1),
            "ret5dPct": round(ret5, 2),
            "ret20dPct": round(ret20, 2),
            "rvol": round(rvol, 2),
            "breadthPct": breadth_pct,
        },
        "version": REGIME_VERSION,
        "timestamp": bars[-1]["timestamp"],
        "isSimulated": is_simulated,
    }


def build_regime_overview(
    symbols: Optional[List[str]] = None,
    external_bars: Optional[Dict[str, List[Dict[str, Any]]]] = None,
) -> Dict[str, Any]:
    """Compute multi-asset, multi-timeframe regime intelligence + causal SPY history."""
    ext = external_bars or {}
    targets = symbols or ["SPY", "QQQ", "IWM", "BTC-USD", "ETH-USD", "TLT", "GLD"]

    # Compute universe breadth (% of assets trading above SMA50) causally
    above_50 = 0
    total_checked = 0
    for meta in ASSET_UNIVERSE:
        sym = meta["symbol"]
        b = ext.get(sym) or generate_ohlcv(sym, days=120, timeframe="1D")
        ind = compute_all_indicators(b)
        if ind:
            total_checked += 1
            if ind.get("priceVsSma50Pct", 0.0) > 0:
                above_50 += 1
    breadth_pct = round((above_50 / total_checked) * 100.0, 1) if total_checked > 0 else 50.0

    spy_bars = ext.get("SPY") or generate_ohlcv("SPY", days=260, timeframe="1D")
    assets: List[Dict[str, Any]] = []
    for sym in targets:
        is_ext = sym in ext
        b = ext.get(sym) or generate_ohlcv(sym, days=260, timeframe="1D")
        assets.append(
            classify_regime(
                b,
                symbol=sym,
                timeframe="1D",
                benchmark_bars=spy_bars,
                breadth_pct=breadth_pct if sym in ("SPY", "QQQ", "IWM") else None,
                is_simulated=not is_ext,
            )
        )

    # Multi-timeframe view for primary benchmark SPY
    mtf: List[Dict[str, Any]] = []
    for tf in ("1D", "1H", "15m"):
        b = generate_ohlcv("SPY", days=200, timeframe=tf)
        mtf.append(classify_regime(b, symbol="SPY", timeframe=tf, breadth_pct=breadth_pct, is_simulated=True))

    # Causal rolling regime timeline on SPY (every 5th bar over last 120 bars)
    history: List[Dict[str, Any]] = []
    start_idx = max(60, len(spy_bars) - 120)
    for idx in range(start_idx, len(spy_bars), 5):
        slice_b = spy_bars[: idx + 1]
        r = classify_regime(slice_b, symbol="SPY", timeframe="1D", is_simulated="SPY" not in ext)
        history.append({
            "date": slice_b[-1]["timestamp"],
            "close": slice_b[-1]["close"],
            "regime": r["regime"],
            "confidence": r["confidence"],
            "volatilityClass": r["volatilityClass"],
            "riskMultiplier": r["riskMultiplier"],
        })

    primary = assets[0] if assets else classify_regime(spy_bars, symbol="SPY")
    return {
        "primary": primary,
        "breadthPct": breadth_pct,
        "universeCount": total_checked,
        "assets": assets,
        "multiTimeframe": mtf,
        "history": history,
        "version": REGIME_VERSION,
    }
