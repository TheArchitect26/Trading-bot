# Security Summary

**Reviewed Files**: 28
**Issues Resolved**: 15

### Issues Resolved (Railway Pre-Launch Audit)
| Area | File | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|
| Public API & Bot Controls Lock | `server/auth.ts`, `server.ts`, `src/components/AuthGate.tsx`, `src/lib/api.ts`, `src/App.tsx` | All `/api/*` endpoints (trading orders, account resets, API connections, bot controls, backups) were reachable without signing in when hosted on a public Railway domain. | Critical | Fixed | Added owner passcode authentication using `scrypt` salted password hashes and constant-time checks. Supports `ADMIN_PASSCODE` environment override plus an atomic one-time first-run setup claim (`POST /api/auth/setup` locks immediately after first claim, returning `409` on retries). Every non-auth `/api/*` route requires an HMAC-SHA256 `Authorization: Bearer` token held strictly in browser memory (never saved in `localStorage`/`sessionStorage`), with 12-hour expiry and immediate server-side revocation on lock/sign-out. |
| Real-Time WebSocket Protection | `server.ts`, `server/auth.ts`, `src/App.tsx` | The `/ws` upgrade handler accepted any unauthenticated connection from any website origin. | High | Fixed | Enforced same-host `Origin` verification (`403` on mismatch before consuming tickets) and short-lived (45-second) single-use upgrade tickets issued via authenticated `POST /api/auth/ws-ticket` so Bearer tokens never appear in WebSocket URLs or proxy logs. |
| Railway Persistent Volume Permissions | `docker-entrypoint.sh`, `Dockerfile` | Running straight as `USER node` crashes on Railway when `/app/data` is freshly mounted owned by `root:root`. | High | Fixed | Added a minimal POSIX entrypoint that ensures `/app/data` and `/app/data/backups` are owned by `node:node` on boot, then permanently drops privileges to the unprivileged `node` user via `setpriv` before starting Node. Removed the `VOLUME` directive from `Dockerfile`. |
| Railway Always-On & Single-Writer Safety | `railway.toml` | Default Railway behavior can put idle apps to sleep or scale replicas above 1, interrupting 24/7 loops or causing SQLite write contention. | High | Fixed | Pinned `sleepApplication = false` and `numReplicas = 1` in `railway.toml` alongside `/healthz` readiness checks and clean `wal_checkpoint(TRUNCATE)` shutdown handling. |
| Per-IP Rate Limiting & Brute-Force Guard | `server.ts` | Previous rate limiting shared one global counter across all visitors and left auth, scanner, paper orders, resets, backups, and connection edits unprotected. | High | Fixed | Upgraded `checkRateLimit` to bounded per-IP bucketing behind `trust proxy`. Added a global `/api` burst cap (`240/min/IP`), strict auth brute-force protection (`8/15min/IP`), and per-IP caps on scanner, orders, resets, manual bot cycles, backups, and connection mutations. |
| Request Type & Risk Limit Validation | `server.ts`, `server/aiAnalyst.ts` | Non-string `name` values on `POST /api/strategies` or `POST /api/alerts` threw uncaught `500` errors; `summarizeNewsWithAI` did not verify array input; risk config updates had no upper/lower clamps or leverage lock on `/api/risk/config` or `/api/settings/risk`. | Medium | Fixed | Added explicit type, length, plain-object, and allowlist checks across strategy, alert, watchlist, scanner preset, hypothesis, and AI prompt routes; capped `articleIds` to max 12 validated strings; enforced deterministic bounds clamping plus permanent `noLeverage: true` / `allowLeverage: false` locks on both risk endpoints; and stripped unsafe object prototype keys. |
| Response Headers & Error Handling | `server.ts`, `src/lib/api.ts` | Express exposed `X-Powered-By`, lacked HSTS and Content-Security-Policy headers, cached some API reads, and returned raw error pages on malformed JSON. | Medium | Fixed | Disabled `x-powered-by`, added strict production CSP (iframe-compatible without `X-Frame-Options`), production `Strict-Transport-Security`, `Cache-Control: no-store` on all `/api/*` responses, and JSON `400`/`413`/`500` error handlers without stack trace leaks. Skipped offline browser caching for sensitive routes and prevented cached fallbacks on `401`/`403` responses. |
| Backup Retention & Path Safety | `server/recovery.ts` | Repeated manual or scheduled SQLite backups could gradually fill a small Railway persistent volume. | Medium | Fixed | Added a strict backup trigger allowlist, verified destination path confinement inside `QUANTPILOT_BACKUP_DIR`, and added automatic retention pruning keeping the latest 10 verified backups. |
| Standalone Python Service Hardening | `quant_engine/api.py`, `server/pythonBridge.ts` | The optional standalone FastAPI wrapper allowed wildcard browser origins (`*`), exposed interactive `/docs`/`/redoc`, and accepted unauthenticated RPC calls. | Medium | Fixed | Restricted CORS via `PYTHON_ENGINE_CORS_ORIGINS`, disabled public `/docs` and `/redoc`, added constant-time `X-Engine-Token` authentication (`PYTHON_ENGINE_TOKEN`), validated RPC method names, and returned safe `500` messages. |
| Production Session Secret Guard | `server/db.ts`, `.env.example`, `render.yaml`, `README.md` | Ephemeral in-memory secrets make encrypted provider credentials unreadable after a container restart or redeploy if `SESSION_SECRET` is omitted. | Medium | Fixed | Added a clear startup warning when `SESSION_SECRET` is missing or shorter than 32 characters in production, documented both `SESSION_SECRET` and `ADMIN_PASSCODE` across `.env.example`, `render.yaml`, and `README.md`. |

### Earlier Verified Fixes (Retained)
| Area | File | Impact | Status | How It Was Fixed |
|---|---|---|---|---|
| Outbound Provider & Webhook URL Filtering | `server/security.ts`, `server/providers/*` | High | Fixed | Enforced exact HTTPS/WSS allowlists and blocked local/private/cloud-metadata addresses both on save and before outbound fetches. |
| Signed Broker Connection Verification | `server/providers/brokers.ts` | Medium | Fixed | Switched SnapTrade verification to HMAC-SHA256 signed requests against `/api/v1/snapTrade/listUsers` (legacy Alpaca integration fully removed). |
| External News Link Safety | `src/pages/MarketNewsPage.tsx`, `src/lib/format.ts`, `server/security.ts` | High | Fixed | Restricted rendered external links to `http:`/`https:` schemes with `rel="noopener noreferrer"`. |
| Credential Vault Status & Wipe | `server.ts`, `server/providers/*` | Medium | Fixed | Flagged unreadable ciphertext after secret rotation and added `DELETE /api/connections/:provider` to wipe stored vault keys. |
| Transitive Build-Time Dependency Advisories | `package.json`, `bun.lock` | Low | Verified Safe (Build-Only) | `bun audit` reported 7 advisories exclusively inside `vite-plugin-pwa@2.0.0 > workbox-build` (`glob`, `minimatch`, `cross-spawn`). Zero advisories exist in any runtime server or browser package; `vite-plugin-pwa@2.0.0` is already on the latest major version and does not run in production on Linux/Railway. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Owner Access & Session Tokens | `server/auth.ts`, `src/lib/api.ts` | Salted `scrypt` passcode hashing, constant-time signature checks, domain-separated signing key, memory-only Bearer tokens, and immediate logout revocation. |
| Encrypted API Credential Vault | `server/db.ts`, `server.ts` | Provider API keys are encrypted at rest with AES-256-GCM using `SESSION_SECRET`, read from server environment variables when set, and never returned to the browser. |
| Database Queries & Storage | `server.ts`, `server/db.ts`, `server/recovery.ts` | Parameterized `better-sqlite3` prepared statements, WAL mode with clean `TRUNCATE` checkpoint on shutdown, versioned migrations, and automatic 10-backup retention. |
| Paper-Only & Risk Engine Locks | `quant_engine/risk_engine.py`, `server.ts` | Live real-money trading stays locked off (`liveTradingLocked: true`), leverage stays disabled (`noLeverage: true`), and every manual or bot order passes the deterministic Python risk engine. |
| Live Market Data Integrity Gate | `server/providers/marketData.ts`, `quant_engine/data_integrity.py` | Live Massive OHLCV feeds are validated before caching or signal generation; stale or malformed candles block new entries. |
| Python Worker Isolation | `quant_engine/*.py` | Pure Python 3.11 standard library with no `eval`, `exec`, `subprocess`, `os.system`, or `pickle` calls. |

---

## PoC Verification

All checks below were executed against an isolated production instance (`NODE_ENV=production`, `PORT=3099`, temporary SQLite database and backup folder) so the clean workspace database (`data/quantpilot.db`) remained untouched.

### 1. Unauthenticated API, Reset, and WebSocket Blocking

#### Summary
| Field | Value |
|---|---|
| Area | Owner Passcode Lock & WebSocket Upgrade Guard |
| Impact | Critical |
| Affected Files | `server.ts`, `server/auth.ts`, `src/components/AuthGate.tsx` |
| Test Scenario | Call `GET /api/overview`, `POST /api/paper/reset`, `GET /api/does-not-exist`, and upgrade `/ws` without signing in |

#### Observed Trace
| Step | Request | Result |
|---|---|---|
| 1 | `GET /healthz` (public Railway readiness probe) | `200 OK` |
| 2 | `GET /api/overview` (no `Authorization` header) | `401 Unauthorized` |
| 3 | `POST /api/paper/reset` with confirmation phrase (no token) | `401 Unauthorized` |
| 4 | Raw WebSocket upgrade to `/ws` (no ticket or token) | `401 Unauthorized` (socket closed) |
| 5 | `GET /api/does-not-exist` (no token) | `401 Unauthorized` |

#### Conclusion
**Verified** — Only `/healthz` and the auth status/setup/login/logout routes respond without a valid owner Bearer token.

---

### 2. Atomic One-Time Setup Claim, Token Revocation, and Brute-Force Throttling

#### Summary
| Field | Value |
|---|---|
| Area | First-Run Claim Race & Login Rate Limiting |
| Impact | High |
| Affected Files | `server/auth.ts`, `server.ts` |
| Test Scenario | Attempt short passcode, claim initial passcode, replay claim, revoke via logout, and send rapid wrong logins |

#### Observed Trace
| Step | Request | Result |
|---|---|---|
| 1 | `POST /api/auth/setup` with `"short"` (< 10 chars) | `400 Bad Request` |
| 2 | `POST /api/auth/setup` with strong 20-char passcode | `200 OK` + signed `qp1.*` Bearer token |
| 3 | Second `POST /api/auth/setup` attempt | `409 Conflict` (setup permanently locked) |
| 4 | `POST /api/auth/logout` with Bearer token, followed by `GET /api/overview` | Logout `200 OK`, reused token rejected with `401 Unauthorized` |
| 5 | 8 consecutive wrong `POST /api/auth/login` calls from same IP | `[401, 401, 401, 401, 401, 429, 429, 429]` (throttled cleanly after 8 total auth attempts in 15 min) |

#### Conclusion
**Verified** — First-run setup cannot be overwritten after claim, logout immediately invalidates tokens, and setting `ADMIN_PASSCODE` in Railway Variables automatically overrides any claimed fallback hash and invalidates earlier claimed tokens (verified in unit tests).

---

### 3. Single-Use WebSocket Tickets & Same-Host Origin Check

#### Summary
| Field | Value |
|---|---|
| Area | Live Stream Hijack & Ticket Replay Protection |
| Impact | High |
| Affected Files | `server.ts`, `server/auth.ts` |
| Test Scenario | Mint a ticket via `POST /api/auth/ws-ticket`, try upgrading from an untrusted `Origin`, upgrade from matching `Origin`, then replay the same ticket |

#### Observed Trace
| Step | Request | Result |
|---|---|---|
| 1 | `POST /api/auth/ws-ticket` (authenticated) | `200 OK` with opaque 32-byte ticket |
| 2 | Upgrade `/ws?ticket=...` with `Origin: https://evil.example` | `403 Forbidden` (rejected before consuming ticket) |
| 3 | Upgrade `/ws?ticket=...` with matching `Origin: http://127.0.0.1:3099` | `101 Switching Protocols` |
| 4 | Replay same `/ws?ticket=...` | `401 Unauthorized` (ticket already burned) |

#### Conclusion
**Verified** — Cross-origin browser connections are blocked without burning valid tickets, and tickets are strictly single-use.

---

### 4. Production Headers, Malformed Input, and Risk Invariant Enforcement

#### Summary
| Field | Value |
|---|---|
| Area | Input Type Safety, Error Handling, Response Headers, and Risk Bounds |
| Impact | Medium |
| Affected Files | `server.ts` |
| Test Scenario | Inspect headers on `/api/overview`, send non-string names, send broken JSON, and try enabling leverage / extreme risk limits |

#### Observed Trace
| Step | Request | Result |
|---|---|---|
| 1 | `GET /api/overview` (authenticated) | `200 OK`; `x-powered-by` absent, `x-frame-options` absent (iframe-safe), `cache-control: no-store`, `x-content-type-options: nosniff`, `strict-transport-security` present, strict `content-security-policy` without `unsafe-eval` |
| 2 | `POST /api/strategies` `{"name": 123}` & `POST /api/alerts` `{"name": 123, "conditionType": "PRICE"}` | Both return `400 Bad Request` (no server crash) |
| 3 | `POST /api/strategies` with broken JSON `{bad json` | `400 Bad Request` (`{"error":"Invalid JSON payload"}`, no stack trace) |
| 4 | `PUT /api/risk/config` `{"allowLeverage": true, "noLeverage": false, "maxRiskPerTradePct": 999, "maxDailyLossPct": 99}` | Clamped to `maxRiskPerTradePct: 5`, `maxDailyLossPct: 15`, `noLeverage: true`, `allowLeverage: false` |
| 5 | `PUT /api/settings/risk` `{"allowLeverage": true, "noLeverage": false, "maxPortfolioDrawdownPct": 500}` | Clamped to `maxPortfolioDrawdownPct: 35`, `noLeverage: true`, `allowLeverage: false` |
| 6 | Send `SIGTERM` to production server | Graceful WAL checkpoint & exit (`EXIT_CODE=0`) |

#### Conclusion
**Verified** — Automated test suites (`npm test`: 6/6 Node tests, 25/25 Python tests), `sh -n docker-entrypoint.sh`, `python3 -m py_compile quant_engine/api.py`, TypeScript typecheck (`tsc --noEmit`), production bundle build, and all 14 live HTTP/WebSocket PoC checks passed.
