---
id: api
title: HTTP API
sidebar_position: 2
---

# HTTP API

The API is served by the same Bun process as the dashboard, marketing site and
docs. It binds loopback by default. JSON is UTF-8; errors use
`{"error": "message"}`.

## Authentication

If `OCR_LAB_TOKEN` is set, every `/api/*` request needs:

```http
Authorization: Bearer <token>
```

or a `?token=<token>` query parameter. The latter exists for downloads that
cannot set headers. `/api/health`, `/healthz` and `/metrics` are unauthenticated for liveness
and scraping; keep the whole port on loopback regardless.

## Health and configuration

### `GET /api/health`

```json
{
  "ok": true,
  "version": "0.1.0",
  "time": "2026-11-28T22:00:21.130Z",
  "uptimeSeconds": 12,
  "tankRoot": "/mnt/tank",
  "tankMounted": true,
  "readOnly": true
}
```

### `GET /api/config`

Safe runtime view: corpus/data roots, defaults, token requirement, flags and
whether the dashboard/docs builds are present.

### `GET /api/stats`

Counts for files, pages, bytes, runs, results, pages with a reference and engine
availability.

### `GET /api/engines?refresh=1`

Returns every engine config plus a live availability probe. `refresh=1` bypasses
the 30-second cache.

## Corpus

### `GET /api/corpus?query=&ext=&limit=&offset=`

```json
{
  "files": [
    {
      "id": 1,
      "path": "/mnt/tank/docs/invoice.pdf",
      "relPath": "docs/invoice.pdf",
      "ext": "pdf",
      "size": 481223,
      "mtime": 1760000000,
      "pages": 3,
      "status": "ready",
      "error": null,
      "scannedAt": "2026-11-28T22:00:00.000Z"
    }
  ],
  "total": 1
}
```

### `POST /api/corpus/scan`

```json
{ "maxFiles": 2000 }
```

Runs a bounded, read-only walk. Returns added/updated/removed/skipped counts and
whether the walk was truncated. A truncated scan is never pruned.

### `GET /api/corpus/files/:id`

Returns `{ file, pages }` with known page rows.

### `GET /api/corpus/files/:id/pages`

Same page list without the file object.

### `GET /api/pages/:id`

Raw page row, including the sidecar/PDF reference and PDF text.

### `GET /api/pages/:id/image`

Returns the rendered page image. The path must resolve inside the corpus or the
page cache. `image/png` for rendered pages; source image type otherwise.

## Runs

### `POST /api/runs`

```json
{
  "name": "invoices — CPU matrix",
  "engineIds": ["tesseract", "ocria-nano-1", "minicpm-ocr-1"],
  "strategies": ["best-jev", "consensus", "cascade", "digital-first"],
  "scorerId": "minicpm-jev",
  "referenceMode": "auto",
  "fileIds": [1, 2, 3],
  "maxFiles": 20,
  "maxPagesPerFile": 4,
  "dpi": 180,
  "concurrency": 1,
  "cascadeThreshold": 0.8,
  "consensusMinEngines": 3
}
```

Validation:

- unknown engine IDs are rejected;
- a scorer cannot be used as a parser;
- a disabled scorer is rejected;
- `maxFiles` ≤ 500, `maxPagesPerFile` ≤ 50, DPI 72–600, concurrency 1–8;
- the corpus must not be empty.

Returns `202 { "run": { … } }`. Execution is asynchronous; poll the run or the
pages endpoint.

### `GET /api/runs?limit=50`

Recent runs.

### `GET /api/runs/:id`

The run plus aggregates, page-class breakdown, strategy summary and file count.
While a run is active, the dashboard polls this every 2.5 s.

### `GET /api/runs/:id/pages?limit=&offset=`

Page rows for the run, with status, effective reference source and image path.

### `GET /api/runs/:id/results?engine=&page=&limit=&offset=`

Raw result rows. `metrics` and `meta` are JSON strings here; the page endpoint
parses them.

### `GET /api/runs/:id/page/:pageId`

Inspector payload:

```json
{
  "pageId": 4,
  "pageNo": 2,
  "relPath": "docs/invoice.pdf",
  "refText": "…",
  "refSource": "sidecar",
  "refConfidence": 1,
  "pageClass": "table",
  "results": [
    {
      "engine": "tesseract",
      "kind": "single",
      "text": "…",
      "latencyMs": 188.2,
      "error": null,
      "metrics": { "cer": 0.09, "qualityScore": 0.89 },
      "meta": {}
    }
  ],
  "scores": [
    { "scorer": "minicpm-jev", "target": "tesseract", "score": 0.71, "payload": {}, "error": null }
  ]
}
```

### `POST /api/runs/:id/cancel`

Requests cancellation. The runner checks between pages and engines. Returns
`{ "cancelled": true }` when the run is active.

### `GET /api/runs/:id/export`

JSON attachment with the run, results and aggregates.

### `GET /api/runs/:id/results.csv`

CSV attachment with run/file/page/engine/metrics/error columns.

### `GET /api/leaderboard`

Cross-run aggregates. Consensus references and contaminated combos are excluded
from quality.

## Pipelines

Pipelines are persisted DAGs edited in the studio. `graph` uses the shape
`{ nodes: [{ id, type, position, data }], edges: [{ id, source, target }] }`.

### `GET /api/pipelines`

Returns every pipeline (graph included), newest update first.

### `POST /api/pipelines`

```json
{ "name": "My pipeline", "template": "Cascade — cheap first" }
```

Without `graph`, the server uses a named seeded template or a blank graph.
Returns `201 { pipeline }`.

### `GET /api/pipelines/:id`

Returns `{ pipeline, validation }`.

### `PUT /api/pipelines/:id`

```json
{
  "name": "My pipeline v2",
  "description": "Try a cheaper gate",
  "graph": { "nodes": [], "edges": [] }
}
```

Validates the graph and increments `version` on success. Invalid graphs return
`400` with `{ error, validation }`.

### `DELETE /api/pipelines/:id`

Deletes the pipeline, simulations and tests. The corpus is untouched.

### `POST /api/pipelines/:id/fork`

```json
{ "name": "My pipeline (fork)" }
```

Copies the saved graph and records `parentId`.

### `POST /api/pipelines/:id/validate`

```json
{ "graph": { "nodes": [], "edges": [] } }
```

Returns `{ validation: { valid, errors, warnings, order } }` without saving.

### `POST /api/pipelines/:id/simulate`

```json
{
  "maxFiles": 5,
  "maxPagesPerFile": 2,
  "dpi": 180,
  "referenceMode": "auto",
  "fileIds": [1, 2]
}
```

Runs the persisted graph on a bounded sample (≤20 files, ≤5 pages/file, ≤30
pages) and stores a simulation row. Returns
`{ simulationId, result: { summary, pages, validation } }`.

### `GET /api/pipelines/:id/simulations?limit=20`

Simulation history with config, summary, status and error.

### `GET /api/pipelines/:id/simulations/:simulationId`

Returns `{ simulation, details }`; `details` is the full simulation result
including per-page text. Use it to reopen a past simulation in the studio.

### `GET /api/pipelines/:id/tests`

Returns assertion-based tests.

### `POST /api/pipelines/:id/tests`

```json
{
  "name": "Quality gate",
  "assertions": [
    { "type": "noErrors" },
    { "type": "minMeanQuality", "value": 0.85 },
    { "type": "minIndependentReferenceCoverage", "value": 0.5 }
  ]
}
```

### `DELETE /api/pipelines/:id/tests/:testId`

Deletes one test.

### `POST /api/pipelines/:id/tests/run`

Uses the same body as simulate. Runs one bounded simulation, stores it and
evaluates every test. Returns:

```json
{
  "simulationId": 12,
  "result": { "summary": {}, "pages": [] },
  "tests": [
    { "testId": 1, "name": "Quality gate", "passed": true, "checks": [] }
  ],
  "passed": true
}
```

## Ad-hoc OCR (tank-index integration)

### `POST /api/ocr`

```json
{
  "engine": "tesseract",
  "imageBase64": "iVBORw0KGgo…",
  "mime": "image/png",
  "prompt": "optional"
}
```

```json
{
  "engine": "tesseract",
  "text": "…",
  "latencyMs": 188.2,
  "meta": { "langs": "eng+deu" }
}
```

The image is written to `<data>/tmp/ocr-<uuid>.png`, passed to one engine, and
deleted. Maximum body image size is 40 MB. Unknown or unavailable engines return
`404`/`503`. This endpoint is what the opt-in tank-index provider uses.

## Metrics

### `GET /metrics`

Prometheus text:

```text
ocr_lab_up 1
ocr_lab_files 4
ocr_lab_pages 5
ocr_lab_pages_with_reference 4
ocr_lab_runs{status="done"} 1
ocr_lab_results 15
ocr_lab_engine_available{engine="tesseract",cpu="native"} 1
ocr_lab_engine_available{engine="unlimited-ocr-2",cpu="not-feasible"} 0
```

## Errors

| Status | Meaning |
| --- | --- |
| 400 | invalid JSON, ID, parameters or empty corpus |
| 401 | token required/invalid |
| 403 | path outside corpus/cache |
| 404 | unknown engine, run or page |
| 413 | image too large |
| 415 | wrong content type |
| 500 | unexpected failure |
| 503 | engine unavailable or static build missing |

## CORS

`OPTIONS` is handled and `Access-Control-Allow-Origin: *` is returned for API
preflight. The server is still intended for loopback; a token plus a reverse
proxy is the supported remote pattern.
