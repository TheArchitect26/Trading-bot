"""Institutional Market Data Integrity & Failover Equivalence Engine."""
from __future__ import annotations
import datetime as dt
import math
from typing import Any, Dict, List, Optional


def _parse_ts(ts_str: str) -> Optional[dt.datetime]:
    if not ts_str or not isinstance(ts_str, str):
        return None
    clean = ts_str.strip().replace("Z", "+00:00")
    for fmt in (None, "%Y-%m-%d", "%Y-%m-%d %H:%M", "%Y-%m-%d %H:%M:%S"):
        try:
            if fmt is None:
                parsed = dt.datetime.fromisoformat(clean)
            else:
                parsed = dt.datetime.strptime(clean, fmt)
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=dt.timezone.utc)
            return parsed
        except ValueError:
            continue
    return None


def validate_ohlcv_bars(
    bars: List[Dict[str, Any]],
    symbol: str = "UNKNOWN",
    timeframe: str = "1D",
    is_simulated: bool = False,
    reference_now: Optional[str] = None,
    max_stale_hours: float = 96.0,
    max_gap_pct: float = 35.0,
    expected_min_bars: int = 20,
) -> Dict[str, Any]:
    """Validate OHLCV series structure, monotonicity, freshness, gaps, and anomalies.
    Critical integrity failures mark the feed INVALID or STALE so new entries are blocked.
    """
    issues: List[Dict[str, Any]] = []
    score = 100.0

    if not isinstance(bars, list) or len(bars) == 0:
        return {
            "symbol": symbol,
            "timeframe": timeframe,
            "barsChecked": 0,
            "qualityScore": 0.0,
            "state": "INVALID",
            "criticalFailure": True,
            "isSimulated": is_simulated,
            "latestTimestamp": None,
            "issues": [
                {
                    "code": "EMPTY_SERIES",
                    "severity": "CRITICAL",
                    "message": f"No OHLCV bars supplied for {symbol}.",
                    "barIndex": None,
                    "timestamp": None,
                }
            ],
            "counts": {"critical": 1, "warning": 0, "duplicates": 0, "invalidOhlc": 0, "gaps": 0, "zeroVolume": 0},
        }

    if len(bars) < expected_min_bars:
        score -= 20.0
        issues.append({
            "code": "INSUFFICIENT_BARS",
            "severity": "WARNING",
            "message": f"Only {len(bars)} bars available (minimum recommended: {expected_min_bars}).",
            "barIndex": None,
            "timestamp": bars[-1].get("timestamp"),
        })

    ref_dt = _parse_ts(reference_now) if reference_now else dt.datetime.now(dt.timezone.utc)
    if ref_dt is None:
        ref_dt = dt.datetime.now(dt.timezone.utc)

    seen_ts = set()
    prev_dt: Optional[dt.datetime] = None
    prev_close: Optional[float] = None

    dup_count = 0
    order_errors = 0
    future_count = 0
    invalid_ohlc_count = 0
    gap_count = 0
    zero_vol_count = 0
    missing_candle_gaps = 0

    for idx, bar in enumerate(bars):
        ts_raw = str(bar.get("timestamp", ""))
        parsed_dt = _parse_ts(ts_raw)
        if parsed_dt is None:
            invalid_ohlc_count += 1
            score -= 15.0
            issues.append({
                "code": "INVALID_TIMESTAMP",
                "severity": "CRITICAL",
                "message": f"Bar {idx} has unparseable timestamp '{ts_raw}'.",
                "barIndex": idx,
                "timestamp": ts_raw,
            })
        else:
            if ts_raw in seen_ts:
                dup_count += 1
                score -= 10.0
                issues.append({
                    "code": "DUPLICATE_TIMESTAMP",
                    "severity": "WARNING" if dup_count <= 2 else "CRITICAL",
                    "message": f"Duplicate timestamp {ts_raw} at bar {idx}.",
                    "barIndex": idx,
                    "timestamp": ts_raw,
                })
            seen_ts.add(ts_raw)

            if prev_dt is not None:
                if parsed_dt <= prev_dt:
                    order_errors += 1
                    score -= 15.0
                    issues.append({
                        "code": "OUT_OF_ORDER_TIMESTAMP",
                        "severity": "CRITICAL",
                        "message": f"Timestamp {ts_raw} is not strictly increasing after {prev_dt.isoformat()}.",
                        "barIndex": idx,
                        "timestamp": ts_raw,
                    })
                elif timeframe == "1D":
                    delta_days = (parsed_dt.date() - prev_dt.date()).days
                    # Allow weekends/holidays (up to 4 calendar days for equities, 1 for crypto)
                    allowed_days = 2 if "-USD" in symbol else 5
                    if delta_days > allowed_days:
                        missing_candle_gaps += 1
                        score -= 4.0
                        issues.append({
                            "code": "MISSING_CANDLES",
                            "severity": "WARNING",
                            "message": f"Calendar gap of {delta_days} days before {ts_raw}.",
                            "barIndex": idx,
                            "timestamp": ts_raw,
                        })

            if not is_simulated and (parsed_dt - ref_dt).total_seconds() > 86400:
                future_count += 1
                score -= 25.0
                issues.append({
                    "code": "FUTURE_TIMESTAMP",
                    "severity": "CRITICAL",
                    "message": f"Bar timestamp {ts_raw} is in the future relative to {ref_dt.isoformat()}.",
                    "barIndex": idx,
                    "timestamp": ts_raw,
                })
            prev_dt = parsed_dt

        try:
            o = float(bar.get("open"))
            h = float(bar.get("high"))
            l = float(bar.get("low"))
            c = float(bar.get("close"))
            v = float(bar.get("volume", 0.0))
        except (TypeError, ValueError):
            invalid_ohlc_count += 1
            score -= 25.0
            issues.append({
                "code": "NON_NUMERIC_OHLCV",
                "severity": "CRITICAL",
                "message": f"Bar {idx} contains non-numeric OHLCV fields.",
                "barIndex": idx,
                "timestamp": ts_raw,
            })
            continue

        if any(math.isnan(x) or math.isinf(x) for x in (o, h, l, c, v)):
            invalid_ohlc_count += 1
            score -= 25.0
            issues.append({
                "code": "NAN_INF_OHLCV",
                "severity": "CRITICAL",
                "message": f"Bar {idx} contains NaN or Inf values.",
                "barIndex": idx,
                "timestamp": ts_raw,
            })
            continue

        if min(o, h, l, c) <= 0 or v < 0:
            invalid_ohlc_count += 1
            score -= 25.0
            issues.append({
                "code": "NON_POSITIVE_PRICE_OR_NEG_VOL",
                "severity": "CRITICAL",
                "message": f"Bar {idx} has non-positive OHLC ({o}, {h}, {l}, {c}) or negative volume ({v}).",
                "barIndex": idx,
                "timestamp": ts_raw,
            })
            continue

        if h < l:
            invalid_ohlc_count += 1
            score -= 30.0
            issues.append({
                "code": "HIGH_BELOW_LOW",
                "severity": "CRITICAL",
                "message": f"Bar {idx} high ({h}) is strictly below low ({l}).",
                "barIndex": idx,
                "timestamp": ts_raw,
            })

        if o < l * 0.9999 or o > h * 1.0001 or c < l * 0.9999 or c > h * 1.0001:
            invalid_ohlc_count += 1
            score -= 20.0
            issues.append({
                "code": "OHLC_BOUND_VIOLATION",
                "severity": "CRITICAL",
                "message": f"Bar {idx} open/close ({o}/{c}) lies outside [low, high] ([{l}, {h}]).",
                "barIndex": idx,
                "timestamp": ts_raw,
            })

        if v == 0:
            zero_vol_count += 1
            score -= 3.0
            if zero_vol_count <= 3:
                issues.append({
                    "code": "ZERO_VOLUME_ANOMALY",
                    "severity": "WARNING",
                    "message": f"Bar {idx} ({ts_raw}) recorded zero trading volume.",
                    "barIndex": idx,
                    "timestamp": ts_raw,
                })

        if prev_close is not None and prev_close > 0:
            jump_pct = abs((c - prev_close) / prev_close) * 100.0
            if jump_pct > max_gap_pct:
                gap_count += 1
                score -= 12.0
                issues.append({
                    "code": "UNEXPECTED_PRICE_GAP",
                    "severity": "WARNING" if gap_count == 1 else "CRITICAL",
                    "message": f"Bar {idx} close jumped {jump_pct:.1f}% from {prev_close} to {c} (threshold {max_gap_pct}%).",
                    "barIndex": idx,
                    "timestamp": ts_raw,
                })

        prev_close = c

    # Staleness check for live feeds (or when explicitly testing reference_now)
    stale = False
    latest_ts = str(bars[-1].get("timestamp", ""))
    if prev_dt is not None and (not is_simulated or reference_now is not None):
        age_hours = (ref_dt - prev_dt).total_seconds() / 3600.0
        if age_hours > max_stale_hours:
            stale = True
            score -= 35.0
            issues.append({
                "code": "STALE_MARKET_DATA",
                "severity": "CRITICAL",
                "message": f"Latest bar {latest_ts} is {age_hours:.1f}h old (limit {max_stale_hours:.1f}h).",
                "barIndex": len(bars) - 1,
                "timestamp": latest_ts,
            })

    score = round(max(0.0, min(100.0, score)), 1)
    critical_count = sum(1 for i in issues if i["severity"] == "CRITICAL")
    warning_count = sum(1 for i in issues if i["severity"] == "WARNING")

    if invalid_ohlc_count > 0 or order_errors > 0 or future_count > 0:
        state = "INVALID"
    elif stale:
        state = "STALE"
    elif critical_count > 0 or score < 60.0:
        state = "DEGRADED"
    elif warning_count > 0 or score < 90.0:
        state = "WARNING"
    else:
        state = "HEALTHY"

    critical_failure = state in ("INVALID", "STALE", "DEGRADED")

    return {
        "symbol": symbol,
        "timeframe": timeframe,
        "barsChecked": len(bars),
        "qualityScore": score,
        "state": state,
        "criticalFailure": critical_failure,
        "isSimulated": is_simulated,
        "latestTimestamp": latest_ts,
        "issues": issues[:25],
        "counts": {
            "critical": critical_count,
            "warning": warning_count,
            "duplicates": dup_count,
            "orderErrors": order_errors,
            "futureTimestamps": future_count,
            "invalidOhlc": invalid_ohlc_count,
            "gaps": gap_count,
            "missingCandles": missing_candle_gaps,
            "zeroVolume": zero_vol_count,
        },
    }


def validate_failover_equivalence(
    primary_bars: List[Dict[str, Any]],
    backup_bars: List[Dict[str, Any]],
    primary_symbol: str,
    backup_symbol: str,
    max_price_diff_pct: float = 2.0,
    is_simulated: bool = False,
) -> Dict[str, Any]:
    """Validate that a failover data provider matches symbol, timestamps, and price levels."""
    reasons: List[str] = []
    if primary_symbol.upper() != backup_symbol.upper():
        reasons.append(f"Symbol mismatch during failover: primary={primary_symbol} vs backup={backup_symbol}")

    backup_check = validate_ohlcv_bars(backup_bars, symbol=backup_symbol, is_simulated=is_simulated)
    if backup_check["criticalFailure"]:
        reasons.append(f"Backup feed failed structural integrity check (state={backup_check['state']}).")

    if primary_bars and backup_bars:
        p_map = {str(b.get("timestamp")): float(b.get("close", 0)) for b in primary_bars[-30:]}
        b_map = {str(b.get("timestamp")): float(b.get("close", 0)) for b in backup_bars[-30:]}
        overlap = sorted(set(p_map.keys()) & set(b_map.keys()))
        if not overlap:
            reasons.append("No overlapping bar timestamps found between primary and failover feeds.")
        else:
            diffs = [
                abs(p_map[ts] - b_map[ts]) / p_map[ts] * 100.0
                for ts in overlap
                if p_map[ts] > 0
            ]
            max_diff = max(diffs) if diffs else 0.0
            if max_diff > max_price_diff_pct:
                reasons.append(
                    f"Failover price deviation {max_diff:.2f}% exceeds threshold {max_price_diff_pct:.2f}%."
                )

    return {
        "equivalent": len(reasons) == 0,
        "reasons": reasons,
        "backupQuality": backup_check,
    }
