# Vedaa control plane — Cloud Run image
#
# Multi-stage build:
#   1. base    — alpine + bun + node toolchain
#   2. deps    — install npm deps via bun (uses bun.lock when present)
#   3. build   — Next.js production build with standalone output
#   4. runner  — minimal node:alpine carrying only standalone bundle + static
#
# Runtime expectations:
#   - $PORT (Cloud Run sets to 8080)
#   - $DATABASE_URL (Cloud SQL connection; switches lib/db.ts to Postgres)
#   - $ANTHROPIC_API_KEY (mounted from Secret Manager via --update-secrets)
#   - $FORGEOS_HOME, $FORGEOS_WORKSPACE_ROOT — set when build worker mode
#     lands (Phase 2). Phase 1A doesn't run agents inside this container.

ARG NODE_VERSION=20-alpine

FROM oven/bun:1-alpine AS deps
# python3 + g++ + make are required for better-sqlite3's native build when no
# prebuilt binary matches the bun-bundled node version. Cloud runtime never
# uses the SQLite backend (DATABASE_URL is set) but the import is still
# resolved at boot, so the .node file has to be present.
RUN apk add --no-cache python3 make g++ libc-dev
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile

FROM oven/bun:1-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1

# NEXT_PUBLIC_* env vars are inlined into the JS bundle at build time.
# Cloud Run --set-env-vars only affects the runtime, which is too late for
# these. Pass them via --build-arg from cloudbuild.yaml.
ARG NEXT_PUBLIC_FIREBASE_API_KEY
ARG NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN
ARG NEXT_PUBLIC_FIREBASE_PROJECT_ID
ARG NEXT_PUBLIC_FIREBASE_APP_ID
ENV NEXT_PUBLIC_FIREBASE_API_KEY=$NEXT_PUBLIC_FIREBASE_API_KEY
ENV NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=$NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN
ENV NEXT_PUBLIC_FIREBASE_PROJECT_ID=$NEXT_PUBLIC_FIREBASE_PROJECT_ID
ENV NEXT_PUBLIC_FIREBASE_APP_ID=$NEXT_PUBLIC_FIREBASE_APP_ID

RUN bun run build

FROM node:${NODE_VERSION} AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=8080

# Non-root user
RUN addgroup -g 1001 nodejs && adduser -u 1001 -G nodejs -s /bin/sh -D nextjs

# Standalone bundle ships its own minimal node_modules — copy that, then
# overlay the prebuilt .next/static and public directories Next expects.
COPY --from=build --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=build --chown=nextjs:nodejs /app/.next/static ./.next/static
# /app/public is optional — Vedaa doesn't ship static assets there yet.

USER nextjs

EXPOSE 8080
CMD ["node", "server.js"]
