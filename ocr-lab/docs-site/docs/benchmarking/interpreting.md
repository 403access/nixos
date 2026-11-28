---
id: interpreting
title: Interpreting results
sidebar_position: 5
---

# Interpreting results

The dashboard is designed to stop you from over-reading a single number. This
page is the reading guide.

## Start with reference coverage

Ask, in order:

1. How many pages have an **independent** reference?
2. What kind of reference (sidecar vs PDF text layer)?
3. How many pages are `consensus` or `none`?

A 99% character accuracy over four pages is a smoke test. A 91% accuracy over 200
pages with reviewed sidecars is a result. The run header shows the reference
mode; the leaderboard shows `refs` separately from `pages`.

If most pages are consensus-referenced, the quality columns will be empty. That
is not a bug. Use the latency and agreement data, or add ground truth.

## Quality and latency are a frontier, not a ranking

The scatter plot places quality on the y-axis and mean latency on the x-axis
(log scale). The dashed line is the Pareto frontier. An engine is dominated when
another is at least as good and at least as fast.

A model that is 2 points more accurate but 30× slower is not “better”. It may be
the right choice for overnight batch processing and the wrong choice for a
preview pane. Decide the latency budget before looking at the leaderboard.

Useful derived numbers:

- **quality per second** for interactive use;
- **pages per minute** for batch capacity;
- **cost per 1k pages** if you set a cost rate;
- **p95 latency** for tail behavior, not just the mean.

## Look at the page classes

The page-class matrix aggregates by lightweight heuristics:

| Class | Typical signal |
| --- | --- |
| `table` | reference has several pipe/tabular lines |
| `formula` | LaTeX-like expressions |
| `dense` | more than 3,000 characters |
| `short` | under 300 characters (fields, receipts) |
| `scanned` | image-only page with no text layer |
| `text` | ordinary digital text |

This is not a layout classifier. It is a cheap way to see where an engine’s
strengths cluster. A model that is mediocre overall but excellent on tables may
still be the right router target.

A good pattern:

- Tesseract handles short, clean, machine-printed fields.
- A document VLM handles tables, formulas and multi-column layouts.
- A Jev-gated cascade sends only the hard pages to the expensive model.

Do not assume this pattern; measure it on your corpus.

## Inspect individual pages

The leaderboard hides failure modes. Open the page inspector and look at:

- the diff against the reference (line-level add/remove);
- the raw output for reading order;
- the table-cell F1 when a table exists;
- the Jev score and the engine metadata;
- whether the output is empty or truncated.

Common failure signatures:

| Signature | Likely cause |
| --- | --- |
| CER high, length ratio ~1 | systematic character confusions (0/O, 1/l, ä/ae) |
| CER high, length ratio ≫1 | hallucinated commentary or repeated content |
| CER high, length ratio ≪1 | truncation, timeout or a model stopping early |
| line F1 low, CER okay | different line breaks or reading order |
| table F1 low, CER okay | collapsed columns or missing rows |
| empty output with no error | model returned nothing; check prompt/template |
| error every page | endpoint, model name, memory or language pack |

## Sample size and confidence

The 95% interval is a rough descriptive band. With 20 pages it is wide; with 200
it is narrower but still sensitive to page selection. The corpus is not a random
sample of the world; it is a sample of your pool, which is the right scope for a
deployment decision.

Practical minimums:

- **smoke test**: 10–20 pages, one reference type;
- **comparison**: 50–100 pages, stratified by page class;
- **promotion**: 200+ pages, reviewed references, multiple runs on different days.

If two engines overlap within the interval, treat the difference as unresolved.
Add pages before making a claim.

## Do not compare runs blindly

Two runs are comparable only when they share:

- the same pages (or a defensible stratified sample);
- the same DPI and page cap;
- the same reference set and reference mode;
- the same prompt template for model engines;
- similar CPU contention and model warmth.

A new engine with a different prompt is a new experiment, not a drop-in
comparison. Record prompt changes.

## Combination results

A combination’s quality is bounded by its candidates. If no single engine sees a
table correctly, consensus and best-jev cannot invent it.

Read the strategy table for:

- **selected engine distribution**: is the router actually using the expensive
  model, or is it always choosing the cheap one?
- **latency**: best-jev pays the scorer on every page; cascade pays only until it
  stops;
- **coverage**: a strategy that errors on half the pages has a high mean over the
  remainder, not a good result.

Oracle is an upper bound. If the oracle is much better than every single engine,
there is real selection value. If it is close, a router is probably not worth it.

## Cost and capacity

A CPU deployment has no per-token bill, but it has a capacity bill. Measure:

- pages per minute at the chosen concurrency;
- CPU utilization and memory (outside OCR Lab, via the host);
- queue time if you run a batch;
- p95 latency for the interactive path.

A 4B model at 30 s/page is 2 pages/minute per worker. At 10,000 pages, that is
more than three days of one worker. The quality gain must justify the queue. The
dashboard’s pages/min and quality/s columns make that trade-off visible.

## Deployment patterns

| Pattern | When |
| --- | --- |
| single engine | one engine dominates the relevant page classes |
| digital-first | mostly digital PDFs with a usable text layer |
| cascade | small model handles the majority; expensive model for hard pages |
| best-jev | quality matters more than scorer latency; candidates are close |
| consensus | outlier detection or reference-free triage |
| human review | Jev/threshold flags pages; review only the flagged subset |

For tank-index, start with the current Tesseract provider and promote one engine
at a time. Measure the index queue and the search quality, not just OCR CER. A
slightly better OCR output that triples the index time may not be worth it.

## Red flags

Stop and investigate if:

- all quality columns are empty;
- every page has the same error;
- latency is suspiciously near zero (a fallback or a contaminated combo);
- a model’s output is always the same text;
- the reference source is `consensus` for more than a small fraction of pages;
- the selected engine distribution is 100% one engine in a “combination”;
- the oracle is not better than the best single engine (selection has no value);
- the run used a different DPI or page cap than the run you are comparing to.

## What to report

For a decision, keep:

- the run JSON export;
- the reference mix and page count;
- the engine/model revisions;
- the host CPU/RAM and concurrency;
- the chosen strategy and threshold;
- the known failure classes;
- the pages that still need human review.

That is enough for someone else to challenge the result without rerunning your
laptop.
