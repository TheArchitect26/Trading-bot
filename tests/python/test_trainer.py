import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from quant_engine.market_sim import generate_ohlcv
from quant_engine.trainer import _clamp_params, run_training_epoch


def _make_real_test_bars(symbol: str, days: int = 265):
    """Build deterministic test-historical bars tagged as non-simulated for unit tests."""
    raw = generate_ohlcv(symbol, days=days, timeframe="1D")
    return [{**b, "source": "massive_test", "isSimulated": False} for b in raw]


class TestAutonomousTrainer(unittest.TestCase):
    def test_clamp_params_enforces_risk_bounds(self):
        clamped = _clamp_params(
            "momentum",
            {
                "stopLossPct": 0.2,
                "takeProfitPct": 1.0,
                "minReturn20dPct": 99.0,
                "minRvol": 0.1,
                "rsiMin": 10,
                "rsiMax": 12,
            },
        )
        self.assertGreaterEqual(clamped["stopLossPct"], 1.5)
        self.assertLessEqual(clamped["stopLossPct"], 8.0)
        self.assertGreaterEqual(clamped["takeProfitPct"], round(clamped["stopLossPct"] * 1.5, 2))
        self.assertLessEqual(clamped["takeProfitPct"], 22.0)
        self.assertGreaterEqual(clamped["rsiMax"], clamped["rsiMin"] + 10)

    def test_rejects_missing_external_bars(self):
        res = run_training_epoch({
            "epochNum": 1,
            "strategy": {"id": "strat_momentum", "key": "momentum", "name": "Momentum", "parameters": {}},
            "symbols": ["SPY", "NVDA"],
        })
        self.assertTrue(res["paused"])
        self.assertEqual(res["status"], "PAUSED_NO_LIVE_DATA")
        self.assertFalse(res["shouldPromote"])
        self.assertIn("no live data", res["reason"].lower())

    def test_rejects_simulated_or_demo_sim_bars(self):
        real_spy = _make_real_test_bars("SPY", 265)
        sim_nvda = [{**b, "source": "demo_sim", "isSimulated": True} for b in generate_ohlcv("NVDA", days=265, timeframe="1D")]
        res = run_training_epoch({
            "epochNum": 1,
            "strategy": {"id": "strat_momentum", "key": "momentum", "name": "Momentum", "parameters": {}},
            "symbols": ["SPY", "NVDA"],
            "externalBars": {"SPY": real_spy, "NVDA": sim_nvda},
        })
        self.assertTrue(res["paused"])
        self.assertEqual(res["status"], "REJECTED_SIMULATED_DATA")
        self.assertFalse(res["shouldPromote"])

    def test_rejects_insufficient_real_bar_depth(self):
        res = run_training_epoch({
            "epochNum": 1,
            "strategy": {"id": "strat_momentum", "key": "momentum", "name": "Momentum", "parameters": {}},
            "symbols": ["SPY", "NVDA"],
            "minRealBars": 250,
            "externalBars": {
                "SPY": _make_real_test_bars("SPY", 120),
                "NVDA": _make_real_test_bars("NVDA", 120),
            },
        })
        self.assertTrue(res["paused"])
        self.assertEqual(res["status"], "PAUSED_NO_LIVE_DATA")
        self.assertFalse(res["shouldPromote"])

    def test_run_training_epoch_returns_deterministic_audit_result(self):
        ext = {
            "SPY": _make_real_test_bars("SPY", 265),
            "NVDA": _make_real_test_bars("NVDA", 265),
            "AAPL": _make_real_test_bars("AAPL", 265),
        }
        payload = {
            "epochNum": 1,
            "strategy": {
                "id": "strat_momentum",
                "key": "momentum",
                "name": "Momentum Leader",
                "version": 1,
                "timeframe": "1D",
                "parameters": {
                    "minReturn20dPct": 4.0,
                    "minRvol": 1.15,
                    "rsiMin": 50,
                    "rsiMax": 74,
                    "stopLossPct": 3.5,
                    "takeProfitPct": 9.0,
                },
                "revalidationRequired": False,
            },
            "symbols": ["SPY", "NVDA", "AAPL"],
            "periodDays": 200,
            "externalBars": ext,
        }
        r1 = run_training_epoch(payload)
        r2 = run_training_epoch(payload)

        self.assertFalse(r1["paused"])
        self.assertGreaterEqual(r1["candidatesEvaluated"], 40)
        self.assertTrue(bool(r1["holdoutWindowKey"]))
        self.assertIn("deflatedSharpe", r1)
        self.assertIn("baselines", r1)
        self.assertEqual(r1["candidateScore"], r2["candidateScore"])
        self.assertEqual(r1["candidateParameters"], r2["candidateParameters"])
        self.assertIsInstance(r1["shouldPromote"], bool)
        self.assertIn(r1["verdict"], {"PASS", "CONDITIONAL", "FAIL", "INSUFFICIENT_DATA"})
        cand = r1["candidateParameters"]
        self.assertGreaterEqual(cand["stopLossPct"], 1.5)
        self.assertGreaterEqual(cand["takeProfitPct"], round(cand["stopLossPct"] * 1.5, 2))

    def test_single_use_holdout_prevents_repeated_peeking(self):
        ext = {
            "SPY": _make_real_test_bars("SPY", 265),
            "NVDA": _make_real_test_bars("NVDA", 265),
        }
        base_payload = {
            "epochNum": 1,
            "strategy": {
                "id": "strat_momentum",
                "key": "momentum",
                "name": "Momentum Leader",
                "version": 1,
                "timeframe": "1D",
                "parameters": {"stopLossPct": 3.5, "takeProfitPct": 9.0},
            },
            "symbols": ["SPY", "NVDA"],
            "periodDays": 200,
            "externalBars": ext,
        }
        r1 = run_training_epoch(base_payload)
        self.assertEqual(r1["status"], "COMPLETED")
        r2 = run_training_epoch({**base_payload, "epochNum": 2, "usedHoldoutKeys": [r1["holdoutWindowKey"]]})
        self.assertEqual(r2["status"], "HOLDOUT_ALREADY_CONSUMED")
        self.assertFalse(r2["shouldPromote"])
        self.assertEqual(r2["verdict"], "FAIL")

    def test_ai_candidate_is_clamped_to_risk_bounds(self):
        ext = {
            "SPY": _make_real_test_bars("SPY", 265),
            "NVDA": _make_real_test_bars("NVDA", 265),
        }
        res = run_training_epoch({
            "epochNum": 2,
            "strategy": {
                "id": "strat_momentum",
                "key": "momentum",
                "name": "Momentum Leader",
                "version": 1,
                "timeframe": "1D",
                "parameters": {
                    "minReturn20dPct": 4.0,
                    "minRvol": 1.15,
                    "rsiMin": 50,
                    "rsiMax": 74,
                    "stopLossPct": 3.5,
                    "takeProfitPct": 9.0,
                },
            },
            "symbols": ["SPY", "NVDA"],
            "periodDays": 200,
            "externalBars": ext,
            "aiCandidate": {
                "label": "AI Brain: Tight Protection",
                "params": {"stopLossPct": 0.05, "takeProfitPct": 0.1, "minReturn20dPct": 99.0},
            },
        })
        cand = res["candidateParameters"]
        self.assertGreaterEqual(cand["stopLossPct"], 1.5)
        self.assertLessEqual(cand["stopLossPct"], 8.0)
        self.assertGreaterEqual(cand["takeProfitPct"], round(cand["stopLossPct"] * 1.5, 2))


if __name__ == "__main__":
    unittest.main()
