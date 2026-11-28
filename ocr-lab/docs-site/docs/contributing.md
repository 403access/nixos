---
id: contributing
title: Contributing
sidebar_position: 1
---

# Contributing

OCR Lab is part of the NixOS repository. It is a small Bun/TypeScript service
with a React dashboard and a Docusaurus docs site.

## Setup

```bash
cd ocr-lab
bun install
bun run build
bun test
bun run typecheck
```

For docs:

```bash
bun run docs:install
bun run docs:build
bun run docs:typecheck
```

For the demo corpus:

```bash
./scripts/make-demo.sh
```

## Development loop

```bash
# terminal 1
bun run dev:server

# terminal 2
bun run dev:web
```

Vite proxies `/api` to `127.0.0.1:8790`. The dashboard is at
[http://127.0.0.1:5173/app/](http://127.0.0.1:5173/app/) in dev. The production build is served by Bun at
`/app/`.

## Tests

`bun test` runs:

- metric normalization, CER/WER, line/table F1, consensus and Jev parsing;
- path traversal, symlink escape, size limits and local-URL validation;
- an end-to-end run with deterministic command engines and a sidecar reference.

The integration test uses a 1×1 PNG and a command adapter, so it does not require
Tesseract or a model. If you add an adapter, add a deterministic test endpoint or
command; do not make CI download a model.

## Adding an engine

1. Add an `EngineConfig` (or an overlay example) with a stable id.
2. Implement the adapter in `src/engines/index.ts` or reuse `tesseract`,
   `openai`, `bridge` or `command`.
3. Set `cpu`, `enabled`, `timeoutMs`, `description` and `notes`.
4. Add an availability probe that fails with a useful message.
5. Add the engine to the dashboard matrix and the docs.
6. Add a test that exercises the response parsing and an error path.

Do not rename an engine id after runs exist. Add a new id and deprecate the old
one.

## Adding a metric

1. Add the field to `OcrMetrics` in `src/types.ts`.
2. Compute it in `src/bench/metrics.ts`.
3. Add it to aggregation in `src/bench/aggregate.ts` if it is aggregate-able.
4. Show it in the run leaderboard/inspector.
5. Document the definition and limitations.

Metrics that can be `null` must remain `null` for “not applicable”; do not use
zero as a substitute.

## Adding a strategy

1. Add the id to `StrategyId` and `STRATEGIES`.
2. Implement it in `RunManager.combine`.
3. Record `meta.selectedEngine` and latency.
4. Flag contamination when the reference participates.
5. Add it to the dashboard, docs and tests.

## Benchmark honesty rules

- Never invent a reference. Label consensus as consensus.
- Never present a contaminated combo as a deployable quality result.
- Never compare runs with different DPI, prompts or reference sets without
  saying so.
- If a model has no CPU path, document and skip it. Do not substitute a different
  model.
- Keep the raw text and errors. A mean without a failure list is not a result.
- Do not commit corpus data, OCR text, sidecars or model weights.

## Style

- TypeScript strict mode; no `any` in new public APIs.
- Prefer small modules and prepared SQL.
- Keep the dashboard dependency-free except React/Vite.
- Keep the docs in plain Markdown; no external embeds.
- Use the existing dark dashboard / paper marketing visual language.

## Security

Read [Security](/docs/guides/security) before changing paths, engine URLs,
spawning, uploads or the sensitive filter. New endpoints must not accept a
writable corpus path. New model adapters must not enable remote URLs by default.

## Commits

Conventional commits, scoped to the lab:

```text
feat(ocr-lab): add a Jev-gated cascade
fix(ocr-lab): correct table row F1 on separator rows
docs(ocr-lab): document the CPU policy
```
