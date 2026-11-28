"""Chunking, full-text search, embeddings and hybrid retrieval."""

from __future__ import annotations

import logging
import os
import posixpath
import re
import sqlite3
import threading
import time
from typing import Iterable, Optional

from ai_config import AISettings
from ai_extract import (
    ARCHIVE_EXTS,
    IMAGE_EXTS,
    MAIL_EXTS,
    MEDIA_EXTS,
    OFFICE_EXTS,
    PDF_EXTS,
    SQLITE_EXTS,
    TEXT_EXTS,
)

LOG = logging.getLogger("tank-index.ai")

VEC_AVAILABLE = False
_MODEL = None
_MODEL_LOCK = threading.Lock()
_COVERAGE_LOCK = threading.Lock()
_COVERAGE_CACHE = (0.0, None)


def load_vec(con: sqlite3.Connection) -> bool:
    """Load the sqlite-vec extension into one connection."""
    global VEC_AVAILABLE
    try:
        import sqlite_vec

        con.enable_load_extension(True)
        sqlite_vec.load(con)
        con.enable_load_extension(False)
        VEC_AVAILABLE = True
        return True
    except Exception as exc:  # noqa: BLE001 - semantic search is optional
        LOG.warning("sqlite-vec unavailable: %s", exc)
        VEC_AVAILABLE = False
        return False


def _chunk_signature(cfg: AISettings) -> str:
    return "%d:%d:%d" % (cfg.chunk_chars, cfg.chunk_overlap, cfg.max_chunks)


def priority(ext: str) -> int:
    ext = (ext or "").lower().lstrip(".")
    if ext in TEXT_EXTS:
        return 0
    if ext in PDF_EXTS | OFFICE_EXTS | MAIL_EXTS:
        return 1
    if ext in ARCHIVE_EXTS:
        return 2
    if ext in IMAGE_EXTS:
        return 3
    if ext in MEDIA_EXTS:
        return 4
    if ext in SQLITE_EXTS:
        return 5
    return 6


def _priority_case(column: str) -> str:
    groups = (
        (0, TEXT_EXTS),
        (1, PDF_EXTS | OFFICE_EXTS | MAIL_EXTS),
        (2, ARCHIVE_EXTS),
        (3, IMAGE_EXTS),
        (4, MEDIA_EXTS),
        (5, SQLITE_EXTS),
    )
    parts = []
    for value, extensions in groups:
        quoted = ",".join(
            "'%s'" % extension.replace("'", "''")
            for extension in sorted(extensions)
        )
        parts.append("WHEN %s IN (%s) THEN %d" % (column, quoted, value))
    return "CASE " + " ".join(parts) + " ELSE 6 END"


def _exclude_condition(column: str, cfg: AISettings) -> str:
    clauses = []
    for value in tuple(cfg.exclude_names) + tuple(cfg.exclude_paths):
        literal = value.strip("/").replace("'", "''")
        if literal:
            clauses.append(
                "instr('/' || %s || '/', '/%s/') = 0" % (column, literal)
            )
    return " AND ".join(clauses) if clauses else "1"


def init_schema(con: sqlite3.Connection, cfg: AISettings) -> None:
    """Create AI tables and reset derived data when settings change."""
    global VEC_AVAILABLE

    con.execute(
        """
        CREATE TABLE IF NOT EXISTS chunks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          path TEXT NOT NULL,
          chunk_index INTEGER NOT NULL,
          chars INTEGER NOT NULL,
          embedded INTEGER NOT NULL DEFAULT 0,
          created_at REAL NOT NULL,
          UNIQUE(path, chunk_index)
        )
        """
    )
    con.execute("CREATE INDEX IF NOT EXISTS chunks_path ON chunks(path)")
    con.execute("CREATE INDEX IF NOT EXISTS chunks_embedded ON chunks(embedded)")
    con.execute(
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
          text,
          tokenize = 'unicode61 remove_diacritics 2'
        )
        """
    )
    for view in (
        "ai_coverage_by_top", "ai_coverage_by_ext", "ai_embedded_by_top",
        "ai_embedded_by_ext", "ai_skipped_reasons", "ai_hardlink_duplicates",
    ):
        con.execute("DROP VIEW IF EXISTS %s" % view)
    con.execute(
        """
        CREATE VIEW ai_coverage_by_top AS
        SELECT f.top AS name,
               COUNT(*) AS files,
               SUM(d.path IS NULL) AS missing,
               SUM(d.status = 'ok') AS ok,
               SUM(d.status = 'pending') AS pending,
               SUM(d.status = 'skipped') AS skipped,
               SUM(d.status = 'error') AS error,
               SUM(d.status = 'excluded') AS excluded,
               COALESCE(SUM(d.chunks), 0) AS chunks,
               COALESCE(SUM(d.ocr), 0) AS ocr,
               COALESCE(SUM(f.size), 0) AS bytes,
               COALESCE(SUM(CASE WHEN d.status = 'pending' THEN f.size ELSE 0 END), 0) AS pending_bytes
          FROM files f
          LEFT JOIN documents d ON d.path = f.path
         WHERE f.is_dir = 0 AND f.is_symlink = 0
         GROUP BY f.top
        """
    )
    con.execute(
        """
        CREATE VIEW ai_coverage_by_ext AS
        SELECT f.ext AS name,
               COUNT(*) AS files,
               SUM(d.path IS NULL) AS missing,
               SUM(d.status = 'ok') AS ok,
               SUM(d.status = 'pending') AS pending,
               SUM(d.status = 'skipped') AS skipped,
               SUM(d.status = 'error') AS error,
               SUM(d.status = 'excluded') AS excluded,
               COALESCE(SUM(d.chunks), 0) AS chunks,
               COALESCE(SUM(d.ocr), 0) AS ocr,
               COALESCE(SUM(f.size), 0) AS bytes,
               COALESCE(SUM(CASE WHEN d.status = 'pending' THEN f.size ELSE 0 END), 0) AS pending_bytes
          FROM files f
          LEFT JOIN documents d ON d.path = f.path
         WHERE f.is_dir = 0 AND f.is_symlink = 0
         GROUP BY f.ext
        """
    )
    con.execute(
        """
        CREATE VIEW ai_embedded_by_top AS
        SELECT f.top AS name,
               COUNT(c.id) AS chunks,
               COALESCE(SUM(c.embedded), 0) AS embedded
          FROM chunks c
          JOIN files f ON f.path = c.path
         GROUP BY f.top
        """
    )
    con.execute(
        """
        CREATE VIEW ai_embedded_by_ext AS
        SELECT f.ext AS name,
               COUNT(c.id) AS chunks,
               COALESCE(SUM(c.embedded), 0) AS embedded
          FROM chunks c
          JOIN files f ON f.path = c.path
         GROUP BY f.ext
        """
    )
    con.execute(
        """
        CREATE VIEW ai_skipped_reasons AS
        SELECT COALESCE(error, '(none)') AS reason, COUNT(*) AS documents
          FROM documents
         WHERE status IN ('skipped', 'error', 'excluded')
         GROUP BY reason
        """
    )
    con.execute(
        """
        CREATE VIEW ai_hardlink_duplicates AS
        SELECT dev, inode, COUNT(*) AS paths, SUM(size) AS bytes
          FROM files
         WHERE is_dir = 0 AND is_symlink = 0 AND nlink > 1
         GROUP BY dev, inode
        HAVING COUNT(*) > 1
        """
    )
    con.commit()

    model_row = con.execute(
        "SELECT value FROM meta WHERE key = 'ai_model'"
    ).fetchone()
    sig_row = con.execute(
        "SELECT value FROM meta WHERE key = 'ai_chunk_sig'"
    ).fetchone()
    model = model_row["value"] if model_row else None
    signature = sig_row["value"] if sig_row else None

    if signature is not None and signature != _chunk_signature(cfg):
        LOG.warning("chunk settings changed; queuing documents for re-extraction")
        _delete_all_chunks(con)
        con.execute(
            """UPDATE documents
                  SET status = 'pending', attempts = 0, next_attempt = NULL
                WHERE status IN ('ok', 'skipped', 'error')"""
        )
        con.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('ai_chunk_sig', ?)",
            (_chunk_signature(cfg),),
        )
        con.commit()
    elif signature is None:
        con.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('ai_chunk_sig', ?)",
            (_chunk_signature(cfg),),
        )
        con.commit()

    if model is not None and model != cfg.model:
        LOG.warning("embedding model changed; re-embedding all chunks")
        if VEC_AVAILABLE:
            try:
                con.execute("DROP TABLE IF EXISTS chunk_vectors")
            except sqlite3.Error:
                pass
        con.execute("UPDATE chunks SET embedded = 0")
        con.commit()
    con.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('ai_model', ?)",
        (cfg.model,),
    )
    con.commit()

    if cfg.embed and load_vec(con):
        try:
            row = con.execute(
                "SELECT sql FROM sqlite_master WHERE name = 'chunk_vectors'"
            ).fetchone()
            if row and ("float[%d]" % cfg.dim) not in (row["sql"] or ""):
                LOG.warning("vector dimension changed; rebuilding vectors")
                con.execute("DROP TABLE chunk_vectors")
                con.execute("UPDATE chunks SET embedded = 0")
            con.execute(
                "CREATE VIRTUAL TABLE IF NOT EXISTS chunk_vectors USING vec0("
                "embedding float[%d])" % cfg.dim
            )
            con.commit()
        except sqlite3.Error as exc:
            LOG.warning("cannot create vector table: %s", exc)
            VEC_AVAILABLE = False
    con.commit()


def _delete_all_chunks(con: sqlite3.Connection) -> None:
    con.execute("DELETE FROM chunks_fts")
    if VEC_AVAILABLE:
        try:
            con.execute("DELETE FROM chunk_vectors")
        except sqlite3.Error:
            pass
    con.execute("DELETE FROM chunks")
    con.commit()


def chunk_text(text: str, cfg: AISettings) -> list[str]:
    """Split text into overlapping windows, preferring paragraph breaks."""
    text = text.strip()
    if not text:
        return []
    chunks: list[str] = []
    start = 0
    length = len(text)
    window = max(cfg.chunk_chars, 200)
    overlap = max(0, min(cfg.chunk_overlap, window // 2))

    while start < length and len(chunks) < cfg.max_chunks:
        end = min(start + window, length)
        if end < length:
            floor = start + int(window * 0.55)
            candidates = [
                text.rfind("\n\n", floor, end),
                text.rfind("\n", floor, end),
                text.rfind(". ", floor, end),
                text.rfind(" ", floor, end),
            ]
            cut = max(candidates)
            if cut > start:
                end = cut + (1 if text[cut:cut + 1] in ". " else 0)
        piece = text[start:end].strip()
        if piece:
            chunks.append(piece)
        if end >= length:
            break
        start = max(end - overlap, start + 1)
    return chunks


def _now() -> float:
    return time.time()


def _bump(con: sqlite3.Connection, key: str, delta: int = 1) -> None:
    if not delta:
        return
    con.execute(
        """INSERT INTO meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = value + excluded.value""",
        (key, int(delta)),
    )


def store_document(
    con: sqlite3.Connection,
    path: str,
    ext: str,
    size: int,
    mtime: float,
    priority: int,
    extraction,
    cfg: AISettings,
) -> int:
    """Replace a document's chunks and FTS rows. Returns the chunk count."""
    pieces = chunk_text(extraction.text, cfg)
    old_ids = [
        row[0]
        for row in con.execute("SELECT id FROM chunks WHERE path = ?", (path,))
    ]
    for start in range(0, len(old_ids), 400):
        batch = old_ids[start:start + 400]
        marks = ",".join("?" for _ in batch)
        con.execute("DELETE FROM chunks_fts WHERE rowid IN (%s)" % marks, batch)
        if VEC_AVAILABLE:
            try:
                con.execute(
                    "DELETE FROM chunk_vectors WHERE rowid IN (%s)" % marks,
                    batch,
                )
            except sqlite3.Error:
                pass
    con.execute("DELETE FROM chunks WHERE path = ?", (path,))

    for index, piece in enumerate(pieces):
        cursor = con.execute(
            """INSERT INTO chunks (path, chunk_index, chars, embedded, created_at)
               VALUES (?, ?, ?, 0, ?)""",
            (path, index, len(piece), _now()),
        )
        con.execute(
            "INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)",
            (cursor.lastrowid, piece),
        )

    con.execute(
        """
        INSERT INTO documents
          (path, source_size, source_mtime, status, ext, priority, extractor,
           chars, chunks, ocr, error, attempts, next_attempt, queued_at,
           extracted_at)
        VALUES (?, ?, ?, 'ok', ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL, ?)
        ON CONFLICT(path) DO UPDATE SET
          source_size = excluded.source_size,
          source_mtime = excluded.source_mtime,
          status = 'ok',
          ext = excluded.ext,
          priority = excluded.priority,
          extractor = excluded.extractor,
          chars = excluded.chars,
          chunks = excluded.chunks,
          ocr = excluded.ocr,
          error = NULL,
          attempts = 0,
          next_attempt = NULL,
          queued_at = NULL,
          extracted_at = excluded.extracted_at
        """,
        (
            path, size, mtime, ext, priority, extraction.extractor,
            len(extraction.text), len(pieces), 1 if extraction.ocr else 0,
            _now(),
        ),
    )
    _bump(con, "ai_extracted_total")
    con.commit()
    return len(pieces)


def mark_skipped(
    con: sqlite3.Connection,
    path: str,
    ext: str,
    size: int,
    mtime: float,
    priority: int,
    reason: str,
) -> None:
    con.execute(
        """
        INSERT INTO documents
          (path, source_size, source_mtime, status, ext, priority, extractor,
           chars, chunks, ocr, error, attempts, next_attempt, queued_at,
           extracted_at)
        VALUES (?, ?, ?, 'skipped', ?, ?, NULL, 0, 0, 0, ?, 0, NULL, NULL, ?)
        ON CONFLICT(path) DO UPDATE SET
          source_size = excluded.source_size,
          source_mtime = excluded.source_mtime,
          status = 'skipped',
          ext = excluded.ext,
          priority = excluded.priority,
          extractor = NULL,
          chars = 0,
          chunks = 0,
          ocr = 0,
          error = excluded.error,
          attempts = 0,
          next_attempt = NULL,
          queued_at = NULL,
          extracted_at = excluded.extracted_at
        """,
        (path, size, mtime, ext, priority, reason[:1000], _now()),
    )
    _bump(con, "ai_skipped_total")
    old_ids = [
        row[0]
        for row in con.execute("SELECT id FROM chunks WHERE path = ?", (path,))
    ]
    if old_ids:
        marks = ",".join("?" for _ in old_ids)
        con.execute("DELETE FROM chunks_fts WHERE rowid IN (%s)" % marks, old_ids)
        if VEC_AVAILABLE:
            try:
                con.execute(
                    "DELETE FROM chunk_vectors WHERE rowid IN (%s)" % marks,
                    old_ids,
                )
            except sqlite3.Error:
                pass
        con.execute("DELETE FROM chunks WHERE path = ?", (path,))
    con.commit()


def mark_error(
    con: sqlite3.Connection,
    path: str,
    ext: str,
    size: int,
    mtime: float,
    priority: int,
    error: str,
    cfg: AISettings,
) -> None:
    row = con.execute(
        "SELECT attempts FROM documents WHERE path = ?", (path,)
    ).fetchone()
    attempts = (row["attempts"] if row else 0) + 1
    backoff = min(cfg.error_backoff * (2 ** max(attempts - 1, 0)), 86400)
    con.execute(
        """
        INSERT INTO documents
          (path, source_size, source_mtime, status, ext, priority, extractor,
           chars, chunks, ocr, error, attempts, next_attempt, queued_at,
           extracted_at)
        VALUES (?, ?, ?, 'error', ?, ?, NULL, 0, 0, 0, ?, ?, ?, NULL, ?)
        ON CONFLICT(path) DO UPDATE SET
          source_size = excluded.source_size,
          source_mtime = excluded.source_mtime,
          status = 'error',
          ext = excluded.ext,
          priority = excluded.priority,
          error = excluded.error,
          attempts = excluded.attempts,
          next_attempt = excluded.next_attempt,
          queued_at = NULL,
          extracted_at = excluded.extracted_at
        """,
        (
            path, size, mtime, ext, priority, error[:2000], attempts,
            _now() + backoff, _now(),
        ),
    )
    _bump(con, "ai_errors_total")
    con.commit()


def rebuild_queue(con: sqlite3.Connection, cfg: AISettings) -> int:
    """Queue new and changed files for extraction in one pass.

    The documents table doubles as the work queue.  This avoids joining and
    sorting 1.3M files on every extraction batch.
    """
    before = con.total_changes
    now = _now()
    exclude = _exclude_condition("f.path", cfg)
    con.execute(
        """
        INSERT INTO documents
          (path, source_size, source_mtime, status, ext, priority,
           extractor, chars, chunks, ocr, error, attempts, next_attempt,
           queued_at, extracted_at)
        SELECT f.path, f.size, f.mtime, 'pending', f.ext, %s,
               NULL, 0, 0, 0, NULL, 0, NULL, ?, NULL
          FROM files f
          LEFT JOIN documents d ON d.path = f.path
         WHERE f.is_dir = 0 AND f.is_symlink = 0
           AND %s
           AND (d.path IS NULL
                OR d.source_mtime != f.mtime
                OR d.source_size != f.size
                OR d.status = 'excluded')
        ON CONFLICT(path) DO UPDATE SET
          source_size = excluded.source_size,
          source_mtime = excluded.source_mtime,
          status = 'pending',
          ext = excluded.ext,
          priority = excluded.priority,
          extractor = NULL,
          chars = 0,
          chunks = 0,
          ocr = 0,
          error = NULL,
          attempts = 0,
          next_attempt = NULL,
          queued_at = excluded.queued_at,
          extracted_at = NULL
        """ % (_priority_case("f.ext"), exclude),
        (now,),
    )
    if exclude != "1":
        con.execute(
            """
            INSERT INTO documents
              (path, source_size, source_mtime, status, ext, priority,
               extractor, chars, chunks, ocr, error, attempts, next_attempt,
               queued_at, extracted_at)
            SELECT f.path, f.size, f.mtime, 'excluded', f.ext, %s,
                   NULL, 0, 0, 0, 'excluded by policy', 0, NULL, NULL, NULL
              FROM files f
              LEFT JOIN documents d ON d.path = f.path
             WHERE f.is_dir = 0 AND f.is_symlink = 0
               AND NOT (%s)
               AND (d.path IS NULL
                    OR d.source_mtime != f.mtime
                    OR d.source_size != f.size
                    OR d.status != 'excluded')
            ON CONFLICT(path) DO UPDATE SET
              source_size = excluded.source_size,
              source_mtime = excluded.source_mtime,
              status = 'excluded',
              ext = excluded.ext,
              priority = excluded.priority,
              extractor = NULL,
              chars = 0,
              chunks = 0,
              ocr = 0,
              error = 'excluded by policy',
              attempts = 0,
              next_attempt = NULL,
              queued_at = NULL,
              extracted_at = NULL
            """ % (_priority_case("f.ext"), exclude)
        )
        con.execute(
            """DELETE FROM chunks_fts WHERE rowid IN
                 (SELECT c.id FROM chunks c
                    JOIN documents d ON d.path = c.path
                   WHERE d.status = 'excluded')"""
        )
        if VEC_AVAILABLE:
            try:
                con.execute(
                    """DELETE FROM chunk_vectors WHERE rowid IN
                         (SELECT c.id FROM chunks c
                            JOIN documents d ON d.path = c.path
                           WHERE d.status = 'excluded')"""
                )
            except sqlite3.Error:
                pass
        con.execute(
            """DELETE FROM chunks WHERE path IN
                 (SELECT path FROM documents WHERE status = 'excluded')"""
        )

    # Empty files have no content to extract.  Mark them once instead of
    # feeding millions of zero-byte cache/lock files through the worker.
    pending_empty = (
        "SELECT path FROM documents WHERE source_size = 0 AND status = 'pending'"
    )
    empty_count = con.execute(
        "SELECT COUNT(*) FROM documents WHERE source_size = 0 AND status = 'pending'"
    ).fetchone()[0]
    con.execute(
        """DELETE FROM chunks_fts WHERE rowid IN
             (SELECT id FROM chunks WHERE path IN (%s))""" % pending_empty
    )
    if VEC_AVAILABLE:
        try:
            con.execute(
                """DELETE FROM chunk_vectors WHERE rowid IN
                     (SELECT id FROM chunks WHERE path IN (%s))""" % pending_empty
            )
        except sqlite3.Error:
            pass
    con.execute(
        "DELETE FROM chunks WHERE path IN (%s)" % pending_empty
    )
    con.execute(
        """UPDATE documents
              SET status = 'skipped', error = 'empty file', chars = 0,
                  chunks = 0, ocr = 0, queued_at = NULL, extracted_at = ?
            WHERE source_size = 0 AND status = 'pending'""",
        (now,),
    )
    if empty_count:
        _bump(con, "ai_skipped_total", empty_count)
    con.execute(
        """UPDATE documents SET queued_at = ?
            WHERE status = 'pending' AND queued_at IS NULL""",
        (now,),
    )
    con.commit()
    return con.total_changes - before


def pending_documents(con: sqlite3.Connection, cfg: AISettings, limit: int):
    rows = con.execute(
        """
        SELECT path, ext, source_size AS size, source_mtime AS mtime,
               priority, attempts, status
          FROM documents
         WHERE status = 'pending'
         ORDER BY priority ASC, source_size ASC
         LIMIT ?
        """,
        (limit,),
    ).fetchall()
    if len(rows) < limit:
        rows += con.execute(
            """
            SELECT path, ext, source_size AS size, source_mtime AS mtime,
                   priority, attempts, status
              FROM documents
             WHERE status = 'error' AND attempts < ?
               AND (next_attempt IS NULL OR next_attempt <= ?)
             ORDER BY next_attempt ASC
             LIMIT ?
            """,
            (cfg.max_attempts, _now(), limit - len(rows)),
        ).fetchall()
    return rows


def get_model(cfg: AISettings):
    global _MODEL
    with _MODEL_LOCK:
        if _MODEL is None:
            from fastembed import TextEmbedding

            cache = os.environ.get("FASTEMBED_CACHE_PATH", "/models")
            LOG.info("loading embedding model %s from %s", cfg.model, cache)
            _MODEL = TextEmbedding(model_name=cfg.model, cache_dir=cache)
        return _MODEL


def _normalize(vector):
    import numpy as np

    array = np.asarray(vector, dtype="float32")
    norm = float(np.linalg.norm(array))
    if norm:
        array = array / norm
    return array


def embed_passages(texts: Iterable[str], cfg: AISettings):
    if not texts:
        return []
    model = get_model(cfg)
    with _MODEL_LOCK:
        vectors = list(model.embed(list(texts)))
    return [_normalize(vector) for vector in vectors]


def embed_query(query: str, cfg: AISettings):
    return embed_passages([query], cfg)[0]


def embed_pending(con: sqlite3.Connection, cfg: AISettings, limit: int) -> int:
    if not cfg.embed:
        return 0
    load_vec(con)
    if not VEC_AVAILABLE:
        return 0
    rows = con.execute(
        """
        SELECT c.id, f.text
          FROM chunks c
          JOIN chunks_fts f ON f.rowid = c.id
         WHERE c.embedded = 0
         ORDER BY c.id
         LIMIT ?
        """,
        (limit,),
    ).fetchall()
    if not rows:
        return 0
    vectors = embed_passages([row["text"] for row in rows], cfg)
    import sqlite_vec

    done = 0
    for row, vector in zip(rows, vectors):
        try:
            con.execute(
                "INSERT OR REPLACE INTO chunk_vectors (rowid, embedding) "
                "VALUES (?, ?)",
                (row["id"], sqlite_vec.serialize_float32(vector.tolist())),
            )
            con.execute(
                "UPDATE chunks SET embedded = 1 WHERE id = ?", (row["id"],)
            )
            done += 1
        except sqlite3.Error as exc:
            LOG.warning("cannot store vector for chunk %s: %s", row["id"], exc)
            break
    _bump(con, "ai_embedded_total", done)
    con.commit()
    return done


def _purge_paths(con: sqlite3.Connection, paths: list[str]) -> None:
    if not paths:
        return
    marks = ",".join("?" for _ in paths)
    ids = [
        row[0]
        for row in con.execute(
            "SELECT id FROM chunks WHERE path IN (%s)" % marks, paths
        )
    ]
    if ids:
        id_marks = ",".join("?" for _ in ids)
        con.execute("DELETE FROM chunks_fts WHERE rowid IN (%s)" % id_marks, ids)
        if VEC_AVAILABLE:
            try:
                con.execute(
                    "DELETE FROM chunk_vectors WHERE rowid IN (%s)" % id_marks,
                    ids,
                )
            except sqlite3.Error:
                pass
        con.execute("DELETE FROM chunks WHERE path IN (%s)" % marks, paths)
    con.execute(
        """UPDATE documents
              SET status = 'skipped', error = 'sensitive content',
                  chars = 0, chunks = 0, ocr = 0, queued_at = NULL,
                  extracted_at = ?
            WHERE path IN (%s)""" % marks,
        [_now()] + paths,
    )
    _bump(con, "ai_skipped_total", len(paths))
    con.commit()


def purge_sensitive(con: sqlite3.Connection, cfg: AISettings) -> int:
    """Remove already-indexed credential text once, in bounded batches."""
    if not cfg.sensitive_filter:
        return 0
    key = "sensitive_purge_v1"
    if con.execute(
        "SELECT 1 FROM meta WHERE key = ?", (key,)
    ).fetchone():
        return 0
    from ai_extract import contains_sensitive

    last_id = 0
    removed = 0
    pending: list[str] = []
    while True:
        rows = con.execute(
            """SELECT c.id, c.path, f.text
                 FROM chunks c
                 JOIN chunks_fts f ON f.rowid = c.id
                WHERE c.id > ?
                ORDER BY c.id
                LIMIT 500""",
            (last_id,),
        ).fetchall()
        if not rows:
            break
        for row in rows:
            last_id = row["id"]
            if contains_sensitive(row["text"]) and row["path"] not in pending:
                pending.append(row["path"])
        if len(pending) >= 50:
            _purge_paths(con, pending)
            removed += len(pending)
            pending = []
    if pending:
        _purge_paths(con, pending)
        removed += len(pending)
    con.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES (?, 1)", (key,)
    )
    con.commit()
    return removed


def cleanup_orphans(con: sqlite3.Connection, batch: int = 200) -> int:
    removed = 0
    while True:
        rows = con.execute(
            """
            SELECT d.path
              FROM documents d
              LEFT JOIN files f ON f.path = d.path
             WHERE f.path IS NULL OR f.is_dir = 1 OR f.is_symlink = 1
             LIMIT ?
            """,
            (batch,),
        ).fetchall()
        if not rows:
            break
        paths = [row["path"] for row in rows]
        marks = ",".join("?" for _ in paths)
        ids = [
            row[0]
            for row in con.execute(
                "SELECT id FROM chunks WHERE path IN (%s)" % marks, paths
            )
        ]
        if ids:
            id_marks = ",".join("?" for _ in ids)
            con.execute(
                "DELETE FROM chunks_fts WHERE rowid IN (%s)" % id_marks, ids
            )
            if VEC_AVAILABLE:
                try:
                    con.execute(
                        "DELETE FROM chunk_vectors WHERE rowid IN (%s)" % id_marks,
                        ids,
                    )
                except sqlite3.Error:
                    pass
            con.execute("DELETE FROM chunks WHERE path IN (%s)" % marks, paths)
        con.execute("DELETE FROM documents WHERE path IN (%s)" % marks, paths)
        con.commit()
        removed += len(paths)
    return removed


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _terms(query: str) -> list[str]:
    return [
        term for term in re.findall(r"\w+", query, re.UNICODE)
        if len(term) >= 2
    ][:16]


def _fts_expression(query: str) -> str:
    terms = _terms(query)
    if not terms:
        return ""
    return " OR ".join('"%s"' % term.replace('"', '""') for term in terms)


def _filter_sql(prefix: str, extensions: list[str]):
    clauses: list[str] = []
    params: list[str] = []
    if prefix:
        clauses.append("c.path LIKE ? ESCAPE '\\'")
        params.append(_escape_like(prefix.rstrip("/")) + "/%")
    for ext in extensions:
        clauses.append("c.path LIKE ? ESCAPE '\\'")
        params.append("%." + _escape_like(ext.lstrip(".")))
    return clauses, params


def _path_label(path: str, label: str) -> str:
    return posixpath.join(label, path)


def _make_snippet(text: str, terms: list[str], cfg: AISettings) -> str:
    lowered = text.lower()
    position = -1
    for term in terms:
        position = lowered.find(term.lower())
        if position >= 0:
            break
    if position < 0:
        position = 0
    start = max(position - cfg.snippet_chars // 3, 0)
    end = min(start + cfg.snippet_chars, len(text))
    snippet = " ".join(text[start:end].split())
    if start:
        snippet = "… " + snippet
    if end < len(text):
        snippet = snippet + " …"
    return snippet


def search(
    con: sqlite3.Connection,
    query: str,
    cfg: AISettings,
    limit: int = 10,
    mode: str = "hybrid",
    path_prefix: str = "",
    extensions: Optional[list[str]] = None,
    root_label: str = "/mnt/tank",
):
    limit = max(1, min(int(limit), 100))
    mode = mode if mode in {"hybrid", "text", "semantic", "metadata"} else "hybrid"
    extensions = [ext.lower().lstrip(".") for ext in (extensions or []) if ext]
    terms = _terms(query)
    if not terms and mode != "metadata":
        raise ValueError("query must contain at least two characters")

    if mode == "metadata":
        return _metadata_search(
            con, query, cfg, limit, path_prefix, extensions, root_label
        )

    candidates: dict[int, dict] = {}
    fts_rank: dict[int, int] = {}
    vec_rank: dict[int, int] = {}

    if mode in {"hybrid", "text"}:
        expression = _fts_expression(query)
        if expression:
            clauses, params = _filter_sql(path_prefix, extensions)
            where = " AND ".join(["chunks_fts MATCH ?"] + clauses)
            rows = con.execute(
                """
                SELECT c.id, c.path, c.chunk_index,
                       bm25(chunks_fts) AS rank,
                       snippet(chunks_fts, 0, '[', ']', '…', 20) AS snippet
                  FROM chunks_fts
                  JOIN chunks c ON c.id = chunks_fts.rowid
                 WHERE %s
                 ORDER BY rank
                 LIMIT ?
                """ % where,
                [expression] + params + [cfg.fts_candidates],
            ).fetchall()
            for position, row in enumerate(rows, start=1):
                candidates.setdefault(row["id"], {
                    "path": row["path"],
                    "chunk": row["chunk_index"],
                    "snippet": row["snippet"] or "",
                })
                fts_rank[row["id"]] = position

    if mode in {"hybrid", "semantic"} and cfg.embed and VEC_AVAILABLE:
        try:
            query_vector = embed_query(query, cfg)
            import sqlite_vec

            rows = con.execute(
                """
                SELECT rowid, distance
                  FROM chunk_vectors
                 WHERE embedding MATCH ? AND k = ?
                 ORDER BY distance
                """,
                (
                    sqlite_vec.serialize_float32(query_vector.tolist()),
                    max(limit * 10, cfg.vec_candidates),
                ),
            ).fetchall()
            ids = [row["rowid"] for row in rows]
            if ids:
                marks = ",".join("?" for _ in ids)
                meta = {
                    row["id"]: row
                    for row in con.execute(
                        """SELECT id, path, chunk_index FROM chunks
                            WHERE id IN (%s)""" % marks,
                        ids,
                    )
                }
                for position, row in enumerate(rows, start=1):
                    info = meta.get(row["rowid"])
                    if not info:
                        continue
                    if path_prefix and not info["path"].startswith(
                        path_prefix.rstrip("/") + "/"
                    ):
                        continue
                    if extensions and info["path"].rsplit(".", 1)[-1].lower() not in extensions:
                        continue
                    text_row = con.execute(
                        "SELECT text FROM chunks_fts WHERE rowid = ?",
                        (row["rowid"],),
                    ).fetchone()
                    text = text_row["text"] if text_row else ""
                    candidates.setdefault(row["rowid"], {
                        "path": info["path"],
                        "chunk": info["chunk_index"],
                        "snippet": _make_snippet(text, terms, cfg),
                    })
                    vec_rank[row["rowid"]] = position
        except Exception as exc:  # noqa: BLE001 - fall back to FTS
            LOG.warning("semantic search failed, using text results: %s", exc)

    if not candidates:
        return _result_payload(query, mode, [], con, cfg, root_label)

    k = max(cfg.rrf_k, 1)
    scored = []
    for chunk_id, info in candidates.items():
        score = 0.0
        if chunk_id in fts_rank:
            score += 1.0 / (k + fts_rank[chunk_id])
        if chunk_id in vec_rank:
            score += 1.0 / (k + vec_rank[chunk_id])
        scored.append((score, chunk_id, info))
    scored.sort(key=lambda item: item[0], reverse=True)

    paths = [info["path"] for _, _, info in scored[:limit]]
    file_meta = {}
    if paths:
        marks = ",".join("?" for _ in paths)
        for row in con.execute(
            "SELECT path, size, mtime, ext FROM files WHERE path IN (%s)" % marks,
            paths,
        ):
            file_meta[row["path"]] = row

    results = []
    for score, chunk_id, info in scored[:limit]:
        meta = file_meta.get(info["path"])
        results.append({
            "path": _path_label(info["path"], root_label),
            "relative_path": info["path"],
            "chunk": info["chunk"],
            "score": round(score, 6),
            "snippet": info["snippet"],
            "size": meta["size"] if meta else None,
            "mtime": meta["mtime"] if meta else None,
            "ext": meta["ext"] if meta else None,
        })
    return _result_payload(query, mode, results, con, cfg, root_label)


def _result_payload(query, mode, results, con, cfg, root_label):
    total = con.execute("SELECT COUNT(*) AS count FROM chunks").fetchone()["count"]
    embedded = con.execute(
        "SELECT COUNT(*) AS count FROM chunks WHERE embedded = 1"
    ).fetchone()["count"]
    return {
        "query": query,
        "mode": mode,
        "results": results,
        "chunks_total": total,
        "chunks_embedded": embedded,
        "root": root_label,
    }


def _metadata_search(con, query, cfg, limit, prefix, extensions, root_label):
    q = "%" + _escape_like(query) + "%"
    clauses = ["path LIKE ? ESCAPE '\\'"]
    params = [q]
    if prefix:
        clauses.append("path LIKE ? ESCAPE '\\'")
        params.append(_escape_like(prefix.rstrip("/")) + "/%")
    for ext in extensions:
        clauses.append("path LIKE ? ESCAPE '\\'")
        params.append("%." + _escape_like(ext))
    rows = con.execute(
        """SELECT path, size, mtime, ext, is_dir
             FROM files
            WHERE %s
            ORDER BY is_dir ASC, size DESC
            LIMIT ?""" % " AND ".join(clauses),
        params + [limit],
    ).fetchall()
    results = [
        {
            "path": _path_label(row["path"], root_label),
            "relative_path": row["path"],
            "size": row["size"],
            "mtime": row["mtime"],
            "ext": row["ext"],
            "is_dir": bool(row["is_dir"]),
        }
        for row in rows
    ]
    return {
        "query": query,
        "mode": "metadata",
        "results": results,
        "root": root_label,
    }


def read_document(
    con: sqlite3.Connection,
    path: str,
    start: int = 0,
    count: int = 3,
):
    start = max(0, int(start))
    count = max(1, min(int(count), 20))
    total = con.execute(
        "SELECT COUNT(*) AS count FROM chunks WHERE path = ?", (path,)
    ).fetchone()["count"]
    rows = con.execute(
        """SELECT id, chunk_index FROM chunks
            WHERE path = ? ORDER BY chunk_index LIMIT ? OFFSET ?""",
        (path, count, start),
    ).fetchall()
    chunks = []
    for row in rows:
        text_row = con.execute(
            "SELECT text FROM chunks_fts WHERE rowid = ?", (row["id"],)
        ).fetchone()
        chunks.append({
            "chunk": row["chunk_index"],
            "text": text_row["text"] if text_row else "",
        })
    return {
        "relative_path": path,
        "total_chunks": total,
        "start": start,
        "chunks": chunks,
    }


def status(con: sqlite3.Connection, cfg: AISettings):
    def count(sql, params=()):
        row = con.execute(sql, params).fetchone()
        return row[0] if row else 0

    documents = {
        row["status"]: row["count"]
        for row in con.execute(
            "SELECT status, COUNT(*) AS count FROM documents GROUP BY status"
        )
    }
    pending_chunks = count(
        "SELECT COUNT(*) FROM chunks WHERE embedded = 0"
    )
    total_chunks = count("SELECT COUNT(*) FROM chunks")
    embedded_chunks = count("SELECT COUNT(*) FROM chunks WHERE embedded = 1")
    pending_docs = count(
        """
        SELECT COUNT(*) FROM documents
         WHERE status = 'pending'
            OR (status = 'error'
                AND (next_attempt IS NULL OR next_attempt <= ?))
        """,
        (_now(),),
    )
    return {
        "documents": documents,
        "documents_total": sum(documents.values()),
        "documents_pending": pending_docs,
        "chunks_total": total_chunks,
        "chunks_embedded": embedded_chunks,
        "chunks_pending_embedding": pending_chunks,
        "model": cfg.model,
        "dim": cfg.dim,
        "embed": cfg.embed,
        "ocr": cfg.ocr,
        "vector_store": VEC_AVAILABLE,
    }


def coverage(con: sqlite3.Connection, cfg: AISettings, top_limit: int = 40, ext_limit: int = 40):
    """Coverage and quality aggregates used by Prometheus and the API."""
    global _COVERAGE_CACHE
    now = _now()
    with _COVERAGE_LOCK:
        cached_at, cached = _COVERAGE_CACHE
        if cached is not None and now - cached_at < cfg.coverage_cache_seconds:
            return cached

    def scalar(sql, params=()):
        row = con.execute(sql, params).fetchone()
        return row[0] if row and row[0] is not None else 0

    documents = {
        row["status"]: row["count"]
        for row in con.execute(
            "SELECT status, COUNT(*) AS count FROM documents GROUP BY status"
        )
    }
    files = scalar(
        "SELECT COUNT(*) FROM files WHERE is_dir = 0 AND is_symlink = 0"
    )
    missing = scalar(
        """SELECT COUNT(*) FROM files f
             LEFT JOIN documents d ON d.path = f.path
            WHERE f.is_dir = 0 AND f.is_symlink = 0 AND d.path IS NULL"""
    )
    chunks = scalar("SELECT COUNT(*) FROM chunks")
    embedded = scalar("SELECT COUNT(*) FROM chunks WHERE embedded = 1")
    ok = documents.get("ok", 0)
    ok_without_chunks = scalar(
        "SELECT COUNT(*) FROM documents WHERE status = 'ok' AND chunks = 0"
    )
    orphaned = scalar(
        """SELECT COUNT(*) FROM documents d
             LEFT JOIN files f ON f.path = d.path
            WHERE f.path IS NULL"""
    )
    pending_bytes = scalar(
        "SELECT COALESCE(SUM(source_size), 0) FROM documents WHERE status = 'pending'"
    )
    oldest = scalar(
        "SELECT MIN(queued_at) FROM documents WHERE status = 'pending'"
    )
    oldest_age = max(0.0, now - oldest) if oldest else 0.0
    hardlinks = con.execute(
        """SELECT COUNT(*) AS groups, COALESCE(SUM(paths), 0) AS paths,
                  COALESCE(SUM(bytes), 0) AS bytes
             FROM ai_hardlink_duplicates"""
    ).fetchone()
    empty_files = scalar(
        "SELECT COUNT(*) FROM files WHERE is_dir = 0 AND is_symlink = 0 AND size = 0"
    )
    avg_chars = scalar("SELECT COALESCE(AVG(chars), 0) FROM chunks")
    ocr_docs = scalar("SELECT COUNT(*) FROM documents WHERE status = 'ok' AND ocr = 1")

    def merge(rows, limit):
        rows = sorted(
            (dict(row) for row in rows),
            key=lambda row: row["files"],
            reverse=True,
        )
        if len(rows) <= limit:
            return rows
        kept = rows[:limit]
        rest = rows[limit:]
        other = {"name": "other"}
        for key in (
            "files", "missing", "ok", "pending", "skipped", "error",
            "excluded", "chunks", "embedded", "ocr", "bytes",
            "pending_bytes",
        ):
            other[key] = sum(row.get(key, 0) or 0 for row in rest)
        kept.append(other)
        return kept

    top_rows = con.execute("SELECT * FROM ai_coverage_by_top").fetchall()
    ext_rows = con.execute("SELECT * FROM ai_coverage_by_ext").fetchall()
    embedded_by_top = {
        row["name"]: row
        for row in con.execute("SELECT * FROM ai_embedded_by_top")
    }
    embedded_by_ext = {
        row["name"]: row
        for row in con.execute("SELECT * FROM ai_embedded_by_ext")
    }
    top = []
    for row in top_rows:
        item = dict(row)
        item.setdefault("embedded", 0)
        if item["name"] == ".":
            item["name"] = "(root)"
        actual = embedded_by_top.get(item["name"])
        if actual is None:
            actual = embedded_by_top.get(row["name"])
        if actual is not None:
            item["chunks"] = actual["chunks"]
            item["embedded"] = actual["embedded"]
        top.append(item)
    ext = []
    for row in ext_rows:
        item = dict(row)
        item.setdefault("embedded", 0)
        item["name"] = item["name"] or "none"
        actual = embedded_by_ext.get(row["name"])
        if actual is not None:
            item["chunks"] = actual["chunks"]
            item["embedded"] = actual["embedded"]
        ext.append(item)

    reasons = [
        dict(row)
        for row in con.execute(
            """SELECT reason, documents FROM ai_skipped_reasons
                ORDER BY documents DESC LIMIT 12"""
        )
    ]

    result = {
        "overall": {
            "files": files,
            "missing_documents": missing,
            "documents": documents,
            "chunks": chunks,
            "embedded": embedded,
            "ok_without_chunks": ok_without_chunks,
            "orphaned_documents": orphaned,
            "pending_bytes": pending_bytes,
            "oldest_pending_seconds": oldest_age,
            "hardlink_groups": hardlinks["groups"],
            "hardlink_paths": hardlinks["paths"],
            "hardlink_bytes": hardlinks["bytes"],
            "empty_files": empty_files,
            "avg_chunks_per_document": (chunks / ok) if ok else 0.0,
            "avg_chars_per_chunk": avg_chars,
            "ocr_ratio": (ocr_docs / ok) if ok else 0.0,
        },
        "top": merge(top, top_limit),
        "ext": merge(ext, ext_limit),
        "reasons": reasons,
        "cached_at": now,
    }
    with _COVERAGE_LOCK:
        _COVERAGE_CACHE = (now, result)
    return result


def file_info(con: sqlite3.Connection, path: str, root_label: str):
    row = con.execute(
        """SELECT path, size, mtime, ext, is_dir, is_symlink FROM files
            WHERE path = ?""",
        (path,),
    ).fetchone()
    if row is None:
        return None
    doc = con.execute(
        """SELECT status, extractor, chars, chunks, ocr, error, extracted_at
             FROM documents WHERE path = ?""",
        (path,),
    ).fetchone()
    return {
        "path": _path_label(row["path"], root_label),
        "relative_path": row["path"],
        "size": row["size"],
        "mtime": row["mtime"],
        "ext": row["ext"],
        "is_dir": bool(row["is_dir"]),
        "is_symlink": bool(row["is_symlink"]),
        "document": dict(doc) if doc else None,
    }


def list_directory(con: sqlite3.Connection, prefix: str, limit: int, root_label: str):
    prefix = prefix.strip("/")
    like = (_escape_like(prefix) + "/%") if prefix else "%"
    not_like = (_escape_like(prefix) + "/%/%") if prefix else "%/%"
    rows = con.execute(
        """SELECT path, size, mtime, ext, is_dir
             FROM files
            WHERE path LIKE ? ESCAPE '\\' AND path NOT LIKE ? ESCAPE '\\'
            ORDER BY is_dir DESC, path ASC
            LIMIT ?""",
        (like, not_like, max(1, min(limit, 1000))),
    ).fetchall()
    return {
        "prefix": prefix,
        "root": root_label,
        "entries": [
            {
                "path": _path_label(row["path"], root_label),
                "relative_path": row["path"],
                "name": row["path"].rsplit("/", 1)[-1],
                "size": row["size"],
                "mtime": row["mtime"],
                "ext": row["ext"],
                "is_dir": bool(row["is_dir"]),
            }
            for row in rows
        ],
    }
