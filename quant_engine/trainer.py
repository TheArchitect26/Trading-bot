"""Autonomous Walk-Forward Self-Training & Parameter Optimization Engine."""
from __future__ import annotations
import copy
import random
from typing import Any, Dict, List, Optional
from .market_sim import generate_ohlcv
from .regime import classify_regime
from .validator import run_strategy_validation


def compute_fitness_score(validation: Dict[str, Any]) -> float:
    """Compute a deterministic risk-adjusted out-of-sample fitness score."""
    summary = validation.get("summary") or {}
    oos = summary.get("outOfSample") or {}
    wf_sharpe = float(summary.get("avgWalkForwardSharpe", 0.0))
    oos_sharpe = float(oos.get("sharpeRatio", 0.0))
    oos_ret = max(-20.0, min(30.0, float(oos.get("returnPct", 0.0))))
    oos_dd = float(oos.get("maxDrawdownPct", 0.0))
    stab = float(summary.get("parameterStabilityPct", 0.0))
    verdict = str(validation.get("verdict", "FAIL"))
    verdict_bonus = {
        "PASS": 15.0,
        "CONDITIONAL": 5.0,
        "FAIL": -20.0,
        "INSUFFICIENT_DATA": -40.0,
    }.get(verdict, -20.0)
    score = (
        oos_sharpe * 30.0
        + wf_sharpe * 20.0
        + oos_ret
        - oos_dd * 1.5
        + stab * 0.15
        + verdict_bonus
    )
    return round(score, 2)


def _clamp_params(key: str, params: Dict[str, Any]) -> Dict[str, Any]:
    """Enforce risk-safe bounds on strategy parameters."""
    p = copy.deepcopy(params)
    sl = max(1.5, min(8.0, round(float(p.get("stopLossPct", 3.5)), 2)))
    tp = max(round(sl * 1.5, 2), min(22.0, round(float(p.get("takeProfitPct", 9.0)), 2)))
    p["stopLossPct"] = sl
    p["takeProfitPct"] = tp
    if "atrStopMult" in p:
        p["atrStopMult"] = max(1.2, min(3.5, round(float(p["atrStopMult"]), 2)))

    if key == "momentum":
        p["minReturn20dPct"] = max(1.0, min(12.0, round(float(p.get("minReturn20dPct", 4.0)), 2)))
        p["minRvol"] = max(0.85, min(2.0, round(float(p.get("minRvol", 1.15)), 2)))
        rsi_min = max(35, min(62, int(round(float(p.get("rsiMin", 50))))))
        rsi_max = max(rsi_min + 10, min(84, int(round(float(p.get("rsiMax", 74))))))
        p["rsiMin"] = rsi_min
        p["rsiMax"] = rsi_max
    elif key == "trend_following":
        fast_p = max(5, min(25, int(round(float(p.get("fastPeriod", 12))))))
        slow_p = max(fast_p + 6, min(60, int(round(float(p.get("slowPeriod", 26))))))
        p["fastPeriod"] = fast_p
        p["slowPeriod"] = slow_p
        p["minTrendStrength"] = max(40, min(78, int(round(float(p.get("minTrendStrength", 58))))))
    elif key == "breakout":
        p["lookbackBars"] = max(10, min(45, int(round(float(p.get("lookbackBars", 20))))))
        p["minRvol"] = max(0.9, min(2.2, round(float(p.get("minRvol", 1.25)), 2)))
    elif key == "mean_reversion":
        p["zScoreEntry"] = max(-2.8, min(-0.9, round(float(p.get("zScoreEntry", -1.65)), 2)))
        p["rsiOversold"] = max(22, min(46, int(round(float(p.get("rsiOversold", 36))))))
        p["rsiExit"] = max(p["rsiOversold"] + 12, min(72, int(round(float(p.get("rsiExit", 58))))))
    elif key == "rsi_strategy":
        os_lvl = max(22, min(46, int(round(float(p.get("oversold", 38))))))
        ob_lvl = max(os_lvl + 18, min(85, int(round(float(p.get("overbought", 72))))))
        p["oversold"] = os_lvl
        p["overbought"] = ob_lvl
        p["trendFilterPeriod"] = max(20, min(100, int(round(float(p.get("trendFilterPeriod", 50))))))
    elif key == "ma_crossover":
        fast_p = max(5, min(24, int(round(float(p.get("fastPeriod", 10))))))
        slow_p = max(fast_p + 8, min(65, int(round(float(p.get("slowPeriod", 30))))))
        p["fastPeriod"] = fast_p
        p["slowPeriod"] = slow_p
    elif key == "relative_strength":
        p["minExcessReturnPct"] = max(1.0, min(10.0, round(float(p.get("minExcessReturnPct", 3.5)), 2)))
        p["minTrendStrength"] = max(40, min(75, int(round(float(p.get("minTrendStrength", 55))))))
    else:
        rsi_min = max(25, min(55, int(round(float(p.get("rsiMin", 40))))))
        rsi_max = max(rsi_min + 12, min(82, int(round(float(p.get("rsiMax", 70))))))
        p["rsiMin"] = rsi_min
        p["rsiMax"] = rsi_max
        p["minMomentum"] = max(40, min(78, int(round(float(p.get("minMomentum", 58))))))

    return p


def generate_candidate_variants(
    strategy: Dict[str, Any],
    epoch_num: int,
    regime_label: str,
) -> List[Dict[str, Any]]:
    """Generate 3 bounded, deterministic candidate parameter sets tailored to regime & epoch."""
    key = str(strategy.get("key", "momentum"))
    base = copy.deepcopy(strategy.get("parameters") or {})
    rng = random.Random(f"{strategy.get('id', 's')}:{epoch_num}:{regime_label}")

    is_defensive = regime_label in ("HIGH_VOLATILITY", "STRONG_BEARISH", "WEAK_BEARISH", "RISK_OFF")
    candidates: List[Dict[str, Any]] = []

    # Candidate 1: Risk-tightened / regime-adaptive protection
    c1 = copy.deepcopy(base)
    c1["stopLossPct"] = float(base.get("stopLossPct", 3.5)) * (0.82 if is_defensive else 0.90)
    c1["takeProfitPct"] = float(base.get("takeProfitPct", 9.0)) * (0.95 if is_defensive else 1.12)
    if "atrStopMult" in c1:
        c1["atrStopMult"] = float(base.get("atrStopMult", 2.0)) * (0.85 if is_defensive else 0.95)
    candidates.append({"label": "Risk-Tuned Variant", "params": _clamp_params(key, c1)})

    # Candidate 2: Reward-extension & entry threshold shift
    c2 = copy.deepcopy(base)
    c2["stopLossPct"] = float(base.get("stopLossPct", 3.5)) * 1.10
    c2["takeProfitPct"] = float(base.get("takeProfitPct", 9.0)) * 1.20
    if key == "momentum":
        c2["minReturn20dPct"] = float(base.get("minReturn20dPct", 4.0)) - 0.75
        c2["minRvol"] = float(base.get("minRvol", 1.15)) - 0.10
    elif key == "trend_following":
        c2["fastPeriod"] = int(base.get("fastPeriod", 12)) - 2
        c2["slowPeriod"] = int(base.get("slowPeriod", 26)) + 4
        c2["minTrendStrength"] = float(base.get("minTrendStrength", 58)) - 4
    elif key == "breakout":
        c2["lookbackBars"] = int(base.get("lookbackBars", 20)) - 3
        c2["minRvol"] = float(base.get("minRvol", 1.25)) - 0.10
    elif key == "mean_reversion":
        c2["zScoreEntry"] = float(base.get("zScoreEntry", -1.65)) + 0.20
        c2["rsiOversold"] = float(base.get("rsiOversold", 36)) + 3
    elif key == "rsi_strategy":
        c2["oversold"] = float(base.get("oversold", 38)) + 3
        c2["overbought"] = float(base.get("overbought", 72)) + 3
    elif key == "ma_crossover":
        c2["fastPeriod"] = int(base.get("fastPeriod", 10)) - 2
        c2["slowPeriod"] = int(base.get("slowPeriod", 30)) + 4
    elif key == "relative_strength":
        c2["minExcessReturnPct"] = float(base.get("minExcessReturnPct", 3.5)) - 0.6
        c2["minTrendStrength"] = float(base.get("minTrendStrength", 55)) - 4
    else:
        c2["minMomentum"] = float(base.get("minMomentum", 58)) - 4
    candidates.append({"label": "Signal-Sensitivity Shift", "params": _clamp_params(key, c2)})

    # Candidate 3: Deterministic stochastic perturbation around incumbent
    c3 = copy.deepcopy(base)
    c3["stopLossPct"] = float(base.get("stopLossPct", 3.5)) * rng.uniform(0.78, 1.22)
    c3["takeProfitPct"] = float(base.get("takeProfitPct", 9.0)) * rng.uniform(0.85, 1.30)
    if key == "momentum":
        c3["minReturn20dPct"] = float(base.get("minReturn20dPct", 4.0)) + rng.uniform(-1.5, 1.5)
        c3["minRvol"] = float(base.get("minRvol", 1.15)) + rng.uniform(-0.15, 0.20)
        c3["rsiMin"] = float(base.get("rsiMin", 50)) + rng.randint(-6, 5)
        c3["rsiMax"] = float(base.get("rsiMax", 74)) + rng.randint(-4, 6)
    elif key == "trend_following":
        c3["fastPeriod"] = int(base.get("fastPeriod", 12)) + rng.randint(-3, 4)
        c3["slowPeriod"] = int(base.get("slowPeriod", 26)) + rng.randint(-5, 8)
        c3["minTrendStrength"] = float(base.get("minTrendStrength", 58)) + rng.randint(-6, 6)
    elif key == "breakout":
        c3["lookbackBars"] = int(base.get("lookbackBars", 20)) + rng.randint(-5, 6)
        c3["minRvol"] = float(base.get("minRvol", 1.25)) + rng.uniform(-0.15, 0.25)
    elif key == "mean_reversion":
        c3["zScoreEntry"] = float(base.get("zScoreEntry", -1.65)) + rng.uniform(-0.35, 0.30)
        c3["rsiOversold"] = float(base.get("rsiOversold", 36)) + rng.randint(-5, 5)
        c3["rsiExit"] = float(base.get("rsiExit", 58)) + rng.randint(-4, 6)
    elif key == "rsi_strategy":
        c3["oversold"] = float(base.get("oversold", 38)) + rng.randint(-5, 5)
        c3["overbought"] = float(base.get("overbought", 72)) + rng.randint(-5, 6)
    elif key == "ma_crossover":
        c3["fastPeriod"] = int(base.get("fastPeriod", 10)) + rng.randint(-3, 4)
        c3["slowPeriod"] = int(base.get("slowPeriod", 30)) + rng.randint(-6, 8)
    elif key == "relative_strength":
        c3["minExcessReturnPct"] = float(base.get("minExcessReturnPct", 3.5)) + rng.uniform(-1.0, 1.5)
        c3["minTrendStrength"] = float(base.get("minTrendStrength", 55)) + rng.randint(-5, 6)
    else:
        c3["minMomentum"] = float(base.get("minMomentum", 58)) + rng.randint(-6, 6)
        c3["rsiMin"] = float(base.get("rsiMin", 40)) + rng.randint(-5, 5)
    candidates.append({"label": f"Epoch-{epoch_num} Exploration", "params": _clamp_params(key, c3)})

    return candidates


def run_training_epoch(params: Dict[str, Any]) -> Dict[str, Any]:
    """Run one causal walk-forward self-training optimization epoch for a target strategy."""
    strategy = copy.deepcopy(params.get("strategy") or {})
    if not strategy:
        raise ValueError("strategy payload required for training epoch")

    epoch_num = int(params.get("epochNum", 1))
    symbols: List[str] = params.get("symbols") or ["SPY", "NVDA", "AAPL"]
    timeframe = str(strategy.get("timeframe") or "1D")
    period_days = max(180, min(260, int(params.get("periodDays", 200))))
    external_bars: Dict[str, List[Dict[str, Any]]] = params.get("externalBars") or {}

    spy_bars = external_bars.get("SPY") or generate_ohlcv("SPY", days=260, timeframe="1D")
    regime_info = classify_regime(
        bars=spy_bars,
        symbol="SPY",
        timeframe="1D",
        is_simulated="SPY" not in external_bars,
    )
    regime_label = str(regime_info.get("regime", "UNKNOWN"))

    # 1. Evaluate current incumbent parameters causally
    incumbent_val = run_strategy_validation({
        "strategyId": strategy["id"],
        "strategy": strategy,
        "symbols": symbols,
        "timeframe": timeframe,
        "periodDays": period_days,
        "walkForwardFolds": 3,
        "feeBps": float(params.get("feeBps", 5.0)),
        "slippageBps": float(params.get("slippageBps", 5.0)),
        "externalBars": external_bars,
    })
    incumbent_score = compute_fitness_score(incumbent_val)
    inc_oos = (incumbent_val.get("summary") or {}).get("outOfSample") or {}
    inc_oos_sharpe = float(inc_oos.get("sharpeRatio", 0.0))

    # 2. Evaluate bounded candidate mutations (+ optional AI Brain proposal clamped to risk bounds)
    variants = generate_candidate_variants(strategy, epoch_num, regime_label)
    ai_cand = params.get("aiCandidate")
    if isinstance(ai_cand, dict) and isinstance(ai_cand.get("params"), dict) and len(ai_cand["params"]) > 0:
        merged_ai = copy.deepcopy(strategy.get("parameters") or {})
        for k, v in ai_cand["params"].items():
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                merged_ai[k] = v
        label = str(ai_cand.get("label") or "AI Brain Hypothesis")[:60]
        variants.append({"label": label, "params": _clamp_params(str(strategy.get("key", "momentum")), merged_ai)})
    best_cand: Optional[Dict[str, Any]] = None
    best_val: Optional[Dict[str, Any]] = None
    best_score = -1e9

    for variant in variants:
        cand_strat = copy.deepcopy(strategy)
        cand_strat["parameters"] = variant["params"]
        val = run_strategy_validation({
            "strategyId": strategy["id"],
            "strategy": cand_strat,
            "symbols": symbols,
            "timeframe": timeframe,
            "periodDays": period_days,
            "walkForwardFolds": 3,
            "feeBps": float(params.get("feeBps", 5.0)),
            "slippageBps": float(params.get("slippageBps", 5.0)),
            "externalBars": external_bars,
        })
        score = compute_fitness_score(val)
        if score > best_score:
            best_score = score
            best_cand = variant
            best_val = val

    assert best_cand is not None and best_val is not None
    cand_oos = (best_val.get("summary") or {}).get("outOfSample") or {}
    cand_oos_sharpe = float(cand_oos.get("sharpeRatio", 0.0))
    cand_oos_ret = float(cand_oos.get("returnPct", 0.0))
    cand_oos_dd = float(cand_oos.get("maxDrawdownPct", 0.0))
    cand_oos_trades = int(cand_oos.get("numTrades", 0))
    cand_verdict = str(best_val.get("verdict", "FAIL"))

    # 3. Strict anti-overfitting promotion gate
    inc_weak = incumbent_val.get("verdict") in ("FAIL", "INSUFFICIENT_DATA") or bool(strategy.get("revalidationRequired"))
    min_margin = 1.0 if inc_weak else 2.0
    should_promote = (
        cand_verdict in ("PASS", "CONDITIONAL")
        and cand_oos_dd <= 15.0
        and cand_oos_trades >= 2
        and best_score >= incumbent_score + min_margin
        and (inc_weak or cand_oos_sharpe >= inc_oos_sharpe - 0.10)
    )

    notes = (
        f"Regime {regime_label} · Best candidate '{best_cand['label']}' scored {best_score} vs incumbent {incumbent_score} "
        f"(OOS Sharpe {cand_oos_sharpe} vs {inc_oos_sharpe}, Return {cand_oos_ret}%, DD {cand_oos_dd}%)."
    )
    if should_promote:
        notes += " Promoted to new audited strategy version."
    else:
        notes += " Retained incumbent parameters (did not clear promotion gate)."

    return {
        "epochNum": epoch_num,
        "strategyId": strategy["id"],
        "strategyName": strategy.get("name", ""),
        "strategyKey": strategy.get("key", "momentum"),
        "regimeContext": regime_label,
        "incumbentScore": incumbent_score,
        "candidateScore": best_score,
        "incumbentOosSharpe": inc_oos_sharpe,
        "candidateOosSharpe": cand_oos_sharpe,
        "candidateOosReturnPct": cand_oos_ret,
        "candidateOosDrawdownPct": cand_oos_dd,
        "verdict": cand_verdict,
        "shouldPromote": should_promote,
        "candidateLabel": best_cand["label"],
        "candidateParameters": best_cand["params"],
        "incumbentParameters": copy.deepcopy(strategy.get("parameters") or {}),
        "notes": notes,
    }
