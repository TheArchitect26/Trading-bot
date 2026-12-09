# QuantPilot V3 Engineering Changelog & Operational Runbook

## Overview
QuantPilot V3 upgrades the autonomous paper-trading and quantitative research platform so that all machine learning, parameter optimization, and AI co-pilot memory operate exclusively on real market data while preserving every existing safety lock:
- **Paper-Only Guarantee**: `liveTradingLocked = true` and `noLeverage = true` remain permanently enforced in backend persistence, API sanitizers, and `/quant_engine/risk_engine.py`. No live brokerage order-routing paths exist.
- **Deterministic Risk Authority**: Python `risk_engine.py` remains the final authority on position sizing, concentration, drawdown limits, daily loss limits, and trade vetoes. Neither the Gemini AI Brain nor the meta-model can ever raise size above the Risk Engine cap or loosen risk limits.

---

## Phase-by-Phase Engineering Decisions

### Phase 1 — Stop Learning on Simulated Data & Persist Real Market History
- **Simulated Data Quarantine**: Added `isSimulated` / `data_source` enforcement across `quant_engine/trainer.py`, `server/autoTrainer.ts`, `server/aiBrain.ts`, and `server/metaLabeling.ts`. Simulated bars (`quant_engine/market_sim.py`, `source='demo_sim'`) are rejected before any epoch, parameter promotion, meta-model sample collection, or AI lesson extraction runs.
- **Clear UI & Log Pause State**: System Monitor, AI Analyst, and System Logs surface `"Training paused: no live data"` whenever real bar coverage falls below threshold or live market data is disconnected.
- **Rate-Limit Resilience (`server/providers/marketData.ts`)**: Added request batching, timeframe-aware minimum refresh intervals (`1m: 30s`, `5m: 2m`, `15m: 5m`, `1H: 15m`, `1D: 10m`), exponential backoff with +/-20% jitter, prioritised symbol queue (open positions > watchlist > scanner), and reduced universe fallback under tight HTTP 429 conditions.
- **Persistent Bar Store & Readiness Gate (Migration `v13`)**: Added `market_bars` (`UNIQUE(symbol, timeframe, timestamp)`), incremental backfill, and `trainer_runtime_state`. Training requires `MIN_REAL_BARS_FOR_TRAINING` (default `250`) real bars per target symbol.

### Phase 2 — Meta-Labeling Predictive Layer (Pure Python)
- **Full Signal Dataset & Triple-Barrier Outcomes (Migration `v14`)**: Created `signal_dataset` storing every BUY signal (taken, vetoed, or skipped) with its 16-feature indicator vector, risk decision, AI gate verdict, and asynchronous triple-barrier outcome (`win` / `loss` / `timeout`, realized return net of costs, MAE %, MFE %).
- **Pure-Python ML (`quant_engine/meta_model.py`)**: Implemented zero-external-dependency L2-regularized Logistic Regression + Gradient-Boosted Stumps fallback so the production Docker container needs no extra pip packages.
- **Leak-Free Evaluation & Sizing**: Trained with walk-forward splits using label-horizon purging and embargoing, Platt sigmoid calibration, and out-of-sample threshold selection. Sizing uses fractional Kelly capped at `<= 0.25x` Kelly and always bounded by Risk Engine limits.
- **Shadow Mode Promotion Gate**: Models versioned in `model_versions` remain in `SHADOW` mode until at least `200` real-data labelled signals exist for training and at least `30` labelled out-of-sample trades beat the uncalibrated baseline net of costs.

### Phase 3 — Trainer Upgrade & Live-Paper Challenger Confirmation
- **Bounded Search + Single-Use Holdout**: Replaced 3-candidate mutations in `quant_engine/trainer.py` with >=44 bounded random + local search candidates evaluated strictly on the development split; each chronological holdout window is locked in `holdout_windows_used` (Migration `v15`) for single-use final confirmation only.
- **Institutional Promotion Gates (`quant_engine/validator.py`)**: Requires `>= 30` out-of-sample trades, positive net expectancy after spread + volume-slippage + fee friction, drawdown compliance, parameter stability, **Deflated Sharpe Ratio** (Bailey & López de Prado adjustment for trial count), and outperformance against both **Random-Entry** and **Buy-and-Hold SPY** baselines. Crypto assets annualize on 365 days; equities on 252.
- **Live-Paper Challenger Confirmation (`server/challengerManager.ts`)**: Promoted candidates deploy as a `CHALLENGER` at `0.5x` size for `>= 20` live paper trades before replacing the incumbent, with automatic rollback via `quant_engine/drift.py` on degradation.

### Phase 4 — Fail-Safe AI Brain & Evidence-Backed Lessons
- **Fail-Safe Pre-Trade Gate**: When Gemini is enabled on a BUY signal and unavailable or errors, full `1.0x` approval is forbidden. It executes `REDUCE_50` (`0.5x` CAUTION, configurable via `AI_UNAVAILABLE_ACTION=REDUCE_50|SKIP`) or `SKIP` (`0x` VETO) and logs `AI_REVIEW_UNAVAILABLE` in `risk_events`.
- **Configurable Model + Startup Probe**: Reads `AI_MODEL` (default `gemini-4-hydrogen`) and `AI_MODEL_FALLBACKS` (`gemini-3-flash-preview,gemini-2.5-flash`). Startup runs a cheap probe and surfaces explicit failure/fallback alerts in System Monitor.
- **Statistical Lesson Evidence & Expiry**: Lessons require `>= 15` supporting closed trades, stored win rate & expectancy, and two-sided statistical significance (`p <= 0.10`). Unproven lessons stay inactive, carry a 21-day TTL, and are re-tested as new trades close (checking both significance and expectancy sign preservation). `applyStyleAdaptations` enforces one-way risk tightening (`stopLossPct`, `trailingStopPct`, and `maxHoldMinutes` can never loosen).

### Phase 5 — Learning Analytics & Weekly Reviews
- Added `/server/learningAnalytics.ts`, `/api/learning/overview`, `/api/learning/challengers`, `/api/learning/weekly-review`, and automated 7-day scheduling in `autoTrainer.ts`.
- Added the **Learning** view inside `AIAnalystPage.tsx` showing real data readiness, labelled sample counters, probability calibration curve, feature importances, model versions, active challenger vs incumbent, promotions/rollbacks, per-strategy/per-regime metrics, paper fill slippage vs signal price, and weekly review enable/disable guidance.

### Phase 6 & 7 — Security, Off-Host Backups, Readiness & Railway Hardening
- **Production `SESSION_SECRET` Enforcement**: Server fails fast at boot in `NODE_ENV=production` if `SESSION_SECRET` is missing or shorter than 32 characters.
- **Deterministic Builds**: Added `package-lock.json` and pinned `node:22.23.5-bookworm-slim` + `npm ci` in `Dockerfile`.
- **Off-Host S3 Backups**: Added zero-dependency AWS SigV4 uploader (`server/s3Backup.ts`) invoked automatically from `createVerifiedBackup()` when `BACKUP_S3_*` variables are configured, plus `npm run test:backup` (`scripts/test-backup-restore.ts`) verifying online backup, restore copy, SHA-256 parity, and `PRAGMA integrity_check`.
- **Readiness Probe**: Added public unauthenticated `GET /readyz` verifying SQLite integrity, Python worker health, live market data readiness, trainer state, meta-model state, and AI model probe status.

---

## Railway Deployment Checklist
1. **Single Replica Only (SQLite WAL)**: Keep `numReplicas = 1` and `sleepApplication = false` in `railway.toml`.
2. **Persistent Volume**: Attach a Railway Volume mounted at `/app/data` and set:
   - `QUANTPILOT_DB_PATH=/app/data/quantpilot.db`
   - `QUANTPILOT_BACKUP_DIR=/app/data/backups`
3. **Mandatory Secrets**:
   - `SESSION_SECRET`: 32+ random characters (`openssl rand -hex 32`)
   - `ADMIN_PASSCODE`: 10+ character owner passcode (or claim once via UI on first launch)
   - `GEMINI_API_KEY`: Gemini API key
   - `MASSIVE_API_KEY`: Massive market data API key for real-bar training & paper scanning
4. **Optional Off-Host S3 / R2 Backups**: Set `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`, `BACKUP_S3_REGION`, and `BACKUP_S3_ENDPOINT` (with `BACKUP_S3_FORCE_PATH_STYLE=true` for Cloudflare R2 / MinIO).

---

## Repository Hygiene: Untracking & Purging Committed SQLite Data
`data/`, `backups/`, `*.db`, `*.db-wal`, and `*.db-shm` are now excluded in `.gitignore`. If local SQLite files were ever committed and pushed to a remote Git repository before `.gitignore` was updated:
1. Untrack from the working index without deleting local files:
   ```bash
   git rm -r --cached data/ backups/ *.db *.db-wal *.db-shm
   git commit -m "chore: untrack local sqlite databases and backup artifacts"
   ```
2. Purge historical blobs before force-pushing (coordination required across collaborators):
   ```bash
   git filter-repo --invert-paths --path data/ --path backups/ --path-glob '*.db' --path-glob '*.db-wal' --path-glob '*.db-shm'
   ```
