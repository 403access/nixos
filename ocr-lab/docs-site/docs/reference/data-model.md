---
id: data-model
title: Data model
sidebar_position: 4
---

# Data model

The database is SQLite in WAL mode at `OCR_LAB_DB` (default
`<data>/ocr-lab.db`). All timestamps are ISO-8601 UTC strings.

```text
files 1 ─── n pages 1 ─── n results
                 │            │
                 │            └── n scores
                 └── n run_pages ─── runs
                 └── n run_refs  ─── runs
```

## `files`

One row per admitted corpus file.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | primary key |
| `path` | text | absolute host path, unique |
| `rel_path` | text | relative to the corpus root |
| `ext` | text | lower-case extension |
| `size` | integer | bytes at scan time |
| `mtime` | integer | seconds |
| `pages` | integer | PDF page count or 1 |
| `status` | text | `ready` (extraction status is per page) |
| `error` | text | scan error |
| `scanned_at` | text | last update |

## `pages`

Materialized pages, shared across runs.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | primary key |
| `file_id` | integer | FK files |
| `page_no` | integer | 1-based |
| `image_path` | text | cache PNG or source image |
| `width`, `height` | integer | parsed from the image header |
| `ref_text` | text | sidecar or PDF text reference |
| `pdf_text` | text | usable PDF text layer, for digital-first |
| `ref_source` | text | `sidecar`, `pdf-text-layer`, … |
| `ref_confidence` | real | 1 for sidecar, 0.7 for PDF text |
| `page_class` | text | heuristic class |
| `created_at` | text | first materialization |

Unique `(file_id, page_no)`.

## `runs`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | primary key |
| `name` | text | display name |
| `status` | text | `queued`, `running`, `done`, `failed`, `cancelled` |
| `config_json` | text | frozen `RunConfig` |
| `engine_ids` | text | JSON array |
| `strategies` | text | JSON array |
| `file_ids` | text | JSON array |
| `total_pages` | integer | planned |
| `processed_pages` | integer | attempted |
| `failed_pages` | integer | page-level failures |
| `started_at`, `finished_at` | text | lifecycle |
| `error` | text | fatal error/cancellation |
| `created_at` | text | creation |

## `run_pages`

The pages selected for a run.

| Column | Type | Notes |
| --- | --- | --- |
| `run_id` | integer | FK runs |
| `page_id` | integer | FK pages |
| `status` | text | `pending`, `done`, `failed` |
| `error` | text | page failure |

Primary key `(run_id, page_id)`.

## `run_refs`

The effective reference for a page in a run. This exists because consensus is
computed after the engines run and is run-specific.

| Column | Type | Notes |
| --- | --- | --- |
| `run_id` | integer | FK runs |
| `page_id` | integer | FK pages |
| `ref_text` | text | effective reference |
| `ref_source` | text | source label |
| `ref_confidence` | real | support/confidence |

Primary key `(run_id, page_id)`. The API falls back to `pages.ref_text` when no
row exists.

## `results`

One row per engine or combo per page.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | primary key |
| `run_id`, `page_id` | integer | FK |
| `engine` | text | engine id or `combo:<strategy>` |
| `kind` | text | `single` or `combo` |
| `text` | text | raw output (possibly withheld by the filter) |
| `chars` | integer | length |
| `latency_ms` | real | adapter time |
| `error` | text | failure |
| `meta_json` | text | selected engine, scores, contamination, usage |
| `metrics_json` | text | computed `OcrMetrics` or null |
| `created_at` | text | |

Unique `(run_id, page_id, engine)`.

## `scores`

Jev (or another scorer) outputs.

| Column | Type | Notes |
| --- | --- | --- |
| `run_id`, `page_id` | integer | FK |
| `target_engine` | text | candidate being judged |
| `scorer` | text | scorer engine id |
| `score` | real | 0–1 or null |
| `latency_ms` | real | scorer call time |
| `payload_json` | text | issues, raw excerpt |
| `error` | text | parse/transport error |

Unique `(run_id, page_id, target_engine, scorer)`.

## `pipelines`

Persisted visual DAGs.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | primary key |
| `name` | text | display name |
| `description` | text | optional |
| `graph_json` | text | nodes, edges, notes |
| `version` | integer | incremented on save |
| `parent_id` | integer | fork source |
| `created_at`, `updated_at` | text | lifecycle |

## `pipeline_simulations`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | primary key |
| `pipeline_id` | integer | FK, cascade |
| `status` | text | `running`, `done`, `failed` |
| `config_json` | text | bounded sample options |
| `summary_json` | text | node/page aggregates |
| `details_json` | text | full simulation result |
| `error` | text | failure |
| `started_at`, `finished_at` | text | lifecycle |

## `pipeline_tests`

| Column | Type | Notes |
| --- | --- | --- |
| `id` | integer | primary key |
| `pipeline_id` | integer | FK, cascade |
| `name` | text | display name |
| `assertions_json` | text | assertion array |
| `created_at` | text | creation |

Tests run against a fresh simulation; results are returned and not stored.

## `settings`

Small key/value store (for example `last_scan_at`).

## Lifecycle

1. Scan upserts files. A complete scan can prune; a truncated scan never does.
2. A run materializes pages lazily and writes `pages`/`run_pages`.
3. Engines write `results`; scorer writes `scores`.
4. Metrics update `results.metrics_json`.
5. Combos are inserted as additional `results` rows.
6. Aggregates are computed on read; they are not stored.

Deleting a file cascades to pages, then results, run_pages and run_refs. Deleting
a run cascades to its run_pages, run_refs, results and scores.

## Reset

Stop the server, delete the data directory, restart, rescan. Never delete or
modify the corpus to reset the lab.

```bash
rm -rf "$OCR_LAB_DATA"/*
```

## Backup

SQLite in WAL mode: copy the `.db`, `.db-wal` and `.db-shm` files while the
server is stopped, or use `sqlite3 .backup`. The page cache can be regenerated
from the corpus, but it is part of the data volume; back it up if re-rendering is
expensive.

## Useful queries

```sql
-- recent runs
SELECT id, name, status, total_pages, processed_pages, created_at
FROM runs ORDER BY id DESC LIMIT 10;

-- results with independent references
SELECT engine, COUNT(*) AS pages, AVG(json_extract(metrics_json, '$.cer')) AS cer
FROM results
WHERE error IS NULL
  AND json_extract(metrics_json, '$.referenceSource') IN ('sidecar', 'pdf-text-layer')
GROUP BY engine;

-- page class distribution
SELECT page_class, COUNT(*) FROM pages GROUP BY page_class;

-- failures
SELECT engine, error, COUNT(*) FROM results
WHERE error IS NOT NULL GROUP BY engine, error ORDER BY 3 DESC;
```

## Schema changes

The schema is additive. `LabDatabase` checks for missing columns
(`pages.pdf_text`, `scores.latency_ms`) and runs `ALTER TABLE ... ADD COLUMN` on
startup. A destructive migration has no place in a benchmark archive; add a new
column and backfill instead.
