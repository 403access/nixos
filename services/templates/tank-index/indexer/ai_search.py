"""Chunking, full-text search, embeddings and hybrid retrieval."""

from __future__ import annotations

import json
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
import file_categories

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
        "ai_coverage", "ai_coverage_by_top", "ai_coverage_by_ext",
        "ai_coverage_by_category", "ai_embedded_by_top",
        "ai_embedded_by_ext", "ai_embedded_by_category",
        "ai_skipped_reasons", "ai_skip_by_ext_reason",
        "ai_hardlink_duplicates",
    ):
        con.execute("DROP VIEW IF EXISTS %s" % view)
    category_sql = file_categories.sql_expression("f.ext", "f.path")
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
               COALESCE(SUM(d.chars), 0) AS chars,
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
               COALESCE(SUM(d.chars), 0) AS chars,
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
        f"""
        CREATE VIEW ai_coverage_by_category AS
        SELECT {category_sql} AS name,
               COUNT(*) AS files,
               SUM(d.path IS NULL) AS missing,
               SUM(d.status = 'ok') AS ok,
               SUM(d.status = 'pending') AS pending,
               SUM(d.status = 'skipped') AS skipped,
               SUM(d.status = 'error') AS error,
               SUM(d.status = 'excluded') AS excluded,
               COALESCE(SUM(d.chunks), 0) AS chunks,
               COALESCE(SUM(d.chars), 0) AS chars,
               COALESCE(SUM(d.ocr), 0) AS ocr,
               COALESCE(SUM(f.size), 0) AS bytes,
               COALESCE(SUM(CASE WHEN d.status = 'pending' THEN f.size ELSE 0 END), 0) AS pending_bytes
          FROM files f
          LEFT JOIN documents d ON d.path = f.path
         WHERE f.is_dir = 0 AND f.is_symlink = 0
         GROUP BY name
        """
    )
    con.execute(
        f"""
        CREATE VIEW ai_embedded_by_category AS
        SELECT {category_sql} AS name,
               COUNT(c.id) AS chunks,
               COALESCE(SUM(c.embedded), 0) AS embedded
          FROM chunks c
          JOIN files f ON f.path = c.path
         GROUP BY name
        """
    )
    con.execute(
        f"""
        CREATE VIEW ai_coverage AS
        SELECT f.path, f.top, f.ext, f.size, f.mtime,
               {category_sql} AS category,
               d.status, d.priority, d.chunks, d.chars, d.ocr, d.error,
               COALESCE(cc.chunk_rows, 0) AS chunk_rows,
               COALESCE(cc.embedded_rows, 0) AS embedded_rows
          FROM files f
          LEFT JOIN documents d ON d.path = f.path
          LEFT JOIN (
            SELECT path, COUNT(*) AS chunk_rows, SUM(embedded) AS embedded_rows
              FROM chunks GROUP BY path
          ) cc ON cc.path = f.path
         WHERE f.is_dir = 0 AND f.is_symlink = 0
        """
    )
    con.execute(
        """
        CREATE VIEW ai_skip_by_ext_reason AS
        SELECT ext, COALESCE(error, '(none)') AS reason, COUNT(*) AS documents
          FROM documents
         WHERE status IN ('skipped', 'error', 'excluded')
         GROUP BY ext, reason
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


def _dedupe_hardlinks(con: sqlite3.Connection, cfg: AISettings) -> int:
    """Extract one path per hard-linked inode and skip duplicate paths."""
    if not cfg.hardlink_dedupe:
        return 0
    exclude = _exclude_condition("f.path", cfg)
    rows = con.execute(
        """SELECT f.dev, f.inode, f.path, f.size
             FROM files f
            WHERE f.is_dir = 0 AND f.is_symlink = 0 AND f.nlink > 1
              AND %s
            ORDER BY f.dev, f.inode, f.size DESC, f.path""" % exclude
    ).fetchall()
    groups: dict[tuple[int, int], list[str]] = {}
    for row in rows:
        groups.setdefault((row["dev"], row["inode"]), []).append(row["path"])
    skipped = 0
    for paths in groups.values():
        if len(paths) < 2:
            continue
        primary = paths[0]
        duplicates = paths[1:]
        marks = ",".join("?" for _ in duplicates)
        ids = [
            row[0]
            for row in con.execute(
                "SELECT id FROM chunks WHERE path IN (%s)" % marks, duplicates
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
            con.execute(
                "DELETE FROM chunks WHERE path IN (%s)" % marks, duplicates
            )
        con.execute(
            """UPDATE documents
                  SET status = 'skipped',
                      error = 'hardlink duplicate of ' || ?,
                      chars = 0, chunks = 0, ocr = 0, queued_at = NULL,
                      extracted_at = ?
                WHERE path IN (%s)""" % marks,
            [primary, _now()] + duplicates,
        )
        skipped += len(duplicates)
    if skipped:
        _bump(con, "ai_skipped_total", skipped)
    return skipped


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
                OR d.status = 'excluded'
                OR (d.status = 'skipped'
                    AND d.error LIKE 'hardlink duplicate%%'))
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
    _dedupe_hardlinks(con, cfg)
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


def explain(
    con: sqlite3.Connection,
    query: str,
    cfg: AISettings,
    limit: int = 10,
    path_prefix: str = "",
    extensions: Optional[list[str]] = None,
    root_label: str = "/mnt/tank",
):
    """Return the text, semantic and fused rankings side by side.

    ``search`` only exposes the fused result list.  The index explorer needs
    the individual rankings, their raw scores (BM25 for FTS, distance for
    sqlite-vec) and the RRF contributions so the three retrieval strategies can
    be compared for the same query.  The fusion itself is identical to
    ``search``: rank positions are taken before any path or extension filter,
    exactly as in the production path.
    """
    limit = max(1, min(int(limit), 50))
    extensions = [ext.lower().lstrip(".") for ext in (extensions or []) if ext]
    terms = _terms(query)
    if not terms:
        raise ValueError("query must contain at least two characters")

    started = time.perf_counter()
    text_items: list[dict] = []
    text_ms = 0.0
    expression = _fts_expression(query)
    if expression:
        clauses, params = _filter_sql(path_prefix, extensions)
        where = " AND ".join(["chunks_fts MATCH ?"] + clauses)
        t0 = time.perf_counter()
        rows = con.execute(
            """
            SELECT c.id, c.path, c.chunk_index,
                   bm25(chunks_fts) AS bm25,
                   snippet(chunks_fts, 0, '[', ']', '…', 20) AS snippet
              FROM chunks_fts
              JOIN chunks c ON c.id = chunks_fts.rowid
             WHERE %s
             ORDER BY bm25
             LIMIT ?
            """ % where,
            [expression] + params + [cfg.fts_candidates],
        ).fetchall()
        text_ms = (time.perf_counter() - t0) * 1000.0
        for position, row in enumerate(rows, start=1):
            text_items.append({
                "chunk_id": row["id"],
                "relative_path": row["path"],
                "chunk": row["chunk_index"],
                "rank": position,
                "bm25": round(float(row["bm25"]), 6),
                "snippet": row["snippet"] or "",
            })

    semantic_items: list[dict] = []
    semantic_ms = 0.0
    semantic_error = None
    semantic_available = bool(cfg.embed and VEC_AVAILABLE)
    if semantic_available:
        try:
            query_vector = embed_query(query, cfg)
            import sqlite_vec

            t0 = time.perf_counter()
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
            meta = {}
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
                if extensions and (
                    info["path"].rsplit(".", 1)[-1].lower() not in extensions
                ):
                    continue
                text_row = con.execute(
                    "SELECT text FROM chunks_fts WHERE rowid = ?",
                    (row["rowid"],),
                ).fetchone()
                text = text_row["text"] if text_row else ""
                semantic_items.append({
                    "chunk_id": row["rowid"],
                    "relative_path": info["path"],
                    "chunk": info["chunk_index"],
                    "rank": position,
                    "distance": round(float(row["distance"]), 6),
                    "snippet": _make_snippet(text, terms, cfg),
                })
            semantic_ms = (time.perf_counter() - t0) * 1000.0
        except Exception as exc:  # noqa: BLE001 - report instead of 500
            LOG.warning("explain: semantic search failed: %s", exc)
            semantic_available = False
            semantic_error = str(exc)

    k = max(cfg.rrf_k, 1)
    candidates: dict[int, dict] = {}
    for item in text_items:
        entry = candidates.setdefault(item["chunk_id"], {})
        entry["fts_rank"] = item["rank"]
        entry.update({
            "relative_path": item["relative_path"],
            "chunk": item["chunk"],
            "snippet": item["snippet"],
            "bm25": item["bm25"],
        })
    for item in semantic_items:
        entry = candidates.setdefault(item["chunk_id"], {})
        entry["vec_rank"] = item["rank"]
        entry.setdefault("relative_path", item["relative_path"])
        entry.setdefault("chunk", item["chunk"])
        entry.setdefault("snippet", item["snippet"])
        entry["distance"] = item["distance"]

    fused = []
    for chunk_id, entry in candidates.items():
        fts_rank = entry.get("fts_rank")
        vec_rank = entry.get("vec_rank")
        score = 0.0
        if fts_rank:
            score += 1.0 / (k + fts_rank)
        if vec_rank:
            score += 1.0 / (k + vec_rank)
        fused.append({
            "chunk_id": chunk_id,
            "relative_path": entry["relative_path"],
            "chunk": entry["chunk"],
            "snippet": entry["snippet"],
            "score": round(score, 6),
            "fts_rank": fts_rank,
            "vec_rank": vec_rank,
            "bm25": entry.get("bm25"),
            "distance": entry.get("distance"),
        })
    fused.sort(key=lambda item: (-item["score"], item["chunk_id"]))

    def decorate(items):
        paths = sorted({item["relative_path"] for item in items[:limit]})
        file_meta = {}
        if paths:
            for start in range(0, len(paths), 400):
                batch = paths[start:start + 400]
                marks = ",".join("?" for _ in batch)
                for row in con.execute(
                    """SELECT path, size, mtime, ext FROM files
                        WHERE path IN (%s)""" % marks,
                    batch,
                ):
                    file_meta[row["path"]] = row
        output = []
        for position, original in enumerate(items[:limit], start=1):
            item = dict(original)
            meta = file_meta.get(item["relative_path"])
            item["rank"] = position
            item["path"] = _path_label(item["relative_path"], root_label)
            item["size"] = meta["size"] if meta else None
            item["mtime"] = meta["mtime"] if meta else None
            item["ext"] = meta["ext"] if meta else None
            output.append(item)
        return output

    text_top = text_items[:limit]
    semantic_top = semantic_items[:limit]
    hybrid_top = fused[:limit]
    text_ids = {item["chunk_id"] for item in text_top}
    semantic_ids = {item["chunk_id"] for item in semantic_top}
    hybrid_ids = {item["chunk_id"] for item in hybrid_top}
    total = con.execute("SELECT COUNT(*) AS count FROM chunks").fetchone()["count"]
    embedded = con.execute(
        "SELECT COUNT(*) AS count FROM chunks WHERE embedded = 1"
    ).fetchone()["count"]

    return {
        "query": query,
        "mode": "explain",
        "root": root_label,
        "limit": limit,
        "rrf_k": k,
        "chunks_total": total,
        "chunks_embedded": embedded,
        "semantic_available": semantic_available,
        "semantic_error": semantic_error,
        "timings": {
            "text_ms": round(text_ms, 3),
            "semantic_ms": round(semantic_ms, 3),
            "total_ms": round((time.perf_counter() - started) * 1000.0, 3),
        },
        "modes": {
            "text": decorate(text_items),
            "semantic": decorate(semantic_items),
            "hybrid": decorate(fused),
        },
        "candidates": {
            "text": len(text_items),
            "semantic": len(semantic_items),
            "hybrid": len(fused),
        },
        "overlap": {
            "text_semantic": len(text_ids & semantic_ids),
            "hybrid_from_text": len(hybrid_ids & text_ids),
            "hybrid_from_semantic": len(hybrid_ids & semantic_ids),
        },
    }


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
    # ``documents_pending`` is the actionable work queue.  Errors that have
    # exhausted AI_MAX_ATTEMPTS are permanent failures: they must not keep the
    # extractor looking busy or the queue metric non-zero forever.
    pending_docs = count(
        """
        SELECT COUNT(*) FROM documents
         WHERE status = 'pending'
            OR (status = 'error'
                AND attempts < ?
                AND (next_attempt IS NULL OR next_attempt <= ?))
        """,
        (cfg.max_attempts, _now()),
    )
    errors_retryable = count(
        "SELECT COUNT(*) FROM documents WHERE status = 'error' AND attempts < ?",
        (cfg.max_attempts,),
    )
    errors_exhausted = count(
        "SELECT COUNT(*) FROM documents WHERE status = 'error' AND attempts >= ?",
        (cfg.max_attempts,),
    )
    return {
        "documents": documents,
        "documents_total": sum(documents.values()),
        "documents_pending": pending_docs,
        "errors_retryable": errors_retryable,
        "errors_exhausted": errors_exhausted,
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
            "excluded", "chunks", "chars", "embedded", "ocr", "bytes",
            "pending_bytes",
        ):
            other[key] = sum(row.get(key, 0) or 0 for row in rest)
        kept.append(other)
        return kept

    top_rows = con.execute("SELECT * FROM ai_coverage_by_top").fetchall()
    ext_rows = con.execute("SELECT * FROM ai_coverage_by_ext").fetchall()
    category_rows = con.execute(
        "SELECT * FROM ai_coverage_by_category"
    ).fetchall()
    embedded_by_top = {
        row["name"]: row
        for row in con.execute("SELECT * FROM ai_embedded_by_top")
    }
    embedded_by_ext = {
        row["name"]: row
        for row in con.execute("SELECT * FROM ai_embedded_by_ext")
    }
    embedded_by_category = {
        row["name"]: row
        for row in con.execute("SELECT * FROM ai_embedded_by_category")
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
    category = []
    for row in category_rows:
        item = dict(row)
        item.setdefault("embedded", 0)
        actual = embedded_by_category.get(row["name"])
        if actual is not None:
            item["chunks"] = actual["chunks"]
            item["embedded"] = actual["embedded"]
        category.append(item)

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
        "category": merge(category, 20),
        "reasons": reasons,
        "cached_at": now,
    }
    with _COVERAGE_LOCK:
        _COVERAGE_CACHE = (now, result)
    return result


def tuning(con: sqlite3.Connection, cfg: AISettings):
    """Recommendation report derived from coverage and skip-reason views."""
    cov = coverage(con, cfg)
    reason_rows: dict[str, list] = {}
    for row in con.execute(
        "SELECT ext, reason, documents FROM ai_skip_by_ext_reason "
        "ORDER BY documents DESC"
    ):
        key = row["ext"] or "none"
        reason_rows.setdefault(key, [])
        if len(reason_rows[key]) < 3:
            reason_rows[key].append(
                {"reason": row["reason"], "documents": row["documents"]}
            )
    extensions = []
    for row in cov["ext"]:
        ok = row["ok"] or 0
        files = row["files"] or 1
        avg_chunks = (row["chunks"] / ok) if ok else 0.0
        avg_chars = (row["chars"] / ok) if ok else 0.0
        ocr_ratio = (row["ocr"] / ok) if ok else 0.0
        skip_ratio = (row["skipped"] + row["excluded"] + row["error"]) / files
        suggestions = []
        if ok == 0 and row["pending"] > 0:
            suggestions.append("pending; no text extracted yet")
        if avg_chunks >= 400:
            suggestions.append("near AI_MAX_CHUNKS; consider larger chunks or skipping")
        if skip_ratio > 0.5:
            suggestions.append("high skip ratio; inspect reasons")
        if ok > 0 and row["chunks"] == 0:
            suggestions.append("documents have no chunks; candidate for a skip rule")
        if row["pending"] > 10000:
            suggestions.append("large pending queue")
        extensions.append({
            "ext": row["name"],
            "files": row["files"],
            "ok": ok,
            "pending": row["pending"],
            "skipped": row["skipped"],
            "excluded": row["excluded"],
            "error": row["error"],
            "pending_bytes": row["pending_bytes"],
            "chunks": row["chunks"],
            "embedded": row["embedded"],
            "ocr": row["ocr"],
            "avg_chunks_per_document": round(avg_chunks, 3),
            "avg_chars_per_document": round(avg_chars, 1),
            "ocr_ratio": round(ocr_ratio, 4),
            "skip_ratio": round(skip_ratio, 4),
            "reasons": reason_rows.get(row["name"], []),
            "suggestions": suggestions,
        })

    suggestions = []
    ov = cov["overall"]
    if ov["hardlink_paths"]:
        suggestions.append(
            "Hard links detected; duplicate paths are skipped and one inode path is extracted."
        )
    if ov["ok_without_chunks"] > 1000:
        suggestions.append(
            "%d successful documents have no chunks; review extractor coverage."
            % ov["ok_without_chunks"]
        )
    if ov["avg_chunks_per_document"] >= 400:
        suggestions.append(
            "Average chunks per document is high; raise AI_CHUNK_CHARS or lower AI_MAX_CHUNKS."
        )
    image_exts = {"jpg", "jpeg", "png", "tif", "tiff", "webp", "bmp", "heic", "heif", "avif"}
    image_rows = [row for row in extensions if row["ext"] in image_exts]
    image_ok = sum(row["ok"] for row in image_rows)
    image_ocr = sum(row["ocr"] for row in image_rows)
    if image_ok > 100 and image_ocr / max(image_ok, 1) < 0.15:
        suggestions.append(
            "Image OCR text yield is below 15%; consider AI_OCR_IMAGES=0 or a higher OCR threshold."
        )
    if not cfg.exclude_names:
        suggestions.append(
            "All exclusion lists are empty; sensitive paths and generated trees will be indexed."
        )
    if ov["pending_bytes"] > 1_000_000_000_000:
        suggestions.append(
            "More than 1 TB is pending; check the top pending folders and generated-tree exclusions."
        )
    return {
        "overall": ov,
        "extensions": extensions,
        "suggestions": suggestions,
        "reasons": cov["reasons"],
    }


def write_report(con: sqlite3.Connection, cfg: AISettings, path: str) -> bool:
    """Write a small aggregate database for the Grafana SQLite datasource."""
    cov = coverage(con, cfg)
    tune = tuning(con, cfg)
    pending = coverage_files(con, cfg, "pending", "size", 500, 0, "/mnt/tank")
    problems = []
    for state in ("skipped", "error", "excluded"):
        problems.extend(coverage_files(con, cfg, state, "size", 300, 0, "/mnt/tank")["rows"])
    scans = con.execute(
        """SELECT id, started, finished, status, files, directories, symlinks,
                  bytes, errors, message
             FROM scans ORDER BY id DESC LIMIT 200"""
    ).fetchall()
    hardlinks = con.execute(
        "SELECT dev, inode, paths, bytes FROM ai_hardlink_duplicates "
        "ORDER BY bytes DESC LIMIT 200"
    ).fetchall()

    temporary = path + ".tmp"
    try:
        if os.path.exists(temporary):
            os.unlink(temporary)
        out = sqlite3.connect(temporary)
        out.execute("PRAGMA journal_mode=DELETE")
        out.execute("PRAGMA synchronous=NORMAL")
        out.executescript(
            """
            CREATE TABLE generated_at(ts REAL, iso TEXT);
            CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE documents_state(status TEXT, count INTEGER);
            CREATE TABLE coverage_by_top(
              name TEXT, files INTEGER, missing INTEGER, ok INTEGER,
              pending INTEGER, skipped INTEGER, error INTEGER, excluded INTEGER,
              chunks INTEGER, chars INTEGER, embedded INTEGER, ocr INTEGER,
              bytes INTEGER, pending_bytes INTEGER
            );
            CREATE TABLE coverage_by_ext(
              name TEXT, files INTEGER, missing INTEGER, ok INTEGER,
              pending INTEGER, skipped INTEGER, error INTEGER, excluded INTEGER,
              chunks INTEGER, chars INTEGER, embedded INTEGER, ocr INTEGER,
              bytes INTEGER, pending_bytes INTEGER
            );
            CREATE TABLE coverage_by_category(
              name TEXT, files INTEGER, missing INTEGER, ok INTEGER,
              pending INTEGER, skipped INTEGER, error INTEGER, excluded INTEGER,
              chunks INTEGER, chars INTEGER, embedded INTEGER, ocr INTEGER,
              bytes INTEGER, pending_bytes INTEGER
            );
            CREATE TABLE skip_reasons(reason TEXT, documents INTEGER);
            CREATE TABLE pending_files(
              path TEXT, relative_path TEXT, top TEXT, category TEXT, ext TEXT,
              size INTEGER, priority INTEGER, status TEXT, error TEXT,
              queued_at REAL, age_seconds REAL, chunks INTEGER
            );
            CREATE TABLE problem_files(
              path TEXT, relative_path TEXT, top TEXT, category TEXT, ext TEXT,
              size INTEGER, priority INTEGER, status TEXT, error TEXT,
              queued_at REAL, age_seconds REAL, chunks INTEGER
            );
            CREATE TABLE hardlink_duplicates(
              dev INTEGER, inode INTEGER, paths INTEGER, bytes INTEGER
            );
            CREATE TABLE scans(
              id INTEGER, started REAL, finished REAL, status TEXT, files INTEGER,
              directories INTEGER, symlinks INTEGER, bytes INTEGER,
              errors INTEGER, message TEXT
            );
            CREATE TABLE tuning(
              ext TEXT, files INTEGER, ok INTEGER, pending INTEGER,
              skipped INTEGER, excluded INTEGER, error INTEGER,
              pending_bytes INTEGER, chunks INTEGER, embedded INTEGER,
              avg_chunks_per_document REAL, avg_chars_per_document REAL,
              ocr_ratio REAL, skip_ratio REAL, reasons TEXT, suggestions TEXT
            );
            CREATE TABLE tuning_suggestions(text TEXT);
            """
        )
        now = _now()
        out.execute(
            "INSERT INTO generated_at VALUES (?, ?)",
            (now, time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))),
        )
        meta = {
            "model": cfg.model,
            "dim": cfg.dim,
            "chunk_chars": cfg.chunk_chars,
            "chunk_overlap": cfg.chunk_overlap,
            "max_chunks": cfg.max_chunks,
            "ocr": cfg.ocr,
            "ocr_images": cfg.ocr_images,
            "sensitive_filter": cfg.sensitive_filter,
            "generated_excluded": cfg.generated_excluded,
            "exclude_names": ",".join(cfg.exclude_names),
            "exclude_paths": ",".join(cfg.exclude_paths),
            "vector_store": VEC_AVAILABLE,
        }
        out.executemany(
            "INSERT INTO meta VALUES (?, ?)",
            [(key, str(value)) for key, value in meta.items()],
        )
        out.executemany(
            "INSERT INTO documents_state VALUES (?, ?)",
            sorted(cov["overall"]["documents"].items()),
        )
        for table, rows in (
            ("coverage_by_top", cov["top"]),
            ("coverage_by_ext", cov["ext"]),
            ("coverage_by_category", cov["category"]),
        ):
            out.executemany(
                """INSERT INTO %s VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"""
                % table,
                [
                    (
                        row["name"], row["files"], row["missing"], row["ok"],
                        row["pending"], row["skipped"], row["error"],
                        row["excluded"], row["chunks"], row["chars"],
                        row["embedded"], row["ocr"], row["bytes"],
                        row["pending_bytes"],
                    )
                    for row in rows
                ],
            )
        out.executemany(
            "INSERT INTO skip_reasons VALUES (?, ?)",
            [(row["reason"], row["documents"]) for row in cov["reasons"]],
        )
        for table, rows in (("pending_files", pending["rows"]), ("problem_files", problems)):
            out.executemany(
                """INSERT INTO %s VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""" % table,
                [
                    (
                        row["path"], row["relative_path"], row["top"],
                        row["category"], row["ext"], row["size"],
                        row["priority"], row["status"], row["error"],
                        row["queued_at"], row["age_seconds"], row["chunks"],
                    )
                    for row in rows
                ],
            )
        out.executemany(
            "INSERT INTO hardlink_duplicates VALUES (?, ?, ?, ?)",
            [(row["dev"], row["inode"], row["paths"], row["bytes"]) for row in hardlinks],
        )
        out.executemany(
            "INSERT INTO scans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [tuple(row) for row in scans],
        )
        out.executemany(
            """INSERT INTO tuning VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            [
                (
                    row["ext"], row["files"], row["ok"], row["pending"],
                    row["skipped"], row["excluded"], row["error"],
                    row["pending_bytes"], row["chunks"], row["embedded"],
                    row["avg_chunks_per_document"], row["avg_chars_per_document"],
                    row["ocr_ratio"], row["skip_ratio"],
                    json.dumps(row["reasons"]),
                    json.dumps(row["suggestions"]),
                )
                for row in tune["extensions"]
            ],
        )
        out.executemany(
            "INSERT INTO tuning_suggestions VALUES (?)",
            [(suggestion,) for suggestion in tune["suggestions"]],
        )
        out.commit()
        out.close()
        os.chmod(temporary, 0o644)
        os.replace(temporary, path)
        os.chmod(path, 0o644)
        return True
    except Exception:  # noqa: BLE001 - reporting must not stop extraction
        LOG.exception("cannot write report database %s", path)
        try:
            os.unlink(temporary)
        except OSError:
            pass
        return False


def coverage_files(
    con: sqlite3.Connection,
    cfg: AISettings,
    state: str = "pending",
    order: str = "size",
    limit: int = 50,
    offset: int = 0,
    root_label: str = "/mnt/tank",
):
    """Per-file drill-down for pending, skipped, excluded, error or ok rows."""
    states = {"pending", "skipped", "excluded", "error", "ok"}
    state = state if state in states else "pending"
    order_sql = {
        "size": "d.source_size DESC, d.path ASC",
        "age": "(d.queued_at IS NULL), d.queued_at ASC, d.path ASC",
        "path": "d.path ASC",
    }.get(order, "d.source_size DESC, d.path ASC")
    limit = max(1, min(int(limit), 500))
    offset = max(0, int(offset))
    category_sql = file_categories.sql_expression("f.ext", "f.path")
    query = (
        "SELECT d.path, d.ext, d.source_size, d.priority, d.status, "
        "d.error, d.queued_at, d.chunks, f.top, f.mtime, "
        + category_sql + " AS category "
        "FROM documents d JOIN files f ON f.path = d.path "
        "WHERE d.status = ? ORDER BY " + order_sql + " LIMIT ? OFFSET ?"
    )
    rows = con.execute(query, (state, limit, offset)).fetchall()
    now = _now()
    return {
        "state": state,
        "order": order,
        "limit": limit,
        "offset": offset,
        "root": root_label,
        "rows": [
            {
                "path": _path_label(row["path"], root_label),
                "relative_path": row["path"],
                "top": row["top"],
                "category": row["category"],
                "ext": row["ext"],
                "size": row["source_size"],
                "priority": row["priority"],
                "status": row["status"],
                "error": row["error"],
                "queued_at": row["queued_at"],
                "age_seconds": (now - row["queued_at"]) if row["queued_at"] else 0,
                "chunks": row["chunks"],
                "mtime": row["mtime"],
            }
            for row in rows
        ],
    }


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
