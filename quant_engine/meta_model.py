"""Pure-Python Meta-Labeling Engine (Features, Triple-Barrier Labels, Purged Walk-Forward CV,
L2 Logistic Regression, Gradient-Boosted Stumps, Platt Calibration, and Fractional Kelly Sizing).

Note: Strictly pure Python stdlib (no required third-party dependencies) so production
Docker containers run reliably without external ML wheels.
"""
from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .indicators import atr, bollinger_bands, compute_all_indicators, macd, rsi, sma

FEATURE_NAMES: List[str] = [
    "rsi14",
    "macd",
    "macdHist",
    "bbPctB",
    "zScore",
    "atrPct",
    "relativeVolume",
    "trendStrength",
    "relStrengthVsSpy",
    "ret1dPct",
    "ret5dPct",
    "ret20dPct",
    "volatilityRank",
    "timeOfDay",
    "dayOfWeek",
    "sectorCode",
]

SECTOR_CODES: Dict[str, int] = {
    "Technology": 1,
    "Semiconductors": 2,
    "Financials": 3,
    "Healthcare": 4,
    "Consumer": 5,
    "Consumer Discretionary": 5,
    "Consumer Staples": 6,
    "Energy": 7,
    "Industrials": 8,
    "Communication": 9,
    "Communication Services": 9,
    "Crypto": 10,
    "ETF": 11,
    "Macro / Index": 11,
    "Other": 0,
}


def _sigmoid(z: float) -> float:
    if z >= 35.0:
        return 1.0 - 1e-15
    if z <= -35.0:
        return 1e-15
    return 1.0 / (1.0 + math.exp(-z))


def _logit(p: float) -> float:
    clipped = min(1.0 - 1e-7, max(1e-7, float(p)))
    return math.log(clipped / (1.0 - clipped))


def _parse_timestamp_fields(ts_raw: Optional[str]) -> Tuple[float, int]:
    if not ts_raw:
        return 16.0, 0
    s = str(ts_raw).strip()
    try:
        if len(s) == 10:
            dt = datetime.strptime(s, "%Y-%m-%d").replace(tzinfo=timezone.utc)
            # Daily bar closes around 16:00 market hour convention
            return 16.0, dt.weekday()
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        hour_frac = round(dt.hour + dt.minute / 60.0, 2)
        return hour_frac, dt.weekday()
    except Exception:
        return 16.0, 0


def _compute_volatility_rank(closes: List[float], lookback: int = 120, window: int = 20) -> float:
    n = len(closes)
    if n < window + 2:
        return 50.0
    start = max(0, n - lookback - window)
    sub = closes[start:]
    log_rets: List[float] = []
    for i in range(1, len(sub)):
        if sub[i - 1] > 0 and sub[i] > 0:
            log_rets.append(math.log(sub[i] / sub[i - 1]))
        else:
            log_rets.append(0.0)
    if len(log_rets) < window:
        return 50.0
    vols: List[float] = []
    for i in range(window - 1, len(log_rets)):
        win = log_rets[i - window + 1 : i + 1]
        mu = sum(win) / window
        var = sum((r - mu) ** 2 for r in win) / max(1, window - 1)
        vols.append(math.sqrt(max(0.0, var)))
    if not vols:
        return 50.0
    current = vols[-1]
    rank = sum(1 for v in vols if v <= current) / len(vols) * 100.0
    return round(rank, 2)


def extract_feature_vector(
    bars: List[Dict[str, Any]],
    benchmark_bars: Optional[List[Dict[str, Any]]] = None,
    symbol: str = "",
    sector: str = "Other",
    timestamp: Optional[str] = None,
) -> Dict[str, Any]:
    """Extract strict causal 16-feature vector from OHLCV history up to the last bar."""
    if not bars or len(bars) < 2:
        tod, dow = _parse_timestamp_fields(timestamp)
        return {
            "rsi14": 50.0,
            "macd": 0.0,
            "macdHist": 0.0,
            "bbPctB": 0.5,
            "zScore": 0.0,
            "atrPct": 2.0,
            "relativeVolume": 1.0,
            "trendStrength": 50.0,
            "relStrengthVsSpy": 0.0,
            "ret1dPct": 0.0,
            "ret5dPct": 0.0,
            "ret20dPct": 0.0,
            "volatilityRank": 50.0,
            "timeOfDay": tod,
            "dayOfWeek": dow,
            "sectorCode": SECTOR_CODES.get(sector, 10 if "-USD" in symbol.upper() else 0),
        }

    closes = [float(b["close"]) for b in bars]
    bench_closes = [float(b["close"]) for b in benchmark_bars] if benchmark_bars else None
    ind = compute_all_indicators(bars, bench_closes)

    last_close = closes[-1]
    bb_upper = ind.get("bbUpper")
    bb_lower = ind.get("bbLower")
    if bb_upper is not None and bb_lower is not None and (bb_upper - bb_lower) > 1e-9:
        bb_pct_b = round((last_close - bb_lower) / (bb_upper - bb_lower), 4)
    else:
        bb_pct_b = 0.5

    ref_ts = timestamp or (str(bars[-1].get("timestamp")) if bars[-1].get("timestamp") else None)
    tod, dow = _parse_timestamp_fields(ref_ts)
    sec_code = SECTOR_CODES.get(sector, 10 if "-USD" in symbol.upper() else 0)
    vol_rank = _compute_volatility_rank(closes)

    return {
        "rsi14": float(ind.get("rsi14", 50.0)),
        "macd": float(ind.get("macd", 0.0)),
        "macdHist": float(ind.get("macdHistogram", 0.0)),
        "bbPctB": float(bb_pct_b),
        "zScore": float(ind.get("bbZScore", 0.0)),
        "atrPct": float(ind.get("atrPct", 2.0)),
        "relativeVolume": float(ind.get("relativeVolume", 1.0)),
        "trendStrength": float(ind.get("trendStrength", 50.0)),
        "relStrengthVsSpy": float(ind.get("relativeStrengthBench", 0.0)),
        "ret1dPct": float(ind.get("dailyChangePct", 0.0)),
        "ret5dPct": float(ind.get("ret5dPct", 0.0)),
        "ret20dPct": float(ind.get("ret20dPct", 0.0)),
        "volatilityRank": float(vol_rank),
        "timeOfDay": float(tod),
        "dayOfWeek": int(dow),
        "sectorCode": int(sec_code),
    }


def compute_triple_barrier_label(
    bars: List[Dict[str, Any]],
    entry_idx: int,
    tp_pct: float = 0.04,
    sl_pct: float = 0.02,
    horizon_bars: int = 10,
    round_trip_cost_pct: float = 0.0015,
) -> Optional[Dict[str, Any]]:
    """Compute strictly forward triple-barrier outcome from stored bars.

    Returns None when neither TP nor SL barrier has been hit yet AND fewer than
    `horizon_bars` future bars exist (meaning the signal is still PENDING).
    """
    if entry_idx < 0 or entry_idx >= len(bars) - 1:
        return None
    entry_price = float(bars[entry_idx].get("close", 0.0))
    if entry_price <= 0:
        return None

    tp_frac = max(0.002, float(tp_pct))
    sl_frac = max(0.002, float(sl_pct))
    tp_price = entry_price * (1.0 + tp_frac)
    sl_price = entry_price * (1.0 - sl_frac)

    fwd_end = min(len(bars), entry_idx + 1 + max(1, int(horizon_bars)))
    fwd_bars = bars[entry_idx + 1 : fwd_end]
    if not fwd_bars:
        return None

    min_low = entry_price
    max_high = entry_price

    for idx_offset, b in enumerate(fwd_bars, start=1):
        h = float(b.get("high", b["close"]))
        l = float(b.get("low", b["close"]))
        min_low = min(min_low, l)
        max_high = max(max_high, h)

        mae_pct = round(((min_low / entry_price) - 1.0) * 100.0, 4)
        mfe_pct = round(((max_high / entry_price) - 1.0) * 100.0, 4)

        hit_sl = l <= sl_price
        hit_tp = h >= tp_price

        # Conservative intrabar tie-breaker: stop-loss wins if both touched on same bar
        if hit_sl:
            realized_net = ((sl_price / entry_price) - 1.0 - round_trip_cost_pct) * 100.0
            return {
                "outcome": "LOSS",
                "label": 0,
                "realizedReturnPct": round(realized_net, 4),
                "maePct": mae_pct,
                "mfePct": mfe_pct,
                "barsHeld": idx_offset,
            }
        if hit_tp:
            realized_net = ((tp_price / entry_price) - 1.0 - round_trip_cost_pct) * 100.0
            return {
                "outcome": "WIN",
                "label": 1,
                "realizedReturnPct": round(realized_net, 4),
                "maePct": mae_pct,
                "mfePct": mfe_pct,
                "barsHeld": idx_offset,
            }

    # Neither barrier hit yet — only finalize TIMEOUT once full horizon elapsed
    if len(fwd_bars) < max(1, int(horizon_bars)):
        return None

    exit_close = float(fwd_bars[-1]["close"])
    realized_net = ((exit_close / entry_price) - 1.0 - round_trip_cost_pct) * 100.0
    mae_pct = round(((min_low / entry_price) - 1.0) * 100.0, 4)
    mfe_pct = round(((max_high / entry_price) - 1.0) * 100.0, 4)
    return {
        "outcome": "TIMEOUT",
        "label": 1 if realized_net > 0.0 else 0,
        "realizedReturnPct": round(realized_net, 4),
        "maePct": mae_pct,
        "mfePct": mfe_pct,
        "barsHeld": len(fwd_bars),
    }


def purged_embargo_walk_forward_splits(
    n_samples: int,
    horizon_bars: int = 10,
    n_splits: int = 4,
    embargo_bars: int = 2,
    timestamps: Optional[Sequence[str]] = None,
) -> List[Tuple[List[int], List[int]]]:
    """Chronological walk-forward splits with purging and embargo to prevent label leakage.

    Samples must be sorted chronologically. Any training sample `i` whose label interval
    `[rank_i, rank_i + horizon_bars + embargo_bars]` reaches or crosses `rank_test_start`
    is purged before training the fold model.
    """
    if n_samples < 30:
        return []

    splits = max(2, min(n_splits, n_samples // 15))
    block_size = max(5, n_samples // (splits + 1))
    gap = max(1, int(horizon_bars)) + max(0, int(embargo_bars))

    # Build monotonic chronological rank per sample (collapsing identical timestamps across symbols)
    ranks: List[int] = []
    if timestamps and len(timestamps) == n_samples:
        cur_rank = 0
        prev_ts = timestamps[0]
        for ts in timestamps:
            if ts != prev_ts:
                cur_rank += 1
                prev_ts = ts
            ranks.append(cur_rank)
    else:
        ranks = list(range(n_samples))

    folds: List[Tuple[List[int], List[int]]] = []
    for k in range(splits):
        test_start = (k + 1) * block_size
        test_end = n_samples if k == splits - 1 else min(n_samples, (k + 2) * block_size)
        if test_end - test_start < 5:
            continue

        test_start_rank = ranks[test_start]
        train_indices = [
            i
            for i in range(0, test_start)
            if (ranks[i] + gap) <= test_start_rank and (i + gap) <= test_start
        ]
        test_indices = list(range(test_start, test_end))
        if len(train_indices) >= 15 and len(test_indices) >= 5:
            folds.append((train_indices, test_indices))

    return folds


def _to_matrix(rows: Sequence[Dict[str, Any]], feature_names: Sequence[str]) -> List[List[float]]:
    mat: List[List[float]] = []
    for r in rows:
        mat.append([float(r.get(fn, 0.0) if r.get(fn) is not None else 0.0) for fn in feature_names])
    return mat


def _fit_standardizer(X: List[List[float]]) -> Tuple[List[float], List[float]]:
    n = len(X)
    d = len(X[0]) if X else 0
    means = [0.0] * d
    stds = [1.0] * d
    if n == 0 or d == 0:
        return means, stds
    for j in range(d):
        s = sum(row[j] for row in X)
        m = s / n
        means[j] = m
        var = sum((row[j] - m) ** 2 for row in X) / max(1, n)
        sd = math.sqrt(var)
        stds[j] = sd if sd > 1e-6 else 1.0
    return means, stds


def _transform_matrix(X: List[List[float]], means: List[float], stds: List[float]) -> List[List[float]]:
    return [[max(-6.0, min(6.0, (row[j] - means[j]) / stds[j])) for j in range(len(means))] for row in X]


class RegularizedLogisticRegression:
    """L2-regularized binary logistic regression trained by batch gradient descent."""

    def __init__(self, l2_lambda: float = 1.5, lr: float = 0.12, max_iter: int = 300) -> None:
        self.l2_lambda = l2_lambda
        self.lr = lr
        self.max_iter = max_iter
        self.means: List[float] = []
        self.stds: List[float] = []
        self.weights: List[float] = []
        self.bias: float = 0.0

    def fit(self, X_raw: List[List[float]], y: List[int]) -> "RegularizedLogisticRegression":
        n = len(X_raw)
        if n == 0:
            return self
        d = len(X_raw[0])
        self.means, self.stds = _fit_standardizer(X_raw)
        X = _transform_matrix(X_raw, self.means, self.stds)

        pos_rate = min(0.95, max(0.05, sum(y) / n))
        self.weights = [0.0] * d
        self.bias = math.log(pos_rate / (1.0 - pos_rate))

        for _ in range(self.max_iter):
            grad_w = [0.0] * d
            grad_b = 0.0
            for i in range(n):
                row = X[i]
                z = self.bias + sum(self.weights[j] * row[j] for j in range(d))
                p = _sigmoid(z)
                err = p - y[i]
                grad_b += err
                for j in range(d):
                    grad_w[j] += err * row[j]
            inv_n = 1.0 / n
            self.bias -= self.lr * grad_b * inv_n
            for j in range(d):
                reg_term = (self.l2_lambda * inv_n) * self.weights[j]
                self.weights[j] -= self.lr * (grad_w[j] * inv_n + reg_term)
        return self

    def predict_proba(self, X_raw: List[List[float]]) -> List[float]:
        X = _transform_matrix(X_raw, self.means, self.stds)
        d = len(self.weights)
        return [_sigmoid(self.bias + sum(self.weights[j] * row[j] for j in range(d))) for row in X]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "modelType": "logistic_l2",
            "means": [round(x, 6) for x in self.means],
            "stds": [round(x, 6) for x in self.stds],
            "weights": [round(x, 6) for x in self.weights],
            "bias": round(self.bias, 6),
        }

    def feature_importances(self, feature_names: Sequence[str]) -> Dict[str, float]:
        total = sum(abs(w) for w in self.weights)
        if total <= 1e-12:
            eq = round(1.0 / max(1, len(feature_names)), 4)
            return {fn: eq for fn in feature_names}
        return {fn: round(abs(self.weights[idx]) / total, 4) for idx, fn in enumerate(feature_names)}


class GradientBoostedStumps:
    """Lightweight pure-Python Gradient Boosted Decision Stumps (log-loss) fallback."""

    def __init__(self, n_estimators: int = 16, learning_rate: float = 0.14, min_samples_leaf: int = 6) -> None:
        self.n_estimators = n_estimators
        self.learning_rate = learning_rate
        self.min_samples_leaf = min_samples_leaf
        self.base_score = 0.0
        self.stumps: List[Dict[str, Any]] = []
        self.feature_gains: List[float] = []

    def fit(self, X: List[List[float]], y: List[int]) -> "GradientBoostedStumps":
        n = len(X)
        if n == 0:
            return self
        d = len(X[0])
        pos_rate = min(0.95, max(0.05, sum(y) / n))
        self.base_score = math.log(pos_rate / (1.0 - pos_rate))
        raw_preds = [self.base_score] * n
        self.stumps = []
        self.feature_gains = [0.0] * d

        for _ in range(self.n_estimators):
            probs = [_sigmoid(z) for z in raw_preds]
            residuals = [y[i] - probs[i] for i in range(n)]
            total_sse = sum(r * r for r in residuals)

            best_gain = 1e-6
            best_stump: Optional[Dict[str, Any]] = None

            for j in range(d):
                col_vals = sorted(set(X[i][j] for i in range(n)))
                if len(col_vals) < 2:
                    continue
                # Sample up to 9 quantile thresholds per feature for speed and generalization
                step = max(1, len(col_vals) // 10)
                thresholds = [col_vals[idx] for idx in range(step - 1, len(col_vals) - 1, step)][:9]
                for thr in thresholds:
                    left_idx = [i for i in range(n) if X[i][j] <= thr]
                    right_idx = [i for i in range(n) if X[i][j] > thr]
                    if len(left_idx) < self.min_samples_leaf or len(right_idx) < self.min_samples_leaf:
                        continue
                    l_res = [residuals[i] for i in left_idx]
                    r_res = [residuals[i] for i in right_idx]
                    l_mean = sum(l_res) / len(l_res)
                    r_mean = sum(r_res) / len(r_res)
                    sse = sum((v - l_mean) ** 2 for v in l_res) + sum((v - r_mean) ** 2 for v in r_res)
                    gain = total_sse - sse
                    if gain > best_gain:
                        best_gain = gain
                        # Newton-step leaf log-odds updates clipped for stability
                        l_denom = sum(probs[i] * (1.0 - probs[i]) for i in left_idx) + 1.0
                        r_denom = sum(probs[i] * (1.0 - probs[i]) for i in right_idx) + 1.0
                        l_val = max(-2.5, min(2.5, sum(l_res) / l_denom))
                        r_val = max(-2.5, min(2.5, sum(r_res) / r_denom))
                        best_stump = {
                            "featureIdx": j,
                            "threshold": round(float(thr), 6),
                            "leftVal": round(l_val, 6),
                            "rightVal": round(r_val, 6),
                            "gain": gain,
                        }

            if best_stump is None:
                break

            fj = best_stump["featureIdx"]
            thr = best_stump["threshold"]
            lv = best_stump["leftVal"]
            rv = best_stump["rightVal"]
            self.feature_gains[fj] += best_stump["gain"]
            for i in range(n):
                raw_preds[i] += self.learning_rate * (lv if X[i][fj] <= thr else rv)
            self.stumps.append({
                "featureIdx": fj,
                "threshold": thr,
                "leftVal": lv,
                "rightVal": rv,
            })

        return self

    def predict_proba(self, X: List[List[float]]) -> List[float]:
        out: List[float] = []
        for row in X:
            z = self.base_score
            for st in self.stumps:
                z += self.learning_rate * (st["leftVal"] if row[st["featureIdx"]] <= st["threshold"] else st["rightVal"])
            out.append(_sigmoid(z))
        return out

    def to_dict(self) -> Dict[str, Any]:
        return {
            "modelType": "gbdt_stumps",
            "baseScore": round(self.base_score, 6),
            "learningRate": self.learning_rate,
            "stumps": self.stumps,
        }

    def feature_importances(self, feature_names: Sequence[str]) -> Dict[str, float]:
        total = sum(self.feature_gains)
        if total <= 1e-12:
            eq = round(1.0 / max(1, len(feature_names)), 4)
            return {fn: eq for fn in feature_names}
        return {fn: round(self.feature_gains[idx] / total, 4) for idx, fn in enumerate(feature_names)}


def fit_platt_calibrator(raw_probs: Sequence[float], y: Sequence[int]) -> Dict[str, float]:
    """Fit Platt logistic calibration `sigmoid(a * logit(p) + b)` on OOS predictions."""
    n = len(raw_probs)
    if n < 10 or len(set(y)) < 2:
        return {"a": 1.0, "b": 0.0}
    logits = [_logit(p) for p in raw_probs]
    a, b = 1.0, 0.0
    lr = 0.05
    for _ in range(250):
        ga = 0.0
        gb = 0.0
        for l_val, yi in zip(logits, y):
            pred = _sigmoid(a * l_val + b)
            err = pred - yi
            ga += err * l_val
            gb += err
        a -= lr * (ga / n + 0.02 * (a - 1.0))
        b -= lr * (gb / n + 0.02 * b)
        a = max(0.15, min(3.5, a))
        b = max(-3.0, min(3.0, b))
    return {"a": round(a, 6), "b": round(b, 6)}


def apply_platt_calibration(raw_prob: float, platt: Dict[str, float]) -> float:
    a = float(platt.get("a", 1.0))
    b = float(platt.get("b", 0.0))
    return _sigmoid(a * _logit(raw_prob) + b)


def build_reliability_table(
    cal_probs: Sequence[float], y: Sequence[int], n_bins: int = 10
) -> Tuple[List[Dict[str, Any]], float]:
    """Compute decile reliability table + Expected Calibration Error (ECE)."""
    bins: List[Dict[str, Any]] = []
    n = max(1, len(cal_probs))
    ece = 0.0
    for b_idx in range(n_bins):
        lo = b_idx / n_bins
        hi = (b_idx + 1) / n_bins
        members = [
            (p, yi)
            for p, yi in zip(cal_probs, y)
            if (p >= lo and (p < hi or (b_idx == n_bins - 1 and p <= hi)))
        ]
        if members:
            avg_p = sum(m[0] for m in members) / len(members)
            emp_rate = sum(m[1] for m in members) / len(members)
            ece += (len(members) / n) * abs(avg_p - emp_rate)
            bins.append({
                "binStart": round(lo, 2),
                "binEnd": round(hi, 2),
                "binCenter": round((lo + hi) / 2.0, 2),
                "avgPredictedProb": round(avg_p, 4),
                "empiricalWinRate": round(emp_rate, 4),
                "count": len(members),
            })
        else:
            bins.append({
                "binStart": round(lo, 2),
                "binEnd": round(hi, 2),
                "binCenter": round((lo + hi) / 2.0, 2),
                "avgPredictedProb": round((lo + hi) / 2.0, 4),
                "empiricalWinRate": None,
                "count": 0,
            })
    return bins, round(ece, 4)


def _compute_auc(probs: Sequence[float], y: Sequence[int]) -> float:
    pos = [p for p, yi in zip(probs, y) if yi == 1]
    neg = [p for p, yi in zip(probs, y) if yi == 0]
    if not pos or not neg:
        return 0.5
    wins = 0.0
    for p1 in pos:
        for p0 in neg:
            if p1 > p0:
                wins += 1.0
            elif p1 == p0:
                wins += 0.5
    return round(wins / (len(pos) * len(neg)), 4)


def _compute_brier_and_logloss(probs: Sequence[float], y: Sequence[int]) -> Tuple[float, float]:
    n = max(1, len(probs))
    brier = sum((p - yi) ** 2 for p, yi in zip(probs, y)) / n
    ll = -sum(
        yi * math.log(min(1.0 - 1e-7, max(1e-7, p))) + (1 - yi) * math.log(min(1.0 - 1e-7, max(1e-7, 1.0 - p)))
        for p, yi in zip(probs, y)
    ) / n
    return round(brier, 4), round(ll, 4)


def compute_fractional_kelly(
    p_win: float, tp_pct: float = 0.04, sl_pct: float = 0.02, max_fraction: float = 0.25
) -> float:
    """Fractional Kelly fraction bounded strictly to [0.0, max_fraction] (default max 25%)."""
    p = min(0.999, max(0.001, float(p_win)))
    q = 1.0 - p
    b = max(0.05, float(tp_pct)) / max(0.05, float(sl_pct))
    full_kelly = (b * p - q) / b
    if full_kelly <= 0.0:
        return 0.0
    quarter_kelly = 0.25 * full_kelly
    return round(min(max_fraction, max(0.0, quarter_kelly)), 4)


def train_meta_model(params: Dict[str, Any]) -> Dict[str, Any]:
    """Train & calibrate meta-model using purged + embargoed walk-forward cross-validation."""
    samples = params.get("samples") or []
    horizon_bars = max(1, int(params.get("horizonBars", 10)))
    embargo_bars = max(0, int(params.get("embargoBars", 2)))
    min_samples = max(30, int(params.get("minSamples", 200)))
    cost_pct = float(params.get("roundTripCostPct", 0.15))

    if len(samples) < min_samples:
        return {
            "ok": False,
            "reason": f"Insufficient labelled samples ({len(samples)}/{min_samples}) — continuing in shadow mode.",
            "sampleCount": len(samples),
            "minSamplesRequired": min_samples,
        }

    # Ensure strict chronological ordering
    ordered = sorted(samples, key=lambda s: str(s.get("timestamp", "")))
    feature_dicts = [s.get("features") or {} for s in ordered]
    y = [1 if int(s.get("label", 0)) == 1 else 0 for s in ordered]
    returns = [float(s.get("realizedReturnPct", 0.0) or 0.0) for s in ordered]
    timestamps = [str(s.get("timestamp", "")) for s in ordered]

    X = _to_matrix(feature_dicts, FEATURE_NAMES)
    folds = purged_embargo_walk_forward_splits(
        n_samples=len(ordered),
        horizon_bars=horizon_bars,
        n_splits=4,
        embargo_bars=embargo_bars,
        timestamps=timestamps,
    )
    if not folds:
        return {
            "ok": False,
            "reason": "Unable to form valid purged walk-forward splits from labelled samples.",
            "sampleCount": len(ordered),
        }

    candidates = [
        ("logistic_l2", lambda: RegularizedLogisticRegression(l2_lambda=1.5, lr=0.12, max_iter=300)),
        ("gbdt_stumps", lambda: GradientBoostedStumps(n_estimators=16, learning_rate=0.14)),
    ]

    best_bundle: Optional[Dict[str, Any]] = None

    for model_name, builder in candidates:
        oos_indices: List[int] = []
        oos_raw_probs: List[float] = []
        oos_labels: List[int] = []
        oos_returns: List[float] = []

        for train_idx, test_idx in folds:
            X_tr = [X[i] for i in train_idx]
            y_tr = [y[i] for i in train_idx]
            if len(set(y_tr)) < 2:
                continue
            X_te = [X[i] for i in test_idx]
            model = builder().fit(X_tr, y_tr)
            probs = model.predict_proba(X_te)
            for idx_pos, orig_i in enumerate(test_idx):
                oos_indices.append(orig_i)
                oos_raw_probs.append(probs[idx_pos])
                oos_labels.append(y[orig_i])
                oos_returns.append(returns[orig_i])

        if len(oos_raw_probs) < 15:
            continue

        platt = fit_platt_calibrator(oos_raw_probs, oos_labels)
        oos_cal_probs = [apply_platt_calibration(p, platt) for p in oos_raw_probs]
        brier, log_loss = _compute_brier_and_logloss(oos_cal_probs, oos_labels)
        auc = _compute_auc(oos_cal_probs, oos_labels)
        reliability, ece = build_reliability_table(oos_cal_probs, oos_labels)

        # Learn optimal probability threshold out-of-sample maximizing expectancy net of costs
        best_thr = 0.52
        best_score = -1e9
        baseline_exp = sum(oos_returns) / len(oos_returns)
        for thr_step in range(42, 74, 2):
            thr = thr_step / 100.0
            selected_rets = [r - cost_pct for p, r in zip(oos_cal_probs, oos_returns) if p >= thr]
            if len(selected_rets) < max(8, int(len(oos_cal_probs) * 0.15)):
                continue
            avg_exp = sum(selected_rets) / len(selected_rets)
            # Composite prefers higher net expectancy with meaningful trade count coverage
            score = avg_exp + 0.05 * (len(selected_rets) / len(oos_cal_probs))
            if score > best_score:
                best_score = score
                best_thr = thr

        selected_final = [r for p, r in zip(oos_cal_probs, oos_returns) if p >= best_thr]
        model_exp = round(sum(selected_final) / len(selected_final), 4) if selected_final else 0.0
        accuracy = round(
            sum(1 for p, yi in zip(oos_cal_probs, oos_labels) if (p >= best_thr) == (yi == 1)) / len(oos_labels),
            4,
        )

        # Composite ranking favors low log-loss & high AUC
        rank_score = auc - log_loss - 0.25 * ece
        if best_bundle is None or rank_score > best_bundle["rankScore"]:
            best_bundle = {
                "rankScore": rank_score,
                "modelType": model_name,
                "builder": builder,
                "platt": platt,
                "threshold": round(best_thr, 2),
                "reliability": reliability,
                "metrics": {
                    "oosSamples": len(oos_cal_probs),
                    "oosAuc": auc,
                    "oosBrierScore": brier,
                    "oosLogLoss": log_loss,
                    "oosEce": ece,
                    "oosAccuracy": accuracy,
                    "oosBaselineExpectancyPct": round(baseline_exp, 4),
                    "oosModelExpectancyPct": model_exp,
                    "oosSelectedCount": len(selected_final),
                    "foldsCount": len(folds),
                    "horizonBars": horizon_bars,
                    "embargoBars": embargo_bars,
                },
            }

    if best_bundle is None:
        return {
            "ok": False,
            "reason": "Both logistic and GBDT candidates lacked class diversity across purged CV folds.",
            "sampleCount": len(ordered),
        }

    # Fit final artifact on full available pre-cutoff training matrix
    final_model = best_bundle["builder"]().fit(X, y)
    artifact = final_model.to_dict()
    artifact["featureNames"] = FEATURE_NAMES
    artifact["platt"] = best_bundle["platt"]
    artifact["threshold"] = best_bundle["threshold"]

    return {
        "ok": True,
        "modelType": best_bundle["modelType"],
        "trainStart": timestamps[0],
        "trainEnd": timestamps[-1],
        "sampleCount": len(ordered),
        "threshold": best_bundle["threshold"],
        "metrics": best_bundle["metrics"],
        "reliabilityTable": best_bundle["reliability"],
        "featureImportances": final_model.feature_importances(FEATURE_NAMES),
        "artifact": artifact,
    }


def predict_meta_model(params: Dict[str, Any]) -> Dict[str, Any]:
    """Evaluate candidate trade probability, threshold decision, and fractional Kelly size."""
    artifact = params.get("artifact") or {}
    features = params.get("features") or {}
    tp_pct = float(params.get("tpPct", 0.04))
    sl_pct = float(params.get("slPct", 0.02))
    threshold = float(params.get("threshold") or artifact.get("threshold") or 0.55)

    feature_names = artifact.get("featureNames") or FEATURE_NAMES
    vec = [float(features.get(fn, 0.0) if features.get(fn) is not None else 0.0) for fn in feature_names]
    model_type = artifact.get("modelType", "logistic_l2")

    if model_type == "gbdt_stumps":
        z = float(artifact.get("baseScore", 0.0))
        lr = float(artifact.get("learningRate", 0.14))
        for st in artifact.get("stumps") or []:
            val = vec[int(st["featureIdx"])]
            z += lr * (float(st["leftVal"]) if val <= float(st["threshold"]) else float(st["rightVal"]))
        raw_prob = _sigmoid(z)
    else:
        means = artifact.get("means") or [0.0] * len(vec)
        stds = artifact.get("stds") or [1.0] * len(vec)
        weights = artifact.get("weights") or [0.0] * len(vec)
        bias = float(artifact.get("bias", 0.0))
        z = bias
        for j, val in enumerate(vec):
            sd = stds[j] if j < len(stds) and stds[j] > 1e-6 else 1.0
            mu = means[j] if j < len(means) else 0.0
            w = weights[j] if j < len(weights) else 0.0
            norm_v = max(-6.0, min(6.0, (val - mu) / sd))
            z += w * norm_v
        raw_prob = _sigmoid(z)

    platt = artifact.get("platt") or {"a": 1.0, "b": 0.0}
    cal_prob = apply_platt_calibration(raw_prob, platt)
    kelly_frac = compute_fractional_kelly(cal_prob, tp_pct=tp_pct, sl_pct=sl_pct, max_fraction=0.25)
    take = cal_prob >= threshold

    # Conservative slot multiplier inside [0.25, 1.0] scaled linearly by fractional Kelly (<= 0.25 cap)
    slot_scale = min(1.0, max(0.25, kelly_frac / 0.15)) if take and kelly_frac > 0 else (0.25 if take else 0.0)

    return {
        "rawProb": round(raw_prob, 4),
        "calibratedProb": round(cal_prob, 4),
        "threshold": round(threshold, 4),
        "take": bool(take),
        "kellyFraction": kelly_frac,
        "slotSizeMultiplier": round(slot_scale, 3),
        "modelType": model_type,
    }
