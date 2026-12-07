"""Strict No-Look-Ahead Historical Backtesting Engine."""
from __future__ import annotations
import math
from typing import Any, Dict, List, Optional
from .market_sim import generate_ohlcv
from .strategies import DEFAULT_STRATEGIES, evaluate_strategy_on_bars


def run_backtest(config: Dict[str, Any]) -> Dict[str, Any]:
    """Run a realistic bar-by-bar historical backtest with fees, slippage, SL/TP/trailing stops, and zero look-ahead bias."""
    strategy_id = config.get("strategyId", "strat_momentum")
    strategy = config.get("strategy") or next((s for s in DEFAULT_STRATEGIES if s["id"] == strategy_id), DEFAULT_STRATEGIES[0])
    symbols: List[str] = config.get("symbols") or [config.get("symbol", "NVDA")]
    timeframe = str(config.get("timeframe", "1D"))
    period_days = int(config.get("periodDays", 252))
    initial_capital = float(config.get("initialCapital", 100000.0))
    fee_bps = float(config.get("feeBps", 5.0))           # 5 bps = 0.05%
    slippage_bps = float(config.get("slippageBps", 5.0)) # 5 bps = 0.05%
    pos_size_pct = float(config.get("positionSizePct", 20.0)) / 100.0
    stop_loss_pct = float(config.get("stopLossPct", strategy.get("parameters", {}).get("stopLossPct", 3.5))) / 100.0
    take_profit_pct = float(config.get("takeProfitPct", strategy.get("parameters", {}).get("takeProfitPct", 9.0))) / 100.0
    trailing_stop_pct = float(config.get("trailingStopPct", 0.0)) / 100.0
    max_open = int(config.get("maxOpenPositions", 5))
    external_bars: Dict[str, List[Dict[str, Any]]] = config.get("externalBars") or {}

    warmup = 55
    total_bars_needed = period_days + warmup

    bench_bars = external_bars.get("SPY") or generate_ohlcv("SPY", days=total_bars_needed, timeframe=timeframe)
    asset_bars: Dict[str, List[Dict[str, Any]]] = {}
    for sym in symbols:
        if sym in external_bars and len(external_bars[sym]) > warmup + 10:
            asset_bars[sym] = external_bars[sym][-total_bars_needed:]
        else:
            asset_bars[sym] = generate_ohlcv(sym, days=total_bars_needed, timeframe=timeframe)

    min_len = min(len(b) for b in asset_bars.values())
    if min_len <= warmup + 5:
        return {"error": "Insufficient bar history for requested backtest period."}

    cash = initial_capital
    positions: Dict[str, Dict[str, Any]] = {}
    pending_entries: Dict[str, Dict[str, Any]] = {}
    pending_exits: Dict[str, str] = {}
    trades: List[Dict[str, Any]] = []
    equity_curve: List[Dict[str, Any]] = []
    markers: List[Dict[str, Any]] = []
    monthly_buckets: Dict[str, float] = {}

    peak_equity = initial_capital
    max_dd_pct = 0.0
    bars_exposed = 0
    total_eval_bars = min_len - warmup

    prev_equity = initial_capital
    daily_returns: List[float] = []

    for t in range(warmup, min_len):
        bar_date = asset_bars[symbols[0]][t]["timestamp"]

        # 1. Execute pending exits at bar t OPEN (decided at t-1 close -> no look-ahead)
        for sym in list(pending_exits.keys()):
            if sym in positions:
                pos = positions.pop(sym)
                open_p = float(asset_bars[sym][t]["open"])
                fill_p = open_p * (1.0 - slippage_bps / 10000.0)
                gross = pos["qty"] * fill_p
                fee = gross * (fee_bps / 10000.0)
                net_proceeds = gross - fee
                cash += net_proceeds
                pnl = net_proceeds - pos["costBasis"]
                pnl_pct = (pnl / pos["costBasis"] * 100.0) if pos["costBasis"] > 0 else 0.0
                trades.append({
                    "symbol": sym,
                    "entryDate": pos["entryDate"],
                    "entryPrice": round(pos["entryPrice"], 4),
                    "exitDate": bar_date,
                    "exitPrice": round(fill_p, 4),
                    "qty": round(pos["qty"], 4),
                    "fees": round(pos["entryFee"] + fee, 2),
                    "pnl": round(pnl, 2),
                    "pnlPct": round(pnl_pct, 2),
                    "holdingBars": t - pos["entryIdx"],
                    "exitReason": pending_exits[sym],
                    "entryReason": pos["entryReason"],
                })
                markers.append({"date": bar_date, "symbol": sym, "side": "SELL", "price": round(fill_p, 4), "reason": pending_exits[sym]})
            pending_exits.pop(sym, None)

        # 2. Execute pending entries at bar t OPEN
        for sym in list(pending_entries.keys()):
            if sym not in positions and len(positions) < max_open:
                sig = pending_entries[sym]
                open_p = float(asset_bars[sym][t]["open"])
                fill_p = open_p * (1.0 + slippage_bps / 10000.0)
                # Compute current equity estimate for sizing
                mkt_val = sum(p["qty"] * float(asset_bars[s][t]["open"]) for s, p in positions.items())
                est_equity = cash + mkt_val
                alloc = min(cash * 0.98, est_equity * pos_size_pct)
                if alloc > fill_p and alloc > 100.0:
                    fee = alloc * (fee_bps / 10000.0)
                    qty = (alloc - fee) / fill_p
                    if "-USD" not in sym:
                        qty = float(int(qty))
                    else:
                        qty = round(qty, 4)
                    if qty > 0:
                        cost = qty * fill_p + fee
                        cash -= cost
                        sl_p = fill_p * (1.0 - stop_loss_pct)
                        tp_p = fill_p * (1.0 + take_profit_pct)
                        positions[sym] = {
                            "qty": qty,
                            "entryPrice": fill_p,
                            "entryDate": bar_date,
                            "entryIdx": t,
                            "entryFee": fee,
                            "costBasis": cost,
                            "stopLoss": sl_p,
                            "takeProfit": tp_p,
                            "highWater": fill_p,
                            "entryReason": sig["reason"],
                        }
                        markers.append({"date": bar_date, "symbol": sym, "side": "BUY", "price": round(fill_p, 4), "reason": sig["reason"]})
            pending_entries.pop(sym, None)

        # 3. Intra-bar Stop-Loss / Trailing-Stop / Take-Profit management on bar t
        for sym in list(positions.keys()):
            pos = positions[sym]
            b = asset_bars[sym][t]
            b_low = float(b["low"])
            b_high = float(b["high"])
            b_close = float(b["close"])

            if trailing_stop_pct > 0 and b_high > pos["highWater"]:
                pos["highWater"] = b_high
                pos["stopLoss"] = max(pos["stopLoss"], pos["highWater"] * (1.0 - trailing_stop_pct))

            exit_price: Optional[float] = None
            exit_reason = ""
            # Conservative rule: check Stop-Loss before Take-Profit if both hit in same bar
            if b_low <= pos["stopLoss"]:
                exit_price = min(float(b["open"]), pos["stopLoss"]) * (1.0 - slippage_bps / 10000.0)
                exit_reason = "Trailing Stop" if trailing_stop_pct > 0 and pos["stopLoss"] > pos["entryPrice"] * (1.0 - stop_loss_pct) else "Stop-Loss"
            elif b_high >= pos["takeProfit"]:
                exit_price = max(float(b["open"]), pos["takeProfit"]) * (1.0 - slippage_bps / 10000.0)
                exit_reason = "Take-Profit"

            if exit_price is not None:
                positions.pop(sym)
                gross = pos["qty"] * exit_price
                fee = gross * (fee_bps / 10000.0)
                net_proceeds = gross - fee
                cash += net_proceeds
                pnl = net_proceeds - pos["costBasis"]
                pnl_pct = (pnl / pos["costBasis"] * 100.0) if pos["costBasis"] > 0 else 0.0
                trades.append({
                    "symbol": sym,
                    "entryDate": pos["entryDate"],
                    "entryPrice": round(pos["entryPrice"], 4),
                    "exitDate": bar_date,
                    "exitPrice": round(exit_price, 4),
                    "qty": round(pos["qty"], 4),
                    "fees": round(pos["entryFee"] + fee, 2),
                    "pnl": round(pnl, 2),
                    "pnlPct": round(pnl_pct, 2),
                    "holdingBars": t - pos["entryIdx"],
                    "exitReason": exit_reason,
                    "entryReason": pos["entryReason"],
                })
                markers.append({"date": bar_date, "symbol": sym, "side": "SELL", "price": round(exit_price, 4), "reason": exit_reason})

        # 4. Evaluate strategy at bar t CLOSE using ONLY bars[0 : t+1] (Zero look-ahead)
        if t < min_len - 1:
            for sym in symbols:
                slice_bars = asset_bars[sym][: t + 1]
                bench_slice = bench_bars[: t + 1]
                has_pos = sym in positions
                sig = evaluate_strategy_on_bars(strategy, slice_bars, bench_slice, has_open_position=has_pos)
                if has_pos and sig["action"] == "SELL":
                    pending_exits[sym] = sig["reason"]
                elif not has_pos and sig["action"] == "BUY":
                    pending_entries[sym] = sig

        # 5. Mark-to-market equity at bar t CLOSE
        pos_value = sum(p["qty"] * float(asset_bars[s][t]["close"]) for s, p in positions.items())
        if positions:
            bars_exposed += 1
        equity = cash + pos_value
        if equity > peak_equity:
            peak_equity = equity
        dd_pct = ((peak_equity - equity) / peak_equity * 100.0) if peak_equity > 0 else 0.0
        if dd_pct > max_dd_pct:
            max_dd_pct = dd_pct

        bar_ret = ((equity - prev_equity) / prev_equity) if prev_equity > 0 else 0.0
        daily_returns.append(bar_ret)
        prev_equity = equity

        month_key = bar_date[:7]
        monthly_buckets[month_key] = monthly_buckets.get(month_key, 0.0) + bar_ret * 100.0

        bench_start = float(bench_bars[warmup]["close"])
        bench_now = float(bench_bars[t]["close"])
        bench_equity = initial_capital * (bench_now / bench_start) if bench_start > 0 else initial_capital

        equity_curve.append({
            "date": bar_date,
            "equity": round(equity, 2),
            "benchmarkEquity": round(bench_equity, 2),
            "drawdownPct": round(-dd_pct, 2),
            "cash": round(cash, 2),
        })

    # Close any open position at final bar for accounting completeness (marked End-of-Test)
    final_date = asset_bars[symbols[0]][min_len - 1]["timestamp"]
    for sym, pos in list(positions.items()):
        close_p = float(asset_bars[sym][min_len - 1]["close"])
        gross = pos["qty"] * close_p
        fee = gross * (fee_bps / 10000.0)
        net_proceeds = gross - fee
        cash += net_proceeds
        pnl = net_proceeds - pos["costBasis"]
        pnl_pct = (pnl / pos["costBasis"] * 100.0) if pos["costBasis"] > 0 else 0.0
        trades.append({
            "symbol": sym,
            "entryDate": pos["entryDate"],
            "entryPrice": round(pos["entryPrice"], 4),
            "exitDate": final_date,
            "exitPrice": round(close_p, 4),
            "qty": round(pos["qty"], 4),
            "fees": round(pos["entryFee"] + fee, 2),
            "pnl": round(pnl, 2),
            "pnlPct": round(pnl_pct, 2),
            "holdingBars": (min_len - 1) - pos["entryIdx"],
            "exitReason": "End of Backtest Window",
            "entryReason": pos["entryReason"],
        })

    final_equity = equity_curve[-1]["equity"] if equity_curve else initial_capital
    total_return_pct = ((final_equity - initial_capital) / initial_capital * 100.0) if initial_capital > 0 else 0.0
    years = max(0.1, total_eval_bars / 252.0)
    cagr_pct = ((math.pow(max(0.01, final_equity / initial_capital), 1.0 / years) - 1.0) * 100.0) if final_equity > 0 else -100.0

    # Sharpe & Sortino (annualized)
    n_ret = len(daily_returns)
    if n_ret >= 2:
        mean_r = sum(daily_returns) / n_ret
        std_r = math.sqrt(sum((r - mean_r) ** 2 for r in daily_returns) / (n_ret - 1))
        downside = [min(0.0, r) for r in daily_returns]
        down_dev = math.sqrt(sum(d * d for d in downside) / n_ret)
        sharpe = (mean_r / std_r * math.sqrt(252.0)) if std_r > 1e-9 else 0.0
        sortino = (mean_r / down_dev * math.sqrt(252.0)) if down_dev > 1e-9 else 0.0
    else:
        sharpe, sortino = 0.0, 0.0

    wins = [tr for tr in trades if tr["pnl"] > 0]
    losses = [tr for tr in trades if tr["pnl"] <= 0]
    win_rate = (len(wins) / len(trades) * 100.0) if trades else 0.0
    gross_profit = sum(tr["pnl"] for tr in wins)
    gross_loss = abs(sum(tr["pnl"] for tr in losses))
    profit_factor = (gross_profit / gross_loss) if gross_loss > 0 else (round(gross_profit, 2) if gross_profit > 0 else 0.0)
    avg_trade = (sum(tr["pnl"] for tr in trades) / len(trades)) if trades else 0.0
    best_trade = max((tr["pnl"] for tr in trades), default=0.0)
    worst_trade = min((tr["pnl"] for tr in trades), default=0.0)
    avg_hold = (sum(tr["holdingBars"] for tr in trades) / len(trades)) if trades else 0.0
    exposure_pct = (bars_exposed / total_eval_bars * 100.0) if total_eval_bars > 0 else 0.0

    # Trade return distribution buckets
    dist_bins = [
        {"bucket": "< -5%", "count": 0},
        {"bucket": "-5% to -2%", "count": 0},
        {"bucket": "-2% to 0%", "count": 0},
        {"bucket": "0% to 2%", "count": 0},
        {"bucket": "2% to 5%", "count": 0},
        {"bucket": "> 5%", "count": 0},
    ]
    for tr in trades:
        p = tr["pnlPct"]
        if p < -5:
            dist_bins[0]["count"] += 1
        elif p < -2:
            dist_bins[1]["count"] += 1
        elif p <= 0:
            dist_bins[2]["count"] += 1
        elif p <= 2:
            dist_bins[3]["count"] += 1
        elif p <= 5:
            dist_bins[4]["count"] += 1
        else:
            dist_bins[5]["count"] += 1

    monthly_returns = [{"month": k, "returnPct": round(v, 2)} for k, v in sorted(monthly_buckets.items())]

    return {
        "strategyId": strategy.get("id"),
        "strategyName": strategy.get("name"),
        "strategyVersion": strategy.get("version", 1),
        "symbols": symbols,
        "timeframe": timeframe,
        "periodBars": total_eval_bars,
        "initialCapital": initial_capital,
        "finalEquity": round(final_equity, 2),
        "metrics": {
            "totalReturnPct": round(total_return_pct, 2),
            "annualizedReturnPct": round(cagr_pct, 2),
            "cagrPct": round(cagr_pct, 2),
            "maxDrawdownPct": round(max_dd_pct, 2),
            "sharpeRatio": round(sharpe, 2),
            "sortinoRatio": round(sortino, 2),
            "winRatePct": round(win_rate, 1),
            "numTrades": len(trades),
            "profitFactor": round(profit_factor, 2),
            "avgTradeDollars": round(avg_trade, 2),
            "bestTradeDollars": round(best_trade, 2),
            "worstTradeDollars": round(worst_trade, 2),
            "avgHoldingBars": round(avg_hold, 1),
            "exposurePct": round(exposure_pct, 1),
        },
        "equityCurve": equity_curve,
        "monthlyReturns": monthly_returns,
        "tradeDistribution": dist_bins,
        "markers": markers[-100:],
        "trades": trades,
        "disclosure": (
            "Simulated historical backtest evaluated strictly bar-by-bar with zero look-ahead bias "
            f"(next-bar open execution, {fee_bps:.1f} bps fee, {slippage_bps:.1f} bps slippage). "
            "Dataset uses simulated demo OHLCV unless live historical feeds are connected. "
            "Positive historical performance in a single test window does not guarantee future profitability."
        ),
    }
