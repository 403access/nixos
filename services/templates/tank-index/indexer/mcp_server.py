#!/usr/bin/env python3
"""MCP frontend for the tank AI index.

The server is deliberately thin: it forwards tool calls to the indexer's
read-only HTTP API over the private compose network, so the MCP container does
not need the tank mount, the SQLite database or the embedding model.
"""

from __future__ import annotations

import json
import logging
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import List, Optional

from mcp.server import MCPServer

LOG = logging.getLogger("tank-index.mcp")
INDEXER = os.environ.get("TANK_INDEX_URL", "http://indexer:9108").rstrip("/")
PORT = int(os.environ.get("MCP_PORT", "9109"))

mcp = MCPServer(
    "tank-index",
    instructions=(
        "Search and read the read-only /mnt/tank index. Use tank_search first, "
        "then tank_read to expand a matching file. Results are local file "
        "snippets, not cloud data. Never assume a path outside /mnt/tank."
    ),
)


def _get(path: str, params: Optional[dict] = None) -> dict:
    query = urllib.parse.urlencode(params or {})
    url = INDEXER + path + ("?" + query if query else "")
    try:
        with urllib.request.urlopen(url, timeout=120) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        try:
            body = json.loads(exc.read().decode("utf-8"))
        except Exception:  # noqa: BLE001
            body = {"error": str(exc)}
        body["http_status"] = exc.code
        return body
    except Exception as exc:  # noqa: BLE001
        return {"error": "indexer unavailable: %s" % exc}


@mcp.tool()
def tank_search(
    query: str,
    limit: int = 10,
    mode: str = "hybrid",
    path_prefix: Optional[str] = None,
    extensions: Optional[List[str]] = None,
) -> dict:
    """Search file contents and names under /mnt/tank.

    Args:
        query: Natural-language text, filename fragment or code symbol.
        limit: Number of ranked snippets to return (1-100).
        mode: hybrid, text, semantic or metadata.  Hybrid combines SQLite FTS5
            with local multilingual embeddings; semantic works only after
            chunks have been embedded.
        path_prefix: Restrict to a relative directory, e.g. "resources/invoices".
        extensions: Restrict to extensions, e.g. ["pdf", "md"].
    """
    params = {
        "q": query,
        "limit": max(1, min(int(limit), 100)),
        "mode": mode,
    }
    if path_prefix:
        params["path"] = path_prefix
    if extensions:
        params["ext"] = ",".join(extensions)
    return _get("/api/ai/search", params)


@mcp.tool()
def tank_read(path: str, start_chunk: int = 0, count: int = 3) -> dict:
    """Read extracted text chunks for one file.

    Use the relative_path returned by tank_search. For plain text files with no
    extracted chunks, the indexer falls back to reading the file read-only.
    """
    return _get(
        "/api/ai/file",
        {
            "path": path,
            "start": max(0, int(start_chunk)),
            "count": max(1, min(int(count), 20)),
        },
    )


@mcp.tool()
def tank_file_info(path: str) -> dict:
    """Show metadata and AI extraction status for one path."""
    return _get("/api/ai/file-info", {"path": path})


@mcp.tool()
def tank_list(path: str = "", limit: int = 100) -> dict:
    """List direct children of a directory under /mnt/tank."""
    return _get(
        "/api/ai/list",
        {"path": path, "limit": max(1, min(int(limit), 1000))},
    )


@mcp.tool()
def tank_status() -> dict:
    """Show extraction, chunking and embedding progress for the index."""
    return _get("/api/ai/status")


@mcp.tool()
def tank_coverage(group: str = "top", limit: int = 50) -> dict:
    """Show coverage and indexing quality by folder or extension.

    Args:
        group: "top" for first path components, "ext" for file extensions, or
            "category" for file type groups.
        limit: Number of rows (1-200).
    """
    return _get(
        "/api/ai/coverage",
        {"group": group if group in ("top", "ext", "category") else "top",
         "limit": max(1, min(int(limit), 200))},
    )


@mcp.tool()
def tank_coverage_files(
    state: str = "pending",
    order: str = "size",
    limit: int = 50,
    offset: int = 0,
) -> dict:
    """List individual files by AI state for drill-down.

    Args:
        state: pending, skipped, excluded, error or ok.
        order: "size" (largest first), "age" (oldest queue entry first) or "path".
        limit: Rows to return (1-500).
        offset: Pagination offset.
    """
    return _get(
        "/api/ai/coverage/files",
        {
            "state": state if state in (
                "pending", "skipped", "excluded", "error", "ok"
            ) else "pending",
            "order": order if order in ("size", "age", "path") else "size",
            "limit": max(1, min(int(limit), 500)),
            "offset": max(0, int(offset)),
        },
    )


@mcp.tool()
def tank_tuning() -> dict:
    """Show data-driven indexing suggestions from coverage and skip reasons."""
    return _get("/api/ai/tuning")


if __name__ == "__main__":
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(message)s",
        stream=sys.stderr,
    )
    mcp.run(transport="streamable-http", host="0.0.0.0", port=PORT)
