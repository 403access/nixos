---
id: tesseract
title: Tesseract 5
sidebar_position: 2
---

# Tesseract 5

Tesseract is the current extraction baseline in `tank-index`. It is fast, tiny,
offline and already installed. OCR Lab keeps it as the default engine and the
fallback for the opt-in tank-index provider.

## Setup

```bash
apt install tesseract-ocr tesseract-ocr-eng tesseract-ocr-deu
tesseract --version
tesseract --list-langs
```

The Docker image installs `tesseract-ocr`, `tesseract-ocr-eng`,
`tesseract-ocr-deu` and Poppler.

## Adapter

| Field | Value |
| --- | --- |
| id | `tesseract` |
| kind | `tesseract` |
| CPU class | `native` |
| default | enabled |
| command | `tesseract <image> stdout -l <langs> --psm 3` |

The engine times the process spawn and CLI execution. It captures stdout as the
page text and stderr as metadata. A non-zero exit or timeout is stored as a
per-page error.

## Languages

`OCR_LAB_TESSERACT_LANGS` defaults to `eng+deu`. Install the packs you request.
The availability probe lists missing languages; the run still executes and the
engine error is visible.

For a mixed-language corpus, a fixed `eng+deu` is a compromise. Extra language
packs can increase latency and confusion. Benchmark the language set as part of
the configuration.

## Strengths and weaknesses

Typical strengths:

- clean, machine-printed text;
- short fields and receipts;
- fast interactive use;
- small memory footprint;
- predictable, local behavior.

Typical weaknesses:

- multi-column reading order;
- complex tables;
- handwriting;
- formulas;
- seals, charts and unusual scripts;
- low-resolution or photographed pages.

These are hypotheses until measured on your pages. The page-class matrix and the
diff inspector are the right tools.

## PSM and preprocessing

The lab uses `--psm 3` (automatic page segmentation) for comparability. A
production pipeline can tune PSM and preprocessing per page type; if you do,
benchmark that configuration as a separate engine id rather than changing the
baseline silently.

## Integration with tank-index

Tesseract remains the default provider:

```ini
AI_OCR_PROVIDER=tesseract
AI_OCR_LANGS=eng+deu
```

The `tank-index` PDF path uses `pdftoppm` at 200 DPI and limits OCR to 25 pages
per PDF by default. OCR Lab uses its own run DPI and page sampling; the two
numbers are not directly comparable unless you align them.
