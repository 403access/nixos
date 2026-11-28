---
id: minicpm
title: MiniCPM-OCR 1.0 and Jev
sidebar_position: 4
---

# MiniCPM-OCR 1.0 and Jev

OpenBMB released two OCR-specific models: a 1.3B document parser and a 2B
quality judge. Both have GGUF/llama.cpp/Ollama paths, which makes them viable on
CPU. They play different roles in OCR Lab.

## MiniCPM-OCR 1.0 (1.3B)

| Field | Value |
| --- | --- |
| id | `minicpm-ocr-1` |
| kind | `openai` |
| CPU class | `small` |
| default | opt-in |
| model env | `OCR_LAB_MINICPM_MODEL` |
| endpoint | `http://127.0.0.1:11434/v1` (Ollama) |

### Run it

```bash
ollama pull minicpm-ocr:latest
export OCR_LAB_MINICPM=1
export OCR_LAB_MINICPM_MODEL=minicpm-ocr:latest
```

Or run llama.cpp's OpenAI-compatible server and set `baseUrl` through
`OCR_LAB_CONFIG`.

### Whole page vs two-stage SDK

The official SDK uses a two-stage pipeline:

1. **Layout detection** with PP-DocLayoutV3 (PaddlePaddle/PaddleX), on the SDK
   host.
2. **Region recognition** by MiniCPM-OCR, one HTTP request per cropped region.

That is a strong production architecture for reading order and region-specific
prompts. OCR Lab deliberately sends the **whole page** with a Markdown prompt so
the result is comparable with Tesseract, OCRia and the other engines under the
same page image. It is not a reproduction of the SDK benchmark.

If you want the two-stage pipeline, benchmark it as a separate `command` or
`openai` engine that calls the SDK. Do not compare a two-stage number to a
whole-page number without saying so.

### Strengths to test

- tables and structured layouts;
- formulas and mixed text/graphics;
- Chinese and English;
- seals, charts and photographed pages;
- reading order in multi-column documents.

The page-class matrix is the fastest way to see whether the expected advantage
shows up on your corpus.

## MiniCPM-OCR Jev (2B)

| Field | Value |
| --- | --- |
| id | `minicpm-jev` |
| kind | `openai` |
| CPU class | `small` |
| default | opt-in |
| `scorer` | `true` |
| model env | `OCR_LAB_JEV_MODEL` |

Jev is not a parser. It receives the page image and a candidate OCR text and
returns a JSON quality score from 0 to 1 plus issue labels. OCR Lab uses it for:

- `best-jev`: rank candidates on the same page;
- `cascade`: decide whether to escalate to a larger model;
- page-level diagnostics in the inspector.

### Run it

```bash
ollama pull minicpm-ocr-jev:latest
export OCR_LAB_JEV=1
export OCR_LAB_JEV_MODEL=minicpm-ocr-jev:latest
```

### Prompt and parsing

The scorer prompt asks for:

```json
{"score": 0.0, "issues": [{"kind": "text|table|formula|layout|missing|extra", "detail": "…"}]}
```

The parser accepts JSON with surrounding prose or Markdown fences, and falls back
to a `score: 0.82` regex. A null score is stored with an error; it is not treated
as zero.

### Calibrate, do not assume

Jev’s score is a ranking signal. A threshold that works on invoices may not work
on handwriting or dense tables. Use a reference-labelled calibration set:

1. run 30–50 pages with independent references;
2. record Jev score and CER per candidate;
3. sweep the cascade threshold;
4. inspect the review-free accuracy and escalation rate;
5. re-check after a model or prompt change.

The published AUROC numbers are a reason to test Jev, not a guarantee on your
documents. The lab stores the model name and score with every page so a later
review can challenge the decision.

## CPU cost

A 1.3B/2B GGUF model is practical but not free:

- expect seconds per page, more on a laptop;
- memory depends on quantization and context;
- scorer calls add to every `best-jev` and `cascade` page;
- CPU concurrency 1 is usually the best default.

The dashboard reports scorer time inside the combination latency. If the number
is unacceptable, use a cheaper cascade step or a smaller page set.
