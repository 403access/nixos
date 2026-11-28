import { mkdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "./config";
import { createLab, type Lab } from "./lab";
import type {
  CreateRunRequest,
  PageResultView,
  PublicEngine,
  RunDetail,
} from "./types";
import { normalizeRunRequest } from "./bench/plan";
import { aggregateLeaderboard, aggregateRun } from "./bench/aggregate";
import { blankPipelineGraph, defaultPipelines } from "./pipelines/templates";
import { validatePipeline } from "./pipelines/validate";
import { evaluatePipelineTests, simulatePipeline } from "./pipelines/simulate";
import type {
  PipelineAssertion,
  PipelineGraph,
  SimulationOptions,
} from "./pipelines/types";
import { json, nowIso, safeFilename } from "./util";
import { isInside } from "./security";

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

function jsonResponse(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...JSON_HEADERS, ...headers },
  });
}

function textResponse(value: string, status = 200, contentType = "text/plain; charset=utf-8"): Response {
  return new Response(value, {
    status,
    headers: { "Content-Type": contentType, "Cache-Control": "no-store" },
  });
}

function parseId(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new HttpError(400, "invalid id");
  return parsed;
}

async function readJson<T>(request: Request): Promise<T> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) {
    throw new HttpError(415, "expected application/json");
  }
  try {
    return (await request.json()) as T;
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

function authorized(lab: Lab, request: Request, url: URL): boolean {
  if (!lab.config.token) return true;
  const header = request.headers.get("authorization") ?? "";
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  const supplied = bearer || url.searchParams.get("token") || "";
  return supplied === lab.config.token;
}

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  };
}

export function createRequestHandler(lab: Lab): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    try {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }
      if (url.pathname === "/healthz") {
        return jsonResponse({ ok: true, version: "0.1.0", time: nowIso() });
      }
      if (url.pathname === "/metrics") {
        return await metrics(lab);
      }
      if (url.pathname.startsWith("/api/")) {
        // Liveness stays public so a load balancer or the dashboard can tell
        // "server down" from "token required".
        if (url.pathname !== "/api/health" && !authorized(lab, request, url)) {
          return jsonResponse(
            { error: "unauthorized" },
            401,
            { "WWW-Authenticate": "Bearer" },
          );
        }
        return await api(lab, request, url);
      }
      return await staticRequest(lab, request, url);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (status >= 500) console.error(`[ocr-lab] ${request.method} ${url.pathname}:`, error);
      return jsonResponse({ error: message }, status);
    }
  };
}

async function api(lab: Lab, request: Request, url: URL): Promise<Response> {
  const { db, registry, runs } = lab;
  const method = request.method;
  const pathname = url.pathname;

  if (method === "GET" && pathname === "/api/health") {
    const tank = await stat(lab.config.tankRoot).catch(() => null);
    return jsonResponse({
      ok: true,
      version: "0.1.0",
      time: nowIso(),
      uptimeSeconds: Math.round((Date.now() - lab.startedAt) / 1000),
      tankRoot: lab.config.tankRoot,
      tankMounted: tank?.isDirectory() === true,
      readOnly: true,
    });
  }

  if (method === "GET" && pathname === "/api/config") {
    return jsonResponse({
      tankRoot: lab.config.tankRoot,
      dataDir: lab.config.dataDir,
      readOnly: true,
      tokenRequired: lab.config.token !== null,
      allowRemote: lab.config.allowRemote,
      trustedProxy: lab.config.trustedProxy,
      defaults: {
        dpi: lab.config.defaultDpi,
        concurrency: lab.config.defaultConcurrency,
        maxPagesPerFile: lab.config.defaultMaxPagesPerFile,
        referenceMode: lab.config.defaultReferenceMode,
        timeoutMs: lab.config.defaultTimeoutMs,
        consensusMinEngines: lab.config.consensusMinEngines,
        consensusThreshold: lab.config.consensusThreshold,
        cascadeThreshold: lab.config.cascadeThreshold,
      },
      tesseractLangs: lab.config.tesseractLangs,
      sensitiveFilter: lab.config.sensitiveFilter,
      docsAvailable: await Bun.file(path.join(lab.config.docsDir, "index.html")).exists(),
      dashboardBuilt: await Bun.file(path.join(lab.config.webDir, "index.html")).exists(),
    });
  }

  if (method === "GET" && pathname === "/api/stats") {
    const stats = db.stats();
    const engines = await registry.publicEngines();
    return jsonResponse({
      files: stats.files,
      pages: stats.pages,
      indexedBytes: stats.bytes,
      runs: stats.runs,
      completedRuns: stats.completedRuns,
      results: stats.results,
      pagesWithReference: stats.pagesWithReference,
      enginesAvailable: engines.filter((engine) => engine.availability.available).length,
      enginesTotal: engines.length,
      lastScanAt: stats.lastScanAt,
      dataDir: lab.config.dataDir,
      tankRoot: lab.config.tankRoot,
      readOnly: true,
    });
  }

  if (method === "GET" && pathname === "/api/engines") {
    const refresh = url.searchParams.get("refresh") === "1";
    return jsonResponse({ engines: await registry.publicEngines(refresh) });
  }

  if (method === "GET" && pathname === "/api/corpus") {
    const result = db.listFiles({
      query: url.searchParams.get("query") ?? undefined,
      ext: url.searchParams.get("ext") ?? undefined,
      limit: Number.parseInt(url.searchParams.get("limit") ?? "100", 10),
      offset: Number.parseInt(url.searchParams.get("offset") ?? "0", 10),
    });
    return jsonResponse(result);
  }

  if (method === "POST" && pathname === "/api/corpus/scan") {
    const body = await readJson<{ maxFiles?: number }>(request).catch(() => ({}) as { maxFiles?: number });
    const { scanCorpus } = await import("./corpus");
    const result = await scanCorpus(lab.config, db, {
      maxFiles: body.maxFiles,
      prune: false,
    });
    if (result.scanned > 0) {
      db.setSetting("last_scan_at", nowIso());
    }
    return jsonResponse(result);
  }

  const fileMatch = pathname.match(/^\/api\/corpus\/files\/(\d+)$/);
  if (method === "GET" && fileMatch?.[1]) {
    const id = parseId(fileMatch[1]);
    const file = db.getFile(id);
    if (!file) throw new HttpError(404, "file not found");
    return jsonResponse({ file, pages: db.listPagesForFile(id) });
  }

  const filePagesMatch = pathname.match(/^\/api\/corpus\/files\/(\d+)\/pages$/);
  if (method === "GET" && filePagesMatch?.[1]) {
    const id = parseId(filePagesMatch[1]);
    const file = db.getFile(id);
    if (!file) throw new HttpError(404, "file not found");
    return jsonResponse({ file, pages: db.listPagesForFile(id) });
  }

  if (method === "GET" && pathname === "/api/runs") {
    return jsonResponse({ runs: db.listRuns(Number.parseInt(url.searchParams.get("limit") ?? "50", 10)) });
  }

  if (method === "POST" && pathname === "/api/runs") {
    const body = await readJson<CreateRunRequest>(request);
    if (db.stats().files === 0) {
      throw new HttpError(400, "the corpus is empty; run a corpus scan first");
    }
    const config = normalizeRunRequest(lab.config, body);
    const id = db.createRun({ name: config.name, config });
    runs.start(id);
    return jsonResponse({ run: db.getRun(id) }, 202);
  }

  const runMatch = pathname.match(/^\/api\/runs\/(\d+)$/);
  if (method === "GET" && runMatch?.[1]) {
    const id = parseId(runMatch[1]);
    const run = db.getRun(id);
    if (!run) throw new HttpError(404, "run not found");
    const rows = db.listRunSummary(id);
    const aggregate = aggregateRun(rows, id);
    const detail: RunDetail = {
      run,
      ...aggregate,
      files: db.countRunFiles(id),
      pagesWithReference: db.countRunReferences(id),
    };
    return jsonResponse(detail);
  }

  const runPagesMatch = pathname.match(/^\/api\/runs\/(\d+)\/pages$/);
  if (method === "GET" && runPagesMatch?.[1]) {
    const id = parseId(runPagesMatch[1]);
    if (!db.getRun(id)) throw new HttpError(404, "run not found");
    return jsonResponse({
      pages: db.listRunPages(
        id,
        Number.parseInt(url.searchParams.get("limit") ?? "500", 10),
        Number.parseInt(url.searchParams.get("offset") ?? "0", 10),
      ),
    });
  }

  const runResultsMatch = pathname.match(/^\/api\/runs\/(\d+)\/results$/);
  if (method === "GET" && runResultsMatch?.[1]) {
    const id = parseId(runResultsMatch[1]);
    if (!db.getRun(id)) throw new HttpError(404, "run not found");
    return jsonResponse({
      results: db.listResults(id, {
        engine: url.searchParams.get("engine") ?? undefined,
        pageId: url.searchParams.get("page")
          ? Number.parseInt(url.searchParams.get("page") ?? "0", 10)
          : undefined,
        limit: Number.parseInt(url.searchParams.get("limit") ?? "2000", 10),
        offset: Number.parseInt(url.searchParams.get("offset") ?? "0", 10),
      }),
    });
  }

  const runPageMatch = pathname.match(/^\/api\/runs\/(\d+)\/page\/(\d+)$/);
  if (method === "GET" && runPageMatch?.[1] && runPageMatch[2]) {
    const runId = parseId(runPageMatch[1]);
    const pageId = parseId(runPageMatch[2]);
    return jsonResponse(await pageView(lab, runId, pageId));
  }

  const runCancelMatch = pathname.match(/^\/api\/runs\/(\d+)\/cancel$/);
  if (method === "POST" && runCancelMatch?.[1]) {
    const id = parseId(runCancelMatch[1]);
    const cancelled = runs.cancel(id);
    return jsonResponse({ cancelled });
  }

  const runExportMatch = pathname.match(/^\/api\/runs\/(\d+)\/export$/);
  if (method === "GET" && runExportMatch?.[1]) {
    const id = parseId(runExportMatch[1]);
    const run = db.getRun(id);
    if (!run) throw new HttpError(404, "run not found");
    const results = db.listResults(id, { limit: 50_000 });
    return jsonResponse(
      {
        exportedAt: nowIso(),
        run,
        results,
        leaderboard: aggregateRun(results, id),
        files: db.countRunFiles(id),
        pagesWithReference: db.countRunReferences(id),
      },
      200,
      {
        "Content-Disposition": `attachment; filename="${safeFilename(run.name)}-${id}.json"`,
      },
    );
  }

  const runCsvMatch = pathname.match(/^\/api\/runs\/(\d+)\/results\.csv$/);
  if (method === "GET" && runCsvMatch?.[1]) {
    const id = parseId(runCsvMatch[1]);
    const run = db.getRun(id);
    if (!run) throw new HttpError(404, "run not found");
    const rows = db.listResults(id, { limit: 50_000 });
    const csv = toCsv(rows);
    return new Response(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${safeFilename(run.name)}-${id}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  }

  if (method === "GET" && pathname === "/api/leaderboard") {
    const rows = db.listAllResultSummary();
    return jsonResponse({ leaderboard: aggregateLeaderboard(rows) });
  }

  if (method === "GET" && pathname === "/api/pipelines") {
    return jsonResponse({ pipelines: db.listPipelines() });
  }

  if (method === "POST" && pathname === "/api/pipelines") {
    const body = await readJson<{
      name?: string;
      description?: string;
      graph?: PipelineGraph;
      template?: string;
      engineId?: string;
    }>(request);
    let graph = body.graph;
    if (!graph) {
      const template = defaultPipelines().find(
        (item) => item.name === body.template || item.name.startsWith(`${body.template} `),
      );
      graph = template?.graph ?? blankPipelineGraph(body.engineId ?? "tesseract");
    }
    const validation = validatePipeline(lab.config, graph);
    if (!validation.valid) {
      return jsonResponse({ error: "invalid pipeline", validation }, 400);
    }
    const pipeline = db.createPipeline({
      name: body.name?.trim() || "Untitled pipeline",
      description: body.description ?? "",
      graph,
      parentId: null,
    });
    return jsonResponse({ pipeline: db.getPipeline(pipeline) }, 201);
  }

  const pipelineMatch = pathname.match(/^\/api\/pipelines\/(\d+)$/);
  if (pipelineMatch?.[1]) {
    const pipelineId = parseId(pipelineMatch[1]);
    const pipeline = db.getPipeline(pipelineId);
    if (!pipeline) throw new HttpError(404, "pipeline not found");
    if (method === "GET") {
      return jsonResponse({
        pipeline,
        validation: validatePipeline(lab.config, pipeline.graph),
      });
    }
    if (method === "PUT") {
      const body = await readJson<{
        name?: string;
        description?: string;
        graph?: PipelineGraph;
      }>(request);
      if (body.graph) {
        const validation = validatePipeline(lab.config, body.graph);
        if (!validation.valid) {
          return jsonResponse({ error: "invalid pipeline", validation }, 400);
        }
      }
      const updated = db.updatePipeline(pipelineId, body);
      return jsonResponse({
        pipeline: updated,
        validation: updated ? validatePipeline(lab.config, updated.graph) : null,
      });
    }
    if (method === "DELETE") {
      return jsonResponse({ deleted: db.deletePipeline(pipelineId) });
    }
  }

  const pipelineForkMatch = pathname.match(/^\/api\/pipelines\/(\d+)\/fork$/);
  if (method === "POST" && pipelineForkMatch?.[1]) {
    const id = parseId(pipelineForkMatch[1]);
    if (!db.getPipeline(id)) throw new HttpError(404, "pipeline not found");
    const body = await readJson<{ name?: string }>(request).catch(() => ({} as { name?: string }));
    const fork = db.forkPipeline(id, body.name);
    return jsonResponse({ pipeline: fork }, 201);
  }

  const pipelineValidateMatch = pathname.match(/^\/api\/pipelines\/(\d+)\/validate$/);
  if (method === "POST" && pipelineValidateMatch?.[1]) {
    const id = parseId(pipelineValidateMatch[1]);
    const pipeline = db.getPipeline(id);
    if (!pipeline) throw new HttpError(404, "pipeline not found");
    const body = await readJson<{ graph?: PipelineGraph }>(request).catch(() => ({} as { graph?: PipelineGraph }));
    return jsonResponse({
      validation: validatePipeline(lab.config, body.graph ?? pipeline.graph),
    });
  }

  const pipelineSimulateMatch = pathname.match(/^\/api\/pipelines\/(\d+)\/simulate$/);
  if (method === "POST" && pipelineSimulateMatch?.[1]) {
    const id = parseId(pipelineSimulateMatch[1]);
    const pipeline = db.getPipeline(id);
    if (!pipeline) throw new HttpError(404, "pipeline not found");
    const body = await readJson<SimulationOptions>(request).catch(() => ({}));
    const options = normalizeSimulationOptions(body);
    const simulationId = db.createPipelineSimulation(id, options);
    try {
      const result = await simulatePipeline(
        { config: lab.config, db, registry },
        id,
        pipeline.graph,
        options,
      );
      db.finishPipelineSimulation(
        simulationId,
        "done",
        result.summary,
        result,
        null,
      );
      return jsonResponse({ simulationId, result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      db.finishPipelineSimulation(simulationId, "failed", null, null, message);
      throw new HttpError(400, message);
    }
  }

  const pipelineSimulationMatch = pathname.match(
    /^\/api\/pipelines\/(\d+)\/simulations\/(\d+)$/,
  );
  if (method === "GET" && pipelineSimulationMatch?.[1] && pipelineSimulationMatch[2]) {
    const id = parseId(pipelineSimulationMatch[1]);
    const simulationId = parseId(pipelineSimulationMatch[2]);
    const record = db.getPipelineSimulation(id, simulationId);
    if (!record) throw new HttpError(404, "simulation not found");
    return jsonResponse(record);
  }

  const pipelineSimulationsMatch = pathname.match(
    /^\/api\/pipelines\/(\d+)\/simulations$/,
  );
  if (method === "GET" && pipelineSimulationsMatch?.[1]) {
    const id = parseId(pipelineSimulationsMatch[1]);
    if (!db.getPipeline(id)) throw new HttpError(404, "pipeline not found");
    return jsonResponse({
      simulations: db.listPipelineSimulations(
        id,
        Number.parseInt(url.searchParams.get("limit") ?? "20", 10),
      ),
    });
  }

  const pipelineTestsMatch = pathname.match(/^\/api\/pipelines\/(\d+)\/tests$/);
  if (pipelineTestsMatch?.[1]) {
    const id = parseId(pipelineTestsMatch[1]);
    if (!db.getPipeline(id)) throw new HttpError(404, "pipeline not found");
    if (method === "GET") {
      return jsonResponse({ tests: db.listPipelineTests(id) });
    }
    if (method === "POST") {
      const body = await readJson<{
        name?: string;
        assertions?: PipelineAssertion[];
      }>(request);
      const assertions = normalizeAssertions(body.assertions);
      db.addPipelineTest({
        pipelineId: id,
        name: body.name?.trim() || "Pipeline test",
        assertions,
      });
      return jsonResponse({ tests: db.listPipelineTests(id) }, 201);
    }
  }

  const pipelineTestDeleteMatch = pathname.match(
    /^\/api\/pipelines\/(\d+)\/tests\/(\d+)$/,
  );
  if (method === "DELETE" && pipelineTestDeleteMatch?.[1] && pipelineTestDeleteMatch[2]) {
    const id = parseId(pipelineTestDeleteMatch[1]);
    const testId = parseId(pipelineTestDeleteMatch[2]);
    return jsonResponse({ deleted: db.deletePipelineTest(id, testId) });
  }

  const pipelineTestRunMatch = pathname.match(
    /^\/api\/pipelines\/(\d+)\/tests\/run$/,
  );
  if (method === "POST" && pipelineTestRunMatch?.[1]) {
    const id = parseId(pipelineTestRunMatch[1]);
    const pipeline = db.getPipeline(id);
    if (!pipeline) throw new HttpError(404, "pipeline not found");
    const body = await readJson<SimulationOptions>(request).catch(() => ({}));
    const options = normalizeSimulationOptions(body);
    const simulationId = db.createPipelineSimulation(id, options);
    try {
      const result = await simulatePipeline(
        { config: lab.config, db, registry },
        id,
        pipeline.graph,
        options,
      );
      db.finishPipelineSimulation(simulationId, "done", result.summary, result, null);
      const tests = evaluatePipelineTests(db.listPipelineTests(id), result);
      return jsonResponse({
        simulationId,
        result,
        tests,
        passed: tests.every((test) => test.passed),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      db.finishPipelineSimulation(simulationId, "failed", null, null, message);
      throw new HttpError(400, message);
    }
  }

  const pageMatch = pathname.match(/^\/api\/pages\/(\d+)$/);
  if (method === "GET" && pageMatch?.[1]) {
    const id = parseId(pageMatch[1]);
    const page = db.getPage(id);
    if (!page) throw new HttpError(404, "page not found");
    return jsonResponse({ page });
  }

  const pageImageMatch = pathname.match(/^\/api\/pages\/(\d+)\/image$/);
  if (method === "GET" && pageImageMatch?.[1]) {
    const id = parseId(pageImageMatch[1]);
    const page = db.getPage(id);
    if (!page?.imagePath) throw new HttpError(404, "page image not found");
    return await imageResponse(lab, page.imagePath);
  }

  if (method === "POST" && pathname === "/api/ocr") {
    return await adHocOcr(lab, request);
  }

  throw new HttpError(404, "not found");
}

async function pageView(lab: Lab, runId: number, pageId: number): Promise<PageResultView> {
  const { db } = lab;
  const page = db.getRunPage(runId, pageId);
  if (!page) throw new HttpError(404, "page not found in run");
  const rows = db.listResults(runId, { pageId, limit: 100 });
  const results = rows.map((row) => ({
    engine: row.engine,
    kind: row.kind,
    text: row.text,
    chars: row.chars,
    latencyMs: row.latencyMs,
    error: row.error,
    metrics: row.metrics ? json<PageResultView["results"][number]["metrics"]>(row.metrics, null) : null,
    meta: json<Record<string, unknown>>(row.meta, {}),
  }));
  return {
    pageId: page.pageId,
    pageNo: page.pageNo,
    fileId: page.fileId,
    filePath: page.filePath,
    relPath: page.relPath,
    imagePath: page.imagePath,
    width: page.width,
    height: page.height,
    refText: page.refText,
    refSource: page.refSource,
    refConfidence: page.refConfidence,
    pageClass: page.pageClass,
    results,
    scores: db.listScores(runId, pageId),
  };
}

async function imageResponse(lab: Lab, imagePath: string): Promise<Response> {
  const resolved = path.resolve(imagePath);
  const allowed =
    isInside(path.resolve(lab.config.tankRoot), resolved) ||
    isInside(path.resolve(lab.config.cacheDir), resolved);
  if (!allowed) throw new HttpError(403, "image is outside the corpus/cache roots");
  const file = Bun.file(resolved);
  if (!(await file.exists())) throw new HttpError(404, "image file missing");
  const ext = path.extname(resolved).toLowerCase();
  const type =
    ext === ".png" ? "image/png" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "application/octet-stream";
  return new Response(file, {
    headers: { "Content-Type": type, "Cache-Control": "private, max-age=300" },
  });
}

async function adHocOcr(lab: Lab, request: Request): Promise<Response> {
  const body = await readJson<{
    engine?: string;
    imageBase64?: string;
    mime?: string;
    prompt?: string;
    maxTokens?: number;
  }>(request);
  if (!body.imageBase64) throw new HttpError(400, "imageBase64 is required");
  const engineId = body.engine ?? "tesseract";
  const engine = lab.registry.get(engineId);
  if (!engine) throw new HttpError(404, `unknown engine ${engineId}`);
  const image = Buffer.from(body.imageBase64, "base64");
  if (image.byteLength === 0) throw new HttpError(400, "empty image");
  if (image.byteLength > 40 * 1024 * 1024) throw new HttpError(413, "image too large");
  const extension = body.mime?.includes("jpeg") ? ".jpg" : body.mime?.includes("pdf") ? ".pdf" : ".png";
  const directory = path.join(lab.config.dataDir, "tmp");
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `ocr-${randomUUID()}${extension}`);
  await writeFile(file, image);
  const started = performance.now();
  try {
    const available = await lab.registry.availability(engineId);
    if (!available.available) throw new HttpError(503, available.detail);
    const output = await engine.run(
      {
        imagePath: file,
        mime: body.mime,
        pageNo: 1,
        filePath: "adhoc",
        prompt: body.prompt,
      },
      { config: lab.config, timeoutMs: lab.config.defaultTimeoutMs },
    );
    return jsonResponse({
      engine: engineId,
      text: output.text,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
      meta: output.meta ?? {},
    });
  } finally {
    await unlink(file).catch(() => undefined);
  }
}

function toCsv(rows: Awaited<ReturnType<Lab["db"]["listResults"]>>): string {
  const header = [
    "run_id",
    "file",
    "page",
    "engine",
    "kind",
    "chars",
    "latency_ms",
    "cer",
    "wer",
    "char_accuracy",
    "line_f1",
    "table_cell_f1",
    "quality",
    "reference_source",
    "error",
  ];
  const lines = [header.join(",")];
  for (const row of rows) {
    const metrics = row.metrics ? json<Record<string, unknown>>(row.metrics, {}) : {};
    const values = [
      row.runId,
      row.relPath,
      row.pageNo,
      row.engine,
      row.kind,
      row.chars,
      row.latencyMs,
      metrics.cer ?? "",
      metrics.wer ?? "",
      metrics.charAccuracy ?? "",
      metrics.lineF1 ?? "",
      metrics.tableCellF1 ?? "",
      metrics.qualityScore ?? "",
      metrics.referenceSource ?? "",
      row.error ?? "",
    ];
    lines.push(values.map(csvCell).join(","));
  }
  return lines.join("\n");
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function normalizeSimulationOptions(
  body: SimulationOptions,
): SimulationOptions {
  const toInt = (value: unknown, fallback: number, min: number, max: number) => {
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isFinite(parsed)
      ? Math.min(max, Math.max(min, Math.trunc(parsed)))
      : fallback;
  };
  const fileIds = Array.isArray(body.fileIds)
    ? body.fileIds
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 0)
        .slice(0, 500)
    : undefined;
  const referenceMode = ["auto", "sidecar", "pdf-text", "consensus", "none"].includes(
    body.referenceMode ?? "",
  )
    ? body.referenceMode
    : undefined;
  return {
    ...(fileIds ? { fileIds } : {}),
    maxFiles: toInt(body.maxFiles, 5, 1, 20),
    maxPagesPerFile: toInt(body.maxPagesPerFile, 2, 1, 5),
    dpi: toInt(body.dpi, 180, 72, 600),
    ...(referenceMode ? { referenceMode } : {}),
  };
}

const ASSERTION_TYPES = new Set([
  "noErrors",
  "minPages",
  "minMeanQuality",
  "maxMeanCer",
  "maxMeanLatencyMs",
  "minReferenceCoverage",
  "minIndependentReferenceCoverage",
  "minFinalCoverage",
  "nodeSucceeded",
  "nodeMeanQualityAtLeast",
  "outputExists",
  "minChars",
]);

function normalizeAssertions(
  input: PipelineAssertion[] | undefined,
): PipelineAssertion[] {
  if (!Array.isArray(input) || input.length === 0) {
    return [{ type: "noErrors" }, { type: "minPages", value: 1 }];
  }
  const normalized = input
    .filter(
      (assertion): assertion is PipelineAssertion =>
        typeof assertion === "object" &&
        assertion !== null &&
        typeof assertion.type === "string" &&
        ASSERTION_TYPES.has(assertion.type),
    )
    .slice(0, 20)
    .map((assertion) => ({
      type: assertion.type,
      value:
        typeof assertion.value === "number" ||
        typeof assertion.value === "string" ||
        typeof assertion.value === "boolean"
          ? assertion.value
          : undefined,
      nodeId: typeof assertion.nodeId === "string" ? assertion.nodeId : undefined,
    }));
  return normalized.length > 0
    ? normalized
    : [{ type: "noErrors" }, { type: "minPages", value: 1 }];
}

async function metrics(lab: Lab): Promise<Response> {
  const stats = lab.db.stats();
  const runs = lab.db.listRuns(200);
  const byStatus = new Map<string, number>();
  for (const run of runs) byStatus.set(run.status, (byStatus.get(run.status) ?? 0) + 1);
  const lines = [
    "# HELP ocr_lab_up Server is running.",
    "# TYPE ocr_lab_up gauge",
    "ocr_lab_up 1",
    "# HELP ocr_lab_files Corpus files.",
    "# TYPE ocr_lab_files gauge",
    `ocr_lab_files ${stats.files}`,
    "# HELP ocr_lab_pages Materialized corpus pages.",
    "# TYPE ocr_lab_pages gauge",
    `ocr_lab_pages ${stats.pages}`,
    "# HELP ocr_lab_pages_with_reference Pages with a reference.",
    "# TYPE ocr_lab_pages_with_reference gauge",
    `ocr_lab_pages_with_reference ${stats.pagesWithReference}`,
    "# HELP ocr_lab_runs Runs by status.",
    "# TYPE ocr_lab_runs gauge",
    ...[...byStatus.entries()].map(
      ([status, count]) => `ocr_lab_runs{status="${status}"} ${count}`,
    ),
    "# HELP ocr_lab_results Total OCR results.",
    "# TYPE ocr_lab_results counter",
    `ocr_lab_results ${stats.results}`,
  ];
  const engines = await lab.registry.publicEngines(false);
  lines.push(
    "# HELP ocr_lab_engine_available Engine availability (1/0).",
    "# TYPE ocr_lab_engine_available gauge",
    ...engines.map(
      (engine: PublicEngine) =>
        `ocr_lab_engine_available{engine="${engine.id}",cpu="${engine.cpu}"} ${engine.availability.available ? 1 : 0}`,
    ),
  );
  return textResponse(`${lines.join("\n")}\n`, 200, "text/plain; version=0.0.4; charset=utf-8");
}

async function staticRequest(lab: Lab, request: Request, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new HttpError(405, "method not allowed");
  }
  if (url.pathname === "/" || url.pathname === "/index.html") {
    return await serveFile(path.join(lab.config.siteDir, "index.html"), "text/html; charset=utf-8");
  }
  if (url.pathname === "/app" || url.pathname === "/app/") {
    return await serveFile(path.join(lab.config.webDir, "index.html"), "text/html; charset=utf-8");
  }
  if (url.pathname.startsWith("/app/")) {
    return await serveSpa(lab.config.webDir, url.pathname.slice("/app/".length));
  }
  if (url.pathname === "/docs" || url.pathname === "/docs/") {
    return await serveFile(path.join(lab.config.docsDir, "index.html"), "text/html; charset=utf-8");
  }
  if (url.pathname.startsWith("/docs/")) {
    return await serveSpa(lab.config.docsDir, url.pathname.slice("/docs/".length));
  }
  if (url.pathname.startsWith("/assets/")) {
    return await serveSpa(lab.config.siteDir, url.pathname.slice(1));
  }
  // Site root-level files (favicon, social card, robots).
  const siteFile = path.join(lab.config.siteDir, url.pathname.replace(/^\/+/, ""));
  if (isInside(path.resolve(lab.config.siteDir), path.resolve(siteFile))) {
    const file = Bun.file(siteFile);
    if (await file.exists()) return new Response(file);
  }
  throw new HttpError(404, "not found");
}

async function serveFile(file: string, contentType: string): Promise<Response> {
  const handle = Bun.file(file);
  if (!(await handle.exists())) {
    return new Response(
      `<!doctype html><meta charset="utf-8"><title>OCR Lab</title>
       <body style="font:16px/1.5 system-ui;max-width:42rem;margin:4rem auto;padding:0 1rem">
       <h1>OCR Lab is running</h1>
       <p>This asset has not been built yet: <code>${file}</code></p>
       <p>Run <code>bun run build</code> for the dashboard, <code>bun run docs:build</code> for the docs,
       or open <a href="/api/health">/api/health</a>.</p></body>`,
      {
        status: 503,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      },
    );
  }
  return new Response(handle, {
    headers: { "Content-Type": contentType, "Cache-Control": "no-cache" },
  });
}

async function serveSpa(root: string, relative: string): Promise<Response> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    throw new HttpError(400, "invalid path");
  }
  if (decoded.includes("\0") || decoded.split("/").includes("..")) {
    throw new HttpError(400, "invalid path");
  }
  const rootPath = path.resolve(root);
  let file = path.resolve(rootPath, decoded);
  if (!isInside(rootPath, file)) throw new HttpError(403, "path escapes root");
  let handle = Bun.file(file);
  if (!(await handle.exists())) {
    // Static sites emit directory-style routes (docs/foo/index.html).
    const info = await stat(file).catch(() => null);
    if (info?.isDirectory()) {
      file = path.join(file, "index.html");
      handle = Bun.file(file);
    }
  }
  if (await handle.exists()) {
    const immutable = decoded.startsWith("assets/");
    return new Response(handle, {
      headers: {
        "Cache-Control": immutable
          ? "public, max-age=31536000, immutable"
          : "no-cache",
      },
    });
  }
  // SPA fallback: dashboard and docs handle client-side routes.
  file = path.join(rootPath, "index.html");
  const index = Bun.file(file);
  if (await index.exists()) {
    return new Response(index, {
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
    });
  }
  throw new HttpError(404, "not found");
}

export function startServer(overrides: Partial<AppConfig> = {}) {
  const lab = createLab(overrides);
  const server = Bun.serve({
    hostname: lab.config.host,
    port: lab.config.port,
    idleTimeout: 255,
    fetch: createRequestHandler(lab),
    error(error) {
      console.error("[ocr-lab] unhandled:", error);
      return jsonResponse({ error: "internal server error" }, 500);
    },
  });
  console.log(
    `OCR Lab: http://${lab.config.host === "0.0.0.0" ? "localhost" : lab.config.host}:${server.port}`,
  );
  console.log(`  corpus: ${lab.config.tankRoot} (read-only)`);
  console.log(`  data:   ${lab.config.dataDir}`);
  console.log(`  docs:   ${lab.config.docsDir}`);
  console.log("  inference is CPU-only; unavailable engines report why.");
  return { server, lab };
}

if (import.meta.main) {
  const { server, lab } = startServer();
  const shutdown = () => {
    console.log("\n[ocr-lab] shutting down");
    server.stop(true);
    lab.db.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
