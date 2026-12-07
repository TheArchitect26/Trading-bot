import unittest
from quant_engine.market_sim import generate_ohlcv
from quant_engine.data_integrity import validate_ohlcv_bars, validate_failover_equivalence


class DataIntegrityTests(unittest.TestCase):
    def test_clean_series_passes_healthy(self):
        bars = generate_ohlcv("SPY", days=90, timeframe="1D")
        res = validate_ohlcv_bars(bars, symbol="SPY", timeframe="1D", is_simulated=True)
        self.assertEqual(res["state"], "HEALTHY")
        self.assertFalse(res["criticalFailure"])
        self.assertGreaterEqual(res["qualityScore"], 95.0)

    def test_detects_high_below_low_and_duplicate_and_out_of_order(self):
        bars = generate_ohlcv("NVDA", days=40, timeframe="1D")
        corrupt = [dict(b) for b in bars]
        # High < Low
        corrupt[10]["high"] = corrupt[10]["low"] * 0.9
        # Duplicate timestamp
        corrupt[15]["timestamp"] = corrupt[14]["timestamp"]
        res = validate_ohlcv_bars(corrupt, symbol="NVDA", timeframe="1D", is_simulated=True)
        self.assertEqual(res["state"], "INVALID")
        self.assertTrue(res["criticalFailure"])
        codes = {i["code"] for i in res["issues"]}
        self.assertIn("HIGH_BELOW_LOW", codes)
        self.assertIn("DUPLICATE_TIMESTAMP", codes)

    def test_detects_stale_live_feed(self):
        bars = generate_ohlcv("AAPL", days=40, timeframe="1D")
        res = validate_ohlcv_bars(
            bars,
            symbol="AAPL",
            timeframe="1D",
            is_simulated=False,
            reference_now="2027-01-15T12:00:00Z",
            max_stale_hours=72.0,
        )
        self.assertEqual(res["state"], "STALE")
        self.assertTrue(res["criticalFailure"])

    def test_failover_equivalence_rejects_symbol_or_price_mismatch(self):
        primary = generate_ohlcv("NVDA", days=40, timeframe="1D")
        wrong_sym = generate_ohlcv("AAPL", days=40, timeframe="1D")
        res = validate_failover_equivalence(primary, wrong_sym, "NVDA", "AAPL")
        self.assertFalse(res["equivalent"])
        self.assertTrue(any("Symbol mismatch" in r for r in res["reasons"]))

        # Stale live backup must fail equivalence
        stale_res = validate_failover_equivalence(primary, primary, "NVDA", "NVDA", is_simulated=False)
        self.assertFalse(stale_res["equivalent"])

        # Matching simulated failover passes
        ok_res = validate_failover_equivalence(primary, primary, "NVDA", "NVDA", is_simulated=True)
        self.assertTrue(ok_res["equivalent"])


if __name__ == "__main__":
    unittest.main()
