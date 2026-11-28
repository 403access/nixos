# syntax=docker/dockerfile:1
#
# OCR Lab: Bun server + React dashboard + Docusaurus docs.
# CPU only. The runtime container contains Tesseract and Poppler; model
# servers (Ollama/llama.cpp/HF bridge) are separate local services.

FROM oven/bun:1.4.4 AS web
WORKDIR /build
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY vite.config.ts tsconfig.json ./
COPY src ./src
COPY web ./web
RUN bun run build

FROM oven/bun:1.4.4 AS docs
ARG SITE_URL=http://127.0.0.1:8790
ARG SITE_BASE_URL=/docs/
ENV SITE_URL=$SITE_URL \
    SITE_BASE_URL=$SITE_BASE_URL
WORKDIR /docs
COPY docs-site/package.json docs-site/bun.lock ./
RUN bun install --frozen-lockfile
COPY docs-site/ ./
RUN bun run build

FROM oven/bun:1.4.4 AS runtime

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tesseract-ocr \
      tesseract-ocr-eng \
      tesseract-ocr-deu \
      poppler-utils \
      fonts-dejavu-core \
      ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY site ./site
COPY --from=web /build/web/dist ./web/dist
COPY --from=docs /docs/build ./docs-site/build
COPY bridges ./bridges

ENV OCR_LAB_HOST=0.0.0.0 \
    OCR_LAB_TRUST_PROXY=1 \
    OCR_LAB_PORT=8790 \
    OCR_LAB_TANK=/tank \
    OCR_LAB_DATA=/data \
    OCR_LAB_DB=/data/ocr-lab.db \
    OCR_LAB_CACHE=/data/pages \
    OCR_LAB_TESSERACT_LANGS=eng+deu \
    OCR_LAB_SENSITIVE_FILTER=1 \
    OCR_LAB_ALLOW_REMOTE=0 \
    PYTHONDONTWRITEBYTECODE=1

RUN mkdir -p /data /data/pages /data/tmp

# The tank bind mount is read-only and the root filesystem is read-only under
# compose. The process needs root only to write the /data volume; all Linux
# capabilities are dropped by compose.
USER 0:0
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bun", "-e", "const r=await fetch('http://127.0.0.1:8790/api/health'); if(!r.ok) process.exit(1)"]

CMD ["bun", "run", "src/index.ts"]
