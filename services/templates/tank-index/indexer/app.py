#!/usr/bin/env python3
"""Read-only filesystem indexer with Prometheus metrics.

The container mounts the pool at /tank read-only.  This process walks the tree,
records metadata (never file contents) in SQLite under /data, and exposes:

  /metrics          Prometheus text format
  /healthz          liveness/readiness JSON
  /api/search?q=    substring search over indexed paths (internal network only)
  /api/largest      largest indexed files
  /api/scan         POST to request an immediate rescan

Only the Python standard library is used, so the image stays small and the
build needs no package index.
"""

from __future__ import annotations

import json
import logging
import os
import posixpath
import signal
import sqlite3
import stat
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import ai_config
import ai_extract
import ai_search
import file_categories

LOG = logging.getLogger("tank-index")


def parse_duration(value: str) -> int:
    """Parse ``30m``, ``12h``, ``1d`` or a plain number of seconds."""
    text = value.strip().lower()
    units = {"s": 1, "m": 60, "h": 3600, "d": 86400}
    if text.isdigit():
        return int(text)
    if text and text[-1] in units:
        try:
            return int(float(text[:-1]) * units[text[-1]])
        except ValueError:
            pass
    raise ValueError("invalid duration: %r" % value)


ROOT = os.environ.get("INDEX_ROOT", "/tank")
ROOT_LABEL = (os.environ.get("INDEX_ROOT_LABEL", "/mnt/tank").rstrip("/") or "/")
DB_PATH = os.environ.get("INDEX_DB", "/data/index.db")
PORT = int(os.environ.get("METRICS_PORT", "9108"))
INTERVAL_SECONDS = parse_duration(os.environ.get("SCAN_INTERVAL", "12h"))
CACHE_SECONDS = int(os.environ.get("METRICS_CACHE_SECONDS", "60"))
TOP_EXTENSIONS = int(os.environ.get("METRICS_TOP_EXTENSIONS", "40"))
TOP_DIRECTORIES = int(os.environ.get("METRICS_TOP_DIRECTORIES", "24"))
BATCH_SIZE = int(os.environ.get("INDEX_BATCH_SIZE", "5000"))

AI = ai_config.from_env()
_AI_EXTRACT_RUNNING = threading.Event()
_AI_EMBED_RUNNING = threading.Event()
_AI_CLEANUP_LOCK = threading.Lock()
_AI_EXTRACT_GATE = threading.Lock()
_AI_EMBED_GATE = threading.Lock()

EXCLUDES = {".zfs", "lost+found"}
EXCLUDES.update(
    name.strip()
    for name in os.environ.get("INDEX_EXCLUDE", "").split(",")
    if name.strip()
)

_STOP = threading.Event()
_SCAN_GATE = threading.Lock()
_CACHE_LOCK = threading.Lock()
_CACHE = (0.0, b"")

INSERT_SQL = """
INSERT OR REPLACE INTO files
  (path, ext, top, size, mtime, mode, uid, gid, inode, dev, nlink,
   is_dir, is_symlink, generation)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
"""


def connect(readonly: bool = False) -> sqlite3.Connection:
    if readonly:
        con = sqlite3.connect(
            Path(os.path.abspath(DB_PATH)).as_uri() + "?mode=ro",
            uri=True,
            timeout=30,
        )
    else:
        con = sqlite3.connect(DB_PATH, timeout=30)
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("PRAGMA synchronous=NORMAL")
    con.execute("PRAGMA busy_timeout=30000")
    # Aggregate queries group over every indexed file.  The container's /tmp
    # is a small tmpfs, so keep SQLite's temp b-trees in memory instead.
    con.execute("PRAGMA temp_store=MEMORY")
    con.execute("PRAGMA cache_size=-65536")
    con.row_factory = sqlite3.Row
    if AI.enabled and AI.embed:
        ai_search.load_vec(con)
    return con


def _ensure_column(
    con: sqlite3.Connection, table: str, column: str, definition: str
) -> None:
    columns = {
        row["name"]
        for row in con.execute("PRAGMA table_info(%s)" % table).fetchall()
    }
    if column not in columns:
        con.execute(
            "ALTER TABLE %s ADD COLUMN %s %s" % (table, column, definition)
        )


def init_db() -> None:
    parent = os.path.dirname(DB_PATH)
    if parent:
        os.makedirs(parent, exist_ok=True)
    con = connect()
    con.executescript(
        """
        CREATE TABLE IF NOT EXISTS files (
          path TEXT PRIMARY KEY,
          ext TEXT NOT NULL,
          top TEXT NOT NULL,
          size INTEGER NOT NULL,
          mtime REAL NOT NULL,
          mode INTEGER NOT NULL,
          uid INTEGER NOT NULL,
          gid INTEGER NOT NULL,
          inode INTEGER NOT NULL,
          dev INTEGER NOT NULL,
          nlink INTEGER NOT NULL,
          is_dir INTEGER NOT NULL,
          is_symlink INTEGER NOT NULL,
          generation INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS files_ext ON files (ext);
        CREATE INDEX IF NOT EXISTS files_top ON files (top);
        CREATE INDEX IF NOT EXISTS files_generation ON files (generation);
        CREATE INDEX IF NOT EXISTS files_hardlink
          ON files (dev, inode) WHERE nlink > 1;

        CREATE TABLE IF NOT EXISTS scans (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          started REAL NOT NULL,
          finished REAL,
          status TEXT NOT NULL,
          files INTEGER NOT NULL DEFAULT 0,
          directories INTEGER NOT NULL DEFAULT 0,
          symlinks INTEGER NOT NULL DEFAULT 0,
          bytes INTEGER NOT NULL DEFAULT 0,
          errors INTEGER NOT NULL DEFAULT 0,
          message TEXT
        );

        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO meta (key, value) VALUES ('successful_scans', 0);

        CREATE TABLE IF NOT EXISTS documents (
          path TEXT PRIMARY KEY,
          source_size INTEGER NOT NULL DEFAULT 0,
          source_mtime REAL NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending',
          ext TEXT NOT NULL DEFAULT '',
          priority INTEGER NOT NULL DEFAULT 9,
          extractor TEXT,
          chars INTEGER NOT NULL DEFAULT 0,
          chunks INTEGER NOT NULL DEFAULT 0,
          ocr INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt REAL,
          queued_at REAL,
          extracted_at REAL
        );
        CREATE INDEX IF NOT EXISTS documents_status ON documents (status);
        CREATE INDEX IF NOT EXISTS documents_next ON documents (next_attempt);
        """
    )
    _ensure_column(con, "documents", "ext", "TEXT NOT NULL DEFAULT ''")
    _ensure_column(con, "documents", "priority", "INTEGER NOT NULL DEFAULT 9")
    _ensure_column(con, "documents", "queued_at", "REAL")
    con.execute(
        """CREATE INDEX IF NOT EXISTS documents_queue
             ON documents (status, priority, source_size)"""
    )
    con.execute(
        """CREATE INDEX IF NOT EXISTS documents_state_size
             ON documents (status, source_size)"""
    )
    con.execute(
        """CREATE INDEX IF NOT EXISTS documents_state_queued
             ON documents (status, queued_at)"""
    )
    con.execute(
        """UPDATE scans
             SET status = 'interrupted', finished = ?, message = ?
           WHERE status = 'running'""",
        (time.time(), "indexer restarted during a scan"),
    )
    con.commit()
    if AI.enabled:
        ai_search.init_schema(con, AI)
        queued = ai_search.rebuild_queue(con, AI)
        if queued:
            LOG.info("queued %d documents for AI extraction", queued)
        purged = ai_search.purge_sensitive(con, AI)
        if purged:
            LOG.warning("purged sensitive content from %d documents", purged)
    con.close()


def _extension(name: str) -> str:
    """Lower-case extension without the dot; '' for dotfiles and no suffix."""
    index = name.rfind(".")
    if index <= 0 or index == len(name) - 1:
        return ""
    ext = name[index + 1 :].lower()
    return ext if len(ext) <= 16 else ""


def _top(rel: str) -> str:
    """First path component, or '.' for entries at the pool root."""
    return rel.split("/", 1)[0] if "/" in rel else "."


def _walk(con: sqlite3.Connection, generation: int):
    files = directories = symlinks = bytes_total = errors = 0
    batch = []
    seen = 0
    stack = [("", ROOT)]

    def flush() -> None:
        nonlocal batch
        if batch:
            con.executemany(INSERT_SQL, batch)
            con.commit()
            batch = []

    try:
        while stack:
            if _STOP.is_set():
                raise InterruptedError()
            rel_dir, abs_dir = stack.pop()
            try:
                iterator = os.scandir(abs_dir)
            except OSError as exc:
                errors += 1
                LOG.warning("cannot list %s: %s", abs_dir, exc)
                continue

            with iterator:
                for entry in iterator:
                    if entry.name in EXCLUDES:
                        continue
                    rel = entry.name if not rel_dir else rel_dir + "/" + entry.name
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except OSError as exc:
                        errors += 1
                        LOG.warning("cannot stat %s: %s", entry.path, exc)
                        continue

                    mode = info.st_mode
                    is_dir = stat.S_ISDIR(mode)
                    is_symlink = stat.S_ISLNK(mode)
                    is_file = stat.S_ISREG(mode)

                    if not (is_dir or is_file or is_symlink):
                        # Sockets, FIFOs and device nodes are not useful in a
                        # file index and must not be opened later.
                        continue

                    size = 0 if is_dir else info.st_size
                    if is_file:
                        files += 1
                        bytes_total += size
                    elif is_dir:
                        directories += 1
                        stack.append((rel, entry.path))
                    else:
                        symlinks += 1

                    batch.append(
                        (
                            rel,
                            _extension(entry.name) if is_file else "",
                            _top(rel),
                            size,
                            info.st_mtime,
                            mode,
                            info.st_uid,
                            info.st_gid,
                            info.st_ino,
                            info.st_dev,
                            info.st_nlink,
                            1 if is_dir else 0,
                            1 if is_symlink else 0,
                            generation,
                        )
                    )
                    if len(batch) >= BATCH_SIZE:
                        flush()

                    seen += 1
                    if seen % 5000 == 0 and _STOP.is_set():
                        raise InterruptedError()
    finally:
        flush()

    return files, directories, symlinks, bytes_total, errors


def _invalidate_cache() -> None:
    global _CACHE
    with _CACHE_LOCK:
        _CACHE = (0.0, b"")


def scan() -> None:
    if _STOP.is_set():
        return

    con = connect()
    started = time.time()
    generation = int(started * 1000)
    scan_id = con.execute(
        "INSERT INTO scans (started, status) VALUES (?, 'running')", (started,)
    ).lastrowid
    con.commit()
    LOG.info("scan %d started: %s", scan_id, ROOT)

    try:
        files, directories, symlinks, bytes_total, errors = _walk(con, generation)
    except InterruptedError:
        con.execute(
            """UPDATE scans
                 SET finished = ?, status = 'interrupted', message = ?
               WHERE id = ?""",
            (time.time(), "indexer stopped during the scan", scan_id),
        )
        con.commit()
        con.close()
        _invalidate_cache()
        LOG.info("scan %d interrupted", scan_id)
        return
    except Exception as exc:  # noqa: BLE001 - keep the service alive
        con.execute(
            """UPDATE scans
                 SET finished = ?, status = 'error', message = ?
               WHERE id = ?""",
            (time.time(), "%s: %s" % (type(exc).__name__, exc), scan_id),
        )
        con.commit()
        con.close()
        _invalidate_cache()
        LOG.exception("scan %d failed", scan_id)
        return

    finished = time.time()
    # Everything not seen by this walk is gone (or was never readable).
    con.execute("DELETE FROM files WHERE generation != ?", (generation,))
    queued = ai_search.rebuild_queue(con, AI) if AI.enabled else 0
    con.execute(
        """UPDATE scans
             SET finished = ?, status = 'success', files = ?, directories = ?,
                 symlinks = ?, bytes = ?, errors = ?
           WHERE id = ?""",
        (finished, files, directories, symlinks, bytes_total, errors, scan_id),
    )
    con.execute(
        "UPDATE meta SET value = value + 1 WHERE key = 'successful_scans'"
    )
    con.execute(
        """DELETE FROM scans
            WHERE id NOT IN (SELECT id FROM scans ORDER BY id DESC LIMIT 200)"""
    )
    con.commit()
    try:
        con.execute("PRAGMA wal_checkpoint(PASSIVE)")
    except sqlite3.Error:
        pass
    con.close()
    _invalidate_cache()
    LOG.info(
        "scan %d finished in %.1fs: %d files, %d dirs, %d symlinks, "
        "%d bytes, %d errors",
        scan_id,
        finished - started,
        files,
        directories,
        symlinks,
        bytes_total,
        errors,
    )
    _schedule_ai_cleanup()


def run_scan_guarded() -> bool:
    if not _SCAN_GATE.acquire(blocking=False):
        LOG.info("scan already running; skipping")
        return False
    try:
        scan()
    except Exception:  # noqa: BLE001 - never kill the worker thread
        LOG.exception("unexpected scan failure")
    finally:
        _SCAN_GATE.release()
    return True


def _initial_delay() -> int:
    """Seconds until the next scheduled scan after a restart.

    A container restart or host reboot should not trigger a full walk when the
    last one succeeded recently; the interval is measured from its finish.
    Failed or interrupted scans return 0 so the walk is retried immediately.
    """
    try:
        con = connect(readonly=True)
        row = con.execute(
            "SELECT status, finished FROM scans ORDER BY id DESC LIMIT 1"
        ).fetchone()
        con.close()
    except sqlite3.Error:
        return 0
    if row is None or row["status"] != "success" or not row["finished"]:
        return 0
    return max(0, int(INTERVAL_SECONDS - (time.time() - row["finished"])))


def _worker() -> None:
    delay = _initial_delay()
    if delay:
        LOG.info(
            "last successful scan is recent; next scan in %d seconds", delay
        )
        if _STOP.wait(delay):
            return
    while not _STOP.is_set():
        run_scan_guarded()
        if _STOP.wait(INTERVAL_SECONDS):
            return


def _ai_cleanup() -> None:
    if not _AI_CLEANUP_LOCK.acquire(blocking=False):
        return
    try:
        con = connect()
        try:
            removed = ai_search.cleanup_orphans(con)
        finally:
            con.close()
        if removed:
            LOG.info("removed %d orphaned AI documents", removed)
            _invalidate_cache()
    except Exception:  # noqa: BLE001 - cleanup is best-effort
        LOG.exception("AI orphan cleanup failed")
    finally:
        _AI_CLEANUP_LOCK.release()


def _schedule_ai_cleanup() -> None:
    if AI.enabled:
        threading.Thread(
            target=_ai_cleanup, name="ai-cleanup", daemon=True
        ).start()


def _extract_one(
    path: str, ext: str, size: int, mtime: float, priority: int
) -> None:
    absolute = os.path.join(ROOT, path)
    try:
        extraction = ai_extract.extract_file(absolute, ext, size, AI)
    except (ValueError, OSError) as exc:
        con = connect()
        try:
            ai_search.mark_skipped(
                con, path, ext, size, mtime, priority, str(exc)
            )
        finally:
            con.close()
        LOG.info("skipped %s: %s", path, exc)
        return
    except Exception as exc:  # noqa: BLE001 - retry transient failures
        con = connect()
        try:
            ai_search.mark_error(
                con, path, ext, size, mtime, priority,
                "%s: %s" % (type(exc).__name__, exc), AI,
            )
        finally:
            con.close()
        LOG.warning("extract failed %s: %s", path, exc)
        return

    if AI.sensitive_filter and ai_extract.contains_sensitive(extraction.text):
        con = connect()
        try:
            ai_search.mark_skipped(
                con, path, ext, size, mtime, priority,
                "sensitive content (password/PIN/key)",
            )
        finally:
            con.close()
        LOG.info("skipped sensitive content: %s", path)
        return

    con = connect()
    try:
        chunks = ai_search.store_document(
            con, path, ext, size, mtime, priority, extraction, AI
        )
    finally:
        con.close()
    LOG.info(
        "indexed %s (%s, %d chars, %d chunks%s)",
        path,
        extraction.extractor,
        len(extraction.text),
        chunks,
        ", OCR" if extraction.ocr else "",
    )
    for note in extraction.notes:
        LOG.debug("%s: %s", path, note)


def _extract_worker() -> None:
    while not _STOP.is_set():
        # Do not compete with the metadata walk for the disks or the writer.
        if _SCAN_GATE.locked():
            if _STOP.wait(5):
                return
            continue
        if not _AI_EXTRACT_GATE.acquire(blocking=False):
            if _STOP.wait(5):
                return
            continue
        try:
            _AI_EXTRACT_RUNNING.set()
            con = connect()
            try:
                rows = ai_search.pending_documents(con, AI, AI.extract_batch)
            finally:
                con.close()
            if not rows:
                _AI_EXTRACT_RUNNING.clear()
                if _STOP.wait(15):
                    return
                continue
            for row in rows:
                if _STOP.is_set():
                    return
                _extract_one(
                    row["path"], row["ext"], row["size"], row["mtime"],
                    row["priority"],
                )
                _invalidate_cache()
                if AI.extract_pause and _STOP.wait(AI.extract_pause):
                    return
        except Exception:  # noqa: BLE001 - keep the worker alive
            LOG.exception("AI extraction batch failed")
            if _STOP.wait(30):
                return
        finally:
            _AI_EXTRACT_RUNNING.clear()
            _AI_EXTRACT_GATE.release()


def _embed_worker() -> None:
    while not _STOP.is_set():
        if not _AI_EMBED_GATE.acquire(blocking=False):
            if _STOP.wait(5):
                return
            continue
        done = 0
        try:
            _AI_EMBED_RUNNING.set()
            con = connect()
            try:
                done = ai_search.embed_pending(con, AI, AI.embed_batch)
            finally:
                con.close()
        except Exception:  # noqa: BLE001 - model or vector failure
            LOG.exception("embedding batch failed")
            if _STOP.wait(60):
                return
        finally:
            _AI_EMBED_RUNNING.clear()
            _AI_EMBED_GATE.release()

        if done:
            _invalidate_cache()
            if AI.embed_pause and _STOP.wait(AI.embed_pause):
                return
        else:
            if _STOP.wait(15):
                return


def _report_worker() -> None:
    while not _STOP.is_set():
        try:
            con = connect(readonly=True)
            try:
                ai_search.write_report(con, AI, AI.report_path)
            finally:
                con.close()
        except Exception:  # noqa: BLE001 - reporting is optional
            LOG.exception("AI report failed")
        if _STOP.wait(max(30, AI.report_interval)):
            return


def _escape_label(value) -> str:
    return (
        str(value)
        .replace("\\", "\\\\")
        .replace("\n", "\\n")
        .replace('"', '\\"')
    )


def _metric(lines, name, value, **labels) -> None:
    if labels:
        rendered = ",".join(
            '%s="%s"' % (key, _escape_label(val)) for key, val in labels.items()
        )
        lines.append("%s{%s} %s" % (name, rendered, value))
    else:
        lines.append("%s %s" % (name, value))


def _help(lines, name, kind, text) -> None:
    lines.append("# HELP %s %s" % (name, text))
    lines.append("# TYPE %s %s" % (name, kind))


def _top_n(rows, limit: int, aggregate_label: str = "other"):
    """Return (kept_rows, rest row or None) ordered by the second column."""
    ordered = sorted(rows, key=lambda row: row[1], reverse=True)
    if len(ordered) <= limit:
        return ordered, None
    kept = ordered[:limit]
    rest_count = sum(row[1] for row in ordered[limit:])
    rest_bytes = sum(row[2] for row in ordered[limit:])
    return kept, (aggregate_label, rest_count, rest_bytes)


def build_metrics() -> bytes:
    now = time.time()
    lines = []

    try:
        con = connect(readonly=True)
    except sqlite3.Error as exc:
        LOG.error("cannot open index for metrics: %s", exc)
        _help(lines, "tank_index_scan_success", "gauge", "1 when the last scan succeeded.")
        _metric(lines, "tank_index_scan_success", 0)
        return ("\n".join(lines) + "\n").encode()

    try:
        totals = con.execute(
            """SELECT
                 COALESCE(SUM(CASE WHEN is_dir = 0 AND is_symlink = 0
                                   THEN 1 ELSE 0 END), 0) AS files,
                 COALESCE(SUM(CASE WHEN is_dir = 1 THEN 1 ELSE 0 END), 0) AS dirs,
                 COALESCE(SUM(CASE WHEN is_symlink = 1 THEN 1 ELSE 0 END), 0) AS symlinks,
                 COALESCE(SUM(CASE WHEN is_dir = 0 AND is_symlink = 0
                                   THEN size ELSE 0 END), 0) AS bytes
               FROM files"""
        ).fetchone()

        _help(lines, "tank_index_files_total", "gauge", "Indexed regular files.")
        _metric(lines, "tank_index_files_total", totals["files"])
        _help(lines, "tank_index_directories_total", "gauge", "Indexed directories.")
        _metric(lines, "tank_index_directories_total", totals["dirs"])
        _help(lines, "tank_index_symlinks_total", "gauge", "Indexed symbolic links.")
        _metric(lines, "tank_index_symlinks_total", totals["symlinks"])
        _help(lines, "tank_index_bytes_total", "gauge", "Logical bytes of indexed regular files.")
        _metric(lines, "tank_index_bytes_total", totals["bytes"])

        ext_rows = con.execute(
            """SELECT ext, COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes
                 FROM files
                WHERE is_dir = 0 AND is_symlink = 0
                GROUP BY ext"""
        ).fetchall()
        ext_rows = [
            (row["ext"] if row["ext"] else "none", row["count"], row["bytes"])
            for row in ext_rows
        ]
        kept, rest = _top_n(ext_rows, TOP_EXTENSIONS)
        _help(lines, "tank_index_files_by_extension", "gauge", "Files grouped by extension.")
        _help(lines, "tank_index_bytes_by_extension", "gauge", "Bytes grouped by extension.")
        for ext, count, size in kept:
            _metric(lines, "tank_index_files_by_extension", count, ext=ext)
            _metric(lines, "tank_index_bytes_by_extension", size, ext=ext)
        if rest:
            _metric(lines, "tank_index_files_by_extension", rest[1], ext=rest[0])
            _metric(lines, "tank_index_bytes_by_extension", rest[2], ext=rest[0])

        dir_rows = con.execute(
            """SELECT top, COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes
                 FROM files
                WHERE is_dir = 0 AND is_symlink = 0
                GROUP BY top"""
        ).fetchall()
        dir_rows = [(row["top"], row["count"], row["bytes"]) for row in dir_rows]
        kept, rest = _top_n(dir_rows, TOP_DIRECTORIES)
        _help(
            lines,
            "tank_index_files_by_top_directory",
            "gauge",
            "Files grouped by first path component.",
        )
        _help(
            lines,
            "tank_index_bytes_by_top_directory",
            "gauge",
            "Bytes grouped by first path component.",
        )
        for directory, count, size in kept:
            _metric(lines, "tank_index_files_by_top_directory", count, dir=directory)
            _metric(lines, "tank_index_bytes_by_top_directory", size, dir=directory)
        if rest:
            _metric(lines, "tank_index_files_by_top_directory", rest[1], dir=rest[0])
            _metric(lines, "tank_index_bytes_by_top_directory", rest[2], dir=rest[0])

        age_rows = con.execute(
            """SELECT CASE
                        WHEN mtime >= ? THEN '7d'
                        WHEN mtime >= ? THEN '30d'
                        WHEN mtime >= ? THEN '90d'
                        WHEN mtime >= ? THEN '1y'
                        ELSE 'older'
                      END AS bucket,
                      COUNT(*) AS count
                 FROM files
                WHERE is_dir = 0 AND is_symlink = 0
                GROUP BY bucket""",
            (
                now - 7 * 86400,
                now - 30 * 86400,
                now - 90 * 86400,
                now - 365 * 86400,
            ),
        ).fetchall()
        age = {row["bucket"]: row["count"] for row in age_rows}
        _help(lines, "tank_index_files_by_age", "gauge", "Files grouped by modification age.")
        for bucket in ("7d", "30d", "90d", "1y", "older"):
            _metric(lines, "tank_index_files_by_age", age.get(bucket, 0), age=bucket)

        size_rows = con.execute(
            """SELECT CASE
                        WHEN size < 1048576 THEN '<1MiB'
                        WHEN size < 104857600 THEN '1-100MiB'
                        WHEN size < 1073741824 THEN '100MiB-1GiB'
                        WHEN size < 10737418240 THEN '1-10GiB'
                        ELSE '>=10GiB'
                      END AS bucket,
                      COUNT(*) AS count
                 FROM files
                WHERE is_dir = 0 AND is_symlink = 0
                GROUP BY bucket"""
        ).fetchall()
        size = {row["bucket"]: row["count"] for row in size_rows}
        _help(lines, "tank_index_files_by_size", "gauge", "Files grouped by logical size.")
        for bucket in ("<1MiB", "1-100MiB", "100MiB-1GiB", "1-10GiB", ">=10GiB"):
            _metric(lines, "tank_index_files_by_size", size.get(bucket, 0), size=bucket)

        category_expr = file_categories.sql_expression("ext", "path")
        category_rows = con.execute(
            "SELECT " + category_expr + " AS category, COUNT(*) AS count, "
            "COALESCE(SUM(size), 0) AS bytes FROM files "
            "WHERE is_dir = 0 AND is_symlink = 0 GROUP BY category"
        ).fetchall()
        category_counts = {
            row["category"]: row["count"] for row in category_rows
        }
        category_bytes = {
            row["category"]: row["bytes"] for row in category_rows
        }
        _help(lines, "tank_index_files_by_category", "gauge", "Files grouped by file type category.")
        _help(lines, "tank_index_bytes_by_category", "gauge", "Bytes grouped by file type category.")
        for category in file_categories.CATEGORY_NAMES:
            _metric(
                lines, "tank_index_files_by_category",
                category_counts.get(category, 0), category=category,
            )
            _metric(
                lines, "tank_index_bytes_by_category",
                category_bytes.get(category, 0), category=category,
            )

        last = con.execute("SELECT * FROM scans ORDER BY id DESC LIMIT 1").fetchone()
        last_ok = con.execute(
            "SELECT * FROM scans WHERE status = 'success' ORDER BY id DESC LIMIT 1"
        ).fetchone()
        successes = con.execute(
            "SELECT value FROM meta WHERE key = 'successful_scans'"
        ).fetchone()

        _help(lines, "tank_index_scan_running", "gauge", "1 while a scan is running.")
        _metric(lines, "tank_index_scan_running", 1 if _SCAN_GATE.locked() else 0)
        _help(lines, "tank_index_scan_success", "gauge", "1 when the latest scan succeeded.")
        _metric(
            lines,
            "tank_index_scan_success",
            1 if last is not None and last["status"] == "success" else 0,
        )
        _help(lines, "tank_index_scans_total", "counter", "Successful scans since the index was created.")
        _metric(
            lines,
            "tank_index_scans_total",
            successes["value"] if successes is not None else 0,
        )

        started = last["started"] if last is not None else 0
        finished = (last["finished"] or 0) if last is not None else 0
        duration = (finished - started) if finished and started else 0
        _help(lines, "tank_index_last_scan_started_timestamp_seconds", "gauge", "Start time of the latest scan.")
        _metric(lines, "tank_index_last_scan_started_timestamp_seconds", "%.3f" % started)
        _help(lines, "tank_index_last_scan_finished_timestamp_seconds", "gauge", "Finish time of the latest scan (0 while running).")
        _metric(lines, "tank_index_last_scan_finished_timestamp_seconds", "%.3f" % finished)
        _help(lines, "tank_index_last_scan_duration_seconds", "gauge", "Duration of the latest completed scan.")
        _metric(lines, "tank_index_last_scan_duration_seconds", "%.3f" % duration)
        _help(lines, "tank_index_last_scan_files", "gauge", "Files seen by the latest scan.")
        _metric(lines, "tank_index_last_scan_files", last["files"] if last is not None else 0)
        _help(lines, "tank_index_last_scan_directories", "gauge", "Directories seen by the latest scan.")
        _metric(
            lines,
            "tank_index_last_scan_directories",
            last["directories"] if last is not None else 0,
        )
        _help(lines, "tank_index_last_scan_bytes", "gauge", "Bytes seen by the latest scan.")
        _metric(lines, "tank_index_last_scan_bytes", last["bytes"] if last is not None else 0)
        _help(lines, "tank_index_last_scan_errors", "gauge", "Stat/list errors during the latest scan.")
        _metric(lines, "tank_index_last_scan_errors", last["errors"] if last is not None else 0)

        ok_finished = (last_ok["finished"] or last_ok["started"]) if last_ok else 0
        _help(lines, "tank_index_last_scan_success_timestamp_seconds", "gauge", "Finish time of the last successful scan.")
        _metric(lines, "tank_index_last_scan_success_timestamp_seconds", "%.3f" % ok_finished)
        _help(lines, "tank_index_seconds_since_last_successful_scan", "gauge", "Age of the last successful scan, computed at scrape time.")
        _metric(
            lines,
            "tank_index_seconds_since_last_successful_scan",
            "%.3f" % ((now - ok_finished) if ok_finished else 0),
        )

        try:
            db_bytes = sum(
                os.path.getsize(DB_PATH + suffix)
                for suffix in ("", "-wal", "-shm")
                if os.path.exists(DB_PATH + suffix)
            )
        except OSError:
            db_bytes = 0
        _help(lines, "tank_index_db_size_bytes", "gauge", "Size of the SQLite index including WAL.")
        _metric(lines, "tank_index_db_size_bytes", db_bytes)

        if AI.enabled:
            try:
                ai_status = ai_search.status(con, AI)
                _help(lines, "tank_index_ai_enabled", "gauge", "1 when AI indexing is enabled.")
                _metric(lines, "tank_index_ai_enabled", 1)
                _help(lines, "tank_index_documents_total", "gauge", "Documents by extraction status.")
                for name, count in sorted(ai_status["documents"].items()):
                    _metric(lines, "tank_index_documents_total", count, status=name)
                _help(lines, "tank_index_chunks_total", "gauge", "Extracted text chunks.")
                _metric(lines, "tank_index_chunks_total", ai_status["chunks_total"])
                _help(lines, "tank_index_chunks_embedded", "gauge", "Chunks with a vector embedding.")
                _metric(lines, "tank_index_chunks_embedded", ai_status["chunks_embedded"])
                _help(lines, "tank_index_ai_extract_queue", "gauge",
                      "Documents with actionable extraction work (pending or retryable errors).")
                _metric(lines, "tank_index_ai_extract_queue", ai_status["documents_pending"])
                _help(lines, "tank_index_ai_errors_retryable", "gauge",
                      "Error documents that still have retries left.")
                _metric(lines, "tank_index_ai_errors_retryable", ai_status["errors_retryable"])
                _help(lines, "tank_index_ai_errors_exhausted", "gauge",
                      "Error documents that exhausted AI_MAX_ATTEMPTS; permanent until re-queued.")
                _metric(lines, "tank_index_ai_errors_exhausted", ai_status["errors_exhausted"])
                _help(lines, "tank_index_ai_embed_queue", "gauge", "Chunks waiting for an embedding.")
                _metric(
                    lines, "tank_index_ai_embed_queue",
                    ai_status["chunks_pending_embedding"],
                )
                _help(lines, "tank_index_ai_extract_running", "gauge",
                      "Instantaneous: 1 while an extraction batch runs; see tank_index_ai_extract_queue for the backlog.")
                _metric(
                    lines, "tank_index_ai_extract_running",
                    1 if _AI_EXTRACT_RUNNING.is_set() else 0,
                )
                _help(lines, "tank_index_ai_embed_running", "gauge",
                      "Instantaneous: 1 during a short embedding burst; see tank_index_ai_embed_queue for the backlog.")
                _metric(
                    lines, "tank_index_ai_embed_running",
                    1 if _AI_EMBED_RUNNING.is_set() else 0,
                )
                _help(lines, "tank_index_ai_vector_store", "gauge", "1 when sqlite-vec is available.")
                _metric(
                    lines, "tank_index_ai_vector_store",
                    1 if ai_search.VEC_AVAILABLE else 0,
                )
                _help(lines, "tank_index_ai_model_info", "gauge", "Embedding model metadata.")
                _metric(
                    lines, "tank_index_ai_model_info", 1,
                    model=AI.model, dim=AI.dim,
                )
                ocr_docs = con.execute(
                    "SELECT COUNT(*) AS count FROM documents WHERE ocr = 1"
                ).fetchone()["count"]
                _help(lines, "tank_index_ai_ocr_documents", "gauge", "Documents that used OCR.")
                _metric(lines, "tank_index_ai_ocr_documents", ocr_docs)
                try:
                    report_ts = os.path.getmtime(AI.report_path)
                except OSError:
                    report_ts = 0
                _help(lines, "tank_index_ai_report_timestamp_seconds", "gauge", "Mtime of the Grafana report database.")
                _metric(lines, "tank_index_ai_report_timestamp_seconds", "%.3f" % report_ts)

                coverage = ai_search.coverage(con, AI)
                overall = coverage["overall"]
                _help(lines, "tank_index_ai_files_missing_document", "gauge", "Regular files without an AI document row.")
                _metric(lines, "tank_index_ai_files_missing_document", overall["missing_documents"])
                _help(lines, "tank_index_ai_documents_ok_without_chunks", "gauge", "Successful extractions with no chunks.")
                _metric(lines, "tank_index_ai_documents_ok_without_chunks", overall["ok_without_chunks"])
                _help(lines, "tank_index_ai_documents_orphaned", "gauge", "Document rows whose file no longer exists.")
                _metric(lines, "tank_index_ai_documents_orphaned", overall["orphaned_documents"])
                _help(lines, "tank_index_ai_pending_bytes", "gauge", "Logical bytes waiting for extraction.")
                _metric(lines, "tank_index_ai_pending_bytes", overall["pending_bytes"])
                _help(lines, "tank_index_ai_pending_oldest_seconds", "gauge", "Age of the oldest queued document.")
                _metric(lines, "tank_index_ai_pending_oldest_seconds", "%.3f" % overall["oldest_pending_seconds"])
                _help(lines, "tank_index_ai_hardlink_groups", "gauge", "Hard-linked inode groups with multiple paths.")
                _metric(lines, "tank_index_ai_hardlink_groups", overall["hardlink_groups"])
                _help(lines, "tank_index_ai_hardlink_paths", "gauge", "Paths in hard-linked inode groups.")
                _metric(lines, "tank_index_ai_hardlink_paths", overall["hardlink_paths"])
                _help(lines, "tank_index_ai_hardlink_bytes", "gauge", "Logical bytes represented by hard-linked paths.")
                _metric(lines, "tank_index_ai_hardlink_bytes", overall["hardlink_bytes"])
                _help(lines, "tank_index_ai_empty_files", "gauge", "Regular zero-byte files.")
                _metric(lines, "tank_index_ai_empty_files", overall["empty_files"])
                _help(lines, "tank_index_ai_avg_chunks_per_document", "gauge", "Average chunks per extracted document.")
                _metric(lines, "tank_index_ai_avg_chunks_per_document", "%.3f" % overall["avg_chunks_per_document"])
                _help(lines, "tank_index_ai_avg_chars_per_chunk", "gauge", "Average characters per chunk.")
                _metric(lines, "tank_index_ai_avg_chars_per_chunk", "%.3f" % overall["avg_chars_per_chunk"])
                _help(lines, "tank_index_ai_ocr_ratio", "gauge", "Fraction of extracted documents that used OCR.")
                _metric(lines, "tank_index_ai_ocr_ratio", "%.4f" % overall["ocr_ratio"])

                counters = {
                    row["key"]: row["value"]
                    for row in con.execute(
                        "SELECT key, value FROM meta WHERE key LIKE 'ai_%_total'"
                    )
                }
                for name in (
                    "ai_extracted_total", "ai_skipped_total",
                    "ai_errors_total", "ai_embedded_total",
                ):
                    metric = "tank_index_" + name
                    _help(lines, metric, "counter", "Cumulative AI work counter.")
                    _metric(lines, metric, counters.get(name, 0))

                _help(lines, "tank_index_ai_files_by_top", "gauge", "Files by first path component.")
                _help(lines, "tank_index_ai_documents_by_top", "gauge", "Documents by top and state.")
                _help(lines, "tank_index_ai_chunks_by_top", "gauge", "Chunks by top.")
                _help(lines, "tank_index_ai_embedded_by_top", "gauge", "Embedded chunks by top.")
                _help(lines, "tank_index_ai_pending_bytes_by_top", "gauge", "Pending bytes by top.")
                for row in coverage["top"]:
                    name = row["name"]
                    _metric(lines, "tank_index_ai_files_by_top", row["files"], top=name)
                    _metric(lines, "tank_index_ai_chunks_by_top", row["chunks"], top=name)
                    _metric(lines, "tank_index_ai_embedded_by_top", row["embedded"], top=name)
                    _metric(lines, "tank_index_ai_pending_bytes_by_top", row["pending_bytes"], top=name)
                    for state in ("missing", "ok", "pending", "skipped", "error", "excluded"):
                        _metric(
                            lines, "tank_index_ai_documents_by_top",
                            row[state], top=name, state=state,
                        )

                _help(lines, "tank_index_ai_files_by_ext", "gauge", "Files by extension.")
                _help(lines, "tank_index_ai_documents_by_ext", "gauge", "Documents by extension and state.")
                _help(lines, "tank_index_ai_chunks_by_ext", "gauge", "Chunks by extension.")
                _help(lines, "tank_index_ai_embedded_by_ext", "gauge", "Embedded chunks by extension.")
                _help(lines, "tank_index_ai_pending_bytes_by_ext", "gauge", "Pending bytes by extension.")
                for row in coverage["ext"]:
                    name = row["name"]
                    _metric(lines, "tank_index_ai_files_by_ext", row["files"], ext=name)
                    _metric(lines, "tank_index_ai_chunks_by_ext", row["chunks"], ext=name)
                    _metric(lines, "tank_index_ai_embedded_by_ext", row["embedded"], ext=name)
                    _metric(lines, "tank_index_ai_pending_bytes_by_ext", row["pending_bytes"], ext=name)
                    for state in ("missing", "ok", "pending", "skipped", "error", "excluded"):
                        _metric(
                            lines, "tank_index_ai_documents_by_ext",
                            row[state], ext=name, state=state,
                        )

                _help(lines, "tank_index_ai_files_by_category", "gauge", "Files by file type category.")
                _help(lines, "tank_index_ai_documents_by_category", "gauge", "Documents by category and state.")
                _help(lines, "tank_index_ai_chunks_by_category", "gauge", "Chunks by category.")
                _help(lines, "tank_index_ai_embedded_by_category", "gauge", "Embedded chunks by category.")
                _help(lines, "tank_index_ai_pending_bytes_by_category", "gauge", "Pending bytes by category.")
                for row in coverage["category"]:
                    name = row["name"]
                    _metric(lines, "tank_index_ai_files_by_category", row["files"], category=name)
                    _metric(lines, "tank_index_ai_chunks_by_category", row["chunks"], category=name)
                    _metric(lines, "tank_index_ai_embedded_by_category", row["embedded"], category=name)
                    _metric(lines, "tank_index_ai_pending_bytes_by_category", row["pending_bytes"], category=name)
                    for state in ("missing", "ok", "pending", "skipped", "error", "excluded"):
                        _metric(
                            lines, "tank_index_ai_documents_by_category",
                            row[state], category=name, state=state,
                        )

                _help(lines, "tank_index_ai_skipped_reason", "gauge", "Skipped, excluded or failed documents by reason.")
                for row in coverage["reasons"]:
                    _metric(
                        lines, "tank_index_ai_skipped_reason",
                        row["documents"], reason=row["reason"],
                    )
            except sqlite3.Error as exc:
                LOG.debug("AI metrics unavailable: %s", exc)
    finally:
        con.close()

    return ("\n".join(lines) + "\n").encode()


def metrics_payload() -> bytes:
    global _CACHE
    now = time.time()
    with _CACHE_LOCK:
        cached_at, payload = _CACHE
        if payload and now - cached_at < CACHE_SECONDS:
            return payload
    payload = build_metrics()
    with _CACHE_LOCK:
        _CACHE = (time.time(), payload)
    return payload


def _iso(epoch: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(epoch))


def _relative_path(value: str) -> str:
    value = (value or "").strip()
    for prefix in (ROOT_LABEL, ROOT):
        if value == prefix:
            return ""
        if value.startswith(prefix.rstrip("/") + "/"):
            value = value[len(prefix.rstrip("/")) + 1:]
            break
    value = value.lstrip("/")
    normalized = posixpath.normpath(value) if value else ""
    if normalized in ("", "."):
        return ""
    if normalized == ".." or normalized.startswith("../"):
        raise ValueError("path escapes the index root")
    return normalized


def _absolute_path(relative: str) -> str:
    absolute = os.path.join(ROOT, relative)
    real = os.path.realpath(absolute)
    root = os.path.realpath(ROOT)
    if real != root and not real.startswith(root + os.sep):
        raise ValueError("path escapes the index root")
    return absolute


def _read_raw_text(relative: str):
    if not relative:
        return None
    absolute = _absolute_path(relative)
    if os.path.islink(absolute) or not os.path.isfile(absolute):
        return None
    text = ai_extract.read_text_file(
        absolute, AI, limit_bytes=min(AI.max_file_bytes, 4 * 1024 * 1024)
    )
    if text is None:
        return None
    if len(text) > AI.max_text_chars:
        text = text[: AI.max_text_chars]
    return text


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "tank-index/1.0"

    def log_message(self, fmt, *args):  # noqa: A003 - stdlib signature
        LOG.debug("%s - %s", self.address_string(), fmt % args)

    def _reply(self, code: int, body: bytes, content_type: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _json(self, code: int, value) -> None:
        self._reply(
            code,
            (json.dumps(value, sort_keys=True) + "\n").encode(),
            "application/json",
        )

    def _connect(self):
        return connect(readonly=True)

    def do_GET(self):  # noqa: N802 - stdlib signature
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/metrics":
            try:
                payload = metrics_payload()
            except Exception as exc:  # noqa: BLE001 - report instead of EOF
                LOG.exception("metrics generation failed")
                self._json(500, {"error": str(exc)})
                return
            self._reply(
                200,
                payload,
                "text/plain; version=0.0.4; charset=utf-8",
            )
            return

        if path == "/healthz":
            try:
                con = self._connect()
                con.execute("SELECT 1").fetchone()
                con.close()
            except sqlite3.Error as exc:
                self._json(503, {"ok": False, "error": str(exc)})
                return
            self._json(
                200,
                {
                    "ok": True,
                    "scan_running": _SCAN_GATE.locked(),
                    "ai_extract_running": _AI_EXTRACT_RUNNING.is_set(),
                    "ai_embed_running": _AI_EMBED_RUNNING.is_set(),
                    "root": ROOT,
                    "database": DB_PATH,
                },
            )
            return

        if path == "/api/ai/coverage":
            if not AI.enabled:
                self._json(503, {"error": "AI indexing is disabled"})
                return
            query = parse_qs(parsed.query)
            group = query.get("group", [""])[0]
            try:
                limit = int(query.get("limit", ["50"])[0])
            except ValueError:
                limit = 50
            limit = max(1, min(limit, 200))
            try:
                con = self._connect()
                try:
                    result = ai_search.coverage(con, AI)
                finally:
                    con.close()
            except sqlite3.Error as exc:
                self._json(503, {"error": str(exc)})
                return
            if group in ("top", "ext", "category"):
                payload = {
                    "group": group,
                    "overall": result["overall"],
                    "rows": result[group][:limit],
                }
            else:
                payload = {
                    "overall": result["overall"],
                    "top": result["top"][:limit],
                    "ext": result["ext"][:limit],
                    "reasons": result["reasons"],
                }
            self._json(200, payload)
            return

        if path == "/api/ai/tuning":
            if not AI.enabled:
                self._json(503, {"error": "AI indexing is disabled"})
                return
            try:
                con = self._connect()
                try:
                    result = ai_search.tuning(con, AI)
                finally:
                    con.close()
            except sqlite3.Error as exc:
                self._json(503, {"error": str(exc)})
                return
            self._json(200, result)
            return

        if path == "/api/ai/coverage/files":
            if not AI.enabled:
                self._json(503, {"error": "AI indexing is disabled"})
                return
            query = parse_qs(parsed.query)
            state = query.get("state", ["pending"])[0]
            order = query.get("order", ["size"])[0]
            try:
                limit = int(query.get("limit", ["50"])[0])
                offset = int(query.get("offset", ["0"])[0])
            except ValueError:
                limit, offset = 50, 0
            try:
                con = self._connect()
                try:
                    result = ai_search.coverage_files(
                        con, AI, state, order, limit, offset, ROOT_LABEL
                    )
                finally:
                    con.close()
            except sqlite3.Error as exc:
                self._json(503, {"error": str(exc)})
                return
            self._json(200, result)
            return

        if path == "/api/ai/status":
            if not AI.enabled:
                self._json(200, {"enabled": False})
                return
            try:
                con = self._connect()
                try:
                    result = ai_search.status(con, AI)
                finally:
                    con.close()
            except sqlite3.Error as exc:
                self._json(503, {"error": str(exc)})
                return
            result.update({
                "enabled": True,
                "scan_running": _SCAN_GATE.locked(),
                "ai_extract_running": _AI_EXTRACT_RUNNING.is_set(),
                "ai_embed_running": _AI_EMBED_RUNNING.is_set(),
                "root": ROOT_LABEL,
            })
            self._json(200, result)
            return

        if path == "/api/ai/search":
            if not AI.enabled:
                self._json(503, {"error": "AI indexing is disabled"})
                return
            query = parse_qs(parsed.query)
            needle = query.get("q", [""])[0].strip()
            try:
                limit = int(query.get("limit", ["10"])[0])
            except ValueError:
                limit = 10
            mode = query.get("mode", ["hybrid"])[0]
            try:
                prefix = _relative_path(query.get("path", [""])[0])
            except ValueError as exc:
                self._json(400, {"error": str(exc)})
                return
            extensions = [
                value.strip()
                for value in query.get("ext", [""])[0].split(",")
                if value.strip()
            ]
            try:
                con = self._connect()
                try:
                    result = ai_search.search(
                        con, needle, AI, limit, mode, prefix, extensions,
                        ROOT_LABEL,
                    )
                finally:
                    con.close()
            except ValueError as exc:
                self._json(400, {"error": str(exc)})
                return
            except sqlite3.Error as exc:
                self._json(503, {"error": str(exc)})
                return
            self._json(200, result)
            return

        if path == "/api/ai/explain":
            if not AI.enabled:
                self._json(503, {"error": "AI indexing is disabled"})
                return
            query = parse_qs(parsed.query)
            needle = query.get("q", [""])[0].strip()
            try:
                limit = int(query.get("limit", ["10"])[0])
            except ValueError:
                limit = 10
            try:
                prefix = _relative_path(query.get("path", [""])[0])
            except ValueError as exc:
                self._json(400, {"error": str(exc)})
                return
            extensions = [
                value.strip()
                for value in query.get("ext", [""])[0].split(",")
                if value.strip()
            ]
            try:
                con = self._connect()
                try:
                    result = ai_search.explain(
                        con, needle, AI, limit, prefix, extensions,
                        ROOT_LABEL,
                    )
                finally:
                    con.close()
            except ValueError as exc:
                self._json(400, {"error": str(exc)})
                return
            except sqlite3.Error as exc:
                self._json(503, {"error": str(exc)})
                return
            self._json(200, result)
            return

        if path == "/api/ai/file":
            if not AI.enabled:
                self._json(503, {"error": "AI indexing is disabled"})
                return
            query = parse_qs(parsed.query)
            try:
                relative = _relative_path(query.get("path", [""])[0])
            except ValueError as exc:
                self._json(400, {"error": str(exc)})
                return
            if not relative:
                self._json(400, {"error": "path is required"})
                return
            try:
                start = int(query.get("start", ["0"])[0])
                count = int(query.get("count", ["3"])[0])
            except ValueError:
                start, count = 0, 3
            try:
                con = self._connect()
                try:
                    result = ai_search.read_document(
                        con, relative, max(0, start), count
                    )
                finally:
                    con.close()
            except sqlite3.Error as exc:
                self._json(503, {"error": str(exc)})
                return
            if result["total_chunks"] == 0:
                raw = _read_raw_text(relative)
                if raw is None:
                    self._json(
                        404,
                        {"error": "no extracted text for this path"},
                    )
                    return
                result["chunks"] = [{"chunk": 0, "text": raw}]
                result["total_chunks"] = 1
                result["raw"] = True
            result["path"] = posixpath.join(ROOT_LABEL, relative)
            result["root"] = ROOT_LABEL
            self._json(200, result)
            return

        if path == "/api/ai/file-info":
            if not AI.enabled:
                self._json(503, {"error": "AI indexing is disabled"})
                return
            query = parse_qs(parsed.query)
            try:
                relative = _relative_path(query.get("path", [""])[0])
            except ValueError as exc:
                self._json(400, {"error": str(exc)})
                return
            try:
                con = self._connect()
                try:
                    result = ai_search.file_info(con, relative, ROOT_LABEL)
                finally:
                    con.close()
            except sqlite3.Error as exc:
                self._json(503, {"error": str(exc)})
                return
            if result is None:
                self._json(404, {"error": "path not found"})
                return
            self._json(200, result)
            return

        if path == "/api/ai/list":
            if not AI.enabled:
                self._json(503, {"error": "AI indexing is disabled"})
                return
            query = parse_qs(parsed.query)
            try:
                prefix = _relative_path(query.get("path", [""])[0])
                limit = int(query.get("limit", ["100"])[0])
            except ValueError as exc:
                self._json(400, {"error": str(exc)})
                return
            try:
                con = self._connect()
                try:
                    result = ai_search.list_directory(
                        con, prefix, limit, ROOT_LABEL
                    )
                finally:
                    con.close()
            except sqlite3.Error as exc:
                self._json(503, {"error": str(exc)})
                return
            self._json(200, result)
            return

        if path in ("/api/search", "/api/largest"):
            query = parse_qs(parsed.query)
            try:
                limit = int(query.get("limit", ["50"])[0])
            except ValueError:
                limit = 50
            limit = max(1, min(limit, 1000))
            try:
                con = self._connect()
                if path == "/api/search":
                    needle = query.get("q", [""])[0].strip()
                    if len(needle) < 2:
                        con.close()
                        self._json(
                            400,
                            {"error": "q must contain at least two characters"},
                        )
                        return
                    escaped = (
                        needle.replace("\\", "\\\\")
                        .replace("%", "\\%")
                        .replace("_", "\\_")
                    )
                    rows = con.execute(
                        """SELECT path, size, mtime, ext, is_dir, is_symlink
                             FROM files
                            WHERE path LIKE ? ESCAPE '\\'
                            ORDER BY is_dir ASC, size DESC
                            LIMIT ?""",
                        ("%" + escaped + "%", limit),
                    ).fetchall()
                else:
                    rows = con.execute(
                        """SELECT path, size, mtime, ext, is_dir, is_symlink
                             FROM files
                            WHERE is_dir = 0 AND is_symlink = 0
                            ORDER BY size DESC
                            LIMIT ?""",
                        (limit,),
                    ).fetchall()
                con.close()
            except sqlite3.Error as exc:
                self._json(503, {"error": str(exc)})
                return

            self._json(
                200,
                {
                    "root": ROOT_LABEL,
                    "results": [
                        {
                            "path": posixpath.join(ROOT_LABEL, row["path"]),
                            "size": row["size"],
                            "mtime": row["mtime"],
                            "mtime_iso": _iso(row["mtime"]),
                            "ext": row["ext"],
                            "is_dir": bool(row["is_dir"]),
                            "is_symlink": bool(row["is_symlink"]),
                        }
                        for row in rows
                    ],
                },
            )
            return

        self._json(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802 - stdlib signature
        if urlparse(self.path).path != "/api/scan":
            self._json(404, {"error": "not found"})
            return
        if _SCAN_GATE.locked():
            self._json(409, {"started": False, "reason": "scan already running"})
            return
        threading.Thread(
            target=run_scan_guarded, name="manual-scan", daemon=True
        ).start()
        self._json(202, {"started": True})
        return


def main() -> int:
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(message)s",
        stream=sys.stderr,
    )
    init_db()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.daemon_threads = True

    def stop(signum, _frame):
        LOG.info("received signal %s, shutting down", signum)
        _STOP.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    worker = threading.Thread(target=_worker, name="indexer", daemon=True)
    worker.start()
    if AI.enabled:
        if AI.extract:
            threading.Thread(
                target=_extract_worker, name="ai-extract", daemon=True
            ).start()
        if AI.embed:
            threading.Thread(
                target=_embed_worker, name="ai-embed", daemon=True
            ).start()
        if AI.report:
            threading.Thread(
                target=_report_worker, name="ai-report", daemon=True
            ).start()
        LOG.info(
            "AI indexing enabled (model=%s, ocr=%s, chunk=%d)",
            AI.model, AI.ocr, AI.chunk_chars,
        )
    LOG.info(
        "listening on :%d, indexing %s every %ds with %d excluded names",
        PORT,
        ROOT,
        INTERVAL_SECONDS,
        len(EXCLUDES),
    )
    try:
        server.serve_forever()
    finally:
        _STOP.set()
        worker.join(timeout=30)
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
