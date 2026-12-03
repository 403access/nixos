"""Unit and API tests for the Index Explorer.

Run from the repository root:

    PYTHONPATH=services/templates/tank-index/indexer:services/templates/tank-index/explorer \
      python -m unittest discover -s services/templates/tank-index/explorer/tests -v

The fixtures use a tiny 8-dimensional vector table so the tests stay fast; the
production code paths (sampling, projection, clustering, chunk queries,
retrieval explain and exports) are otherwise unchanged.
"""

from __future__ import annotations

import json
import os
import sqlite3
import sys
import tempfile
import unittest

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
TANK_INDEX = os.path.dirname(ROOT)
for extra in (TANK_INDEX, os.path.join(TANK_INDEX, "indexer"), ROOT):
    if extra not in sys.path:
        sys.path.insert(0, extra)

import atlas  # noqa: E402
import sqlite_vec  # noqa: E402


TOPICS = {
    "letters": ["invoice", "letter", "address", "post", "stamp", "envelope"],
    "photos": ["camera", "image", "exposure", "lens", "raw", "album"],
    "code": ["python", "function", "import", "build", "test", "module"],
    "finance": ["bank", "statement", "balance", "transfer", "account"],
}
DIM = 8


def build_fixture(path: str, chunks_per_topic: int = 30) -> None:
    if os.path.exists(path):
        os.unlink(path)
    con = sqlite3.connect(path)
    con.executescript(
        """
        CREATE TABLE files(
          path TEXT PRIMARY KEY, ext TEXT NOT NULL, top TEXT NOT NULL,
          size INTEGER NOT NULL, mtime REAL NOT NULL, mode INTEGER NOT NULL,
          uid INTEGER NOT NULL, gid INTEGER NOT NULL, inode INTEGER NOT NULL,
          dev INTEGER NOT NULL, nlink INTEGER NOT NULL,
          is_dir INTEGER NOT NULL, is_symlink INTEGER NOT NULL,
          generation INTEGER NOT NULL);
        CREATE TABLE documents(
          path TEXT PRIMARY KEY, source_size INTEGER, source_mtime REAL,
          status TEXT, ext TEXT, priority INTEGER, extractor TEXT,
          chars INTEGER, chunks INTEGER, ocr INTEGER, error TEXT,
          attempts INTEGER, next_attempt REAL, queued_at REAL,
          extracted_at REAL);
        CREATE TABLE chunks(
          id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL,
          chunk_index INTEGER NOT NULL, chars INTEGER NOT NULL,
          embedded INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL,
          UNIQUE(path, chunk_index));
        CREATE VIRTUAL TABLE chunks_fts USING fts5(text);
        CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
        """
    )
    con.enable_load_extension(True)
    sqlite_vec.load(con)
    con.enable_load_extension(False)
    con.execute("CREATE VIRTUAL TABLE chunk_vectors USING vec0(embedding float[%d])" % DIM)
    rng = np.random.default_rng(7)
    for topic_index, (top, words) in enumerate(TOPICS.items()):
        center = np.zeros(DIM, dtype=np.float32)
        center[topic_index] = 2.0
        for index in range(chunks_per_topic):
            rel = "%s/doc%03d.txt" % (top, index)
            con.execute(
                "INSERT INTO files VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (rel, "txt", top, 1200, 1700000000 + index, 0o644, 1000, 1000,
                 index + 1, 1, 1, 0, 0, 1),
            )
            text = "%s document %d: %s" % (top, index, " ".join(words))
            cursor = con.execute(
                "INSERT INTO chunks(path, chunk_index, chars, embedded, created_at)"
                " VALUES(?,?,?,1,?)",
                (rel, 0, len(text), 1700000002),
            )
            con.execute(
                "INSERT INTO chunks_fts(rowid, text) VALUES(?,?)",
                (cursor.lastrowid, text),
            )
            vector = center + rng.normal(0, 0.3, DIM).astype(np.float32)
            con.execute(
                "INSERT INTO chunk_vectors(rowid, embedding) VALUES(?,?)",
                (cursor.lastrowid, sqlite_vec.serialize_float32(vector)),
            )
            con.execute(
                """INSERT INTO documents
                   (path, source_size, source_mtime, status, ext, priority,
                    extractor, chars, chunks, ocr, error, attempts,
                    next_attempt, queued_at, extracted_at)
                   VALUES (?, ?, ?, 'ok', 'txt', 0, 'text', ?, 1, 0,
                           NULL, 0, NULL, NULL, ?)""",
                (rel, 1200, 1700000001, len(text), 1700000002),
            )
    con.execute("INSERT INTO meta VALUES('ai_model','fixture/model')")
    con.commit()
    con.close()


class AtlasTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.temp = tempfile.mkdtemp(prefix="explorer-test-")
        cls.index_db = os.path.join(cls.temp, "index.db")
        cls.atlas_db = os.path.join(cls.temp, "atlas.db")
        cls.snapshot = os.path.join(cls.temp, "snapshot", "index.db")
        build_fixture(cls.index_db)
        cls.meta = atlas.build_atlas(
            cls.index_db,
            cls.atlas_db,
            sample=120,
            methods=["pca", "tsne"],
            tsne_max=80,
            snapshot_db=cls.snapshot,
        )

    def test_meta_and_status(self) -> None:
        self.assertGreaterEqual(self.meta["sample"], 100)
        self.assertGreaterEqual(self.meta["clusters"], 2)
        self.assertEqual(self.meta["missing_vectors"], 0)
        self.assertTrue(os.path.exists(self.snapshot))
        snapshot = sqlite3.connect(self.snapshot)
        try:
            tables = {
                row[0]
                for row in snapshot.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table'"
                )
            }
            self.assertNotIn("chunk_vectors", tables)
            self.assertEqual(
                snapshot.execute("SELECT COUNT(*) FROM chunks").fetchone()[0],
                120,
            )
        finally:
            snapshot.close()
        status = atlas.atlas_status(self.atlas_db)
        self.assertTrue(status["available"])
        self.assertIn("pca-2d", status["methods"])

    def test_projection_payloads(self) -> None:
        for method in ("pca-2d", "pca-3d", "tsne-2d"):
            payload = atlas.points_payload(self.atlas_db, method, limit=1000)
            self.assertGreater(payload["shown"], 0, method)
            self.assertEqual(
                len(payload["ids"]), len(payload["x"]), method
            )
        # t-SNE is capped, so it must have fewer points than PCA.
        pca = atlas.points_payload(self.atlas_db, "pca-2d", limit=1000)
        tsne = atlas.points_payload(self.atlas_db, "tsne-2d", limit=1000)
        self.assertLess(tsne["shown"], pca["shown"])

    def test_filters_and_neighbors(self) -> None:
        point = atlas.points_payload(
            self.atlas_db, "pca-2d", top="letters", limit=5
        )
        self.assertTrue(point["ids"])
        self.assertEqual(set(point["tops"]), {"letters"})
        neighbours = atlas.neighbors(self.atlas_db, point["ids"][0], 3)
        self.assertEqual(len(neighbours["neighbors"]), 3)
        self.assertNotEqual(neighbours["neighbors"][0]["id"], point["ids"][0])

    def test_clusters(self) -> None:
        payload = atlas.clusters_payload(self.atlas_db)
        self.assertGreaterEqual(payload["total"], 3)
        self.assertTrue(any(item["terms"] for item in payload["clusters"]))

    def test_exports(self) -> None:
        vectors = list(atlas.export_vectors(self.atlas_db))
        rows = list(atlas.export_rows(self.atlas_db, "pca-2d", include_text=True))
        self.assertEqual(len(vectors), len(rows))
        self.assertEqual(len(vectors[0][1]), DIM)
        self.assertIn("text", rows[0])

    def test_visualize_payload(self) -> None:
        payload = atlas.visualize_payload(self.atlas_db, "pca-2d")
        self.assertGreater(payload["total"], 0)
        self.assertIn("pca-2d", payload["methods"])
        self.assertTrue(payload["wordcloud"])
        self.assertTrue(payload["clusters"])
        network = payload["network"]
        self.assertTrue(network["nodes"])
        self.assertIn(network["layout"], {"projection", "spectral"})
        self.assertTrue(payload["treemap"]["labels"])
        self.assertEqual(
            len(payload["treemap"]["labels"]),
            len(payload["treemap"]["clusters"]),
        )
        self.assertTrue(payload["sunburst"]["labels"])
        heatmap = payload["heatmap"]
        self.assertEqual(len(heatmap["z"]), len(heatmap["y"]))
        self.assertTrue(payload["sankey"]["links"])
        self.assertTrue(payload["density"]["z"])
        self.assertTrue(payload["bubbles"]["folders"])
        self.assertTrue(payload["violin"]["series"])
        filtered = atlas.visualize_payload(
            self.atlas_db, "pca-2d", top="letters"
        )
        self.assertLess(filtered["total"], payload["total"])
        self.assertEqual(set(item["name"] for item in filtered["tops"]), {"letters"})


class TreePayloadTests(unittest.TestCase):
    def test_real_other_category_does_not_collide_with_aggregate(self) -> None:
        con = sqlite3.connect(":memory:")
        con.row_factory = sqlite3.Row
        try:
            con.execute(
                "CREATE TABLE points(top TEXT, category TEXT, cluster INTEGER)"
            )
            categories = ["other"] + ["cat%d" % index for index in range(1, 10)]
            con.executemany(
                "INSERT INTO points(top, category, cluster) VALUES('folder', ?, ?)",
                [(category, index % 3) for index, category in enumerate(categories)],
            )
            payload = atlas._treemap_payload(
                con,
                "1",
                [],
                [{"name": "folder", "count": len(categories)}],
                max_categories=8,
                max_clusters=2,
            )
        finally:
            con.close()

        labels = payload["labels"]
        parents = payload["parents"]
        values = payload["values"]
        ids = payload["ids"]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertIn("other categories", labels)
        self.assertEqual(len(payload["clusters"]), len(labels))

        children: dict[str, list[int]] = {}
        for index, parent in enumerate(parents):
            if parent:
                children.setdefault(parent, []).append(index)
        for index, node_id in enumerate(ids):
            if node_id not in children:
                continue
            child_total = sum(values[child] for child in children[node_id])
            self.assertEqual(values[index], child_total, labels[index])


class ExplainTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.temp = tempfile.mkdtemp(prefix="explain-test-")
        cls.index_db = os.path.join(cls.temp, "index.db")
        build_fixture(cls.index_db, chunks_per_topic=20)

    def test_explain_fuses_text_and_vector(self) -> None:
        os.environ["AI_DIM"] = str(DIM)
        os.environ["AI_EMBED"] = "1"
        import ai_config
        import ai_search

        cfg = ai_config.from_env()
        con = sqlite3.connect(self.index_db)
        con.row_factory = sqlite3.Row
        self.assertTrue(ai_search.load_vec(con))
        query_vector = np.zeros(cfg.dim, dtype=np.float32)
        query_vector[0] = 2.0
        ai_search.embed_query = lambda query, settings: query_vector / np.linalg.norm(
            query_vector
        )
        payload = ai_search.explain(con, "invoice", cfg, limit=5)
        con.close()
        self.assertTrue(payload["semantic_available"])
        self.assertGreater(len(payload["modes"]["text"]), 0)
        self.assertGreater(len(payload["modes"]["semantic"]), 0)
        self.assertGreater(len(payload["modes"]["hybrid"]), 0)
        self.assertIsNotNone(payload["modes"]["text"][0]["bm25"])
        self.assertIsNotNone(payload["modes"]["semantic"][0]["distance"])
        self.assertIn("fts_rank", payload["modes"]["hybrid"][0])

    def test_explain_rejects_short_query(self) -> None:
        os.environ["AI_DIM"] = str(DIM)
        import ai_config
        import ai_search

        con = sqlite3.connect(self.index_db)
        con.row_factory = sqlite3.Row
        with self.assertRaises(ValueError):
            ai_search.explain(con, "x", ai_config.from_env(), limit=5)
        con.close()


class StatusTests(unittest.TestCase):
    def test_exhausted_errors_do_not_count_as_queue(self) -> None:
        import ai_config
        import ai_search

        temp = tempfile.mkdtemp(prefix="status-test-")
        index_db = os.path.join(temp, "index.db")
        build_fixture(index_db, chunks_per_topic=2)
        con = sqlite3.connect(index_db)
        con.row_factory = sqlite3.Row
        try:
            con.execute(
                "UPDATE documents SET status='error', attempts=3, next_attempt=0 "
                "WHERE path='letters/doc000.txt'"
            )
            con.execute(
                "UPDATE documents SET status='error', attempts=1, next_attempt=0 "
                "WHERE path='letters/doc001.txt'"
            )
            con.execute(
                "UPDATE documents SET status='pending', attempts=0, next_attempt=NULL "
                "WHERE path='photos/doc000.txt'"
            )
            con.commit()
            payload = ai_search.status(con, ai_config.from_env())
            self.assertEqual(payload["errors_exhausted"], 1)
            self.assertEqual(payload["errors_retryable"], 1)
            # One pending document plus one retryable error; the maxed-out
            # error must not pin the queue open while workers are idle.
            self.assertEqual(payload["documents_pending"], 2)
        finally:
            con.close()


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        try:
            from fastapi.testclient import TestClient  # noqa: F401
        except ImportError:  # pragma: no cover
            raise unittest.SkipTest("fastapi/httpx are not installed")
        cls.temp = tempfile.mkdtemp(prefix="server-test-")
        cls.index_db = os.path.join(cls.temp, "index.db")
        cls.atlas_db = os.path.join(cls.temp, "atlas.db")
        build_fixture(cls.index_db)
        atlas.build_atlas(
            cls.index_db, cls.atlas_db, sample=120, methods=["pca"]
        )
        os.environ.update({
            "INDEX_DB": cls.index_db,
            "ATLAS_DB": cls.atlas_db,
            "TRACES_DB": os.path.join(cls.temp, "traces.db"),
            "SNAPSHOT_DB": os.path.join(cls.temp, "snapshot.db"),
            "BUILD_STATE": os.path.join(cls.temp, "state.json"),
            "EXPLORER_AUTO_BUILD": "0",
            "INDEXER_URL": "http://127.0.0.1:9",
        })
        import server
        cls.server = server
        # TestClient only runs lifespan inside ``with``; initialise the trace
        # store explicitly so the logging path is exercised.
        server.store.init_traces(server.TRACES_DB)
        cls.client = TestClient(server.app)

    def test_pages(self) -> None:
        for path in ("/", "/projector", "/clusters", "/visualise", "/chunks",
                     "/retrieval", "/traces", "/export"):
            response = self.client.get(path)
            self.assertEqual(response.status_code, 200, path)
            self.assertIn("Index Explorer", response.text)

    def test_atlas_and_chunk_apis(self) -> None:
        status = self.client.get("/api/status").json()
        self.assertTrue(status["atlas"]["available"])
        points = self.client.get("/api/atlas/points?method=pca-2d&limit=5").json()
        self.assertTrue(points["ids"])
        detail = self.client.get(
            "/api/atlas/chunk?id=%d" % points["ids"][0]
        ).json()
        self.assertEqual(detail["id"], points["ids"][0])
        chunk = self.client.get("/api/chunks?limit=2").json()
        self.assertEqual(len(chunk["results"]), 2)
        document = self.client.get(
            "/api/chunks/document?path=letters/doc000.txt"
        ).json()
        self.assertEqual(document["total"], 1)

    def test_visualize_api(self) -> None:
        payload = self.client.get(
            "/api/atlas/visualise?method=pca-2d&top=letters"
        ).json()
        self.assertGreater(payload["total"], 0)
        self.assertEqual(payload["tops"][0]["name"], "letters")
        self.assertTrue(payload["wordcloud"])
        self.assertTrue(payload["network"]["nodes"])
        self.assertTrue(payload["heatmap"]["z"])
        self.assertTrue(payload["density"]["z"])
        self.assertTrue(payload["violin"]["series"])

    def test_retrieval_and_traces(self) -> None:
        def fake_explain(url, query, limit):
            return {
                "query": query,
                "semantic_available": True,
                "timings": {"text_ms": 1, "semantic_ms": 2, "total_ms": 3},
                "candidates": {"text": 1, "semantic": 1, "hybrid": 1},
                "overlap": {"text_semantic": 1},
                "modes": {
                    "text": [{"path": "/x", "relative_path": "x", "chunk": 0,
                              "snippet": "s", "bm25": -1.0, "rank": 1}],
                    "semantic": [],
                    "hybrid": [],
                },
            }

        original = self.server.retrieval.explain
        self.server.retrieval.explain = fake_explain
        try:
            payload = self.client.get("/api/retrieval?q=invoice").json()
            self.assertIsNotNone(payload["trace_id"])
            traces = self.client.get("/api/traces").json()["traces"]
            self.assertTrue(traces)
            trace = self.client.get(
                "/api/traces/%d" % payload["trace_id"]
            ).json()
            self.assertEqual(trace["query"], "invoice")
        finally:
            self.server.retrieval.explain = original

    def test_metrics(self) -> None:
        response = self.client.get("/metrics")
        self.assertEqual(response.status_code, 200)
        self.assertIn("tank_explorer_up 1", response.text)
        self.assertIn("tank_explorer_atlas_available", response.text)
        self.assertIn("tank_explorer_traces_total", response.text)

    def test_exports(self) -> None:
        vectors = self.client.get("/export/projector.tsv")
        self.assertEqual(vectors.status_code, 200)
        self.assertTrue(vectors.text.splitlines())
        metadata = self.client.get("/export/projector-metadata.tsv")
        self.assertIn("path\tchunk", metadata.text.splitlines()[0])
        jsonl = self.client.get("/export/atlas.jsonl")
        first = json.loads(jsonl.text.splitlines()[0])
        self.assertIn("text", first)
        csv = self.client.get("/export/chunks.csv")
        self.assertIn("id,path", csv.text.splitlines()[0])


if __name__ == "__main__":
    unittest.main()
