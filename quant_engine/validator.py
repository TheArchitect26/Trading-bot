"""Institutional Strategy Validation Center: Walk-Forward, OOS, Deflated Sharpe, Baselines & Robustness Engine."""
from __future__ import annotations
import copy
import math
import random
from typing import Any, Dict, List, Optional, Tuple
from .backtester import compute_realistic_fill_costs, get_annualization_factor
from .market_sim import generate_ohlcv
from .strategies import DEFAULT_STRATEGIES, evaluate_strategy_on_bars
from .regime import classify_regime


def _norm_cdf(z: float) -> float:
    return 0.5 * (1.0 + math.erf(z / math.sqrt(2.0)))


def _norm_ppf(p: float) -> float:
    """Acklam's inverse standard normal CDF approximation (accurate to ~1e-9)."""
    clipped = min(1.0 - 1e-12, max(1e-12, float(p)))
    a = [
        -3.969683028665376e01,
        2.209460984245205e02,
        -2.759285104469687e02,
        1.383577518672690e02,
        -3.066479806614716e01,
        2.506628277459239e00,
    ]
    b = [
        -5.447609879822406e01,
        1.615858368580409e02,
        -1.556989798598866e02,
        6.680131188771972e01,
        -1.328068155288572e01,
    ]
    c = [
        -7.784894002430293e-03,
        -3.223964580411365e-01,
        -2.400758277161838e00,
        -2.549732539343734e00,
        4.374664141464968e00,
        2.938163982698783e00,
    ]
    d = [
        7.784695709041462e-03,
        3.224671290700398e-01,
        2.445134137142996e00,
        3.754408661907416e00,
    ]
    plow = 0.02425
    phigh = 1.0 - plow
    if clipped < plow:
        q = math.sqrt(-2.0 * math.log(clipped))
        return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / (
            ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0)
        )
    if clipped > phigh:
        q = math.sqrt(-2.0 * math.log(1.0 - clipped))
        return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / (
            ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0)
        )
    q = clipped - 0.5
    r = q * q
    return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (
        (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1.0)
    )


def compute_deflated_sharpe(
    daily_returns: List[float],
    num_trials: int = 1,
    dsr_threshold: float = 0.95,
    trial_sharpe_std: Optional[float] = None,
) -> Dict[str, Any]:
    """Bailey & Lopez de Prado Deflated Sharpe Ratio adjusting for selection bias across N trials."""
    n = len(daily_returns)
    trials = max(1, int(num_trials))
    if n < 5:
        return {
            "deflatedSharpe": 0.0,
            "perBarSharpe": 0.0,
            "benchmarkSr0": 0.0,
            "skewness": 0.0,
            "kurtosis": 3.0,
            "numTrials": trials,
            "threshold": dsr_threshold,
            "passed": False,
        }

    mean_r = sum(daily_returns) / n
    var_r = sum((r - mean_r) ** 2 for r in daily_returns) / max(1, n - 1)
    std_r = math.sqrt(max(0.0, var_r))
    if std_r <= 1e-12:
        return {
            "deflatedSharpe": 0.0,
            "perBarSharpe": 0.0,
            "benchmarkSr0": 0.0,
            "skewness": 0.0,
            "kurtosis": 3.0,
            "numTrials": trials,
            "threshold": dsr_threshold,
            "passed": False,
        }

    sr_per_bar = mean_r / std_r
    m3 = sum((r - mean_r) ** 3 for r in daily_returns) / n
    m4 = sum((r - mean_r) ** 4 for r in daily_returns) / n
    skew = max(-5.0, min(5.0, m3 / (std_r ** 3)))
    kurt = max(1.0, min(30.0, m4 / (std_r ** 4)))

    euler_gamma = 0.5772156649015329
    if trials > 1:
        z1 = _norm_ppf(1.0 - 1.0 / trials)
        z2 = _norm_ppf(1.0 - 1.0 / (trials * math.e))
        expected_max_z = (1.0 - euler_gamma) * z1 + euler_gamma * z2
        sr_scale = float(trial_sharpe_std) if trial_sharpe_std is not None else (1.0 / math.sqrt(max(2, n - 1)))
        sr0 = sr_scale * expected_max_z
    else:
        sr0 = 0.0

    # Non-normal standard error of Sharpe ratio estimator
    denom_inner = max(1e-6, 1.0 - skew * sr_per_bar + ((kurt - 1.0) / 4.0) * (sr_per_bar ** 2))
    se_sr = math.sqrt(denom_inner / max(2, n - 1))
    z_stat = (sr_per_bar - sr0) / max(1e-9, se_sr)
    dsr = round(_norm_cdf(z_stat), 4)

    return {
        "deflatedSharpe": dsr,
        "perBarSharpe": round(sr_per_bar, 4),
        "benchmarkSr0": round(sr0, 4),
        "skewness": round(skew, 3),
        "kurtosis": round(kurt, 3),
        "numTrials": trials,
        "threshold": dsr_threshold,
        "passed": dsr >= dsr_threshold,
    }


def is_bar_simulated(bar: Dict[str, Any]) -> bool:
    if not isinstance(bar, dict):
        return True
    if bool(bar.get("isSimulated", False)):
        return True
    src = str(bar.get("source", "")).strip().lower()
    return src == "demo_sim"


def validate_real_external_bars(
    external_bars: Optional[Dict[str, List[Dict[str, Any]]]],
    symbols: List[str],
    min_bars: int = 250,
    top_level_simulated: bool = False,
) -> Tuple[bool, str, str]:
    """Verify externalBars contains only non-simulated bars and meets minimum real bar depth."""
    if top_level_simulated:
        return (False, "REJECTED_SIMULATED_DATA", "Training paused: no live data (simulated feed flagged).")
    if not isinstance(external_bars, dict) or len(external_bars) == 0:
        return (False, "PAUSED_NO_LIVE_DATA", "Training paused: no live data (externalBars empty).")

    required = list(dict.fromkeys(["SPY", *symbols]))
    for sym in required:
        bars = external_bars.get(sym)
        if not isinstance(bars, list) or len(bars) == 0:
            return (False, "PAUSED_NO_LIVE_DATA", f"Training paused: no live data (missing real bars for {sym}).")
        for b in bars:
            if is_bar_simulated(b):
                return (
                    False,
                    "REJECTED_SIMULATED_DATA",
                    f"Training paused: no live data (simulated/demo_sim bar detected for {sym}).",
                )
        if len(bars) < min_bars:
            return (
                False,
                "PAUSED_NO_LIVE_DATA",
                f"Training paused: no live data ({sym} has {len(bars)}/{min_bars} real bars required).",
            )
    return (True, "OK", "Live real bars verified.")


def _simulate_slice(
    strategy: Dict[str, Any],
    bars_by_sym: Dict[str, List[Dict[str, Any]]],
    bench_bars: List[Dict[str, Any]],
    start_idx: int,
    end_idx: int,
    initial_capital: float = 100000.0,
    fee_bps: float = 5.0,
    slippage_bps: float = 5.0,
    spread_override_bps: Optional[float] = None,
    max_participation_pct: float = 0.05,
    signal_cache: Optional[Dict[str, Dict[int, Dict[bool, Dict[str, Any]]]]] = None,
    regime_cache: Optional[Dict[int, str]] = None,
    ind_cache: Optional[Dict[str, Dict[int, Dict[str, Any]]]] = None,
) -> Dict[str, Any]:
    """Execute strict causal simulation over [start_idx, end_idx) with realistic spread, volume slippage & partial fills."""
    symbols = list(bars_by_sym.keys())
    annualization_days = get_annualization_factor(symbols)
    params = strategy.get("parameters", {})
    sl_pct = float(params.get("stopLossPct", 3.5)) / 100.0
    tp_pct = float(params.get("takeProfitPct", 9.0)) / 100.0
    pos_size_pct = min(0.25, 1.0 / max(1, len(symbols)))

    cash = initial_capital
    positions: Dict[str, Dict[str, Any]] = {}
    pending_entries: Dict[str, bool] = {}
    pending_exits: Dict[str, str] = {}
    trades: List[Dict[str, Any]] = []
    daily_rets: List[float] = []
    prev_eq = initial_capital
    peak_eq = initial_capital
    max_dd = 0.0
    partial_fills = 0
    total_friction_dollars = 0.0

    for t in range(start_idx, end_idx):
        # 1. Execute queued exits at bar t OPEN
        for sym in list(pending_exits.keys()):
            if sym in positions:
                pos = positions.pop(sym)
                b_t = bars_by_sym[sym][t]
                open_p = float(b_t["open"])
                vol_t = float(b_t.get("volume", 2_500_000))
                _, fill_p, h_sp, slip_eff, is_p = compute_realistic_fill_costs(
                    sym, "SELL", pos["qty"], open_p, vol_t, slippage_bps, spread_override_bps, max_participation_pct
                )
                if is_p:
                    partial_fills += 1
                gross = pos["qty"] * fill_p
                fee = gross * (fee_bps / 10000.0)
                total_friction_dollars += fee + pos["qty"] * open_p * ((h_sp + slip_eff) / 10000.0)
                net = gross - fee
                cash += net
                pnl = net - pos["costBasis"]
                trades.append({"symbol": sym, "pnl": round(pnl, 2), "regime": pos.get("regime", "UNKNOWN")})
            pending_exits.pop(sym, None)

        # 2. Execute queued entries at bar t OPEN
        for sym in list(pending_entries.keys()):
            if sym not in positions:
                b_t = bars_by_sym[sym][t]
                open_p = float(b_t["open"])
                vol_t = float(b_t.get("volume", 2_500_000))
                mkt_val = sum(p["qty"] * float(bars_by_sym[s][t]["open"]) for s, p in positions.items())
                alloc = min(cash * 0.95, (cash + mkt_val) * pos_size_pct)
                if alloc > open_p and alloc > 100.0:
                    req_qty = (alloc * (1.0 - fee_bps / 10000.0)) / max(0.01, open_p)
                    req_qty = round(req_qty, 4) if "-USD" in sym else float(int(req_qty))
                    if req_qty > 0:
                        qty, fill_p, h_sp, slip_eff, is_p = compute_realistic_fill_costs(
                            sym, "BUY", req_qty, open_p, vol_t, slippage_bps, spread_override_bps, max_participation_pct
                        )
                        if is_p:
                            partial_fills += 1
                        if qty > 0:
                            gross = qty * fill_p
                            fee = gross * (fee_bps / 10000.0)
                            cost = gross + fee
                            if cost <= cash:
                                cash -= cost
                                total_friction_dollars += fee + qty * open_p * ((h_sp + slip_eff) / 10000.0)
                                if regime_cache is not None and t in regime_cache:
                                    reg = regime_cache[t]
                                else:
                                    reg = classify_regime(bench_bars[: t + 1], symbol="SPY")["regime"] if t >= 35 else "UNKNOWN"
                                positions[sym] = {
                                    "qty": qty,
                                    "costBasis": cost,
                                    "stopLoss": fill_p * (1.0 - sl_pct),
                                    "takeProfit": fill_p * (1.0 + tp_pct),
                                    "regime": reg,
                                }
            pending_entries.pop(sym, None)

        # 3. Intra-bar stops
        for sym in list(positions.keys()):
            pos = positions[sym]
            b = bars_by_sym[sym][t]
            b_low = float(b["low"])
            b_high = float(b["high"])
            vol_t = float(b.get("volume", 2_500_000))
            exit_ref: Optional[float] = None
            if b_low <= pos["stopLoss"]:
                exit_ref = min(float(b["open"]), pos["stopLoss"])
            elif b_high >= pos["takeProfit"]:
                exit_ref = max(float(b["open"]), pos["takeProfit"])
            if exit_ref is not None:
                positions.pop(sym)
                _, exit_p, h_sp, slip_eff, _ = compute_realistic_fill_costs(
                    sym, "SELL", pos["qty"], exit_ref, vol_t, slippage_bps, spread_override_bps, max_participation_pct
                )
                gross = pos["qty"] * exit_p
                fee = gross * (fee_bps / 10000.0)
                total_friction_dollars += fee + pos["qty"] * exit_ref * ((h_sp + slip_eff) / 10000.0)
                net = gross - fee
                cash += net
                trades.append({"symbol": sym, "pnl": round(net - pos["costBasis"], 2), "regime": pos.get("regime", "UNKNOWN")})

        # 4. Signals at close t strictly using [0 : t+1]
        if t < end_idx - 1:
            for sym in symbols:
                has_pos = sym in positions
                if signal_cache is not None and sym in signal_cache and t in signal_cache[sym]:
                    sig = signal_cache[sym][t][has_pos]
                else:
                    pre_ind = ind_cache[sym][t] if (ind_cache is not None and sym in ind_cache and t in ind_cache[sym]) else None
                    sig = evaluate_strategy_on_bars(
                        strategy,
                        bars_by_sym[sym][: t + 1],
                        bench_bars[: t + 1],
                        has_open_position=has_pos,
                        precomputed_ind=pre_ind,
                    )
                if has_pos and sig["action"] == "SELL":
                    pending_exits[sym] = sig["reason"]
                elif not has_pos and sig["action"] == "BUY":
                    pending_entries[sym] = True

        # 5. Mark equity
        mkt_val = sum(p["qty"] * float(bars_by_sym[s][t]["close"]) for s, p in positions.items())
        eq = cash + mkt_val
        peak_eq = max(peak_eq, eq)
        dd = ((peak_eq - eq) / peak_eq * 100.0) if peak_eq > 0 else 0.0
        max_dd = max(max_dd, dd)
        daily_rets.append((eq - prev_eq) / prev_eq if prev_eq > 0 else 0.0)
        prev_eq = eq

    # Close remaining open positions at end of slice
    last_t = end_idx - 1
    for sym, pos in list(positions.items()):
        b_last = bars_by_sym[sym][last_t]
        cp = float(b_last["close"])
        vol_last = float(b_last.get("volume", 2_500_000))
        _, exit_p, h_sp, slip_eff, _ = compute_realistic_fill_costs(
            sym, "SELL", pos["qty"], cp, vol_last, slippage_bps, spread_override_bps, max_participation_pct
        )
        gross = pos["qty"] * exit_p
        fee = gross * (fee_bps / 10000.0)
        total_friction_dollars += fee + pos["qty"] * cp * ((h_sp + slip_eff) / 10000.0)
        net = gross - fee
        cash += net
        trades.append({"symbol": sym, "pnl": round(net - pos["costBasis"], 2), "regime": pos.get("regime", "UNKNOWN")})

    final_eq = cash if positions else prev_eq
    total_ret_pct = ((final_eq - initial_capital) / initial_capital) * 100.0
    n_r = len(daily_rets)
    if n_r >= 2:
        mr = sum(daily_rets) / n_r
        sr = math.sqrt(sum((r - mr) ** 2 for r in daily_rets) / (n_r - 1))
        sharpe = (mr / sr * math.sqrt(annualization_days)) if sr > 1e-9 else 0.0
    else:
        sharpe = 0.0

    wins = [tr for tr in trades if tr["pnl"] > 0]
    losses = [tr for tr in trades if tr["pnl"] <= 0]
    gp = sum(tr["pnl"] for tr in wins)
    gl = abs(sum(tr["pnl"] for tr in losses))
    pf = (gp / gl) if gl > 1e-9 else (round(gp, 2) if gp > 0 else 0.0)
    win_rate = (len(wins) / len(trades) * 100.0) if trades else 0.0
    expectancy = (sum(tr["pnl"] for tr in trades) / len(trades)) if trades else 0.0

    bench_start = float(bench_bars[start_idx]["close"])
    bench_end = float(bench_bars[last_t]["close"])
    bench_ret = ((bench_end - bench_start) / bench_start * 100.0) if bench_start > 0 else 0.0

    return {
        "returnPct": round(total_ret_pct, 2),
        "benchmarkReturnPct": round(bench_ret, 2),
        "sharpeRatio": round(sharpe, 2),
        "maxDrawdownPct": round(max_dd, 2),
        "profitFactor": round(pf, 2),
        "winRatePct": round(win_rate, 1),
        "expectancyDollars": round(expectancy, 2),
        "numTrades": len(trades),
        "partialFillsCount": partial_fills,
        "totalFrictionDollars": round(total_friction_dollars, 2),
        "annualizationDays": annualization_days,
        "dailyReturns": daily_rets,
        "trades": trades,
    }


def _simulate_buy_and_hold_spy(
    bench_bars: List[Dict[str, Any]],
    start_idx: int,
    end_idx: int,
    initial_capital: float = 100000.0,
    fee_bps: float = 5.0,
    slippage_bps: float = 5.0,
) -> Dict[str, Any]:
    """Simulate net-of-cost SPY buy-and-hold baseline over [start_idx, end_idx)."""
    b0 = bench_bars[start_idx]
    b1 = bench_bars[end_idx - 1]
    entry_open = float(b0["open"])
    vol0 = float(b0.get("volume", 50_000_000))
    req_qty = (initial_capital * (1.0 - fee_bps / 10000.0)) / max(0.01, entry_open)
    qty, entry_p, _, _, _ = compute_realistic_fill_costs("SPY", "BUY", req_qty, entry_open, vol0, slippage_bps)
    cost = qty * entry_p * (1.0 + fee_bps / 10000.0)
    cash_left = initial_capital - cost

    exit_close = float(b1["close"])
    vol1 = float(b1.get("volume", 50_000_000))
    _, exit_p, _, _, _ = compute_realistic_fill_costs("SPY", "SELL", qty, exit_close, vol1, slippage_bps)
    net_exit = qty * exit_p * (1.0 - fee_bps / 10000.0)
    final_eq = cash_left + net_exit
    ret_pct = ((final_eq - initial_capital) / initial_capital) * 100.0
    return {
        "name": "Buy & Hold SPY (Net of Costs)",
        "returnPct": round(ret_pct, 2),
        "finalEquity": round(final_eq, 2),
    }


def _simulate_random_entry_baseline(
    bars_by_sym: Dict[str, List[Dict[str, Any]]],
    start_idx: int,
    end_idx: int,
    sl_pct: float,
    tp_pct: float,
    target_trades: int,
    initial_capital: float = 100000.0,
    fee_bps: float = 5.0,
    slippage_bps: float = 5.0,
    seed: str = "random_baseline",
) -> Dict[str, Any]:
    """Simulate a deterministic seeded random-entry baseline at matched trade frequency net of costs."""
    symbols = list(bars_by_sym.keys())
    span = max(2, end_idx - start_idx - 1)
    prob = min(0.45, max(0.03, max(1, target_trades) / max(1, span * len(symbols))))
    rng = random.Random(f"{seed}:{start_idx}:{end_idx}:{','.join(symbols)}")

    cash = initial_capital
    positions: Dict[str, Dict[str, Any]] = {}
    trades = 0
    pos_size_pct = min(0.25, 1.0 / max(1, len(symbols)))

    for t in range(start_idx, end_idx):
        for sym in list(positions.keys()):
            pos = positions[sym]
            b = bars_by_sym[sym][t]
            b_low = float(b["low"])
            b_high = float(b["high"])
            vol_t = float(b.get("volume", 2_500_000))
            exit_ref: Optional[float] = None
            if b_low <= pos["sl"]:
                exit_ref = min(float(b["open"]), pos["sl"])
            elif b_high >= pos["tp"]:
                exit_ref = max(float(b["open"]), pos["tp"])
            elif t - pos["entryIdx"] >= 10:
                exit_ref = float(b["close"])
            if exit_ref is not None:
                positions.pop(sym)
                _, exit_p, _, _, _ = compute_realistic_fill_costs(sym, "SELL", pos["qty"], exit_ref, vol_t, slippage_bps)
                cash += pos["qty"] * exit_p * (1.0 - fee_bps / 10000.0)
                trades += 1

        if t < end_idx - 1:
            for sym in symbols:
                if sym not in positions and rng.random() < prob:
                    b = bars_by_sym[sym][t]
                    open_p = float(b["open"])
                    vol_t = float(b.get("volume", 2_500_000))
                    mkt_val = sum(p["qty"] * float(bars_by_sym[s][t]["close"]) for s, p in positions.items())
                    alloc = min(cash * 0.95, (cash + mkt_val) * pos_size_pct)
                    if alloc > open_p and alloc > 100.0:
                        req_qty = (alloc * (1.0 - fee_bps / 10000.0)) / max(0.01, open_p)
                        req_qty = round(req_qty, 4) if "-USD" in sym else float(int(req_qty))
                        if req_qty > 0:
                            qty, fill_p, _, _, _ = compute_realistic_fill_costs(sym, "BUY", req_qty, open_p, vol_t, slippage_bps)
                            if qty > 0:
                                cost = qty * fill_p * (1.0 + fee_bps / 10000.0)
                                if cost <= cash:
                                    cash -= cost
                                    positions[sym] = {
                                        "qty": qty,
                                        "sl": fill_p * (1.0 - sl_pct),
                                        "tp": fill_p * (1.0 + tp_pct),
                                        "entryIdx": t,
                                    }

    last_t = end_idx - 1
    for sym, pos in list(positions.items()):
        cp = float(bars_by_sym[sym][last_t]["close"])
        vol_l = float(bars_by_sym[sym][last_t].get("volume", 2_500_000))
        _, exit_p, _, _, _ = compute_realistic_fill_costs(sym, "SELL", pos["qty"], cp, vol_l, slippage_bps)
        cash += pos["qty"] * exit_p * (1.0 - fee_bps / 10000.0)
        trades += 1

    ret_pct = ((cash - initial_capital) / initial_capital) * 100.0
    return {
        "name": "Random-Entry Baseline (Net of Costs)",
        "returnPct": round(ret_pct, 2),
        "numTrades": trades,
    }


def _strip_private(res: Dict[str, Any]) -> Dict[str, Any]:
    return {k: v for k, v in res.items() if k not in ("trades", "dailyReturns")}


def run_strategy_validation(config: Dict[str, Any]) -> Dict[str, Any]:
    """Run rolling walk-forward validation, OOS split, DSR, baseline checks, and 2D sensitivity matrix."""
    strategy_id = config.get("strategyId", "strat_momentum")
    strategy = copy.deepcopy(
        config.get("strategy")
        or next((s for s in DEFAULT_STRATEGIES if s["id"] == strategy_id), DEFAULT_STRATEGIES[0])
    )
    symbols: List[str] = config.get("symbols") or ["NVDA", "AAPL", "MSFT", "SPY"]
    timeframe = str(config.get("timeframe", "1D"))
    total_days = max(180, min(420, int(config.get("periodDays", 260))))
    folds = max(2, min(5, int(config.get("walkForwardFolds", 3))))
    fee_bps = float(config.get("feeBps", 5.0))
    slippage_bps = float(config.get("slippageBps", 5.0))
    external_bars: Dict[str, List[Dict[str, Any]]] = config.get("externalBars") or {}
    require_real = bool(config.get("requireRealData", False))
    min_real_bars = int(config.get("minRealBars", 250))
    num_trials = max(1, int(config.get("numTrials", 1)))
    min_oos_trades = max(2, int(config.get("minOosTrades", 30)))
    dsr_threshold = float(config.get("dsrThreshold", 0.95))

    if require_real:
        ok_real, status_code, msg = validate_real_external_bars(
            external_bars,
            symbols,
            min_bars=min_real_bars,
            top_level_simulated=bool(config.get("isSimulated", False)) or config.get("dataMode") == "demo_simulated",
        )
        if not ok_real:
            return {
                "strategyId": strategy["id"],
                "strategyName": strategy["name"],
                "strategyVersion": strategy.get("version", 1),
                "verdict": "INSUFFICIENT_DATA",
                "status": status_code,
                "verdictReasons": [msg],
                "walkForwardFolds": [],
                "sensitivityGrid": [],
                "robustness": {},
            }

    warmup = 55
    needed = total_days + warmup
    bench_bars = external_bars.get("SPY")[-needed:] if "SPY" in external_bars else generate_ohlcv("SPY", days=needed, timeframe=timeframe)
    bars_by_sym: Dict[str, List[Dict[str, Any]]] = {}
    for sym in symbols:
        if sym in external_bars:
            bars_by_sym[sym] = external_bars[sym][-needed:]
        else:
            bars_by_sym[sym] = generate_ohlcv(sym, days=needed, timeframe=timeframe)

    min_len = min(len(bench_bars), min(len(b) for b in bars_by_sym.values()))
    usable = min_len - warmup
    if usable < 90:
        return {
            "strategyId": strategy["id"],
            "strategyName": strategy["name"],
            "strategyVersion": strategy.get("version", 1),
            "verdict": "INSUFFICIENT_DATA",
            "verdictReasons": [f"Only {usable} usable bars after warmup; minimum 90 bars required for walk-forward validation."],
            "walkForwardFolds": [],
            "sensitivityGrid": [],
            "robustness": {},
        }

    regime_cache: Dict[int, str] = {
        t: (classify_regime(bench_bars[: t + 1], symbol="SPY")["regime"] if t >= 35 else "UNKNOWN")
        for t in range(warmup, min_len)
    }
    signal_cache: Dict[str, Dict[int, Dict[bool, Dict[str, Any]]]] = {sym: {} for sym in symbols}
    for sym in symbols:
        sym_bars = bars_by_sym[sym]
        for t in range(warmup, min_len - 1):
            b_slice = sym_bars[: t + 1]
            bench_slice = bench_bars[: t + 1]
            signal_cache[sym][t] = {
                False: evaluate_strategy_on_bars(strategy, b_slice, bench_slice, has_open_position=False),
                True: evaluate_strategy_on_bars(strategy, b_slice, bench_slice, has_open_position=True),
            }

    # 1. Rolling Walk-Forward Windows
    fold_span = usable // (folds + 1)
    train_len = max(45, int(fold_span * 1.4))
    test_len = max(25, fold_span)
    wf_results: List[Dict[str, Any]] = []

    base_sl = float(strategy.get("parameters", {}).get("stopLossPct", 3.5))
    base_tp = float(strategy.get("parameters", {}).get("takeProfitPct", 9.0))
    candidate_sls = [max(1.5, round(base_sl * 0.8, 1)), base_sl, round(base_sl * 1.3, 1)]

    for f_idx in range(folds):
        tr_start = warmup + f_idx * test_len
        tr_end = min(min_len - test_len, tr_start + train_len)
        te_start = tr_end
        te_end = min(min_len, te_start + test_len)
        if te_end - te_start < 15 or tr_end - tr_start < 30:
            break

        best_train = None
        best_sl = base_sl
        for sl_try in candidate_sls:
            cand = copy.deepcopy(strategy)
            cand.setdefault("parameters", {})["stopLossPct"] = sl_try
            res_tr = _simulate_slice(
                cand, bars_by_sym, bench_bars, tr_start, tr_end,
                fee_bps=fee_bps, slippage_bps=slippage_bps,
                signal_cache=signal_cache, regime_cache=regime_cache,
            )
            if best_train is None or res_tr["sharpeRatio"] > best_train["sharpeRatio"]:
                best_train = res_tr
                best_sl = sl_try

        frozen = copy.deepcopy(strategy)
        frozen.setdefault("parameters", {})["stopLossPct"] = best_sl
        res_te = _simulate_slice(
            frozen, bars_by_sym, bench_bars, te_start, te_end,
            fee_bps=fee_bps, slippage_bps=slippage_bps,
            signal_cache=signal_cache, regime_cache=regime_cache,
        )

        wf_results.append({
            "fold": f_idx + 1,
            "trainRange": f"{bars_by_sym[symbols[0]][tr_start]['timestamp']} -> {bars_by_sym[symbols[0]][tr_end - 1]['timestamp']}",
            "testRange": f"{bars_by_sym[symbols[0]][te_start]['timestamp']} -> {bars_by_sym[symbols[0]][te_end - 1]['timestamp']}",
            "selectedStopLossPct": best_sl,
            "inSampleReturnPct": best_train["returnPct"] if best_train else 0.0,
            "inSampleSharpe": best_train["sharpeRatio"] if best_train else 0.0,
            "outOfSampleReturnPct": res_te["returnPct"],
            "outOfSampleSharpe": res_te["sharpeRatio"],
            "outOfSampleDrawdownPct": res_te["maxDrawdownPct"],
            "outOfSampleTrades": res_te["numTrades"],
        })

    # 2. Dedicated 70/30 In-Sample / Out-of-Sample Split
    split_idx = warmup + int(usable * 0.70)
    is_res = _simulate_slice(
        strategy, bars_by_sym, bench_bars, warmup, split_idx,
        fee_bps=fee_bps, slippage_bps=slippage_bps,
        signal_cache=signal_cache, regime_cache=regime_cache,
    )
    oos_res = _simulate_slice(
        strategy, bars_by_sym, bench_bars, split_idx, min_len,
        fee_bps=fee_bps, slippage_bps=slippage_bps,
        signal_cache=signal_cache, regime_cache=regime_cache,
    )

    # 3. Baselines on the exact same OOS window (net of realistic costs)
    spy_baseline = _simulate_buy_and_hold_spy(bench_bars, split_idx, min_len, fee_bps=fee_bps, slippage_bps=slippage_bps)
    random_baseline = _simulate_random_entry_baseline(
        bars_by_sym,
        split_idx,
        min_len,
        sl_pct=base_sl / 100.0,
        tp_pct=base_tp / 100.0,
        target_trades=max(5, oos_res["numTrades"]),
        fee_bps=fee_bps,
        slippage_bps=slippage_bps,
        seed=str(strategy["id"]),
    )

    # 4. Deflated Sharpe Ratio adjusting for candidate trials tried
    dsr_result = compute_deflated_sharpe(
        oos_res.get("dailyReturns") or [],
        num_trials=num_trials,
        dsr_threshold=dsr_threshold,
    )

    # 5. Stress Test at 2x Fees & Slippage
    stress_res = _simulate_slice(
        strategy, bars_by_sym, bench_bars, split_idx, min_len,
        fee_bps=fee_bps * 2.0, slippage_bps=slippage_bps * 2.0,
        signal_cache=signal_cache, regime_cache=regime_cache,
    )

    # 6. 2D Parameter Sensitivity Matrix (Stop-Loss % vs Take-Profit %)
    sl_axis = [max(1.5, round(base_sl * mult, 1)) for mult in (0.7, 1.0, 1.3, 1.6)]
    tp_axis = [max(3.0, round(base_tp * mult, 1)) for mult in (0.7, 1.0, 1.3, 1.6)]
    sensitivity_grid: List[Dict[str, Any]] = []
    positive_cells = 0
    for sl_v in sl_axis:
        for tp_v in tp_axis:
            cand = copy.deepcopy(strategy)
            cand.setdefault("parameters", {})["stopLossPct"] = sl_v
            cand["parameters"]["takeProfitPct"] = tp_v
            r = _simulate_slice(
                cand, bars_by_sym, bench_bars, warmup, min_len,
                fee_bps=fee_bps, slippage_bps=slippage_bps,
                signal_cache=signal_cache, regime_cache=regime_cache,
            )
            if r["returnPct"] > 0:
                positive_cells += 1
            sensitivity_grid.append({
                "stopLossPct": sl_v,
                "takeProfitPct": tp_v,
                "returnPct": r["returnPct"],
                "sharpeRatio": r["sharpeRatio"],
                "maxDrawdownPct": r["maxDrawdownPct"],
                "numTrades": r["numTrades"],
            })

    # 7. Regime Breakdown across full window trades
    full_res = _simulate_slice(
        strategy, bars_by_sym, bench_bars, warmup, min_len,
        fee_bps=fee_bps, slippage_bps=slippage_bps,
        signal_cache=signal_cache, regime_cache=regime_cache,
    )
    regime_buckets: Dict[str, List[float]] = {}
    for tr in full_res["trades"]:
        reg = tr.get("regime", "UNKNOWN")
        regime_buckets.setdefault(reg, []).append(tr["pnl"])
    regime_performance = [
        {
            "regime": reg,
            "trades": len(pnls),
            "winRatePct": round(sum(1 for p in pnls if p > 0) / len(pnls) * 100.0, 1),
            "netPnl": round(sum(pnls), 2),
        }
        for reg, pnls in sorted(regime_buckets.items())
    ]

    # 8. Institutional Verdict Gates (raised: >= 30 OOS trades, DSR, net positive expectancy, beat random & SPY)
    total_oos_trades = sum(f["outOfSampleTrades"] for f in wf_results) + oos_res["numTrades"]
    avg_oos_sharpe = round(sum(f["outOfSampleSharpe"] for f in wf_results) / max(1, len(wf_results)), 2)
    avg_oos_ret = round(sum(f["outOfSampleReturnPct"] for f in wf_results) / max(1, len(wf_results)), 2)
    sensitivity_stable_pct = round((positive_cells / max(1, len(sensitivity_grid))) * 100.0, 1)

    checks = {
        "sufficientTrades": oos_res["numTrades"] >= min_oos_trades,
        "oosPositiveExpectancy": oos_res["returnPct"] > 0 and oos_res["expectancyDollars"] > 0,
        "walkForwardPositive": avg_oos_sharpe > 0.0 and oos_res["sharpeRatio"] > 0.0,
        "deflatedSharpePass": bool(dsr_result["passed"]),
        "beatsRandomBaseline": oos_res["returnPct"] > random_baseline["returnPct"],
        "beatsBuyHoldSpy": oos_res["returnPct"] > spy_baseline["returnPct"],
        "parameterStability": sensitivity_stable_pct >= 50.0,
        "feeSlippageResilient": stress_res["returnPct"] >= -3.0,
        "drawdownControlled": oos_res["maxDrawdownPct"] <= 15.0,
    }
    passed_checks = sum(1 for v in checks.values() if v)
    total_checks = len(checks)

    reasons: List[str] = []
    if not checks["sufficientTrades"]:
        reasons.append(f"OOS sample size too small ({oos_res['numTrades']}/{min_oos_trades} required out-of-sample trades).")
    if not checks["oosPositiveExpectancy"]:
        reasons.append(f"Out-of-sample net expectancy not positive ({oos_res['returnPct']}%, ${oos_res['expectancyDollars']}/trade).")
    if not checks["deflatedSharpePass"]:
        reasons.append(f"Deflated Sharpe Ratio {dsr_result['deflatedSharpe']:.3f} < {dsr_threshold:.2f} (after {num_trials} trials).")
    if not checks["beatsRandomBaseline"]:
        reasons.append(f"Failed to beat random-entry baseline after costs ({oos_res['returnPct']}% vs {random_baseline['returnPct']}%).")
    if not checks["beatsBuyHoldSpy"]:
        reasons.append(f"Failed to beat buy-and-hold SPY after costs ({oos_res['returnPct']}% vs {spy_baseline['returnPct']}%).")
    if not checks["parameterStability"]:
        reasons.append(f"Parameter sensitivity fragile: only {sensitivity_stable_pct}% of grid cells profitable.")
    if not checks["feeSlippageResilient"]:
        reasons.append(f"2x friction stress test degraded return to {stress_res['returnPct']}%.")
    if not checks["drawdownControlled"]:
        reasons.append(f"Out-of-sample drawdown ({oos_res['maxDrawdownPct']}%) exceeded 15% threshold.")

    if full_res["numTrades"] < 4:
        verdict = "INSUFFICIENT_DATA"
        if not reasons:
            reasons.append("Fewer than 4 trades executed across test window; sample insufficient for statistical validation.")
    elif not checks["beatsRandomBaseline"] or not checks["beatsBuyHoldSpy"]:
        # Hard rule: a strategy that cannot beat both random-entry and SPY buy-and-hold after costs FAILS
        verdict = "FAIL"
        reasons.append("Automatic FAIL: did not outperform both random-entry and SPY buy-and-hold baselines net of costs.")
    elif passed_checks == total_checks:
        verdict = "PASS"
        reasons.append(
            f"Passed all {total_checks}/{total_checks} institutional validation gates "
            f"(DSR {dsr_result['deflatedSharpe']:.3f}, OOS {oos_res['numTrades']} trades, beat Random & SPY)."
        )
    elif passed_checks >= 5 and checks["oosPositiveExpectancy"]:
        verdict = "CONDITIONAL"
        reasons.append(f"Passed {passed_checks}/{total_checks} validation gates; insufficient for full promotion until remaining gates clear.")
    else:
        verdict = "FAIL"
        reasons.append(f"Passed only {passed_checks}/{total_checks} validation gates.")

    return {
        "strategyId": strategy["id"],
        "strategyName": strategy["name"],
        "strategyVersion": strategy.get("version", 1),
        "symbols": symbols,
        "timeframe": timeframe,
        "verdict": verdict,
        "verdictReasons": reasons,
        "checks": checks,
        "summary": {
            "inSample": _strip_private(is_res),
            "outOfSample": _strip_private(oos_res),
            "stress2xFriction": _strip_private(stress_res),
            "deflatedSharpe": dsr_result,
            "baselines": {
                "randomEntry": random_baseline,
                "buyAndHoldSpy": spy_baseline,
            },
            "avgWalkForwardReturnPct": avg_oos_ret,
            "avgWalkForwardSharpe": avg_oos_sharpe,
            "totalOosTrades": total_oos_trades,
            "parameterStabilityPct": sensitivity_stable_pct,
            "annualizationDays": oos_res["annualizationDays"],
        },
        "walkForwardFolds": wf_results,
        "sensitivityGrid": sensitivity_grid,
        "regimePerformance": regime_performance,
        "disclosure": (
            f"Walk-forward & holdout validation with liquidity spread, volume slippage, partial fills, "
            f"{oos_res['annualizationDays']:.0f}-day annualization, DSR (N={num_trials}), and Random/SPY baselines."
        ),
    }
