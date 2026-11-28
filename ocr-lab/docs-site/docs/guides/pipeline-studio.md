---
id: pipeline-studio
title: Pipeline studio
sidebar_position: 4
---

# Pipeline studio

The pipeline studio is a visual DAG editor for OCR pipelines. It is not a
diagram: the graph is persisted, validated, simulated on real corpus pages and
tested with assertions.

Open **Pipelines** in the dashboard, or go to `/app/#/pipelines`.

## Node types

| Node | Role | Output |
| --- | --- | --- |
| **Source** | Selects a bounded corpus sample and render settings | a page |
| **Reference** | Resolves sidecar, PDF text or consensus | page reference |
| **Engine** | Runs one OCR engine | candidate text + latency |
| **Scorer** | Grades candidates with Jev | scores |
| **Combine** | Applies a strategy | selected text |
| **Output** | Collects the final text | final page result |

The editor enforces sensible connections:

- source → reference / engine / combine / output
- reference → engine / combine / output
- engine → scorer / combine / output
- scorer → combine / output
- combine → output

Cycles, self-links, unreachable nodes and unknown engines are rejected before a
simulation. Warnings are non-fatal, for example an offline model that is
validly configured but not running.

## Editing

1. **Add** a node from the left palette.
2. **Connect** the right handle of one node to the left handle of another.
3. **Select** a node to edit its configuration in the right panel.
4. **Drag** nodes to lay out the graph. The canvas pans and zooms.
5. **Save** validates the graph and increments the version.
6. **Fork** creates an independent copy of the saved version.

Node configuration:

- **Source**: max files, pages per file, DPI, reference mode and optional
  explicit file IDs.
- **Reference**: `auto`, `sidecar`, `pdf-text`, `consensus` or `none`.
- **Engine**: one of the engine ids in the catalog.
- **Scorer**: one of the scorer engines (`scorer: true`).
- **Combine**: `best-jev`, `consensus`, `cascade`, `digital-first` or `oracle`;
  threshold and minimum engine count.
- **Output**: no configuration.

## Simulation

A simulation is bounded to 20 files, 5 pages per file and 30 pages total. It:

1. samples pages evenly from the selected files;
2. materializes them read-only, exactly like a benchmark run;
3. executes the DAG in topological order;
4. computes metrics with the reference that the graph resolved;
5. returns per-node and per-page results.

The simulation panel shows:

- final coverage, independent reference coverage, mean quality, node errors;
- a per-node table with runs, errors, quality, latency and characters;
- expandable page results with the final text and reference source.

The canvas decorates nodes with a simulation status and quality/latency badges.
Simulation data is **transient**: saving the pipeline strips it, so it never
becomes part of the graph definition.

:::warning
A simulation is not a benchmark run. It does not write to the run tables, has a
small sample and is meant for iteration. Use a run for a result you intend to
report.
:::

## Combination semantics

- **best-jev** requires a scorer; selects the highest score, with latency
  including every scorer call.
- **consensus** requires at least `minEngines` non-empty candidates; keeps the
  medoid. Consensus is agreement, not accuracy.
- **cascade** orders engines by their vertical position on the canvas (top
  first), then stops at the first Jev score ≥ threshold.
- **digital-first** uses a usable PDF text layer, then falls back to best-jev or
  consensus.
- **oracle** uses the reference to choose; it is an upper bound and is marked
  contaminated.

A combine with an error does not silently fall back to another candidate at the
output. The output node records “no candidate reached the output”, so a failed
experiment is visible.

## Tests

Each pipeline has assertion-based tests. A test is a name plus one or more
assertions. The seeded “Smoke test” checks no node errors, at least one page and
full final coverage.

Available assertions:

| Assertion | Passes when |
| --- | --- |
| `noErrors` | no node reported an error |
| `minPages` | at least N pages simulated |
| `minMeanQuality` | final mean quality ≥ N |
| `maxMeanCer` | final mean CER ≤ N |
| `maxMeanLatencyMs` | mean final latency ≤ N |
| `minReferenceCoverage` | reference resolved on ≥ N of pages |
| `minIndependentReferenceCoverage` | sidecar/PDF reference on ≥ N of pages |
| `minFinalCoverage` | output produced on ≥ N of pages |
| `nodeSucceeded` | a specific node has zero errors |
| `nodeMeanQualityAtLeast` | a specific node’s mean quality ≥ N |
| `outputExists` | at least N pages have an output |
| `minChars` | total final chars ≥ N |

Tests run against a fresh bounded simulation. The result includes the actual
value for every assertion, so a failure explains itself.

## Templates

The database seeds five pipelines on first start:

1. **Baseline — Tesseract** — the production baseline.
2. **CPU matrix — best Jev** — three engines, Jev, best-of.
3. **Cascade — cheap first** — Tesseract gated escalation to MiniCPM.
4. **Digital first — PDF text layer** — text layer before OCR.
5. **Consensus trio** — three-engine medoid.

Fork any of them and change the graph. The original is untouched.

## Persistence

Pipelines, versions, simulations and tests live in SQLite:

- `pipelines` — graph JSON, version, parent id;
- `pipeline_simulations` — config, summary, details, status;
- `pipeline_tests` — name and assertions.

Deleting a pipeline cascades to its simulations and tests. The corpus is never
touched.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/pipelines` | list |
| `POST` | `/api/pipelines` | create blank or from a template |
| `GET` | `/api/pipelines/:id` | graph + validation |
| `PUT` | `/api/pipelines/:id` | save (new version) |
| `DELETE` | `/api/pipelines/:id` | delete |
| `POST` | `/api/pipelines/:id/fork` | fork |
| `POST` | `/api/pipelines/:id/validate` | validate a graph |
| `POST` | `/api/pipelines/:id/simulate` | run a bounded simulation |
| `GET` | `/api/pipelines/:id/simulations` | history |
| `GET` | `/api/pipelines/:id/tests` | list tests |
| `POST` | `/api/pipelines/:id/tests` | add a test |
| `DELETE` | `/api/pipelines/:id/tests/:testId` | delete a test |
| `POST` | `/api/pipelines/:id/tests/run` | simulate + evaluate all tests |

See [HTTP API](/docs/reference/api) for payloads.

## Limits and design choices

- The graph is a DAG; loops are rejected.
- The editor is a local tool; it has no collaborative presence or merge.
- A fork copies the saved version, so save before forking if you want the current
  layout.
- Simulation is synchronous and bounded; long model calls can still take time.
- The canvas is a configuration surface, not a scheduler. Production routing
  needs a real page classifier or a deployed cascade.
- Graph execution is deterministic in node order but engine outputs can vary with
  model temperature/serving configuration. The model prompt is held constant.
