# Tank file index

A read-only index of `/mnt/tank` with metadata, extracted text, local
multilingual embeddings, Prometheus metrics, Grafana dashboards, an MCP server
for LLM agents, and a visualisation lab for the chunks and embeddings. The
stack runs as the Docker project `tank-index` under `/var/lib/projects`.

```text
/mnt/tank ──ro──► indexer ──/metrics──► Prometheus ──► Grafana :3000
                    │  │
                    │  └── FTS5 + sqlite-vec (index-data volume)
                    │
                    ├──/api/ai/*──► mcp (Streamable HTTP) ──► socat :9109
                    │                                          │
                    │                                          ▼
                    │                                  OpenCode / Claude
                    │
                    └── explorer :3010 ──► projector, clusters, chunks,
                        │                 retrieval comparison, traces
                        └── Datasette :3011 (SQL snapshot)
```

`myTankIndex` is enabled in `configuration.nix`. `nixos-rebuild switch`
installs the stack files, generates a Grafana password once and starts
`tank-index.service`.

## Enable

```nix
myTankIndex = {
  enable = true;
  tankPath = "/mnt/tank";
  port = 3000;          # Grafana, loopback only
  mcpPort = 9109;       # MCP, loopback only
  scanInterval = "12h";
  aiExtract = true;
  aiEmbed = true;
  aiOcr = true;         # slowest phase; disable to finish text/docs sooner
  aiOcrImages = true;
  aiSensitiveFilter = true;
  aiExcludeSensitive = true;
  aiExcludeGenerated = true;
  aiHardlinkDedupe = true;
  aiReport = true;
  aiMaxFileMB = 100;
  # Visualisation lab and generic SQL browser, both on loopback.
  explorerEnable = true;
  explorerPort = 3010;
  explorerSample = 12000;
  explorerRefreshHours = 24;
  datasetteEnable = true;
  datasettePort = 3011;
  watchdogEnable = true;      # restart unhealthy/stuck services
  watchdogInterval = "2min";
  watchdogCooldown = 600;
  # Optional: call OCR Lab for page OCR; Tesseract stays the fallback.
  # aiOcrProvider = "ocrlab";
  # aiOcrUrl = "http://ocr-lab:8790";
  # aiOcrEngine = "tesseract";
};
```

## What is indexed

The metadata pass records, for every directory entry:

- relative path, extension and first path component
- size, modification time, mode, UID, GID, inode, device and link count
- whether it is a directory or a symbolic link

The AI pass extracts searchable text and metadata from:

| Format | Extractor |
| --- | --- |
| Text, code, Markdown, JSON, YAML, config, logs | UTF-8/encoding detection, binary sniffing |
| HTML, XML, SVG | HTML text extraction |
| PDF | `pdftotext`; OCR for pages with little/no text |
| Images | EXIF + Tesseract OCR (`eng+deu`) |
| DOCX, XLSX/XLSM, PPTX | native document libraries |
| ODT, ODS, ODP, RTF | XML/RTF text extraction |
| EPUB | spine HTML text |
| EML, MBOX | headers, bodies, attachment names |
| ZIP, TAR, TGZ, TBZ2, TXZ, 7z | entry names + small text/HTML entries |
| Audio/video | `ffprobe` tags, duration, codecs, dimensions |
| SQLite | schema, table and column names |
| Unknown files | only if they look like text |

OCR is bounded to 25 pages per PDF and 40 megapixel images by default.
Archives are capped at 5,000 entries and 20 MiB of extracted text. Media files
are **not transcribed**; only metadata is indexed.

Content indexing excludes common credential containers by default:
`Credentials`, `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker`, keychains,
password/wallet directories, `id_rsa`, `id_ed25519`, `.env`, `.netrc` and
`.pgpass`. It also excludes generated trees by default: `.git`, `.svn`,
`node_modules`, `target`, `dist`, `build`, virtualenvs, caches and similar.
Metadata is still indexed for all of them. Set `AI_EXCLUDE_SENSITIVE=0`,
`AI_EXCLUDE_GENERATED=0`, or add specific prefixes with `AI_EXCLUDE_PATHS`.
Excluded content is purged from the AI tables when the queue is rebuilt.

A conservative content filter also skips documents containing private-key
blocks, password/API-key assignments, PIN/TAN patterns, seed phrases, IBAN/BIC
or card data. It is enabled by default (`AI_SENSITIVE_FILTER=1`) and purges
already-indexed matches once at startup. This is deliberately broader than the
path list: credential files appear in backups under many different names.
Disabling it is possible but exposes those documents to MCP clients.

`.zfs` is excluded at every level. Indexing snapshot trees would multiply the
file count by the number of retained snapshots and read the same data many
times. `lost+found` is also excluded, and `INDEX_EXCLUDE` adds more names.

## File type groups

Metrics, coverage views, the SQL report and dashboards group files into:

| Group | Examples |
| --- | --- |
| `images` | JPG, PNG, GIF, TIFF, WebP, HEIC, SVG, camera raw, PSD |
| `videos` | MP4, MKV, MOV, AVI, WebM, MPEG, transport streams in video folders |
| `music` | MP3, FLAC, M4A, AAC, OGG, Opus, WMA |
| `audio` | WAV, AIFF, CAF, MIDI, voice recordings, audiobooks |
| `code` | Python, JS/TS, Rust, Go, C/C++, Java, shell, Nix, SQL, HTML/CSS |
| `documents` | PDF, Office, ODF, EPUB, text, Markdown, email |
| `data` | JSON, YAML, TOML, CSV, XML, SQLite, Parquet, playlists |
| `archives` | ZIP, TAR, 7z, gzip, xz, packages |
| `executables` | EXE, DLL, SO, class/JAR, disk images (ISO/VMDK) |
| `other` | Fonts, 3D assets and anything not recognised |

Audio-like extensions are classified by folder context: an MP3 under
`.../Music/` is `music`, while one under `.../Audio/Sounds/`, `Recordings/`
or `Podcasts/` is `audio`. `.ts` defaults to `code` unless it lives in a
video folder, where it is treated as a transport stream. `Dockerfile`,
`Makefile`, `CMakeLists.txt` and similar extensionless names are `code`.

## Read-only guarantee

The compose file mounts the pool as:

```yaml
- "${TANK_PATH:-/mnt/tank}:/tank:ro"
```

Docker asks the kernel for a read-only bind mount, so the container cannot
write even as root. The indexer runs as root **inside the container** with
every capability dropped except `CAP_DAC_READ_SEARCH`, which is read/search
only and lets it traverse directories owned by any UID. Its root filesystem is
read-only and `no-new-privileges` is set. Its only writable path is the
`index-data` volume at `/data` (index DB and OCR scratch).

The MCP container has **no tank mount**. It only calls the indexer's read-only
HTTP API over the internal network. `tank_read` validates paths, rejects
traversal, refuses symlinks, and bounds reads.

Verify the mount on the host:

```bash
docker inspect tank-index-indexer-1 \
  --format '{{range .Mounts}}{{.Source}} -> {{.Destination}} rw={{.RW}}{{println}}{{end}}'
docker exec -i tank-index-indexer-1 \
  python3 -c "open('/tank/nope','w')"
# OSError: [Errno 30] Read-only file system: '/tank/nope'
```

## Scan and AI pipeline

- The first metadata scan starts when the index is empty. After a restart, a
  recent successful scan is reused: the next walk waits until `SCAN_INTERVAL`
  (default `12h`) has elapsed since the last finish. Failed or interrupted
  scans retry immediately, and `POST /api/scan` forces one now.
- Metadata rows are upserted in batches into SQLite in WAL mode, so `/metrics`
  keeps answering during a scan. Entries not seen by the walk are deleted at
  the end.
- After a metadata scan, changed files are queued in the `documents` table.
  The extractor works through the queue in this order: text/code, PDF/Office/
  email, archives, images, media, SQLite, unknown. Text search becomes useful
  before the slow OCR phase finishes.
- Generated trees and credential containers are marked `excluded` rather than
  deleted, so coverage remains explainable. Hard-linked inodes are extracted
  once; duplicate paths are marked `skipped` with the primary path in the error
  field.
- Extracted text is chunked into overlapping windows (1,200 chars, 200
  overlap, at most 500 chunks per file) and written to SQLite FTS5.
- The embedding worker runs behind extraction, using the local
  `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` model
  (384 dimensions). Vectors live in the `sqlite-vec` virtual table. Its queue
  is normally near zero because embedding is much faster than extraction; see
  [Reading the worker and queue panels](#reading-the-worker-and-queue-panels).
- A container restart or host reboot does not force a full rescan when the
  last one was recent. Extracted documents and vectors survive in the
  `index-data` volume.
- The first AI pass over 1.37M files can take hours to days, depending on how
  much text/PDF/OCR work is in the pool. Monitor **Tank → Tank AI index** in
  Grafana. Set `AI_OCR=0` if you want text, Office and PDF text layers without
  waiting for image/scan OCR.

## Metrics

Prometheus scrapes `indexer:9108/metrics` every 60 seconds. Metadata series
are documented in the previous version; the AI additions are:

| Metric | Meaning |
| --- | --- |
| `tank_index_documents_total{status}` | Documents by `pending`, `ok`, `skipped`, `error` |
| `tank_index_chunks_total` | Extracted text chunks |
| `tank_index_chunks_embedded` | Chunks with a vector |
| `tank_index_ai_extract_queue` | Documents with actionable extraction work (pending or retryable errors) |
| `tank_index_ai_errors_retryable` | Error documents that still have retries left |
| `tank_index_ai_errors_exhausted` | Error documents that exhausted `AI_MAX_ATTEMPTS` |
| `tank_index_ai_embed_queue` | Chunks waiting for embedding |
| `tank_index_ai_extract_running` | Instantaneous flag: 1 while a batch is being processed |
| `tank_index_ai_embed_running` | Instantaneous flag: 1 during a short embedding burst |
| `tank_index_ai_ocr_documents` | Documents that used OCR |
| `tank_index_ai_vector_store` | 1 when sqlite-vec is loaded |
| `tank_index_ai_model_info{model,dim}` | Embedding model metadata |
| `tank_index_ai_files_missing_document` | Metadata files without an AI document |
| `tank_index_ai_documents_ok_without_chunks` | Successful extractions that produced no chunks |
| `tank_index_ai_documents_orphaned` | AI documents whose files disappeared |
| `tank_index_ai_pending_bytes` / `tank_index_ai_pending_oldest_seconds` | Extraction backlog size and age |
| `tank_index_ai_files_by_top{top}` / `tank_index_ai_documents_by_top{top,state}` | Coverage by folder |
| `tank_index_files_by_category{category}` / `tank_index_bytes_by_category{category}` | Metadata coverage by file type group |
| `tank_index_ai_files_by_category` / `tank_index_ai_documents_by_category{state}` | AI coverage by file type group |
| `tank_index_ai_chunks_by_category` / `tank_index_ai_embedded_by_category` | Chunk and embedding density by file type |
| `tank_index_ai_pending_bytes_by_category` | Pending bytes by file type |
| `tank_index_ai_files_by_ext{ext}` / `tank_index_ai_documents_by_ext{ext,state}` | Coverage by extension |
| `tank_index_ai_chunks_by_top` / `tank_index_ai_embedded_by_top` | Chunk and embedding density by folder |
| `tank_index_ai_pending_bytes_by_top` / `_by_ext` | Where the remaining work is concentrated |
| `tank_index_ai_skipped_reason{reason}` | Dominant skip/exclusion/error reasons |
| `tank_index_ai_hardlink_paths` / `_bytes` | Potential duplicate work from hard links |
| `tank_index_ai_extracted_total` / `_skipped_total` / `_errors_total` / `_embedded_total` | Cumulative counters for `rate()` |

Existing metadata series such as `tank_index_files_total`,
`tank_index_bytes_total`, `tank_index_last_scan_duration_seconds` and
`tank_index_db_size_bytes` remain.

Dashboards:

- **Tank → Tank file index** — metadata counts, size, extension/directory
  distribution, age/size buckets, scan health.
- **Tank → Tank AI index** — the document funnel (tracked → extracted →
  indexed), status cards for excluded, skipped and failed documents, plus
  extraction/embedding queues, chunks, embedding progress, workers, OCR count
  and vector store. Tracked is every document row; extracted is successful
  extraction (`status=ok`); indexed is extracted documents with at least one
  chunk (`ok - ok-without-chunks`); excluded, skipped and failed are shown
  separately, never folded into extracted.
- **Tank → Tank AI stack** — one view across the whole stack: blackbox
  liveness probes for the indexer, explorer, MCP, Datasette, Grafana and
  Prometheus; probe latency; Prometheus scrape health and duration; indexer
  queues, chunks and throughput; explorer atlas/build/trace state.
- **Tank → Tank AI coverage** — coverage by folder, extension and file type,
  pending bytes/age, skip reasons, extraction/embedding rates, zero-chunk and
  orphan documents, hard-link duplication.
- **Tank → Tank AI SQL** — direct read-only SQL against the aggregate report
  database (folder/extension/file-type coverage, tuning candidates, largest
  pending files, skip reasons, hard-link candidates and scan history).

### Stack health probes

Prometheus scrapes two kinds of targets in the `tank-index` project:

- application metrics from the indexer (`/metrics`) and explorer (`/metrics`),
  plus Prometheus and Grafana's own `/metrics`;
- `blackbox-exporter` probes for endpoints that do not expose Prometheus
  metrics: the indexer, explorer, Grafana and Prometheus HTTP health routes,
  Datasette's root page, the MCP server and the loopback `socat` proxies.

The exporter only calls service names on the internal `backend` network. It
mounts no Docker socket, has no egress and runs with all capabilities dropped.
The probes feed `probe_success` and `probe_duration_seconds`; the **Tank AI
stack** dashboard combines them with `up`, queue, chunk, throughput and atlas
metrics. A red service tile means the endpoint did not answer with HTTP 200
(or a TCP connection failed), not that the host is down.

Datasette uses a slower probe module because its first request can take tens of
seconds while opening the 15 GB snapshot. That probe is expected to be slow
once after a snapshot refresh; it should settle to milliseconds afterwards.

The explorer exposes a small `/metrics` endpoint with atlas availability,
sample size, cluster count, build state, source chunk counts and stored trace
count. It deliberately avoids counting the live index on every scrape.

### Reading the worker and queue panels

The extractor and embedder are separate stages, and their queues count
different things:

| Panel / metric | Unit | Meaning |
| --- | --- | --- |
| `tank_index_ai_extract_queue` / **extract queue** | documents | Files still waiting to be parsed, OCR'd or probed for metadata |
| `tank_index_ai_embed_queue` / **embed queue** | chunks | Text chunks produced by extraction that do not yet have a vector |
| `tank_index_ai_extract_running` | 0/1 | Instantaneous: a document batch is being processed |
| `tank_index_ai_embed_running` | 0/1 | Instantaneous: an embedding burst is in progress |
| `tank_index_ai_embedded_total` | counter | Cumulative chunks embedded; use `rate()` for throughput |

A **high extract queue with an embed queue near zero is the normal steady
state**. Extraction is the slow stage: OCR, PDF rendering, Office parsing and
media probing take seconds per document, while the embedder drains each new
batch in a burst much shorter than Prometheus' 60-second scrape. The Workers
panel therefore usually reads **extractor running / embedder idle** even when
embedding is keeping up. Watch **AI work queues** and **Chunks and
embeddings**, or `rate(tank_index_ai_embedded_total[5m])`, for actual progress.

The reverse shape — a small extract queue with a persistently rising embed
queue — would mean the embedder is the bottleneck. A high extract queue that
does not decrease over hours, combined with stalled `ai_extracted_total`, points
at a stuck extractor or a single very slow file; check the per-file drill-down
and `docker logs tank-index-indexer-1`.

`extract_queue` deliberately excludes documents that have exhausted
`AI_MAX_ATTEMPTS` (default 3). Those are permanent failures until the document
is re-queued, so they would otherwise pin the queue above zero while both
workers are correctly idle. They are reported separately as
`tank_index_ai_errors_exhausted`; retryable errors are counted by
`tank_index_ai_errors_retryable`. A worker can therefore be idle with a
non-zero `documents.status='error'` count — that is finished work with errors,
not pending work.

Inspect the permanent failures with the coverage drill-down
(`GET /api/ai/coverage/files?state=error`) or directly:

```sql
SELECT error, COUNT(*) FROM documents
 WHERE status = 'error' AND attempts >= 3
 GROUP BY error ORDER BY COUNT(*) DESC;
```

Typical permanent cases are files with a `.db` extension that are not SQLite,
Firefox `mozporter` databases with an unavailable tokenizer, image
decompression bombs, non-zip Office lock files such as `~$document.docx`, and
files that disappeared between the metadata scan and extraction. They do not
block the rest of the index and do not need retries unless the underlying file
changes.

The gauges are deliberately instantaneous. If you need a historical view,
derive activity from the counters instead of the flags.

### Coverage views

The index DB contains read-only SQL views for ad-hoc analysis:

| View | Purpose |
| --- | --- |
| `ai_coverage` | One row per file with metadata, document status/chunks, category and embedded chunks |
| `ai_coverage_by_top` | Files, documents by state, chunks, OCR and pending bytes by first path component |
| `ai_coverage_by_category` | The same grouped by file type group |
| `ai_embedded_by_category` | Chunks and embedded chunks by file type group |
| `ai_coverage_by_ext` | The same grouped by extension |
| `ai_embedded_by_top` / `ai_embedded_by_ext` | Chunks and embedded chunks |
| `ai_skipped_reasons` | Skipped, excluded and error reasons with counts |
| `ai_hardlink_duplicates` | Inodes with multiple paths and their logical bytes |

```bash
docker exec -it tank-index-indexer-1 python3 - <<'PY'
import sqlite3
con = sqlite3.connect("file:/data/index.db?mode=ro", uri=True)
for row in con.execute("SELECT * FROM ai_coverage_by_top ORDER BY files DESC LIMIT 10"):
    print(row)
print("--- skipped reasons")
for row in con.execute("SELECT * FROM ai_skipped_reasons ORDER BY documents DESC"):
    print(row)
print("--- hardlink candidates")
for row in con.execute("SELECT * FROM ai_hardlink_duplicates ORDER BY bytes DESC LIMIT 10"):
    print(row)
PY
```

These views make it easy to spot folders with lots of pending bytes, files
that extracted to nothing, repeated hard-linked content, and the dominant skip
reasons before changing chunk sizes, OCR or exclusion rules.

### SQLite datasource and report database

The indexer writes `/report/report.db` every `AI_REPORT_INTERVAL` seconds
(default 300). It contains only aggregates and the top pending/problem rows —
never extracted file text. Grafana mounts that volume read-only and the
provisioned **Tank SQLite** datasource (`frser-sqlite-datasource`) exposes it
to the **Tank AI SQL** dashboard and to ad-hoc SQL panels.

Tables include `coverage_by_top`, `coverage_by_ext`, `coverage_by_category`,
`skip_reasons`, `pending_files`, `problem_files`, `hardlink_duplicates`,
`tuning`, `tuning_suggestions`, `scans`, `documents_state` and `meta`. This makes
per-file drill-down and arbitrary joins possible without giving Grafana access
to the full text index.

## Access

Grafana listens on loopback only:

```text
http://127.0.0.1:3000/
user: admin
password: sudo cat /var/lib/projects/tank-index/secrets/grafana_admin_password
```

### Single sign-on (Pocket ID)

On the live host Grafana is published at <https://grafana.intern.olimo.me/>
through the `olimo-me` Caddy ingress and configured with Pocket ID OIDC
(`myTankIndex.grafanaOidc`, issuer `https://id.intern.olimo.me`, callback
`https://grafana.intern.olimo.me/login/generic_oauth`, PKCE enabled,
`GF_AUTH_GENERIC_OAUTH_USE_PKCE=true`, JWKS validation, Pocket ID group
`admins` → Grafana Admin and other allowed groups → Viewer). Client ID/secret
files live under `/var/lib/projects/tank-index/secrets/` (`pocket_id_client_id`
and `pocket_id_client_secret`); the local admin password remains break-glass.
The existing admin user email/login is mapped to
`pocket-id.intern@olimo.me` for OIDC matching. See [`sso.md`](sso.md).

MCP also listens on loopback only:

```text
http://127.0.0.1:9109/mcp
```

The password is generated once and is never copied into the Nix store. The
file is mode 0644 inside a root-only 0700 directory because Docker Compose
preserves the host mode on file secrets and Grafana runs as UID 472; host users
still cannot traverse the directory.

From the Mac, forward both ports:

```bash
ssh -N -L 3000:127.0.0.1:3000 -L 3010:127.0.0.1:3010 \
  -L 3011:127.0.0.1:3011 -L 9109:127.0.0.1:9109 nixos@192.168.178.5
```

Then use `http://127.0.0.1:3000/`, `http://127.0.0.1:3010/`,
`http://127.0.0.1:3011/` and `http://127.0.0.1:9109/mcp`. For phone
or remote access, use Tailscale Serve rather than opening a firewall port.

Prometheus, the indexer, MCP, the explorer and Datasette are on the
`internal: true` network with no egress. Grafana, the MCP proxy, the explorer
proxy and the Datasette proxy are the only containers with an `edge`
attachment; all publish on `127.0.0.1` only.

## Visualisation and comparison views

The `explorer` profile adds a lab on <http://127.0.0.1:3010/> for the three
questions the search API cannot show: the shape of the embedding space, the
contents of the chunks, and why a query ranked what it did.

| Page | What it shows |
| --- | --- |
| `/` | Overview, build status and a “which view should I use?” chooser |
| `/projector` | PCA/UMAP/t-SNE 2D/3D sample, colouring, filtering, neighbours |
| `/clusters` | HDBSCAN clusters with c-TF-IDF terms and representatives |
| `/visualise` | Ten alternative views: word cloud, 3D network, treemap, sunburst, heatmap, Sankey, radial bars, density map, bubbles and violins |
| `/chunks` | Complete-index FTS5 browser with a per-document reader |
| `/retrieval` | BM25, vector distance and RRF fusion for one query |
| `/traces` | Stored queries with timings and all three rankings |
| `/export` | TensorFlow Projector TSVs, Nomic Atlas JSONL, CSV |

The `datasette` profile adds a generic SQL browser on
<http://127.0.0.1:3011/> over a consistent snapshot of the index. It supports
canned queries (chunk search, coverage, scan history) and arbitrary SELECTs,
which makes it the best escape hatch when no purpose-built view fits.

The atlas is a deterministic, folder-stratified sample (12,000 chunks by
default), rebuilt in the background when the index changes or every 24 hours.
The chunk browser and Datasette always cover the complete index. See
[`docs/index-explorer.md`](index-explorer.md) for the architecture, API,
roadmap and limitations.

Both services sit on the internal Docker network with no egress; only their
`socat` proxies publish `127.0.0.1` ports. The index database is mounted
read-only into the explorer, and the snapshot volume is read-only for Datasette.

## MCP tools

The MCP server exposes:

| Tool | Purpose |
| --- | --- |
| `tank_search` | Hybrid/text/semantic/metadata search; returns ranked snippets with paths |
| `tank_read` | Read extracted chunks for a file; falls back to read-only text for plain files |
| `tank_file_info` | Metadata plus extraction status for one path |
| `tank_list` | List direct children of a directory |
| `tank_status` | Extraction, chunk and embedding progress |
| `tank_coverage` | Coverage and indexing-quality rows by folder, extension or file type |
| `tank_coverage_files` | Per-file drill-down by state, size or queue age |
| `tank_tuning` | Data-driven chunk/OCR/exclusion recommendations |

Register it with OpenCode V2:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "tank-index": {
        "type": "remote",
        "url": "http://127.0.0.1:9109/mcp",
        "oauth": false,
        "codemode": false
      }
    }
  }
}
```

Then:

```bash
opencode mcp list
# tank-index  connected
```

Claude and other Streamable HTTP MCP clients use the same URL. The MCP server
has no authentication; keep it on loopback or behind Tailscale Serve/SSH.

## HTTP API

The indexer API is intentionally not published on the host. Query it from the
project network:

```bash
docker exec -i tank-index-indexer-1 python3 - <<'PY'
import json, urllib.request
for url in (
    "http://127.0.0.1:9108/healthz",
    "http://127.0.0.1:9108/api/ai/status",
    "http://127.0.0.1:9108/api/ai/search?q=Rechnung&mode=hybrid&limit=5",
    "http://127.0.0.1:9108/api/ai/file?path=docs/invoice.pdf",
):
    print(url)
    print(json.dumps(json.load(urllib.request.urlopen(url)), indent=2))
PY
```

| Endpoint | Purpose |
| --- | --- |
| `GET /metrics` | Prometheus metrics |
| `GET /healthz` | Liveness, scan and worker state |
| `GET /api/ai/status` | AI queue and chunk progress |
| `GET /api/ai/coverage?group=top\|ext\|category&limit=` | Coverage, quality and skip-reason rows for analysis |
| `GET /api/ai/coverage/files?state=&order=&limit=&offset=` | Per-file drill-down |
| `GET /api/ai/tuning` | Data-driven indexing recommendations |
| `GET /api/ai/search?q=&mode=&limit=&path=&ext=` | Hybrid, text, semantic or metadata search |
| `GET /api/ai/explain?q=&limit=&path=&ext=` | Text, semantic and fused rankings with raw BM25/distance scores |
| `GET /api/ai/file?path=&start=&count=` | Extracted chunks or raw text fallback |
| `GET /api/ai/file-info?path=` | Metadata and extraction status |
| `GET /api/ai/list?path=&limit=` | Direct directory children |
| `GET /api/search?q=` | Legacy path substring search |
| `GET /api/largest?limit=` | Largest regular files |
| `POST /api/scan` | Start a metadata scan now |

Search results use `/mnt/tank/...` host paths, never the container mount path.

## Operations

```bash
systemctl status tank-index
sudo journalctl -u tank-index -f       # install/build/start output
sudo project-logs tank-index indexer   # extractor/embedder/scan logs
sudo project-logs tank-index mcp       # MCP server log
sudo project-logs tank-index           # all services
sudo project-down tank-index
sudo project-up tank-index
```

Request a rescan without waiting:

```bash
docker exec -i tank-index-indexer-1 python3 -c \
  "import urllib.request; urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:9108/api/scan', method='POST'))"
```

The index and vectors live in `tank-index_index-data`. Prometheus keeps 90 days
or 2 GB in `tank-index_prometheus-data`; Grafana state is in
`tank-index_grafana-data`. `docker compose down` keeps the volumes;
`down -v` deletes them and forces a complete reindex.

## Health watchdog

`myTankIndex.watchdogEnable = true` installs a small root watchdog and a
systemd timer. It runs every two minutes, logs to the journal and to
`/var/log/tank-index-watchdog/watchdog.log`, and restarts a service only when
there is evidence that it is stuck:

- **Container missing or not running** — `docker compose up -d --no-deps` for
  that service.
- **Docker healthcheck `unhealthy` for three consecutive checks** — restart
  the service. The six-minute delay absorbs Datasette's slow first snapshot
  warm-up and transient indexer restarts.
- **Indexer has actionable pending documents but the extractor is idle for
  three checks** — restart the indexer.
- **Chunks are waiting for embeddings while the embedder is idle for six
  checks** — restart the indexer. The longer threshold accounts for the
  embedder's short bursts.
- **Explorer atlas build has been running for more than 45 minutes** — restart
  the explorer. The previous atlas keeps serving until the new one is ready.
- **Explorer has no atlas and no build running** — request a rebuild through
  `POST /api/rebuild`.

Restarts have a ten-minute cooldown per service to avoid a restart loop. Every
skip or action is logged with a timestamp. The watchdog deliberately does not
try to replace Prometheus: a red probe in Grafana does not directly trigger a
restart unless the container healthcheck also fails or one of the worker-stuck
rules matches.

```bash
systemctl status tank-index-watchdog.timer
journalctl -u tank-index-watchdog -n 100
tail -f /var/log/tank-index-watchdog/watchdog.log
```

Set `watchdogDryRun = true` to log what it would do without restarting
anything:

```nix
myTankIndex = {
  watchdogEnable = true;
  watchdogInterval = "2min";
  watchdogCooldown = 600;
  watchdogDryRun = false;
};
```

The watchdog runs as root because it calls the Docker socket and
`docker compose`, exactly like the stack's own systemd unit. It has no network
access of its own beyond the loopback HTTP calls and the Docker API; it does not
publish ports.

## Configuration

The NixOS options are in the example above. Compose also accepts:

| Variable | Default | Meaning |
| --- | --- | --- |
| `TANK_PATH` | `/mnt/tank` | Host path mounted read-only at `/tank` |
| `GRAFANA_PORT` | `3000` | Loopback port for Grafana |
| `MCP_PORT` | `9109` | Loopback port for the MCP proxy |
| `SCAN_INTERVAL` | `12h` | Metadata full-scan interval |
| `AI_ENABLE` | `1` | Master switch for the AI pass |
| `AI_EXTRACT` | `1` | Extract content and metadata |
| `AI_EMBED` | `1` | Build local embeddings |
| `AI_OCR` | `1` | Tesseract OCR for images/scanned PDFs |
| `AI_OCR_IMAGES` | `1` | OCR images as well as PDF pages |
| `AI_OCR_PROVIDER` | `tesseract` | `tesseract`, or `ocrlab` to call the local OCR Lab |
| `AI_OCR_URL` | `http://ocr-lab:8790` | OCR Lab endpoint for the opt-in provider |
| `AI_OCR_ENGINE` | `tesseract` | Engine id sent to OCR Lab |
| `AI_OCR_TOKEN` | — | Optional bearer token for OCR Lab |
| `AI_OCR_LAB_TIMEOUT` | `300` | Per-page HTTP timeout for OCR Lab |
| `AI_OCR_LAB_FALLBACK` | `1` | Fall back to Tesseract when OCR Lab is unreachable |
| `AI_SENSITIVE_FILTER` | `1` | Skip/purge credential-looking content (private keys, PIN/TAN, passwords, card data) |
| `AI_EXCLUDE_SENSITIVE` | `1` | Exclude credential containers by path |
| `AI_EXCLUDE_GENERATED` | `1` | Exclude `.git`, `node_modules`, build/dist/cache trees from content |
| `AI_HARDLINK_DEDUPE` | `1` | Extract one path per hard-linked inode |
| `AI_REPORT` / `AI_REPORT_INTERVAL` | `1` / `300` | Aggregate report database for the Grafana SQLite datasource |
| `AI_MODEL` | `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` | Embedding model (baked into the image) |
| `AI_MAX_FILE_BYTES` | `104857600` | Content extraction limit (media metadata and SQLite schemas still read) |
| `AI_CHUNK_CHARS` / `AI_CHUNK_OVERLAP` | `1200` / `200` | Chunk size and overlap |
| `AI_MAX_CHUNKS` | `500` | Chunks per file |
| `AI_OCR_LANGS` | `eng+deu` | Tesseract languages |
| `AI_OCR_MAX_PAGES` | `25` | OCR pages per PDF |
| `AI_EXCLUDE_NAMES` | — | Extra path segments excluded from content indexing |
| `AI_EXCLUDE_PATHS` | — | Extra relative prefixes excluded from content indexing |
| `AI_EXTRACT_BATCH` / `AI_EMBED_BATCH` | `8` / `32` | Queue batch sizes |
| `AI_EXTRACT_PAUSE` / `AI_EMBED_PAUSE` | `0` | Seconds between batches, to reduce load |
| `AI_COVERAGE_CACHE_SECONDS` | `300` | Cache for the heavier coverage joins |
| `INDEX_EXCLUDE` | — | Extra comma-separated names to skip |

The module copies `services/templates/tank-index` into
`/var/lib/projects/tank-index` on every start, so a rebuild updates the
dashboards, indexer and MCP code. The `secrets` directory is preserved.

## Performance and storage

- The embedding model is about 220 MB and is downloaded **at image build
  time** into `/models`. Runtime containers have no egress.
- The `index-data` volume grows with metadata, extracted text, FTS5 indexes and
  vectors. Expect several GB for a text-heavy 1.37M-file pool; OCR text and
  vectors can add tens of GB. The host root has ample free space.
- Extraction is single-threaded so the two spinning disks are not saturated.
  The embedder is a separate worker; both are visible in the AI dashboard.
- `sqlite-vec` is loaded per connection; if the extension cannot load, the
  index remains fully searchable via FTS5 and semantic mode is disabled.
- Changing the model or chunk settings queues a re-embed or re-extraction
  automatically. Changing extractor options such as OCR does not reset
  already-skipped documents; run a metadata rescan or delete the `documents`
  rows when you want a deliberate full retry.

## Tuning

Use **Tank AI SQL → Tuning candidates**, `GET /api/ai/tuning`, or the
`tank_tuning` MCP tool. It combines coverage, per-extension averages and skip
reasons into recommendations such as:

- image OCR text yield below 15% — consider `AI_OCR_IMAGES=0`;
- average chunks per document near `AI_MAX_CHUNKS` — increase chunk size or
  skip very large documents;
- successful documents with zero chunks — add an extractor or skip rule;
- a large pending queue dominated by generated trees — verify
  `AI_EXCLUDE_GENERATED=1`;
- high skip ratios for an extension — inspect `skip_reasons` and the per-file
  drill-down before changing global settings.

`tank_coverage_files` (or `/api/ai/coverage/files`) lists the largest or oldest
pending files, so the next exclusion or size limit is based on real paths
rather than guesswork.

## Limitations

- **Logical bytes.** `tank_index_bytes_total` sums `st_size`. Hard-linked files
  count once per path, and ZFS compression does not reduce the number.
- **No snapshot history.** `.zfs` is deliberately skipped.
- **No audio/video transcription.** Media metadata only; no Whisper.
- **Legacy Office.** `.doc` and `.xls` are not parsed; modern DOCX/XLSX/PPTX
  are.
- **Archives.** RAR is not supported, encrypted ZIP entries are skipped, and
  nested archives are not recursed.
- **OCR quality** depends on Tesseract and the language packs. German and
  English are installed by default.
- **Permission errors** are counted in `tank_index_last_scan_errors` and
  skipped; `CAP_DAC_READ_SEARCH` avoids most of them.
- **Single full metadata walk.** There is no inotify watcher. Changes appear
  after the next scan, or immediately after `POST /api/scan`.
- **Sensitive data.** Extracted text and vectors are stored in the index
  volume. Everything stays local; no file content is sent to a cloud service.
  The MCP endpoint is loopback-only, but an LLM client can read anything the
  index has extracted. Treat the index volume as sensitive as the pool.
  The Grafana SQLite datasource sees only the aggregate `report.db`, never the
  full text index.
