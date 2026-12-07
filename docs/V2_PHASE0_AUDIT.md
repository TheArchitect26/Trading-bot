# QuantPilot V2 — PHASE 0 Repository Audit, Architecture & Baseline

## 1. Current Repository Architecture
- **Frontend (`/src/`)**: React 19 + TypeScript + Tailwind CSS v4 + Vite 8 PWA (`vite-plugin-pwa`), 15 functional pages (`Overview`, `Market Scanner`, `Watchlists`, `Paper Trading`, `Portfolio`, `Trade History`, `Strategy Lab`, `Backtesting`, `Risk Management`, `AI Analyst`, `Market News`, `Alerts`, `System Monitor`, `API Connections`, `Settings`) + `AssetDetailModal` and `LayoutShell` (desktop sidebar + mobile 5-tab bar + drawer).
- **Backend (`/server.ts`, `/server/`)**: Express + `ws` WebSocket server on port 3000 (`tsx server.ts`), SQLite WAL database (`data/quantpilot.db` via `better-sqlite3`), AES-256-GCM encrypted credential vault, automated paper bot state machine (`botEngine.ts`), Massive/Alpaca Paper/SnapTrade provider abstractions, `@google/genai` server-side AI Analyst (`gemini-4-hydrogen`), and persistent child-process JSON-RPC bridge (`pythonBridge.ts`) to Python.
- **Python Quantitative Engine (`/quant_engine/`)**: Pure Python 3.11 stdlib engine (portable without external binary dependencies) providing `indicators.py`, `market_sim.py` (46-asset universe tagged `source='demo_sim'`), `scanner.py`, `strategies.py` (7 baseline + custom), `risk_engine.py` (deterministic veto engine), `backtester.py` (bar-by-bar no-look-ahead simulation), `worker.py`, and `api.py`.

## 2. Database & Backup Checkpoint
- **Checkpoint created**: `backups/quantpilot_v1_baseline.db` (online SQLite `.backup()` snapshot) + `backups/v1_baseline_manifest.json`.
- **Verified V1 table counts**: 25 tables intact (including `trading_accounts`: 1, `positions`: 3, `trades`: 9, `portfolio_snapshots`: 30, `strategies`: 7, `strategy_versions`: 7, `watchlists`: 4, `watchlist_items`: 24, `backtests`: 1, `settings`: 6, `broker_connections`: 3, `alerts`: 3, `notifications`: 2, `news_articles`: 5, `scan_presets`: 3).

## 3. Identified V1 -> V2 Architectural Gaps & Risks
1. **No versioned schema migrations**: `initSchema()` uses unversioned `CREATE TABLE IF NOT EXISTS` statements; V2 requires a `schema_migrations` ledger with checksums and non-destructive `ALTER TABLE` / additive tables so existing V1 records remain intact.
2. **Market Data Integrity**: `marketData.ts` falls back on provider HTTP failures without formal OHLCV structural checks (missing bars, duplicates, out-of-order timestamps, `high < low`, stale timestamps, zero-volume anomalies) or blocking new entries on critical feed failure.
3. **System Reliability & Startup Recovery**: `server.ts` has no startup reconciliation sequence verifying DB integrity, restoring pending orders/positions, checking stops, or enforcing `RESTRICTED` entry locks when reconciliation fails. Graceful `SIGTERM`/`SIGINT` shutdown and bot/worker heartbeat telemetry are needed.
4. **No Market Regime Layer**: Strategies evaluate blindly without explicit regime classification (`STRONG_BULLISH`, `RANGE_BOUND`, `HIGH_VOLATILITY`, `RISK_OFF`, etc.) or regime-aware eligibility/sizing multipliers.
5. **Backtesting vs Validation & Risk Depth**: Backtester computes single-window equity curves without walk-forward rolling train/test splits, out-of-sample separation, 2D parameter sensitivity heatmaps, Monte Carlo trade-sequence/block bootstrap stress testing, or execution quality simulation (spread, liquidity caps, partial fills, unfilled limits).
6. **Portfolio Correlation & Strategy Drift**: `risk_engine.py` checks static position/sector caps without return correlation matrices, portfolio beta/volatility, or rolling strategy drift/decay detection (`HEALTHY`/`WARNING`/`DEGRADED`/`SUSPENDED`).
7. **AI Analyst Structure & Research Memory**: `aiAnalyst.ts` uses free-form analytical output without role separation (`MARKET ANALYST`, `STRATEGY RESEARCHER`, `RISK OFFICER`, `PERFORMANCE REVIEWER`), mandatory 7-section report formatting, auditable `research_reports`, hypothesis memory, reproducible Daily/EOD briefings, or event/catalyst risk windows.

## 4. V2 Navigation Plan
Preserve all 15 V1 modules and add only 4 dedicated top-level modules:
- `Regime Intelligence`
- `Validation Center`
- `Portfolio Risk`
- `Data & Reliability`
All other V2 features (Monte Carlo, Execution Quality, Strategy Health/Drift, Risk Event Center, AI Researcher Roles, Hypothesis Memory, Catalyst Calendar, Daily/EOD Briefings) integrate natively inside the existing Strategy Lab, Backtesting, Paper Trading, Risk Management, AI Analyst, and Market News screens.

## 5. Baseline Verification Results
- `npm run lint` (`tsc --noEmit`): Passed (0 errors).
- `npm run build` (`vite build` + PWA): Passed.
- `npm test` (`tests/server/baseline.test.ts` + `tests/python/test_quant_baseline.py`): Verified after fixing OHLC range assertion.
