import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from quant_engine.validator import run_strategy_validation


class TestStrategyValidator(unittest.TestCase):
    def test_walk_forward_validation_produces_folds_grid_and_verdict(self):
        res = run_strategy_validation({
            "strategyId": "strat_momentum",
            "symbols": ["NVDA", "AAPL", "SPY"],
            "periodDays": 240,
            "walkForwardFolds": 3,
            "feeBps": 5,
            "slippageBps": 5,
        })
        self.assertIn(res["verdict"], {"PASS", "CONDITIONAL", "FAIL", "INSUFFICIENT_DATA"})
        self.assertGreaterEqual(len(res["walkForwardFolds"]), 2)
        self.assertEqual(len(res["sensitivityGrid"]), 16)
        self.assertIn("inSample", res["summary"])
        self.assertIn("outOfSample", res["summary"])
        self.assertIn("stress2xFriction", res["summary"])

    def test_walk_forward_windows_are_strictly_chronological_without_overlap(self):
        res = run_strategy_validation({
            "strategyId": "strat_trend",
            "symbols": ["SPY", "QQQ"],
            "periodDays": 240,
            "walkForwardFolds": 3,
        })
        for fold in res["walkForwardFolds"]:
            train_end = fold["trainRange"].split("->")[1].strip()
            test_start = fold["testRange"].split("->")[0].strip()
            self.assertLess(train_end, test_start)

    def test_insufficient_data_returns_explicit_verdict(self):
        short_bars = [
            {"timestamp": f"2026-01-{i+1:02d}", "open": 100, "high": 101, "low": 99, "close": 100, "volume": 1000}
            for i in range(70)
        ]
        res = run_strategy_validation({
            "strategyId": "strat_momentum",
            "symbols": ["TEST"],
            "externalBars": {"TEST": short_bars, "SPY": short_bars},
        })
        self.assertEqual(res["verdict"], "INSUFFICIENT_DATA")


if __name__ == "__main__":
    unittest.main()
