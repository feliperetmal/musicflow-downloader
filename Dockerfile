# ==========================================
# MusicFlow Downloader Worker — Dockerfile
# Production Container for Cloud & VPS
# ==========================================

# Stage 1: Build TypeScript source code
FROM node:20-bookworm-slim AS builder

WORKDIR /app

# Copy root workspace manifests
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/worker/package.json ./apps/worker/

# Install build dependencies
RUN npm ci

# Copy source code
COPY packages/shared ./packages/shared
COPY apps/worker ./apps/worker

# Compile TypeScript
RUN npm --workspace=@musicflow/shared run build && \
    npm --workspace=@musicflow/worker run build

# ==========================================
# Stage 2: Production Runtime
# ==========================================
FROM node:20-bookworm-slim AS runner

WORKDIR /app

# Install system dependencies: FFmpeg, FFprobe, Python3, pip, and curl
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-pip \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Install Deno JS runtime for yt-dlp EJS challenge solving
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

# Install latest yt-dlp[default] (includes yt-dlp-ejs, mutagen, websockets, pycryptodomex, brotli)
RUN pip3 install --no-cache-dir --break-system-packages "yt-dlp[default]>=2026.12.12"

# Verify binaries & runtimes
RUN ffmpeg -version | head -n 1 && \
    ffprobe -version | head -n 1 && \
    python3 --version && \
    deno --version | head -n 1 && \
    /usr/local/bin/yt-dlp --version && \
    python3 -c "import yt_dlp_ejs; print('yt-dlp-ejs ok')"

# Set environment (PORT=7860 is default for Hugging Face Spaces; Render overrides via PORT env var)
ENV NODE_ENV=production \
    PORT=7860 \
    HOME=/home/node \
    XDG_CACHE_HOME=/home/node/.cache \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe \
    YTDLP_PATH=/usr/local/bin/yt-dlp \
    TEMP_DIR=/app/tmp/musicflow

# Copy workspace package manifests
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/
COPY apps/worker/package.json ./apps/worker/

# Install only production dependencies
RUN npm ci --omit=dev

# Copy compiled files from builder
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/apps/worker/dist ./apps/worker/dist

# Create temp & cache working directories with write permissions for node user
RUN mkdir -p /app/tmp/musicflow /home/node/.cache && chown -R node:node /app /home/node

USER node

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD sh -c 'curl -fsS "http://localhost:${PORT:-7860}/ready" || exit 1'

CMD ["node", "apps/worker/dist/index.js"]
