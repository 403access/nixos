#!/usr/bin/env python3
"""Index Explorer: browser and lab for the tank-index chunks and embeddings.

One process serves several deliberately different views:

  /            overview and build controls
  /projector   UMAP/t-SNE/PCA scatter plot with search and neighbours
  /clusters    HDBSCAN clusters with c-TF-IDF terms
  /visualise   ten alternative views over the same sample
  /chunks      purpose-built browser over the complete index
  /retrieval   one query through FTS, vector search and RRF fusion
  /traces      every query logged with raw scores and timings

The generic SQL browser (Datasette) and the external exports are linked from
the overview.  Everything binds to one loopback port and the pool/index is
only ever read.
"""

from __future__ import annotations

import csv
import io
import json
import os
import sqlite3
import threading
import time
from contextlib import asynccontextmanager
from typing import Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

import atlas
import retrieval
import store

INDEX_DB = os.environ.get("INDEX_DB", "/index/index.db")
ATLAS_DB = os.environ.get("ATLAS_DB", "/data/atlas.db")
TRACES_DB = os.environ.get("TRACES_DB", "/data/traces.db")
SNAPSHOT_DB = os.environ.get("SNAPSHOT_DB", "/data/snapshot/index.db")
STATE_FILE = os.environ.get("BUILD_STATE", "/data/build-state.json")
INDEXER_URL = os.environ.get("INDEXER_URL", "http://indexer:9108")
DATASETTE_URL = os.environ.get("DATASETTE_URL", "http://127.0.0.1:3011/")
SAMPLE = int(os.environ.get("EXPLORER_SAMPLE", "12000"))
TSNE_MAX = int(os.environ.get("EXPLORER_TSNE_MAX", "8000"))
REFRESH_HOURS = float(os.environ.get("EXPLORER_REFRESH_HOURS", "24"))
AUTO_BUILD = os.environ.get("EXPLORER_AUTO_BUILD", "1").strip().lower() in {
    "1", "true", "yes", "on",
}
DEFAULT_METHODS = ["pca", "umap", "tsne"]

STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")

_build_lock = threading.Lock()
_filters_cache: dict = {"at": 0.0, "data": None}


def _open_readonly(path: str) -> sqlite3.Connection:
    con = sqlite3.connect(
        "file:%s?mode=ro" % path.replace("?", "%3f"),
        uri=True,
        timeout=30,
    )
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA query_only = ON")
    con.execute("PRAGMA busy_timeout = 30000")
    return con


def _connect_index() -> sqlite3.Connection:
    if not os.path.exists(INDEX_DB):
        raise FileNotFoundError(INDEX_DB)
    return _open_readonly(INDEX_DB)


def _connect_chunks() -> sqlite3.Connection:
    """Live index if readable, otherwise the last snapshot.

    A WAL database on a read-only mount cannot be opened after the indexer
    removes its -shm file (for example during a restart).  Falling back to the
    snapshot keeps the chunk browser useful instead of returning 503 until the
    indexer comes back.
    """
    try:
        con = _connect_index()
        con.execute("SELECT 1 FROM chunks LIMIT 1").fetchone()
        return con
    except (FileNotFoundError, sqlite3.Error):
        if os.path.exists(SNAPSHOT_DB):
            con = _open_readonly(SNAPSHOT_DB)
            con.execute("SELECT 1 FROM chunks LIMIT 1").fetchone()
            return con
        raise


# ---------------------------------------------------------------------------
# Build state


def _read_state() -> dict:
    state = store.read_state(STATE_FILE)
    state.setdefault("running", False)
    state.setdefault("status", "idle")
    state.setdefault("fraction", 0.0)
    state.setdefault("message", "")
    state.setdefault("error", None)
    return state


def _write_state(state: dict) -> None:
    try:
        store.write_state(STATE_FILE, state)
    except OSError:
        pass


def _update_state(**values) -> dict:
    state = _read_state()
    state.update(values)
    _write_state(state)
    return state


def _build_worker(sample: int, methods: list[str]) -> None:
    _update_state(
        running=True,
        status="building",
        fraction=0.0,
        message="starting build",
        error=None,
        started_at=time.time(),
        finished_at=None,
    )

    # The indexer and explorer start together.  The database appears as soon
    # as the indexer creates it, but may be a few seconds behind this process.
    deadline = time.time() + 900
    while not os.path.exists(INDEX_DB):
        if time.time() > deadline:
            _update_state(
                running=False,
                status="error",
                message="build failed",
                finished_at=time.time(),
                error="index database did not appear at %s" % INDEX_DB,
            )
            return
        _update_state(message="waiting for the index database")
        time.sleep(5)

    def progress(fraction: float, message: str) -> None:
        _update_state(
            running=True,
            status="building",
            fraction=round(float(fraction), 4),
            message=message,
        )

    try:
        meta = atlas.build_atlas(
            INDEX_DB,
            ATLAS_DB,
            sample=sample,
            methods=methods,
            snapshot_db=SNAPSHOT_DB,
            tsne_max=TSNE_MAX,
            progress=progress,
        )
        _update_state(
            running=False,
            status="ok",
            fraction=1.0,
            message="built %d sampled chunks" % meta["sample"],
            finished_at=time.time(),
            error=None,
            meta=meta,
        )
    except Exception as exc:  # noqa: BLE001 - shown to the operator
        _update_state(
            running=False,
            status="error",
            message="build failed",
            finished_at=time.time(),
            error=str(exc),
        )


def start_build(
    sample: Optional[int] = None, methods: Optional[list[str]] = None
) -> dict:
    current = _read_state()
    if current.get("running"):
        return current
    selected = [method for method in (methods or DEFAULT_METHODS)
                if method in atlas.SUPPORTED_METHODS]
    if not selected:
        selected = list(DEFAULT_METHODS)
    sample = int(sample or SAMPLE)
    with _build_lock:
        current = _read_state()
        if current.get("running"):
            return current
        _update_state(
            running=True,
            status="building",
            fraction=0.0,
            message="queued",
            error=None,
            started_at=time.time(),
            sample=sample,
            methods=selected,
        )
        thread = threading.Thread(
            target=_build_worker,
            args=(sample, selected),
            name="atlas-build",
            daemon=True,
        )
        thread.start()
    return _read_state()


def _needs_build() -> bool:
    state = atlas.atlas_status(ATLAS_DB)
    if not state["available"]:
        return True
    if REFRESH_HOURS <= 0:
        return False
    built = float(state.get("built_at") or 0)
    # The live index is written continuously, so its mtime is not a useful
    # trigger; a restart would otherwise rebuild the atlas every few minutes.
    # Use the explicit refresh interval, or the Rebuild button/API.
    return time.time() - built > REFRESH_HOURS * 3600


def _auto_build_loop() -> None:
    """Retry a failed or missing atlas without requiring a container restart."""
    while True:
        time.sleep(300)
        if not AUTO_BUILD or _read_state().get("running"):
            continue
        try:
            if _needs_build():
                start_build()
        except Exception:  # noqa: BLE001 - keep the supervisor alive
            continue


@asynccontextmanager
async def lifespan(_app: FastAPI):
    os.makedirs(os.path.dirname(ATLAS_DB) or ".", exist_ok=True)
    store.init_traces(TRACES_DB)
    state = _read_state()
    if state.get("running"):
        # A previous process died mid-build; allow a fresh attempt.
        _update_state(running=False, status="error", error="build interrupted")
    if AUTO_BUILD:
        threading.Thread(
            target=_auto_build_loop, name="atlas-supervisor", daemon=True
        ).start()
        if _needs_build():
            start_build()
    yield


app = FastAPI(
    title="Tank Index Explorer",
    docs_url=None,
    redoc_url=None,
    lifespan=lifespan,
)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


# ---------------------------------------------------------------------------
# HTML shell


NAV = [
    ("/", "Overview"),
    ("/projector", "Projector"),
    ("/clusters", "Clusters"),
    ("/visualise", "Visualise"),
    ("/chunks", "Chunks"),
    ("/retrieval", "Retrieval"),
    ("/traces", "Traces"),
    ("/export", "Exports"),
]


def page(path: str, title: str, body: str, script: str, plot: bool = False) -> HTMLResponse:
    links = "".join(
        '<a href="%s" class="%s">%s</a>'
        % (href, "active" if href == path else "", label)
        for href, label in NAV
    )
    plot_script = (
        '<script src="/static/plotly.min.js" defer></script>' if plot else ""
    )
    html = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>%(title)s · Tank Index Explorer</title>
  <link rel="stylesheet" href="/static/app.css">
</head>
<body>
  <header class="topbar">
    <a class="brand" href="/">
      <span class="brand-mark">◈</span>
      <span>Index Explorer</span>
    </a>
    <nav>%(links)s</nav>
    <span id="status-pill" class="pill">loading…</span>
  </header>
  <main>%(body)s</main>
  <footer>
    <span>tank-index · read-only index · loopback only</span>
    <a href="/healthz">health</a>
  </footer>
  <div id="modal" class="modal hidden" role="dialog" aria-modal="true">
    <div class="modal-card">
      <button class="modal-close" id="modal-close" aria-label="Close">×</button>
      <div id="modal-body"></div>
    </div>
  </div>
  <script src="/static/common.js" defer></script>
  %(plot)s
  <script src="/static/%(script)s" defer></script>
</body>
</html>""" % {
        "title": title,
        "links": links,
        "body": body,
        "plot": plot_script,
        "script": script,
    }
    return HTMLResponse(html)


OVERVIEW_BODY = """
<section class="hero">
  <p class="eyebrow">Tank index · visualisation lab</p>
  <h1>See what the index actually contains.</h1>
  <p class="lede">
    Three questions need three different views: what the embedding space looks
    like, which chunks are in the index, and why a query retrieved what it did.
    Every view below runs against the same read-only index, so you can compare
    them without re-indexing anything.
  </p>
  <div id="build-banner" class="banner hidden"></div>
</section>

<section class="stats">
  <div class="stat"><span class="stat-label">chunks</span><strong id="stat-chunks">–</strong><small id="stat-chunks-sub"></small></div>
  <div class="stat"><span class="stat-label">embedded</span><strong id="stat-embedded">–</strong><small id="stat-embedded-sub"></small></div>
  <div class="stat"><span class="stat-label">atlas sample</span><strong id="stat-sample">–</strong><small id="stat-sample-sub"></small></div>
  <div class="stat"><span class="stat-label">clusters</span><strong id="stat-clusters">–</strong><small id="stat-clusters-sub"></small></div>
  <div class="stat wide"><span class="stat-label">model</span><strong id="stat-model">–</strong><small id="stat-model-sub"></small></div>
</section>

<section class="cards">
  <a class="card accent" href="/projector">
    <span class="card-kicker">embedding geometry</span>
    <h2>Projector</h2>
    <p>UMAP, t-SNE and PCA in 2D or 3D. Colour by folder, extension, category or cluster; filter by text; click a point and inspect its nearest neighbours.</p>
    <span class="card-link">compare projections →</span>
  </a>
  <a class="card" href="/clusters">
    <span class="card-kicker">embedding geometry</span>
    <h2>Clusters</h2>
    <p>HDBSCAN groups with c-TF-IDF labels and representative chunks. This is the BERTopic-style view: themes first, points second.</p>
    <span class="card-link">read the topics →</span>
  </a>
  <a class="card accent" href="/visualise">
    <span class="card-kicker">many ways to see</span>
    <h2>Visualise</h2>
    <p>Ten alternatives to the scatter plot: word cloud, 3D cluster network, treemap, sunburst, heatmap, Sankey, radial bars, density map, bubble chart and confidence violins.</p>
    <span class="card-link">open the gallery →</span>
  </a>
  <a class="card" href="/chunks">
    <span class="card-kicker">chunks &amp; documents</span>
    <h2>Chunk browser</h2>
    <p>Purpose-built table over the complete index: full-text search, folder/extension filters, pagination and a per-document chunk reader.</p>
    <span class="card-link">browse chunks →</span>
  </a>
  <a class="card" href="DATASETTE_URL" target="_blank" rel="noreferrer">
    <span class="card-kicker">chunks &amp; documents</span>
    <h2>Datasette</h2>
    <p>The off-the-shelf option. Generic SQL browsing, facets and canned queries over a consistent snapshot of the whole index.</p>
    <span class="card-link">open Datasette ↗</span>
  </a>
  <a class="card accent" href="/retrieval">
    <span class="card-kicker">retrieval behaviour</span>
    <h2>Retrieval lab</h2>
    <p>One query, three strategies side by side: BM25 text search, vector distance and reciprocal-rank fusion. Raw scores, overlap and latency.</p>
    <span class="card-link">compare retrieval →</span>
  </a>
  <a class="card" href="/traces">
    <span class="card-kicker">retrieval behaviour</span>
    <h2>Traces</h2>
    <p>Every comparison is logged. Replay a query, inspect the three result sets later, or use the log as a lightweight Langfuse/Phoenix substitute.</p>
    <span class="card-link">inspect traces →</span>
  </a>
  <a class="card" href="/export">
    <span class="card-kicker">external tools</span>
    <h2>Exports</h2>
    <p>TensorFlow Embedding Projector TSVs, Nomic Atlas JSONL and CSV. Take the same sample to an external tool when its UI fits better.</p>
    <span class="card-link">export the sample →</span>
  </a>
</section>

<section class="panel">
  <h2>Which view should I use?</h2>
  <table class="compare">
    <thead><tr><th>Question</th><th>Best first view</th><th>Why</th></tr></thead>
    <tbody>
      <tr><td>Do the embeddings form sensible groups?</td><td><a href="/projector">Projector</a>, UMAP 2D</td><td>Fastest gestalt; colour by folder and cluster.</td></tr>
      <tr><td>What are the groups about?</td><td><a href="/clusters">Clusters</a></td><td>c-TF-IDF names the theme; the scatter only confirms it.</td></tr>
      <tr><td>Is one folder dominating the space?</td><td><a href="/projector">Projector</a>, colour by <code>top</code></td><td>Overrepresented folders become visible blobs.</td></tr>
      <tr><td>Which words and folders dominate?</td><td><a href="/visualise#wordcloud">Visualise</a></td><td>Word cloud, treemap, sunburst, heatmap and more over the same sample.</td></tr>
      <tr><td>What exactly is in the index?</td><td><a href="/chunks">Chunks</a> or <a href="DATASETTE_URL" target="_blank" rel="noreferrer">Datasette</a></td><td>Rows first. Datasette is better for ad-hoc SQL; Chunks for reading.</td></tr>
      <tr><td>Why did this query return garbage?</td><td><a href="/retrieval">Retrieval</a></td><td>Separates lexical misses from vector misses and fusion effects.</td></tr>
      <tr><td>Did a change make retrieval better?</td><td><a href="/traces">Traces</a></td><td>Same query, recorded timings and ranks before/after.</td></tr>
      <tr><td>I want the tool I already know.</td><td><a href="/export">Exports</a></td><td>TensorFlow Projector, Nomic Atlas, pandas, whatever fits.</td></tr>
    </tbody>
  </table>
</section>

<section class="panel build-panel">
  <div>
    <h2>Build the atlas</h2>
    <p class="muted">
      The sample is deterministic and stratified by top-level folder. A rebuild
      reads the current index, re-runs the projections and clustering, writes a
      fresh read-only snapshot for Datasette, and never writes to the pool.
    </p>
  </div>
  <form id="build-form" class="build-form">
    <label>Sample size <input id="build-sample" type="number" min="100" max="100000" step="500"></label>
    <fieldset>
      <legend>Projections</legend>
      <label><input type="checkbox" name="method" value="pca" checked> PCA</label>
      <label><input type="checkbox" name="method" value="umap" checked> UMAP</label>
      <label><input type="checkbox" name="method" value="tsne" checked> t-SNE</label>
    </fieldset>
    <button type="submit" id="build-button">Rebuild atlas</button>
  </form>
  <div class="progress"><div id="build-progress"></div></div>
  <p id="build-message" class="muted"></p>
</section>
"""

PROJECTOR_BODY = """
<section class="page-head">
  <div>
    <p class="eyebrow">embedding geometry</p>
    <h1>Projector</h1>
    <p class="lede">Compare PCA, UMAP and t-SNE on the same sample. Click a point to read the chunk and find its nearest neighbours in the full embedding matrix.</p>
  </div>
  <span id="point-count" class="pill"></span>
</section>

<form id="projector-controls" class="toolbar">
  <label>Projection <select id="method"></select></label>
  <label>Colour <select id="color">
    <option value="cluster">cluster</option>
    <option value="top">top folder</option>
    <option value="category">category</option>
    <option value="ext">extension</option>
  </select></label>
  <label>Top folder <select id="top"><option value="">all</option></select></label>
  <label>Category <select id="category"><option value="">all</option></select></label>
  <label>Extension <select id="ext"><option value="">all</option></select></label>
  <label class="grow">Search sample <input id="q" type="search" placeholder="words from the chunk text"></label>
  <button type="button" id="reset">Reset</button>
</form>

<div class="split">
  <div class="plot-wrap">
    <div id="plot" class="plot"></div>
    <p id="plot-note" class="muted"></p>
  </div>
  <aside class="detail" id="detail">
    <p class="muted">Click a point to inspect it. With many points, use the
    search box to narrow the sample first.</p>
  </aside>
</div>
"""

CLUSTERS_BODY = """
<section class="page-head">
  <div>
    <p class="eyebrow">embedding geometry</p>
    <h1>Clusters</h1>
    <p class="lede">HDBSCAN groups the sample; c-TF-IDF names each group. Noise is shown as cluster <code>-1</code> and is often the most interesting part.</p>
  </div>
  <span id="cluster-count" class="pill"></span>
</section>
<div class="split clusters">
  <aside class="list" id="cluster-list"></aside>
  <div class="plot-wrap">
    <div id="plot" class="plot"></div>
    <p id="plot-note" class="muted"></p>
    <div id="cluster-detail" class="cluster-detail"></div>
  </div>
</div>
"""

VISUALISE_BODY = """
<section class="page-head">
  <div>
    <p class="eyebrow">ten ways to see the sample</p>
    <h1>Visualise</h1>
    <p class="lede">The same sampled chunks, redrawn ten different ways. A scatter
    plot answers “where are the groups?”; these views answer “what words, folders,
    flows, densities and confidence levels make up those groups?”</p>
  </div>
  <span id="viz-total" class="pill"></span>
</section>

<form id="viz-controls" class="toolbar">
  <label>Projection <select id="method"></select></label>
  <label>Top folder <select id="top"><option value="">all folders</option></select></label>
  <label>Category <select id="category"><option value="">all categories</option></select></label>
  <label>Extension <select id="ext"><option value="">all extensions</option></select></label>
  <label class="grow">Search sample <input id="q" type="search" placeholder="words from the chunk text"></label>
  <button type="button" id="reset">Reset</button>
</form>

<div class="viz-layout">
  <aside class="viz-rail" id="viz-rail" aria-label="Visualisation variants"></aside>
  <section class="viz-stage">
    <header class="viz-head">
      <div>
        <p class="eyebrow" id="viz-kicker"></p>
        <h2 id="viz-title"></h2>
        <p id="viz-desc" class="muted"></p>
      </div>
      <span id="viz-pill" class="pill"></span>
    </header>
    <div class="plot-wrap">
      <div id="viz-plot" class="plot viz-plot"></div>
      <canvas id="viz-canvas" class="viz-canvas hidden"></canvas>
      <div id="viz-tooltip" class="viz-tooltip hidden"></div>
    </div>
    <p id="viz-note" class="muted"></p>
  </section>
</div>
"""

CHUNKS_BODY = """
<section class="page-head">
  <div>
    <p class="eyebrow">chunks &amp; documents</p>
    <h1>Chunk browser</h1>
    <p class="lede">The complete index, not the sample. Search uses the same FTS5 table as retrieval; the right pane expands one document chunk by chunk.</p>
  </div>
  <span id="chunk-total" class="pill"></span>
</section>

<form id="chunk-form" class="toolbar">
  <label class="grow">Search chunks <input id="q" type="search" placeholder="FTS5 query, e.g. invoice 2024"></label>
  <label>Top folder <select id="top"><option value="">all</option></select></label>
  <label>Extension <select id="ext"><option value="">all</option></select></label>
  <label>Embedded <select id="embedded">
    <option value="">any</option>
    <option value="1">yes</option>
    <option value="0">no</option>
  </select></label>
  <button type="submit">Search</button>
</form>

<div class="split">
  <div class="table-wrap">
    <table class="rows" id="chunk-table">
      <thead><tr><th>path</th><th>chunk</th><th>chars</th><th>snippet</th></tr></thead>
      <tbody></tbody>
    </table>
    <div class="pager">
      <button type="button" id="prev">← previous</button>
      <span id="page-label" class="muted"></span>
      <button type="button" id="next">next →</button>
    </div>
  </div>
  <aside class="detail" id="doc">
    <p class="muted">Select a chunk to read the whole document.</p>
  </aside>
</div>
"""

RETRIEVAL_BODY = """
<section class="page-head">
  <div>
    <p class="eyebrow">retrieval behaviour</p>
    <h1>Retrieval lab</h1>
    <p class="lede">Exactly the production search, split into its parts. Text uses BM25, semantic uses the sqlite-vec distance, hybrid uses reciprocal-rank fusion over both candidate lists.</p>
  </div>
  <a class="pill" href="/traces">trace log →</a>
</section>

<form id="retrieval-form" class="toolbar">
  <label class="grow">Query <input id="q" type="search" placeholder="e.g. Rechnung Strom 2023" autofocus></label>
  <label>Results <select id="limit">
    <option>5</option><option selected>10</option><option>20</option><option>30</option>
  </select></label>
  <button type="submit" id="run">Compare</button>
</form>
<div id="meta" class="chips"></div>
<div id="columns" class="columns"></div>
"""

TRACES_BODY = """
<section class="page-head">
  <div>
    <p class="eyebrow">retrieval behaviour</p>
    <h1>Traces</h1>
    <p class="lede">A local, deliberately small substitute for Langfuse or Arize Phoenix: the query, the three rankings, raw scores and timings. Replay any query when the index changes.</p>
  </div>
  <span id="trace-count" class="pill"></span>
</section>
<form id="trace-form" class="toolbar">
  <label class="grow">Filter queries <input id="q" type="search" placeholder="substring of a previous query"></label>
  <button type="submit">Filter</button>
</form>
<div class="split">
  <div class="table-wrap">
    <table class="rows" id="trace-table">
      <thead><tr><th>when</th><th>query</th><th>latency</th><th>text / vector / hybrid</th></tr></thead>
      <tbody></tbody>
    </table>
  </div>
  <aside class="detail" id="trace-detail">
    <p class="muted">Select a trace to see the three rankings.</p>
  </aside>
</div>
"""

EXPORT_BODY = """
<section class="page-head">
  <div>
    <p class="eyebrow">external tools</p>
    <h1>Exports</h1>
    <p class="lede">The atlas sample is small enough to move. Use these files when a dedicated tool has the view you want.</p>
  </div>
</section>

<section class="cards">
  <a class="card" href="/export/projector.tsv">
    <span class="card-kicker">TensorFlow Embedding Projector</span>
    <h2>vectors.tsv</h2>
    <p>One embedding per row, tab-separated, no header. Upload together with the metadata file.</p>
    <span class="card-link">download vectors.tsv ↓</span>
  </a>
  <a class="card" href="/export/projector-metadata.tsv">
    <span class="card-kicker">TensorFlow Embedding Projector</span>
    <h2>metadata.tsv</h2>
    <p>Path, chunk number, top folder, extension, category and cluster for each vector row.</p>
    <span class="card-link">download metadata.tsv ↓</span>
  </a>
  <a class="card" href="/export/atlas.jsonl">
    <span class="card-kicker">Nomic Atlas</span>
    <h2>atlas.jsonl</h2>
    <p>Text plus metadata per line, ready for a local or hosted Atlas upload.</p>
    <span class="card-link">download atlas.jsonl ↓</span>
  </a>
  <a class="card" href="/export/chunks.csv">
    <span class="card-kicker">pandas / notebooks</span>
    <h2>chunks.csv</h2>
    <p>Coordinates, cluster, folder, extension and category for the sampled chunks.</p>
    <span class="card-link">download chunks.csv ↓</span>
  </a>
</section>

<section class="panel">
  <h2>TensorFlow Embedding Projector</h2>
  <ol class="steps">
    <li>Open <a href="https://projector.tensorflow.org/" target="_blank" rel="noreferrer">projector.tensorflow.org</a>.</li>
    <li>Choose <em>Load data</em> and upload <code>vectors.tsv</code> as the vectors file.</li>
    <li>Upload <code>projector-metadata.tsv</code> as the metadata file.</li>
    <li>Use PCA, t-SNE or UMAP in the browser, colour by <code>top</code> or <code>cluster</code>, and search by path.</li>
  </ol>
  <p class="muted">The export is the same sample the local projector uses, so the shapes should look familiar. TensorFlow Projector computes its own projection; the local page exports coordinates only in <code>chunks.csv</code>.</p>
</section>

<section class="panel">
  <h2>Nomic Atlas</h2>
  <p>Upload <code>atlas.jsonl</code> with the Nomic Python client (<code>atlas.map_data</code>) or import it into a local Atlas instance. Each line is <code>{"id", "text", "metadata"}</code>; Atlas recomputes its own embeddings and map.</p>
</section>

<section class="panel">
  <h2>What is not exported</h2>
  <p class="muted">The complete index is intentionally not exported. It contains extracted personal and work documents; the sample is already a deliberate reduction. Use the Datasette snapshot on the same loopback interface for ad-hoc SQL over everything.</p>
</section>
"""


@app.get("/", response_class=HTMLResponse)
def index_page() -> HTMLResponse:
    body = OVERVIEW_BODY.replace("DATASETTE_URL", DATASETTE_URL)
    return page("/", "Overview", body, "index.js")


@app.get("/projector", response_class=HTMLResponse)
def projector_page() -> HTMLResponse:
    return page("/projector", "Projector", PROJECTOR_BODY, "projector.js", plot=True)


@app.get("/clusters", response_class=HTMLResponse)
def clusters_page() -> HTMLResponse:
    return page("/clusters", "Clusters", CLUSTERS_BODY, "clusters.js", plot=True)


@app.get("/visualise", response_class=HTMLResponse)
def visualise_page() -> HTMLResponse:
    return page("/visualise", "Visualise", VISUALISE_BODY, "visualise.js", plot=True)


@app.get("/chunks", response_class=HTMLResponse)
def chunks_page() -> HTMLResponse:
    return page("/chunks", "Chunks", CHUNKS_BODY, "chunks.js")


@app.get("/retrieval", response_class=HTMLResponse)
def retrieval_page() -> HTMLResponse:
    return page("/retrieval", "Retrieval", RETRIEVAL_BODY, "retrieval.js")


@app.get("/traces", response_class=HTMLResponse)
def traces_page() -> HTMLResponse:
    return page("/traces", "Traces", TRACES_BODY, "traces.js")


@app.get("/export", response_class=HTMLResponse)
def export_page() -> HTMLResponse:
    return page("/export", "Exports", EXPORT_BODY, "export.js")


@app.get("/healthz")
def healthz() -> JSONResponse:
    ok = True
    errors = []
    try:
        con = _connect_chunks()
        con.execute("SELECT 1").fetchone()
        con.close()
    except Exception as exc:  # noqa: BLE001
        ok = False
        errors.append("index: %s" % exc)
    return JSONResponse(
        {
            "ok": ok,
            "errors": errors,
            "atlas": os.path.exists(ATLAS_DB),
            "build": _read_state().get("status", "idle"),
        },
        status_code=200 if ok else 503,
    )


@app.get("/api/status")
def api_status() -> dict:
    return {
        "index": atlas.index_stats(INDEX_DB),
        "atlas": atlas.atlas_status(ATLAS_DB),
        "build": _read_state(),
        "config": {
            "sample": SAMPLE,
            "tsne_max": TSNE_MAX,
            "refresh_hours": REFRESH_HOURS,
            "indexer_url": INDEXER_URL,
            "datasette_url": DATASETTE_URL,
        },
    }


@app.get("/metrics")
def metrics() -> PlainTextResponse:
    """Prometheus metrics for the explorer itself (small and cheap)."""
    state = atlas.atlas_status(ATLAS_DB)
    build = _read_state()
    now = time.time()
    built = float(state.get("built_at") or 0)
    finished = float(build.get("finished_at") or 0)

    lines: list[str] = []

    def add(name: str, value, description: str, metric_type: str = "gauge") -> None:
        lines.append("# HELP %s %s" % (name, description))
        lines.append("# TYPE %s %s" % (name, metric_type))
        lines.append("%s %s" % (name, value))

    add("tank_explorer_up", 1, "1 while the explorer HTTP server is running.")
    add(
        "tank_explorer_atlas_available",
        1 if state.get("available") else 0,
        "1 when a built atlas is present.",
    )
    add("tank_explorer_atlas_sample", int(state.get("sample") or 0),
        "Chunks in the sampled atlas.")
    add("tank_explorer_atlas_clusters", int(state.get("clusters") or 0),
        "Non-noise clusters in the atlas.")
    add("tank_explorer_atlas_noise", int(state.get("noise") or 0),
        "Noise points in the atlas.")
    add("tank_explorer_atlas_built_timestamp_seconds", built,
        "Unix time of the last successful atlas build.")
    add("tank_explorer_atlas_age_seconds", max(0.0, now - built) if built else 0,
        "Age of the current atlas in seconds.")
    add("tank_explorer_source_chunks", int(state.get("chunks_total") or 0),
        "Index chunks recorded when the atlas was built.")
    add("tank_explorer_source_embedded", int(state.get("chunks_embedded") or 0),
        "Embedded index chunks recorded when the atlas was built.")
    add("tank_explorer_build_running", 1 if build.get("running") else 0,
        "1 while an atlas rebuild is running.")
    add("tank_explorer_build_fraction", float(build.get("fraction") or 0.0),
        "Progress of the current or last atlas build, 0 to 1.")
    add("tank_explorer_build_last_success_timestamp_seconds", finished,
        "Unix time of the last completed atlas build.")
    add("tank_explorer_build_failed", 1 if build.get("status") == "error" else 0,
        "1 when the last atlas build failed.")
    add("tank_explorer_traces_total", store.count_traces(TRACES_DB),
        "Stored retrieval traces.")
    return PlainTextResponse("\n".join(lines) + "\n")


@app.post("/api/rebuild")
def api_rebuild(
    sample: Optional[int] = Query(default=None, ge=50, le=100000),
    methods: Optional[str] = Query(default=None),
) -> dict:
    selected = None
    if methods:
        selected = [
            value.strip().lower()
            for value in methods.split(",")
            if value.strip()
        ]
    return start_build(sample=sample, methods=selected)


@app.get("/api/atlas/filters")
def api_atlas_filters() -> dict:
    if not os.path.exists(ATLAS_DB):
        raise HTTPException(status_code=503, detail="atlas is not built yet")
    try:
        return atlas.filters_payload(ATLAS_DB)
    except sqlite3.Error as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.get("/api/atlas/points")
def api_atlas_points(
    method: str = Query(default="umap-2d"),
    top: str = Query(default=""),
    category: str = Query(default=""),
    ext: str = Query(default=""),
    cluster: Optional[int] = Query(default=None),
    q: str = Query(default=""),
    limit: int = Query(default=30000, ge=1, le=50000),
) -> dict:
    if not os.path.exists(ATLAS_DB):
        raise HTTPException(status_code=503, detail="atlas is not built yet")
    try:
        return atlas.points_payload(
            ATLAS_DB, method, top, category, ext, cluster, q, limit
        )
    except sqlite3.Error as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.get("/api/atlas/chunk")
def api_atlas_chunk(id: int = Query(...)) -> dict:
    if not os.path.exists(ATLAS_DB):
        raise HTTPException(status_code=503, detail="atlas is not built yet")
    payload = atlas.chunk_payload(ATLAS_DB, id)
    if payload is None:
        raise HTTPException(status_code=404, detail="chunk is not in the sample")
    return payload


@app.get("/api/atlas/neighbors")
def api_atlas_neighbors(
    id: int = Query(...), limit: int = Query(default=12, ge=1, le=50)
) -> dict:
    if not os.path.exists(ATLAS_DB):
        raise HTTPException(status_code=503, detail="atlas is not built yet")
    return atlas.neighbors(ATLAS_DB, id, limit)


@app.get("/api/clusters")
def api_clusters() -> dict:
    if not os.path.exists(ATLAS_DB):
        raise HTTPException(status_code=503, detail="atlas is not built yet")
    return atlas.clusters_payload(ATLAS_DB)


@app.get("/api/atlas/visualise")
def api_atlas_visualise(
    method: str = Query(default=""),
    top: str = Query(default=""),
    category: str = Query(default=""),
    ext: str = Query(default=""),
    q: str = Query(default=""),
) -> dict:
    if not os.path.exists(ATLAS_DB):
        raise HTTPException(status_code=503, detail="atlas is not built yet")
    try:
        return atlas.visualize_payload(
            ATLAS_DB, method, top, category, ext, q
        )
    except sqlite3.Error as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


# ---------------------------------------------------------------------------
# Complete-index chunk browser


def _fts_expression(query: str) -> str:
    import re

    terms = [
        term for term in re.findall(r"\w+", query, re.UNICODE) if len(term) >= 2
    ][:16]
    if not terms:
        raise ValueError("search needs at least one word with two characters")
    return " OR ".join('"%s"' % term.replace('"', '""') for term in terms)


@app.get("/api/index/filters")
def api_index_filters() -> dict:
    now = time.time()
    if _filters_cache["data"] and now - _filters_cache["at"] < 600:
        return _filters_cache["data"]
    try:
        con = _connect_chunks()
        try:
            tops = [
                {"name": row["name"] or "(root)", "count": row["n"]}
                for row in con.execute(
                    """SELECT COALESCE(NULLIF(top, ''), '(root)') AS name,
                              COUNT(*) AS n
                         FROM files
                        WHERE is_dir = 0 AND is_symlink = 0
                        GROUP BY name ORDER BY n DESC LIMIT 100"""
                )
            ]
            exts = [
                {"name": row["name"] or "", "count": row["n"]}
                for row in con.execute(
                    """SELECT ext AS name, COUNT(*) AS n
                         FROM files
                        WHERE is_dir = 0 AND is_symlink = 0
                        GROUP BY ext ORDER BY n DESC LIMIT 100"""
                )
            ]
        finally:
            con.close()
        data = {"tops": tops, "exts": exts}
        _filters_cache.update(at=now, data=data)
        return data
    except (sqlite3.Error, FileNotFoundError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.get("/api/chunks")
def api_chunks(
    q: str = Query(default=""),
    top: str = Query(default=""),
    ext: str = Query(default=""),
    embedded: str = Query(default=""),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> dict:
    clauses = []
    params: list = []
    expression = ""
    if q.strip():
        try:
            expression = _fts_expression(q.strip())
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        clauses.append("chunks_fts MATCH ?")
        params.append(expression)
    if top:
        clauses.append("fi.top = ?")
        params.append(top)
    if ext:
        clauses.append("fi.ext = ?")
        params.append(ext)
    if embedded in {"0", "1"}:
        clauses.append("c.embedded = ?")
        params.append(int(embedded))
    where = " WHERE " + " AND ".join(clauses) if clauses else ""
    # Counting 3.4M chunks through an FTS join takes tens of seconds.  Use the
    # narrowest source for the count, and only join files/text when a filter or
    # a search expression requires it.
    row_join = " FROM chunks c JOIN chunks_fts ON chunks_fts.rowid = c.id"
    count_join = (
        " FROM chunks c JOIN chunks_fts ON chunks_fts.rowid = c.id"
        if expression else " FROM chunks c"
    )
    if top or ext:
        row_join += " LEFT JOIN files fi ON fi.path = c.path"
        count_join += " LEFT JOIN files fi ON fi.path = c.path"
    snippet_sql = (
        "snippet(chunks_fts, 0, '[', ']', '…', 24)"
        if expression else "substr(chunks_fts.text, 1, 400)"
    )
    order_sql = "bm25(chunks_fts)" if expression else "c.id"
    try:
        con = _connect_chunks()
        try:
            if not expression and not top and not ext and embedded not in {"0", "1"}:
                total = con.execute("SELECT COUNT(*) AS n FROM chunks").fetchone()["n"]
            elif expression and not top and not ext and embedded not in {"0", "1"}:
                total = con.execute(
                    "SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH ?",
                    [expression],
                ).fetchone()["n"]
            else:
                total = con.execute(
                    "SELECT COUNT(*) AS n" + count_join + where, params
                ).fetchone()["n"]
            rows = con.execute(
                """SELECT c.id, c.path, c.chunk_index, c.chars, c.embedded,
                          %s AS snippet
                   %s%s
                   ORDER BY %s
                   LIMIT ? OFFSET ?""" % (snippet_sql, row_join, where, order_sql),
                params + [limit, offset],
            ).fetchall()
        finally:
            con.close()
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail="index is not available") from exc
    except sqlite3.Error as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return {
        "total": total,
        "offset": offset,
        "limit": limit,
        "results": [
            {
                "id": row["id"],
                "path": row["path"],
                "chunk": row["chunk_index"],
                "chars": row["chars"],
                "embedded": bool(row["embedded"]),
                "snippet": row["snippet"] or "",
            }
            for row in rows
        ],
    }


@app.get("/api/chunks/document")
def api_document(path: str = Query(...)) -> dict:
    if not path or path.startswith("/") or ".." in path.split("/"):
        raise HTTPException(status_code=400, detail="relative path expected")
    try:
        con = _connect_chunks()
        try:
            total = con.execute(
                "SELECT COUNT(*) AS n FROM chunks WHERE path = ?", (path,)
            ).fetchone()["n"]
            rows = con.execute(
                """SELECT c.id, c.chunk_index, c.chars, c.embedded,
                          chunks_fts.text
                     FROM chunks c
                     JOIN chunks_fts ON chunks_fts.rowid = c.id
                    WHERE c.path = ?
                    ORDER BY c.chunk_index
                    LIMIT 500""",
                (path,),
            ).fetchall()
        finally:
            con.close()
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail="index is not available") from exc
    except sqlite3.Error as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return {
        "path": path,
        "total": total,
        "chunks": [
            {
                "id": row["id"],
                "chunk": row["chunk_index"],
                "chars": row["chars"],
                "embedded": bool(row["embedded"]),
                "text": row["text"] or "",
            }
            for row in rows
        ],
    }


# ---------------------------------------------------------------------------
# Retrieval and traces


@app.get("/api/retrieval")
def api_retrieval(
    q: str = Query(..., min_length=2),
    limit: int = Query(default=10, ge=1, le=50),
) -> dict:
    started = time.perf_counter()
    try:
        payload = retrieval.explain(INDEXER_URL, q, limit)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    latency = (time.perf_counter() - started) * 1000.0
    payload["explorer_latency_ms"] = round(latency, 3)
    payload["trace_id"] = None
    try:
        payload["trace_id"] = store.log_trace(TRACES_DB, q, limit, latency, payload)
    except sqlite3.Error:
        pass
    return payload


@app.get("/api/traces")
def api_traces(
    limit: int = Query(default=100, ge=1, le=500),
    q: str = Query(default=""),
) -> dict:
    return {"traces": store.list_traces(TRACES_DB, limit, q)}


@app.get("/api/traces/{trace_id}")
def api_trace(trace_id: int) -> dict:
    payload = store.get_trace(TRACES_DB, trace_id)
    if payload is None:
        raise HTTPException(status_code=404, detail="trace not found")
    return payload


# ---------------------------------------------------------------------------
# Exports


def _clean_tsv(value) -> str:
    return str(value if value is not None else "").replace("\t", " ").replace(
        "\r", " "
    ).replace("\n", " ")


def _export_method() -> str:
    """Prefer UMAP 2D, but work with any subset the operator built."""
    methods = atlas.atlas_status(ATLAS_DB).get("methods") or []
    for method in ("umap-2d", "pca-2d", "umap-3d", "pca-3d", "tsne-2d"):
        if method in methods:
            return method
    return methods[0] if methods else ""


def _projector_vectors():
    for _chunk_id, vector in atlas.export_vectors(ATLAS_DB):
        yield "\t".join("%.6g" % float(value) for value in vector) + "\n"


def _projector_metadata():
    yield "path\tchunk\ttop\text\tcategory\tcluster\n"
    for row in atlas.export_rows(ATLAS_DB, _export_method()):
        yield "\t".join(
            _clean_tsv(row[key])
            for key in ("path", "chunk_index", "top", "ext", "category", "cluster")
        ) + "\n"


def _atlas_jsonl():
    for row in atlas.export_rows(ATLAS_DB, _export_method(), include_text=True):
        yield json.dumps({
            "id": str(row["id"]),
            "text": row["text"],
            "metadata": {
                "path": row["path"],
                "chunk": row["chunk_index"],
                "top": row["top"],
                "ext": row["ext"],
                "category": row["category"],
                "cluster": row["cluster"],
                "x": row.get("x"),
                "y": row.get("y"),
                "z": row.get("z"),
            },
        }) + "\n"


def _chunks_csv():
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow([
        "id", "path", "chunk", "top", "ext", "category", "chars", "cluster",
        "x", "y", "z",
    ])
    yield buffer.getvalue()
    buffer.seek(0)
    buffer.truncate(0)
    for row in atlas.export_rows(ATLAS_DB, _export_method()):
        writer.writerow([
            row["id"], row["path"], row["chunk_index"], row["top"], row["ext"],
            row["category"], row["chars"], row["cluster"], row.get("x"),
            row.get("y"), row.get("z"),
        ])
        yield buffer.getvalue()
        buffer.seek(0)
        buffer.truncate(0)


def _require_atlas() -> None:
    if not os.path.exists(ATLAS_DB):
        raise HTTPException(status_code=503, detail="atlas is not built yet")


@app.get("/export/projector.tsv")
def export_projector_vectors():
    _require_atlas()
    return StreamingResponse(
        _projector_vectors(),
        media_type="text/tab-separated-values",
        headers={"Content-Disposition": 'attachment; filename="vectors.tsv"'},
    )


@app.get("/export/projector-metadata.tsv")
def export_projector_metadata():
    _require_atlas()
    return StreamingResponse(
        _projector_metadata(),
        media_type="text/tab-separated-values",
        headers={
            "Content-Disposition": 'attachment; filename="projector-metadata.tsv"'
        },
    )


@app.get("/export/atlas.jsonl")
def export_atlas_jsonl():
    _require_atlas()
    return StreamingResponse(
        _atlas_jsonl(),
        media_type="application/x-ndjson",
        headers={"Content-Disposition": 'attachment; filename="atlas.jsonl"'},
    )


@app.get("/export/chunks.csv")
def export_chunks_csv():
    _require_atlas()
    return StreamingResponse(
        _chunks_csv(),
        media_type="text/csv",
        headers={"Content-Disposition": 'attachment; filename="chunks.csv"'},
    )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        app,
        host="0.0.0.0",
        port=int(os.environ.get("EXPLORER_PORT", "3010")),
        log_level=os.environ.get("LOG_LEVEL", "info").lower(),
        access_log=False,
    )
