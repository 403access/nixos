---
id: intro
title: Introduction
slug: /
sidebar_position: 1
hide_title: true
---

<div className="ocr-hero">
  <div className="eyebrow">CPU-first document intelligence</div>
  <h1>Find the right OCR<br />for every page.</h1>
  <p>
    OCR Lab is a local benchmark and decision tool for OCR engines. It reads
    documents from <code>/mnt/tank</code> read-only, runs CPU-feasible engines on
    the same pages, and reports quality, quantity, failure modes and
    combinations with references you can defend.
  </p>
</div>

## What it adds to the current setup

The existing `tank-index` stack uses Tesseract for images and scanned PDFs. It
is fast, offline and already installed. OCR Lab does not replace that baseline;
it measures it against the new generation of document models and tells you where
the extra latency buys accuracy — and where it does not.

| Engine | CPU position | Role in OCR Lab |
| --- | --- | --- |
| Tesseract 5 | native, always available | current baseline |
| OCRia-nano-1 (8.1M) | native via HF bridge | tiny page parser |
| OCRia-1 (4B) | experimental via Ollama/llama.cpp | batch-quality upper tier |
| MiniCPM-OCR 1.0 (1.3B) | small CPU model via GGUF/Ollama | structured document parser |
| MiniCPM-OCR Jev (2B) | small CPU model via GGUF/Ollama | quality scorer for combinations |
| Unlimited-OCR 2 | **not CPU-feasible** | documented and skipped |

There is no GPU path in this project. A model that only ships a CUDA/SGLang
serving stack is not silently replaced with a different implementation. See
[Unlimited-OCR 2](/docs/engines/unlimited-ocr) for the explicit scope decision.

## Design rules

1. **Read-only corpus.** The Docker mount is `:ro`; the scanner rejects symlinks
   and path traversal; page renders go to a separate data volume.
2. **Layered references.** Sidecar ground truth first, then a usable PDF text
   layer, then cross-engine consensus. Consensus is agreement, not accuracy, and
   is excluded from the absolute quality leaderboard.
3. **Quality and quantity together.** CER/WER/line/table metrics sit next to
   p50/p95 latency, pages per minute, quality per second and failure counts.
4. **Combinations are measured, not assumed.** Best-of-Jev, consensus, cascade,
   digital-first and a labelled oracle upper bound run on the same pages.
5. **Reproducibility.** A run freezes file selection, engine list, strategies,
   DPI, reference mode and sampling. Results are stored locally in SQLite.
6. **Visual pipelines.** The studio lets you fork a graph, wire engines, simulate
   on real pages and run assertion tests before creating a benchmark run.
6. **CPU honesty.** Every engine declares `native`, `small`, `experimental` or
   `not-feasible`; the dashboard shows the reason, not just a spinner.

```text
/mnt/tank ──ro──► corpus scanner ──► page cache + SQLite
                                          │
                                          ▼
                              ┌──────────────────────┐
                              │  OCR Lab Bun server   │
                              │  /api  /metrics /app  │
                              └───────┬──────────────┘
                                      │ loopback
              ┌───────────────────────┼───────────────────────┐
              ▼                       ▼                       ▼
        tesseract CLI          Ollama / llama.cpp        HF bridge
          (container)            (local CPU)             (local CPU)
```

## Start here

- [Quickstart](/docs/guides/quickstart) — run the demo corpus, then a bounded
  sample of `/mnt/tank`.
- [Methodology](/docs/benchmarking/methodology) — how a run is defined and what
  would invalidate a result.
- [Pipeline studio](/docs/guides/pipeline-studio) — the visual editor,
  simulations and tests.
- [Engine matrix](/docs/engines/) — what runs on CPU and what does not.
- [Security](/docs/guides/security) — the read-only and local-only guarantees.
- [API](/docs/reference/api) — integrate a chosen engine into `tank-index`.

:::warning
A benchmark is not a production service. A 4B model that wins on 40 pages can
still be the wrong choice for an interactive pipeline. Read
[Interpreting results](/docs/benchmarking/interpreting) before promoting an
engine.
:::
