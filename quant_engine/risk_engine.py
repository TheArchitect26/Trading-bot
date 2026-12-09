"""Deterministic Risk Management Engine with Veto Authority.
No AI opinion or strategy signal may bypass these risk controls.
"""
from __future__ import annotations
from typing import Any, Dict, List

DEFAULT_RISK_CONFIG: Dict[str, Any] = {
    "maxRiskPerTradePct": 0.5,       # 0.5% of paper equity
    "maxOpenPositions": 5,           # Max 5 open positions
    "maxDailyLossPct": 2.0,          # 2% daily drawdown halt
    "maxPortfolioDrawdownPct": 5.0,  # 5% max total drawdown halt
    "maxPositionSizePct": 15.0,      # Max 15% of equity in single position
    "maxAssetExposurePct": 15.0,     # Max 15% per asset
    "maxSectorExposurePct": 30.0,    # Max 30% per sector
    "maxSimultaneousOrders": 3,      # Max 3 pending orders
    "minCashReservePct": 20.0,       # Keep >= 20% cash reserve
    "requireStopLoss": True,         # Mandatory stop-loss on every entry
    "requireTakeProfit": True,
    "noLeverage": True,
    "noAveragingDown": True,
    "noUnrestrictedShorting": True,
    "cooldownMinutesAfterLoss": 60,
    "maxConsecutiveLosses": 3,
    "maxVolatilityAtrPct": 8.5,
    "maxPairwiseCorrelation": 0.85,
    "tradingSessionOnly": False,
}


def evaluate_trade_risk(
    order: Dict[str, Any],
    account: Dict[str, Any],
    positions: List[Dict[str, Any]],
    pending_orders: List[Dict[str, Any]],
    risk_config: Dict[str, Any],
    asset_meta: Dict[str, Any] | None = None,
    recent_state: Dict[str, Any] | None = None,
) -> Dict[str, Any]:
    """Validate an intended order against all deterministic risk limits.
    Returns veto status, detailed violations, warnings, and risk-adjusted position sizing.
    """
    cfg = {**DEFAULT_RISK_CONFIG, **(risk_config or {})}
    asset_meta = asset_meta or {}
    recent_state = recent_state or {}

    side = str(order.get("side", "BUY")).upper()
    symbol = str(order.get("symbol", "")).upper()
    qty = float(order.get("qty", 0) or 0)
    price = float(order.get("price", 0) or 0)
    stop_loss = order.get("stopLoss")
    take_profit = order.get("takeProfit")

    equity = float(account.get("totalEquity", account.get("cashBalance", 100000.0)))
    cash = float(account.get("cashBalance", 100000.0))
    daily_pnl = float(account.get("dailyPnl", 0.0))
    peak_equity = float(account.get("peakEquity", equity))
    atr_pct = float(order.get("atrPct", asset_meta.get("atrPct", 2.5)))

    violations: List[str] = []
    warnings: List[str] = []

    # 1. Sell / exit orders reducing existing long positions are always allowed (risk-reducing!)
    existing_pos = next((p for p in positions if str(p.get("symbol", "")).upper() == symbol), None)
    if side == "SELL":
        if not existing_pos or float(existing_pos.get("qty", 0)) <= 0:
            if cfg["noUnrestrictedShorting"]:
                violations.append(f"VETO: Unrestricted short selling is disabled; no long position in {symbol} to close.")
        elif qty > float(existing_pos.get("qty", 0)) and cfg["noUnrestrictedShorting"]:
            violations.append(f"VETO: Sell qty ({qty}) exceeds open position ({existing_pos.get('qty')}) and shorting is disabled.")
        return {
            "approved": len(violations) == 0,
            "violations": violations,
            "warnings": warnings,
            "adjustedQty": min(qty, float(existing_pos.get("qty", 0))) if existing_pos else 0,
            "riskDollars": 0.0,
            "riskPct": 0.0,
            "isRiskReducing": True,
        }

    # --- BUY / ENTRY CHECKS ---
    if price <= 0:
        violations.append("VETO: Invalid order price (<= 0).")

    # 2. Daily loss limit & Portfolio drawdown limit
    daily_loss_pct = (-daily_pnl / equity * 100.0) if (equity > 0 and daily_pnl < 0) else 0.0
    if daily_loss_pct >= float(cfg["maxDailyLossPct"]):
        violations.append(
            f"VETO: Daily loss limit reached ({daily_loss_pct:.2f}% >= {cfg['maxDailyLossPct']}%)."
        )

    drawdown_pct = ((peak_equity - equity) / peak_equity * 100.0) if (peak_equity > 0 and equity < peak_equity) else 0.0
    if drawdown_pct >= float(cfg["maxPortfolioDrawdownPct"]):
        violations.append(
            f"VETO: Portfolio max drawdown limit reached ({drawdown_pct:.2f}% >= {cfg['maxPortfolioDrawdownPct']}%)."
        )

    # 3. Consecutive losses & cooldown
    consec_losses = int(recent_state.get("consecutiveLosses", 0))
    if consec_losses >= int(cfg["maxConsecutiveLosses"]):
        violations.append(
            f"VETO: Max consecutive losses reached ({consec_losses} >= {cfg['maxConsecutiveLosses']})."
        )
    if recent_state.get("inCooldown"):
        violations.append("VETO: Trading cooldown active following recent losing trade.")

    # 4. Stop-loss & Take-profit requirement
    if cfg["requireStopLoss"] and (stop_loss is None or float(stop_loss) <= 0 or float(stop_loss) >= price):
        violations.append("VETO: Valid Stop-Loss strictly below entry price is mandatory.")
    if cfg["requireTakeProfit"] and (take_profit is None or float(take_profit) <= price):
        warnings.append("Take-Profit target not set above entry price; relying on strategy exit / stop-loss.")

    # 5. Volatility check
    if atr_pct > float(cfg["maxVolatilityAtrPct"]):
        violations.append(
            f"VETO: Asset ATR volatility ({atr_pct:.2f}%) exceeds maximum allowed ({cfg['maxVolatilityAtrPct']}%)."
        )

    # 6. No averaging down
    if existing_pos and cfg["noAveragingDown"]:
        avg_entry = float(existing_pos.get("avgEntryPrice", 0))
        if price < avg_entry:
            violations.append(
                f"VETO: Automatic averaging down prohibited (price {price:.2f} < avg entry {avg_entry:.2f})."
            )

    # 7. Max open positions & simultaneous orders
    if not existing_pos and len(positions) >= int(cfg["maxOpenPositions"]):
        violations.append(
            f"VETO: Max open positions limit reached ({len(positions)}/{cfg['maxOpenPositions']})."
        )
    if len(pending_orders) >= int(cfg["maxSimultaneousOrders"]):
        violations.append(
            f"VETO: Max simultaneous pending orders limit reached ({len(pending_orders)}/{cfg['maxSimultaneousOrders']})."
        )

    # 8. Risk-based position sizing & cash reserve / exposure caps
    stop_dist = (price - float(stop_loss)) if (stop_loss and float(stop_loss) < price) else (price * 0.03)
    max_risk_dollars = equity * (float(cfg["maxRiskPerTradePct"]) / 100.0)
    risk_per_share = max(stop_dist, price * 0.005)
    max_qty_by_risk = max_risk_dollars / risk_per_share

    max_pos_dollars = equity * (float(cfg["maxPositionSizePct"]) / 100.0)
    existing_val = float(existing_pos.get("marketValue", 0)) if existing_pos else 0.0
    max_asset_dollars = max(0.0, equity * (float(cfg["maxAssetExposurePct"]) / 100.0) - existing_val)

    min_cash_keep = equity * (float(cfg["minCashReservePct"]) / 100.0)
    spendable_cash = max(0.0, cash - min_cash_keep) if cfg["noLeverage"] else cash

    # Sector exposure check
    sector = str(asset_meta.get("sector", "Other"))
    sector_val = sum(float(p.get("marketValue", 0)) for p in positions if p.get("sector") == sector)
    max_sector_dollars = max(0.0, equity * (float(cfg["maxSectorExposurePct"]) / 100.0) - sector_val)

    dollar_cap = min(max_pos_dollars, max_asset_dollars, spendable_cash, max_sector_dollars)
    max_qty_by_cap = dollar_cap / price if price > 0 else 0.0

    # Correlation-aware position sizing scaling (still strictly bounded by deterministic caps above)
    cand_corr = float(recent_state.get("candidateMaxCorrelation", asset_meta.get("candidateMaxCorrelation", 0.0)))
    max_pair_corr = float(cfg.get("maxPairwiseCorrelation", 0.85))
    corr_multiplier = 1.0
    if cand_corr >= max_pair_corr and len(positions) > 0:
        violations.append(
            f"VETO: Candidate correlation ({cand_corr:.2f}) exceeds max pairwise threshold ({max_pair_corr:.2f})."
        )
    elif cand_corr >= 0.70 and len(positions) > 0:
        corr_multiplier = 0.65
        warnings.append(f"High correlation ({cand_corr:.2f}) with existing holdings; position size scaled to 65%.")

    safe_max_qty = max(0.0, min(max_qty_by_risk, max_qty_by_cap) * corr_multiplier)
    # Round nicely for stocks/ETFs vs fractional for crypto or fractional-enabled paper slots
    is_crypto = asset_meta.get("assetClass") == "crypto" or "-USD" in symbol
    allow_fractional = bool(order.get("allowFractional") or cfg.get("allowFractional"))
    if is_crypto or allow_fractional:
        safe_max_qty = round(safe_max_qty, 4)
        requested_qty = round(qty, 4) if qty > 0 else safe_max_qty
    else:
        safe_max_qty = float(int(safe_max_qty))
        requested_qty = float(int(qty)) if qty > 0 else safe_max_qty

    adjusted_qty = min(requested_qty, safe_max_qty)

    if qty > 0 and qty * price > spendable_cash:
        if cash < qty * price and cfg["noLeverage"]:
            violations.append(f"VETO: Insufficient buying power (no leverage allowed). Available cash: ${cash:,.2f}.")
        else:
            warnings.append(f"Order size reduced to preserve {cfg['minCashReservePct']}% minimum cash reserve.")

    if qty > 0 and (qty * risk_per_share) > max_risk_dollars * 1.05:
        warnings.append(
            f"Requested size risked ${(qty * risk_per_share):,.2f} (> {cfg['maxRiskPerTradePct']}% limit); capped to {adjusted_qty}."
        )

    if adjusted_qty <= 0 and len(violations) == 0:
        violations.append("VETO: Risk-adjusted position size is 0 due to cash reserve, asset, or sector exposure limits.")

    actual_risk_dollars = adjusted_qty * risk_per_share
    actual_risk_pct = (actual_risk_dollars / equity * 100.0) if equity > 0 else 0.0

    # Near-limit warnings
    if daily_loss_pct >= float(cfg["maxDailyLossPct"]) * 0.7:
        warnings.append(f"Approaching daily loss limit ({daily_loss_pct:.2f}% / {cfg['maxDailyLossPct']}%).")
    if len(positions) >= int(cfg["maxOpenPositions"]) - 1:
        warnings.append(f"Position slot utilization high ({len(positions) + 1}/{cfg['maxOpenPositions']}).")

    return {
        "approved": len(violations) == 0,
        "violations": violations,
        "warnings": warnings,
        "requestedQty": requested_qty,
        "adjustedQty": adjusted_qty,
        "notionalValue": round(adjusted_qty * price, 2),
        "riskDollars": round(actual_risk_dollars, 2),
        "riskPct": round(actual_risk_pct, 3),
        "isRiskReducing": False,
        "checksSummary": {
            "dailyLossPct": round(daily_loss_pct, 2),
            "drawdownPct": round(drawdown_pct, 2),
            "openPositions": len(positions),
            "cashReserveAfterPct": round(((cash - adjusted_qty * price) / equity * 100.0) if equity > 0 else 0.0, 1),
        },
    }
