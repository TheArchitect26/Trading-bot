# QuantPilot — Personal AI Quantitative Trading System

QuantPilot is a full-stack, mobile-first Progressive Web App (PWA) for personal quantitative market research, technical analysis, zero-look-ahead backtesting, deterministic risk management, and automated paper trading.

> **Disclaimer**: Initial builds operate exclusively in **Paper Trading Mode**. Live real-money brokerage execution and deposits/withdrawals are disabled by safety locks. Demo Mode uses clearly labeled simulated OHLCV market data until live provider API keys are configured.

---

## Architecture Overview

1. **Frontend (React + TypeScript + Vite + Tailwind CSS + Recharts + PWA)**
   - Mobile-first responsive interface (dark default + optional light theme) with desktop sidebar, mobile bottom tab bar, and full 15-module navigation drawer.
   - Installable PWA (`vite-plugin-pwa`) with offline asset precaching and `localStorage` fallback caching for previously loaded portfolio/scanner views.
   - Real-time WebSocket updates (`/ws`) for bot state transitions, paper executions, and alerts.

2. **Python Quantitative Engine (`quant_engine/`)**
   - `quant_engine/indicators.py`: Pure-Python technical indicator calculations (SMA, EMA, Wilder RSI, MACD, Bollinger Bands, Z-Score, ATR, Annualized Volatility, Relative Volume, VWAP, Trend Strength, Breakout channels, Relative Strength vs SPY).
   - `quant_engine/scanner.py`: Multi-factor asset scanner & transparent 0–100 Opportunity Ranking engine across Stocks, ETFs, and Crypto.
   - `quant_engine/strategies.py`: 7 core strategies (Adaptive Momentum, Dual-EMA Trend Following, Volatility Range Breakout, Bollinger Mean Reversion, Filtered RSI Regime, Configurable MA Crossover, Benchmark Relative Strength) + custom rule support.
   - `quant_engine/risk_engine.py`: Independent deterministic Risk Management engine with veto authority over every manual or automated trade (0.5% default risk/trade, max 5 positions, 2% daily loss limit, 5% max drawdown, mandatory stop-loss, no leverage, no averaging down).
   - `quant_engine/backtester.py`: Strict bar-by-bar event-driven historical simulator with zero look-ahead bias (signals evaluated on bar `t` close, executed on bar `t+1` open with fees and slippage).
   - `quant_engine/worker.py`: Persistent JSON-RPC stdin/stdout worker invoked by the Node server.
   - `quant_engine/api.py` & `quant_engine/Dockerfile`: Container-ready FastAPI microservice wrapper for independent Python deployment.

3. **Backend Orchestrator & Persistence (`server.ts`, `server/`)**
   - Express HTTP server + WebSocket server (`ws`) + Vite middleware on port `3000`.
   - SQLite WAL database (`data/quantpilot.db`) with transaction-safe order execution (`executePaperOrderTx`), idempotent `client_order_id` checks, AES-256-GCM server-side credential encryption, and immutable audit logs.
   - Automated Bot State Machine (`server/botEngine.ts`) executing the full scan → analyze → signal → Python risk check → paper order → SL/TP management loop.
   - AI Financial Analyst (`server/aiAnalyst.ts`) powered by `@google/genai` (`gemini-4-hydrogen`) with controlled function calling into real portfolio, scanner, trade, risk, and backtest data.
   - Provider Abstractions (`server/providers/`): Massive Market Data, SnapTrade Read-Only Aggregation, and Telegram/Webhook notifications.

---

## Local Development Setup

### Prerequisites
- Node.js 20+
- Python 3.11+

### Steps
1. Install Node dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and add any optional API keys:
   ```bash
   cp .env.example .env
   ```
3. Start the full-stack server (Express + WebSocket + Python Quant Engine + Vite):
   ```bash
   npm run dev
   ```
   Open `http://localhost:3000`.

### Production Build
```bash
npm run build
NODE_ENV=production npm start
```

### Independent Python FastAPI Container (Optional)
```bash
cd quant_engine
docker build -t quantpilot-engine .
docker run -p 8000:8000 quantpilot-engine
```
Set `PYTHON_ENGINE_URL=http://localhost:8000` in `.env` to route quantitative RPC calls to the standalone Python container.

---

## Environment Variables (`.env.example`)

| Variable | Required | Description |
|---|---|---|
| `GEMINI_API_KEY` | Optional (for AI Analyst & News AI) | Server-side Gemini API key |
| `SESSION_SECRET` | **Required in prod** | 32+ character secret for credential vault encryption & session signing |
| `ADMIN_PASSCODE` | **Recommended in prod** | Owner passcode (10+ chars) locking all API & WebSocket routes (overrides first-run setup) |
| `MASSIVE_API_KEY` | Optional | Massive Market Data REST/WebSocket API key |
| `MASSIVE_BASE_URL` | Optional | Massive REST base URL (`https://api.massive.com`) |
| `SNAPTRADE_CLIENT_ID` | Optional | SnapTrade read-only client ID |
| `SNAPTRADE_CONSUMER_KEY` | Optional | SnapTrade consumer key |
| `TELEGRAM_BOT_TOKEN` | Optional | Telegram Bot token for alert dispatch |
| `TELEGRAM_CHAT_ID` | Optional | Target Telegram chat ID |
| `ALERT_WEBHOOK_URL` | Optional | Webhook URL for email/external alert relay |
| `QUANTPILOT_DB_PATH` | Optional | Persistent SQLite path (Docker default: `/app/data/quantpilot.db`) |
| `QUANTPILOT_BACKUP_DIR` | Optional | Persistent SQLite backup folder (Docker default: `/app/data/backups`, auto-pruned to latest 10) |
| `PYTHON_ENGINE_URL` | Optional | External FastAPI Python engine URL |
| `PYTHON_ENGINE_TOKEN` | Optional | Shared `X-Engine-Token` secret when running a separate FastAPI Python container |

---

## 24/7 Always-On Hosting

Because QuantPilot runs continuous background loops (paper-trading bot + 7-day autonomous self-training) and stores its ledger in SQLite WAL, **use an always-on host with a persistent disk** (avoid scale-to-zero free tiers). Active bots and 7-day training sessions automatically resume after restarts or redeploys, and `/healthz` reports liveness.

### Option 1 — Any Linux VPS (Recommended, ~$4–6/mo: Hetzner, DigitalOcean, Linode)
```bash
git clone <your-repo-url> quantpilot && cd quantpilot
cp .env.example .env   # Fill in GEMINI_API_KEY, MASSIVE_API_KEY, SNAPTRADE_*, and a 32+ char SESSION_SECRET
docker compose up -d --build
```
- Data & backups persist in `./data` across restarts and upgrades (`restart: unless-stopped`).
- For private access without exposing port `3000` publicly, set `BIND_HOST=127.0.0.1` in `.env` and connect via Tailscale, Cloudflare Tunnel/Access, or Nginx/Caddy with Basic Auth + HTTPS.

### Option 2 — Railway (Easiest Cloud Platform)
1. Push this repo to a **private** GitHub repository and create a new Railway project from it (`railway.toml` + `Dockerfile` are auto-detected, with `sleepApplication = false` and `numReplicas = 1` for SQLite safety).
2. Attach a **Volume** mounted at `/app/data` (the container entrypoint automatically sets ownership on the mounted volume and then drops to the unprivileged `node` user).
3. Add your secrets in **Variables** (`SESSION_SECRET` — generate a 32+ char random string with `openssl rand -hex 32`, `ADMIN_PASSCODE` — strong 10+ char owner passcode, `GEMINI_API_KEY`, `MASSIVE_API_KEY`, `SNAPTRADE_CLIENT_ID`, `SNAPTRADE_CONSUMER_KEY`).
4. Leave replica count at **1** (SQLite WAL requires a single writer) and verify `GET /healthz` returns `200 OK`. If you omit `ADMIN_PASSCODE`, open the deployed URL immediately and complete the one-time owner passcode setup screen.

### Option 3 — Render (1-Click Blueprint)
1. Push this repo to GitHub and choose **New → Blueprint** on Render (`render.yaml` configures an always-on Starter container with a 2 GB persistent SSD at `/app/data` and `/healthz`).
2. Enter your secret values when prompted.

### Option 4 — Fly.io
```bash
fly launch --no-deploy --copy-config
fly volumes create quantpilot_data --size 2 --region lhr
fly secrets set GEMINI_API_KEY=... MASSIVE_API_KEY=... SNAPTRADE_CLIENT_ID=... SNAPTRADE_CONSUMER_KEY=... SESSION_SECRET=$(openssl rand -hex 32)
fly deploy
```
`fly.toml` keeps `auto_stop_machines = "off"` and `min_machines_running = 1` so background jobs run continuously.
