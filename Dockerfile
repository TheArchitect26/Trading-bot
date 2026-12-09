# QuantPilot 24/7 Production Container (Node.js 22.23.5 + Python 3.11 embedded quant worker + SQLite WAL)
FROM node:22.23.5-bookworm-slim AS base

# Install Python 3 for the pure-stdlib quant_engine worker
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 ca-certificates \
  && rm -rf /var/lib/apt/lists/*

FROM base AS builder
WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund

COPY . .
RUN npm run build

FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    PYTHONUNBUFFERED=1 \
    QUANTPILOT_DB_PATH=/app/data/quantpilot.db \
    QUANTPILOT_BACKUP_DIR=/app/data/backups

# Create persistent storage directory owned by non-root user (entrypoint also re-chowns root-mounted Railway volumes)
RUN mkdir -p /app/data/backups && chown -R node:node /app/data

COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/server.ts ./server.ts
COPY --from=builder --chown=node:node /app/server ./server
COPY --from=builder --chown=node:node /app/quant_engine ./quant_engine
COPY --from=builder --chown=node:node /app/tsconfig.json ./tsconfig.json
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 755 /usr/local/bin/docker-entrypoint.sh

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Entrypoint fixes volume ownership when started as root on Railway, then drops to non-root `node` via setpriv.
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["./node_modules/.bin/tsx", "server.ts"]
