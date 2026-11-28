---
id: metrics
title: Metrics
sidebar_position: 3
---

# Metrics

OCR Lab reports quality and quantity separately. A single “score” hides the
trade-off that matters: a model can be more accurate and still be unusable for an
interactive job.

## Normalization

Before comparison, both the reference and the output are normalized:

- Unicode NFKC;
- CRLF → LF, control characters removed;
- Markdown syntax removed (headings, emphasis, links, images, code fences,
  table separator rows, blockquote/list markers, footnotes);
- NBSP and narrow spaces → space;
- typographic quotes/dashes normalized;
- tabs and repeated spaces collapsed;
- blank lines removed and each line trimmed.

This prevents a model from being punished for returning `## Heading` instead of
`Heading`, while preserving words, numbers, punctuation and line order.

The raw output is always stored as returned; normalization is only for metrics.

## Character Error Rate (CER)

```text
CER = Levenshtein(reference, hypothesis) / length(reference)
```

Character-level Levenshtein after normalization. `0` is perfect; `1` means the
edit distance equals the reference length. CER can exceed 1 for a very long
hallucinated output.

`charAccuracy = clamp(1 - CER, 0, 1)`.

If the reference is empty and the output is empty, CER is 0. If the reference is
empty and the output is not, CER is 1. Pathological pages over 80 million
character comparisons are capped; the result is marked by the caller rather than
hanging a run.

## Word Error Rate (WER)

```text
WER = Levenshtein(reference_words, hypothesis_words) / count(reference_words)
```

Words are whitespace-separated tokens after normalization. Punctuation attached
to a word counts as part of that token. `wordAccuracy = clamp(1 - WER)`.

WER is stricter than CER for formatting differences. Report both.

## Exact match

`exact = normalizedReference === normalizedHypothesis`. This is intentionally
brutal; it is useful for short fields (invoice numbers, totals) and not for long
pages.

## Line F1

Non-empty normalized lines are treated as a multiset. The score is the usual
precision/recall F1:

```text
precision = overlap / hypothesisLines
recall    = overlap / referenceLines
F1        = 2PR / (P + R)
```

Line F1 punishes line-break and reading-order differences. It is a good signal
for layout-sensitive documents, and it can be low even when CER is high-quality
because OCR engines break lines differently.

## Table cell and row F1

Tables are detected as consecutive lines containing `|` with at least two
non-empty cells, excluding separator rows. For the reference’s tables:

- **cell F1**: multiset F1 over normalized cell strings;
- **row F1**: multiset F1 over rows joined by ` | `.

This is a table-structure proxy, **not TEDS**. It does not understand merged
cells, row spans, nested tables or cell coordinates. It is cheap, deterministic
and good enough to spot a model that collapses a column. The dashboard labels it
`Table F1`, not “TEDS”.

If the reference has no table, the field is `null` (not zero).

## Composite quality score

When a reference exists:

```text
quality = 0.7 * charAccuracy + 0.3 * lineF1
```

If line F1 is unavailable, quality equals `charAccuracy`. The weights are a
deliberate house choice: character fidelity dominates, layout gets a meaningful
but minority vote. The raw CER/WER/F1 are always shown, so you can ignore the
composite.

## Hallucination and length signals

| Metric | Definition | Reading |
| --- | --- | --- |
| `lengthRatio` | hypothesis chars / reference chars | far above 1 suggests invention; far below 1 suggests omission |
| `repetition` | `1 - uniqueWordTrigrams / totalWordTrigrams` | high values indicate loops |
| `empty` | normalized output is empty | a silent failure, not a good score |

These are diagnostics, not part of the composite score.

## Quantity metrics

| Metric | Definition |
| --- | --- |
| `latencyMs` | wall-clock adapter call |
| `charsPerSecond` | output chars / (latency / 1000) |
| `pagesPerMinute` | 60,000 / latency for one page; aggregate uses total pages / total seconds |
| `costUsd` | `costPerHour * latency / 3,600,000` |
| `qualityPerSecond` | meanQuality / (meanLatency / 1000) |
| `p50LatencyMs` / `p95LatencyMs` | percentiles over page results |
| `errors` | results with an error string |
| `empty` | successful but empty outputs |
| `wins` | pages where the engine has the lowest CER among independent candidates |
| `pareto` | not dominated on both quality and latency |

Local CPU engines default to `costPerHour: 0`. The cost fields still exist so a
local GPU/VM or a metered endpoint can be modelled without changing the schema.

## Aggregation rules

- Quality aggregates use only successful results with **independent** references
  (`sidecar`, `pdf-text-layer`).
- Consensus references and contaminated combos are excluded from quality,
  Pareto and leaderboard rankings.
- Latency aggregates include errors and empty outputs.
- `pagesWithIndependentReference` is the divisor you should look at; a high mean
  over two pages is not a result.
- `ci95CharAccuracy` is `1.96 * stdev / sqrt(n)` over page accuracies. It is a
  descriptive interval, not a hypothesis test.
- `meanCer` is unweighted across pages. It is not the corpus-level CER; a very
  long page and a short page contribute equally. Use the per-page CSV if you need
  length-weighted numbers.
- `totalChars`, `pagesPerMinute` and `charsPerSecond` are sums over the group.

## What is not measured

- Character-level bounding boxes and layout coordinates.
- Reading order as a sequence metric (line F1 is a proxy).
- True table structure (TEDS/ GriTS).
- Handwriting-specific accuracy.
- Language identification.
- Memory peak per engine (the process-level observation is not reliable across
  adapters).
- Statistical significance between engines. With small samples, treat
  differences as hypotheses.

## Reporting template

A defensible one-paragraph result:

> On 42 pages with independent references (31 sidecars, 11 PDF text layers),
> Tesseract 5 reached 91.2% mean character accuracy at 188 ms/page, while
> MiniCPM-OCR 1.0 reached 94.1% at 3.4 s/page. The difference was concentrated in
> tables (Tesseract 62% table-cell F1 vs 89%). On 12 scanned pages without a
> reference, the two engines agreed on 78% of text by CER; that is agreement, not
> accuracy. The 4B model was not run: CPU latency exceeded the batch budget.

Include the run export and the reference mix. Without them, the number is not
reproducible.
