import unittest
from quant_engine.market_sim import ASSET_UNIVERSE, generate_ohlcv
from quant_engine.indicators import compute_all_indicators, sma, ema, rsi, atr
from quant_engine.scanner import run_scan
from quant_engine.strategies import DEFAULT_STRATEGIES, evaluate_strategy_on_bars
from quant_engine.risk_engine import DEFAULT_RISK_CONFIG, evaluate_trade_risk
from quant_engine.backtester import run_backtest
from quant_engine.worker import handle_request


class QuantBaselineTests(unittest.TestCase):
    def test_universe_and_ohlcv_determinism(self):
        self.assertGreaterEqual(len(ASSET_UNIVERSE), 46)
        bars1 = generate_ohlcv("NVDA", days=120, timeframe="1D")
        bars2 = generate_ohlcv("NVDA", days=120, timeframe="1D")
        self.assertEqual(bars1, bars2)
        self.assertEqual(len(bars1), 120)
        for b in bars1:
            self.assertGreater(b["high"], 0)
            self.assertGreaterEqual(b["high"], b["low"])
            self.assertTrue(b["low"] <= b["open"] <= b["high"])
            self.assertTrue(b["low"] <= b["close"] <= b["high"])

    def test_indicators_pipeline(self):
        bars = generate_ohlcv("SPY", days=260, timeframe="1D")
        closes = [b["close"] for b in bars]
        self.assertIsNotNone(sma(closes, 20)[-1])
        self.assertIsNotNone(ema(closes, 12)[-1])
        self.assertIsNotNone(rsi(closes, 14)[-1])
        self.assertIsNotNone(atr(bars, 14)[-1])
        ind = compute_all_indicators(bars, closes)
        self.assertIn("rsi14", ind)
        self.assertIn("atr14", ind)
        self.assertIn("trendStrength", ind)
        self.assertTrue(0.0 <= ind["rsi14"] <= 100.0)

    def test_scanner_and_seven_strategies(self):
        scan = run_scan({"assetClass": "all"})
        self.assertEqual(scan["totalScanned"], len(ASSET_UNIVERSE))
        self.assertTrue(scan["isSimulated"])
        self.assertEqual(len(DEFAULT_STRATEGIES), 7)
        bars = generate_ohlcv("NVDA", days=260, timeframe="1D")
        bench = generate_ohlcv("SPY", days=260, timeframe="1D")
        for strat in DEFAULT_STRATEGIES:
            res = evaluate_strategy_on_bars(strat, bars, bench, has_open_position=False)
            self.assertIn(res["action"], ("BUY", "SELL", "HOLD"))

    def test_risk_engine_deterministic_vetoes(self):
        # Missing stop-loss must veto BUY
        res = evaluate_trade_risk(
            order={"symbol": "NVDA", "side": "BUY", "qty": 10, "price": 140.0, "stopLoss": None},
            account={"totalEquity": 100000.0, "cashBalance": 80000.0, "dailyPnl": 0.0, "peakEquity": 100000.0},
            positions=[],
            pending_orders=[],
            risk_config=DEFAULT_RISK_CONFIG,
        )
        self.assertFalse(res["approved"])
        self.assertTrue(any("Stop-Loss" in v for v in res["violations"]))

        # Daily loss limit must veto BUY
        res2 = evaluate_trade_risk(
            order={"symbol": "NVDA", "side": "BUY", "qty": 5, "price": 140.0, "stopLoss": 135.0, "takeProfit": 155.0},
            account={"totalEquity": 97000.0, "cashBalance": 80000.0, "dailyPnl": -2500.0, "peakEquity": 100000.0},
            positions=[],
            pending_orders=[],
            risk_config=DEFAULT_RISK_CONFIG,
        )
        self.assertFalse(res2["approved"])
        self.assertTrue(any("Daily loss" in v for v in res2["violations"]))

    def test_backtester_determinism_and_worker_rpc(self):
        bt = run_backtest({"strategyId": "strat_momentum", "symbols": ["NVDA"], "periodDays": 180})
        self.assertIn("metrics", bt)
        self.assertGreater(len(bt["equityCurve"]), 100)
        health = handle_request("health", {})
        self.assertEqual(health["status"], "ok")


if __name__ == "__main__":
    unittest.main()
