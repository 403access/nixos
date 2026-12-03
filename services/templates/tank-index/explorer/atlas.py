"""Sampled embedding atlas for the tank index.

The live index is read-only for this module: SQLite connections are opened with
``mode=ro`` and PostgreSQL-style sampling never writes to the index database.
The expensive work (projections and clustering) is materialised into a small
standalone ``atlas.db`` so the web server can answer queries in milliseconds
and the build can run in a background thread.

Why a sample instead of every chunk?  The tank index can hold millions of
chunks.  UMAP, t-SNE and HDBSCAN are O(n log n) at best and need the full dense
matrix in memory.  A deterministic, folder-stratified sample of a few thousand
chunks is enough to see the shape of the space, and the chunk browser and
Datasette still cover the complete index.
"""

from __future__ import annotations

import json
import math
import os
import random
import re
import sqlite3
import time
from collections import Counter, defaultdict
from typing import Callable, Iterable, Optional

import numpy as np

try:
    import file_categories
except ImportError:  # pragma: no cover - the container copies this module in
    file_categories = None


SUPPORTED_METHODS = ("pca", "umap", "tsne")
HASH_MODULUS = 1_000_003
HASH_MULTIPLIER = 2_654_435_761
MIN_PER_TOP = 12
STOPWORDS = {
    # English
    "the", "and", "for", "are", "but", "not", "you", "all", "any", "can",
    "had", "her", "was", "one", "our", "out", "day", "get", "has", "him",
    "his", "how", "its", "new", "now", "old", "see", "two", "way", "who",
    "boy", "did", "she", "use", "with", "this", "that", "from", "they",
    "have", "will", "your", "what", "when", "where", "which", "their",
    "there", "about", "into", "than", "then", "them", "these", "those",
    "would", "could", "should", "been", "were", "more", "most", "some",
    "such", "only", "also", "over", "very", "just", "der", "die", "das",
    # German
    "und", "ist", "nicht", "ein", "eine", "einer", "eines", "dem", "den",
    "des", "mit", "von", "zu", "zum", "zur", "auf", "für", "fur", "als",
    "auch", "aber", "bei", "aus", "nach", "wie", "wir", "ich", "sie", "es",
    "im", "in", "am", "an", "oder", "wird", "werden", "sind", "war",
    "wenn", "dann", "noch", "nur", "sich", "vom", "zum", "zur", "über",
    "uber", "durch", "gegen", "ohne", "unter", "zwischen", "kann", "muss",
}
TOKEN_RE = re.compile(r"[^\W\d_]{3,}", re.UNICODE)
VOWEL_RE = re.compile(r"[aeiouyäöü]", re.UNICODE)
CONSONANT_RUN_RE = re.compile(r"[bcdfghjklmnpqrstvwxz]{4,}", re.UNICODE)


# ---------------------------------------------------------------------------
# Read-only access to the index


def connect_ro(path: str) -> sqlite3.Connection:
    """Open an existing SQLite database read-only and load sqlite-vec."""
    if not os.path.exists(path):
        raise FileNotFoundError(path)
    con = sqlite3.connect(
        "file:%s?mode=ro" % path.replace("?", "%3f"),
        uri=True,
        timeout=30,
    )
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA query_only = ON")
    con.execute("PRAGMA busy_timeout = 30000")
    try:
        import sqlite_vec

        con.enable_load_extension(True)
        try:
            sqlite_vec.load(con)
        finally:
            con.enable_load_extension(False)
    except Exception:
        # The atlas can still be built for callers that only need metadata.
        pass
    return con


def _int(row, key: str, default: int = 0) -> int:
    try:
        value = row[key]
        return int(value) if value is not None else default
    except (IndexError, KeyError, TypeError, ValueError):
        return default


def index_stats(index_db: str) -> dict:
    """Counts and model metadata for the live index, without loading vectors."""
    result = {
        "available": False,
        "chunks": 0,
        "chunks_embedded": 0,
        "documents": 0,
        "documents_ok": 0,
        "bytes": 0,
        "model": "",
        "db_mtime": None,
        "error": None,
    }
    if not os.path.exists(index_db):
        result["error"] = "index database not found"
        return result
    result["bytes"] = os.path.getsize(index_db)
    result["db_mtime"] = os.path.getmtime(index_db)
    try:
        con = connect_ro(index_db)
        try:
            result["available"] = True
            result["chunks"] = _int(
                con.execute("SELECT COUNT(*) AS n FROM chunks").fetchone(), "n"
            )
            result["chunks_embedded"] = _int(
                con.execute(
                    "SELECT COUNT(*) AS n FROM chunks WHERE embedded = 1"
                ).fetchone(),
                "n",
            )
            try:
                result["documents"] = _int(
                    con.execute("SELECT COUNT(*) AS n FROM documents").fetchone(),
                    "n",
                )
                result["documents_ok"] = _int(
                    con.execute(
                        "SELECT COUNT(*) AS n FROM documents WHERE status = 'ok'"
                    ).fetchone(),
                    "n",
                )
            except sqlite3.Error:
                pass
            try:
                row = con.execute(
                    "SELECT value FROM meta WHERE key = 'ai_model'"
                ).fetchone()
                result["model"] = str(row[0]) if row else ""
            except sqlite3.Error:
                pass
        finally:
            con.close()
    except sqlite3.Error as exc:
        result["error"] = str(exc)
    return result


# ---------------------------------------------------------------------------
# Sampling


def _top_counts(con: sqlite3.Connection) -> list[tuple[str, int]]:
    rows = con.execute(
        """
        SELECT COALESCE(NULLIF(f.top, ''), '(root)') AS top,
               COUNT(*) AS n
          FROM chunks c
          JOIN files f ON f.path = c.path
         WHERE c.embedded = 1
         GROUP BY top
         ORDER BY n DESC
        """
    ).fetchall()
    return [(row["top"], int(row["n"])) for row in rows]


def _allocate(counts: list[tuple[str, int]], limit: int) -> dict[str, int]:
    """Proportional quotas with a floor so tiny folders still appear."""
    total = sum(n for _, n in counts)
    if total <= limit:
        return {top: n for top, n in counts}
    sizemap = dict(counts)
    floor = max(1, min(MIN_PER_TOP, max(1, limit // max(1, len(counts)))))
    quotas: dict[str, int] = {}
    for top, n in counts:
        exact = limit * n / total
        quotas[top] = min(n, max(floor, int(math.floor(exact))))
    while sum(quotas.values()) > limit:
        top = max(quotas, key=lambda key: quotas[key])
        if quotas[top] <= floor:
            break
        quotas[top] -= 1
    while sum(quotas.values()) < limit:
        candidates = [top for top, n in counts if quotas[top] < n]
        if not candidates:
            break
        top = max(
            candidates,
            key=lambda key: sizemap[key] / max(quotas[key], 1),
        )
        quotas[top] += 1
    return quotas


def _sample_ids(
    con: sqlite3.Connection,
    limit: int,
    progress: Optional[Callable[[float, str], None]] = None,
) -> list[int]:
    counts = _top_counts(con)
    if not counts:
        raise RuntimeError(
            "the index has no embedded chunks yet; wait for the embedding pass"
        )
    sizemap = dict(counts)
    quotas = _allocate(counts, limit)
    selected: list[int] = []
    for position, (top, _n) in enumerate(counts):
        quota = quotas.get(top, 0)
        if quota <= 0:
            continue
        rows = con.execute(
            """
            SELECT c.id
              FROM chunks c
              JOIN files f ON f.path = c.path
             WHERE c.embedded = 1
               AND COALESCE(NULLIF(f.top, ''), '(root)') = ?
             ORDER BY (c.id * ?) % ?
             LIMIT ?
            """,
            (top, HASH_MULTIPLIER, HASH_MODULUS, quota),
        ).fetchall()
        selected.extend(int(row["id"]) for row in rows)
        if progress and position % 10 == 0:
            progress(
                0.10 + 0.10 * (position + 1) / max(len(counts), 1),
                "sampling %d/%d folders" % (position + 1, len(counts)),
            )
    # Keep build output deterministic even if SQLite returns ties.
    selected = sorted(set(selected))
    random.Random(42).shuffle(selected)
    return selected[:limit]


def _fetch_metadata(con: sqlite3.Connection, ids: list[int]) -> dict[int, dict]:
    out: dict[int, dict] = {}
    for start in range(0, len(ids), 400):
        batch = ids[start:start + 400]
        marks = ",".join("?" for _ in batch)
        rows = con.execute(
            """
            SELECT c.id, c.path, c.chunk_index, c.chars, f.top, f.ext
              FROM chunks c
              JOIN files f ON f.path = c.path
             WHERE c.id IN (%s)
            """ % marks,
            batch,
        ).fetchall()
        for row in rows:
            top = row["top"] or "(root)"
            ext = (row["ext"] or "").lower()
            out[int(row["id"])] = {
                "path": row["path"],
                "chunk_index": int(row["chunk_index"]),
                "chars": int(row["chars"]),
                "top": top,
                "ext": ext,
                "category": (
                    file_categories.category_for(ext, row["path"])
                    if file_categories else "other"
                ),
            }
    return out


def _fetch_text(con: sqlite3.Connection, ids: list[int]) -> dict[int, str]:
    out: dict[int, str] = {}
    for start in range(0, len(ids), 400):
        batch = ids[start:start + 400]
        marks = ",".join("?" for _ in batch)
        try:
            rows = con.execute(
                "SELECT rowid, text FROM chunks_fts WHERE rowid IN (%s)" % marks,
                batch,
            ).fetchall()
        except sqlite3.Error:
            rows = []
        for row in rows:
            out[int(row["rowid"])] = row["text"] or ""
    return out


def _fetch_vectors(con: sqlite3.Connection, ids: list[int]) -> dict[int, np.ndarray]:
    out: dict[int, np.ndarray] = {}
    try:
        import sqlite_vec
    except ImportError as exc:  # pragma: no cover - image always has it
        raise RuntimeError("sqlite-vec is required to read chunk_vectors") from exc
    def decode(blob) -> np.ndarray:
        try:
            vector = sqlite_vec.deserialize_float32(blob)
        except Exception:
            vector = np.frombuffer(blob, dtype=np.float32).tolist()
        return np.asarray(vector, dtype=np.float32)

    for start in range(0, len(ids), 200):
        batch = ids[start:start + 200]
        marks = ",".join("?" for _ in batch)
        try:
            rows = con.execute(
                "SELECT rowid, embedding FROM chunk_vectors WHERE rowid IN (%s)"
                % marks,
                batch,
            ).fetchall()
            for row in rows:
                out[int(row["rowid"])] = decode(row["embedding"])
        except sqlite3.Error:
            # Older vec0 builds may not support IN over rowids; a primary-key
            # lookup per chunk is slower but works everywhere.
            for chunk_id in batch:
                row = con.execute(
                    "SELECT embedding FROM chunk_vectors WHERE rowid = ?",
                    (chunk_id,),
                ).fetchone()
                if row:
                    out[int(chunk_id)] = decode(row["embedding"])
    return out


# ---------------------------------------------------------------------------
# Projections and clusters


def _pca(matrix: np.ndarray, dimensions: int) -> np.ndarray:
    from sklearn.decomposition import PCA

    dimensions = min(dimensions, matrix.shape[0], matrix.shape[1])
    return PCA(n_components=dimensions, random_state=42).fit_transform(matrix)


def _umap(matrix: np.ndarray, dimensions: int) -> np.ndarray:
    from umap import UMAP

    neighbours = min(15, max(2, matrix.shape[0] - 1))
    return UMAP(
        n_components=dimensions,
        n_neighbors=neighbours,
        min_dist=0.1 if dimensions == 2 else 0.05,
        metric="cosine",
        random_state=42,
        n_jobs=1,
        init="spectral",
    ).fit_transform(matrix)


def _tsne(matrix: np.ndarray, max_points: int) -> tuple[np.ndarray, np.ndarray]:
    from sklearn.manifold import TSNE

    count = matrix.shape[0]
    if count <= max_points:
        subset = np.arange(count)
    else:
        rng = np.random.default_rng(42)
        subset = np.sort(rng.choice(count, size=max_points, replace=False))
    perplexity = min(30.0, max(5.0, (len(subset) - 1) / 3.0))
    embedding = TSNE(
        n_components=2,
        perplexity=perplexity,
        init="pca",
        learning_rate="auto",
        max_iter=1000,
        metric="cosine",
        random_state=42,
    ).fit_transform(matrix[subset])
    full = np.full((count, 3), np.nan, dtype=np.float64)
    full[subset, :2] = embedding
    return full, subset


def _cluster(matrix: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    from sklearn.cluster import HDBSCAN, KMeans

    count = matrix.shape[0]
    min_size = max(8, count // 150)
    try:
        model = HDBSCAN(
            min_cluster_size=min_size,
            min_samples=5,
            metric="euclidean",
            cluster_selection_method="eom",
        ).fit(matrix)
        labels = model.labels_
        probabilities = getattr(model, "probabilities_", np.ones(count))
    except Exception:
        labels = np.full(count, -1, dtype=int)
        probabilities = np.ones(count)
    if len(set(int(label) for label in labels) - {-1}) < 2:
        k = min(24, max(4, int(math.sqrt(max(count, 1) / 2))))
        labels = KMeans(n_clusters=k, n_init=10, random_state=42).fit_predict(
            matrix
        )
        probabilities = np.ones(count)
    return np.asarray(labels, dtype=int), np.asarray(probabilities, dtype=float)


def _cluster_terms(
    texts: list[str], labels: np.ndarray, top_n: int = 8
) -> dict[int, list[str]]:
    cluster_counts: dict[int, Counter] = defaultdict(Counter)
    document_frequency: Counter = Counter()
    for text, label in zip(texts, labels):
        tokens = {
            token for token in TOKEN_RE.findall(text.lower())
            if token not in STOPWORDS
        }
        if not tokens:
            continue
        cluster_counts[int(label)].update(tokens)
        document_frequency.update(tokens)
    cluster_total = max(len(cluster_counts), 1)
    output: dict[int, list[str]] = {}
    for label, counts in cluster_counts.items():
        total = sum(counts.values()) or 1
        scored = []
        for term, count in counts.items():
            tf = count / total
            idf = math.log(1.0 + cluster_total / (1.0 + document_frequency[term]))
            scored.append((tf * idf, term))
        scored.sort(reverse=True)
        output[label] = [term for _, term in scored[:top_n]]
    return output


# ---------------------------------------------------------------------------
# Atlas artifact


ATLAS_SCHEMA = """
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE points(
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  top TEXT NOT NULL,
  ext TEXT NOT NULL,
  category TEXT NOT NULL,
  chars INTEGER NOT NULL,
  cluster INTEGER NOT NULL,
  cluster_prob REAL NOT NULL,
  text TEXT NOT NULL,
  vector BLOB NOT NULL
);
CREATE INDEX points_cluster ON points(cluster);
CREATE INDEX points_top ON points(top);
CREATE TABLE coords(
  method TEXT NOT NULL,
  id INTEGER NOT NULL,
  x REAL NOT NULL,
  y REAL NOT NULL,
  z REAL NOT NULL,
  PRIMARY KEY(method, id)
);
CREATE TABLE clusters(
  cluster INTEGER PRIMARY KEY,
  size INTEGER NOT NULL,
  terms TEXT NOT NULL,
  sample_id INTEGER,
  sample_path TEXT,
  sample_text TEXT
);
CREATE TABLE runs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started REAL NOT NULL,
  finished REAL,
  status TEXT NOT NULL,
  sample INTEGER NOT NULL,
  methods TEXT NOT NULL,
  message TEXT
);
"""


def _write_atlas(
    path: str,
    points: list[dict],
    coords: dict[str, np.ndarray],
    labels: np.ndarray,
    probabilities: np.ndarray,
    terms: dict[int, list[str]],
    meta: dict,
) -> None:
    temporary = path + ".tmp"
    if os.path.exists(temporary):
        os.unlink(temporary)
    con = sqlite3.connect(temporary)
    try:
        con.executescript(ATLAS_SCHEMA)
        con.executemany(
            """INSERT INTO points
               (id, path, chunk_index, top, ext, category, chars, cluster,
                cluster_prob, text, vector)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            [
                (
                    point["id"], point["path"], point["chunk_index"],
                    point["top"], point["ext"], point["category"],
                    point["chars"], int(point["cluster"]),
                    float(point["cluster_prob"]), point["text"],
                    point["vector"],
                )
                for point in points
            ],
        )
        for method, matrix in coords.items():
            rows = []
            for index, point in enumerate(points):
                row = matrix[index]
                x, y = float(row[0]), float(row[1])
                z = float(row[2]) if len(row) > 2 else 0.0
                if not (np.isfinite(x) and np.isfinite(y)):
                    continue
                if not np.isfinite(z):
                    z = 0.0
                rows.append((method, point["id"], x, y, z))
            con.executemany(
                "INSERT INTO coords(method, id, x, y, z) VALUES (?, ?, ?, ?, ?)",
                rows,
            )
        cluster_sizes = Counter(int(label) for label in labels)
        for label, size in sorted(cluster_sizes.items()):
            members = [
                point for point in points if int(point["cluster"]) == label
            ]
            sample = members[0] if members else None
            con.execute(
                """INSERT INTO clusters
                   (cluster, size, terms, sample_id, sample_path, sample_text)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (
                    label,
                    size,
                    json.dumps(terms.get(label, [])),
                    sample["id"] if sample else None,
                    sample["path"] if sample else None,
                    (sample["text"] if sample else "")[:600],
                ),
            )
        for key, value in meta.items():
            con.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)",
                (key, json.dumps(value) if not isinstance(value, str) else value),
            )
        con.execute(
            """INSERT INTO runs(started, finished, status, sample, methods, message)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (
                meta.get("started_at", 0),
                meta.get("finished_at"),
                "ok",
                meta.get("sample", 0),
                ",".join(meta.get("methods", [])),
                "",
            ),
        )
        con.commit()
    finally:
        con.close()
    os.replace(temporary, path)
    os.chmod(path, 0o644)


def _snapshot(source: str, destination: str) -> bool:
    """Consistent copy of the live index for Datasette (SQLite backup API)."""
    if not source or not destination:
        return False
    os.makedirs(os.path.dirname(destination), exist_ok=True)
    temporary = destination + ".tmp"
    src = connect_ro(source)
    dst = sqlite3.connect(temporary)
    try:
        src.backup(dst)
        dst.commit()
    finally:
        dst.close()
        src.close()
    # Datasette does not ship sqlite-vec, and a missing vec0 module makes even
    # opening the database fail.  The vector BLOBs are not useful in a SQL
    # browser; embed status and distance data remain in the chunks table.
    try:
        import sqlite_vec

        cleanup = sqlite3.connect(temporary)
        try:
            cleanup.enable_load_extension(True)
            sqlite_vec.load(cleanup)
            cleanup.enable_load_extension(False)
            cleanup.execute("DROP TABLE IF EXISTS chunk_vectors")
            cleanup.execute("PRAGMA journal_mode = DELETE")
            cleanup.commit()
        finally:
            cleanup.close()
    except Exception:
        pass
    os.replace(temporary, destination)
    os.chmod(destination, 0o644)
    return True


def build_atlas(
    index_db: str,
    atlas_db: str,
    sample: int = 12000,
    methods: Iterable[str] = SUPPORTED_METHODS,
    snapshot_db: Optional[str] = None,
    tsne_max: int = 8000,
    progress: Optional[Callable[[float, str], None]] = None,
) -> dict:
    """Build the atlas and return its metadata.

    ``progress`` is called with a fraction between 0 and 1 and a short status
    message.  It runs in a worker thread in the server, so it must not block.
    """
    def report(fraction: float, message: str) -> None:
        if progress:
            progress(max(0.0, min(1.0, fraction)), message)

    started = time.time()
    methods = [method for method in methods if method in SUPPORTED_METHODS]
    if not methods:
        methods = list(SUPPORTED_METHODS)
    sample = max(50, min(int(sample), 100_000))

    report(0.01, "opening index")
    con = connect_ro(index_db)
    try:
        stats = index_stats(index_db)
        report(0.05, "sampling chunks from %d embedded" % stats["chunks_embedded"])
        ids = _sample_ids(con, sample, report)
        if not ids:
            raise RuntimeError("sampling returned no chunks")
        report(0.22, "reading metadata for %d chunks" % len(ids))
        metadata = _fetch_metadata(con, ids)
        texts = _fetch_text(con, ids)
        report(0.30, "reading embeddings")
        vectors = _fetch_vectors(con, ids)
    finally:
        con.close()

    points = []
    matrix_rows = []
    missing_vectors = 0
    for chunk_id in ids:
        info = metadata.get(chunk_id)
        vector = vectors.get(chunk_id)
        if info is None:
            continue
        if vector is None:
            missing_vectors += 1
            continue
        points.append({
            "id": chunk_id,
            "path": info["path"],
            "chunk_index": info["chunk_index"],
            "top": info["top"],
            "ext": info["ext"],
            "category": info["category"],
            "chars": info["chars"],
            "text": texts.get(chunk_id, "")[:4000],
            "vector": np.asarray(vector, dtype=np.float32).tobytes(),
        })
        matrix_rows.append(vector)
    if len(points) < 10:
        raise RuntimeError(
            "only %d sampled chunks had both text and a vector" % len(points)
        )
    matrix = np.vstack(matrix_rows).astype(np.float32)
    norms = np.linalg.norm(matrix, axis=1, keepdims=True)
    matrix = matrix / np.maximum(norms, 1e-12)

    report(0.38, "clustering %d chunks" % len(points))
    labels, probabilities = _cluster(matrix)
    terms = _cluster_terms([point["text"] for point in points], labels)
    for point, label, probability in zip(points, labels, probabilities):
        point["cluster"] = int(label)
        point["cluster_prob"] = float(probability)

    coords: dict[str, np.ndarray] = {}
    method_errors: dict[str, str] = {}
    total_methods = len(methods)
    for position, method in enumerate(methods):
        base = 0.45 + 0.45 * position / total_methods
        report(base, "projecting with %s" % method)
        try:
            if method == "pca":
                matrix3 = _pca(matrix, 3)
                coords["pca-2d"] = matrix3[:, :2]
                coords["pca-3d"] = matrix3
            elif method == "umap":
                coords["umap-2d"] = _umap(matrix, 2)
                coords["umap-3d"] = _umap(matrix, 3)
            elif method == "tsne":
                coords["tsne-2d"], subset = _tsne(matrix, tsne_max)
                report(
                    base + 0.05,
                    "t-SNE used %d of %d points" % (len(subset), len(points)),
                )
        except Exception as exc:  # noqa: BLE001 - keep the other methods
            method_errors[method] = str(exc)
            report(base, "%s failed: %s" % (method, exc))
    if not coords:
        raise RuntimeError(
            "every projection failed: %s"
            % "; ".join("%s: %s" % item for item in method_errors.items())
        )
    report(0.92, "writing atlas")
    finished = time.time()
    meta = {
        "built_at": finished,
        "started_at": started,
        "finished_at": finished,
        "build_seconds": round(finished - started, 1),
        "sample": len(points),
        "requested_sample": sample,
        "methods": sorted(coords),
        "method_errors": method_errors,
        "chunks_total": stats["chunks"],
        "chunks_embedded": stats["chunks_embedded"],
        "documents": stats["documents"],
        "model": stats["model"],
        "missing_vectors": missing_vectors,
        "clusters": len(set(int(label) for label in labels) - {-1}),
        "noise": int(sum(1 for label in labels if int(label) == -1)),
        "index_mtime": stats["db_mtime"],
        "index_bytes": stats["bytes"],
        "tsne_max": tsne_max,
    }
    _write_atlas(atlas_db, points, coords, labels, probabilities, terms, meta)
    snapshotted = False
    if snapshot_db:
        report(0.97, "snapshotting index for Datasette")
        try:
            snapshotted = _snapshot(index_db, snapshot_db)
        except Exception:
            snapshotted = False
    meta["snapshot"] = snapshotted
    report(1.0, "atlas ready with %d chunks" % len(points))
    return meta


def atlas_status(atlas_db: str) -> dict:
    status = {
        "available": False,
        "built_at": None,
        "sample": 0,
        "methods": [],
        "method_errors": {},
        "clusters": 0,
        "noise": 0,
        "build_seconds": None,
        "missing_vectors": 0,
        "model": "",
        "chunks_total": 0,
        "chunks_embedded": 0,
        "error": None,
    }
    if not os.path.exists(atlas_db):
        return status
    try:
        con = sqlite3.connect("file:%s?mode=ro" % atlas_db, uri=True)
        con.row_factory = sqlite3.Row
        try:
            status["available"] = True
            rows = con.execute("SELECT key, value FROM meta").fetchall()
            meta = {row["key"]: row["value"] for row in rows}
            for key in (
                "sample", "clusters", "noise", "missing_vectors", "chunks_total",
                "chunks_embedded",
            ):
                try:
                    status[key] = int(meta.get(key, 0))
                except (TypeError, ValueError):
                    status[key] = 0
            try:
                status["build_seconds"] = float(meta.get("build_seconds", 0))
            except (TypeError, ValueError):
                status["build_seconds"] = None
            try:
                status["built_at"] = float(meta.get("built_at", 0)) or None
            except (TypeError, ValueError):
                status["built_at"] = None
            try:
                status["methods"] = json.loads(meta.get("methods", "[]"))
            except (TypeError, ValueError):
                status["methods"] = []
            try:
                status["method_errors"] = json.loads(
                    meta.get("method_errors", "{}")
                )
            except (TypeError, ValueError):
                status["method_errors"] = {}
            status["model"] = meta.get("model", "")
        finally:
            con.close()
    except sqlite3.Error as exc:
        status["error"] = str(exc)
    return status


def _filter_sql(
    top: str, category: str, ext: str, cluster: Optional[int], query: str
) -> tuple[list[str], list]:
    clauses = []
    params: list = []
    if top:
        clauses.append("p.top = ?")
        params.append(top)
    if category:
        clauses.append("p.category = ?")
        params.append(category)
    if ext:
        clauses.append("p.ext = ?")
        params.append(ext)
    if cluster is not None:
        clauses.append("p.cluster = ?")
        params.append(int(cluster))
    if query:
        escaped = (
            query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        )
        clauses.append("p.text LIKE ? ESCAPE '\\'")
        params.append("%" + escaped + "%")
    return clauses, params


def points_payload(
    atlas_db: str,
    method: str,
    top: str = "",
    category: str = "",
    ext: str = "",
    cluster: Optional[int] = None,
    query: str = "",
    limit: int = 30000,
) -> dict:
    con = sqlite3.connect("file:%s?mode=ro" % atlas_db, uri=True)
    con.row_factory = sqlite3.Row
    try:
        clauses, params = _filter_sql(top, category, ext, cluster, query)
        where = " AND ".join(clauses) if clauses else "1"
        total = con.execute(
            "SELECT COUNT(*) AS n FROM points p JOIN coords c "
            "ON c.id = p.id AND c.method = ? WHERE %s" % where,
            [method] + params,
        ).fetchone()["n"]
        rows = con.execute(
            """SELECT p.id, p.path, p.chunk_index, p.top, p.ext, p.category,
                      p.chars, p.cluster, p.cluster_prob,
                      c.x, c.y, c.z
                 FROM points p
                 JOIN coords c ON c.id = p.id AND c.method = ?
                WHERE %s
                ORDER BY p.id
                LIMIT ?""" % where,
            [method] + params + [max(1, min(int(limit), 50000))],
        ).fetchall()
        return {
            "method": method,
            "matched": int(total),
            "shown": len(rows),
            "ids": [row["id"] for row in rows],
            "x": [row["x"] for row in rows],
            "y": [row["y"] for row in rows],
            "z": [row["z"] for row in rows],
            "paths": [row["path"] for row in rows],
            "chunks": [row["chunk_index"] for row in rows],
            "tops": [row["top"] for row in rows],
            "exts": [row["ext"] for row in rows],
            "categories": [row["category"] for row in rows],
            "chars": [row["chars"] for row in rows],
            "clusters": [row["cluster"] for row in rows],
            "probabilities": [round(row["cluster_prob"], 4) for row in rows],
        }
    finally:
        con.close()


def filters_payload(atlas_db: str) -> dict:
    con = sqlite3.connect("file:%s?mode=ro" % atlas_db, uri=True)
    con.row_factory = sqlite3.Row
    try:
        def values(column):
            return [
                row[0] for row in con.execute(
                    "SELECT DISTINCT %s FROM points ORDER BY %s" % (column, column)
                )
            ]
        return {
            "tops": values("top"),
            "exts": values("ext"),
            "categories": values("category"),
        }
    finally:
        con.close()


def clusters_payload(atlas_db: str) -> dict:
    con = sqlite3.connect("file:%s?mode=ro" % atlas_db, uri=True)
    con.row_factory = sqlite3.Row
    try:
        rows = con.execute(
            """SELECT cluster, size, terms, sample_id, sample_path, sample_text
                 FROM clusters ORDER BY cluster""" 
        ).fetchall()
        clusters = []
        for row in rows:
            try:
                terms = json.loads(row["terms"])
            except (TypeError, ValueError):
                terms = []
            clusters.append({
                "cluster": int(row["cluster"]),
                "size": int(row["size"]),
                "terms": terms,
                "sample_id": row["sample_id"],
                "sample_path": row["sample_path"],
                "sample_text": row["sample_text"] or "",
            })
        return {"clusters": clusters, "total": len(clusters)}
    finally:
        con.close()


# ---------------------------------------------------------------------------
# Multi-view visualisation payload
#
# One request returns compact aggregates for ten deliberately different views.
# Everything is derived from the sampled atlas and respects the same filters as
# the projector, so switching views never re-reads the live index.


def _choose_method(methods: list[str], requested: str, dimensions: int) -> str:
    if requested and requested in methods:
        return requested
    for base in ("umap", "pca", "tsne"):
        candidate = "%s-%dd" % (base, dimensions)
        if candidate in methods:
            return candidate
    return methods[0] if methods else ""


def _visualize_catalog(
    con: sqlite3.Connection, where: str, params: list
) -> list[dict]:
    rows = con.execute(
        "SELECT p.cluster AS cluster, COUNT(*) AS n FROM points p "
        "WHERE %s GROUP BY p.cluster" % where,
        params,
    ).fetchall()
    counts = {int(row["cluster"]): int(row["n"]) for row in rows}
    meta: dict[int, dict] = {}
    for row in con.execute(
        "SELECT cluster, terms, sample_path, sample_text FROM clusters"
    ):
        try:
            terms = json.loads(row["terms"])
        except (TypeError, ValueError):
            terms = []
        meta[int(row["cluster"])] = {
            "terms": terms,
            "sample_path": row["sample_path"],
            "sample_text": (row["sample_text"] or "")[:600],
        }
    ordered = sorted(
        counts, key=lambda cluster: (cluster == -1, -counts[cluster], cluster)
    )
    catalog = []
    for cluster in ordered:
        info = meta.get(cluster, {})
        catalog.append({
            "cluster": cluster,
            "size": counts[cluster],
            "terms": info.get("terms", []),
            "sample_path": info.get("sample_path"),
            "sample_text": info.get("sample_text", ""),
        })
    return catalog


def _cluster_label(item: dict) -> str:
    if item["cluster"] == -1:
        return "noise (-1)"
    return "cluster %d" % item["cluster"]


def _wordcloud_rows(catalog: list[dict], limit: int = 140) -> list[dict]:
    aggregated: dict[str, dict] = {}
    for item in catalog:
        # Noise terms are keywords from outliers rather than a topic; keeping
        # them would drown the real clusters in the cloud.
        if item["cluster"] == -1:
            continue
        for rank, term in enumerate(item["terms"]):
            # Very short abbreviations and long compound tokens (file-format
            # identifiers, hashes and OCR noise) dominate the canvas without
            # helping navigation.
            if len(term) < 4 or len(term) > 18:
                continue
            # Drop OCR/code debris such as ``fbf``, ``ldkgg`` or ``tgz``.
            if not VOWEL_RE.search(term) or CONSONANT_RUN_RE.search(term):
                continue
            weight = item["size"] / float(rank + 2)
            entry = aggregated.get(term)
            if entry is None:
                entry = {
                    "term": term,
                    "weight": 0.0,
                    "cluster": item["cluster"],
                    "best": 0.0,
                }
                aggregated[term] = entry
            entry["weight"] += weight
            if weight > entry["best"]:
                entry["best"] = weight
                entry["cluster"] = item["cluster"]
    ordered = sorted(
        aggregated.values(), key=lambda item: (-item["weight"], item["term"])
    )
    return [
        {
            "term": item["term"],
            "weight": round(item["weight"], 2),
            "cluster": item["cluster"],
        }
        for item in ordered[:limit]
    ]


def _spectral_coords(similarity: np.ndarray) -> np.ndarray:
    """Three-dimensional classical-MDS layout for the cluster graph."""
    count = similarity.shape[0]
    if count == 0:
        return np.zeros((0, 3), dtype=np.float64)
    if count < 3:
        output = np.zeros((count, 3), dtype=np.float64)
        if count == 2:
            output[1, 0] = 1.0
        return output
    affinity = np.clip((similarity + 1.0) / 2.0, 0.0, 1.0)
    np.fill_diagonal(affinity, 1.0)
    distance = 1.0 - affinity
    centering = np.eye(count) - np.ones((count, count)) / count
    gram = -0.5 * centering @ distance @ centering
    values, vectors = np.linalg.eigh(gram)
    order = np.argsort(values)[::-1][:3]
    coords = vectors[:, order] * np.sqrt(np.clip(values[order], 0.0, None))
    if coords.shape[1] < 3:
        coords = np.pad(coords, ((0, 0), (0, 3 - coords.shape[1])))
    scale = float(np.nanmax(np.abs(coords)))
    if np.isfinite(scale) and scale > 1e-9:
        coords = coords / scale
    if not np.isfinite(coords).all() or float(np.nanmax(np.abs(coords))) < 1e-9:
        angles = np.linspace(0.0, 2.0 * math.pi, count, endpoint=False)
        coords = np.column_stack([
            np.cos(angles),
            np.sin(angles),
            np.linspace(-0.5, 0.5, count),
        ])
    return coords


def _network_payload(
    con: sqlite3.Connection,
    method: str,
    where: str,
    params: list,
    catalog: list[dict],
) -> dict:
    empty = {"nodes": [], "links": [], "layout": "none", "method": method}
    if not method:
        return empty
    rows = con.execute(
        """SELECT p.id, p.cluster, p.vector, c.x, c.y, c.z
             FROM points p
             JOIN coords c ON c.id = p.id AND c.method = ?
            WHERE %s""" % where,
        [method] + params,
    ).fetchall()
    if not rows:
        return empty
    buckets: dict[int, list[tuple]] = defaultdict(list)
    for row in rows:
        vector = np.frombuffer(row["vector"], dtype=np.float32)
        if vector.size == 0:
            continue
        buckets[int(row["cluster"])].append((
            vector, float(row["x"]), float(row["y"]), float(row["z"])
        ))
    present = [item for item in catalog if item["cluster"] in buckets]
    if not present:
        return empty
    centroids = []
    positions = []
    for item in present:
        members = buckets[item["cluster"]]
        centroids.append(np.mean(np.vstack([entry[0] for entry in members]), axis=0))
        positions.append(np.mean(
            np.asarray([[entry[1], entry[2], entry[3]] for entry in members]),
            axis=0,
        ))
    matrix = np.vstack(centroids).astype(np.float64)
    matrix /= np.maximum(np.linalg.norm(matrix, axis=1, keepdims=True), 1e-12)
    similarity = matrix @ matrix.T
    coords = np.asarray(positions, dtype=np.float64)
    z_spread = float(np.nanmax(coords[:, 2]) - np.nanmin(coords[:, 2]))
    if method.endswith("-3d") or z_spread > 1e-9:
        layout = "projection"
        # UMAP/PCA coordinates often occupy a tiny part of the scene.  Centre
        # and robust-scale them so the graph fills the viewport instead of
        # collapsing into a knot in the middle.
        coords = coords - np.nanmedian(coords, axis=0)
        scale = float(np.nanpercentile(np.abs(coords), 98))
        if np.isfinite(scale) and scale > 1e-9:
            coords = np.clip(coords / scale, -1.2, 1.2)
    else:
        layout = "spectral"
        coords = _spectral_coords(similarity)

    links = []
    seen = set()
    for source in range(len(present)):
        added = 0
        for target in np.argsort(-similarity[source]):
            target = int(target)
            if target == source:
                continue
            low, high = sorted((source, target))
            if (low, high) in seen:
                continue
            seen.add((low, high))
            links.append({
                "source": low,
                "target": high,
                "weight": round(float(similarity[source, target]), 4),
            })
            added += 1
            if added >= 2:
                break
    links.sort(key=lambda link: (-link["weight"], link["source"], link["target"]))

    nodes = []
    for index, item in enumerate(present):
        nodes.append({
            "id": item["cluster"],
            "cluster": item["cluster"],
            "label": _cluster_label(item),
            "terms": item["terms"],
            "size": item["size"],
            "x": round(float(coords[index][0]), 5),
            "y": round(float(coords[index][1]), 5),
            "z": round(float(coords[index][2]), 5),
            "sample_path": item["sample_path"],
            "sample_text": item["sample_text"],
        })
    return {
        "nodes": nodes,
        "links": links,
        "layout": layout,
        "method": method,
    }


def _treemap_payload(
    con: sqlite3.Connection,
    where: str,
    params: list,
    tops: list[dict],
    max_tops: int = 18,
    max_categories: int = 8,
    max_clusters: int = 6,
) -> dict:
    rows = con.execute(
        "SELECT p.top AS top, p.category AS category, p.cluster AS cluster, "
        "COUNT(*) AS n FROM points p WHERE %s GROUP BY 1, 2, 3" % where,
        params,
    ).fetchall()
    if not rows:
        return {"labels": [], "parents": [], "values": [], "ids": [],
                "depths": [], "groups": [], "clusters": [], "truncated": False}
    keep = {row["name"] for row in tops[:max_tops]}
    tree: dict[str, dict] = {}
    for row in rows:
        top_name = row["top"]
        if top_name not in keep:
            continue
        category = row["category"] or "(none)"
        node = tree.setdefault(top_name, {"n": 0, "categories": {}})
        node["n"] += int(row["n"])
        branch = node["categories"].setdefault(category, {"n": 0, "clusters": {}})
        branch["n"] += int(row["n"])
        cluster = int(row["cluster"])
        branch["clusters"][cluster] = branch["clusters"].get(cluster, 0) + int(row["n"])
    labels: list[str] = []
    parents: list[str] = []
    values: list[int] = []
    ids: list[str] = []
    depths: list[int] = []
    groups: list[str] = []
    cluster_ids: list[Optional[int]] = []
    truncated = len(tops) > max_tops

    def add(
        label: str, parent: str, value: int, node_id: str, depth: int,
        group: str, cluster: Optional[int] = None,
    ) -> None:
        labels.append(label)
        parents.append(parent)
        values.append(value)
        ids.append(node_id)
        depths.append(depth)
        groups.append(group)
        cluster_ids.append(cluster)

    for top_name, top_node in sorted(
        tree.items(), key=lambda item: (-item[1]["n"], item[0])
    ):
        top_id = "top:" + top_name
        add(top_name, "", top_node["n"], top_id, 0, top_name)
        categories = sorted(
            top_node["categories"].items(), key=lambda item: (-item[1]["n"], item[0])
        )
        for category, branch in categories[:max_categories]:
            category_id = top_id + "/cat:" + category
            add(category, top_id, branch["n"], category_id, 1, top_name)
            clusters = sorted(
                branch["clusters"].items(),
                key=lambda item: (-item[1], item[0]),
            )
            for cluster, count in clusters[:max_clusters]:
                label = "cluster %d" % cluster if cluster >= 0 else "noise"
                add(
                    label,
                    category_id,
                    count,
                    category_id + "/cluster:" + str(cluster),
                    2,
                    top_name,
                    cluster,
                )
            rest = sum(count for _cluster, count in clusters[max_clusters:])
            if rest:
                truncated = True
                add(
                    "other clusters",
                    category_id,
                    rest,
                    category_id + "/cluster:~other",
                    2,
                    top_name,
                )
        rest_categories = sum(
            branch["n"] for _category, branch in categories[max_categories:]
        )
        if rest_categories:
            truncated = True
            add(
                "other categories",
                top_id,
                rest_categories,
                top_id + "/cat:~other",
                1,
                top_name,
            )
    return {
        "labels": labels,
        "parents": parents,
        "values": values,
        "ids": ids,
        "depths": depths,
        "groups": groups,
        "clusters": cluster_ids,
        "truncated": truncated,
    }


def _sunburst_payload(
    con: sqlite3.Connection,
    where: str,
    params: list,
    tops: list[dict],
    max_tops: int = 16,
) -> dict:
    rows = con.execute(
        "SELECT p.top AS top, p.category AS category, COUNT(*) AS n "
        "FROM points p WHERE %s GROUP BY 1, 2" % where,
        params,
    ).fetchall()
    if not rows:
        return {"labels": [], "parents": [], "values": [], "ids": [],
                "depths": [], "groups": [], "truncated": False}
    keep = {row["name"] for row in tops[:max_tops]}
    tree: dict[str, dict] = {}
    for row in rows:
        top_name = row["top"]
        if top_name not in keep:
            continue
        node = tree.setdefault(top_name, {"n": 0, "categories": {}})
        node["n"] += int(row["n"])
        category = row["category"] or "(none)"
        node["categories"][category] = (
            node["categories"].get(category, 0) + int(row["n"])
        )
    labels: list[str] = []
    parents: list[str] = []
    values: list[int] = []
    ids: list[str] = []
    depths: list[int] = []
    groups: list[str] = []
    for top_name, top_node in sorted(
        tree.items(), key=lambda item: (-item[1]["n"], item[0])
    ):
        top_id = "top:" + top_name
        labels.append(top_name)
        parents.append("")
        values.append(top_node["n"])
        ids.append(top_id)
        depths.append(0)
        groups.append(top_name)
        for category, count in sorted(
            top_node["categories"].items(), key=lambda item: (-item[1], item[0])
        ):
            labels.append(category)
            parents.append(top_id)
            values.append(count)
            ids.append(top_id + "/cat:" + category)
            depths.append(1)
            groups.append(top_name)
    return {
        "labels": labels,
        "parents": parents,
        "values": values,
        "ids": ids,
        "depths": depths,
        "groups": groups,
        "truncated": len(tops) > max_tops,
    }


def _heatmap_payload(
    con: sqlite3.Connection,
    where: str,
    params: list,
    catalog: list[dict],
    tops: list[dict],
    max_tops: int = 14,
    max_clusters: int = 24,
) -> dict:
    if not catalog:
        return {"x": [], "y": [], "z": [], "cluster_ids": [], "max": 0}
    names = [row["name"] for row in tops[:max_tops]]
    other_tops = len(tops) > max_tops
    non_noise = [item for item in catalog if item["cluster"] != -1]
    noise = [item for item in catalog if item["cluster"] == -1]
    room = max(1, max_clusters - (1 if noise else 0))
    selected = non_noise[:room] + (noise if noise else [])
    selected_ids = {item["cluster"]: index for index, item in enumerate(selected)}
    other_clusters = len(catalog) > len(selected)
    x_labels = names + (["(other folders)"] if other_tops else [])
    y_labels = [
        _cluster_label(item) + (
            " · " + " · ".join(item["terms"][:2]) if item["terms"] else ""
        )
        for item in selected
    ]
    if other_clusters:
        y_labels.append("other clusters")
    grid = [[0 for _ in x_labels] for _ in y_labels]
    rows = con.execute(
        "SELECT p.cluster AS cluster, p.top AS top, COUNT(*) AS n "
        "FROM points p WHERE %s GROUP BY 1, 2" % where,
        params,
    ).fetchall()
    for row in rows:
        cluster = int(row["cluster"])
        row_index = selected_ids.get(cluster)
        if row_index is None:
            if not other_clusters:
                continue
            row_index = len(selected)
        top_name = row["top"]
        column = names.index(top_name) if top_name in names else (
            len(names) if other_tops else None
        )
        if column is None:
            continue
        grid[row_index][column] += int(row["n"])
    return {
        "x": x_labels,
        "y": y_labels,
        "z": grid,
        "cluster_ids": [item["cluster"] for item in selected] + (
            [None] if other_clusters else []
        ),
        "max": max((max(line) for line in grid), default=0),
        "other_tops": other_tops,
        "other_clusters": other_clusters,
    }


def _sankey_payload(
    con: sqlite3.Connection,
    where: str,
    params: list,
    catalog: list[dict],
    max_categories: int = 10,
    max_exts: int = 10,
    max_clusters: int = 10,
) -> dict:
    category_rows = con.execute(
        "SELECT p.category AS name, COUNT(*) AS n FROM points p "
        "WHERE %s GROUP BY p.category ORDER BY n DESC" % where,
        params,
    ).fetchall()
    ext_rows = con.execute(
        "SELECT p.ext AS name, COUNT(*) AS n FROM points p "
        "WHERE %s GROUP BY p.ext ORDER BY n DESC" % where,
        params,
    ).fetchall()
    categories = [row["name"] or "(none)" for row in category_rows]
    extensions = [row["name"] or "(none)" for row in ext_rows]
    category_keep = set(categories[:max_categories])
    ext_keep = set(extensions[:max_exts])
    non_noise = [item["cluster"] for item in catalog if item["cluster"] != -1]
    noise = [item["cluster"] for item in catalog if item["cluster"] == -1]
    cluster_keep = set(non_noise[:max_clusters]) | set(noise)
    other_categories = len(categories) > max_categories
    other_extensions = len(extensions) > max_exts
    other_clusters = any(
        item["cluster"] not in cluster_keep for item in catalog
    )

    labels: list[str] = []
    stages: list[int] = []
    cluster_ids: list[Optional[int]] = []
    node_ids: dict[tuple, int] = {}

    def ensure(
        stage: int, key: str, label: str, cluster: Optional[int] = None
    ) -> int:
        identity = (stage, key)
        if identity not in node_ids:
            node_ids[identity] = len(labels)
            labels.append(label)
            stages.append(stage)
            cluster_ids.append(cluster)
        return node_ids[identity]

    for category in categories[:max_categories]:
        ensure(0, category, "category · " + category)
    if other_categories:
        ensure(0, "__other__", "category · other")
    for extension in extensions[:max_exts]:
        ensure(1, extension, "ext · " + extension)
    if other_extensions:
        ensure(1, "__other__", "ext · other")
    for item in catalog:
        if item["cluster"] not in cluster_keep:
            continue
        label = _cluster_label(item)
        if item["terms"]:
            label += " · " + " · ".join(item["terms"][:3])
        ensure(2, str(item["cluster"]), label, item["cluster"])
    if other_clusters:
        ensure(2, "__other__", "other clusters")

    flows: dict[tuple[int, int], int] = {}
    for row in con.execute(
        "SELECT p.category AS a, p.ext AS b, COUNT(*) AS n FROM points p "
        "WHERE %s GROUP BY 1, 2" % where,
        params,
    ):
        first = row["a"] or "(none)"
        second = row["b"] or "(none)"
        if first not in category_keep:
            first = "__other__"
        if second not in ext_keep:
            second = "__other__"
        source = node_ids.get((0, first))
        target = node_ids.get((1, second))
        if source is None or target is None:
            continue
        flows[(source, target)] = flows.get((source, target), 0) + int(row["n"])
    for row in con.execute(
        "SELECT p.ext AS a, p.cluster AS b, COUNT(*) AS n FROM points p "
        "WHERE %s GROUP BY 1, 2" % where,
        params,
    ):
        first = row["a"] or "(none)"
        if first not in ext_keep:
            first = "__other__"
        cluster = int(row["b"])
        if cluster not in cluster_keep:
            cluster = "__other__"
        source = node_ids.get((1, first))
        target = node_ids.get((2, str(cluster)))
        if source is None or target is None:
            continue
        flows[(source, target)] = flows.get((source, target), 0) + int(row["n"])
    links = [
        {"source": source, "target": target, "value": value}
        for (source, target), value in sorted(flows.items())
        if value > 0
    ]
    return {
        "labels": labels,
        "stages": stages,
        "cluster_ids": cluster_ids,
        "links": links,
        "other_categories": other_categories,
        "other_extensions": other_extensions,
        "other_clusters": other_clusters,
    }


def _density_payload(
    con: sqlite3.Connection,
    method: str,
    where: str,
    params: list,
) -> dict:
    empty = {
        "x": [], "y": [], "z": [], "zmax": 1, "bins": 0,
        "method": method, "shown": 0,
    }
    if not method:
        return empty
    rows = con.execute(
        """SELECT c.x AS x, c.y AS y
             FROM points p
             JOIN coords c ON c.id = p.id AND c.method = ?
            WHERE %s""" % where,
        [method] + params,
    ).fetchall()
    if len(rows) < 2:
        return dict(empty, shown=len(rows))
    x = np.asarray([row["x"] for row in rows], dtype=np.float64)
    y = np.asarray([row["y"] for row in rows], dtype=np.float64)
    finite = np.isfinite(x) & np.isfinite(y)
    x = x[finite]
    y = y[finite]
    if x.size < 2:
        return dict(empty, shown=int(x.size))
    low_x, high_x = np.percentile(x, [0.5, 99.5])
    low_y, high_y = np.percentile(y, [0.5, 99.5])
    if not np.isfinite(low_x) or not np.isfinite(high_x) or high_x <= low_x:
        low_x, high_x = float(x.min()) - 0.5, float(x.max()) + 0.5
    if not np.isfinite(low_y) or not np.isfinite(high_y) or high_y <= low_y:
        low_y, high_y = float(y.min()) - 0.5, float(y.max()) + 0.5
    bins = 64 if x.size >= 500 else max(12, min(32, int(math.sqrt(x.size) * 2)))
    counts, x_edges, y_edges = np.histogram2d(
        x, y, bins=bins, range=[[low_x, high_x], [low_y, high_y]]
    )
    positive = counts[counts > 0]
    zmax = float(np.percentile(positive, 98)) if positive.size else 1.0
    return {
        "x": ((x_edges[:-1] + x_edges[1:]) / 2.0).tolist(),
        "y": ((y_edges[:-1] + y_edges[1:]) / 2.0).tolist(),
        "z": counts.T.tolist(),
        "zmax": max(1.0, zmax),
        "bins": bins,
        "method": method,
        "shown": int(x.size),
    }


def _bubble_payload(
    con: sqlite3.Connection,
    where: str,
    params: list,
    limit: int = 40,
) -> dict:
    rows = con.execute(
        """SELECT p.top AS top, COUNT(*) AS n,
                  AVG(p.chars) AS avg_chars, AVG(p.cluster_prob) AS avg_prob
             FROM points p WHERE %s
            GROUP BY p.top ORDER BY n DESC LIMIT ?""" % where,
        params + [limit + 1],
    ).fetchall()
    if not rows:
        return {"folders": [], "truncated": False}
    dominant: dict[str, tuple[str, int]] = {}
    for row in con.execute(
        "SELECT p.top AS top, p.category AS category, COUNT(*) AS n "
        "FROM points p WHERE %s GROUP BY 1, 2" % where,
        params,
    ):
        current = dominant.get(row["top"])
        if current is None or int(row["n"]) > current[1]:
            dominant[row["top"]] = (row["category"] or "(none)", int(row["n"]))
    folders = []
    for row in rows[:limit]:
        top_name = row["top"] or "(root)"
        folders.append({
            "top": top_name,
            "count": int(row["n"]),
            "avg_chars": round(float(row["avg_chars"] or 0), 1),
            "avg_prob": round(float(row["avg_prob"] or 0), 4),
            "category": dominant.get(row["top"], ("(none)", 0))[0],
        })
    return {"folders": folders, "truncated": len(rows) > limit}


def _violin_payload(
    con: sqlite3.Connection,
    where: str,
    params: list,
    catalog: list[dict],
) -> dict:
    rows = con.execute(
        "SELECT p.cluster AS cluster, p.cluster_prob AS prob "
        "FROM points p WHERE %s" % where,
        params,
    )
    values: dict[int, list[float]] = defaultdict(list)
    for row in rows:
        values[int(row["cluster"])].append(round(float(row["prob"]), 4))
    series = []
    for item in catalog:
        samples = values.get(item["cluster"], [])
        if not samples:
            continue
        series.append({
            "cluster": item["cluster"],
            "terms": item["terms"],
            "size": len(samples),
            "values": samples,
        })
    return {"series": series}


def visualize_payload(
    atlas_db: str,
    method: str = "",
    top: str = "",
    category: str = "",
    ext: str = "",
    query: str = "",
) -> dict:
    """Aggregates for the ten visualisation variants on one page."""
    con = sqlite3.connect("file:%s?mode=ro" % atlas_db, uri=True)
    con.row_factory = sqlite3.Row
    try:
        methods = [
            row[0] for row in con.execute(
                "SELECT DISTINCT method FROM coords ORDER BY method"
            )
        ]
        network_method = _choose_method(
            methods, method if method.endswith("-3d") else "", 3
        )
        density_method = _choose_method(methods, method, 2)
        clauses, params = _filter_sql(top, category, ext, None, query)
        where = " AND ".join(clauses) if clauses else "1"
        total = int(
            con.execute(
                "SELECT COUNT(*) AS n FROM points p WHERE %s" % where, params
            ).fetchone()["n"]
        )
        catalog = _visualize_catalog(con, where, params)
        tops = [
            {"name": row["name"] or "(root)", "count": int(row["n"])}
            for row in con.execute(
                "SELECT p.top AS name, COUNT(*) AS n FROM points p "
                "WHERE %s GROUP BY p.top ORDER BY n DESC" % where,
                params,
            )
        ]
        return {
            "total": total,
            "methods": methods,
            "network_method": network_method,
            "density_method": density_method,
            "clusters": catalog,
            "tops": tops,
            "wordcloud": _wordcloud_rows(catalog),
            "network": _network_payload(
                con, network_method, where, params, catalog
            ),
            "treemap": _treemap_payload(con, where, params, tops),
            "sunburst": _sunburst_payload(con, where, params, tops),
            "heatmap": _heatmap_payload(con, where, params, catalog, tops),
            "sankey": _sankey_payload(con, where, params, catalog),
            "density": _density_payload(con, density_method, where, params),
            "bubbles": _bubble_payload(con, where, params),
            "violin": _violin_payload(con, where, params, catalog),
        }
    finally:
        con.close()


def chunk_payload(atlas_db: str, chunk_id: int) -> Optional[dict]:
    con = sqlite3.connect("file:%s?mode=ro" % atlas_db, uri=True)
    con.row_factory = sqlite3.Row
    try:
        row = con.execute(
            """SELECT id, path, chunk_index, top, ext, category, chars, cluster,
                      cluster_prob, text
                 FROM points WHERE id = ?""",
            (int(chunk_id),),
        ).fetchone()
        if row is None:
            return None
        return {
            "id": row["id"],
            "path": row["path"],
            "chunk_index": row["chunk_index"],
            "top": row["top"],
            "ext": row["ext"],
            "category": row["category"],
            "chars": row["chars"],
            "cluster": row["cluster"],
            "cluster_prob": row["cluster_prob"],
            "text": row["text"],
        }
    finally:
        con.close()


def neighbors(atlas_db: str, chunk_id: int, limit: int = 12) -> dict:
    con = sqlite3.connect("file:%s?mode=ro" % atlas_db, uri=True)
    con.row_factory = sqlite3.Row
    try:
        rows = con.execute(
            "SELECT id, path, chunk_index, cluster, vector FROM points"
        ).fetchall()
        target = None
        ids: list[int] = []
        matrix = []
        for row in rows:
            ids.append(int(row["id"]))
            matrix.append(np.frombuffer(row["vector"], dtype=np.float32))
            if int(row["id"]) == int(chunk_id):
                target = matrix[-1]
        if target is None or not matrix:
            return {"id": chunk_id, "neighbors": []}
        matrix_array = np.vstack(matrix).astype(np.float32)
        norm = np.linalg.norm(matrix_array, axis=1, keepdims=True)
        matrix_array = matrix_array / np.maximum(norm, 1e-12)
        target = target / max(float(np.linalg.norm(target)), 1e-12)
        scores = matrix_array @ target
        order = np.argsort(-scores)
        output = []
        for index in order:
            if len(output) >= max(1, min(int(limit), 50)):
                break
            if ids[index] == int(chunk_id):
                continue
            row = rows[index]
            output.append({
                "id": ids[index],
                "path": row["path"],
                "chunk": row["chunk_index"],
                "cluster": row["cluster"],
                "similarity": round(float(scores[index]), 4),
            })
        return {"id": int(chunk_id), "neighbors": output}
    finally:
        con.close()


def export_vectors(atlas_db: str) -> Iterable[tuple[int, np.ndarray]]:
    con = sqlite3.connect("file:%s?mode=ro" % atlas_db, uri=True)
    try:
        rows = con.execute("SELECT id, vector FROM points ORDER BY id")
        for chunk_id, blob in rows:
            yield int(chunk_id), np.frombuffer(blob, dtype=np.float32)
    finally:
        con.close()


def export_rows(
    atlas_db: str, method: str, include_text: bool = False
) -> Iterable[dict]:
    columns = (
        "p.id, p.path, p.chunk_index, p.top, p.ext, p.category, p.chars, "
        "p.cluster, c.x, c.y, c.z"
    )
    if include_text:
        columns += ", p.text"
    con = sqlite3.connect("file:%s?mode=ro" % atlas_db, uri=True)
    con.row_factory = sqlite3.Row
    try:
        try:
            rows = con.execute(
                "SELECT %s FROM points p "
                "LEFT JOIN coords c ON c.id = p.id AND c.method = ? "
                "ORDER BY p.id" % columns,
                (method,),
            )
        except sqlite3.Error:
            fallback = columns.replace("c.x, c.y, c.z", "NULL AS x, NULL AS y, NULL AS z")
            rows = con.execute(
                "SELECT %s FROM points p ORDER BY p.id" % fallback
            )
        for row in rows:
            yield dict(row)
    finally:
        con.close()


def full_chunk_count(atlas_db: str) -> int:
    try:
        con = sqlite3.connect("file:%s?mode=ro" % atlas_db, uri=True)
        try:
            return int(
                con.execute("SELECT COUNT(*) FROM points").fetchone()[0]
            )
        finally:
            con.close()
    except sqlite3.Error:
        return 0
