import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { defaultPipelines } from "./pipelines/templates";
import type {
  PipelineAssertion,
  PipelineGraph,
  PipelineRecord,
  PipelineSimulationRecord,
  PipelineTestRecord,
  SimulationOptions,
  SimulationSummary,
} from "./pipelines/types";
import type {
  CorpusFile,
  CorpusPage,
  OcrMetrics,
  ReferenceMode,
  ResultRow,
  RunConfig,
  RunPageRow,
  RunRow,
  RunStatus,
  StrategyId,
} from "./types";
import { json, nowIso } from "./util";

interface FileRecord {
  path: string;
  relPath: string;
  ext: string;
  size: number;
  mtime: number;
  pages: number;
  error?: string | null;
}

interface PageRecord {
  fileId: number;
  pageNo: number;
  imagePath: string | null;
  width: number | null;
  height: number | null;
  refText?: string | null;
  pdfText?: string | null;
  refSource?: string | null;
  refConfidence?: number | null;
  pageClass?: string | null;
}

interface RunRecord {
  name: string;
  config: RunConfig;
}

interface ResultRecord {
  runId: number;
  pageId: number;
  engine: string;
  kind: "single" | "combo" | "scorer";
  text: string;
  chars: number;
  latencyMs: number;
  error?: string | null;
  meta?: Record<string, unknown>;
  metrics?: OcrMetrics | null;
}

export interface ResultListRow {
  id: number;
  runId: number;
  pageId: number;
  pageNo: number;
  fileId: number;
  filePath: string;
  relPath: string;
  engine: string;
  kind: string;
  text: string;
  chars: number;
  latencyMs: number;
  error: string | null;
  meta: string;
  metrics: string | null;
  pageClass: string | null;
  refSource: string | null;
}


const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  rel_path TEXT NOT NULL,
  ext TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  pages INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ready',
  error TEXT,
  scanned_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS files_ext_idx ON files(ext);
CREATE INDEX IF NOT EXISTS files_rel_path_idx ON files(rel_path);

CREATE TABLE IF NOT EXISTS pages (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  page_no INTEGER NOT NULL,
  image_path TEXT,
  width INTEGER,
  height INTEGER,
  ref_text TEXT,
  pdf_text TEXT,
  ref_source TEXT,
  ref_confidence REAL,
  page_class TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(file_id, page_no)
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  config_json TEXT NOT NULL,
  engine_ids TEXT NOT NULL,
  strategies TEXT NOT NULL,
  file_ids TEXT NOT NULL,
  total_pages INTEGER NOT NULL DEFAULT 0,
  processed_pages INTEGER NOT NULL DEFAULT 0,
  failed_pages INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  finished_at TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS runs_status_idx ON runs(status);
CREATE INDEX IF NOT EXISTS runs_created_idx ON runs(created_at DESC);

CREATE TABLE IF NOT EXISTS run_pages (
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  PRIMARY KEY(run_id, page_id)
);

CREATE TABLE IF NOT EXISTS run_refs (
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  ref_text TEXT,
  ref_source TEXT,
  ref_confidence REAL,
  PRIMARY KEY(run_id, page_id)
);

CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  engine TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  chars INTEGER NOT NULL DEFAULT 0,
  latency_ms REAL NOT NULL DEFAULT 0,
  error TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  metrics_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, page_id, engine)
);

CREATE INDEX IF NOT EXISTS results_engine_idx ON results(engine);
CREATE INDEX IF NOT EXISTS results_run_idx ON results(run_id);

CREATE TABLE IF NOT EXISTS scores (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  target_engine TEXT NOT NULL,
  scorer TEXT NOT NULL,
  score REAL,
  latency_ms REAL NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, page_id, target_engine, scorer)
);

CREATE TABLE IF NOT EXISTS pipelines (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  graph_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  parent_id INTEGER REFERENCES pipelines(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS pipelines_updated_idx ON pipelines(updated_at DESC);

CREATE TABLE IF NOT EXISTS pipeline_simulations (
  id INTEGER PRIMARY KEY,
  pipeline_id INTEGER NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  config_json TEXT NOT NULL,
  summary_json TEXT,
  details_json TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS pipeline_simulations_pipeline_idx
  ON pipeline_simulations(pipeline_id, started_at DESC);

CREATE TABLE IF NOT EXISTS pipeline_tests (
  id INTEGER PRIMARY KEY,
  pipeline_id INTEGER NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  assertions_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS pipeline_tests_pipeline_idx
  ON pipeline_tests(pipeline_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function asFile(row: Record<string, unknown>): CorpusFile {
  return {
    id: Number(row.id),
    path: String(row.path),
    relPath: String(row.rel_path),
    ext: String(row.ext),
    size: Number(row.size),
    mtime: Number(row.mtime),
    pages: Number(row.pages),
    status: String(row.status),
    error: row.error === null ? null : String(row.error),
    scannedAt: String(row.scanned_at),
  };
}

function asPage(row: Record<string, unknown>): CorpusPage {
  return {
    id: Number(row.id),
    fileId: Number(row.file_id),
    pageNo: Number(row.page_no),
    imagePath: row.image_path === null ? null : String(row.image_path),
    width: row.width === null ? null : Number(row.width),
    height: row.height === null ? null : Number(row.height),
    refSource: row.ref_source === null ? null : String(row.ref_source),
    refConfidence:
      row.ref_confidence === null ? null : Number(row.ref_confidence),
    pageClass: row.page_class === null ? null : String(row.page_class),
    charCount:
      row.ref_text === null || row.ref_text === undefined
        ? null
        : String(row.ref_text).length,
    pdfText:
      row.pdf_text === null || row.pdf_text === undefined
        ? null
        : String(row.pdf_text),
  };
}

function asRun(row: Record<string, unknown>): RunRow {
  const config = json<RunConfig>(String(row.config_json), {
    name: String(row.name),
    engineIds: [],
    strategies: [],
    scorerId: null,
    referenceMode: "auto",
    fileIds: [],
    maxFiles: 0,
    maxPagesPerFile: 0,
    dpi: 0,
    concurrency: 1,
    cascadeOrder: [],
    cascadeThreshold: 0,
    consensusMinEngines: 3,
    consensusThreshold: 0.55,
    timeoutMs: 0,
  });
  return {
    id: Number(row.id),
    name: String(row.name),
    status: String(row.status) as RunStatus,
    config,
    engineIds: json<string[]>(String(row.engine_ids), config.engineIds ?? []),
    strategies: json<StrategyId[]>(
      String(row.strategies),
      config.strategies ?? [],
    ),
    totalPages: Number(row.total_pages),
    processedPages: Number(row.processed_pages),
    failedPages: Number(row.failed_pages),
    startedAt: row.started_at === null ? null : String(row.started_at),
    finishedAt: row.finished_at === null ? null : String(row.finished_at),
    createdAt: String(row.created_at),
    error: row.error === null ? null : String(row.error),
  };
}

function asResult(row: Record<string, unknown>): ResultRow {
  return {
    id: Number(row.id),
    runId: Number(row.run_id),
    pageId: Number(row.page_id),
    engine: String(row.engine),
    kind: String(row.kind) as "single" | "combo" | "scorer",
    text: String(row.text),
    chars: Number(row.chars),
    latencyMs: Number(row.latency_ms),
    error: row.error === null ? null : String(row.error),
    meta: json<Record<string, unknown>>(String(row.meta_json), {}),
    metrics: row.metrics_json
      ? json<OcrMetrics | null>(String(row.metrics_json), null)
      : null,
    createdAt: String(row.created_at),
  };
}

function asPipeline(row: Record<string, unknown>): PipelineRecord {
  return {
    id: Number(row.id),
    name: String(row.name),
    description: String(row.description ?? ""),
    graph: json<PipelineGraph>(String(row.graph_json), { nodes: [], edges: [] }),
    version: Number(row.version),
    parentId: row.parent_id === null ? null : Number(row.parent_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function asPipelineTest(row: Record<string, unknown>): PipelineTestRecord {
  return {
    id: Number(row.id),
    pipelineId: Number(row.pipeline_id),
    name: String(row.name),
    assertions: json<PipelineAssertion[]>(String(row.assertions_json), []),
    createdAt: String(row.created_at),
  };
}

function asSimulation(row: Record<string, unknown>): PipelineSimulationRecord {
  return {
    id: Number(row.id),
    pipelineId: Number(row.pipeline_id),
    status: String(row.status),
    config: json<SimulationOptions>(String(row.config_json), {}),
    summary: row.summary_json
      ? json<SimulationSummary | null>(String(row.summary_json), null)
      : null,
    error: row.error === null ? null : String(row.error),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at === null ? null : String(row.finished_at),
  };
}

export class LabDatabase {
  readonly db: Database;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file, { create: true });
    this.db.exec(SCHEMA);
    this.ensureColumn("pages", "pdf_text", "TEXT");
    this.ensureColumn("scores", "latency_ms", "REAL NOT NULL DEFAULT 0");
    this.seedPipelines();
  }

  private seedPipelines(): void {
    const row = this.db.query("SELECT COUNT(*) AS count FROM pipelines").get() as {
      count: number;
    };
    if (Number(row.count) > 0) return;
    for (const template of defaultPipelines()) {
      const id = this.createPipeline({
        name: template.name,
        description: template.description,
        graph: template.graph,
        parentId: null,
      });
      this.addPipelineTest({
        pipelineId: id,
        name: "Smoke test",
        assertions: [
          { type: "noErrors" },
          { type: "minPages", value: 1 },
          { type: "minFinalCoverage", value: 1 },
        ],
      });
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const rows = this.db
      .query(`PRAGMA table_info(${table})`)
      .all() as Array<{ name: string }>;
    if (!rows.some((row) => row.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- corpus

  upsertFile(record: FileRecord): { id: number; inserted: boolean } {
    const existing = this.db
      .query("SELECT id FROM files WHERE path = ?")
      .get(record.path) as { id: number } | null;
    if (existing) {
      this.db
        .query(
          `UPDATE files SET rel_path = ?, ext = ?, size = ?, mtime = ?,
             pages = ?, status = 'ready', error = ?, scanned_at = ?
           WHERE id = ?`,
        )
        .run(
          record.relPath,
          record.ext,
          record.size,
          record.mtime,
          record.pages,
          record.error ?? null,
          nowIso(),
          existing.id,
        );
      return { id: existing.id, inserted: false };
    }
    this.db
      .query(
        `INSERT INTO files (path, rel_path, ext, size, mtime, pages, status, error, scanned_at)
         VALUES (?, ?, ?, ?, ?, ?, 'ready', ?, ?)`,
      )
      .run(
        record.path,
        record.relPath,
        record.ext,
        record.size,
        record.mtime,
        record.pages,
        record.error ?? null,
        nowIso(),
      );
    const row = this.db
      .query("SELECT id FROM files WHERE path = ?")
      .get(record.path) as { id: number } | null;
    return { id: row?.id ?? 0, inserted: true };
  }

  pruneFiles(keepPaths: readonly string[]): number {
    if (keepPaths.length === 0) return 0;
    this.db.exec("CREATE TEMP TABLE IF NOT EXISTS keep_paths (path TEXT PRIMARY KEY)");
    this.db.exec("DELETE FROM keep_paths");
    const insert = this.db.query("INSERT OR IGNORE INTO keep_paths(path) VALUES (?)");
    const transaction = this.db.transaction((paths: readonly string[]) => {
      for (const item of paths) insert.run(item);
    });
    transaction(keepPaths);
    const result = this.db
      .query("DELETE FROM files WHERE path NOT IN (SELECT path FROM keep_paths)")
      .run();
    this.db.exec("DROP TABLE IF EXISTS keep_paths");
    return result.changes;
  }

  listFiles(options: {
    query?: string;
    ext?: string;
    limit?: number;
    offset?: number;
  } = {}): { files: CorpusFile[]; total: number } {
    const clauses: string[] = [];
    const values: Array<string | number> = [];
    if (options.query) {
      clauses.push("(rel_path LIKE ? OR path LIKE ?)");
      const needle = `%${options.query.replace(/[%_]/g, "\\$&")}%`;
      values.push(needle, needle);
    }
    if (options.ext) {
      clauses.push("ext = ?");
      values.push(options.ext.toLowerCase());
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const offset = Math.max(options.offset ?? 0, 0);
    const totalRow = this.db
      .query(`SELECT COUNT(*) AS count FROM files ${where}`)
      .get(...values) as { count: number } | null;
    const rows = this.db
      .query(
        `SELECT * FROM files ${where} ORDER BY rel_path COLLATE NOCASE LIMIT ? OFFSET ?`,
      )
      .all(...values, limit, offset) as Record<string, unknown>[];
    return {
      files: rows.map(asFile),
      total: Number(totalRow?.count ?? 0),
    };
  }

  getFile(id: number): CorpusFile | null {
    const row = this.db
      .query("SELECT * FROM files WHERE id = ?")
      .get(id) as Record<string, unknown> | null;
    return row ? asFile(row) : null;
  }

  getFileByPath(filePath: string): CorpusFile | null {
    const row = this.db
      .query("SELECT * FROM files WHERE path = ?")
      .get(filePath) as Record<string, unknown> | null;
    return row ? asFile(row) : null;
  }

  listPagesForFile(fileId: number): CorpusPage[] {
    const rows = this.db
      .query("SELECT * FROM pages WHERE file_id = ? ORDER BY page_no")
      .all(fileId) as Record<string, unknown>[];
    return rows.map(asPage);
  }

  getPage(id: number): (CorpusPage & { path: string; relPath: string }) | null {
    const row = this.db
      .query(
        `SELECT pages.*, files.path, files.rel_path
         FROM pages JOIN files ON files.id = pages.file_id WHERE pages.id = ?`,
      )
      .get(id) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      ...asPage(row),
      path: String(row.path),
      relPath: String(row.rel_path),
    };
  }

  upsertPage(record: PageRecord): number {
    const existing = this.db
      .query("SELECT id FROM pages WHERE file_id = ? AND page_no = ?")
      .get(record.fileId, record.pageNo) as { id: number } | null;
    if (existing) {
      this.db
        .query(
          `UPDATE pages SET image_path = COALESCE(?, image_path),
             width = COALESCE(?, width), height = COALESCE(?, height),
             ref_text = COALESCE(?, ref_text),
             pdf_text = COALESCE(?, pdf_text),
             ref_source = COALESCE(?, ref_source),
             ref_confidence = COALESCE(?, ref_confidence),
             page_class = COALESCE(?, page_class)
           WHERE id = ?`,
        )
        .run(
          record.imagePath,
          record.width,
          record.height,
          record.refText ?? null,
          record.pdfText ?? null,
          record.refSource ?? null,
          record.refConfidence ?? null,
          record.pageClass ?? null,
          existing.id,
        );
      return existing.id;
    }
    this.db
      .query(
        `INSERT INTO pages (file_id, page_no, image_path, width, height, ref_text,
            pdf_text, ref_source, ref_confidence, page_class, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.fileId,
        record.pageNo,
        record.imagePath,
        record.width,
        record.height,
        record.refText ?? null,
        record.pdfText ?? null,
        record.refSource ?? null,
        record.refConfidence ?? null,
        record.pageClass ?? null,
        nowIso(),
      );
    const row = this.db
      .query("SELECT id FROM pages WHERE file_id = ? AND page_no = ?")
      .get(record.fileId, record.pageNo) as { id: number } | null;
    return row?.id ?? 0;
  }

  setPageReference(
    pageId: number,
    refText: string | null,
    refSource: string | null,
    refConfidence: number | null,
    pageClass: string | null,
  ): void {
    this.db
      .query(
        `UPDATE pages SET ref_text = ?, ref_source = ?, ref_confidence = ?,
           page_class = COALESCE(?, page_class) WHERE id = ?`,
      )
      .run(refText, refSource, refConfidence, pageClass, pageId);
  }

  // ------------------------------------------------------------------ runs

  createRun(record: RunRecord): number {
    const config = record.config;
    this.db
      .query(
        `INSERT INTO runs (name, status, config_json, engine_ids, strategies,
            file_ids, total_pages, processed_pages, failed_pages, created_at)
         VALUES (?, 'queued', ?, ?, ?, ?, 0, 0, 0, ?)`,
      )
      .run(
        record.name,
        JSON.stringify(config),
        JSON.stringify(config.engineIds),
        JSON.stringify(config.strategies),
        JSON.stringify(config.fileIds),
        nowIso(),
      );
    const row = this.db.query("SELECT last_insert_rowid() AS id").get() as {
      id: number;
    };
    return row.id;
  }

  updateRun(
    id: number,
    patch: Partial<{
      status: RunStatus;
      totalPages: number;
      processedPages: number;
      failedPages: number;
      startedAt: string | null;
      finishedAt: string | null;
      error: string | null;
    }>,
  ): void {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    const map: Record<string, string> = {
      status: "status",
      totalPages: "total_pages",
      processedPages: "processed_pages",
      failedPages: "failed_pages",
      startedAt: "started_at",
      finishedAt: "finished_at",
      error: "error",
    };
    for (const [key, column] of Object.entries(map)) {
      if (key in patch) {
        sets.push(`${column} = ?`);
        values.push((patch as Record<string, string | number | null>)[key] ?? null);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.query(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  incrementRun(
    id: number,
    patch: { processed?: number; failed?: number },
  ): void {
    this.db
      .query(
        `UPDATE runs SET processed_pages = processed_pages + ?,
           failed_pages = failed_pages + ? WHERE id = ?`,
      )
      .run(patch.processed ?? 0, patch.failed ?? 0, id);
  }

  getRun(id: number): RunRow | null {
    const row = this.db
      .query("SELECT * FROM runs WHERE id = ?")
      .get(id) as Record<string, unknown> | null;
    return row ? asRun(row) : null;
  }

  listRuns(limit = 50): RunRow[] {
    const rows = this.db
      .query("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?")
      .all(Math.min(Math.max(limit, 1), 500)) as Record<string, unknown>[];
    return rows.map(asRun);
  }

  addRunPage(runId: number, pageId: number): void {
    this.db
      .query(
        "INSERT OR IGNORE INTO run_pages (run_id, page_id, status) VALUES (?, ?, 'pending')",
      )
      .run(runId, pageId);
  }

  setRunPageStatus(
    runId: number,
    pageId: number,
    status: string,
    error: string | null = null,
  ): void {
    this.db
      .query(
        "UPDATE run_pages SET status = ?, error = ? WHERE run_id = ? AND page_id = ?",
      )
      .run(status, error, runId, pageId);
  }

  setRunReference(
    runId: number,
    pageId: number,
    refText: string | null,
    refSource: string | null,
    refConfidence: number | null,
  ): void {
    this.db
      .query(
        `INSERT INTO run_refs (run_id, page_id, ref_text, ref_source, ref_confidence)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(run_id, page_id) DO UPDATE SET
           ref_text = excluded.ref_text, ref_source = excluded.ref_source,
           ref_confidence = excluded.ref_confidence`,
      )
      .run(runId, pageId, refText, refSource, refConfidence);
  }

  getRunReference(
    runId: number,
    pageId: number,
  ): { refText: string | null; refSource: string | null; refConfidence: number | null } | null {
    const row = this.db
      .query(
        "SELECT ref_text, ref_source, ref_confidence FROM run_refs WHERE run_id = ? AND page_id = ?",
      )
      .get(runId, pageId) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      refText: row.ref_text === null ? null : String(row.ref_text),
      refSource: row.ref_source === null ? null : String(row.ref_source),
      refConfidence: row.ref_confidence === null ? null : Number(row.ref_confidence),
    };
  }

  listRunPages(runId: number, limit = 500, offset = 0): RunPageRow[] {
    const rows = this.db
      .query(
        `SELECT pages.id AS page_id, pages.page_no, files.id AS file_id,
           files.path AS file_path, files.rel_path, pages.image_path,
           pages.width, pages.height, run_pages.status, run_pages.error,
           CASE WHEN run_refs.run_id IS NULL THEN pages.ref_text
                ELSE run_refs.ref_text END AS ref_text,
           pages.pdf_text,
           CASE WHEN run_refs.run_id IS NULL THEN pages.ref_source
                ELSE run_refs.ref_source END AS ref_source,
           CASE WHEN run_refs.run_id IS NULL THEN pages.ref_confidence
                ELSE run_refs.ref_confidence END AS ref_confidence,
           pages.page_class
         FROM run_pages
         JOIN pages ON pages.id = run_pages.page_id
         JOIN files ON files.id = pages.file_id
         LEFT JOIN run_refs ON run_refs.run_id = run_pages.run_id
           AND run_refs.page_id = run_pages.page_id
         WHERE run_pages.run_id = ?
         ORDER BY files.rel_path, pages.page_no
         LIMIT ? OFFSET ?`,
      )
      .all(runId, Math.min(Math.max(limit, 1), 2000), Math.max(offset, 0)) as Record<
      string,
      unknown
    >[];
    return rows.map((row) => ({
      pageId: Number(row.page_id),
      pageNo: Number(row.page_no),
      fileId: Number(row.file_id),
      filePath: String(row.file_path),
      relPath: String(row.rel_path),
      imagePath: row.image_path === null ? null : String(row.image_path),
      width: row.width === null ? null : Number(row.width),
      height: row.height === null ? null : Number(row.height),
      status: String(row.status),
      error: row.error === null ? null : String(row.error),
      refText: row.ref_text === null ? null : String(row.ref_text),
      pdfText: row.pdf_text === null ? null : String(row.pdf_text),
      refSource: row.ref_source === null ? null : String(row.ref_source),
      refConfidence:
        row.ref_confidence === null ? null : Number(row.ref_confidence),
      pageClass: row.page_class === null ? null : String(row.page_class),
    }));
  }

  getRunPage(runId: number, pageId: number): RunPageRow | null {
    const rows = this.db
      .query(
        `SELECT pages.id AS page_id, pages.page_no, files.id AS file_id,
           files.path AS file_path, files.rel_path, pages.image_path,
           pages.width, pages.height, run_pages.status, run_pages.error,
           CASE WHEN run_refs.run_id IS NULL THEN pages.ref_text
                ELSE run_refs.ref_text END AS ref_text,
           pages.pdf_text,
           CASE WHEN run_refs.run_id IS NULL THEN pages.ref_source
                ELSE run_refs.ref_source END AS ref_source,
           CASE WHEN run_refs.run_id IS NULL THEN pages.ref_confidence
                ELSE run_refs.ref_confidence END AS ref_confidence,
           pages.page_class
         FROM run_pages
         JOIN pages ON pages.id = run_pages.page_id
         JOIN files ON files.id = pages.file_id
         LEFT JOIN run_refs ON run_refs.run_id = run_pages.run_id
           AND run_refs.page_id = run_pages.page_id
         WHERE run_pages.run_id = ? AND run_pages.page_id = ?`,
      )
      .get(runId, pageId) as Record<string, unknown> | null;
    if (!rows) return null;
    return {
      pageId: Number(rows.page_id),
      pageNo: Number(rows.page_no),
      fileId: Number(rows.file_id),
      filePath: String(rows.file_path),
      relPath: String(rows.rel_path),
      imagePath: rows.image_path === null ? null : String(rows.image_path),
      width: rows.width === null ? null : Number(rows.width),
      height: rows.height === null ? null : Number(rows.height),
      status: String(rows.status),
      error: rows.error === null ? null : String(rows.error),
      refText: rows.ref_text === null ? null : String(rows.ref_text),
      pdfText: rows.pdf_text === null ? null : String(rows.pdf_text),
      refSource: rows.ref_source === null ? null : String(rows.ref_source),
      refConfidence:
        rows.ref_confidence === null ? null : Number(rows.ref_confidence),
      pageClass: rows.page_class === null ? null : String(rows.page_class),
    };
  }

  getRunPageCount(runId: number): number {
    const row = this.db
      .query("SELECT COUNT(*) AS count FROM run_pages WHERE run_id = ?")
      .get(runId) as { count: number } | null;
    return Number(row?.count ?? 0);
  }

  // --------------------------------------------------------------- results

  addResult(record: ResultRecord): number {
    this.db
      .query(
        `INSERT INTO results (run_id, page_id, engine, kind, text, chars,
            latency_ms, error, meta_json, metrics_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, page_id, engine) DO UPDATE SET
           text = excluded.text, chars = excluded.chars,
           latency_ms = excluded.latency_ms, error = excluded.error,
           meta_json = excluded.meta_json, metrics_json = excluded.metrics_json`,
      )
      .run(
        record.runId,
        record.pageId,
        record.engine,
        record.kind,
        record.text,
        record.chars,
        record.latencyMs,
        record.error ?? null,
        JSON.stringify(record.meta ?? {}),
        record.metrics ? JSON.stringify(record.metrics) : null,
        nowIso(),
      );
    const row = this.db
      .query(
        "SELECT id FROM results WHERE run_id = ? AND page_id = ? AND engine = ?",
      )
      .get(record.runId, record.pageId, record.engine) as { id: number } | null;
    return row?.id ?? 0;
  }

  listResults(
    runId: number,
    options: { engine?: string; pageId?: number; limit?: number; offset?: number } = {},
  ): ResultListRow[] {
    const clauses = ["results.run_id = ?"];
    const values: Array<string | number> = [runId];
    if (options.engine) {
      clauses.push("results.engine = ?");
      values.push(options.engine);
    }
    if (options.pageId) {
      clauses.push("results.page_id = ?");
      values.push(options.pageId);
    }
    const rows = this.db
      .query(
        `SELECT results.*, pages.page_no, files.id AS file_id,
           files.path AS file_path, files.rel_path, pages.page_class,
           CASE WHEN run_refs.run_id IS NULL THEN pages.ref_source
                ELSE run_refs.ref_source END AS ref_source
         FROM results
         JOIN pages ON pages.id = results.page_id
         JOIN files ON files.id = pages.file_id
         LEFT JOIN run_refs ON run_refs.run_id = results.run_id
           AND run_refs.page_id = results.page_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY files.rel_path, pages.page_no, results.engine
         LIMIT ? OFFSET ?`,
      )
      .all(
        ...values,
        Math.min(Math.max(options.limit ?? 1000, 1), 50_000),
        Math.max(options.offset ?? 0, 0),
      ) as Record<string, unknown>[];
    return rows.map((row) => {
      const result = asResult(row);
      return {
        id: result.id,
        runId: result.runId,
        pageId: result.pageId,
        pageNo: Number(row.page_no),
        fileId: Number(row.file_id),
        filePath: String(row.file_path),
        relPath: String(row.rel_path),
        engine: result.engine,
        kind: result.kind,
        text: result.text,
        chars: result.chars,
        latencyMs: result.latencyMs,
        error: result.error,
        meta: String(row.meta_json),
        metrics: row.metrics_json === null ? null : String(row.metrics_json),
        pageClass: row.page_class === null ? null : String(row.page_class),
        refSource: row.ref_source === null ? null : String(row.ref_source),
      };
    });
  }

  getResult(
    runId: number,
    pageId: number,
    engine: string,
  ): ResultRow | null {
    const row = this.db
      .query(
        "SELECT * FROM results WHERE run_id = ? AND page_id = ? AND engine = ?",
      )
      .get(runId, pageId, engine) as Record<string, unknown> | null;
    return row ? asResult(row) : null;
  }

  updateResultMetrics(
    runId: number,
    pageId: number,
    engine: string,
    metrics: OcrMetrics,
  ): void {
    this.db
      .query(
        "UPDATE results SET metrics_json = ? WHERE run_id = ? AND page_id = ? AND engine = ?",
      )
      .run(JSON.stringify(metrics), runId, pageId, engine);
  }

  addScore(record: {
    runId: number;
    pageId: number;
    targetEngine: string;
    scorer: string;
    score: number | null;
    latencyMs?: number;
    payload?: Record<string, unknown>;
    error?: string | null;
  }): void {
    this.db
      .query(
        `INSERT INTO scores (run_id, page_id, target_engine, scorer, score,
           latency_ms, payload_json, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, page_id, target_engine, scorer) DO UPDATE SET
           score = excluded.score, latency_ms = excluded.latency_ms,
           payload_json = excluded.payload_json, error = excluded.error`,
      )
      .run(
        record.runId,
        record.pageId,
        record.targetEngine,
        record.scorer,
        record.score,
        record.latencyMs ?? 0,
        JSON.stringify(record.payload ?? {}),
        record.error ?? null,
        nowIso(),
      );
  }

  listScores(
    runId: number,
    pageId: number,
  ): Array<{
    scorer: string;
    target: string;
    score: number | null;
    latencyMs: number;
    payload: Record<string, unknown>;
    error: string | null;
  }> {
    const rows = this.db
      .query(
        "SELECT * FROM scores WHERE run_id = ? AND page_id = ? ORDER BY scorer, target_engine",
      )
      .all(runId, pageId) as Record<string, unknown>[];
    return rows.map((row) => ({
      scorer: String(row.scorer),
      target: String(row.target_engine),
      score: row.score === null ? null : Number(row.score),
      latencyMs: Number(row.latency_ms ?? 0),
      payload: json<Record<string, unknown>>(String(row.payload_json), {}),
      error: row.error === null ? null : String(row.error),
    }));
  }

  listRunSummary(runId: number): ResultListRow[] {
    // Aggregation needs metrics/meta, not the OCR text. Avoid loading megabytes
    // of page text on every dashboard poll.
    const rows = this.db
      .query(
        `SELECT results.id, results.run_id, results.page_id, results.engine,
           results.kind, '' AS text, results.chars, results.latency_ms,
           results.error, results.meta_json, results.metrics_json,
           results.created_at, pages.page_no, files.id AS file_id,
           files.path AS file_path, files.rel_path, pages.page_class,
           CASE WHEN run_refs.run_id IS NULL THEN pages.ref_source
                ELSE run_refs.ref_source END AS ref_source
         FROM results
         JOIN pages ON pages.id = results.page_id
         JOIN files ON files.id = pages.file_id
         LEFT JOIN run_refs ON run_refs.run_id = results.run_id
           AND run_refs.page_id = results.page_id
         WHERE results.run_id = ?`,
      )
      .all(runId) as Record<string, unknown>[];
    return rows.map((row) => {
      const result = asResult(row);
      return {
        id: result.id,
        runId: result.runId,
        pageId: result.pageId,
        pageNo: Number(row.page_no),
        fileId: Number(row.file_id),
        filePath: String(row.file_path),
        relPath: String(row.rel_path),
        engine: result.engine,
        kind: result.kind,
        text: "",
        chars: result.chars,
        latencyMs: result.latencyMs,
        error: result.error,
        meta: String(row.meta_json),
        metrics: row.metrics_json === null ? null : String(row.metrics_json),
        pageClass: row.page_class === null ? null : String(row.page_class),
        refSource: row.ref_source === null ? null : String(row.ref_source),
      };
    });
  }

  listAllResultSummary(): Array<ResultListRow & { runCreatedAt: string }> {
    const rows = this.db
      .query(
        `SELECT results.id, results.run_id, results.page_id, results.engine,
           results.kind, '' AS text, results.chars, results.latency_ms,
           results.error, results.meta_json, results.metrics_json,
           results.created_at, pages.page_no, files.id AS file_id,
           files.path AS file_path, files.rel_path, pages.page_class,
           CASE WHEN run_refs.run_id IS NULL THEN pages.ref_source
                ELSE run_refs.ref_source END AS ref_source,
           runs.created_at AS run_created_at
         FROM results
         JOIN runs ON runs.id = results.run_id
         JOIN pages ON pages.id = results.page_id
         JOIN files ON files.id = pages.file_id
         LEFT JOIN run_refs ON run_refs.run_id = results.run_id
           AND run_refs.page_id = results.page_id`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => {
      const result = asResult(row);
      return {
        id: result.id,
        runId: result.runId,
        pageId: result.pageId,
        pageNo: Number(row.page_no),
        fileId: Number(row.file_id),
        filePath: String(row.file_path),
        relPath: String(row.rel_path),
        engine: result.engine,
        kind: result.kind,
        text: "",
        chars: result.chars,
        latencyMs: result.latencyMs,
        error: result.error,
        meta: String(row.meta_json),
        metrics: row.metrics_json === null ? null : String(row.metrics_json),
        pageClass: row.page_class === null ? null : String(row.page_class),
        refSource: row.ref_source === null ? null : String(row.ref_source),
        runCreatedAt: String(row.run_created_at),
      };
    });
  }

  listAllResultRows(): Array<ResultListRow & { runCreatedAt: string }> {
    const rows = this.db
      .query(
        `SELECT results.*, pages.page_no, files.id AS file_id,
           files.path AS file_path, files.rel_path, pages.page_class,
           CASE WHEN run_refs.run_id IS NULL THEN pages.ref_source
                ELSE run_refs.ref_source END AS ref_source,
           runs.created_at AS run_created_at
         FROM results
         JOIN runs ON runs.id = results.run_id
         JOIN pages ON pages.id = results.page_id
         JOIN files ON files.id = pages.file_id
         LEFT JOIN run_refs ON run_refs.run_id = results.run_id
           AND run_refs.page_id = results.page_id
         ORDER BY results.created_at DESC`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => {
      const result = asResult(row);
      return {
        id: result.id,
        runId: result.runId,
        pageId: result.pageId,
        pageNo: Number(row.page_no),
        fileId: Number(row.file_id),
        filePath: String(row.file_path),
        relPath: String(row.rel_path),
        engine: result.engine,
        kind: result.kind,
        text: result.text,
        chars: result.chars,
        latencyMs: result.latencyMs,
        error: result.error,
        meta: String(row.meta_json),
        metrics: row.metrics_json === null ? null : String(row.metrics_json),
        pageClass: row.page_class === null ? null : String(row.page_class),
        refSource: row.ref_source === null ? null : String(row.ref_source),
        runCreatedAt: String(row.run_created_at),
      };
    });
  }

  countRunReferences(runId: number): number {
    const row = this.db
      .query(
        "SELECT COUNT(*) AS count FROM run_refs WHERE run_id = ? AND ref_text IS NOT NULL",
      )
      .get(runId) as { count: number } | null;
    return Number(row?.count ?? 0);
  }

  countRunFiles(runId: number): number {
    const row = this.db
      .query(
        `SELECT COUNT(DISTINCT pages.file_id) AS count
         FROM run_pages JOIN pages ON pages.id = run_pages.page_id
         WHERE run_pages.run_id = ?`,
      )
      .get(runId) as { count: number } | null;
    return Number(row?.count ?? 0);
  }

  // ------------------------------------------------------------- pipelines

  listPipelines(): PipelineRecord[] {
    const rows = this.db
      .query("SELECT * FROM pipelines ORDER BY updated_at DESC, id DESC")
      .all() as Record<string, unknown>[];
    return rows.map(asPipeline);
  }

  getPipeline(id: number): PipelineRecord | null {
    const row = this.db
      .query("SELECT * FROM pipelines WHERE id = ?")
      .get(id) as Record<string, unknown> | null;
    return row ? asPipeline(row) : null;
  }

  createPipeline(record: {
    name: string;
    description?: string;
    graph: PipelineGraph;
    parentId?: number | null;
  }): number {
    const timestamp = nowIso();
    this.db
      .query(
        `INSERT INTO pipelines (name, description, graph_json, version,
           parent_id, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(
        record.name,
        record.description ?? "",
        JSON.stringify(record.graph),
        record.parentId ?? null,
        timestamp,
        timestamp,
      );
    const row = this.db.query("SELECT last_insert_rowid() AS id").get() as {
      id: number;
    };
    return row.id;
  }

  updatePipeline(
    id: number,
    patch: {
      name?: string;
      description?: string;
      graph?: PipelineGraph;
    },
  ): PipelineRecord | null {
    const existing = this.getPipeline(id);
    if (!existing) return null;
    const timestamp = nowIso();
    this.db
      .query(
        `UPDATE pipelines SET name = ?, description = ?, graph_json = ?,
           version = version + 1, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.description ?? existing.description,
        JSON.stringify(patch.graph ?? existing.graph),
        timestamp,
        id,
      );
    return this.getPipeline(id);
  }

  deletePipeline(id: number): boolean {
    const result = this.db.query("DELETE FROM pipelines WHERE id = ?").run(id);
    return result.changes > 0;
  }

  forkPipeline(id: number, name?: string): PipelineRecord | null {
    const source = this.getPipeline(id);
    if (!source) return null;
    const forkId = this.createPipeline({
      name: name?.trim() || `${source.name} (fork)`,
      description: source.description,
      graph: source.graph,
      parentId: source.id,
    });
    return this.getPipeline(forkId);
  }

  listPipelineSimulations(
    pipelineId: number,
    limit = 20,
  ): PipelineSimulationRecord[] {
    const rows = this.db
      .query(
        "SELECT * FROM pipeline_simulations WHERE pipeline_id = ? ORDER BY started_at DESC, id DESC LIMIT ?",
      )
      .all(pipelineId, Math.min(Math.max(limit, 1), 100)) as Record<string, unknown>[];
    return rows.map(asSimulation);
  }

  getPipelineSimulation(
    pipelineId: number,
    id: number,
  ): { simulation: PipelineSimulationRecord; details: unknown } | null {
    const row = this.db
      .query(
        "SELECT * FROM pipeline_simulations WHERE pipeline_id = ? AND id = ?",
      )
      .get(pipelineId, id) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      simulation: asSimulation(row),
      details: row.details_json
        ? json<unknown>(String(row.details_json), null)
        : null,
    };
  }

  createPipelineSimulation(
    pipelineId: number,
    config: SimulationOptions,
  ): number {
    this.db
      .query(
        `INSERT INTO pipeline_simulations (pipeline_id, status, config_json,
           started_at) VALUES (?, 'running', ?, ?)`,
      )
      .run(pipelineId, JSON.stringify(config), nowIso());
    const row = this.db.query("SELECT last_insert_rowid() AS id").get() as {
      id: number;
    };
    return row.id;
  }

  finishPipelineSimulation(
    id: number,
    status: string,
    summary: SimulationSummary | null,
    details: unknown,
    error: string | null,
  ): void {
    this.db
      .query(
        `UPDATE pipeline_simulations SET status = ?, summary_json = ?,
           details_json = ?, error = ?, finished_at = ? WHERE id = ?`,
      )
      .run(
        status,
        summary ? JSON.stringify(summary) : null,
        details ? JSON.stringify(details) : null,
        error,
        nowIso(),
        id,
      );
  }

  listPipelineTests(pipelineId: number): PipelineTestRecord[] {
    const rows = this.db
      .query(
        "SELECT * FROM pipeline_tests WHERE pipeline_id = ? ORDER BY name COLLATE NOCASE, id",
      )
      .all(pipelineId) as Record<string, unknown>[];
    return rows.map(asPipelineTest);
  }

  addPipelineTest(record: {
    pipelineId: number;
    name: string;
    assertions: PipelineAssertion[];
  }): number {
    this.db
      .query(
        `INSERT INTO pipeline_tests (pipeline_id, name, assertions_json, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        record.pipelineId,
        record.name,
        JSON.stringify(record.assertions),
        nowIso(),
      );
    const row = this.db.query("SELECT last_insert_rowid() AS id").get() as {
      id: number;
    };
    return row.id;
  }

  deletePipelineTest(pipelineId: number, testId: number): boolean {
    const result = this.db
      .query("DELETE FROM pipeline_tests WHERE pipeline_id = ? AND id = ?")
      .run(pipelineId, testId);
    return result.changes > 0;
  }

  // ---------------------------------------------------------------- stats

  stats(): {
    files: number;
    pages: number;
    bytes: number;
    runs: number;
    completedRuns: number;
    results: number;
    pagesWithReference: number;
    lastScanAt: string | null;
  } {
    const files = this.db
      .query("SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes, MAX(scanned_at) AS last FROM files")
      .get() as { count: number; bytes: number; last: string | null };
    const pages = this.db
      .query("SELECT COUNT(*) AS count, SUM(CASE WHEN ref_text IS NOT NULL THEN 1 ELSE 0 END) AS refs FROM pages")
      .get() as { count: number; refs: number | null };
    const runs = this.db
      .query("SELECT COUNT(*) AS count, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done FROM runs")
      .get() as { count: number; done: number | null };
    const results = this.db
      .query("SELECT COUNT(*) AS count FROM results")
      .get() as { count: number };
    return {
      files: Number(files.count),
      pages: Number(pages.count),
      bytes: Number(files.bytes),
      runs: Number(runs.count),
      completedRuns: Number(runs.done ?? 0),
      results: Number(results.count),
      pagesWithReference: Number(pages.refs ?? 0),
      lastScanAt: files.last ?? null,
    };
  }

  getSetting(key: string): string | null {
    const row = this.db
      .query("SELECT value FROM settings WHERE key = ?")
      .get(key) as { value: string } | null;
    return row ? row.value : null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .query(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }
}
