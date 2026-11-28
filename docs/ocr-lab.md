# OCR Lab

A CPU-first OCR benchmark and decision tool for `/mnt/tank`. It runs alongside
the Tesseract-based `tank-index` stack and measures Tesseract and the new
CPU-feasible document models on the same pages.

```text
/mnt/tank ──ro──► corpus scanner ──► page cache + SQLite
                                          │
                                          ▼
                              OCR Lab Bun server :8790
                     / (marketing) /app (dashboard)
                     /docs (Docusaurus) /api /metrics
                                          │ loopback
                    ┌─────────────────────┼─────────────────────┐
                    ▼                     ▼                     ▼
              tesseract CLI        Ollama/llama.cpp        HF bridge
```

## Enable

`configuration.nix` imports `./ocr-lab.nix` and enables:

```nix
myOcrLab = {
  enable = true;
  tankPath = "/mnt/tank";
  port = 8790;
  tesseractLangs = "eng+deu";
  minicpm = false;    # opt-in local Ollama/llama.cpp
  jev = false;        # opt-in scorer
  ocria = false;      # OCRia-1 4B, experimental on CPU
  ocriaNano = false;  # OCRia-nano-1 HF bridge profile
};
```

`nixos-rebuild switch` copies `ocr-lab/` to `/var/lib/projects/ocr-lab` and
starts `ocr-lab.service`. The module refuses to start if `/mnt/tank` is not
mounted.

Open:

- <http://127.0.0.1:8790/> — marketing site
- <http://127.0.0.1:8790/app/> — dashboard
- <http://127.0.0.1:8790/docs/> — full documentation

From the Mac:

```bash
ssh -N -L 8790:127.0.0.1:8790 nixos@192.168.178.5
```

Then open <http://127.0.0.1:8790/app/>.

## What is measured

| Quality | Quantity |
| --- | --- |
| CER, WER, exact match | p50/p95 latency |
| line F1 | pages/min, chars/s |
| table-cell F1 (proxy, not TEDS) | quality/s, errors, empty |
| Jev score | wins, Pareto frontier |

Quality is scored only against an **independent** reference: a sidecar
`.gt.md`/`.gt.txt` file or a usable PDF text layer. Cross-engine consensus is
stored as agreement and excluded from the absolute leaderboard.

## Pipeline studio

The dashboard includes a canvas editor (`/app/#/pipelines`) for the OCR pipeline:

- source → reference → engine(s) → scorer/combine → output;
- forkable templates for baseline, CPU matrix, cascade, digital-first and consensus;
- bounded simulations on real read-only corpus pages with per-node quality and latency;
- assertion-based tests (`noErrors`, `minMeanQuality`, coverage, node success, ...).

Graphs, simulations and tests persist in SQLite. The canvas and the server share
the same connection rules, so an edge the editor accepts cannot fail validation
later. See the [studio docs](../ocr-lab/docs-site/docs/guides/pipeline-studio.md).

## Engine matrix

| Engine | CPU | Default |
| --- | --- | --- |
| Tesseract 5 | native | enabled |
| OCRia-nano-1 (8.1M) | native via HF bridge | opt-in |
| OCRia-1 (4B) | experimental via Ollama | opt-in |
| MiniCPM-OCR 1.0 (1.3B) | small via Ollama/GGUF | opt-in |
| MiniCPM-OCR Jev (2B) | small scorer | opt-in |
| Unlimited-OCR 2 | **not feasible** | skipped |

Unlimited-OCR 2 requires NVIDIA CUDA and a customized SGLang wheel. There is no
supported CPU backend; the lab documents the skip instead of substituting a
different implementation.

## Read-only guarantee

- Compose mounts `${TANK_PATH:-/mnt/tank}:/tank:ro`.
- The scanner rejects symlinks, path traversal and files outside the root.
- Page renders and SQLite live in the `ocr-data` volume.
- The app is on an internal Docker network; only a loopback socat proxy
  publishes 8790.
- Model inference is local (subprocess or loopback HTTP). Remote engine URLs are
  rejected unless explicitly allowed.

Verify:

```bash
docker inspect ocr-lab-ocr-lab-1 \
  --format '{{range .Mounts}}{{.Source}} -> {{.Destination}} rw={{.RW}}{{println}}{{end}}'
docker exec -i ocr-lab-ocr-lab-1 bun -e "await Bun.write('/tank/nope','x')"
# EROFS: read-only file system
```

## Integrate with tank-index

`tank-index` keeps Tesseract as the default. To try a measured engine, opt in:

```ini
AI_OCR_PROVIDER=ocrlab
AI_OCR_URL=http://ocr-lab:8790
AI_OCR_ENGINE=minicpm-ocr-1
AI_OCR_LAB_TIMEOUT=300
AI_OCR_LAB_FALLBACK=1
```

The extractor sends one rendered page as base64 to `POST /api/ocr`; if the lab is
down it falls back to Tesseract. The indexer network is `internal: true`, so the
two services must share a Docker network. The default
`AI_OCR_PROVIDER=tesseract` means no behavior changes until you make that edit.

## Operations

```bash
sudo systemctl status ocr-lab
sudo journalctl -u ocr-lab -f
sudo project-logs ocr-lab
sudo project-down ocr-lab
sudo project-up ocr-lab
```

Results live in the `ocr-data` volume. Changing extractor parameters does not
reset runs. To reset, stop the service and delete the volume; never write to the
pool.

## Full documentation

The full site is in `ocr-lab/docs-site`:

- `docs/guides/quickstart.md`
- `docs/benchmarking/methodology.md`
- `docs/benchmarking/references.md`
- `docs/engines/index.md`
- `docs/guides/security.md`
- `docs/reference/api.md`

Build it with:

```bash
cd ocr-lab
bun run docs:install
bun run docs:build
```

## Limits

- CPU only; 4B CPU inference is slow and memory-heavy.
- Quality on unlabeled pages is consensus-agreement, not accuracy.
- Table structure is a cell/row F1 proxy, not TEDS.
- One Bun process per SQLite database.
- The corpus scan is bounded; a capped scan is a sample, not a full index.
- No cloud OCR; no remote model endpoints by default.
