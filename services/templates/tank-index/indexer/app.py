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
    return con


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
        """
    )
    con.execute(
        """UPDATE scans
             SET status = 'interrupted', finished = ?, message = ?
           WHERE status = 'running'""",
        (time.time(), "indexer restarted during a scan"),
    )
    con.commit()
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
                    "root": ROOT,
                    "database": DB_PATH,
                },
            )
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
