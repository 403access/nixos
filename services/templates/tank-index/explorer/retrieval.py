"""Client for the indexer's retrieval API.

The explorer deliberately does not embed queries itself.  It asks the indexer,
which already owns the model and the vector table, so a query here is exactly
the query an MCP client would run.  That makes the comparison honest: the only
difference between the three columns is the retrieval strategy, not a second
embedding implementation.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request

MODES = ("text", "semantic", "hybrid")


def _get(url: str, timeout: float = 180.0) -> dict:
    request = urllib.request.Request(
        url, headers={"Accept": "application/json", "User-Agent": "tank-index-explorer"}
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def _fallback(indexer_url: str, query: str, limit: int) -> dict:
    """Compatibility path for an indexer without /api/ai/explain."""
    modes: dict[str, list] = {}
    timings: dict[str, float] = {}
    counts: dict[str, int] = {}
    for mode in MODES:
        params = urllib.parse.urlencode({"q": query, "limit": limit, "mode": mode})
        data = _get(indexer_url + "/api/ai/search?" + params)
        results = []
        for position, item in enumerate(data.get("results", []), start=1):
            entry = dict(item)
            entry["rank"] = position
            entry.setdefault("bm25", None)
            entry.setdefault("distance", None)
            entry.setdefault("fts_rank", position if mode in ("text", "hybrid") else None)
            entry.setdefault("vec_rank", position if mode in ("semantic", "hybrid") else None)
            results.append(entry)
        modes[mode] = results
        counts[mode] = len(results)
    return {
        "query": query,
        "mode": "explain",
        "limit": limit,
        "fallback": True,
        "semantic_available": bool(modes.get("semantic")),
        "semantic_error": None,
        "timings": timings,
        "modes": modes,
        "candidates": counts,
        "overlap": _overlap(modes),
    }


def _overlap(modes: dict[str, list]) -> dict:
    def ids(mode):
        return {
            item.get("chunk_id") or (item.get("relative_path"), item.get("chunk"))
            for item in modes.get(mode, [])
        }

    text = ids("text")
    semantic = ids("semantic")
    hybrid = ids("hybrid")
    return {
        "text_semantic": len(text & semantic),
        "hybrid_from_text": len(hybrid & text),
        "hybrid_from_semantic": len(hybrid & semantic),
    }


def explain(indexer_url: str, query: str, limit: int = 10) -> dict:
    """Return text, semantic and hybrid rankings plus raw scores."""
    base = indexer_url.rstrip("/")
    params = urllib.parse.urlencode({"q": query, "limit": max(1, min(limit, 50))})
    try:
        return _get(base + "/api/ai/explain?" + params)
    except urllib.error.HTTPError as exc:
        if exc.code != 404:
            body = ""
            try:
                body = exc.read().decode("utf-8", "replace")[:500]
            except Exception:
                pass
            message = "indexer returned HTTP %d%s" % (
                exc.code, ": " + body if body else ""
            )
            if exc.code == 400:
                raise ValueError(message) from exc
            raise RuntimeError(message) from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(
            "indexer is unreachable at %s: %s" % (base, exc.reason)
        ) from exc
    # Older indexer: three separate searches still show the comparison, just
    # without raw BM25/distance values.
    try:
        return _fallback(base, query, limit)
    except urllib.error.URLError as exc:
        raise RuntimeError(
            "indexer is unreachable at %s: %s" % (base, exc.reason)
        ) from exc
