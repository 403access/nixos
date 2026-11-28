---
id: ocria
title: OCRia-nano-1 and OCRia-1
sidebar_position: 3
---

# OCRia-nano-1 and OCRia-1

The OCRia family is a pair of open-weight OCR models. Their selling point is the
accuracy/cost curve: a tiny 8.1M-parameter parser for CPU, and a 4B flagship for
complex documents.

OCR Lab treats the two very differently. One is CPU-native; the other is
technically possible on CPU and explicitly experimental.

## OCRia-nano-1 (8.1M)

| Field | Value |
| --- | --- |
| id | `ocria-nano-1` |
| kind | `bridge` |
| CPU class | `native` |
| default | opt-in |
| bridge | `http://127.0.0.1:8081` |
| model env | `OCR_LAB_OCRIA_NANO_MODEL` |

### Run it

```bash
cd ocr-lab/bridges
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
OCRIA_NANO_MODEL=llamaindex/OCRia-nano-1 python3 server.py
```

Then:

```bash
export OCR_LAB_OCRIA_NANO=1
export OCR_LAB_OCRIA_NANO_URL=http://127.0.0.1:8081
```

The bridge:

- loads the model once on CPU (`torch.float32`);
- serves `GET /health` and `POST /ocr`;
- serializes generation with a lock;
- returns text and token counts;
- never writes to the corpus.

The bridge is generic across HF vision models: it tries
`AutoModelForVision2Seq`, `AutoModelForImageTextToText`, then
`AutoModelForCausalLM`, and uses `apply_chat_template` when available. The exact
remote-code API can change between model releases. Pin a revision:

```bash
export OCRIA_NANO_REVISION=<reviewed-commit>
```

If the model publishes a GGUF/Ollama release, prefer that path: it removes the
Python/torch dependency. Configure a `command` or `openai` engine instead of the
bridge.

### Why a bridge?

The bridge isolates a large Python ML stack from the Bun server. A model crash
does not take down the dashboard, SQLite or the docs. It also makes the CPU
policy explicit: the model is a separate local process, not a hidden library in
the web server.

## OCRia-1 (4B)

| Field | Value |
| --- | --- |
| id | `ocria-1` |
| kind | `openai` |
| CPU class | `experimental` |
| default | disabled |
| model | `ocria-1` (or a quantized GGUF) |
| endpoint | `http://127.0.0.1:11434/v1` |

### The honest CPU position

A 4B model can run on CPU through llama.cpp/Ollama with a quantized GGUF. It is
not interactive. Expect:

- 6–10 GB of free RAM depending on quantization and context;
- tens of seconds to minutes per page;
- high core utilization and thermal throttling on a laptop;
- a large quality gain only on complex layouts, if at all.

That is why `cpu: "experimental"` and `enabled: false` are not cosmetic. The
dashboard warns; the docs do not recommend it for a preview path.

### Enable it

```bash
ollama pull ocria-1   # if the published model name exists in your Ollama
export OCR_LAB_OCRIA=1
export OCR_LAB_OCRIA_MODEL=ocria-1
export OCR_LAB_OCRIA_TIMEOUT_MS=1800000
```

If only a Hugging Face/GGUF artifact exists, create the Ollama model from the
GGUF or use a `command` adapter. Do not point the lab at a cloud endpoint.

### When it is worth it

Use a small, stratified benchmark:

- 20–50 pages with sidecar references;
- pages that the cheap engines fail on (tables, formulas, multi-column);
- a batch window that tolerates minutes per page;
- a quality threshold that justifies the queue.

If the 4B model does not beat the 1.3B model on those pages, the extra cost is
not buying accuracy. The oracle column shows whether a router could help at all.

## Model names are deployment details

The announcements and model cards can change names, prompts and serving
recipes. The lab stores whatever `model` string you configure and reports it in
the run metadata. Pin versions in production; a floating `latest` tag makes a
rerun non-reproducible.
