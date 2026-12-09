"""Realistic Execution Quality & Friction Simulator."""
from __future__ import annotations
import math
from typing import Any, Dict


def simulate_execution(order: Dict[str, Any], market: Dict[str, Any], config: Dict[str, Any] | None = None) -> Dict[str, Any]:
    """Simulate realistic spread, slippage, latency, market impact, liquidity cap, and limit fills."""
    cfg = config or {}
    symbol = str(order.get("symbol", "")).upper()
    side = str(order.get("side", "BUY")).upper()
    order_type = str(order.get("orderType", "MARKET")).upper()
    requested_qty = max(0.0, float(order.get("qty", 0) or 0))

    signal_price = float(order.get("signalPrice") or market.get("price") or 0.0)
    market_price = float(market.get("price") or signal_price or 0.0)
    bar_volume = float(market["volume"]) if market.get("volume") is not None else 2_500_000.0
    limit_price = float(order.get("limitPrice")) if order.get("limitPrice") is not None else None
    asset_class = str(market.get("assetClass") or ("crypto" if "-USD" in symbol else "stock"))

    base_slip_bps = float(cfg.get("slippageBps", 5.0))
    fee_bps = float(cfg.get("feeBps", 5.0))
    max_participation = float(cfg.get("maxVolumeParticipationPct", 5.0)) / 100.0
    is_crypto = asset_class == "crypto" or "-USD" in symbol

    # Spread model in bps
    default_spread_bps = 12.0 if is_crypto else (3.0 if asset_class == "etf" else 4.0)
    spread_bps = float(cfg.get("spreadBps", default_spread_bps))
    half_spread_bps = spread_bps / 2.0

    # Deterministic realistic latency (35-160 ms)
    latency_ms = int(cfg.get("latencyMs", 42 + (sum(ord(c) for c in symbol) % 95)))

    if requested_qty <= 0 or market_price <= 0:
        return {
            "status": "REJECTED",
            "rejectionReason": "Invalid order quantity or missing reference market price.",
            "requestedQty": requested_qty,
            "filledQty": 0.0,
            "signalPrice": signal_price,
            "orderPrice": market_price,
            "fillPrice": 0.0,
            "spreadCost": 0.0,
            "slippageCost": 0.0,
            "impactCost": 0.0,
            "fee": 0.0,
            "totalFrictionBps": 0.0,
            "latencyMs": latency_ms,
        }

    if bar_volume <= 0:
        return {
            "status": "REJECTED",
            "rejectionReason": f"Zero bar liquidity reported for {symbol}; order rejected.",
            "requestedQty": requested_qty,
            "filledQty": 0.0,
            "signalPrice": signal_price,
            "orderPrice": market_price,
            "fillPrice": 0.0,
            "spreadCost": 0.0,
            "slippageCost": 0.0,
            "impactCost": 0.0,
            "fee": 0.0,
            "totalFrictionBps": 0.0,
            "latencyMs": latency_ms,
        }

    # Check limit order marketability
    order_price = limit_price if (order_type == "LIMIT" and limit_price) else market_price
    if order_type == "LIMIT" and limit_price is not None:
        marketable = (side == "BUY" and limit_price >= market_price) or (side == "SELL" and limit_price <= market_price)
        if not marketable:
            return {
                "status": "PENDING_OR_EXPIRED",
                "rejectionReason": f"Limit {side} ${limit_price:.2f} did not cross current market ${market_price:.2f}.",
                "requestedQty": requested_qty,
                "filledQty": 0.0,
                "signalPrice": signal_price,
                "orderPrice": order_price,
                "fillPrice": 0.0,
                "spreadCost": 0.0,
                "slippageCost": 0.0,
                "impactCost": 0.0,
                "fee": 0.0,
                "totalFrictionBps": 0.0,
                "latencyMs": latency_ms,
            }

    # Liquidity participation cap -> partial fill if order exceeds max bar participation
    allow_fractional = bool(order.get("allowFractional") or cfg.get("allowFractional"))
    fractional_enabled = is_crypto or allow_fractional
    liq_cap_qty = max(0.001 if fractional_enabled else 1.0, bar_volume * max_participation)
    filled_qty = min(requested_qty, liq_cap_qty)
    filled_qty = round(filled_qty, 4) if fractional_enabled else float(int(filled_qty))
    if filled_qty <= 0:
        filled_qty = round(requested_qty, 4) if fractional_enabled else float(int(requested_qty))

    status = "PARTIAL" if filled_qty < requested_qty - 1e-6 else "FILLED"

    # Market impact grows with participation rate^0.5
    participation_ratio = min(1.0, filled_qty / max(1.0, bar_volume))
    impact_bps = round(min(40.0, math.sqrt(participation_ratio) * 85.0), 2)

    # Limit orders pay less slippage than market orders
    eff_slip_bps = base_slip_bps * (0.35 if order_type == "LIMIT" else 1.0)
    total_price_friction_bps = half_spread_bps + eff_slip_bps + impact_bps
    direction = 1.0 if side == "BUY" else -1.0

    fill_price = round(order_price * (1.0 + direction * (total_price_friction_bps / 10000.0)), 4)
    notional = filled_qty * fill_price
    fee = round(notional * (fee_bps / 10000.0), 2)
    spread_cost = round(filled_qty * order_price * (half_spread_bps / 10000.0), 2)
    slippage_cost = round(filled_qty * order_price * (eff_slip_bps / 10000.0), 2)
    impact_cost = round(filled_qty * order_price * (impact_bps / 10000.0), 2)

    return {
        "status": status,
        "rejectionReason": f"Liquidity cap filled {filled_qty}/{requested_qty} shares." if status == "PARTIAL" else None,
        "requestedQty": requested_qty,
        "filledQty": filled_qty,
        "signalPrice": round(signal_price, 4),
        "orderPrice": round(order_price, 4),
        "fillPrice": fill_price,
        "spreadCost": spread_cost,
        "slippageCost": slippage_cost,
        "impactCost": impact_cost,
        "fee": fee,
        "totalFrictionBps": round(total_price_friction_bps + fee_bps, 2),
        "latencyMs": latency_ms,
    }
