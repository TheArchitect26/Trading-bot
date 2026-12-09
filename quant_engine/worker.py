"""Persistent stdin/stdout JSON-RPC worker for the QuantPilot Python Quantitative Engine."""
from __future__ import annotations
import json
import sys
import traceback
from typing import Any, Dict

from .backtester import run_backtest
from .data_integrity import validate_failover_equivalence, validate_ohlcv_bars
from .indicators import compute_all_indicators
from .market_sim import ASSET_UNIVERSE, generate_ohlcv, get_universe_metadata
from .regime import build_regime_overview, classify_regime
from .risk_engine import DEFAULT_RISK_CONFIG, evaluate_trade_risk
from .scanner import run_scan, score_asset
from .strategies import DEFAULT_STRATEGIES, evaluate_strategy_on_bars
from .validator import run_strategy_validation
from .monte_carlo import run_monte_carlo
from .portfolio_intel import analyze_portfolio_intelligence
from .drift import evaluate_strategy_drift
from .execution_sim import simulate_execution
from .trainer import run_training_epoch
from .meta_model import (
    compute_triple_barrier_label,
    extract_feature_vector,
    predict_meta_model,
    train_meta_model,
)


def handle_request(method: str, params: Dict[str, Any]) -> Any:
    if method == "health":
        return {"status": "ok", "engine": "python3", "version": "2.0.0", "universeSize": len(ASSET_UNIVERSE)}

    if method == "defaults":
        return {
            "strategies": DEFAULT_STRATEGIES,
            "riskConfig": DEFAULT_RISK_CONFIG,
            "universe": get_universe_metadata(),
        }

    if method == "scan":
        return run_scan(
            filters=params.get("filters"),
            external_bars=params.get("externalBars"),
            tick_seed_offset=float(params.get("tickOffset", 0.0)),
        )

    if method == "asset_detail":
        symbol = str(params.get("symbol", "NVDA")).upper()
        timeframe = str(params.get("timeframe", "1D"))
        days = int(params.get("days", 180))
        ext = params.get("externalBars") or {}
        bars = ext.get(symbol) or generate_ohlcv(symbol, days=max(260, days), timeframe=timeframe)
        bench = ext.get("SPY") or generate_ohlcv("SPY", days=max(260, days), timeframe=timeframe)
        meta = next((a for a in ASSET_UNIVERSE if a["symbol"] == symbol), {"symbol": symbol, "name": symbol, "assetClass": "stock", "sector": "Custom", "marketCapB": 10.0})
        ind = compute_all_indicators(bars, [float(b["close"]) for b in bench])
        ranked = score_asset(ind, meta)
        strategies = params.get("strategies") or DEFAULT_STRATEGIES
        strat_evals = []
        for s in strategies:
            ev = evaluate_strategy_on_bars(s, bars, bench, has_open_position=False)
            strat_evals.append({
                "strategyId": s["id"],
                "strategyName": s["name"],
                "action": ev["action"],
                "confidence": ev["confidence"],
                "reason": ev["reason"],
                "stopLoss": ev["stopLoss"],
                "takeProfit": ev["takeProfit"],
            })
        return {
            "symbol": symbol,
            "meta": meta,
            "indicators": ind,
            "ranking": ranked,
            "bars": bars[-days:],
            "strategyEvaluations": strat_evals,
            "isSimulated": symbol not in ext,
            "source": "external" if symbol in ext else "demo_sim",
        }

    if method == "evaluate_strategies":
        strategies = params.get("strategies") or DEFAULT_STRATEGIES
        symbols = params.get("symbols") or [a["symbol"] for a in ASSET_UNIVERSE[:25]]
        open_symbols = set(params.get("openSymbols") or [])
        ext = params.get("externalBars") or {}
        tick_offset = float(params.get("tickOffset", 0.0))
        bench = ext.get("SPY") or generate_ohlcv("SPY", days=260, timeframe="1D")
        signals = []
        for s in strategies:
            if not s.get("enabled", True):
                continue
            tf = s.get("timeframe", "1D")
            for sym in symbols:
                jitter = ((hash(sym) % 11) - 5) * 0.0004 * tick_offset
                bars = ext.get(sym) or generate_ohlcv(sym, days=260, timeframe=tf, tick_jitter=jitter)
                has_pos = sym in open_symbols
                ev = evaluate_strategy_on_bars(s, bars, bench, has_open_position=has_pos)
                if ev["action"] in ("BUY", "SELL"):
                    is_ext = sym in ext and len(ext[sym]) >= 30
                    meta = next((a for a in ASSET_UNIVERSE if a["symbol"] == sym), {"symbol": sym, "sector": "Custom", "assetClass": "stock"})
                    signals.append({
                        "symbol": sym,
                        "strategyId": s["id"],
                        "strategyName": s["name"],
                        "action": ev["action"],
                        "confidence": ev["confidence"],
                        "price": ev["price"],
                        "stopLoss": ev["stopLoss"],
                        "takeProfit": ev["takeProfit"],
                        "reason": ev["reason"],
                        "indicators": ev["indicators"],
                        "sector": meta.get("sector", "Other"),
                        "assetClass": meta.get("assetClass", "stock"),
                        "atrPct": round((ev["indicators"].get("atr14", 1.0) / max(0.01, ev["price"])) * 100.0, 2),
                        "isSimulated": not is_ext,
                        "dataSource": "live_api" if is_ext else "demo_sim",
                    })
        signals.sort(key=lambda x: x["confidence"], reverse=True)
        return {"signals": signals}

    if method == "risk_check":
        return evaluate_trade_risk(
            order=params.get("order", {}),
            account=params.get("account", {}),
            positions=params.get("positions", []),
            pending_orders=params.get("pendingOrders", []),
            risk_config=params.get("riskConfig", {}),
            asset_meta=params.get("assetMeta"),
            recent_state=params.get("recentState"),
        )

    if method == "backtest":
        return run_backtest(params)

    if method == "validate_bars":
        bars = params.get("bars")
        symbol = str(params.get("symbol", "SPY")).upper()
        tf = str(params.get("timeframe", "1D"))
        is_sim = bool(params.get("isSimulated", False))
        if bars is None:
            bars = generate_ohlcv(symbol, days=int(params.get("days", 120)), timeframe=tf)
            is_sim = True
        return validate_ohlcv_bars(
            bars=bars,
            symbol=symbol,
            timeframe=tf,
            is_simulated=is_sim,
            reference_now=params.get("referenceNow"),
            max_stale_hours=float(params.get("maxStaleHours", 96.0)),
            max_gap_pct=float(params.get("maxGapPct", 35.0)),
        )

    if method == "validate_failover":
        return validate_failover_equivalence(
            primary_bars=params.get("primaryBars") or [],
            backup_bars=params.get("backupBars") or [],
            primary_symbol=str(params.get("primarySymbol", "")),
            backup_symbol=str(params.get("backupSymbol", "")),
            max_price_diff_pct=float(params.get("maxPriceDiffPct", 2.0)),
            is_simulated=bool(params.get("isSimulated", False)),
        )

    if method == "audit_universe_data":
        symbols = params.get("symbols") or [a["symbol"] for a in ASSET_UNIVERSE]
        ext = params.get("externalBars") or {}
        tf = str(params.get("timeframe", "1D"))
        results = []
        for sym in symbols:
            is_ext = sym in ext
            bars = ext.get(sym) or generate_ohlcv(sym, days=120, timeframe=tf)
            res = validate_ohlcv_bars(bars, symbol=sym, timeframe=tf, is_simulated=not is_ext)
            results.append(res)
        avg_score = round(sum(r["qualityScore"] for r in results) / max(1, len(results)), 1)
        critical_count = sum(1 for r in results if r["criticalFailure"])
        return {
            "checkedCount": len(results),
            "averageQualityScore": avg_score,
            "criticalFailures": critical_count,
            "overallState": "INVALID" if critical_count > 0 else ("WARNING" if avg_score < 95 else "HEALTHY"),
            "results": results,
        }

    if method == "detect_regime":
        symbol = str(params.get("symbol", "SPY")).upper()
        tf = str(params.get("timeframe", "1D"))
        ext = params.get("externalBars") or {}
        is_ext = symbol in ext
        bars = ext.get(symbol) or generate_ohlcv(symbol, days=int(params.get("days", 260)), timeframe=tf)
        bench = ext.get("SPY") or generate_ohlcv("SPY", days=260, timeframe=tf)
        return classify_regime(
            bars=bars,
            symbol=symbol,
            timeframe=tf,
            benchmark_bars=bench,
            breadth_pct=params.get("breadthPct"),
            is_simulated=not is_ext,
        )

    if method == "regime_overview":
        return build_regime_overview(
            symbols=params.get("symbols"),
            external_bars=params.get("externalBars"),
        )

    if method == "validate_strategy":
        return run_strategy_validation(params)

    if method == "monte_carlo":
        return run_monte_carlo(params)

    if method == "portfolio_intelligence":
        return analyze_portfolio_intelligence(params)

    if method == "evaluate_strategy_drift":
        return evaluate_strategy_drift(
            strategy=params.get("strategy") or {},
            trades=params.get("trades") or [],
            validation_baseline=params.get("validationBaseline"),
            account_equity=float(params.get("accountEquity", 100000.0)),
        )

    if method == "simulate_execution":
        return simulate_execution(
            order=params.get("order") or {},
            market=params.get("market") or {},
            config=params.get("config") or {},
        )

    if method == "train_epoch":
        return run_training_epoch(params)

    if method == "extract_features":
        return extract_feature_vector(
            bars=params.get("bars") or [],
            benchmark_bars=params.get("benchmarkBars"),
            symbol=str(params.get("symbol", "")),
            sector=str(params.get("sector", "Other")),
            timestamp=params.get("timestamp"),
        )

    if method == "triple_barrier_label":
        return compute_triple_barrier_label(
            bars=params.get("bars") or [],
            entry_idx=int(params.get("entryIdx", 0)),
            tp_pct=float(params.get("tpPct", 0.04)),
            sl_pct=float(params.get("slPct", 0.02)),
            horizon_bars=int(params.get("horizonBars", 10)),
            round_trip_cost_pct=float(params.get("roundTripCostPct", 0.0015)),
        )

    if method == "meta_train":
        return train_meta_model(params)

    if method == "meta_predict":
        return predict_meta_model(params)

    raise ValueError(f"Unknown method: {method}")


def main() -> None:
    for line in sys.stdin:
        raw = line.strip()
        if not raw:
            continue
        req_id = None
        try:
            payload = json.loads(raw)
            req_id = payload.get("id")
            method = str(payload.get("method", ""))
            params = payload.get("params") or {}
            result = handle_request(method, params)
            sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": result}) + "\n")
            sys.stdout.flush()
        except Exception as exc:
            sys.stdout.write(
                json.dumps({
                    "id": req_id,
                    "ok": False,
                    "error": str(exc),
                    "trace": traceback.format_exc(limit=3),
                }) + "\n"
            )
            sys.stdout.flush()


if __name__ == "__main__":
    main()
