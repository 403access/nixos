import type { AppConfig } from "../config";
import { engineById } from "../config";
import type { LabDatabase } from "../db";
import type {
  CorpusFile,
  EngineConfig,
  OcrMetrics,
  RunConfig,
  RunRow,
  StrategyId,
} from "../types";
import {
  EngineRegistry,
  JevScorer,
  OpenAIEngine,
  type OcrEngine,
  type OcrOutput,
} from "../engines";
import { computeMetrics, consensusReference } from "./metrics";
import {
  filesForRun,
  materializePage,
  selectPages,
  usefulPdfText,
  type PageMaterialization,
} from "../corpus";
import { mapLimit, nowIso, performanceSafe } from "../util";
import { clampText, looksSensitive } from "../security";

interface Candidate {
  engine: string;
  text: string;
  latencyMs: number;
  costPerHour: number;
  meta: Record<string, unknown>;
  metrics: OcrMetrics | null;
  score: number | null;
  scoreLatencyMs: number;
  error: string | null;
}

interface Combination {
  engine: string;
  text: string;
  latencyMs: number;
  meta: Record<string, unknown>;
  error: string | null;
}

export class RunManager {
  private readonly active = new Map<number, Promise<void>>();
  private readonly cancelled = new Set<number>();

  constructor(
    private readonly config: AppConfig,
    private readonly db: LabDatabase,
    private readonly registry: EngineRegistry,
  ) {}

  recoverInterrupted(): void {
    this.db.db
      .prepare(
        `UPDATE runs SET status = 'failed', finished_at = ?,
           error = COALESCE(error, 'interrupted by server restart')
         WHERE status IN ('queued', 'running')`,
      )
      .run(nowIso());
  }

  isRunning(runId: number): boolean {
    return this.active.has(runId);
  }

  cancel(runId: number): boolean {
    const run = this.db.getRun(runId);
    if (!run || !["queued", "running"].includes(run.status)) return false;
    this.cancelled.add(runId);
    return true;
  }

  start(runId: number): void {
    if (this.active.has(runId)) return;
    const promise = this.execute(runId)
      .catch(async (error) => {
        try {
          this.db.updateRun(runId, {
            status: "failed",
            finishedAt: nowIso(),
            error: error instanceof Error ? error.message : String(error),
          });
        } catch {
          // The database may be closing; the run is already lost.
        }
      })
      .finally(() => {
        this.active.delete(runId);
        this.cancelled.delete(runId);
      });
    this.active.set(runId, promise);
  }

  async wait(runId: number): Promise<void> {
    await this.active.get(runId);
  }

  private async execute(runId: number): Promise<void> {
    const run = this.db.getRun(runId);
    if (!run) throw new Error(`run ${runId} does not exist`);
    this.db.updateRun(runId, {
      status: "running",
      startedAt: nowIso(),
      error: null,
    });

    const files = await filesForRun(this.config, this.db, {
      fileIds: run.config.fileIds,
      maxFiles: run.config.maxFiles,
    });
    if (files.length === 0) {
      throw new Error(
        "no corpus files selected; run a corpus scan first or select existing files",
      );
    }

    const planned: Array<{ file: CorpusFile; pageNo: number }> = [];
    for (const file of files) {
      for (const pageNo of selectPages(file.pages, run.config.maxPagesPerFile)) {
        planned.push({ file, pageNo });
        if (planned.length >= 1000) break;
      }
      if (planned.length >= 1000) break;
    }
    this.db.updateRun(runId, { totalPages: planned.length });
    if (planned.length === 0) {
      throw new Error("the selected files contain no pages to benchmark");
    }

    const engines = await this.resolveEngines(run.config);
    const scorer = this.resolveScorer(run.config);
    const needsScores =
      scorer !== null &&
      run.config.strategies.some(
        (strategy) => strategy === "best-jev" || strategy === "cascade",
      );

    let processed = 0;
    let failed = 0;

    await mapLimit(planned, run.config.concurrency, async (task) => {
      if (this.cancelled.has(runId)) return;
      let page: PageMaterialization | null = null;
      try {
        page = await materializePage(
          this.config,
          this.db,
          task.file,
          task.pageNo,
          run.config.dpi,
          run.config.referenceMode,
        );
        this.db.addRunPage(runId, page.pageId);
        await this.processPage(
          run,
          page,
          engines,
          scorer,
          needsScores,
        );
        this.db.setRunPageStatus(runId, page.pageId, "done");
      } catch (error) {
        failed += 1;
        const message = error instanceof Error ? error.message : String(error);
        if (page) {
          this.db.setRunPageStatus(runId, page.pageId, "failed", message);
        }
        // Persist the failed page shell so the run detail can explain it.
        if (!page) {
          const pageId = this.db.upsertPage({
            fileId: task.file.id,
            pageNo: task.pageNo,
            imagePath: null,
            width: null,
            height: null,
            pageClass: "error",
          });
          this.db.addRunPage(runId, pageId);
          this.db.setRunPageStatus(runId, pageId, "failed", message);
        }
      } finally {
        processed += 1;
        this.db.incrementRun(runId, { processed: 1 });
        if (failed > 0) this.db.updateRun(runId, { failedPages: failed });
      }
    });

    const cancelled = this.cancelled.has(runId);
    this.db.updateRun(runId, {
      status: cancelled ? "cancelled" : "done",
      processedPages: processed,
      failedPages: failed,
      finishedAt: nowIso(),
      error: cancelled ? "cancelled by user" : null,
    });
  }

  private async resolveEngines(
    runConfig: RunConfig,
  ): Promise<
    Array<{
      cfg: EngineConfig;
      engine: OcrEngine;
      availability: Awaited<ReturnType<EngineRegistry["availability"]>>;
    }>
  > {
    const result: Array<{
      cfg: EngineConfig;
      engine: OcrEngine;
      availability: Awaited<ReturnType<EngineRegistry["availability"]>>;
    }> = [];
    for (const id of runConfig.engineIds) {
      const cfg = engineById(this.config, id);
      const engine = this.registry.get(id);
      if (!cfg || !engine) continue;
      result.push({
        cfg,
        engine,
        availability: await this.registry.availability(id),
      });
    }
    return result;
  }

  private resolveScorer(runConfig: RunConfig): JevScorer | null {
    if (!runConfig.scorerId) return null;
    const cfg = engineById(this.config, runConfig.scorerId);
    if (!cfg || !cfg.enabled || !cfg.scorer || cfg.kind !== "openai") {
      return null;
    }
    const engine = this.registry.get(runConfig.scorerId);
    if (!(engine instanceof OpenAIEngine)) return null;
    return new JevScorer(engine, runConfig.scorerId);
  }

  private async processPage(
    run: RunRow,
    page: PageMaterialization,
    engines: Awaited<ReturnType<RunManager["resolveEngines"]>>,
    scorer: JevScorer | null,
    needsScores: boolean,
  ): Promise<void> {
    if (!page.imagePath) {
      throw new Error(`page ${page.pageNo} has no rendered image`);
    }
    const candidates: Candidate[] = [];
    const context = {
      config: this.config,
      timeoutMs: run.config.timeoutMs,
      signal: undefined,
    };

    for (const item of engines) {
      if (this.cancelled.has(run.id)) return;
      const started = performanceSafe();
      let text = "";
      let error: string | null = null;
      let meta: Record<string, unknown> = {};
      try {
        if (!item.availability.available) {
          throw new Error(`engine unavailable: ${item.availability.detail}`);
        }
        const output: OcrOutput = await item.engine.run(
          {
            imagePath: page.imagePath,
            pageNo: page.pageNo,
            filePath: page.imagePath,
          },
          context,
        );
        text = clampText(output.text ?? "", this.config.maxTextChars);
        meta = output.meta ?? {};
        if (output.confidence !== undefined) meta.confidence = output.confidence;
        if (this.config.sensitiveFilter && looksSensitive(text)) {
          meta.filtered = true;
          text = "";
          error = "output withheld by OCR_LAB_SENSITIVE_FILTER";
        }
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
      }
      const latencyMs = performanceSafe() - started;
      this.db.addResult({
        runId: run.id,
        pageId: page.pageId,
        engine: item.cfg.id,
        kind: "single",
        text,
        chars: text.length,
        latencyMs,
        error,
        meta,
        metrics: null,
      });
      candidates.push({
        engine: item.cfg.id,
        text,
        latencyMs,
        costPerHour: item.cfg.costPerHour ?? 0,
        meta,
        metrics: null,
        score: null,
        scoreLatencyMs: 0,
        error,
      });
    }

    if (scorer && needsScores && !this.cancelled.has(run.id)) {
      for (const candidate of candidates) {
        if (candidate.error !== null || candidate.text.trim().length === 0) continue;
        const started = performanceSafe();
        const scored = await scorer.score(
          {
            imagePath: page.imagePath,
            pageNo: page.pageNo,
            filePath: page.imagePath,
          },
          candidate.text,
          context,
        );
        candidate.scoreLatencyMs = performanceSafe() - started;
        candidate.score = scored.score;
        this.db.addScore({
          runId: run.id,
          pageId: page.pageId,
          targetEngine: candidate.engine,
          scorer: scorer.id,
          score: scored.score,
          latencyMs: candidate.scoreLatencyMs,
          payload: scored.payload,
          error: scored.error,
        });
      }
    }

    let reference = page.refText;
    let referenceSource = page.refSource;
    let referenceConfidence = page.refConfidence;

    if (
      reference === null &&
      (run.config.referenceMode === "auto" ||
        run.config.referenceMode === "consensus")
    ) {
      const consensus = consensusReference(
        candidates
          .filter((candidate) => candidate.error === null)
          .map((candidate) => ({ engine: candidate.engine, text: candidate.text })),
        run.config.consensusMinEngines,
      );
      if (consensus) {
        reference = consensus.text;
        referenceConfidence = consensus.support;
        referenceSource =
          consensus.support >= run.config.consensusThreshold
            ? "consensus"
            : "consensus-below-threshold";
        if (referenceSource === "consensus-below-threshold") {
          reference = null;
        }
      }
    }
    this.db.setRunReference(
      run.id,
      page.pageId,
      reference,
      referenceSource,
      referenceConfidence,
    );

    // Metrics for each engine result.
    for (const candidate of candidates) {
      if (candidate.error !== null) continue;
      const metrics = computeMetrics({
        text: candidate.text,
        reference,
        referenceSource,
        latencyMs: candidate.latencyMs,
        costPerHour: candidate.costPerHour,
      });
      candidate.metrics = metrics;
      this.db.updateResultMetrics(
        run.id,
        page.pageId,
        candidate.engine,
        metrics,
      );
    }

    // Combinations are derived after single results and scores exist.
    for (const strategy of run.config.strategies) {
      const combination = this.combine(
        run,
        page,
        strategy,
        candidates,
        reference,
        referenceSource,
        referenceConfidence,
      );
      if (!combination) continue;
      const metrics =
        combination.error === null && reference !== null
          ? computeMetrics({
              text: combination.text,
              reference,
              referenceSource,
              latencyMs: combination.latencyMs,
              costPerHour: 0,
            })
          : null;
      this.db.addResult({
        runId: run.id,
        pageId: page.pageId,
        engine: combination.engine,
        kind: "combo",
        text: combination.text,
        chars: combination.text.length,
        latencyMs: combination.latencyMs,
        error: combination.error,
        meta: {
          ...combination.meta,
          referenceSource,
          contaminated:
            combination.meta.contaminated === true ||
            (referenceSource === "consensus" &&
              combination.engine === "combo:consensus"),
        },
        metrics,
      });
    }
  }

  private combine(
    run: RunRow,
    page: PageMaterialization,
    strategy: StrategyId,
    candidates: Candidate[],
    reference: string | null,
    referenceSource: string | null,
    referenceConfidence: number | null,
  ): Combination | null {
    const engine = `combo:${strategy}`;
    const usable = candidates.filter((candidate) => candidate.error === null);
    const scored = usable.filter((candidate) => candidate.score !== null);

    if (strategy === "best-jev") {
      if (!run.config.scorerId) {
        return {
          engine,
          text: "",
          latencyMs: 0,
          meta: {},
          error: "best-jev needs an enabled scorer (set OCR_LAB_JEV=1)",
        };
      }
      if (scored.length === 0) {
        return {
          engine,
          text: "",
          latencyMs: 0,
          meta: {},
          error: "no candidate received a Jev score",
        };
      }
      const selected = [...scored].sort(
        (a, b) =>
          (b.score ?? -1) - (a.score ?? -1) || a.latencyMs - b.latencyMs,
      )[0];
      if (!selected) return null;
      const scoreLatency = scored.reduce(
        (total, candidate) => total + candidate.scoreLatencyMs,
        0,
      );
      return {
        engine,
        text: selected.text,
        latencyMs: selected.latencyMs + scoreLatency,
        meta: {
          selectedEngine: selected.engine,
          selectedScore: selected.score,
          scores: Object.fromEntries(
            scored.map((candidate) => [candidate.engine, candidate.score]),
          ),
          scorer: run.config.scorerId,
        },
        error: null,
      };
    }

    if (strategy === "cascade") {
      if (!run.config.scorerId) {
        return {
          engine,
          text: "",
          latencyMs: 0,
          meta: {},
          error: "cascade needs an enabled scorer (set OCR_LAB_JEV=1)",
        };
      }
      const order = run.config.cascadeOrder
        .map((id) => usable.find((candidate) => candidate.engine === id))
        .filter((candidate): candidate is Candidate => candidate !== undefined);
      if (order.length === 0) {
        return {
          engine,
          text: "",
          latencyMs: 0,
          meta: {},
          error: "no cascade candidates were produced",
        };
      }
      const steps: Array<{ engine: string; score: number | null }> = [];
      let latency = 0;
      let selected: Candidate | null = null;
      let scoredSteps = 0;
      for (const candidate of order) {
        latency += candidate.latencyMs + candidate.scoreLatencyMs;
        steps.push({ engine: candidate.engine, score: candidate.score });
        if (candidate.score !== null) {
          scoredSteps += 1;
          selected = candidate;
          if (candidate.score >= run.config.cascadeThreshold) break;
        }
      }
      if (!selected || scoredSteps === 0) {
        return {
          engine,
          text: "",
          latencyMs: latency,
          meta: { steps },
          error:
            scoredSteps === 0
              ? "no cascade candidate received a Jev score"
              : "cascade produced no result",
        };
      }
      return {
        engine,
        text: selected.text,
        latencyMs: latency,
        meta: {
          selectedEngine: selected.engine,
          threshold: run.config.cascadeThreshold,
          steps,
          scorer: run.config.scorerId,
        },
        error: null,
      };
    }

    if (strategy === "consensus") {
      const consensus = consensusReference(
        usable.map((candidate) => ({
          engine: candidate.engine,
          text: candidate.text,
        })),
        run.config.consensusMinEngines,
      );
      if (!consensus) {
        return {
          engine,
          text: "",
          latencyMs: 0,
          meta: {},
          error: `consensus needs at least ${run.config.consensusMinEngines} non-empty results`,
        };
      }
      const contaminated = referenceSource === "consensus";
      return {
        engine,
        text: consensus.text,
        latencyMs: usable.reduce(
          (total, candidate) => total + candidate.latencyMs,
          0,
        ),
        meta: {
          selectedEngine: consensus.engine,
          support: consensus.support,
          threshold: run.config.consensusThreshold,
          candidates: consensus.supportEngineIds,
          contaminated,
        },
        error:
          consensus.support < run.config.consensusThreshold
            ? `consensus agreement ${consensus.support.toFixed(3)} is below ${run.config.consensusThreshold}`
            : null,
      };
    }

    if (strategy === "digital-first") {
      const pdfText = page.pdfText;
      if (pdfText && usefulPdfText(pdfText)) {
        const contaminated = referenceSource === "pdf-text-layer";
        return {
          engine,
          text: pdfText,
          // The PDF text layer is already read by the page materializer. Its
          // cost is not part of the OCR engine latency; this is reported as 0.
          latencyMs: 0,
          meta: {
            selectedEngine: "pdf-text-layer",
            contaminated,
            note:
              "digital-first uses the PDF text layer; latency excludes PDF extraction",
          },
          error: null,
        };
      }
      const fallback = this.combine(
        run,
        page,
        "best-jev",
        candidates,
        reference,
        referenceSource,
        referenceConfidence,
      );
      if (fallback && fallback.error === null) {
        return {
          ...fallback,
          engine,
          meta: { ...fallback.meta, fallback: "best-jev", digitalFirst: false },
        };
      }
      const consensus = this.combine(
        run,
        page,
        "consensus",
        candidates,
        reference,
        referenceSource,
        referenceConfidence,
      );
      if (consensus && consensus.error === null) {
        return {
          ...consensus,
          engine,
          meta: { ...consensus.meta, fallback: "consensus", digitalFirst: false },
        };
      }
      return {
        engine,
        text: "",
        latencyMs: 0,
        meta: {},
        error: "no usable PDF text layer and no fallback combination",
      };
    }

    if (strategy === "oracle") {
      if (reference === null) {
        return {
          engine,
          text: "",
          latencyMs: 0,
          meta: {},
          error: "oracle needs an independent reference",
        };
      }
      const withMetrics = usable.filter(
        (candidate) => candidate.metrics?.cer !== null && candidate.metrics?.cer !== undefined,
      );
      if (withMetrics.length === 0) {
        return {
          engine,
          text: "",
          latencyMs: 0,
          meta: {},
          error: "oracle has no scored candidates",
        };
      }
      const selected = [...withMetrics].sort(
        (a, b) => (a.metrics?.cer ?? 1) - (b.metrics?.cer ?? 1),
      )[0];
      if (!selected) return null;
      return {
        engine,
        text: selected.text,
        latencyMs: usable.reduce(
          (total, candidate) => total + candidate.latencyMs,
          0,
        ),
        meta: {
          selectedEngine: selected.engine,
          oracle: true,
          contaminated: true,
          referenceConfidence,
          note:
            "oracle uses the reference to choose a candidate; it is an upper bound, not a deployable strategy",
        },
        error: null,
      };
    }

    return {
      engine,
      text: "",
      latencyMs: 0,
      meta: {},
      error: `unknown strategy: ${strategy}`,
    };
  }
}
