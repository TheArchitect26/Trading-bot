import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from quant_engine.backtester import compute_realistic_fill_costs, get_annualization_factor
from quant_engine.validator import compute_deflated_sharpe, run_strategy_validation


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
        self.assertIn("deflatedSharpe", res["summary"])
        self.assertIn("baselines", res["summary"])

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

    def test_deflated_sharpe_penalizes_multiple_testing(self):
        # Moderate positive return stream across 80 bars
        rets = [0.0028 if i % 3 != 0 else -0.0012 for i in range(80)]
        dsr_1 = compute_deflated_sharpe(rets, num_trials=1, dsr_threshold=0.95)
        dsr_50 = compute_deflated_sharpe(rets, num_trials=50, dsr_threshold=0.95)
        self.assertGreater(dsr_1["deflatedSharpe"], dsr_50["deflatedSharpe"])
        self.assertEqual(dsr_50["numTrials"], 50)
        self.assertGreater(dsr_50["benchmarkSr0"], 0.0)

    def test_crypto_vs_equity_annualization_factor(self):
        self.assertEqual(get_annualization_factor(["BTC-USD", "ETH-USD"]), 365.0)
        self.assertEqual(get_annualization_factor(["SPY", "NVDA"]), 252.0)

    def test_realistic_fill_costs_enforces_partial_fill_and_spread(self):
        filled_qty, fill_price, half_spread_bps, slip_bps, is_partial = compute_realistic_fill_costs(
            symbol="ILLIQ_SMALL",
            side="BUY",
            requested_qty=5000.0,
            ref_price=50.0,
            bar_volume=10000.0,  # 5% max participation = 500 shares -> partial fill
            base_slippage_bps=5.0,
        )
        self.assertTrue(is_partial)
        self.assertEqual(filled_qty, 500.0)
        self.assertGreater(fill_price, 50.0)
        self.assertGreater(half_spread_bps, 0.0)
        self.assertGreater(slip_bps, 5.0)

    def test_strategy_fails_when_lagging_buy_and_hold_spy_or_random_baseline(self):
        # Monotonic steadily rising SPY makes any strategy that sits in cash or underperforms fail baseline gate
        bars_spy = []
        bars_weak = []
        for i in range(280):
            ts = f"2025-{(i // 28) + 1:02d}-{(i % 28) + 1:02d}"
            p_spy = 100.0 * (1.003 ** i)
            bars_spy.append({
                "timestamp": ts,
                "open": p_spy,
                "high": p_spy * 1.005,
                "low": p_spy * 0.995,
                "close": p_spy * 1.002,
                "volume": 20_000_000,
                "source": "test_real",
                "isSimulated": False,
            })
            # Flat/choppy ticker that whipsaws SL/TP and yields negative return after costs
            p_w = 100.0 + (6.0 if i % 6 < 3 else -6.0)
            bars_weak.append({
                "timestamp": ts,
                "open": p_w,
                "high": p_w + 3.0,
                "low": p_w - 3.0,
                "close": p_w,
                "volume": 2_000_000,
                "source": "test_real",
                "isSimulated": False,
            })
        res = run_strategy_validation({
            "strategyId": "strat_momentum",
            "symbols": ["WEAK"],
            "periodDays": 220,
            "externalBars": {"SPY": bars_spy, "WEAK": bars_weak},
            "requireRealData": True,
            "minRealBars": 250,
            "minOosTrades": 2,
        })
        self.assertIn(res["verdict"], {"FAIL", "INSUFFICIENT_DATA"})
        if res["verdict"] == "FAIL":
            self.assertFalse(res["checks"]["beatsBuyHoldSpy"])


if __name__ == "__main__":
    unittest.main()
