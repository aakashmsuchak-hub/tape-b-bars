FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/canvas/package.json packages/canvas/package.json
COPY apps/relay/package.json apps/relay/package.json
COPY apps/demo/package.json apps/demo/package.json

RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci

COPY tsconfig.base.json ./
COPY scripts ./scripts
COPY packages ./packages
COPY apps ./apps

RUN npm run build

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0

RUN addgroup --system app && adduser --system --ingroup app app

COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/canvas/package.json packages/canvas/package.json
COPY apps/relay/package.json apps/relay/package.json
COPY apps/demo/package.json apps/demo/package.json

RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/apps/relay/dist ./apps/relay/dist
COPY --from=builder /app/apps/demo/dist ./apps/demo/dist

USER app
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/relay/dist/index.mjs"]
