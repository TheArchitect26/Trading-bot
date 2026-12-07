"""Strategy Health Monitoring & Drift Detection Engine.
Never auto-mutates strategy parameters; flags degradation deterministically and enforces revalidation gates.
"""
from __future__ import annotations
import math
from typing import Any, Dict, List, Optional


def _rolling_metrics(trades: List[Dict[str, Any]], equity: float) -> Dict[str, float]:
    n = len(trades)
    if n == 0:
        return {
            "sharpe": 0.0,
            "sortino": 0.0,
            "winRatePct": 0.0,
            "profitFactor": 0.0,
            "expectancy": 0.0,
            "drawdownPct": 0.0,
        }

    pnls = [float(t.get("pnl", 0.0)) for t in trades]
    rets = [p / max(1000.0, equity) for p in pnls]
    wins = [p for p in pnls if p > 0]
    losses = [p for p in pnls if p <= 0]

    win_rate = (len(wins) / n) * 100.0
    gp = sum(wins)
    gl = abs(sum(losses))
    pf = (gp / gl) if gl > 1e-9 else (round(gp, 2) if gp > 0 else 0.0)
    expectancy = sum(pnls) / n

    if n >= 2:
        mr = sum(rets) / n
        sd = math.sqrt(sum((r - mr) ** 2 for r in rets) / (n - 1))
        downside = [r for r in rets if r < 0]
        dd_sd = math.sqrt(sum(r ** 2 for r in downside) / len(downside)) if downside else 0.0
        sharpe = (mr / sd * math.sqrt(52.0)) if sd > 1e-9 else 0.0
        sortino = (mr / dd_sd * math.sqrt(52.0)) if dd_sd > 1e-9 else (sharpe if mr > 0 else 0.0)
    else:
        sharpe = 0.0
        sortino = 0.0

    # Peak-to-trough cumulative drawdown over the trade sequence
    cur = equity
    peak = equity
    max_dd = 0.0
    for p in pnls:
        cur += p
        peak = max(peak, cur)
        dd = ((peak - cur) / peak * 100.0) if peak > 0 else 0.0
        max_dd = max(max_dd, dd)

    return {
        "sharpe": round(sharpe, 2),
        "sortino": round(sortino, 2),
        "winRatePct": round(win_rate, 1),
        "profitFactor": round(pf, 2),
        "expectancy": round(expectancy, 2),
        "drawdownPct": round(max_dd, 2),
    }


def evaluate_strategy_drift(
    strategy: Dict[str, Any],
    trades: List[Dict[str, Any]],
    validation_baseline: Optional[Dict[str, Any]] = None,
    account_equity: float = 100000.0,
) -> Dict[str, Any]:
    """Compare rolling strategy trade performance against its validation baseline without auto-reoptimizing."""
    strat_id = str(strategy.get("id", "unknown"))
    strat_name = str(strategy.get("name", strat_id))
    recent = trades[-25:]
    n = len(recent)

    baseline = validation_baseline or {}
    base_wr = float(baseline.get("winRatePct", 50.0)) if baseline else None
    base_sharpe = float(baseline.get("sharpeRatio", 0.5)) if baseline else None

    if n < 5:
        m = _rolling_metrics(recent, account_equity)
        return {
            "strategyId": strat_id,
            "strategyName": strat_name,
            "healthState": "INSUFFICIENT_DATA",
            "sampleTrades": n,
            "rollingMetrics": m,
            "baseline": {"winRatePct": base_wr, "sharpeRatio": base_sharpe},
            "driftScore": 0.0,
            "riskMultiplier": 1.0,
            "requiresRevalidation": False,
            "reasons": [f"Only {n} closed trades recorded; minimum 5 closed trades required for drift detection."],
        }

    m = _rolling_metrics(recent, account_equity)
    reasons: List[str] = []
    drift_points = 0.0

    if m["expectancy"] < 0:
        drift_points += 35.0
        reasons.append(f"Rolling trade expectancy is negative (${m['expectancy']:.2f}/trade).")
    if m["profitFactor"] < 0.85:
        drift_points += 30.0
        reasons.append(f"Rolling profit factor deteriorated to {m['profitFactor']:.2f} (< 0.85).")
    elif m["profitFactor"] < 1.1:
        drift_points += 15.0
        reasons.append(f"Rolling profit factor compressed to {m['profitFactor']:.2f}.")

    if m["drawdownPct"] >= 5.0:
        drift_points += 35.0
        reasons.append(f"Strategy rolling drawdown reached {m['drawdownPct']:.2f}% (>= 5.0%).")
    elif m["drawdownPct"] >= 3.0:
        drift_points += 15.0
        reasons.append(f"Strategy rolling drawdown elevated at {m['drawdownPct']:.2f}%.")

    if base_wr is not None and (base_wr - m["winRatePct"]) >= 18.0:
        drift_points += 25.0
        reasons.append(f"Win rate fell {base_wr - m['winRatePct']:.1f}pp below validation baseline ({m['winRatePct']}% vs {base_wr}%).")

    if base_sharpe is not None and (base_sharpe - m["sharpe"]) >= 1.0:
        drift_points += 20.0
        reasons.append(f"Rolling Sharpe ({m['sharpe']}) dropped sharply vs validation baseline ({base_sharpe}).")

    drift_score = min(100.0, round(drift_points, 1))
    if drift_score >= 75.0 or (m["expectancy"] < 0 and m["drawdownPct"] >= 5.0):
        state = "SUSPENDED"
        risk_mult = 0.0
        req_reval = True
    elif drift_score >= 50.0:
        state = "DEGRADED"
        risk_mult = 0.25
        req_reval = True
    elif drift_score >= 25.0:
        state = "WARNING"
        risk_mult = 0.50
        req_reval = False
    else:
        state = "HEALTHY"
        risk_mult = 1.0
        req_reval = False
        if not reasons:
            reasons.append(f"Rolling PF {m['profitFactor']} and expectancy ${m['expectancy']:.2f} remain within validated envelope.")

    return {
        "strategyId": strat_id,
        "strategyName": strat_name,
        "healthState": state,
        "sampleTrades": n,
        "rollingMetrics": m,
        "baseline": {"winRatePct": base_wr, "sharpeRatio": base_sharpe},
        "driftScore": drift_score,
        "riskMultiplier": risk_mult,
        "requiresRevalidation": req_reval,
        "reasons": reasons,
    }
