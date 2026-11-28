---
id: methodology
title: Methodology
sidebar_position: 1
---

# Methodology

OCR Lab answers four questions on a bounded, reproducible set of pages:

1. Which engine produces the most faithful text on **these** documents?
2. What does that fidelity cost in latency, memory pressure and failure rate?
3. Which page types favor which engine?
4. Does a combination beat a single engine enough to justify its complexity?

It is an evaluation harness, not a leaderboard of the models in the abstract. A
result is only meaningful for the corpus sample, reference quality and run
parameters that produced it.

## Run definition

A run freezes:

| Field | Why it matters |
| --- | --- |
| file IDs or a bounded selection | reproducibility and sampling bias |
| engine IDs | exact adapter and model names |
| scorer ID | whether best-jev/cascade had a judge |
| strategies | what was combined |
| reference mode | which reference sources were allowed |
| DPI | image resolution drives accuracy and latency |
| pages per file | sampling cap |
| concurrency | CPU contention and wall-clock throughput |
| timeout | failure semantics |
| cascade / consensus thresholds | combination decisions |

Changing any of these creates a new run. Results are stored per page and per
engine, so a later run can be compared without rerunning the old one.

## Corpus selection

The scanner walks the corpus read-only and admits PDF and image files under the
size cap. It skips:

- symlinks (never followed);
- `.zfs`, `lost+found`, and configured credential segments;
- unsupported extensions;
- files above `OCR_LAB_MAX_FILE_MB`.

A scan can be bounded with `--max-files`. A bounded scan is a **sample**, not a
pruning event; the dashboard labels it as truncated. This is important on a pool
with millions of files: indexing everything before the first benchmark is a
waste of I/O.

### Page sampling

For a PDF with `n` pages and a cap `m`, the lab selects `m` pages evenly across
the document, including the first and last whenever possible. This avoids the
common bias of only testing page 1. It is deterministic for a given file and
cap, so a rerun uses the same pages.

`maxPagesPerFile` is capped at 50. A run is capped at 1,000 planned pages.

## Page materialization

- PDF pages are rendered with Poppler at the run DPI and cached under the data
  directory.
- Images are used in place, read-only.
- The PDF text layer is extracted per page with `pdftotext -layout`.
- Sidecar ground truth is searched next to the file, including per-page names
  and `.ocr-gt/` directories.

Materialization happens before engines run. If it fails, the page is marked
failed and the run continues. The page shell is stored so the failure is visible.

## Reference resolution

The order depends on the run's reference mode:

| Mode | Behavior |
| --- | --- |
| `auto` | sidecar, then usable PDF text layer, then consensus if enabled |
| `sidecar` | sidecar only |
| `pdf-text` | usable PDF text layer, sidecar fallback for images |
| `consensus` | cross-engine consensus only |
| `none` | no quality reference; quantity only |

A PDF text layer is **usable** when it has at least 40 characters, at least 20%
alphanumeric content, and at least 30% unique lines. This rejects empty scans and
repeated garbage.

Consensus requires at least `OCR_LAB_CONSENSUS_MIN_ENGINES` non-empty results
(default 3). The medoid is the candidate with the highest mean pairwise
agreement. If that mean is below `OCR_LAB_CONSENSUS_THRESHOLD` (default 0.55),
the page is labelled `consensus-below-threshold` and no quality is scored.

Consensus is not ground truth. It is excluded from absolute quality aggregation
and from the Pareto frontier. See [References](/docs/benchmarking/references).

## Engine execution and timing

Each engine receives the same rendered page and the same default prompt. The
recorded latency is wall-clock time around the adapter call:

- Tesseract: process spawn + CLI execution.
- OpenAI-compatible: HTTP request to the local server + generation.
- Bridge: HTTP request + Python generation.
- Command: process spawn + stdout.

Latency **excludes** page rendering and reference extraction. Those costs are
real but separate; a production pipeline should account for them. The
`digital-first` combo reports latency 0 because it reuses the PDF text already
extracted during materialization; the docs and dashboard label this.

For combinations:

- `best-jev` adds the scorer time for every candidate.
- `cascade` adds the engine and scorer time for every step until it stops.
- `consensus` sums candidate latency because CPU inference is modelled as
  sequential. A parallel deployment would be faster; the number is conservative.
- `oracle` sums all candidates and is a reference-aware upper bound.

The lab runs engines sequentially within a page by default. Page concurrency is
configurable; on a CPU host it usually makes p50 worse while improving aggregate
throughput only when the server batches. Record the concurrency with the result.

## Quality references and contamination

An **independent reference** is a sidecar or a PDF text layer that was not
produced by the engines under test.

A **pseudo-reference** is cross-engine consensus. It is useful for agreement and
for finding outliers; it cannot tell you that all engines are wrong in the same
way.

Contamination is explicit:

- `combo:oracle` uses the reference to pick a winner; it is flagged
  `contaminated` and excluded from the leaderboard.
- `combo:digital-first` is flagged when it outputs the same PDF text layer that
  is used as the reference.
- A consensus-derived reference makes every score in that run pseudo.

The dashboard shows the source on every page and aggregates only independent
references for the quality axis.

## Aggregation

- A page contributes one result per engine and per strategy.
- CER/WER/quality aggregates use only successful results with independent
  references.
- Latency aggregates use all results, including errors, so a fast failure cannot
  hide.
- `wins` counts pages where an engine has the lowest CER among candidates with
  independent references.
- The Pareto frontier marks engines that are not dominated on both mean quality
  and mean latency.
- 95% intervals for character accuracy are normal approximations over pages; they
  are descriptive, not a significance test.

See [Metrics](/docs/benchmarking/metrics) for the exact definitions.

## Validity threats

| Threat | Effect | Mitigation |
| --- | --- | --- |
| Tiny sample | unstable means | report page count and CI; add pages |
| Sidecar errors | biased quality | review sidecars; use PDF text where possible |
| PDF text not equal to visual page | hidden layout errors | inspect diffs; treat as a proxy |
| Different prompts | unfair comparison | use the same whole-page prompt |
| Different DPI | unfair comparison | fix DPI per run |
| CPU contention | misleading latency | keep concurrency fixed; note host load |
| Warm vs cold model | first-page outliers | discard warm-up or report p50 |
| Language mix | Tesseract language packs bias | set languages explicitly |
| Layout style | one engine overfits | stratify by page class |
| Consensus circularity | inflated agreement | exclude from quality |
| Oracle leakage | unrealistic winner | label and exclude |

## Reproducibility checklist

For a result you intend to publish or use:

- [ ] record the corpus root and selection rule;
- [ ] record engine IDs, model names and revisions;
- [ ] record DPI, page cap and concurrency;
- [ ] record reference mode and the number of independent references;
- [ ] keep the SQLite database and the exported JSON;
- [ ] note the host CPU, RAM and whether the model was warm;
- [ ] state which metrics are absolute and which are agreement-only;
- [ ] do not compare runs with different reference sets as if they were one
      leaderboard.

The dashboard's **Export JSON** and **CSV** buttons include the run parameters
and per-page results needed for an external review.
