---
id: unlimited-ocr
title: Unlimited-OCR 2 (skipped)
sidebar_position: 5
---

# Unlimited-OCR 2 — documented, not benchmarked

Unlimited-OCR 2 is Baidu’s unlimited-horizon document parser. It is an
interesting piece of engineering: sparse reference sliding-window attention
(SR-SWA), long-document parsing, and state-of-the-art claims on MPDocBench and
MarathonDocBench.

It is **not** part of the CPU benchmark.

## Why it is skipped

The upstream serving path requires:

- an NVIDIA GPU (the reference setup is an A800-80GB);
- a customized SGLang wheel built for the model;
- CUDA graph configuration for prefill/decode;
- large contiguous GPU allocations and CUDA-specific memory knobs.

The Transformers path is also documented on CUDA hardware. There is no supported
CPU backend in the release. Running a different model, a distilled variant or a
CPU port and calling it “Unlimited-OCR 2” would make the benchmark dishonest.

The lab therefore registers an `unavailable` engine with the reason, shows it in
the dashboard matrix, and excludes it from runs. The documentation is the
deliverable for this technology.

## What would change the decision

A CPU path would need one of:

- an official CPU/GGUF implementation with the same weights and attention
  semantics;
- a supported ONNX/llama.cpp export that the project tests;
- a CPU-compatible serving stack with the long-document attention kernels ported.

If that appears, add an adapter with `cpu: "small"` or `"experimental"`, pin the
revision, and benchmark it on the same pages. Until then, the correct result is
“not comparable on this host”.

## What to use instead

For long documents on CPU, the practical options in this lab are:

- **Tesseract** for clean text and speed;
- **MiniCPM-OCR** for tables/layout on a page-by-page basis;
- **OCRia-nano** for a tiny page parser;
- **digital-first** for PDFs with a usable text layer;
- a cascade that reserves a larger model for hard pages.

For hundred-page documents, page sampling and a two-stage pipeline matter more
than a single “unlimited” forward pass on a CPU host.

## Reference

- Project: [github.com/baidu/Unlimited-OCR](https://github.com/baidu/Unlimited-OCR)
- The announcement and README describe the CUDA/SGLang serving requirements.
- The model is not redistributed by OCR Lab.

:::note
Skipping a model is a result. A benchmark that quietly substitutes a different
implementation is worse than one that says “not feasible on this hardware”.
:::
