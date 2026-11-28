---
id: cli
title: CLI
sidebar_position: 3
---

# CLI

The CLI uses the same configuration, database and runner as the dashboard. It is
useful for headless scans, cronless batches and CI.

```bash
bun run src/cli.ts <command> [flags]
```

## Commands

### `serve`

Start the API, dashboard, marketing site and docs.

```bash
bun run src/cli.ts serve
```

Equivalent to `bun run src/index.ts`.

### `scan`

Walk the corpus read-only.

```bash
bun run src/cli.ts scan --max-files 2000
bun run src/cli.ts scan --max-files 2000 --prune
```

`--prune` removes paths not seen in a complete walk. A truncated walk never
prunes. Output:

```json
{
  "scanned": 4,
  "added": 4,
  "updated": 0,
  "skipped": 0,
  "removed": 0,
  "pages": 5,
  "truncated": false,
  "durationMs": 23
}
```

### `engines`

Probe every engine.

```bash
bun run src/cli.ts engines
bun run src/cli.ts engines --refresh
```

### `run`

Create, execute and wait for a run.

```bash
bun run src/cli.ts run \
  --name "invoice matrix" \
  --engines tesseract,ocria-nano-1,minicpm-ocr-1 \
  --files 1,2,3 \
  --max-files 20 \
  --pages 4 \
  --dpi 180 \
  --strategies best-jev,consensus,cascade,digital-first \
  --reference auto \
  --scorer minicpm-jev \
  --concurrency 1
```

| Flag | Meaning |
| --- | --- |
| `--engines` | comma-separated engine IDs (default: enabled non-scorers) |
| `--files` | comma-separated corpus file IDs |
| `--max-files` | cap when no explicit file list |
| `--pages` | max pages per file |
| `--dpi` | PDF render DPI |
| `--strategies` | `best-jev`, `consensus`, `cascade`, `digital-first`, `oracle` |
| `--reference` | `auto`, `sidecar`, `pdf-text`, `consensus`, `none` |
| `--scorer` | scorer engine ID, or empty |
| `--concurrency` | page concurrency |
| `--no-wait` | create the run and return immediately |

The command prints the run and the same aggregates as `GET /api/runs/:id`.

### `leaderboard`

Cross-run aggregates as JSON.

```bash
bun run src/cli.ts leaderboard
```

### `export`

Export one run.

```bash
bun run src/cli.ts export --run 1
bun run src/cli.ts export --run 1 --out run-1.json
```

### `doctor`

Check the corpus, Tesseract, Poppler, data directory, policy and every engine.

```bash
bun run src/cli.ts doctor
```

### `stats` / `runs`

Quick database views.

```bash
bun run src/cli.ts stats
bun run src/cli.ts runs --limit 20
```

## Environment

The CLI reads the same variables as the server. A typical shell:

```bash
export OCR_LAB_TANK=/mnt/tank
export OCR_LAB_DATA=/var/lib/projects/ocr-lab/data
export OCR_LAB_DB="$OCR_LAB_DATA/ocr-lab.db"
export OCR_LAB_CACHE="$OCR_LAB_DATA/pages"
export OCR_LAB_MINICPM=1
export OCR_LAB_JEV=1
```

## Exit codes

- `0`: success (a run may still contain per-engine errors; inspect the output).
- `1`: configuration/startup/IO error.
- A cancelled run is stored with status `cancelled`; the CLI still exits `0`
  unless the run could not be created.

## Scripting examples

### Scan then benchmark the first 20 files

```bash
bun run src/cli.ts scan --max-files 500
bun run src/cli.ts run --max-files 20 --pages 3 --engines tesseract --reference auto
```

### Compare two model servers

```bash
OCR_LAB_MINICPM=1 OCR_LAB_JEV=1 \
  bun run src/cli.ts run --engines tesseract,minicpm-ocr-1 --scorer minicpm-jev --pages 4
```

### Export for an external review

```bash
bun run src/cli.ts export --run "$RUN" --out "run-$RUN.json"
```

Include the JSON and a note about the reference mix. The JSON contains the run
parameters and per-page results.
