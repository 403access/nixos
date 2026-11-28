---
id: configuration
title: Configuration
sidebar_position: 2
---

# Configuration

OCR Lab reads environment variables at process start. The dashboard never
writes configuration; it only reads it. A JSON overlay can override engine
definitions without rebuilding the container.

## Core settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `OCR_LAB_HOST` | `127.0.0.1` | Bind address. A non-loopback host requires a token. |
| `OCR_LAB_PORT` | `8790` | Dashboard, API, marketing site and docs. |
| `OCR_LAB_TOKEN` | empty | Optional bearer token for `/api/*`. |
| `OCR_LAB_TOKEN_FILE` | empty | Read the token from a protected file. |
| `OCR_LAB_ALLOW_REMOTE` | `0` | Allow non-loopback engine URLs. Off by default. |
| `OCR_LAB_TRUST_PROXY` | `0` | Allow a non-loopback bind without a token, for an internal network behind a loopback proxy. |
| `OCR_LAB_TANK` | `/mnt/tank` | Host corpus root. Mounted read-only in Docker. |
| `OCR_LAB_DATA` | `./data` | Writable data directory. |
| `OCR_LAB_DB` | `<data>/ocr-lab.db` | SQLite database. |
| `OCR_LAB_CACHE` | `<data>/pages` | Rendered PDF pages. |
| `OCR_LAB_CONFIG` | empty | Path to a JSON engine overlay. |

## Run defaults

| Variable | Default | Meaning |
| --- | --- | --- |
| `OCR_LAB_DPI` | `180` | PDF render DPI. |
| `OCR_LAB_CONCURRENCY` | `1` | Page concurrency. CPU model servers usually prefer 1. |
| `OCR_LAB_MAX_PAGES_PER_FILE` | `8` | Even page sampling cap per file. |
| `OCR_LAB_REFERENCE_MODE` | `auto` | `auto`, `sidecar`, `pdf-text`, `consensus`, `none`. |
| `OCR_LAB_TIMEOUT_MS` | `900000` | Per-page engine timeout. |
| `OCR_LAB_MAX_FILE_MB` | `100` | Corpus admission limit. |
| `OCR_LAB_MAX_SCAN_FILES` | `5000` | Hard cap for one corpus walk. |
| `OCR_LAB_MAX_TEXT_CHARS` | `200000` | Stored output cap per result. |
| `OCR_LAB_CONSENSUS_MIN_ENGINES` | `3` | Minimum non-empty candidates for consensus. |
| `OCR_LAB_CONSENSUS_THRESHOLD` | `0.55` | Mean pairwise agreement required to call consensus a reference. |
| `OCR_LAB_CASCADE_THRESHOLD` | `0.8` | Default Jev pass threshold for cascade. |
| `OCR_LAB_SENSITIVE_FILTER` | `1` | Withhold credential-looking output. |
| `OCR_LAB_EXCLUDE_NAMES` | credential list | Comma-separated path segments to skip. |

The credential list is deliberately broad: `Credentials`, `.ssh`, `.gnupg`,
`.aws`, `.kube`, `.docker`, password/wallet names, `id_rsa`, `id_ed25519`,
`.env`, `.netrc`, `.pgpass` and German equivalents. Emptying it includes those
paths in the metadata scan; content extraction still follows the sensitive
filter.

## Engines

| Variable | Default | Meaning |
| --- | --- | --- |
| `OCR_LAB_TESSERACT` | `1` | Enable the Tesseract CLI engine. |
| `OCR_LAB_TESSERACT_LANGS` | `eng+deu` | Tesseract language packs. |
| `OCR_LAB_TESSERACT_TIMEOUT_MS` | `120000` | Per-page timeout. |
| `OCR_LAB_OLLAMA_URL` | `http://127.0.0.1:11434` | Base URL for Ollama engines. |
| `OCR_LAB_OCRIA_NANO` | `0` | Enable the OCRia-nano bridge. |
| `OCR_LAB_OCRIA_NANO_URL` | `http://127.0.0.1:8081` | Bridge URL. |
| `OCR_LAB_OCRIA_NANO_MODEL` | `llamaindex/OCRia-nano-1` | HF repo or local path. |
| `OCR_LAB_OCRIA_NANO_TIMEOUT_MS` | `300000` | Bridge timeout. |
| `OCR_LAB_OCRIA` | `0` | Enable OCRia-1 (4B, experimental). |
| `OCR_LAB_OCRIA_MODEL` | `ocria-1` | Ollama model name. |
| `OCR_LAB_OCRIA_TIMEOUT_MS` | `900000` | Per-page timeout. |
| `OCR_LAB_MINICPM` | `0` | Enable MiniCPM-OCR 1.0. |
| `OCR_LAB_MINICPM_MODEL` | `minicpm-ocr:latest` | Ollama model name. |
| `OCR_LAB_MINICPM_TIMEOUT_MS` | `900000` | Per-page timeout. |
| `OCR_LAB_JEV` | `0` | Enable the Jev scorer. |
| `OCR_LAB_JEV_MODEL` | `minicpm-ocr-jev:latest` | Ollama model name. |
| `OCR_LAB_JEV_TIMEOUT_MS` | `300000` | Per-page timeout. |

There is no environment variable that makes a CUDA model run. Unlimited-OCR 2
is registered with `kind: "unavailable"` and a reason.

## JSON engine overlay

Use `OCR_LAB_CONFIG` to add or override an engine. Start from
`ocr-lab.config.example.json` in the repository. The file is read once at
startup:

```json
{
  "engines": [
    {
      "id": "minicpm-ocr-1",
      "enabled": true,
      "baseUrl": "http://127.0.0.1:11434/v1",
      "model": "minicpm-ocr:latest",
      "timeoutMs": 1200000
    },
    {
      "id": "local-command",
      "label": "Local command",
      "kind": "command",
      "enabled": true,
      "cpu": "experimental",
      "description": "A local OCR binary that prints text to stdout.",
      "command": ["/usr/local/bin/my-ocr", "--image", "{image}"],
      "timeoutMs": 120000
    }
  ]
}
```

Known `kind` values:

| Kind | Protocol |
| --- | --- |
| `tesseract` | local CLI, `tesseract <image> stdout` |
| `openai` | OpenAI-compatible `/v1/chat/completions` with an image URL |
| `bridge` | the bundled JSON bridge at `/ocr` |
| `command` | argv template with `{image}`, `{prompt}`, `{mime}` |
| `unavailable` | shown in the catalog with a reason; never run |

`baseUrl` must resolve to a local host (`localhost`, `127.0.0.1`, `::1`,
`host.docker.internal`) or a single-label Docker Compose service name
(`ollama`, `ocria-nano`) unless `OCR_LAB_ALLOW_REMOTE=1`. The lab is not a proxy
for cloud OCR.

## CPU policy in code

Engine configurations carry a `cpu` field:

- `native` — a local binary or tiny model.
- `small` — a 1–2B model that is practical on CPU.
- `experimental` — technically possible, but slow and memory-heavy.
- `not-feasible` — no supported CPU path; always disabled.

The dashboard shows the class and the setup hint. A run records per-engine
errors, so an offline model does not abort the rest of the page.

## Data retention and reset

The SQLite database and page cache are the only state. To reset:

```bash
sudo systemctl stop ocr-lab
rm -rf /var/lib/projects/ocr-lab/data/*
sudo systemctl start ocr-lab
```

On Docker, `docker compose down -v` removes the named volume. Never point
`OCR_LAB_DATA` at the corpus.
