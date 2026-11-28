---
id: index
title: Engine matrix
sidebar_position: 1
---

# Engine matrix

OCR Lab is CPU-only by policy. “CPU-only” does not mean “only tiny models”; it
means every adapter must have a supported local CPU path, and the lab states the
cost honestly.

| Engine | Params | CPU class | Default | Adapter |
| --- | --- | --- | --- | --- |
| Tesseract 5 | — | native | enabled | CLI |
| OCRia-nano-1 | 8.1M | native | opt-in | HF bridge |
| OCRia-1 | 4B | experimental | opt-in | OpenAI-compatible (Ollama/llama.cpp) |
| MiniCPM-OCR 1.0 | 1.3B | small | opt-in | OpenAI-compatible (Ollama/llama.cpp) |
| MiniCPM-OCR Jev | 2B | small | opt-in | OpenAI-compatible scorer |
| Unlimited-OCR 2 | — | not feasible | skipped | none (CUDA/SGLang only) |

## What the classes mean

| Class | Meaning |
| --- | --- |
| `native` | A local binary or an 8M model; interactive on a normal CPU. |
| `small` | 1–2B; practical on CPU with a quantized GGUF, but seconds per page. |
| `experimental` | Technically possible; 4B CPU inference is a batch job. |
| `not-feasible` | No supported CPU path upstream; documented and disabled. |

The class is not a quality ranking. A native engine can beat a large model on
clean machine text; a small model can win on tables and layout.

## Adapter kinds

| Kind | Protocol | Used by |
| --- | --- | --- |
| `tesseract` | `tesseract <image> stdout -l …` | baseline |
| `openai` | `POST /v1/chat/completions` with a base64 image | Ollama, llama.cpp, vLLM |
| `bridge` | `POST /ocr` with base64 + prompt | OCRia-nano HF bridge |
| `command` | argv template with `{image}`, `{prompt}`, `{mime}` | your own binary |
| `unavailable` | catalog entry with a reason | skipped models |

All HTTP base URLs must be local by default. See
[Configuration](/docs/guides/configuration).

## Availability probes

The dashboard can probe each engine:

- Tesseract: `--version` and `--list-langs`.
- OpenAI-compatible: `GET /models`; a model missing from the list is reported but
  can still be loadable.
- Bridge: `GET /health`.
- Command: the first argv binary must be on `PATH`.
- Unavailable: always false, with the reason.

A run still executes even if an engine is offline; each page result stores the
error. That makes a missing model visible without losing the rest of the run.

## Adding an engine

1. Add an `EngineConfig` in `ocr-lab/src/config.ts` or a JSON overlay.
2. Pick an adapter kind. For a new protocol, implement `OcrEngine` in
   `src/engines/index.ts`.
3. Declare `cpu`, `enabled`, `timeoutMs` and a description.
4. Add it to the dashboard matrix and docs.
5. Add a test with a deterministic fake endpoint/command.

The engine id appears in results, URLs and the database. Do not rename an id
after collecting runs; add a new one.

## Model prompt

Model engines use the same whole-page prompt:

```text
Transcribe this document page into clean GitHub-flavored Markdown.
Preserve reading order, headings, lists, tables and formulas.
Do not summarize, translate, explain or add commentary.
Output only the page content.
```

The prompt is configurable per engine. If you change it, record it with the run;
a prompt change is an experiment change.

## Why not include a GPU server?

The repository host mounts `/mnt/tank` and runs Docker on CPU. A remote GPU
service would move document images off the machine, contradicting the local-only
and read-only posture. The adapter would also be untestable on the target host.
The lab therefore stays CPU-only and documents the models it cannot run.

If you later add a GPU host, keep the same adapter interface and set
`OCR_LAB_ALLOW_REMOTE=1` deliberately. Treat the document flow as a new security
decision.
