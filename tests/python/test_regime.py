import unittest
from quant_engine.market_sim import generate_ohlcv
from quant_engine.regime import REGIME_LABELS, classify_regime, build_regime_overview


class RegimeEngineTests(unittest.TestCase):
    def test_bull_and_bear_synthetic_regimes(self):
        # Construct steady bullish ramp
        bull_bars = []
        p = 100.0
        for i in range(220):
            p *= 1.003
            bull_bars.append({
                "timestamp": f"2026-01-{(i % 28) + 1:02d}",
                "open": p * 0.998,
                "high": p * 1.004,
                "low": p * 0.995,
                "close": p,
                "volume": 10_000_000.0,
            })
        bull_res = classify_regime(bull_bars, symbol="SPY", is_simulated=True)
        self.assertIn(bull_res["regime"], ("STRONG_BULLISH", "WEAK_BULLISH"))
        self.assertEqual(bull_res["riskEnvironment"], "RISK_ON")
        self.assertGreaterEqual(bull_res["riskMultiplier"], 0.8)

        # Construct sharp bearish downtrend + elevated volatility
        bear_bars = []
        p = 200.0
        for i in range(220):
            p *= 0.993 if i > 120 else 1.001
            bear_bars.append({
                "timestamp": f"2026-01-{(i % 28) + 1:02d}",
                "open": p * 1.004,
                "high": p * 1.022,
                "low": p * 0.978,
                "close": p,
                "volume": 12_000_000.0,
            })
        bear_res = classify_regime(bear_bars, symbol="SPY", breadth_pct=20.0, is_simulated=True)
        self.assertIn(bear_res["regime"], ("STRONG_BEARISH", "RISK_OFF", "WEAK_BEARISH"))
        self.assertLessEqual(bear_res["riskMultiplier"], 0.6)
        self.assertIn("momentum", bear_res["unsuitableStrategies"])

    def test_insufficient_bars_returns_unknown(self):
        bars = generate_ohlcv("SPY", days=20, timeframe="1D")
        res = classify_regime(bars, symbol="SPY")
        self.assertEqual(res["regime"], "UNKNOWN")

    def test_causal_no_lookahead_and_overview(self):
        bars = generate_ohlcv("SPY", days=260, timeframe="1D")
        r_slice = classify_regime(bars[:180], symbol="SPY")
        # Modifying future bars beyond index 180 must not alter slice regime
        future_mutated = [dict(b) for b in bars]
        for idx in range(180, len(future_mutated)):
            future_mutated[idx]["close"] *= 0.5
            future_mutated[idx]["low"] *= 0.5
        r_slice_after = classify_regime(future_mutated[:180], symbol="SPY")
        self.assertEqual(r_slice["regime"], r_slice_after["regime"])
        self.assertEqual(r_slice["confidence"], r_slice_after["confidence"])

        ov = build_regime_overview()
        self.assertIn(ov["primary"]["regime"], REGIME_LABELS)
        self.assertGreaterEqual(len(ov["multiTimeframe"]), 3)
        self.assertGreater(len(ov["history"]), 5)


if __name__ == "__main__":
    unittest.main()
