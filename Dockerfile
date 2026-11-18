# Multi-stage build for TallyPrime Gold+ Cloud Run deployment
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Build tools needed if better-sqlite3 native addon compiles on target arch
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json tsconfig.json vite.config.ts ./
RUN npm ci

COPY src ./src
RUN npm run typecheck && npm run web:build

# Prune devDependencies if desired; keep tsx in runtime or install production+tsx
FROM node:22-bookworm-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production \
    PORT=8080 \
    DB_PATH=/tmp/cleanroom-ledger.db \
    REQUIRE_AUTH=true

COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/package-lock.json ./package-lock.json
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/src ./src
COPY --from=builder /app/dist ./dist

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["npx", "tsx", "src/server.ts"]
