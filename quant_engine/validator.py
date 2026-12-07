"""Institutional Strategy Validation Center: Walk-Forward, OOS, Sensitivity & Robustness Engine."""
from __future__ import annotations
import copy
import math
from typing import Any, Dict, List, Optional
from .market_sim import generate_ohlcv
from .strategies import DEFAULT_STRATEGIES, evaluate_strategy_on_bars
from .regime import classify_regime


def _simulate_slice(
    strategy: Dict[str, Any],
    bars_by_sym: Dict[str, List[Dict[str, Any]]],
    bench_bars: List[Dict[str, Any]],
    start_idx: int,
    end_idx: int,
    initial_capital: float = 100000.0,
    fee_bps: float = 5.0,
    slippage_bps: float = 5.0,
    signal_cache: Optional[Dict[str, Dict[int, Dict[bool, Dict[str, Any]]]]] = None,
    regime_cache: Optional[Dict[int, str]] = None,
) -> Dict[str, Any]:
    """Execute a strict causal simulation strictly over [start_idx, end_idx) using prior bars only for indicator warmup."""
    symbols = list(bars_by_sym.keys())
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

    for t in range(start_idx, end_idx):
        # 1. Open exits queued from t-1
        for sym in list(pending_exits.keys()):
            if sym in positions:
                pos = positions.pop(sym)
                open_p = float(bars_by_sym[sym][t]["open"])
                fill_p = open_p * (1.0 - slippage_bps / 10000.0)
                gross = pos["qty"] * fill_p
                fee = gross * (fee_bps / 10000.0)
                net = gross - fee
                cash += net
                pnl = net - pos["costBasis"]
                trades.append({"symbol": sym, "pnl": round(pnl, 2), "regime": pos.get("regime", "UNKNOWN")})
            pending_exits.pop(sym, None)

        # 2. Open entries queued from t-1
        for sym in list(pending_entries.keys()):
            if sym not in positions:
                open_p = float(bars_by_sym[sym][t]["open"])
                fill_p = open_p * (1.0 + slippage_bps / 10000.0)
                mkt_val = sum(p["qty"] * float(bars_by_sym[s][t]["open"]) for s, p in positions.items())
                alloc = min(cash * 0.95, (cash + mkt_val) * pos_size_pct)
                if alloc > fill_p and alloc > 100.0:
                    fee = alloc * (fee_bps / 10000.0)
                    qty = (alloc - fee) / fill_p
                    qty = round(qty, 4) if "-USD" in sym else float(int(qty))
                    if qty > 0:
                        cost = qty * fill_p + fee
                        cash -= cost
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
            exit_p: Optional[float] = None
            if b_low <= pos["stopLoss"]:
                exit_p = min(float(b["open"]), pos["stopLoss"]) * (1.0 - slippage_bps / 10000.0)
            elif b_high >= pos["takeProfit"]:
                exit_p = max(float(b["open"]), pos["takeProfit"]) * (1.0 - slippage_bps / 10000.0)
            if exit_p is not None:
                positions.pop(sym)
                gross = pos["qty"] * exit_p
                fee = gross * (fee_bps / 10000.0)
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
                    sig = evaluate_strategy_on_bars(strategy, bars_by_sym[sym][: t + 1], bench_bars[: t + 1], has_open_position=has_pos)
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
        cp = float(bars_by_sym[sym][last_t]["close"])
        net = pos["qty"] * cp * (1.0 - fee_bps / 10000.0)
        cash += net
        trades.append({"symbol": sym, "pnl": round(net - pos["costBasis"], 2), "regime": pos.get("regime", "UNKNOWN")})

    final_eq = prev_eq if not positions else cash
    total_ret_pct = ((final_eq - initial_capital) / initial_capital) * 100.0
    n_r = len(daily_rets)
    if n_r >= 2:
        mr = sum(daily_rets) / n_r
        sr = math.sqrt(sum((r - mr) ** 2 for r in daily_rets) / (n_r - 1))
        sharpe = (mr / sr * math.sqrt(252.0)) if sr > 1e-9 else 0.0
    else:
        sharpe = 0.0

    wins = [tr for tr in trades if tr["pnl"] > 0]
    losses = [tr for tr in trades if tr["pnl"] <= 0]
    gp = sum(tr["pnl"] for tr in wins)
    gl = abs(sum(tr["pnl"] for tr in losses))
    pf = (gp / gl) if gl > 1e-9 else (round(gp, 2) if gp > 0 else 0.0)
    win_rate = (len(wins) / len(trades) * 100.0) if trades else 0.0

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
        "numTrades": len(trades),
        "trades": trades,
    }


def run_strategy_validation(config: Dict[str, Any]) -> Dict[str, Any]:
    """Run rolling walk-forward validation, OOS split, 2D sensitivity matrix, and robustness checks."""
    strategy_id = config.get("strategyId", "strat_momentum")
    strategy = copy.deepcopy(
        config.get("strategy")
        or next((s for s in DEFAULT_STRATEGIES if s["id"] == strategy_id), DEFAULT_STRATEGIES[0])
    )
    symbols: List[str] = config.get("symbols") or ["NVDA", "AAPL", "MSFT", "SPY"]
    timeframe = str(config.get("timeframe", "1D"))
    total_days = max(180, min(320, int(config.get("periodDays", 260))))
    folds = max(2, min(5, int(config.get("walkForwardFolds", 3))))
    fee_bps = float(config.get("feeBps", 5.0))
    slippage_bps = float(config.get("slippageBps", 5.0))
    external_bars: Dict[str, List[Dict[str, Any]]] = config.get("externalBars") or {}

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

    # Precompute strictly causal per-bar signals and benchmark regimes once (stopLossPct/takeProfitPct only govern exits, not signal evaluation)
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

    # 1. Rolling Walk-Forward Windows (Train -> Test strictly chronological, zero overlap)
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

        # Tune SL strictly on in-sample train fold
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

        # Evaluate frozen candidate strictly on out-of-sample test fold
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

    # 3. Stress Test at 2x Fees & Slippage
    stress_res = _simulate_slice(
        strategy, bars_by_sym, bench_bars, split_idx, min_len,
        fee_bps=fee_bps * 2.0, slippage_bps=slippage_bps * 2.0,
        signal_cache=signal_cache, regime_cache=regime_cache,
    )

    # 4. 2D Parameter Sensitivity Matrix (Stop-Loss % vs Take-Profit %)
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

    # 5. Regime Breakdown across full window trades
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

    # 6. Deterministic Verdict Scoring
    total_oos_trades = sum(f["outOfSampleTrades"] for f in wf_results) + oos_res["numTrades"]
    avg_oos_sharpe = round(sum(f["outOfSampleSharpe"] for f in wf_results) / max(1, len(wf_results)), 2)
    avg_oos_ret = round(sum(f["outOfSampleReturnPct"] for f in wf_results) / max(1, len(wf_results)), 2)
    sensitivity_stable_pct = round((positive_cells / max(1, len(sensitivity_grid))) * 100.0, 1)

    checks = {
        "sufficientTrades": full_res["numTrades"] >= 8 and oos_res["numTrades"] >= 2,
        "oosPositiveReturn": oos_res["returnPct"] > 0 or avg_oos_ret > 0,
        "walkForwardPositive": avg_oos_sharpe > 0.0 and oos_res["sharpeRatio"] >= -0.25,
        "parameterStability": sensitivity_stable_pct >= 50.0,
        "feeSlippageResilient": stress_res["returnPct"] >= -3.0,
        "drawdownControlled": oos_res["maxDrawdownPct"] <= 15.0,
    }
    passed_checks = sum(1 for v in checks.values() if v)

    reasons: List[str] = []
    if not checks["sufficientTrades"]:
        reasons.append(f"Low sample count ({full_res['numTrades']} total trades, {oos_res['numTrades']} OOS trades).")
    if not checks["oosPositiveReturn"]:
        reasons.append(f"Out-of-sample return negative ({oos_res['returnPct']}%, WF avg {avg_oos_ret}%).")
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
    elif passed_checks >= 5 and checks["oosPositiveReturn"]:
        verdict = "PASS"
        reasons.append(f"Passed {passed_checks}/6 institutional validation gates (OOS Sharpe {oos_res['sharpeRatio']}, {sensitivity_stable_pct}% parameter stability).")
    elif passed_checks >= 3:
        verdict = "CONDITIONAL"
        reasons.append(f"Passed {passed_checks}/6 validation gates; monitor slippage sensitivity and regime exposure closely.")
    else:
        verdict = "FAIL"
        reasons.append(f"Passed only {passed_checks}/6 validation gates; strategy exhibits overfitting or negative OOS expectancy.")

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
            "inSample": {k: v for k, v in is_res.items() if k != "trades"},
            "outOfSample": {k: v for k, v in oos_res.items() if k != "trades"},
            "stress2xFriction": {k: v for k, v in stress_res.items() if k != "trades"},
            "avgWalkForwardReturnPct": avg_oos_ret,
            "avgWalkForwardSharpe": avg_oos_sharpe,
            "totalOosTrades": total_oos_trades,
            "parameterStabilityPct": sensitivity_stable_pct,
        },
        "walkForwardFolds": wf_results,
        "sensitivityGrid": sensitivity_grid,
        "regimePerformance": regime_performance,
        "disclosure": "Simulated historical walk-forward & parameter sensitivity validation. Out-of-sample results remain simulated until live trading feeds are connected and do not guarantee future profits.",
    }
