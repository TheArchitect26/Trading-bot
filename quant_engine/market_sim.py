"""Deterministic, regime-aware simulated market universe for Demo Mode.
All records generated here are explicitly tagged with source='demo_sim' and isSimulated=True
so they are never misrepresented as real live market feeds.
"""
from __future__ import annotations
import datetime as dt
import hashlib
import math
import random
from typing import Any, Dict, List

ASSET_UNIVERSE: List[Dict[str, Any]] = [
    # Tech & AI Stocks
    {"symbol": "NVDA", "name": "NVIDIA Corp.", "assetClass": "stock", "sector": "Technology", "basePrice": 142.50, "vol": 0.42, "drift": 0.28, "marketCapB": 3480, "avgVolM": 48.5},
    {"symbol": "AAPL", "name": "Apple Inc.", "assetClass": "stock", "sector": "Technology", "basePrice": 228.40, "vol": 0.22, "drift": 0.14, "marketCapB": 3450, "avgVolM": 44.2},
    {"symbol": "MSFT", "name": "Microsoft Corp.", "assetClass": "stock", "sector": "Technology", "basePrice": 424.80, "vol": 0.21, "drift": 0.16, "marketCapB": 3150, "avgVolM": 21.8},
    {"symbol": "AVGO", "name": "Broadcom Inc.", "assetClass": "stock", "sector": "Technology", "basePrice": 176.20, "vol": 0.36, "drift": 0.24, "marketCapB": 820, "avgVolM": 24.5},
    {"symbol": "AMD", "name": "Advanced Micro Devices", "assetClass": "stock", "sector": "Technology", "basePrice": 152.30, "vol": 0.44, "drift": 0.15, "marketCapB": 246, "avgVolM": 42.1},
    {"symbol": "PLTR", "name": "Palantir Technologies", "assetClass": "stock", "sector": "Technology", "basePrice": 62.40, "vol": 0.52, "drift": 0.34, "marketCapB": 141, "avgVolM": 58.3},
    {"symbol": "CRWD", "name": "CrowdStrike Holdings", "assetClass": "stock", "sector": "Technology", "basePrice": 348.10, "vol": 0.38, "drift": 0.20, "marketCapB": 85, "avgVolM": 3.8},
    {"symbol": "PANW", "name": "Palo Alto Networks", "assetClass": "stock", "sector": "Technology", "basePrice": 384.60, "vol": 0.31, "drift": 0.18, "marketCapB": 124, "avgVolM": 4.2},
    {"symbol": "ORCL", "name": "Oracle Corp.", "assetClass": "stock", "sector": "Technology", "basePrice": 182.90, "vol": 0.28, "drift": 0.22, "marketCapB": 506, "avgVolM": 10.4},
    {"symbol": "CRM", "name": "Salesforce Inc.", "assetClass": "stock", "sector": "Technology", "basePrice": 324.50, "vol": 0.29, "drift": 0.14, "marketCapB": 310, "avgVolM": 5.6},
    {"symbol": "SNOW", "name": "Snowflake Inc.", "assetClass": "stock", "sector": "Technology", "basePrice": 164.20, "vol": 0.46, "drift": 0.06, "marketCapB": 54, "avgVolM": 6.2},
    {"symbol": "TSM", "name": "Taiwan Semiconductor", "assetClass": "stock", "sector": "Technology", "basePrice": 194.80, "vol": 0.34, "drift": 0.23, "marketCapB": 1010, "avgVolM": 15.8},
    # Consumer / Comm / Auto
    {"symbol": "AMZN", "name": "Amazon.com Inc.", "assetClass": "stock", "sector": "Consumer", "basePrice": 208.70, "vol": 0.28, "drift": 0.19, "marketCapB": 2190, "avgVolM": 36.4},
    {"symbol": "GOOGL", "name": "Alphabet Inc.", "assetClass": "stock", "sector": "Communication", "basePrice": 178.40, "vol": 0.27, "drift": 0.15, "marketCapB": 2180, "avgVolM": 24.1},
    {"symbol": "META", "name": "Meta Platforms", "assetClass": "stock", "sector": "Communication", "basePrice": 586.20, "vol": 0.34, "drift": 0.25, "marketCapB": 1480, "avgVolM": 14.3},
    {"symbol": "NFLX", "name": "Netflix Inc.", "assetClass": "stock", "sector": "Communication", "basePrice": 864.00, "vol": 0.33, "drift": 0.26, "marketCapB": 370, "avgVolM": 4.1},
    {"symbol": "TSLA", "name": "Tesla Inc.", "assetClass": "stock", "sector": "Consumer", "basePrice": 334.20, "vol": 0.56, "drift": 0.21, "marketCapB": 1060, "avgVolM": 74.5},
    {"symbol": "COST", "name": "Costco Wholesale", "assetClass": "stock", "sector": "Consumer", "basePrice": 918.40, "vol": 0.20, "drift": 0.17, "marketCapB": 407, "avgVolM": 2.1},
    {"symbol": "WMT", "name": "Walmart Inc.", "assetClass": "stock", "sector": "Consumer", "basePrice": 86.70, "vol": 0.19, "drift": 0.18, "marketCapB": 697, "avgVolM": 16.4},
    # Financials & Crypto Proxies
    {"symbol": "JPM", "name": "JPMorgan Chase", "assetClass": "stock", "sector": "Financials", "basePrice": 241.50, "vol": 0.22, "drift": 0.15, "marketCapB": 680, "avgVolM": 8.9},
    {"symbol": "GS", "name": "Goldman Sachs", "assetClass": "stock", "sector": "Financials", "basePrice": 582.10, "vol": 0.26, "drift": 0.19, "marketCapB": 184, "avgVolM": 2.4},
    {"symbol": "V", "name": "Visa Inc.", "assetClass": "stock", "sector": "Financials", "basePrice": 308.90, "vol": 0.19, "drift": 0.13, "marketCapB": 612, "avgVolM": 6.1},
    {"symbol": "COIN", "name": "Coinbase Global", "assetClass": "stock", "sector": "Financials", "basePrice": 298.40, "vol": 0.72, "drift": 0.30, "marketCapB": 74, "avgVolM": 14.8},
    {"symbol": "MSTR", "name": "MicroStrategy Inc.", "assetClass": "stock", "sector": "Technology", "basePrice": 388.50, "vol": 0.88, "drift": 0.40, "marketCapB": 86, "avgVolM": 22.1},
    # Healthcare & Energy & Industrials
    {"symbol": "LLY", "name": "Eli Lilly & Co.", "assetClass": "stock", "sector": "Healthcare", "basePrice": 814.30, "vol": 0.30, "drift": 0.22, "marketCapB": 774, "avgVolM": 3.4},
    {"symbol": "UNH", "name": "UnitedHealth Group", "assetClass": "stock", "sector": "Healthcare", "basePrice": 588.20, "vol": 0.23, "drift": 0.10, "marketCapB": 542, "avgVolM": 3.8},
    {"symbol": "XOM", "name": "Exxon Mobil Corp.", "assetClass": "stock", "sector": "Energy", "basePrice": 119.40, "vol": 0.24, "drift": 0.09, "marketCapB": 524, "avgVolM": 14.6},
    {"symbol": "CVX", "name": "Chevron Corp.", "assetClass": "stock", "sector": "Energy", "basePrice": 160.20, "vol": 0.23, "drift": 0.07, "marketCapB": 288, "avgVolM": 7.9},
    {"symbol": "CAT", "name": "Caterpillar Inc.", "assetClass": "stock", "sector": "Industrials", "basePrice": 392.40, "vol": 0.26, "drift": 0.16, "marketCapB": 190, "avgVolM": 2.7},
    {"symbol": "GE", "name": "GE Aerospace", "assetClass": "stock", "sector": "Industrials", "basePrice": 181.60, "vol": 0.29, "drift": 0.24, "marketCapB": 196, "avgVolM": 5.5},
    # ETFs
    {"symbol": "SPY", "name": "SPDR S&P 500 ETF", "assetClass": "etf", "sector": "Broad Index", "basePrice": 594.20, "vol": 0.14, "drift": 0.12, "marketCapB": 620, "avgVolM": 54.0},
    {"symbol": "QQQ", "name": "Invesco QQQ Trust", "assetClass": "etf", "sector": "Tech Index", "basePrice": 506.80, "vol": 0.19, "drift": 0.16, "marketCapB": 310, "avgVolM": 36.2},
    {"symbol": "IWM", "name": "iShares Russell 2000 ETF", "assetClass": "etf", "sector": "Small Cap", "basePrice": 234.10, "vol": 0.22, "drift": 0.11, "marketCapB": 72, "avgVolM": 29.4},
    {"symbol": "SMH", "name": "VanEck Semiconductor ETF", "assetClass": "etf", "sector": "Semiconductors", "basePrice": 248.60, "vol": 0.31, "drift": 0.24, "marketCapB": 24, "avgVolM": 7.8},
    {"symbol": "XLK", "name": "Technology Select Sector", "assetClass": "etf", "sector": "Technology", "basePrice": 233.40, "vol": 0.20, "drift": 0.17, "marketCapB": 71, "avgVolM": 5.6},
    {"symbol": "XLF", "name": "Financial Select Sector", "assetClass": "etf", "sector": "Financials", "basePrice": 49.80, "vol": 0.17, "drift": 0.14, "marketCapB": 48, "avgVolM": 38.2},
    {"symbol": "XLE", "name": "Energy Select Sector", "assetClass": "etf", "sector": "Energy", "basePrice": 94.60, "vol": 0.22, "drift": 0.08, "marketCapB": 37, "avgVolM": 13.5},
    {"symbol": "GLD", "name": "SPDR Gold Shares", "assetClass": "etf", "sector": "Commodities", "basePrice": 246.20, "vol": 0.15, "drift": 0.14, "marketCapB": 74, "avgVolM": 7.2},
    {"symbol": "TLT", "name": "iShares 20+ Yr Treasury", "assetClass": "etf", "sector": "Fixed Income", "basePrice": 92.10, "vol": 0.16, "drift": -0.02, "marketCapB": 59, "avgVolM": 34.0},
    {"symbol": "ARKK", "name": "ARK Innovation ETF", "assetClass": "etf", "sector": "Innovation", "basePrice": 56.40, "vol": 0.42, "drift": 0.12, "marketCapB": 6.4, "avgVolM": 11.2},
    # Crypto Assets
    {"symbol": "BTC-USD", "name": "Bitcoin USD", "assetClass": "crypto", "sector": "Crypto", "basePrice": 94200.0, "vol": 0.54, "drift": 0.35, "marketCapB": 1860, "avgVolM": 420.0},
    {"symbol": "ETH-USD", "name": "Ethereum USD", "assetClass": "crypto", "sector": "Crypto", "basePrice": 3340.0, "vol": 0.62, "drift": 0.25, "marketCapB": 402, "avgVolM": 210.0},
    {"symbol": "SOL-USD", "name": "Solana USD", "assetClass": "crypto", "sector": "Crypto", "basePrice": 236.50, "vol": 0.78, "drift": 0.42, "marketCapB": 112, "avgVolM": 95.0},
    {"symbol": "AVAX-USD", "name": "Avalanche USD", "assetClass": "crypto", "sector": "Crypto", "basePrice": 41.20, "vol": 0.80, "drift": 0.22, "marketCapB": 16.8, "avgVolM": 28.0},
    {"symbol": "LINK-USD", "name": "Chainlink USD", "assetClass": "crypto", "sector": "Crypto", "basePrice": 17.85, "vol": 0.72, "drift": 0.24, "marketCapB": 11.2, "avgVolM": 24.0},
    {"symbol": "XRP-USD", "name": "Ripple XRP USD", "assetClass": "crypto", "sector": "Crypto", "basePrice": 1.42, "vol": 0.76, "drift": 0.28, "marketCapB": 81.0, "avgVolM": 165.0},
]

_ASSET_MAP = {a["symbol"]: a for a in ASSET_UNIVERSE}


def _seed_for(symbol: str, salt: str = "qp_v1") -> int:
    digest = hashlib.sha256(f"{salt}:{symbol}".encode("utf-8")).hexdigest()
    return int(digest[:12], 16)


def generate_ohlcv(
    symbol: str,
    days: int = 260,
    timeframe: str = "1D",
    end_date: dt.date | None = None,
    tick_jitter: float = 0.0,
) -> List[Dict[str, Any]]:
    """Generate deterministic regime-aware OHLCV bars for an asset."""
    meta = _ASSET_MAP.get(
        symbol,
        {"symbol": symbol, "name": symbol, "assetClass": "stock", "sector": "Custom", "basePrice": 100.0, "vol": 0.28, "drift": 0.12, "marketCapB": 10.0, "avgVolM": 5.0},
    )
    rng = random.Random(_seed_for(symbol, timeframe))
    bench_rng = random.Random(_seed_for("BENCH_REGIME", timeframe))

    if end_date is None:
        end_date = dt.date(2026, 11, 23)

    step_days = 1 if timeframe == "1D" else 1
    dt_frac = 1.0 / 252.0 if timeframe == "1D" else (1.0 / (252.0 * 6.5) if timeframe == "1H" else 1.0 / (252.0 * 26.0))
    daily_vol = float(meta["vol"]) * math.sqrt(dt_frac)
    daily_drift = float(meta["drift"]) * dt_frac

    # Start price back-calculated so ending price lands near basePrice with organic structure
    price = float(meta["basePrice"]) * math.exp(-float(meta["drift"]) * (days * dt_frac) * 0.65)
    base_vol = float(meta["avgVolM"]) * 1_000_000.0

    bars: List[Dict[str, Any]] = []
    # Build trading timestamps
    dates: List[str] = []
    if timeframe == "1D":
        cur = end_date - dt.timedelta(days=int(days * 1.45) + 10)
        while len(dates) < days:
            if meta["assetClass"] == "crypto" or cur.weekday() < 5:
                dates.append(cur.isoformat())
            cur += dt.timedelta(days=1)
        dates = dates[-days:]
    else:
        # Intraday bars ending near current session
        step_mins = 60 if timeframe == "1H" else 15
        end_dt = dt.datetime.combine(end_date, dt.time(16, 0))
        for i in range(days - 1, -1, -1):
            t = end_dt - dt.timedelta(minutes=i * step_mins)
            dates.append(t.strftime("%Y-%m-%d %H:%M"))

    # Add regime waves so strategies (momentum, breakout, mean reversion) all encounter authentic setups
    phase = (rng.random() * 6.28)
    for i in range(days):
        market_shock = bench_rng.gauss(0.0, 0.0075)
        idio_shock = rng.gauss(0.0, daily_vol)
        regime_wave = math.sin((i / max(18, days * 0.14)) + phase) * (daily_vol * 0.38)
        # Recent tail boost/pullback for clear live scanner differentiation
        tail_bias = 0.0
        if i > days - 12:
            tail_bias = ((_seed_for(symbol) % 7) - 2.6) * 0.0022

        ret = daily_drift + regime_wave + 0.45 * market_shock + 0.85 * idio_shock + tail_bias
        ret = max(-0.14, min(0.14, ret))
        open_p = price * (1.0 + rng.gauss(0.0, daily_vol * 0.25))
        close_p = max(0.05, price * math.exp(ret))

        if i == days - 1 and tick_jitter != 0.0:
            close_p = max(0.05, close_p * (1.0 + tick_jitter))

        wick_up = abs(rng.gauss(0.0, daily_vol * 0.6))
        wick_dn = abs(rng.gauss(0.0, daily_vol * 0.6))
        high_p = max(open_p, close_p) * (1.0 + wick_up)
        low_p = min(open_p, close_p) * max(0.85, (1.0 - wick_dn))

        vol_mult = 0.72 + rng.random() * 0.65 + (abs(ret) / max(daily_vol, 0.005)) * 0.45
        if i == days - 1 and abs(tail_bias) > 0.003:
            vol_mult *= 1.45
        vol = max(1000.0, base_vol * vol_mult)

        bars.append({
            "timestamp": dates[i],
            "open": round(open_p, 4),
            "high": round(high_p, 4),
            "low": round(low_p, 4),
            "close": round(close_p, 4),
            "volume": round(vol, 0),
        })
        price = close_p

    return bars


def get_universe_metadata() -> List[Dict[str, Any]]:
    return [dict(a, source="demo_sim", isSimulated=True) for a in ASSET_UNIVERSE]
