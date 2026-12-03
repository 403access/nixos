# Index Explorer and visualisation roadmap

The tank index already answers “which file contains this text?”. This service
answers the three neighbouring questions that a search box cannot show:

1. **What shape does the embedding space have?**
2. **What is actually in the index, chunk by chunk?**
3. **Why did this query retrieve what it did?**

There is no single tool that answers all three well, so the explorer bundles a
small set of deliberately different views over the same read-only index. The
overview page is a chooser: each card opens one comparison, and every view
shares the same build so switching costs nothing.

```text
/mnt/tank ──ro──► indexer ──► SQLite index (chunks, FTS5, sqlite-vec)
                                  │
                    ┌─────────────┴─────────────┐
                    ▼                           ▼
          explorer :3010                 datasette :3011
   ┌──────────────────────────┐        generic SQL browser
   │ projector  UMAP/t-SNE/PCA│        over a consistent snapshot
   │ clusters   HDBSCAN+c-TFIDF│
   │ visualise  10 data views  │
   │ chunks     full FTS browse│
   │ retrieval  text/vec/hybrid│
   │ traces     query log      │
   │ exports    TSV/JSONL/CSV  │
   └──────────────────────────┘
```

Everything is loopback-only. The explorer sits on the internal Docker network
with no egress; a `socat` proxy publishes `127.0.0.1:3010`. Datasette is on the
same internal network behind `127.0.0.1:3011`.

## Quick start

`myTankIndex` enables both views by default:

```nix
myTankIndex = {
  enable = true;
  explorerEnable = true;      # http://127.0.0.1:3010
  explorerPort = 3010;
  explorerSample = 12000;     # embedded chunks in the atlas
  explorerRefreshHours = 24;  # automatic rebuild interval
  datasetteEnable = true;     # http://127.0.0.1:3011
  datasettePort = 3011;
};
```

After `nixos-rebuild switch`, open <http://127.0.0.1:3010/>. From another
machine, forward both loopback ports:

```bash
ssh -N -L 3010:127.0.0.1:3010 -L 3011:127.0.0.1:3011 nixos@192.168.178.5
```

The first atlas build starts automatically. It is a background job: the chunk
browser works immediately, while the projector and clusters appear when the
build finishes. Datasette starts once the build has written its first snapshot.
The overview page shows progress and the current sample size.

## What each view is for

| View | Answers | Scope | Strength | Limitation |
| --- | --- | --- | --- | --- |
| **Projector** (`/projector`) | Do embeddings form groups? Which folders dominate? | Sampled chunks | PCA/UMAP/t-SNE in 2D/3D, search, colouring, nearest neighbours | A projection distorts distances; it is a map, not a measurement |
| **Clusters** (`/clusters`) | What are the groups about? | Sampled chunks | HDBSCAN groups with c-TF-IDF terms and representative chunks | Noise points are not assigned; topic labels are bag-of-words, not prose |
| **Visualise** (`/visualise`) | What words, folders, flows and confidence levels make up the sample? | Sampled chunks | Ten alternative views: word cloud, 3D network, treemap, sunburst, heatmap, Sankey, radial bars, density map, bubble chart, violins | Still a sample; each view is an aggregate, not the raw rows |
| **Chunk browser** (`/chunks`) | What exactly is indexed? | Complete index | FTS5 search, folder/extension filters, per-document chunk reader | No ad-hoc SQL and no charts |
| **Datasette** (`:3011`) | Any table, any SELECT, facets, exports | Complete index snapshot | Off-the-shelf SQL UI, canned queries, CSV/JSON export | Point-in-time snapshot; Datasette ships sqlite-vec so it opens the vector table too, but use `chunks.embedded` for coverage |
| **Retrieval lab** (`/retrieval`) | Why did this query return this? | Complete index | BM25, vector distance and RRF fusion side by side with raw scores | Runs one query at a time; no automatic evaluation set yet |
| **Traces** (`/traces`) | What changed since last time? | Stored queries | Every comparison logged with timings and all three rankings | A local substitute for Langfuse/Phoenix, not an OTLP backend |
| **Exports** (`/export`) | I want my own tool | Sampled chunks | TensorFlow Projector TSVs, Nomic Atlas JSONL, CSV | Deliberately only the sample, not the full index |

### Choosing quickly

- Start at **Projector → UMAP 2D**, colour by `top`, then by `cluster`.
- If a blob looks interesting, open **Clusters** and read its terms.
- If the scatter feels too abstract, open **Visualise** and read the same sample
  as words, folders, flows or a confidence distribution.
- If a chunk looks wrong, open **Chunk browser** and read the whole document.
- If search feels wrong, open **Retrieval lab** and compare the three columns.
- If a query used to work, open **Traces** and replay it.
- If none of these fit, **Datasette** is the generic escape hatch and
  **Exports** moves the sample into TensorFlow Projector or Nomic Atlas.

### The ten visualisation variants

`/visualise` is one page with a variant rail and one shared filter bar. It calls
a single aggregate endpoint, so switching views does not re-read the atlas and
changing a filter redraws all ten views together.

| Variant | Encodes | Useful for |
| --- | --- | --- |
| Word cloud | c-TF-IDF term weight, coloured by dominant cluster | The vocabulary of the sample; click a word to filter |
| 3D network | Cluster nodes, top-2 centroid cosine edges, node size = chunks | Seeing which topics are neighbours in embedding space |
| Treemap | Folder → category → cluster rectangles | Which folder dominates, and what it contains |
| Sunburst | Folder → category rings | A compact share-of-corpus alternative to the treemap |
| Heatmap | Cluster × top folder counts | Folder/topic combinations that co-occur |
| Sankey | Category → extension → cluster flows | How file types feed topics |
| Radial bars | Cluster size around a circle | Scanning many topics without a long ranked list |
| Density map | Binned 2D projection | Where points pile up without overplotting |
| Bubble chart | Folder chunks, average length, confidence | Multivariate folder comparison |
| Violin | Per-cluster membership probability | Crisp vs fuzzy topics |

Noise is excluded from the word cloud (its keywords are outliers rather than a
topic). The network uses the 3D projection when available and falls back to a
spectral graph layout, so it still has depth on a PCA-2D-only atlas.

The views are clickable: a word cloud term searches for that term; treemap,
sunburst and heatmap cells filter the sample by folder/category; Sankey nodes
filter by category or extension; cluster nodes, radial bars and violins open a
cluster panel with terms and a representative chunk.

## How the atlas is built

The chunk browser normally reads the live index. If the indexer is restarting
and its WAL sidecar file is briefly absent, the explorer falls back to the most
recent snapshot instead of returning an error; the atlas build itself waits for
the live database and retries in the background.

The atlas is a materialised sample, not a live view:

1. Count embedded chunks per top-level folder.
2. Allocate a proportional sample with a floor of 12 chunks per folder, so a
   small folder is not erased by a huge one.
3. Select chunks deterministically with an `id` hash; the same index produces
   the same sample.
4. Read text from `chunks_fts` and vectors from `chunk_vectors` through
   `sqlite-vec`.
5. Cluster the normalised vectors with HDBSCAN. If HDBSCAN finds fewer than two
   groups, fall back to KMeans with a bounded `k`.
6. Label clusters with c-TF-IDF over the sampled chunk text.
7. Project with PCA (always), UMAP 2D/3D, and t-SNE 2D on a capped subset.
8. Write `atlas.db` atomically, then write a consistent SQLite backup of the
   full index to `snapshot/index.db` for Datasette. The explorer tries to
   drop `chunk_vectors` to save space; when sqlite-vec cannot drop the large
   virtual table, Datasette's bundled sqlite-vec keeps the snapshot openable
   either way. `chunks.embedded`, text and all metadata remain.

`atlas.db` contains `points` (text, metadata, vector), `coords` (one row per
method and point), `clusters` (size, terms, representative chunk) and `meta`.
The browser never recomputes a projection; it only reads this file.

### Sampling and cost

The default sample is 12,000 chunks. On a CPU-only host, a full build with PCA,
UMAP and t-SNE is typically a few minutes; t-SNE is the slow part and is capped
at `EXPLORER_TSNE_MAX` (default 8,000) points. UMAP and PCA cover the whole
sample. Indicative memory use for 12k × 384 floats is modest (tens of MB for
the matrix, more for t-SNE's pairwise work).

Raise the sample when you want finer structure and do not mind a longer build.
Lower it to 2,000–4,000 for a quick look. The complete index remains available
in the chunk browser and Datasette at any sample size.

### Automatic refresh

The explorer rebuilds when the atlas does not exist or
`EXPLORER_REFRESH_HOURS` has elapsed. The live index is written continuously,
so its modification time is intentionally not used as a trigger; use the
**Rebuild atlas** button or the API after a large indexing run.

Set `explorerRefreshHours = 0` to disable automatic rebuilds and use the
**Rebuild atlas** button. A rebuild never blocks the current views; the new
`atlas.db` replaces the old one atomically. Datasette notices when the snapshot
file is replaced and exits so Compose can restart it against the new copy; it
keeps serving the previous snapshot in the meantime.

## Operations

```bash
# status, logs and ports
sudo systemctl status tank-index
sudo project-logs tank-index
curl -s http://127.0.0.1:3010/api/status | jq '{index, atlas, build}'

# force a rebuild with a larger sample or fewer projections
curl -X POST 'http://127.0.0.1:3010/api/rebuild?sample=20000&methods=umap,pca'

# inspect the compose profiles without starting anything
cd /var/lib/projects/tank-index
docker compose --profile explorer --profile datasette config
```

The stack files are copied from the repository on every start, so edit
`services/templates/tank-index/` and run `nixos-rebuild switch` rather than
editing files under `/var/lib/projects`.

### Volumes

| Volume | Contents |
| --- | --- |
| `index-data` | Live index database; mounted read-only into the explorer |
| `explorer-data` | `atlas.db`, `traces.db`, build state and `snapshot/index.db` |
| `report-data` | Aggregate report database for Grafana |

The snapshot is a full copy of the chunk text and metadata; the vector table
is dropped when possible. Budget disk space accordingly; if that is unwanted, set
`datasetteEnable = false` and keep the explorer only.
Deleting `explorer-data` removes the atlas, traces and snapshot; the next start
rebuilds the atlas.

### Security and privacy

- The index mount is `:ro`. The explorer additionally opens SQLite with
  `mode=ro` and `PRAGMA query_only=ON`.
- The explorer has no egress: it is attached only to the internal `backend`
  network. The published port is a `socat` proxy on `edge`.
- Datasette reads only the snapshot volume, also read-only.
- Both ports bind `127.0.0.1`; nothing is exposed to the LAN or tailnet by this
  module.
- The sample and traces contain extracted document text. Treat
  `explorer-data` with the same care as the index database.
- There is no authentication in front of the views. If you expose them through
  a reverse proxy, add authentication there.

## HTTP API

The explorer API is intentionally small and read-only except for rebuild and
trace logging.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/metrics` | Prometheus metrics for atlas/build/trace state |
| `GET` | `/api/status` | Index counts, atlas metadata, build state |
| `POST` | `/api/rebuild?sample=&methods=` | Start a background rebuild |
| `GET` | `/api/atlas/points?method=&top=&category=&ext=&cluster=&q=` | Projected points and metadata |
| `GET` | `/api/atlas/chunk?id=` | Full sampled chunk |
| `GET` | `/api/atlas/neighbors?id=&limit=` | Cosine neighbours inside the sample |
| `GET` | `/api/atlas/filters` | Folders, categories and extensions in the sample |
| `GET` | `/api/atlas/visualise?method=&top=&category=&ext=&q=` | Aggregates for the ten `/visualise` variants |
| `GET` | `/api/clusters` | Cluster sizes, terms and representatives |
| `GET` | `/api/index/filters` | Folders and extensions in the full index |
| `GET` | `/api/chunks?q=&top=&ext=&embedded=&limit=&offset=` | FTS5 chunk search over the full index |
| `GET` | `/api/chunks/document?path=` | All chunks of one document |
| `GET` | `/api/retrieval?q=&limit=` | Text, semantic and hybrid rankings |
| `GET` | `/api/traces?q=&limit=` | Stored query traces |
| `GET` | `/api/traces/{id}` | One stored trace |
| `GET` | `/export/projector.tsv` | Vectors for TensorFlow Embedding Projector |
| `GET` | `/export/projector-metadata.tsv` | Metadata for TensorFlow Embedding Projector |
| `GET` | `/export/atlas.jsonl` | Text+metadata JSONL for Nomic Atlas |
| `GET` | `/export/chunks.csv` | Coordinates and metadata as CSV |

Prometheus scrapes the explorer's `/metrics` endpoint and blackbox probes its
`/healthz`; both feed the **Tank AI stack** dashboard in Grafana.

The retrieval view uses the indexer's `GET /api/ai/explain?q=` endpoint. It is
the same fusion code as `/api/ai/search`, but returns the three rankings and
raw scores instead of only the fused list. If the explorer talks to an older
indexer without that endpoint, it falls back to three `/api/ai/search` calls;
raw BM25 and distance values are then unavailable.

## Implementation map

| Concern | Where |
| --- | --- |
| Sampling, projections, clustering, atlas artifact, snapshot | `services/templates/tank-index/explorer/atlas.py` |
| HTTP routes, build supervisor, chunk browser, exports | `services/templates/tank-index/explorer/server.py` |
| Indexer retrieval client (with old-indexer fallback) | `services/templates/tank-index/explorer/retrieval.py` |
| Trace log and build state | `services/templates/tank-index/explorer/store.py` |
| UI pages, Plotly and shared helpers | `services/templates/tank-index/explorer/static/` |
| Compose services, profiles and loopback proxies | `services/templates/tank-index/compose.yaml` |
| Blackbox probes for stack health | `services/templates/tank-index/blackbox/` |
| Stack health dashboard | `services/templates/tank-index/grafana/dashboards/tank-stack.json` |
| Datasette image and canned queries | `services/templates/tank-index/datasette/` |
| Raw retrieval rankings for the lab | `indexer/ai_search.py` (`explain`) and `indexer/app.py` (`/api/ai/explain`) |
| NixOS options and ports | `tank-index.nix` |
| Tests | `services/templates/tank-index/explorer/tests/test_explorer.py` |

## Roadmap

The current implementation is phase 0. The later phases are deliberately
listed with the evidence they would add, not as vague wishes.

### Phase 0 — implemented

- Deterministic, folder-stratified sample of embedded chunks.
- PCA 2D/3D, UMAP 2D/3D, t-SNE 2D.
- HDBSCAN clusters, c-TF-IDF labels, representative chunks.
- 2D/3D Plotly projector with colouring, filtering, search and cosine
  neighbours inside the sample.
- Ten alternative aggregate views on `/visualise`: word cloud, 3D cluster
  network, treemap, sunburst, heatmap, Sankey, radial bars, density map, bubble
  chart and confidence violins, all sharing one filter bar.
- Complete-index chunk browser with FTS5 and document reader.
- Retrieval lab: text, vector and hybrid rankings with BM25, distance, RRF
  contributions, latency and overlap.
- Query trace log with replay.
- Datasette over a consistent full-index text/metadata snapshot.
- TensorFlow Projector, Nomic Atlas and CSV exports.
- Automatic rebuild, build progress, health endpoint, unit/API tests.

### Phase 1 — deeper inspection

- **Point → document deep links everywhere.** The projector and clusters
  already open the document reader; add stable URLs so a view can be shared or
  bookmarked.
- **Saved views.** Persist the method, colouring, filters and selected point in
  the URL and in a small `views` table.
- **Build diff.** Compare two atlas builds: new/dropped chunks, moved points,
  changed clusters, and a drift score per folder. Useful after changing the
  embedding model or chunk size.
- **Query by example.** Use a sampled chunk as the query vector and show its
  nearest neighbours from the complete vector table, not only the sample.
- **Evaluation sets.** Store a small set of queries with expected paths and
  report precision@k and recall@k for the three modes in the trace view.
- **Filter-aware retrieval comparison.** The indexer already accepts `path` and
  `ext`; expose them in the retrieval lab so “why is this folder missing?” can
  be answered directly.

### Phase 2 — external tool integration

- **OTLP export for traces.** Emit OpenTelemetry spans so the same queries can
  be viewed in Arize Phoenix or Langfuse when a full trace backend is wanted.
  The local trace log remains the zero-dependency default.
- **Live Nomic Atlas upload.** The JSONL export is ready; add an optional
  upload button when an API key is configured.
- **Approximate nearest neighbours over the full index.** A sampled atlas is
  honest but not complete. An HNSW index or an exhaustive sqlite-vec query
  would answer “nearest to this chunk” across every embedded chunk. Keep the
  sample for the map; use the full table for the neighbours.
- **BERTopic parity.** The current implementation is a small, dependency-light
  version of the same idea. A BERTopic profile could add UMAP+HDBSCAN
  parameters, topic diversity and hierarchical topics, at the cost of a much
  larger image.
- **Grafana embedding dashboard.** Add coverage and cluster-size panels to the
  existing Grafana instance for operators who prefer dashboards over a lab.

### Phase 3 — research questions

- Cross-modal views: OCR text versus images versus PDFs; do scans cluster
  separately from digital documents?
- Temporal drift: which topics enter and leave the index over successive scans?
- Chunking A/B: build two atlases with different window/overlap settings and
  compare cluster coherence and retrieval overlap.
- Multilingual topic quality: the model is multilingual, so c-TF-IDF should be
  checked per language before trusting a label.
- Full-space rendering: WebGL point tiling or server-side density tiles if a
  sample ever stops being enough for the geometry view.

## Why the alternatives are not bundled

| Tool | Why not the default | How to use it here |
| --- | --- | --- |
| **TensorFlow Embedding Projector** | Hosted page, no access to the live index | Download the TSV pair from `/export` |
| **Nomic Atlas** | Hosted/API-key workflow, uploads document text | Download `atlas.jsonl` |
| **Langfuse / Arize Phoenix** | Full observability stacks with their own storage and UI | Local traces until the OTLP exporter lands; the payloads are already structured |
| **Qdrant / Weaviate / Chroma UIs** | The index uses SQLite + sqlite-vec, not a vector server | Datasette and the chunk browser cover the same rows |
| **Grafana** | Excellent for metrics and coverage, not for embedding geometry | Existing tank-index dashboards stay authoritative for counts |

## Limitations

- The map is a projection. UMAP and t-SNE preserve neighbourhoods, not
  distances; do not read cluster spacing as semantic distance.
- The atlas is a sample. A rare folder may be underrepresented despite the
  floor; use the chunk browser or Datasette for completeness.
- HDBSCAN marks outliers as noise (`-1`). That is information, not failure.
- c-TF-IDF labels are keywords. They are useful for navigation, not for
  publication.
- The chunk browser reads the live index while the indexer writes. SQLite WAL
  gives readers a consistent view, but a document may be mid-reindex during a
  scan.
- Semantic retrieval is an exhaustive `sqlite-vec` scan. On the full tank
  index (3.4M chunks × 384 dimensions) one query can take tens of seconds on
  CPU; BM25 text search is milliseconds and the hybrid column waits for both.
  That is a property of the current vector table, not of the lab.
- Traces store query text and snippets. They are local, but still sensitive.

## Tests

```bash
PYTHONPATH=services/templates/tank-index/indexer:services/templates/tank-index/explorer \
  python -m unittest discover \
  -s services/templates/tank-index/explorer/tests -v
```

The suite builds a tiny index (SQLite + sqlite-vec), checks sampling,
projections, clustering, neighbors, chunk queries, retrieval fusion, traces and
all exports. It deliberately does not call the 384-dimensional production model.
