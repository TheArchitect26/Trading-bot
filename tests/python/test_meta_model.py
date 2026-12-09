import unittest
from datetime import datetime, timedelta, timezone

from quant_engine.meta_model import (
    FEATURE_NAMES,
    GradientBoostedStumps,
    RegularizedLogisticRegression,
    build_reliability_table,
    compute_fractional_kelly,
    compute_triple_barrier_label,
    extract_feature_vector,
    predict_meta_model,
    purged_embargo_walk_forward_splits,
    train_meta_model,
)


def make_bars(n: int, start_price: float = 100.0, drift: float = 0.0015):
    bars = []
    px = start_price
    base = datetime(2025, 1, 1, tzinfo=timezone.utc)
    for i in range(n):
        ts = (base + timedelta(days=i)).strftime("%Y-%m-%d")
        cyc = ((i % 7) - 3) * 0.003
        o = px
        c = px * (1.0 + drift + cyc)
        h = max(o, c) * 1.012
        l = min(o, c) * 0.988
        bars.append({"timestamp": ts, "open": o, "high": h, "low": l, "close": c, "volume": 1_500_000 + i * 2500})
        px = c
    return bars


class TestMetaModel(unittest.TestCase):
    def test_feature_vector_completeness(self):
        bars = make_bars(150, 100.0)
        spy = make_bars(150, 450.0, drift=0.0005)
        vec = extract_feature_vector(bars, benchmark_bars=spy, symbol="NVDA", sector="Semiconductors", timestamp="2025-05-15T14:30:00Z")
        for fn in FEATURE_NAMES:
            self.assertIn(fn, vec, f"Missing feature {fn}")
            self.assertIsNotNone(vec[fn])
        self.assertGreaterEqual(vec["volatilityRank"], 0.0)
        self.assertLessEqual(vec["volatilityRank"], 100.0)
        self.assertEqual(vec["sectorCode"], 2)

    def test_triple_barrier_outcomes(self):
        bars = [
            {"timestamp": "2026-01-01", "open": 100, "high": 100.5, "low": 99.5, "close": 100.0, "volume": 1000},
            {"timestamp": "2026-01-02", "open": 100, "high": 102.0, "low": 99.8, "close": 101.5, "volume": 1000},
            {"timestamp": "2026-01-03", "open": 101.5, "high": 104.8, "low": 101.0, "close": 104.2, "volume": 1000},
            {"timestamp": "2026-01-04", "open": 104.2, "high": 105.0, "low": 103.0, "close": 104.0, "volume": 1000},
        ]
        win = compute_triple_barrier_label(bars, entry_idx=0, tp_pct=0.04, sl_pct=0.02, horizon_bars=5)
        self.assertIsNotNone(win)
        self.assertEqual(win["outcome"], "WIN")
        self.assertEqual(win["label"], 1)
        self.assertGreater(win["mfePct"], 4.0)

        # Immature horizon without hitting barrier returns None
        immature = compute_triple_barrier_label(bars, entry_idx=0, tp_pct=0.10, sl_pct=0.10, horizon_bars=10)
        self.assertIsNone(immature)

        # Timeout after horizon closes
        timeout_lbl = compute_triple_barrier_label(bars, entry_idx=0, tp_pct=0.10, sl_pct=0.10, horizon_bars=3)
        self.assertIsNotNone(timeout_lbl)
        self.assertEqual(timeout_lbl["outcome"], "TIMEOUT")

    def test_purged_embargo_walk_forward_splits_zero_leakage(self):
        n = 120
        horizon = 10
        embargo = 3
        # Include repeated timestamps (multi-symbol panel on the same day)
        base = datetime(2025, 1, 1, tzinfo=timezone.utc)
        timestamps = [(base + timedelta(days=i // 2)).strftime("%Y-%m-%d") for i in range(n)]
        folds = purged_embargo_walk_forward_splits(
            n_samples=n,
            horizon_bars=horizon,
            n_splits=4,
            embargo_bars=embargo,
            timestamps=timestamps,
        )
        self.assertGreaterEqual(len(folds), 2)

        rank_map = {}
        r = 0
        for ts in timestamps:
            if ts not in rank_map:
                rank_map[ts] = r
                r += 1

        for train_idx, test_idx in folds:
            min_test_i = min(test_idx)
            min_test_rank = rank_map[timestamps[min_test_i]]
            for ti in train_idx:
                self.assertLess(ti + horizon + embargo, min_test_i + 1)
                self.assertLessEqual(rank_map[timestamps[ti]] + horizon + embargo, min_test_rank)

    def test_train_predict_calibration_and_fractional_kelly(self):
        samples = []
        base = datetime(2024, 1, 1, tzinfo=timezone.utc)
        for i in range(240):
            ts = (base + timedelta(days=i)).strftime("%Y-%m-%d")
            strong = (i % 3) != 0
            rsi_val = 58.0 + (i % 7) if strong else 28.0 + (i % 5)
            trend_val = 74.0 if strong else 34.0
            rvol_val = 1.65 if strong else 0.72
            feats = {fn: 0.0 for fn in FEATURE_NAMES}
            feats.update({
                "rsi14": rsi_val,
                "macd": 0.8 if strong else -0.6,
                "macdHist": 0.35 if strong else -0.25,
                "bbPctB": 0.75 if strong else 0.2,
                "zScore": 0.8 if strong else -1.1,
                "atrPct": 1.8,
                "relativeVolume": rvol_val,
                "trendStrength": trend_val,
                "relStrengthVsSpy": 3.5 if strong else -2.0,
                "ret1dPct": 0.9 if strong else -0.7,
                "ret5dPct": 2.4 if strong else -1.8,
                "ret20dPct": 6.5 if strong else -4.2,
                "volatilityRank": 45.0,
                "timeOfDay": 16.0,
                "dayOfWeek": i % 5,
                "sectorCode": 1,
            })
            label = 1 if strong else 0
            ret_pct = 2.8 if strong else -1.6
            samples.append({"timestamp": ts, "features": feats, "label": label, "realizedReturnPct": ret_pct})

        trained = train_meta_model({"samples": samples, "horizonBars": 10, "embargoBars": 2, "minSamples": 200})
        self.assertTrue(trained["ok"], trained.get("reason"))
        self.assertEqual(trained["sampleCount"], 240)
        self.assertGreater(trained["metrics"]["oosAuc"], 0.7)
        self.assertEqual(len(trained["reliabilityTable"]), 10)
        self.assertAlmostEqual(sum(trained["featureImportances"].values()), 1.0, places=2)

        pred_good = predict_meta_model({
            "artifact": trained["artifact"],
            "features": samples[1]["features"],
            "tpPct": 0.05,
            "slPct": 0.02,
        })
        pred_bad = predict_meta_model({
            "artifact": trained["artifact"],
            "features": samples[0]["features"],
            "tpPct": 0.05,
            "slPct": 0.02,
        })
        self.assertGreater(pred_good["calibratedProb"], pred_bad["calibratedProb"])
        self.assertLessEqual(pred_good["kellyFraction"], 0.25)
        self.assertGreaterEqual(pred_good["kellyFraction"], 0.0)

        # Direct bounds checks on fractional Kelly & stumps fallback
        self.assertEqual(compute_fractional_kelly(0.2, tp_pct=0.02, sl_pct=0.02), 0.0)
        self.assertLessEqual(compute_fractional_kelly(0.99, tp_pct=0.10, sl_pct=0.01), 0.25)

        stumps = GradientBoostedStumps(n_estimators=8).fit(
            [[s["features"][fn] for fn in FEATURE_NAMES] for s in samples[:80]],
            [s["label"] for s in samples[:80]],
        )
        st_probs = stumps.predict_proba([[s["features"][fn] for fn in FEATURE_NAMES] for s in samples[80:90]])
        self.assertEqual(len(st_probs), 10)
        for p in st_probs:
            self.assertTrue(0.0 <= p <= 1.0)


if __name__ == "__main__":
    unittest.main()
