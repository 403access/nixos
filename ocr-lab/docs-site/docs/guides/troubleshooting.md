---
id: troubleshooting
title: Troubleshooting
sidebar_position: 5
---

# Troubleshooting

Start with:

```bash
bun run src/cli.ts doctor
```

It checks the corpus root, Tesseract, Poppler, the data directory, the CPU/read-only
policy and every engine endpoint.

## The dashboard says the corpus is empty

1. Confirm the path is mounted: `ls /mnt/tank`.
2. Confirm `OCR_LAB_TANK` points at it.
3. Run **Corpus → Scan corpus** or `bun run src/cli.ts scan --max-files 500`.
4. The scanner only accepts PDF and image extensions. Office documents are not
   OCR inputs in this lab.

The NixOS module refuses to start when the tank path is not mounted. That is
intentional: starting against an empty directory would silently prune the index.

## `pdftoppm failed`

- Install `poppler-utils` (`pdftoppm`, `pdftotext`, `pdfinfo`).
- A PDF may be encrypted or damaged; test it manually:
  `pdftoppm -f 1 -l 1 -r 150 -png -singlefile file.pdf /tmp/page`.
- The page cache directory must be writable. It lives under `OCR_LAB_DATA`.

## Tesseract is unavailable or missing a language

```bash
tesseract --version
tesseract --list-langs
```

Install `tesseract-ocr-deu`, `tesseract-ocr-eng`, or change
`OCR_LAB_TESSERACT_LANGS`. The engine fails per page with a clear error rather
than aborting the run.

## A model engine is offline

The dashboard shows the reason. For Ollama:

```bash
curl http://127.0.0.1:11434/api/tags
ollama list
ollama pull minicpm-ocr:latest
```

For the bridge:

```bash
curl http://127.0.0.1:8081/health
```

The engine's `/models` or `/health` probe must answer from the same machine. In
Docker, `127.0.0.1` is the container, not the host. Use a compose service name
(`http://ollama:11434`) or `host.docker.internal`. A dotted public hostname is
rejected unless `OCR_LAB_ALLOW_REMOTE=1`.

## “model not in /models”

The server is reachable but did not list the configured model. Some servers load
on demand. If the next run still fails, check the exact model name
(`ollama list`) and the `OCR_LAB_*_MODEL` variable.

## OCRia-1 (4B) is extremely slow or OOMs

That is the expected CPU trade-off. The model is marked **experimental** for a
reason. Try a smaller quantized GGUF, lower the page count, and run it as a
batch job. Do not use it for interactive previews.

## Jev returns no score

The scorer expects a JSON object with a numeric `score`. The parser also accepts
a `score: 0.82` regex. If the model returns prose, the score is stored as null
with an error. Check the model's prompt template; some chat templates wrap JSON
in Markdown fences, which the parser handles, but an incompatible template may
not.

## “No independent reference”

This is not a bug. The page has no sidecar, its PDF text layer is unusable, and
consensus is either below the engine minimum or below the agreement threshold.
Quality is `—`; latency, output shape and agreement are still recorded.

To get quality:

- add a `.gt.md` sidecar next to the file;
- use a digital PDF with a real text layer;
- raise `OCR_LAB_CONSENSUS_MIN_ENGINES` only if you have enough engines;
- choose `referenceMode: sidecar` on a curated set.

Consensus is deliberately excluded from the absolute leaderboard.

## Consensus was marked below threshold

The medoid’s mean pairwise agreement was lower than
`OCR_LAB_CONSENSUS_THRESHOLD` (default 0.55). The run stores
`consensus-below-threshold` and does not score against it. This usually means the
engines disagree on layout/formatting, or one is producing a very different
representation. Inspect the page diff.

## A run is stuck

- CPU inference can take minutes for 4B models. Check `journalctl`/container
  logs.
- The per-page timeout is `OCR_LAB_TIMEOUT_MS` (or the engine override).
- Cancel with the dashboard button or `POST /api/runs/:id/cancel`.
- A server restart marks queued/running runs as failed with “interrupted by
  server restart”. Results already stored are kept.

## Images return 404

The page image path must be inside the corpus or the page cache. If the cache
volume was deleted, the database still points at missing files. Re-run the page
or reset the data directory and rescan.

## SQLite is locked

The server uses WAL and a 5 s busy timeout. Long export queries and a second
writer can still contend. Keep one server process per database. Do not share the
same SQLite file between containers.

## Docker cannot reach host Ollama

Add:

```yaml
extra_hosts:
  - "host.docker.internal:host-gateway"
```

and set `OCR_LAB_OLLAMA_URL=http://host.docker.internal:11434`. The container
must be on a network with a route to the host. The default compose stack uses an
internal network and an optional Ollama service; see
[Deployment](/docs/guides/deployment).

## Docs or dashboard return 503

The server is running but the static build is missing:

```bash
bun run build
bun run docs:install
bun run docs:build
```

The placeholder page tells you which file is missing. `bun run dev` runs the
server and Vite together for development.

## Tests fail on a machine without Tesseract

Unit tests do not require Tesseract. The integration test uses a deterministic
command engine. The demo corpus needs Ghostscript and Poppler; that is a manual
verification script, not a unit test.

## Reset everything

```bash
sudo systemctl stop ocr-lab
rm -rf /var/lib/projects/ocr-lab/data/*
sudo systemctl start ocr-lab
```

Then scan again. Never delete or write inside `/mnt/tank` to “reset” the lab.
