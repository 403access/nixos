---
id: deployment
title: Deployment
sidebar_position: 3
---

# Deployment

OCR Lab is designed to run next to `tank-index` on the NixOS host. It publishes
one loopback port and mounts the pool read-only.

## Docker Compose

```bash
cd ocr-lab
TANK_PATH=/mnt/tank docker compose up -d --build
```

Open [http://127.0.0.1:8790/](http://127.0.0.1:8790/). The compose file:

- mounts `${TANK_PATH:-/mnt/tank}:/tank:ro`;
- keeps the app on an internal network and publishes it through a tiny socat
  proxy, matching the tank-index network pattern;
- writes only the `ocr-data` named volume;
- drops all capabilities, sets `no-new-privileges`, a read-only root filesystem
  and a small `/tmp` tmpfs;
- binds the published port to `127.0.0.1` only.

### CPU model servers

The default compose file has an optional Ollama service under the `cpu-models`
profile:

```bash
docker compose --profile cpu-models up -d
docker compose exec ollama ollama pull minicpm-ocr:latest
docker compose exec ollama ollama pull minicpm-ocr-jev:latest
```

The app talks to `http://ollama:11434` by service name (single-label service
names are accepted as local). Set:

```yaml
environment:
  OCR_LAB_MINICPM: "1"
  OCR_LAB_JEV: "1"
  OCR_LAB_OLLAMA_URL: http://ollama:11434
```

If you already run Ollama on the host, attach the app to a network that can reach
`host.docker.internal`, or run OCR Lab natively with `bun run src/index.ts`. The
app never needs internet egress; only a local model endpoint.

### OCRia-nano bridge

The optional `ocria-nano` profile builds `bridges/Dockerfile` and keeps the
model cache in a volume:

```bash
docker compose --profile ocria-nano up -d --build
```

The first start downloads the model into the cache. The bridge is CPU-only and
has no published port; the app reaches it as `http://ocria-nano:8081`.

## NixOS module

`ocr-lab.nix` installs the stack under `/var/lib/projects/ocr-lab` and starts it
with systemd, like `myTankIndex`:

```nix
myOcrLab = {
  enable = true;
  tankPath = "/mnt/tank";
  port = 8790;
  tesseractLangs = "eng+deu";
  minicpm = true;
  jev = true;
  ollamaUrl = "http://127.0.0.1:11434";
  # tokenFile = /run/secrets/ocr-lab-token;
};
```

The module copies the service files on every start, preserves the data volume,
refuses to start when the tank mount is missing, and never publishes beyond
loopback.

```bash
sudo systemctl status ocr-lab
sudo journalctl -u ocr-lab -f
sudo project-logs ocr-lab
```

Remote access:

```bash
sudo tailscale serve --bg https+insecure://127.0.0.1:8790
```

Do not open the port in the firewall.

## tank-index integration

`tank-index` stays the production index. OCR Lab is the evaluation layer. To use
a measured engine in the index, enable the opt-in HTTP provider:

```ini
AI_OCR_PROVIDER=ocrlab
AI_OCR_URL=http://ocr-lab:8790
AI_OCR_ENGINE=minicpm-ocr-1
AI_OCR_LAB_TIMEOUT=300
```

The provider sends one rendered page as base64 to `POST /api/ocr`. It falls back
to Tesseract if the lab is unreachable, so an index pass cannot fail because the
experiment service is down.

:::note
The tank-index indexer network is `internal: true`. The two services must share
a Docker network for the opt-in provider to resolve `ocr-lab`. The default
configuration leaves `AI_OCR_PROVIDER=tesseract`, so nothing changes until you
make that edit.
:::

## Resource sizing

| Resource | Recommendation |
| --- | --- |
| CPU | 2+ cores for Tesseract; 4+ for 1.3B models |
| RAM | 2 GB baseline; 6–10 GB for OCRia-1 (4B); 4–6 GB for MiniCPM-1.3B/Jev-2B |
| Disk | page cache grows with DPI and page count; budget 1–5 MB per page |
| GPU | not used |

CPU inference is often faster with concurrency 1. The default is deliberately
conservative. Raising it can improve throughput when the model server batches,
and can make latency much worse when it does not.

## Backups

Back up the `ocr-data` volume (SQLite + page cache). The corpus is not part of
the backup. `docker compose down` keeps volumes; `down -v` deletes them and
forces a fresh scan.

## Upgrades

The NixOS module uses `rsync --delete` for the stack copy. The data directory is
excluded, so a rebuild updates code and dashboards without deleting results.
SQLite schema migrations are additive (`ALTER TABLE ... ADD COLUMN`) and run on
startup.

## Build the docs and dashboard separately

```bash
bun run build          # dashboard -> web/dist
bun run docs:install
bun run docs:build     # docs -> docs-site/build
bun run start          # one loopback server for all three sites
```

The Dockerfile performs the same builds in separate stages.
