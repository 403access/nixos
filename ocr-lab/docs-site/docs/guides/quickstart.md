---
id: quickstart
title: Quickstart
sidebar_position: 1
---

# Quickstart

OCR Lab is a Bun + TypeScript service with a React dashboard. It runs on a
normal CPU machine. The only hard system dependencies are Tesseract and Poppler.

## Requirements

| Dependency | Why | Install |
| --- | --- | --- |
| Bun ≥ 1.2 | server, SQLite, tests | [bun.sh](https://bun.sh) |
| Tesseract 5 + language packs | baseline engine | `apt install tesseract-ocr tesseract-ocr-eng` |
| Poppler utils | PDF page count, render, text layer | `apt install poppler-utils` |
| Ghostscript | only for the synthetic demo corpus | `apt install ghostscript` |
| Ollama or llama.cpp | optional CPU model servers | [ollama.com](https://ollama.com) |
| Python + torch/transformers | optional OCRia-nano HF bridge | see [OCRia](/docs/engines/ocria) |

No GPU is required or used.

## 1. Install and run the demo

From the repository:

```bash
cd ocr-lab
bun install
./scripts/make-demo.sh
```

The demo script creates four synthetic files in `demo-corpus/`: an invoice, a
table, a scan without ground truth, and a two-page digital PDF. It needs
Ghostscript and Poppler, but no model server.

```bash
export OCR_LAB_TANK="$PWD/demo-corpus"
export OCR_LAB_DATA="$PWD/data-demo"
export OCR_LAB_DB="$PWD/data-demo/ocr-lab.db"
export OCR_LAB_CACHE="$PWD/data-demo/pages"
export OCR_LAB_TESSERACT_LANGS=eng
export OCR_LAB_SENSITIVE_FILTER=0   # only because the demo is synthetic

bun run src/cli.ts scan --max-files 20
bun run src/cli.ts engines
bun run src/cli.ts run \
  --name "demo baseline" \
  --engines tesseract \
  --pages 2 \
  --dpi 150 \
  --strategies consensus,digital-first \
  --reference auto
```

The command prints the run, the per-engine aggregates, the page-class breakdown
and the strategy summary. It should finish in seconds.

## 2. Open the dashboard

```bash
bun run src/index.ts
```

Open [http://127.0.0.1:8790/](http://127.0.0.1:8790/) for the marketing site and
[http://127.0.0.1:8790/app/](http://127.0.0.1:8790/app/) for the dashboard. The docs are at
[http://127.0.0.1:8790/docs/](http://127.0.0.1:8790/docs/) once built:

```bash
bun run docs:install
bun run docs:build
```

The Bun server serves the marketing site, the dashboard build and the docs build
from one loopback process.

## 3. Point it at the real pool

```bash
export OCR_LAB_TANK=/mnt/tank
export OCR_LAB_DATA=/var/lib/projects/ocr-lab/data
export OCR_LAB_DB="$OCR_LAB_DATA/ocr-lab.db"
export OCR_LAB_CACHE="$OCR_LAB_DATA/pages"
export OCR_LAB_TESSERACT_LANGS=eng+deu
```

Start with a bounded scan. `/mnt/tank` can hold millions of files; a benchmark
should not try to index all of them before the first result.

```bash
bun run src/cli.ts scan --max-files 2000
```

Then use the **Corpus** page to search for an interesting directory or extension,
select files, and start a run. A run samples pages evenly when a PDF has more
pages than the per-file cap.

:::caution
The scanner is read-only, but the data directory contains OCR text from your
documents. Treat it with the same care as the pool. The sensitive filter is on by
default; leave it on.
:::

## 4. Add a CPU model server

### Ollama (recommended for MiniCPM and OCRia-1)

```bash
# CPU-only host, loopback
ollama serve
ollama pull minicpm-ocr:latest
ollama pull minicpm-ocr-jev:latest
```

Then enable the engines:

```bash
export OCR_LAB_MINICPM=1
export OCR_LAB_JEV=1
export OCR_LAB_MINICPM_MODEL=minicpm-ocr:latest
export OCR_LAB_JEV_MODEL=minicpm-ocr-jev:latest
```

OCRia-1 is opt-in and experimental:

```bash
export OCR_LAB_OCRIA=1
export OCR_LAB_OCRIA_MODEL=ocria-1
```

### OCRia-nano bridge

The 8.1M model uses the bundled Hugging Face bridge when a GGUF release is not
available:

```bash
cd bridges
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
OCRIA_NANO_MODEL=llamaindex/OCRia-nano-1 python3 server.py
```

Then:

```bash
export OCR_LAB_OCRIA_NANO=1
export OCR_LAB_OCRIA_NANO_URL=http://127.0.0.1:8081
```

The bridge is CPU-only (`torch.float32`). It is intentionally separate from the
Bun server so a model crash cannot take down the dashboard or the database.

## 5. First useful benchmark

A good first matrix on a bounded sample:

1. Select 20–50 files with **independent references** (sidecars or digital
   PDFs).
2. Run `tesseract`, `minicpm-ocr-1`, and `ocria-nano-1`.
3. Enable `minicpm-jev` as the scorer.
4. Strategies: `best-jev`, `consensus`, `cascade`, `digital-first`.
5. Compare the Pareto chart, the page-class matrix and the strategy table.
6. Export JSON/CSV and read [Interpreting results](/docs/benchmarking/interpreting).

## NixOS

The repository includes `ocr-lab.nix`. With `myOcrLab.enable = true`, the stack
is copied to `/var/lib/projects/ocr-lab` and started by systemd, with
`/mnt/tank` mounted read-only. See [Deployment](/docs/guides/deployment).

## Without the NixOS module

```bash
docker compose up -d --build
```

The compose file mounts `${TANK_PATH:-/mnt/tank}:/tank:ro` and publishes the
dashboard on `127.0.0.1:8790`. See the deployment guide for model-server
networking.
