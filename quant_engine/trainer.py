"""Autonomous Walk-Forward Self-Training & Parameter Optimization Engine."""
from __future__ import annotations
import copy
import json
import math
import random
from typing import Any, Dict, List, Optional
from .indicators import compute_all_indicators
from .regime import classify_regime
from .validator import _simulate_slice, run_strategy_validation, validate_real_external_bars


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


def _compute_search_fitness(sim_res: Dict[str, Any]) -> float:
    """Rank search-window candidates strictly without peeking at the holdout window."""
    sharpe = float(sim_res.get("sharpeRatio", 0.0))
    ret = max(-25.0, min(35.0, float(sim_res.get("returnPct", 0.0))))
    pf = min(5.0, float(sim_res.get("profitFactor", 0.0)))
    dd = float(sim_res.get("maxDrawdownPct", 0.0))
    trades = int(sim_res.get("numTrades", 0))
    sample_bonus = 6.0 if trades >= 12 else (-15.0 if trades < 4 else 0.0)
    return round(sharpe * 28.0 + ret + pf * 2.5 - dd * 1.5 + sample_bonus, 4)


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


def _sample_bounded_random_variant(key: str, base: Dict[str, Any], rng: random.Random, scale: float) -> Dict[str, Any]:
    """Perturb parameters smoothly around incumbent within risk-safe clamped bounds."""
    c = copy.deepcopy(base)
    c["stopLossPct"] = float(base.get("stopLossPct", 3.5)) * rng.uniform(max(0.55, 1.0 - 0.35 * scale), min(1.5, 1.0 + 0.35 * scale))
    c["takeProfitPct"] = float(base.get("takeProfitPct", 9.0)) * rng.uniform(max(0.65, 1.0 - 0.35 * scale), min(1.6, 1.0 + 0.45 * scale))
    if "atrStopMult" in c:
        c["atrStopMult"] = float(base.get("atrStopMult", 2.0)) * rng.uniform(0.75, 1.30)

    if key == "momentum":
        c["minReturn20dPct"] = float(base.get("minReturn20dPct", 4.0)) + rng.uniform(-2.5 * scale, 3.0 * scale)
        c["minRvol"] = float(base.get("minRvol", 1.15)) + rng.uniform(-0.25 * scale, 0.35 * scale)
        c["rsiMin"] = float(base.get("rsiMin", 50)) + rng.randint(-10, 8)
        c["rsiMax"] = float(base.get("rsiMax", 74)) + rng.randint(-8, 9)
    elif key == "trend_following":
        c["fastPeriod"] = int(base.get("fastPeriod", 12)) + rng.randint(-5, 7)
        c["slowPeriod"] = int(base.get("slowPeriod", 26)) + rng.randint(-8, 14)
        c["minTrendStrength"] = float(base.get("minTrendStrength", 58)) + rng.randint(-12, 12)
    elif key == "breakout":
        c["lookbackBars"] = int(base.get("lookbackBars", 20)) + rng.randint(-8, 14)
        c["minRvol"] = float(base.get("minRvol", 1.25)) + rng.uniform(-0.25 * scale, 0.45 * scale)
    elif key == "mean_reversion":
        c["zScoreEntry"] = float(base.get("zScoreEntry", -1.65)) + rng.uniform(-0.65 * scale, 0.55 * scale)
        c["rsiOversold"] = float(base.get("rsiOversold", 36)) + rng.randint(-8, 8)
        c["rsiExit"] = float(base.get("rsiExit", 58)) + rng.randint(-6, 10)
    elif key == "rsi_strategy":
        c["oversold"] = float(base.get("oversold", 38)) + rng.randint(-8, 7)
        c["overbought"] = float(base.get("overbought", 72)) + rng.randint(-7, 9)
        c["trendFilterPeriod"] = int(base.get("trendFilterPeriod", 50)) + rng.randint(-20, 25)
    elif key == "ma_crossover":
        c["fastPeriod"] = int(base.get("fastPeriod", 10)) + rng.randint(-4, 8)
        c["slowPeriod"] = int(base.get("slowPeriod", 30)) + rng.randint(-10, 18)
    elif key == "relative_strength":
        c["minExcessReturnPct"] = float(base.get("minExcessReturnPct", 3.5)) + rng.uniform(-1.8 * scale, 2.5 * scale)
        c["minTrendStrength"] = float(base.get("minTrendStrength", 55)) + rng.randint(-10, 12)
    else:
        c["minMomentum"] = float(base.get("minMomentum", 58)) + rng.randint(-10, 12)
        c["rsiMin"] = float(base.get("rsiMin", 40)) + rng.randint(-8, 8)
        c["rsiMax"] = float(base.get("rsiMax", 70)) + rng.randint(-8, 8)

    return _clamp_params(key, c)


def generate_candidate_variants(
    strategy: Dict[str, Any],
    epoch_num: int,
    regime_label: str,
    num_candidates: int = 44,
) -> List[Dict[str, Any]]:
    """Generate >= 40 deterministic bounded local + random search candidate parameter sets."""
    target = max(40, int(num_candidates))
    key = str(strategy.get("key", "momentum"))
    base = copy.deepcopy(strategy.get("parameters") or {})
    rng = random.Random(f"{strategy.get('id', 's')}:{epoch_num}:{regime_label}")
    is_defensive = regime_label in ("HIGH_VOLATILITY", "HIGH_VOLATILITY_BEAR", "STRONG_BEARISH", "WEAK_BEARISH", "RISK_OFF")

    candidates: List[Dict[str, Any]] = []
    seen: set[str] = set()

    def _add(label: str, raw_params: Dict[str, Any]) -> None:
        clamped = _clamp_params(key, raw_params)
        sig = json.dumps(clamped, sort_keys=True)
        if sig not in seen:
            seen.add(sig)
            candidates.append({"label": label, "params": clamped})

    # 1. Structured local neighborhood grid around incumbent (risk/reward & regime-adapted shifts)
    sl_mults = (0.75, 0.88, 1.0, 1.15) if not is_defensive else (0.68, 0.80, 0.92, 1.0)
    tp_mults = (0.85, 1.0, 1.18, 1.35)
    for sl_m in sl_mults:
        for tp_m in tp_mults:
            c = copy.deepcopy(base)
            c["stopLossPct"] = float(base.get("stopLossPct", 3.5)) * sl_m
            c["takeProfitPct"] = float(base.get("takeProfitPct", 9.0)) * tp_m
            if "atrStopMult" in c and is_defensive:
                c["atrStopMult"] = float(base.get("atrStopMult", 2.0)) * 0.88
            _add(f"Local SLx{sl_m:.2f} TPx{tp_m:.2f}", c)

    # 2. Local sensitivity tightening & loosening steps
    for step_idx, delta in enumerate((-1.0, -0.5, 0.5, 1.0), start=1):
        c = copy.deepcopy(base)
        if key == "momentum":
            c["minReturn20dPct"] = float(base.get("minReturn20dPct", 4.0)) + delta * 1.2
            c["minRvol"] = float(base.get("minRvol", 1.15)) + delta * 0.12
        elif key == "trend_following":
            c["fastPeriod"] = int(base.get("fastPeriod", 12)) + int(delta * 2)
            c["slowPeriod"] = int(base.get("slowPeriod", 26)) + int(delta * 4)
        elif key == "breakout":
            c["lookbackBars"] = int(base.get("lookbackBars", 20)) + int(delta * 4)
            c["minRvol"] = float(base.get("minRvol", 1.25)) + delta * 0.15
        elif key == "mean_reversion":
            c["zScoreEntry"] = float(base.get("zScoreEntry", -1.65)) + delta * 0.25
            c["rsiOversold"] = float(base.get("rsiOversold", 36)) + int(delta * 3)
        elif key == "rsi_strategy":
            c["oversold"] = float(base.get("oversold", 38)) + int(delta * 3)
            c["overbought"] = float(base.get("overbought", 72)) + int(delta * 3)
        elif key == "ma_crossover":
            c["fastPeriod"] = int(base.get("fastPeriod", 10)) + int(delta * 2)
            c["slowPeriod"] = int(base.get("slowPeriod", 30)) + int(delta * 5)
        elif key == "relative_strength":
            c["minExcessReturnPct"] = float(base.get("minExcessReturnPct", 3.5)) + delta * 0.8
            c["minTrendStrength"] = float(base.get("minTrendStrength", 55)) + int(delta * 4)
        else:
            c["minMomentum"] = float(base.get("minMomentum", 58)) + int(delta * 5)
        _add(f"Local Sensitivity #{step_idx}", c)

    # 3. Bounded random search across parameter space until >= target distinct candidates
    attempts = 0
    while len(candidates) < target and attempts < target * 12:
        attempts += 1
        scale = 0.7 if attempts < target else 1.25
        idx = len(candidates) + 1
        _add(
            f"BoundedSearch E{epoch_num}-C{idx}",
            _sample_bounded_random_variant(key, base, rng, scale=scale),
        )

    return candidates


def run_training_epoch(params: Dict[str, Any]) -> Dict[str, Any]:
    """Run one causal walk-forward self-training optimization epoch with holdout isolation."""
    strategy = copy.deepcopy(params.get("strategy") or {})
    if not strategy:
        raise ValueError("strategy payload required for training epoch")

    epoch_num = int(params.get("epochNum", 1))
    symbols: List[str] = params.get("symbols") or ["SPY", "NVDA", "AAPL"]
    timeframe = str(strategy.get("timeframe") or "1D")
    period_days = max(180, min(420, int(params.get("periodDays", 260))))
    external_bars: Dict[str, List[Dict[str, Any]]] = params.get("externalBars") or {}
    min_real_bars = max(60, int(params.get("minRealBars", 250)))
    min_oos_trades = max(2, int(params.get("minOosTrades", 30)))
    dsr_threshold = float(params.get("dsrThreshold", 0.95))
    num_candidates = max(40, int(params.get("numCandidates", 44)))
    fee_bps = float(params.get("feeBps", 5.0))
    slippage_bps = float(params.get("slippageBps", 5.0))
    top_level_simulated = bool(params.get("isSimulated", False)) or str(params.get("dataMode", "")) == "demo_simulated"

    ok_real, status_code, reject_reason = validate_real_external_bars(
        external_bars,
        symbols,
        min_bars=min_real_bars,
        top_level_simulated=top_level_simulated,
    )
    if not ok_real:
        return {
            "epochNum": epoch_num,
            "strategyId": strategy["id"],
            "strategyName": strategy.get("name", ""),
            "strategyKey": strategy.get("key", "momentum"),
            "status": status_code,
            "paused": True,
            "reason": reject_reason,
            "regimeContext": "UNKNOWN",
            "incumbentScore": 0.0,
            "candidateScore": 0.0,
            "incumbentOosSharpe": 0.0,
            "candidateOosSharpe": 0.0,
            "candidateOosReturnPct": 0.0,
            "candidateOosDrawdownPct": 0.0,
            "candidatesEvaluated": 0,
            "holdoutWindowKey": "",
            "deflatedSharpe": {},
            "baselines": {},
            "verdict": "INSUFFICIENT_DATA",
            "shouldPromote": False,
            "candidateLabel": "Rejected (No Live Data)",
            "candidateParameters": copy.deepcopy(strategy.get("parameters") or {}),
            "incumbentParameters": copy.deepcopy(strategy.get("parameters") or {}),
            "notes": reject_reason,
        }

    warmup = 55
    needed = period_days + warmup
    bench_bars = external_bars["SPY"][-needed:]
    bars_by_sym: Dict[str, List[Dict[str, Any]]] = {sym: external_bars[sym][-needed:] for sym in symbols}
    min_len = min(len(bench_bars), min(len(b) for b in bars_by_sym.values()))
    usable = min_len - warmup
    holdout_start_idx = warmup + int(usable * 0.70)

    holdout_start_ts = str(bench_bars[holdout_start_idx]["timestamp"])
    holdout_end_ts = str(bench_bars[min_len - 1]["timestamp"])
    holdout_window_key = f"{strategy['id']}:{timeframe}:{holdout_start_ts}:{holdout_end_ts}"

    used_holdout_keys = set(str(k) for k in (params.get("usedHoldoutKeys") or []))
    if holdout_window_key in used_holdout_keys:
        consume_msg = f"Holdout window {holdout_window_key} was already consumed in an earlier epoch; single-use holdout prevents repeated peeking."
        return {
            "epochNum": epoch_num,
            "strategyId": strategy["id"],
            "strategyName": strategy.get("name", ""),
            "strategyKey": strategy.get("key", "momentum"),
            "status": "HOLDOUT_ALREADY_CONSUMED",
            "paused": False,
            "reason": consume_msg,
            "regimeContext": "UNKNOWN",
            "incumbentScore": 0.0,
            "candidateScore": 0.0,
            "incumbentOosSharpe": 0.0,
            "candidateOosSharpe": 0.0,
            "candidateOosReturnPct": 0.0,
            "candidateOosDrawdownPct": 0.0,
            "candidatesEvaluated": 0,
            "holdoutWindowKey": holdout_window_key,
            "deflatedSharpe": {},
            "baselines": {},
            "verdict": "FAIL",
            "shouldPromote": False,
            "candidateLabel": "Holdout Consumed",
            "candidateParameters": copy.deepcopy(strategy.get("parameters") or {}),
            "incumbentParameters": copy.deepcopy(strategy.get("parameters") or {}),
            "notes": consume_msg,
        }

    regime_info = classify_regime(
        bars=bench_bars[:holdout_start_idx],
        symbol="SPY",
        timeframe="1D",
        is_simulated=False,
    )
    regime_label = str(regime_info.get("regime", "UNKNOWN"))

    # Precompute caches strictly on search window [0 : holdout_start_idx) so candidate search NEVER touches holdout bars
    search_regime_cache: Dict[int, str] = {
        t: (classify_regime(bench_bars[: t + 1], symbol="SPY")["regime"] if t >= 35 else "UNKNOWN")
        for t in range(warmup, holdout_start_idx)
    }
    search_ind_cache: Dict[str, Dict[int, Dict[str, Any]]] = {sym: {} for sym in symbols}
    bench_closes_full = [float(b["close"]) for b in bench_bars]
    for sym in symbols:
        sym_bars = bars_by_sym[sym]
        for t in range(warmup, holdout_start_idx):
            search_ind_cache[sym][t] = compute_all_indicators(sym_bars[: t + 1], bench_closes_full[: t + 1])

    # 1. Generate >= 40 bounded random + local search candidates (+ optional AI Brain proposal)
    variants = generate_candidate_variants(strategy, epoch_num, regime_label, num_candidates=num_candidates)
    ai_cand = params.get("aiCandidate")
    if isinstance(ai_cand, dict) and isinstance(ai_cand.get("params"), dict) and len(ai_cand["params"]) > 0:
        merged_ai = copy.deepcopy(strategy.get("parameters") or {})
        for k, v in ai_cand["params"].items():
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                merged_ai[k] = v
        label = str(ai_cand.get("label") or "AI Brain Hypothesis")[:60]
        variants.append({"label": label, "params": _clamp_params(str(strategy.get("key", "momentum")), merged_ai)})

    # 2. Evaluate ALL candidates STRICTLY on the search slice [warmup, holdout_start_idx)
    search_bars_only = {sym: bars_by_sym[sym][:holdout_start_idx] for sym in symbols}
    search_bench_only = bench_bars[:holdout_start_idx]
    best_cand: Optional[Dict[str, Any]] = None
    best_search_score = -1e9
    trial_sharpes: List[float] = []

    for variant in variants:
        cand_strat = copy.deepcopy(strategy)
        cand_strat["parameters"] = variant["params"]
        sim_res = _simulate_slice(
            cand_strat,
            search_bars_only,
            search_bench_only,
            warmup,
            holdout_start_idx,
            fee_bps=fee_bps,
            slippage_bps=slippage_bps,
            regime_cache=search_regime_cache,
            ind_cache=search_ind_cache,
        )
        trial_sharpes.append(float(sim_res.get("sharpeRatio", 0.0)))
        s_score = _compute_search_fitness(sim_res)
        if s_score > best_search_score:
            best_search_score = s_score
            best_cand = variant

    assert best_cand is not None

    # 3. Single-use holdout check: ONLY the top search finalist and incumbent touch full validation + holdout [holdout_start_idx, min_len)
    incumbent_val = run_strategy_validation({
        "strategyId": strategy["id"],
        "strategy": strategy,
        "symbols": symbols,
        "timeframe": timeframe,
        "periodDays": period_days,
        "walkForwardFolds": 3,
        "feeBps": fee_bps,
        "slippageBps": slippage_bps,
        "externalBars": external_bars,
        "requireRealData": True,
        "minRealBars": min_real_bars,
        "numTrials": 1,
        "minOosTrades": min_oos_trades,
        "dsrThreshold": dsr_threshold,
    })
    incumbent_score = compute_fitness_score(incumbent_val)
    inc_oos = (incumbent_val.get("summary") or {}).get("outOfSample") or {}
    inc_oos_sharpe = float(inc_oos.get("sharpeRatio", 0.0))

    best_strat = copy.deepcopy(strategy)
    best_strat["parameters"] = best_cand["params"]
    best_val = run_strategy_validation({
        "strategyId": strategy["id"],
        "strategy": best_strat,
        "symbols": symbols,
        "timeframe": timeframe,
        "periodDays": period_days,
        "walkForwardFolds": 3,
        "feeBps": fee_bps,
        "slippageBps": slippage_bps,
        "externalBars": external_bars,
        "requireRealData": True,
        "minRealBars": min_real_bars,
        "numTrials": len(variants),
        "minOosTrades": min_oos_trades,
        "dsrThreshold": dsr_threshold,
    })

    best_score = compute_fitness_score(best_val)
    cand_summary = best_val.get("summary") or {}
    cand_oos = cand_summary.get("outOfSample") or {}
    cand_checks = best_val.get("checks") or {}
    cand_dsr = cand_summary.get("deflatedSharpe") or {}
    cand_baselines = cand_summary.get("baselines") or {}

    cand_oos_sharpe = float(cand_oos.get("sharpeRatio", 0.0))
    cand_oos_ret = float(cand_oos.get("returnPct", 0.0))
    cand_oos_dd = float(cand_oos.get("maxDrawdownPct", 0.0))
    cand_oos_trades = int(cand_oos.get("numTrades", 0))
    cand_verdict = str(best_val.get("verdict", "FAIL"))

    # 4. Institutional anti-overfitting holdout promotion gate
    inc_weak = incumbent_val.get("verdict") in ("FAIL", "INSUFFICIENT_DATA") or bool(strategy.get("revalidationRequired"))
    min_margin = 1.0 if inc_weak else 2.0
    should_promote = (
        cand_verdict == "PASS"
        and bool(cand_checks.get("sufficientTrades"))
        and bool(cand_checks.get("oosPositiveExpectancy"))
        and bool(cand_checks.get("deflatedSharpePass"))
        and bool(cand_checks.get("beatsRandomBaseline"))
        and bool(cand_checks.get("beatsBuyHoldSpy"))
        and bool(cand_checks.get("parameterStability"))
        and cand_oos_trades >= min_oos_trades
        and cand_oos_dd <= 15.0
        and best_score >= incumbent_score + min_margin
        and (inc_weak or cand_oos_sharpe >= inc_oos_sharpe - 0.10)
    )

    notes = (
        f"Regime {regime_label} · Search evaluated {len(variants)} candidates strictly pre-holdout; "
        f"best '{best_cand['label']}' scored {best_score} vs incumbent {incumbent_score} "
        f"(Holdout OOS Sharpe {cand_oos_sharpe} vs {inc_oos_sharpe}, DSR {cand_dsr.get('deflatedSharpe', 0.0):.3f}, "
        f"Return {cand_oos_ret}%, DD {cand_oos_dd}%, Trades {cand_oos_trades})."
    )
    if should_promote:
        notes += " Cleared holdout promotion gate -> queued for live-paper Challenger confirmation."
    else:
        notes += " Retained incumbent parameters (did not clear holdout promotion gate)."

    return {
        "epochNum": epoch_num,
        "strategyId": strategy["id"],
        "strategyName": strategy.get("name", ""),
        "strategyKey": strategy.get("key", "momentum"),
        "status": "COMPLETED",
        "paused": False,
        "reason": "",
        "regimeContext": regime_label,
        "incumbentScore": incumbent_score,
        "candidateScore": best_score,
        "incumbentOosSharpe": inc_oos_sharpe,
        "candidateOosSharpe": cand_oos_sharpe,
        "candidateOosReturnPct": cand_oos_ret,
        "candidateOosDrawdownPct": cand_oos_dd,
        "candidatesEvaluated": len(variants),
        "holdoutWindowKey": holdout_window_key,
        "deflatedSharpe": cand_dsr,
        "baselines": cand_baselines,
        "checks": cand_checks,
        "validationSummary": cand_summary,
        "verdict": cand_verdict,
        "shouldPromote": should_promote,
        "candidateLabel": best_cand["label"],
        "candidateParameters": best_cand["params"],
        "incumbentParameters": copy.deepcopy(strategy.get("parameters") or {}),
        "notes": notes,
    }
