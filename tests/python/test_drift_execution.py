import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from quant_engine.drift import evaluate_strategy_drift
from quant_engine.execution_sim import simulate_execution
from quant_engine.market_sim import generate_ohlcv
from quant_engine.worker import handle_request


class TestDriftAndExecution(unittest.TestCase):
    def test_drift_detects_degradation_and_requires_revalidation(self):
        losing_trades = [{"pnl": -900}, {"pnl": -1100}, {"pnl": -850}, {"pnl": -1200}, {"pnl": 200}, {"pnl": -1500}]
        res = evaluate_strategy_drift(
            strategy={"id": "strat_momentum", "name": "Momentum"},
            trades=losing_trades,
            validation_baseline={"winRatePct": 60.0, "sharpeRatio": 1.4},
            account_equity=100000.0,
        )
        self.assertIn(res["healthState"], {"DEGRADED", "SUSPENDED"})
        self.assertTrue(res["requiresRevalidation"])
        self.assertLess(res["riskMultiplier"], 1.0)

    def test_execution_simulator_models_partial_fill_and_slippage(self):
        res = simulate_execution(
            order={"symbol": "NVDA", "side": "BUY", "orderType": "MARKET", "qty": 5000, "signalPrice": 140.0},
            market={"price": 140.0, "volume": 20000, "assetClass": "stock"},
            config={"slippageBps": 5, "feeBps": 5, "maxVolumeParticipationPct": 5},
        )
        self.assertEqual(res["status"], "PARTIAL")
        self.assertEqual(res["filledQty"], 1000.0)
        self.assertGreater(res["fillPrice"], 140.0)
        self.assertGreater(res["totalFrictionBps"], 10.0)
        self.assertGreater(res["latencyMs"], 0)

    def test_execution_simulator_supports_fractional_equity_budget_slots(self):
        # High-priced stock ($1083/sh) with $500 slot -> 0.4617 shares
        frac = simulate_execution(
            order={"symbol": "COST", "side": "BUY", "orderType": "MARKET", "qty": 0.4617, "allowFractional": True, "signalPrice": 1083.0},
            market={"price": 1083.0, "volume": 1500000, "assetClass": "stock"},
            config={"slippageBps": 5, "feeBps": 5, "allowFractional": True},
        )
        self.assertEqual(frac["status"], "FILLED")
        self.assertAlmostEqual(frac["filledQty"], 0.4617, places=4)

        # Without allowFractional, sub-1 equity share rounds down to 0
        whole_only = simulate_execution(
            order={"symbol": "COST", "side": "BUY", "orderType": "MARKET", "qty": 0.4617, "signalPrice": 1083.0},
            market={"price": 1083.0, "volume": 1500000, "assetClass": "stock"},
            config={"slippageBps": 5, "feeBps": 5},
        )
        self.assertEqual(whole_only["filledQty"], 0.0)

    def test_evaluate_strategies_tags_is_simulated_per_symbol(self):
        spy_bars = generate_ohlcv("SPY", days=120, timeframe="1D")
        res = handle_request(
            "evaluate_strategies",
            {
                "symbols": ["SPY", "AAPL"],
                "externalBars": {"SPY": spy_bars},
            },
        )
        self.assertIn("signals", res)
        for sig in res["signals"]:
            if sig["symbol"] == "SPY":
                self.assertFalse(sig["isSimulated"])
                self.assertEqual(sig["dataSource"], "live_api")
            else:
                self.assertTrue(sig["isSimulated"])
                self.assertEqual(sig["dataSource"], "demo_sim")

    def test_execution_simulator_rejects_zero_volume(self):
        res = simulate_execution(
            order={"symbol": "ILLIQ", "side": "BUY", "orderType": "MARKET", "qty": 100},
            market={"price": 25.0, "volume": 0, "assetClass": "stock"},
        )
        self.assertEqual(res["status"], "REJECTED")


if __name__ == "__main__":
    unittest.main()
