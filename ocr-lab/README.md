# OCR Lab

A local, CPU-first OCR benchmark for `/mnt/tank`: compare Tesseract with the new
document models, measure quality and quantity, test combinations, and promote a
measured engine into `tank-index`.

```text
/mnt/tank ──ro──► corpus scanner ──► page cache + SQLite
                                          │
                                          ▼
                              Bun server :8790
                     / (marketing) /app (dashboard)
                     /docs (Docusaurus) /api /metrics
                                          │ loopback
                    ┌─────────────────────┼─────────────────────┐
                    ▼                     ▼                     ▼
              tesseract CLI        Ollama/llama.cpp        HF bridge
```

## What it does

- Scans PDFs and images read-only; renders pages into a separate data volume.
- Benchmarks Tesseract 5, OCRia-nano-1, OCRia-1 (experimental), MiniCPM-OCR
  1.0 and MiniCPM-OCR Jev on the same pages.
- Scores quality with sidecar ground truth, a usable PDF text layer and labelled
  cross-engine consensus.
- Reports CER/WER, line F1, table-cell F1, latency p50/p95, pages/min,
  quality/s, errors, wins and a Pareto frontier.
- Compares `best-jev`, `consensus`, `cascade`, `digital-first` and an oracle
  upper bound.
- Ships a visual pipeline studio: forkable DAG templates, a canvas editor,
  bounded simulations with per-node metrics, and assertion-based tests.
- Serves a React dashboard, a Docusaurus documentation site and a marketing site
  from one Bun process.
- Keeps Unlimited-OCR 2 out of the benchmark with a documented reason: its
  upstream serving path is CUDA/SGLang-only and has no CPU backend.

## Why CPU-only

The host mounts `/mnt/tank` and runs Docker on CPU. A remote GPU service would
move document images off the machine and change the security model. The lab
therefore only registers engines with a local CPU path and states the cost:
`native`, `small`, `experimental` or `not-feasible`.

## Quick start

```bash
bun install
./scripts/make-demo.sh

export OCR_LAB_TANK="$PWD/demo-corpus"
export OCR_LAB_DATA="$PWD/data-demo"
export OCR_LAB_DB="$PWD/data-demo/ocr-lab.db"
export OCR_LAB_CACHE="$PWD/data-demo/pages"
export OCR_LAB_TESSERACT_LANGS=eng
export OCR_LAB_SENSITIVE_FILTER=0

bun run src/cli.ts scan --max-files 20
bun run src/cli.ts run --engines tesseract --pages 2 --strategies consensus,digital-first
bun run demo:serve
```

Open <http://127.0.0.1:8790/> (marketing), <http://127.0.0.1:8790/app/>
(dashboard), <http://127.0.0.1:8790/app/#/pipelines> (pipeline studio) and
<http://127.0.0.1:8790/docs/> (docs, after `bun run docs:build`).

## Real corpus

```bash
export OCR_LAB_TANK=/mnt/tank
export OCR_LAB_DATA=/var/lib/projects/ocr-lab/data
export OCR_LAB_DB="$OCR_LAB_DATA/ocr-lab.db"
export OCR_LAB_CACHE="$OCR_LAB_DATA/pages"
bun run src/cli.ts scan --max-files 2000
```

Start with a bounded sample. Indexing millions of files before the first result
is a waste of I/O. The dashboard labels a capped scan as truncated and never
prunes from it.

## CPU model servers

```bash
# Ollama on the host
ollama serve
ollama pull minicpm-ocr:latest
ollama pull minicpm-ocr-jev:latest
export OCR_LAB_MINICPM=1 OCR_LAB_JEV=1

# Optional OCRia-nano bridge
cd bridges && python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
OCRIA_NANO_MODEL=llamaindex/OCRia-nano-1 python3 server.py
```

See the docs for `OCRia-1` (4B, experimental) and the explicit
`Unlimited-OCR 2` skip.

## Docker

```bash
TANK_PATH=/mnt/tank docker compose up -d --build
```

The app is on an internal network; only a loopback socat proxy publishes
`127.0.0.1:8790`. `/mnt/tank` is mounted `:ro`, all capabilities are dropped and
the root filesystem is read-only. Optional profiles: `cpu-models` (Ollama) and
`ocria-nano` (HF bridge).

## NixOS

`configuration.nix` imports `../ocr-lab.nix` and enables `myOcrLab`. The module
copies this directory to `/var/lib/projects/ocr-lab`, checks the tank mount, and
starts Compose. See [`docs/ocr-lab.md`](../docs/ocr-lab.md).

## Development

```bash
bun run dev          # Bun API + Vite dashboard
bun test
bun run typecheck
bun run build
bun run docs:install && bun run docs:build
```

## Documentation

The full documentation is in [`docs-site/docs`](docs-site/docs). Start with the
[introduction](docs-site/docs/intro.md), the
[methodology](docs-site/docs/benchmarking/methodology.md), the
[engine matrix](docs-site/docs/engines/index.md) and
[security](docs-site/docs/guides/security.md).

## License and model names

OCR Lab is part of the local NixOS repository. Model names, weights and licenses
belong to their respective projects. The lab does not redistribute weights. No
benchmark number in this repository is a claim about a model in the abstract; it
is a claim about a run, a corpus sample and a reference set.
