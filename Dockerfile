# Multi-stage build for Tallyx Cloud Run deployment with continuous Litestream GCS sync
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Build tools for native better-sqlite3 addon + curl/ca-certificates for Litestream binary
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ curl ca-certificates tar \
  && rm -rf /var/lib/apt/lists/*

# Install Litestream v0.3.13 (linux-amd64 for GCP Cloud Run)
RUN curl -fsSL "https://github.com/benbjohnson/litestream/releases/download/v0.3.13/litestream-v0.3.13-linux-amd64.tar.gz" \
  | tar -xz -C /usr/local/bin litestream \
  && chmod +x /usr/local/bin/litestream

COPY package.json package-lock.json tsconfig.json vite.config.ts ./
RUN npm ci

COPY src ./src
RUN npm run typecheck && npm run web:build

FROM node:22-bookworm-slim AS runtime

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /data

ENV NODE_ENV=production \
    PORT=8080 \
    LEDGER_DB=/data/tallyx.db

COPY --from=builder /usr/local/bin/litestream /usr/local/bin/litestream
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/package-lock.json ./package-lock.json
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/src ./src
COPY --from=builder /app/dist ./dist
COPY scripts/start-cloudrun.sh /app/scripts/start-cloudrun.sh
RUN chmod +x /app/scripts/start-cloudrun.sh

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["/app/scripts/start-cloudrun.sh"]
