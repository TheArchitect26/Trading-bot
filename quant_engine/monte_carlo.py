"""Seeded Monte Carlo Trade-Sequence & Block-Bootstrap Risk Simulator."""
from __future__ import annotations
import math
import random
from typing import Any, Dict, List


def _percentile(sorted_vals: List[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return round(sorted_vals[0], 4)
    idx = (pct / 100.0) * (len(sorted_vals) - 1)
    lo = int(math.floor(idx))
    hi = min(len(sorted_vals) - 1, lo + 1)
    frac = idx - lo
    val = sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac
    return round(val, 4)


def _dist_summary(vals: List[float], round_digits: int = 2) -> Dict[str, float]:
    s = sorted(vals)
    return {
        "p5": round(_percentile(s, 5.0), round_digits),
        "p25": round(_percentile(s, 25.0), round_digits),
        "p50": round(_percentile(s, 50.0), round_digits),
        "p75": round(_percentile(s, 75.0), round_digits),
        "p95": round(_percentile(s, 95.0), round_digits),
    }


def run_monte_carlo(config: Dict[str, Any]) -> Dict[str, Any]:
    """Run reproducible trade-sequence or block-bootstrap Monte Carlo stress simulation."""
    raw_returns: List[float] = []
    trades = config.get("trades") or []
    initial_capital = max(1000.0, float(config.get("initialCapital", 100000.0)))

    for t in trades:
        if isinstance(t, (int, float)):
            raw_returns.append(float(t) / 100.0)
        elif isinstance(t, dict):
            if "pnlPct" in t and t["pnlPct"] is not None:
                raw_returns.append(float(t["pnlPct"]) / 100.0)
            elif "pnl" in t and t["pnl"] is not None:
                # Approximate % impact against initial capital (scaled to typical 20% position size)
                raw_returns.append(float(t["pnl"]) / initial_capital)

    if len(raw_returns) < 5:
        return {
            "status": "INSUFFICIENT_DATA",
            "reason": f"Monte Carlo requires at least 5 historical/simulated trade returns (received {len(raw_returns)}).",
            "sampleTrades": len(raw_returns),
            "disclosure": "No synthetic trade returns are fabricated when sample count is below 5.",
        }

    simulations = max(100, min(2000, int(config.get("simulations", 500))))
    horizon_trades = max(10, min(250, int(config.get("horizonTrades", max(30, len(raw_returns))))))
    block_size = max(1, min(10, int(config.get("blockSize", 3))))
    method = str(config.get("method", "block_bootstrap" if block_size > 1 else "trade_shuffle")).lower()
    seed = int(config.get("seed", 42))
    position_weight = max(0.05, min(1.0, float(config.get("positionWeight", 0.20))))
    daily_loss_limit_pct = max(0.5, float(config.get("dailyLossLimitPct", 2.0)))
    max_dd_limit_pct = max(1.0, float(config.get("maxDrawdownLimitPct", 5.0)))
    ruin_drawdown_pct = max(5.0, float(config.get("ruinDrawdownPct", 20.0)))

    # If raw_returns came from per-trade pnlPct, scale to portfolio equity impact by position_weight.
    # If caller explicitly passed portfolio-level returns (returnsArePortfolio=True), weight=1.0.
    weight = 1.0 if bool(config.get("returnsArePortfolio", False)) else position_weight

    rng = random.Random(seed)
    n_src = len(raw_returns)

    # Pre-build checkpoint indices for percentile fan curve
    step_interval = max(1, horizon_trades // 20)
    checkpoints = list(range(0, horizon_trades + 1, step_interval))
    if checkpoints[-1] != horizon_trades:
        checkpoints.append(horizon_trades)

    equity_paths_by_cp: Dict[int, List[float]] = {cp: [] for cp in checkpoints}
    terminal_equities: List[float] = []
    terminal_returns: List[float] = []
    max_drawdowns: List[float] = []
    max_losing_streaks: List[float] = []
    max_recovery_trades: List[float] = []

    daily_breaches = 0
    dd_breaches = 0
    ruin_hits = 0

    for _ in range(simulations):
        sampled: List[float] = []
        if method == "trade_shuffle" or block_size <= 1:
            for _k in range(horizon_trades):
                sampled.append(raw_returns[rng.randrange(0, n_src)])
        else:
            while len(sampled) < horizon_trades:
                start_i = rng.randrange(0, n_src)
                for offset in range(block_size):
                    sampled.append(raw_returns[(start_i + offset) % n_src])
                    if len(sampled) >= horizon_trades:
                        break

        eq = initial_capital
        peak = initial_capital
        max_dd = 0.0
        cur_loss_streak = 0
        max_streak = 0
        underwater_len = 0
        max_underwater = 0
        hit_daily = False
        hit_dd = False
        hit_ruin = False

        equity_paths_by_cp[0].append(round(eq, 2))
        for step_idx, r in enumerate(sampled, start=1):
            port_r = max(-0.95, r * weight)
            eq = eq * (1.0 + port_r)
            if port_r * 100.0 <= -daily_loss_limit_pct:
                hit_daily = True

            if port_r < 0:
                cur_loss_streak += 1
                max_streak = max(max_streak, cur_loss_streak)
            else:
                cur_loss_streak = 0

            if eq >= peak:
                peak = eq
                underwater_len = 0
            else:
                underwater_len += 1
                max_underwater = max(max_underwater, underwater_len)

            dd = ((peak - eq) / peak * 100.0) if peak > 0 else 0.0
            max_dd = max(max_dd, dd)
            if dd >= max_dd_limit_pct:
                hit_dd = True
            if dd >= ruin_drawdown_pct:
                hit_ruin = True

            if step_idx in equity_paths_by_cp:
                equity_paths_by_cp[step_idx].append(round(eq, 2))

        if hit_daily:
            daily_breaches += 1
        if hit_dd:
            dd_breaches += 1
        if hit_ruin:
            ruin_hits += 1

        terminal_equities.append(eq)
        terminal_returns.append(((eq - initial_capital) / initial_capital) * 100.0)
        max_drawdowns.append(max_dd)
        max_losing_streaks.append(float(max_streak))
        max_recovery_trades.append(float(max_underwater))

    fan_curve = []
    for cp in checkpoints:
        d = _dist_summary(equity_paths_by_cp[cp], 2)
        fan_curve.append({"tradeStep": cp, **d})

    return {
        "status": "OK",
        "sourceLabel": str(config.get("sourceLabel", "Simulated Trade Sample")),
        "strategyId": config.get("strategyId"),
        "method": method,
        "seed": seed,
        "simulations": simulations,
        "blockSize": block_size,
        "horizonTrades": horizon_trades,
        "sampleTrades": n_src,
        "initialCapital": round(initial_capital, 2),
        "percentiles": {
            "terminalEquity": _dist_summary(terminal_equities, 2),
            "terminalReturnPct": _dist_summary(terminal_returns, 2),
            "maxDrawdownPct": _dist_summary(max_drawdowns, 2),
            "maxLosingStreak": _dist_summary(max_losing_streaks, 1),
            "recoveryTrades": _dist_summary(max_recovery_trades, 1),
        },
        "probabilities": {
            "dailyLossLimitBreachPct": round(daily_breaches / simulations * 100.0, 2),
            "maxDrawdownBreachPct": round(dd_breaches / simulations * 100.0, 2),
            "riskOfRuinPct": round(ruin_hits / simulations * 100.0, 2),
        },
        "thresholds": {
            "dailyLossLimitPct": daily_loss_limit_pct,
            "maxDrawdownLimitPct": max_dd_limit_pct,
            "ruinDrawdownPct": ruin_drawdown_pct,
        },
        "fanCurve": fan_curve,
        "disclosure": "Monte Carlo resampling reorders/bootstraps historical or simulated trade outcomes to measure tail sequence risk; it is a stress-testing distribution tool, not a future return forecast.",
    }
