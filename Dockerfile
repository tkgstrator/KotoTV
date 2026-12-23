# ─── Build argument: hardware acceleration backend ────────────────────────────
# Values: none | nvenc | qsv | vaapi
ARG HW_ACCEL=none

# ─── Bun binary source (glibc, matches all Debian/Ubuntu runtime stages) ──────
FROM oven/bun:1-slim AS bun-bin

# ─── Stage 1: Full install (client build needs devDependencies) ──────────────
FROM oven/bun:1-slim AS deps

WORKDIR /app

COPY package.json bun.lock ./
COPY packages/server/package.json packages/server/
COPY packages/client/package.json packages/client/

RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile

# ─── Stage 2: Production-only dependencies ───────────────────────────────────
FROM oven/bun:1-slim AS prod-deps

WORKDIR /app

COPY package.json bun.lock ./
COPY packages/server/package.json packages/server/
COPY packages/client/package.json packages/client/

RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --production

# ─── Stage 3: Prisma generate (uses locked workspace deps + schema) ──────────
FROM deps AS prisma-generate

COPY packages/server packages/server
COPY tsconfig.base.json ./

# Client generation reads the config but does not connect to this build-only URL.
RUN --mount=type=cache,target=/root/.cache/prisma \
    DATABASE_URL=postgresql://postgres:password@localhost:5432/koto \
    bun run --cwd packages/server db:generate

# ─── Stage 4: Build the Vite client ──────────────────────────────────────────
FROM prisma-generate AS client-build

COPY packages/client packages/client

RUN bun run --cwd packages/client build

# ─── Runtime base: none — Debian slim + software FFmpeg ──────────────────────
FROM oven/bun:1-slim AS runtime-none

RUN --mount=type=cache,id=apt-cache-none,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=apt-lists-none,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates ffmpeg

# ─── Runtime base: nvenc — NVIDIA CUDA + FFmpeg ──────────────────────────────
FROM nvidia/cuda:12.4.1-base-ubuntu22.04 AS runtime-nvenc

RUN --mount=type=cache,id=apt-cache-nvenc,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=apt-lists-nvenc,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates ffmpeg

COPY --from=bun-bin /usr/local/bin/bun /usr/local/bin/bun
COPY --from=bun-bin /usr/local/bin/bunx /usr/local/bin/bunx

# ─── Runtime base: qsv — Intel QSV / VA-API ─────────────────────────────────
FROM debian:bookworm-slim AS runtime-qsv

RUN --mount=type=cache,id=apt-cache-qsv,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=apt-lists-qsv,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates ffmpeg \
        intel-media-va-driver-non-free libva-drm2 libva2

COPY --from=bun-bin /usr/local/bin/bun /usr/local/bin/bun
COPY --from=bun-bin /usr/local/bin/bunx /usr/local/bin/bunx

# ─── Runtime base: vaapi — Mesa VA-API (AMD / generic) ───────────────────────
FROM debian:bookworm-slim AS runtime-vaapi

RUN --mount=type=cache,id=apt-cache-vaapi,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=apt-lists-vaapi,target=/var/lib/apt/lists,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates ffmpeg \
        libva-drm2 libva2 mesa-va-drivers

COPY --from=bun-bin /usr/local/bin/bun /usr/local/bin/bun
COPY --from=bun-bin /usr/local/bin/bunx /usr/local/bin/bunx

# ─── Final runtime ───────────────────────────────────────────────────────────
FROM runtime-${HW_ACCEL} AS runtime

WORKDIR /app

# Production node_modules (devDependencies excluded)
COPY --from=prod-deps /app/node_modules node_modules
COPY --from=prod-deps /app/packages/server/node_modules packages/server/node_modules

# Pre-built client assets
COPY --from=client-build /app/packages/client/dist packages/client/dist

# Server source (Bun runs TS directly)
COPY packages/server packages/server

# Prisma 7 writes the client to the schema's configured source directory.
COPY --from=prisma-generate /app/packages/server/src/generated/prisma packages/server/src/generated/prisma

COPY entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh \
    && groupadd --system --gid 10001 kototv \
    && useradd --system --uid 10001 --gid 10001 --home-dir /app --shell /usr/sbin/nologin kototv \
    && mkdir -p /app/data/hls /app/data/recordings \
    && chown -R 10001:10001 /app/data

ARG BUILD_VERSION=dev
ENV NODE_ENV=production
ENV BUILD_VERSION=${BUILD_VERSION}
EXPOSE 11575

USER kototv

ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["bun", "run", "--cwd", "packages/server", "start"]
