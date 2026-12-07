import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from quant_engine.portfolio_intel import analyze_portfolio_intelligence
from quant_engine.risk_engine import evaluate_trade_risk


class TestPortfolioIntelligence(unittest.TestCase):
    def test_correlation_hhi_beta_and_exposures(self):
        res = analyze_portfolio_intelligence({
            "account": {"totalEquity": 100000, "cashBalance": 60000, "dailyPnl": -250, "peakEquity": 101000},
            "positions": [
                {"symbol": "NVDA", "qty": 100, "currentPrice": 200, "marketValue": 20000, "sector": "Semiconductors", "strategyName": "Momentum"},
                {"symbol": "AAPL", "qty": 100, "currentPrice": 200, "marketValue": 20000, "sector": "Technology", "strategyName": "Trend"},
            ],
            "riskConfig": {"maxDailyLossPct": 2.0, "maxPortfolioDrawdownPct": 5.0, "minCashReservePct": 20.0, "maxOpenPositions": 5},
        })
        m = res["metrics"]
        self.assertGreaterEqual(m["portfolioVolatilityPct"], 0.0)
        self.assertAlmostEqual(m["herfindahlIndex"], 0.5, places=2)
        self.assertIn("NVDA", res["correlationMatrix60D"])
        self.assertIn("SPY", res["correlationMatrix60D"])
        dims = {e["dimension"] for e in res["exposures"]}
        self.assertTrue({"asset", "sector", "strategy", "assetClass", "regime", "currency"}.issubset(dims))

    def test_high_pairwise_correlation_vetoes_in_risk_engine(self):
        res = evaluate_trade_risk(
            order={"symbol": "AMD", "side": "BUY", "qty": 50, "price": 150, "stopLoss": 144, "takeProfit": 165},
            account={"totalEquity": 100000, "cashBalance": 85000, "dailyPnl": 0, "peakEquity": 100000},
            positions=[{"symbol": "NVDA", "qty": 100, "marketValue": 15000, "sector": "Semiconductors"}],
            pending_orders=[],
            risk_config={"maxPairwiseCorrelation": 0.85},
            recent_state={"candidateMaxCorrelation": 0.91},
        )
        self.assertFalse(res["approved"])
        self.assertTrue(any("correlation" in v.lower() for v in res["violations"]))


if __name__ == "__main__":
    unittest.main()
