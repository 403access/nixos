---
id: architecture
title: Architecture
sidebar_position: 1
---

# Architecture

OCR Lab is one Bun process plus local engine subprocesses/servers. There is no
message broker and no external database. SQLite is the queue, result store and
dashboard backend.

## Components

```text
┌─────────────────────────────────────────────────────────────┐
│                        Bun server :8790                      │
│                                                             │
│  /            marketing site (static)                       │
│  /app/        React dashboard (Vite build)                  │
│  /docs/       Docusaurus build                              │
│  /api/*       JSON API                                      │
│  /metrics     Prometheus text                               │
│  /healthz     liveness                                      │
│                                                             │
│  ┌──────────────┐  ┌───────────────┐  ┌──────────────────┐  │
│  │ corpus       │  │ run manager   │  │ engine registry  │  │
│  │ scanner      │  │ page queue    │  │ availability     │  │
│  └──────┬───────┘  └───────┬───────┘  └────────┬─────────┘  │
│         │                  │                   │            │
│         ▼                  ▼                   ▼            │
│  SQLite (WAL)         page cache         tesseract/HTTP      │
└─────────┬──────────────────┬───────────────────┬────────────┘
          │                  │                   │
          ▼                  ▼                   ▼
      /mnt/tank (ro)     /data/pages       Ollama / llama.cpp /
                                           OCRia bridge
```

| Module | Responsibility |
| --- | --- |
| `src/config.ts` | env parsing, engine catalog, local-URL guard |
| `src/security.ts` | path guards, read-only file reads, sensitivity, image size |
| `src/corpus.ts` | walk, PDF page count, sidecar lookup, page render/text, classes |
| `src/db.ts` | schema, migrations, queries |
| `src/engines/index.ts` | Tesseract/OpenAI/bridge/command adapters, Jev parser |
| `src/bench/metrics.ts` | normalization, CER/WER/F1, consensus |
| `src/bench/plan.ts` | run request validation/defaults |
| `src/bench/runner.ts` | page loop, engine calls, scoring, combos |
| `src/bench/aggregate.ts` | per-engine/class/strategy aggregates, Pareto |
| `src/pipelines/` | graph rules, validation, simulation, tests, templates |
| `src/server.ts` | routing, auth, static serving, metrics |
| `src/cli.ts` | headless operations |
| `web/` | React dashboard, including the React Flow pipeline studio |
| `site/` | marketing site |
| `docs-site/` | Docusaurus |

## Startup

1. Load configuration and validate local engine URLs.
2. Create the data/cache directories.
3. Open SQLite, apply the schema and additive migrations.
4. Build the engine registry (no model call yet).
5. Create the run manager and mark any `queued`/`running` runs from a previous
   process as failed with “interrupted by server restart”.
6. Start `Bun.serve`.

## A run

```text
POST /api/runs
  -> normalize config
  -> INSERT runs (queued)
  -> RunManager.start(runId)
     -> status running
     -> resolve files, sample pages (max 1000)
     -> for each page (concurrency):
          materialize page (render/text/sidecar)
          INSERT run_pages
          for each engine:
            availability check
            adapter call (timeout)
            INSERT results
          for each candidate:
            optional Jev score
          resolve effective reference
          compute metrics, UPDATE results
          compute combos, INSERT combo results
          UPDATE run_pages
     -> status done | cancelled | failed
```

The loop catches per-page failures and continues. An engine failure is a result
with an error, not a run abort. A fatal error (no files, database failure) marks
the run failed.

## Concurrency

- Page concurrency is bounded 1–8 and defaults to 1.
- Engines within a page run sequentially. This is intentional for CPU model
  servers and makes latency accounting comparable.
- SQLite uses WAL and a 5 s busy timeout. Writes are short.
- The server is single-process. Do not run two OCR Lab processes against the same
  `OCR_LAB_DB`.

## Timing

The adapter timer starts immediately before the engine call and stops after the
response. Page rendering and reference extraction happen before it. Scorer time
is included in combination results. See
[Methodology](/docs/benchmarking/methodology).

## Pipeline studio

The studio is a persisted DAG with its own simulation path:

```text
pipelines.graph_json
  -> validatePipeline (types, handles, cycles, engine ids, scorer ids)
  -> simulatePipeline
       materialize bounded corpus pages read-only
       topological node execution (source, reference, engine, scorer, combine, output)
       consensus/scorer/combination semantics
       per-node metrics + per-page final text
  -> pipeline_simulations (summary + details)
  -> evaluatePipelineTests (assertions -> pass/fail + actual value)
```

It deliberately does not create a `runs` row: a simulation is iteration, not a
reported benchmark. The canvas is React Flow; the graph rules are shared with
the server so the editor cannot create an edge the validator rejects.

## Static sites

The server resolves:

| Path | Source |
| --- | --- |
| `/` | `site/index.html` |
| `/assets/*` | `site/assets/*` |
| `/app/*` | `web/dist/*`, SPA fallback |
| `/docs/*` | `docs-site/build/*`, SPA fallback |

If a build is missing, a 503 placeholder explains what to run. The Dockerfile and
`bun run build` / `bun run docs:build` produce them.

## Read-only boundary

The corpus root is never a write target. Page renders go to `cacheDir`; SQLite
and temporary uploads go to `dataDir`. The image endpoint checks both roots. The
scanner refuses symlinks and path traversal. See
[Security](/docs/guides/security).

## Failure behavior

| Failure | Behavior |
| --- | --- |
| engine offline | result error per page; run continues |
| engine timeout | result error; run continues |
| page render failure | run page failed; run continues |
| no reference | quantity-only result |
| Jev score unparseable | score null + error |
| server restart | active runs marked failed; results kept |
| database locked | request fails with 500/503; no partial run mutation |

## Why no separate worker process?

A worker adds a queue protocol and a second lifecycle without improving a
single-host CPU benchmark. The Bun process owns the run promise; the dashboard
polls SQLite. If the process dies, the next start marks the run interrupted. For
a multi-host system, a queue would be the right change, but it would also change
the security and reproducibility model.

## Extending

- Add an adapter in `src/engines/index.ts` and a config entry.
- Add a strategy in `runConfig.strategies`, `combine()`, aggregation and the
  dashboard.
- Add a metric in `computeMetrics` and the aggregate/type definitions.
- Add a page class in `classifyPage`.
- Keep every new field in the run export and the docs.
