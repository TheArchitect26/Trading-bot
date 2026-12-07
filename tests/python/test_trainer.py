import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from quant_engine.trainer import _clamp_params, run_training_epoch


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

    def test_run_training_epoch_returns_deterministic_audit_result(self):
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
        }
        r1 = run_training_epoch(payload)
        r2 = run_training_epoch(payload)

        self.assertEqual(r1["candidateScore"], r2["candidateScore"])
        self.assertEqual(r1["candidateParameters"], r2["candidateParameters"])
        self.assertIsInstance(r1["shouldPromote"], bool)
        self.assertIn(r1["verdict"], {"PASS", "CONDITIONAL", "FAIL", "INSUFFICIENT_DATA"})
        cand = r1["candidateParameters"]
        self.assertGreaterEqual(cand["stopLossPct"], 1.5)
        self.assertGreaterEqual(cand["takeProfitPct"], round(cand["stopLossPct"] * 1.5, 2))

    def test_ai_candidate_is_clamped_to_risk_bounds(self):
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
