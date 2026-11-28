---
id: references
title: References and ground truth
sidebar_position: 2
---

# References and ground truth

Quality metrics need a text to compare against. OCR Lab never invents ground
truth silently. Every score carries a `referenceSource`, and the dashboard shows
it on the page inspector and in every aggregate.

## Resolution order

With `referenceMode: auto`:

1. **Sidecar ground truth** next to the file.
2. **PDF text layer**, if it passes the usability check.
3. **Cross-engine consensus**, if enabled and enough engines agree.

The first usable source wins. A run can restrict the order with `sidecar`,
`pdf-text`, `consensus` or `none`.

## Sidecar ground truth

For a file `docs/invoice.pdf`, the lab looks for:

```text
docs/invoice.pdf.gt.md
docs/invoice.pdf.gt.txt
docs/invoice.pdf.gold.md
docs/invoice.pdf.gold.txt
docs/invoice.pdf.ocr.md
docs/invoice.gt.md
docs/invoice.gt.txt
docs/invoice.gold.md
docs/invoice.gold.txt
docs/invoice.ocr.md
```

For multi-page PDFs, it also looks for per-page files:

```text
docs/invoice.p0001.gt.md
docs/invoice.page-0001.gt.md
docs/invoice.pdf.p0001.gt.md
docs/invoice.pdf.page-0001.gt.md
docs/.ocr-gt/invoice.p0001.md
docs/.ocr-gt/invoice.pdf.p0001.md
docs/.ocr-gt/invoice.pdf.md
docs/.ocr-gt/invoice.md
```

The same page suffixes are tried for every sidecar suffix. The names are
deliberately boring so they can live next to the document without a database.

### Multi-page sidecar files

A single sidecar can contain a whole document. Split it with:

- a form feed (`\f`), or
- page markers:

```markdown
--- page 1 ---
...
--- page 2 ---
...
```

If neither exists, the whole text is used for every page. That is almost never
what you want for a multi-page PDF; prefer per-page sidecars or markers.

### What makes a good sidecar

- Match the visual reading order, not the PDF object order.
- Preserve table structure with GFM pipes.
- Render formulas as LaTeX.
- Do not “fix” the document; ground truth should describe it.
- Include headers/footers if they are visible.
- Use UTF-8.

The normalizer strips Markdown syntax before CER/WER, so `## Heading` and
`Heading` compare equal. Table cells are scored separately.

## PDF text layer

The lab extracts each page with:

```bash
pdftotext -f N -l N -layout -enc UTF-8 file.pdf -
```

It is considered usable when all of these hold:

- at least 40 characters after trimming;
- at least 20% alphanumeric characters;
- at least 30% unique non-empty lines.

This rejects empty scans, image-only PDFs, and repeated garbage from a bad
extraction. A digital PDF with a text layer is a strong independent reference for
text, but it is not a perfect reference for layout: the visual page may contain
columns, tables or floating elements that `pdftotext` linearizes differently.
Treat it as a proxy and inspect diffs for table-heavy pages.

A scanned PDF has no text layer and falls through to consensus or no reference.

## Cross-engine consensus

Consensus is a **pseudo-reference**, not ground truth.

Algorithm:

1. Take all successful, non-empty candidate outputs on a page.
2. Require at least `consensusMinEngines` (default 3).
3. Compute pairwise symmetric agreement:
   `1 - levenshtein(a, b) / max(len(a), len(b))` after normalization.
4. For each candidate, average its agreement with the others.
5. Pick the medoid (highest mean).
6. The support is that mean.
7. If support is below `consensusThreshold` (default 0.55), label the page
   `consensus-below-threshold` and do not score quality against it.

Consensus is useful when every engine sees the same page and most agree. It is
dangerous when:

- all engines share a systematic bias (same training data, same layout error);
- one engine is much longer and dominates the length normalization;
- only two engines are available (the medoid is arbitrary);
- the page has a single ambiguous number and engines split 2–1.

For those reasons, consensus-referenced scores are excluded from the absolute
quality leaderboard and the Pareto frontier. The page inspector still shows them
as agreement.

## Reference labels

| Label | Meaning | Quality axis |
| --- | --- | --- |
| `sidecar` | explicit ground truth | yes |
| `pdf-text-layer` | extracted PDF text | yes |
| `consensus` | medoid above threshold | no (pseudo) |
| `consensus-below-threshold` | agreement too low | no |
| `filtered-sensitive` | reference withheld | no |
| `null` | no reference | no |

A page with no reference still produces quantity metrics, output text and
failure information. That is intentional: a latency benchmark does not need
ground truth.

## Adding ground truth at scale

A practical workflow:

1. Run a small matrix on 20–50 pages with no references.
2. Use `digital-first` and the page inspector to find pages where engines
   disagree.
3. Correct the highest-impact pages by hand and save sidecars.
4. Re-run with `referenceMode: sidecar`.
5. Keep the sidecars under version control if the documents are not sensitive;
   otherwise store them in the protected data volume and document their location.

Do not copy an engine’s output into a sidecar and call it ground truth. That
turns the benchmark into a self-fulfilling test.

## Contamination and the oracle

- `combo:oracle` chooses the best candidate using the reference. It is labelled
  `contaminated` and excluded from rankings. It answers “how much better could a
  perfect chooser be?”, not “what should I deploy?”.
- `combo:digital-first` is contaminated when its output is the same PDF text
  layer used as the reference. It is still useful as a baseline, but its quality
  is not an OCR quality claim.
- A consensus reference makes every engine score on that page pseudo. The UI
  shows the source and the aggregate excludes it.

## Privacy

Sidecars and references are stored in the SQLite database. They may contain the
same sensitive content as the source. The sensitive filter drops a reference that
matches credential patterns and labels it `filtered-sensitive`. Keep the data
volume protected; never commit sidecars from a sensitive corpus.
