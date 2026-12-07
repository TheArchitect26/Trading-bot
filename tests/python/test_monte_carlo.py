import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from quant_engine.monte_carlo import run_monte_carlo


class TestMonteCarloSimulator(unittest.TestCase):
    def test_seeded_reproducibility_and_percentiles(self):
        trades = [
            {"pnlPct": 3.2}, {"pnlPct": -1.8}, {"pnlPct": 4.5}, {"pnlPct": -2.1},
            {"pnlPct": 2.6}, {"pnlPct": -1.2}, {"pnlPct": 5.1}, {"pnlPct": -2.9},
            {"pnlPct": 1.9}, {"pnlPct": -1.5}, {"pnlPct": 3.8}, {"pnlPct": 2.2},
        ]
        cfg = {
            "trades": trades,
            "simulations": 250,
            "horizonTrades": 40,
            "blockSize": 3,
            "seed": 1337,
            "initialCapital": 100000,
        }
        r1 = run_monte_carlo(cfg)
        r2 = run_monte_carlo(cfg)
        self.assertEqual(r1["status"], "OK")
        self.assertEqual(r1["percentiles"], r2["percentiles"])
        self.assertEqual(r1["probabilities"], r2["probabilities"])
        eq = r1["percentiles"]["terminalEquity"]
        self.assertLessEqual(eq["p5"], eq["p25"])
        self.assertLessEqual(eq["p25"], eq["p50"])
        self.assertLessEqual(eq["p50"], eq["p75"])
        self.assertLessEqual(eq["p75"], eq["p95"])

    def test_insufficient_trades_rejected_without_fabrication(self):
        res = run_monte_carlo({"trades": [{"pnlPct": 1.0}, {"pnlPct": -0.5}]})
        self.assertEqual(res["status"], "INSUFFICIENT_DATA")


if __name__ == "__main__":
    unittest.main()
