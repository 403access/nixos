---
id: strategies
title: Combination strategies
sidebar_position: 4
---

# Combination strategies

A run can benchmark single engines and five combinations on the same pages. A
combination is stored as a normal result with an engine id prefixed `combo:` and
a `meta` object explaining the choice.

## Summary

| Strategy | Needs | What it does | Deployable? |
| --- | --- | --- | --- |
| `best-jev` | scorer | grades every candidate, keeps the highest score | yes, if scorer latency fits |
| `consensus` | ≥3 engines | keeps the medoid candidate | yes, but expensive |
| `cascade` | scorer | runs a cheap → expensive order, stops at threshold | yes, after tuning |
| `digital-first` | PDF text layer | uses the text layer when usable, falls back | yes, for digital PDFs |
| `oracle` | reference | picks the lowest-CER candidate | no, upper bound only |

Single engines are always the baseline. A combination that does not beat the
best single engine on independent references is not worth its complexity.

## best-jev

For each page:

1. Run every configured engine.
2. Ask the scorer (MiniCPM-OCR Jev) to grade each non-empty result against the
   page image.
3. Keep the candidate with the highest score.
4. Ties break toward lower latency.

The recorded latency is the selected engine’s latency plus the scorer time for
every candidate. That is the honest cost of the decision.

`meta` contains:

```json
{
  "selectedEngine": "minicpm-ocr-1",
  "selectedScore": 0.93,
  "scores": { "tesseract": 0.71, "minicpm-ocr-1": 0.93 },
  "scorer": "minicpm-jev"
}
```

If no scorer is enabled, the combo stores an explicit error per page. It does not
silently fall back to “longest output” or another heuristic.

**Calibrate the scorer on your pages.** Jev’s score is a ranking signal; a
threshold that works on invoices may not work on handwriting. Use the page
inspector to compare scores with the diff.

## consensus

1. Take non-empty successful candidates.
2. Require at least `consensusMinEngines` (default 3).
3. Compute pairwise normalized agreement.
4. Keep the medoid.
5. If mean agreement is below `consensusThreshold`, report an error and no
   quality.

The recorded latency sums the candidate engines because CPU inference is assumed
sequential. `meta.selectedEngine` is the medoid; `meta.support` is the mean
agreement.

Consensus is best for finding outliers and for pages where no reference exists.
It is not a quality judge: three engines can agree on the same wrong number.
Scores computed against a consensus reference are excluded from the quality
leaderboard.

## cascade

A cascade is a sequence of engines ordered cheap → expensive. For each page:

1. Run the first engine.
2. Score it with Jev.
3. If the score ≥ `cascadeThreshold`, stop.
4. Otherwise run the next engine, score it, repeat.
5. If every engine is below threshold, keep the last scored engine.

The stored latency is the sum of the engines and scores actually used. `meta`
contains the steps and their scores.

:::warning
The dashboard computes cascade **post-hoc** from the results of a run that
already executed every engine. It models the quality/latency trade-off; it does
not save benchmark time. To deploy a cascade for real, use the stored order as a
routing policy and run only the selected engines.
:::

Cascade is the most interesting CPU strategy when a small model handles most
pages and a large model is reserved for hard pages. Measure the routing rate, not
just the mean accuracy.

## digital-first

1. If the page has a usable PDF text layer, use it.
2. Otherwise fall back to `best-jev`, then `consensus`.
3. If neither is available, store an error.

This reflects the production instinct “use the text layer when it exists”. The
latency is recorded as 0 because the text was already extracted during page
materialization; a real pipeline should add PDF extraction time.

If the same PDF text layer is the reference, the combo is flagged
`contaminated`. It is then a baseline, not an OCR quality claim. When a sidecar
reference exists, the digital-first result can be scored fairly against it.

## oracle

The oracle picks the candidate with the lowest CER using the reference. It is an
upper bound on what a perfect chooser could achieve with the same candidates. It
is always flagged `contaminated` and excluded from rankings.

Use it to answer: “Is the selection problem worth solving?” If the best single
engine is already within a point of the oracle, a router will not pay for itself.

## Latency accounting

| Result | Latency includes |
| --- | --- |
| single engine | adapter call |
| best-jev | selected engine + all scorer calls |
| cascade | engines and scorers actually used |
| consensus | sum of candidate engines (sequential CPU model) |
| digital-first | 0 (PDF extraction excluded) |
| oracle | sum of all candidates |

The dashboard shows both quality and latency for combinations, and the strategy
table shows how often each engine was selected.

## Choosing a strategy

A practical decision tree:

1. **Is the document digital?** Try `digital-first` first. It is often free
   quality.
2. **Is one engine clearly best on independent references?** Use it. Do not add a
   router for a marginal gain.
3. **Do errors cluster by page class?** Route by a lightweight classifier rather
   than running every engine.
4. **Can you afford a scorer on every page?** If yes, `best-jev` is the simplest
   quality-maximizing combination. If no, use a cascade with a calibrated
   threshold.
5. **Are you offline and reference-free?** Consensus is useful for detection, not
   for proving accuracy.

## Threshold calibration

Do not copy a threshold from this documentation into production. A calibration
run:

1. takes 30–50 pages with independent references;
2. records Jev scores and CER;
3. sweeps the threshold from 0.5 to 0.95;
4. reports the review-free accuracy and the escalation rate;
5. picks the point where the escalation cost is acceptable.

A threshold is only meaningful with the model, prompt and page distribution it
was calibrated on. Re-check it after a model or prompt change.
