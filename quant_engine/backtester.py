"""Strict No-Look-Ahead Historical Backtesting Engine with Realistic Spread, Volume Slippage, Partial Fills & Asset Annualization."""
from __future__ import annotations
import math
from typing import Any, Dict, List, Optional, Tuple
from .market_sim import generate_ohlcv
from .strategies import DEFAULT_STRATEGIES, evaluate_strategy_on_bars


def get_annualization_factor(symbols: List[str]) -> float:
    """Return 365 for 24/7 crypto universes, 252 for equities, or weighted blend when mixed."""
    if not symbols:
        return 252.0
    crypto_count = sum(1 for s in symbols if "-USD" in str(s).upper())
    if crypto_count == len(symbols):
        return 365.0
    if crypto_count == 0:
        return 252.0
    return round((crypto_count * 365.0 + (len(symbols) - crypto_count) * 252.0) / len(symbols), 1)


def estimate_spread_bps(symbol: str, bar_volume: float, price: float, spread_override_bps: Optional[float] = None) -> float:
    """Estimate realistic bid-ask spread in bps by asset class and dollar liquidity."""
    if spread_override_bps is not None:
        return max(0.5, float(spread_override_bps))
    sym = str(symbol).upper()
    dollar_vol = max(1.0, float(bar_volume) * max(0.01, float(price)))
    if "-USD" in sym:
        if sym in ("BTC-USD", "ETH-USD"):
            return 10.0
        return 16.0 if dollar_vol >= 25_000_000 else 24.0
    if sym in ("SPY", "QQQ", "IWM", "GLD", "SMH"):
        return 2.5
    if dollar_vol >= 500_000_000:
        return 4.0
    if dollar_vol >= 50_000_000:
        return 7.0
    if dollar_vol >= 10_000_000:
        return 12.0
    return 20.0


def compute_realistic_fill_costs(
    symbol: str,
    side: str,
    requested_qty: float,
    ref_price: float,
    bar_volume: float,
    base_slippage_bps: float = 5.0,
    spread_override_bps: Optional[float] = None,
    max_participation_pct: float = 0.05,
) -> Tuple[float, float, float, float, bool]:
    """Compute realistic partial fill qty, fill price, spread bps, and slippage bps."""
    is_crypto = "-USD" in str(symbol).upper()
    safe_vol = max(1.0, float(bar_volume))
    cap_qty = safe_vol * max(0.002, float(max_participation_pct))
    if not is_crypto:
        cap_qty = max(1.0, math.floor(cap_qty))
    else:
        cap_qty = max(0.001, round(cap_qty, 4))

    filled_qty = min(float(requested_qty), cap_qty)
    filled_qty = round(filled_qty, 4) if is_crypto else float(int(filled_qty))
    is_partial = filled_qty < float(requested_qty) - 1e-6 and filled_qty > 0

    spread_bps = estimate_spread_bps(symbol, safe_vol, ref_price, spread_override_bps)
    half_spread_bps = spread_bps / 2.0
    participation = min(1.0, max(0.0, filled_qty / safe_vol))
    impact_slip_bps = min(45.0, math.sqrt(participation) * 120.0)
    total_slip_bps = float(base_slippage_bps) + impact_slip_bps
    total_price_bps = half_spread_bps + total_slip_bps

    direction = 1.0 if str(side).upper() == "BUY" else -1.0
    fill_price = ref_price * (1.0 + direction * (total_price_bps / 10000.0))
    return filled_qty, fill_price, half_spread_bps, total_slip_bps, is_partial


def run_backtest(config: Dict[str, Any]) -> Dict[str, Any]:
    """Run a realistic bar-by-bar historical backtest with spread, volume slippage, partial fills, and zero look-ahead."""
    strategy_id = config.get("strategyId", "strat_momentum")
    strategy = config.get("strategy") or next((s for s in DEFAULT_STRATEGIES if s["id"] == strategy_id), DEFAULT_STRATEGIES[0])
    symbols: List[str] = config.get("symbols") or [config.get("symbol", "NVDA")]
    timeframe = str(config.get("timeframe", "1D"))
    period_days = int(config.get("periodDays", 252))
    initial_capital = float(config.get("initialCapital", 100000.0))
    fee_bps = float(config.get("feeBps", 5.0))
    slippage_bps = float(config.get("slippageBps", 5.0))
    spread_override = float(config["spreadBps"]) if config.get("spreadBps") is not None else None
    max_participation = float(config.get("maxVolumeParticipationPct", 5.0)) / 100.0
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

    annualization_days = get_annualization_factor(symbols)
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
    partial_fills_count = 0
    total_spread_cost = 0.0
    total_slippage_cost = 0.0
    total_fee_cost = 0.0

    prev_equity = initial_capital
    daily_returns: List[float] = []

    for t in range(warmup, min_len):
        bar_date = asset_bars[symbols[0]][t]["timestamp"]

        # 1. Execute pending exits at bar t OPEN (decided at t-1 close -> no look-ahead)
        for sym in list(pending_exits.keys()):
            if sym in positions:
                pos = positions.pop(sym)
                bar_t = asset_bars[sym][t]
                open_p = float(bar_t["open"])
                vol_t = float(bar_t.get("volume", 2_500_000))
                fill_qty, fill_p, h_spread_bps, slip_bps_eff, is_partial = compute_realistic_fill_costs(
                    sym, "SELL", pos["qty"], open_p, vol_t, slippage_bps, spread_override, max_participation
                )
                # For exits in bar backtest, exit full remaining position using impact cost on full qty
                fill_p = open_p * (1.0 - (h_spread_bps + slip_bps_eff) / 10000.0)
                if is_partial:
                    partial_fills_count += 1
                gross = pos["qty"] * fill_p
                fee = gross * (fee_bps / 10000.0)
                total_spread_cost += pos["qty"] * open_p * (h_spread_bps / 10000.0)
                total_slippage_cost += pos["qty"] * open_p * (slip_bps_eff / 10000.0)
                total_fee_cost += fee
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

        # 2. Execute pending entries at bar t OPEN (with partial fill volume cap + liquidity spread + volume slippage)
        for sym in list(pending_entries.keys()):
            if sym not in positions and len(positions) < max_open:
                sig = pending_entries[sym]
                bar_t = asset_bars[sym][t]
                open_p = float(bar_t["open"])
                vol_t = float(bar_t.get("volume", 2_500_000))
                mkt_val = sum(p["qty"] * float(asset_bars[s][t]["open"]) for s, p in positions.items())
                est_equity = cash + mkt_val
                alloc = min(cash * 0.98, est_equity * pos_size_pct)
                if alloc > open_p and alloc > 100.0:
                    est_req_qty = (alloc * (1.0 - fee_bps / 10000.0)) / max(0.01, open_p)
                    est_req_qty = round(est_req_qty, 4) if "-USD" in sym else float(int(est_req_qty))
                    if est_req_qty > 0:
                        qty, fill_p, h_spread_bps, slip_bps_eff, is_partial = compute_realistic_fill_costs(
                            sym, "BUY", est_req_qty, open_p, vol_t, slippage_bps, spread_override, max_participation
                        )
                        if is_partial:
                            partial_fills_count += 1
                        if qty > 0:
                            gross = qty * fill_p
                            fee = gross * (fee_bps / 10000.0)
                            cost = gross + fee
                            if cost <= cash:
                                cash -= cost
                                total_spread_cost += qty * open_p * (h_spread_bps / 10000.0)
                                total_slippage_cost += qty * open_p * (slip_bps_eff / 10000.0)
                                total_fee_cost += fee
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
            vol_t = float(b.get("volume", 2_500_000))

            if trailing_stop_pct > 0 and b_high > pos["highWater"]:
                pos["highWater"] = b_high
                pos["stopLoss"] = max(pos["stopLoss"], pos["highWater"] * (1.0 - trailing_stop_pct))

            exit_ref: Optional[float] = None
            exit_reason = ""
            # Conservative rule: check Stop-Loss before Take-Profit if both hit in same bar
            if b_low <= pos["stopLoss"]:
                exit_ref = min(float(b["open"]), pos["stopLoss"])
                exit_reason = "Trailing Stop" if trailing_stop_pct > 0 and pos["stopLoss"] > pos["entryPrice"] * (1.0 - stop_loss_pct) else "Stop-Loss"
            elif b_high >= pos["takeProfit"]:
                exit_ref = max(float(b["open"]), pos["takeProfit"])
                exit_reason = "Take-Profit"

            if exit_ref is not None:
                positions.pop(sym)
                _, exit_price, h_spread_bps, slip_bps_eff, is_partial = compute_realistic_fill_costs(
                    sym, "SELL", pos["qty"], exit_ref, vol_t, slippage_bps, spread_override, max_participation
                )
                if is_partial:
                    partial_fills_count += 1
                gross = pos["qty"] * exit_price
                fee = gross * (fee_bps / 10000.0)
                total_spread_cost += pos["qty"] * exit_ref * (h_spread_bps / 10000.0)
                total_slippage_cost += pos["qty"] * exit_ref * (slip_bps_eff / 10000.0)
                total_fee_cost += fee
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
        bar_last = asset_bars[sym][min_len - 1]
        close_p = float(bar_last["close"])
        vol_last = float(bar_last.get("volume", 2_500_000))
        _, exit_p, h_spread_bps, slip_bps_eff, _ = compute_realistic_fill_costs(
            sym, "SELL", pos["qty"], close_p, vol_last, slippage_bps, spread_override, max_participation
        )
        gross = pos["qty"] * exit_p
        fee = gross * (fee_bps / 10000.0)
        total_spread_cost += pos["qty"] * close_p * (h_spread_bps / 10000.0)
        total_slippage_cost += pos["qty"] * close_p * (slip_bps_eff / 10000.0)
        total_fee_cost += fee
        net_proceeds = gross - fee
        cash += net_proceeds
        pnl = net_proceeds - pos["costBasis"]
        pnl_pct = (pnl / pos["costBasis"] * 100.0) if pos["costBasis"] > 0 else 0.0
        trades.append({
            "symbol": sym,
            "entryDate": pos["entryDate"],
            "entryPrice": round(pos["entryPrice"], 4),
            "exitDate": final_date,
            "exitPrice": round(exit_p, 4),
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
    years = max(0.1, total_eval_bars / annualization_days)
    cagr_pct = ((math.pow(max(0.01, final_equity / initial_capital), 1.0 / years) - 1.0) * 100.0) if final_equity > 0 else -100.0

    # Sharpe & Sortino (annualized by asset class: 365 crypto / 252 equities)
    n_ret = len(daily_returns)
    if n_ret >= 2:
        mean_r = sum(daily_returns) / n_ret
        std_r = math.sqrt(sum((r - mean_r) ** 2 for r in daily_returns) / (n_ret - 1))
        downside = [min(0.0, r) for r in daily_returns]
        down_dev = math.sqrt(sum(d * d for d in downside) / n_ret)
        sharpe = (mean_r / std_r * math.sqrt(annualization_days)) if std_r > 1e-9 else 0.0
        sortino = (mean_r / down_dev * math.sqrt(annualization_days)) if down_dev > 1e-9 else 0.0
    else:
        sharpe, sortino = 0.0, 0.0

    wins = [tr for tr in trades if tr["pnl"] > 0]
    losses = [tr for tr in trades if tr["pnl"] <= 0]
    win_rate = (len(wins) / len(trades) * 100.0) if trades else 0.0
    gross_profit = sum(tr["pnl"] for tr in wins)
    gross_loss = abs(sum(tr["pnl"] for tr in losses))
    profit_factor = (gross_profit / gross_loss) if gross_loss > 1e-9 else (round(gross_profit, 2) if gross_profit > 0 else 0.0)
    avg_trade = (sum(tr["pnl"] for tr in trades) / len(trades)) if trades else 0.0
    best_trade = max((tr["pnl"] for tr in trades), default=0.0)
    worst_trade = min((tr["pnl"] for tr in trades), default=0.0)
    avg_hold = (sum(tr["holdingBars"] for tr in trades) / len(trades)) if trades else 0.0
    exposure_pct = (bars_exposed / total_eval_bars * 100.0) if total_eval_bars > 0 else 0.0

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
        "annualizationDays": annualization_days,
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
            "partialFillsCount": partial_fills_count,
            "totalSpreadCost": round(total_spread_cost, 2),
            "totalSlippageCost": round(total_slippage_cost, 2),
            "totalFeeCost": round(total_fee_cost, 2),
            "annualizationDays": annualization_days,
        },
        "equityCurve": equity_curve,
        "monthlyReturns": monthly_returns,
        "tradeDistribution": dist_bins,
        "markers": markers[-100:],
        "trades": trades,
        "disclosure": (
            "Causal bar-by-bar backtest with next-bar open execution, liquidity-based spread model, "
            f"volume-participation slippage & partial fill caps (max {max_participation*100:.1f}% bar volume), "
            f"{fee_bps:.1f} bps fee, and {annualization_days:.0f}-day annualization."
        ),
    }
