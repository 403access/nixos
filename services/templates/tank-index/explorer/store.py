"""Small state stores for the explorer.

The atlas itself is a build artifact.  Query traces and the build progress
need to survive container restarts, so they live in separate SQLite files on
the writable ``explorer-data`` volume.
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
from typing import Optional


TRACE_SCHEMA = """
CREATE TABLE IF NOT EXISTS traces(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at REAL NOT NULL,
  query TEXT NOT NULL,
  limit_n INTEGER NOT NULL,
  latency_ms REAL NOT NULL,
  text_count INTEGER NOT NULL DEFAULT 0,
  semantic_count INTEGER NOT NULL DEFAULT 0,
  hybrid_count INTEGER NOT NULL DEFAULT 0,
  top_path TEXT,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS traces_created ON traces(created_at DESC);
"""


def connect(path: str) -> sqlite3.Connection:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    con = sqlite3.connect(path, timeout=15)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode = WAL")
    con.execute("PRAGMA busy_timeout = 15000")
    return con


def init_traces(path: str) -> None:
    con = connect(path)
    try:
        con.executescript(TRACE_SCHEMA)
        con.commit()
    finally:
        con.close()


def log_trace(
    path: str,
    query: str,
    limit: int,
    latency_ms: float,
    payload: dict,
    keep: int = 1000,
) -> int:
    modes = payload.get("modes", {}) if isinstance(payload, dict) else {}
    top_path = None
    for item in modes.get("hybrid", [])[:1]:
        top_path = item.get("path") or item.get("relative_path")
    con = connect(path)
    try:
        cursor = con.execute(
            """INSERT INTO traces
               (created_at, query, limit_n, latency_ms, text_count,
                semantic_count, hybrid_count, top_path, payload)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                time.time(),
                query,
                int(limit),
                float(latency_ms),
                len(modes.get("text", [])),
                len(modes.get("semantic", [])),
                len(modes.get("hybrid", [])),
                top_path,
                json.dumps(payload),
            ),
        )
        con.execute(
            """DELETE FROM traces WHERE id <= (
                 SELECT id FROM traces ORDER BY id DESC LIMIT 1 OFFSET ?
               )""",
            (max(int(keep), 10),),
        )
        con.commit()
        return int(cursor.lastrowid)
    finally:
        con.close()


def list_traces(path: str, limit: int = 100, query: str = "") -> list[dict]:
    con = connect(path)
    try:
        clauses = []
        params: list = []
        if query:
            clauses.append("query LIKE ?")
            params.append("%" + query + "%")
        where = " WHERE " + " AND ".join(clauses) if clauses else ""
        rows = con.execute(
            """SELECT id, created_at, query, limit_n, latency_ms, text_count,
                      semantic_count, hybrid_count, top_path
                 FROM traces%s ORDER BY id DESC LIMIT ?""" % where,
            params + [max(1, min(int(limit), 500))],
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        con.close()


def count_traces(path: str) -> int:
    try:
        con = connect(path)
        try:
            return int(con.execute("SELECT COUNT(*) FROM traces").fetchone()[0])
        finally:
            con.close()
    except sqlite3.Error:
        return 0


def get_trace(path: str, trace_id: int) -> Optional[dict]:
    con = connect(path)
    try:
        row = con.execute(
            """SELECT id, created_at, query, limit_n, latency_ms, payload
                 FROM traces WHERE id = ?""",
            (int(trace_id),),
        ).fetchone()
        if row is None:
            return None
        result = dict(row)
        try:
            result["payload"] = json.loads(result["payload"])
        except (TypeError, ValueError):
            result["payload"] = {}
        return result
    finally:
        con.close()


def read_state(path: str) -> dict:
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
            return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def write_state(path: str, state: dict) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    temporary = path + ".tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(state, handle, indent=2)
    os.replace(temporary, path)
