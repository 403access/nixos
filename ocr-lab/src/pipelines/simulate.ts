import type { AppConfig } from "../config";
import { engineById } from "../config";
import type { LabDatabase } from "../db";
import type {
  CorpusFile,
  OcrMetrics,
  ReferenceMode,
  StrategyId,
} from "../types";
import {
  EngineRegistry,
  JevScorer,
  OpenAIEngine,
} from "../engines";
import {
  filesForRun,
  materializePage,
  selectPages,
  usefulPdfText,
  type PageMaterialization,
} from "../corpus";
import { computeMetrics, consensusReference } from "../bench/metrics";
import { mean, nowIso, performanceSafe } from "../util";
import { clampText, looksSensitive } from "../security";
import { validatePipeline } from "./validate";
import type {
  PipelineGraph,
  PipelineNode,
  PipelineTestRecord,
  PipelineTestResult,
  SimulationNodeResult,
  SimulationNodeSummary,
  SimulationOptions,
  SimulationPageResult,
  SimulationResult,
  SimulationSummary,
} from "./types";

interface SimCandidate {
  nodeId: string;
  engine: string;
  text: string;
  latencyMs: number;
  score: number | null;
  scoreLatencyMs: number;
  error: string | null;
  meta: Record<string, unknown>;
  metrics: OcrMetrics | null;
}

interface EffectiveReference {
  text: string | null;
  source: string | null;
  confidence: number | null;
}

interface PageExecution {
  page: PageMaterialization;
  reference: EffectiveReference;
  candidates: Map<string, SimCandidate>;
  scores: Map<string, Record<string, number | null>>;
  nodeResults: Record<string, SimulationNodeResult>;
  final: {
    nodeId: string;
    text: string;
    chars: number;
    metrics: OcrMetrics | null;
  } | null;
}

function preview(text: string, max = 1200): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…`;
}

function combineCandidates(
  graph: PipelineGraph,
  nodeId: string,
  candidates: Map<string, SimCandidate>,
  fallbackAll = true,
): SimCandidate[] {
  const incoming = graph.edges
    .filter((edge) => edge.target === nodeId)
    .map((edge) => candidates.get(edge.source))
    .filter((candidate): candidate is SimCandidate => candidate !== undefined);
  if (incoming.length > 0) return incoming;
  // A scorer/combine may be connected only to a scorer node, which has no
  // candidate of its own. Falling back to all page candidates is useful there,
  // but the output node must not silently mask a failed combine.
  return fallbackAll ? [...candidates.values()] : [];
}

function chooseDigitalFirst(
  page: PageMaterialization,
  candidates: SimCandidate[],
  reference: EffectiveReference,
  strategy: "digital-first",
): { selected: SimCandidate | null; text: string; error: string | null; meta: Record<string, unknown> } {
  if (page.pdfText && usefulPdfText(page.pdfText)) {
    return {
      selected: null,
      text: page.pdfText,
      error: null,
      meta: {
        selectedEngine: "pdf-text-layer",
        contaminated: reference.source === "pdf-text-layer",
      },
    };
  }
  const scored = candidates.filter(
    (candidate) => candidate.error === null && candidate.score !== null,
  );
  const best = scored.sort(
    (a, b) => (b.score ?? -1) - (a.score ?? -1) || a.latencyMs - b.latencyMs,
  )[0];
  if (best) {
    return {
      selected: best,
      text: best.text,
      error: null,
      meta: { selectedEngine: best.engine, fallback: "best-jev" },
    };
  }
  const consensus = consensusReference(
    candidates
      .filter((candidate) => candidate.error === null)
      .map((candidate) => ({ engine: candidate.engine, text: candidate.text })),
    3,
  );
  if (consensus) {
    const selected = candidates.find((candidate) => candidate.engine === consensus.engine) ?? null;
    return {
      selected,
      text: consensus.text,
      error: null,
      meta: {
        selectedEngine: consensus.engine,
        fallback: "consensus",
        support: consensus.support,
      },
    };
  }
  return {
    selected: null,
    text: "",
    error: "no usable PDF text layer and no scored/consensus fallback",
    meta: {},
  };
}

export async function simulatePipeline(
  context: { config: AppConfig; db: LabDatabase; registry: EngineRegistry },
  pipelineId: number,
  graph: PipelineGraph,
  options: SimulationOptions = {},
): Promise<SimulationResult> {
  const { config, db, registry } = context;
  const validation = validatePipeline(config, graph);
  if (!validation.valid) {
    throw new Error(`Pipeline is invalid:\n${validation.errors.join("\n")}`);
  }

  const source = graph.nodes.find((node) => node.type === "source");
  const referenceNode = graph.nodes.find((node) => node.type === "reference");
  if (!source) throw new Error("pipeline has no source node");

  const referenceMode: ReferenceMode =
    options.referenceMode ??
    referenceNode?.data.referenceMode ??
    source.data.referenceMode ??
    "auto";
  const maxFiles = Math.min(
    Math.max(options.maxFiles ?? source.data.maxFiles ?? 5, 1),
    20,
  );
  const maxPagesPerFile = Math.min(
    Math.max(options.maxPagesPerFile ?? source.data.maxPagesPerFile ?? 2, 1),
    5,
  );
  const dpi = Math.min(Math.max(options.dpi ?? source.data.dpi ?? config.defaultDpi, 72), 600);
  const fileIds = options.fileIds ?? source.data.fileIds ?? [];

  const files = await filesForRun(config, db, { fileIds, maxFiles });
  if (files.length === 0) {
    throw new Error("the corpus is empty; scan /mnt/tank or select files first");
  }

  const tasks: Array<{ file: CorpusFile; pageNo: number }> = [];
  for (const file of files) {
    for (const pageNo of selectPages(file.pages, maxPagesPerFile)) {
      tasks.push({ file, pageNo });
      if (tasks.length >= 30) break;
    }
    if (tasks.length >= 30) break;
  }

  const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
  const order = validation.order
    .map((id) => nodesById.get(id))
    .filter((node): node is PipelineNode => node !== undefined);
  const pages: SimulationPageResult[] = [];
  const nodeRuns = new Map<string, SimulationNodeResult[]>();
  let pageErrors = 0;

  for (const task of tasks) {
    let page: PageMaterialization;
    try {
      page = await materializePage(
        config,
        db,
        task.file,
        task.pageNo,
        dpi,
        referenceMode,
      );
    } catch (error) {
      pageErrors += 1;
      const message = error instanceof Error ? error.message : String(error);
      pages.push({
        pageId: 0,
        fileId: task.file.id,
        relPath: task.file.relPath,
        pageNo: task.pageNo,
        pageClass: "error",
        reference: { source: null, chars: 0, confidence: null, textPreview: null },
        nodes: {
          source: {
            nodeId: "source",
            type: "source",
            label: source.data.label ?? "Source",
            status: "error",
            latencyMs: 0,
            chars: 0,
            error: message,
          },
        },
        final: null,
      });
      continue;
    }

    const execution: PageExecution = {
      page,
      reference: {
        text: page.refText,
        source: page.refSource,
        confidence: page.refConfidence,
      },
      candidates: new Map(),
      scores: new Map(),
      nodeResults: {},
      final: null,
    };
    const engineCandidates = (): SimCandidate[] =>
      [...execution.candidates.values()].filter(
        (candidate) => candidate.error === null,
      );

    const ensureReference = (): void => {
      if (execution.reference.text !== null) return;
      if (referenceMode !== "auto" && referenceMode !== "consensus") return;
      const consensus = consensusReference(
        engineCandidates().map((candidate) => ({
          engine: candidate.engine,
          text: candidate.text,
        })),
        config.consensusMinEngines,
      );
      if (consensus && consensus.support >= config.consensusThreshold) {
        execution.reference = {
          text: consensus.text,
          source: "consensus",
          confidence: consensus.support,
        };
      } else {
        execution.reference = {
          text: null,
          source: consensus ? "consensus-below-threshold" : "none",
          confidence: consensus?.support ?? null,
        };
      }
    };

    const metricsFor = (candidate: SimCandidate): OcrMetrics | null => {
      if (candidate.error !== null) return null;
      return computeMetrics({
        text: candidate.text,
        reference: execution.reference.text,
        referenceSource: execution.reference.source,
        latencyMs: candidate.latencyMs,
        costPerHour: 0,
      });
    };

    for (const node of order) {
      const started = performanceSafe();
      const base = {
        nodeId: node.id,
        type: node.type,
        label: node.data.label ?? node.type,
      };
      try {
        if (node.type === "source") {
          execution.nodeResults[node.id] = {
            ...base,
            status: "ok",
            latencyMs: 0,
            chars: 0,
            textPreview: `${task.file.relPath} · page ${task.pageNo}`,
            error: null,
            meta: {
              imagePath: page.imagePath,
              width: page.width,
              height: page.height,
              pageClass: page.pageClass,
            },
          };
          continue;
        }

        if (node.type === "reference") {
          const reference = execution.reference;
          execution.nodeResults[node.id] = {
            ...base,
            status:
              reference.text === null
                ? "empty"
                : reference.source === "consensus"
                  ? "ok"
                  : "ok",
            latencyMs: performanceSafe() - started,
            chars: reference.text?.length ?? 0,
            textPreview: reference.text ? preview(reference.text) : null,
            error: null,
            meta: {
              source: reference.source,
              confidence: reference.confidence,
              note:
                reference.source === "consensus"
                  ? "consensus is agreement, not ground truth"
                  : undefined,
            },
          };
          continue;
        }

        if (node.type === "engine") {
          const engineId = node.data.engineId ?? "";
          const cfg = engineById(config, engineId);
          const engine = registry.get(engineId);
          if (!cfg || !engine) throw new Error(`unknown engine ${engineId}`);
          const available = await registry.availability(engineId);
          if (!available.available) throw new Error(`engine unavailable: ${available.detail}`);
          const output = await engine.run(
            {
              imagePath: page.imagePath ?? "",
              pageNo: page.pageNo,
              filePath: page.imagePath ?? "",
            },
            { config, timeoutMs: cfg.timeoutMs ?? config.defaultTimeoutMs },
          );
          let text = clampText(output.text ?? "", config.maxTextChars);
          let error: string | null = null;
          const meta = { ...(output.meta ?? {}) };
          if (config.sensitiveFilter && looksSensitive(text)) {
            text = "";
            error = "output withheld by OCR_LAB_SENSITIVE_FILTER";
            meta.filtered = true;
          }
          const latencyMs = performanceSafe() - started;
          const candidate: SimCandidate = {
            nodeId: node.id,
            engine: engineId,
            text,
            latencyMs,
            score: null,
            scoreLatencyMs: 0,
            error,
            meta,
            metrics: null,
          };
          execution.candidates.set(node.id, candidate);
          execution.nodeResults[node.id] = {
            ...base,
            status: error ? "error" : text.trim() ? "ok" : "empty",
            latencyMs,
            chars: text.length,
            textPreview: preview(text),
            error,
            meta,
          };
          continue;
        }

        if (node.type === "scorer") {
          const scorerId = node.data.scorerId ?? "";
          const cfg = engineById(config, scorerId);
          if (!cfg || !cfg.scorer || cfg.kind !== "openai") {
            throw new Error(`scorer ${scorerId || "(none)"} is not an OpenAI-compatible scorer`);
          }
          const engine = registry.get(scorerId);
          if (!(engine instanceof OpenAIEngine)) {
            throw new Error(`scorer ${scorerId} is not available as an OpenAI-compatible engine`);
          }
          const scorer = new JevScorer(engine, scorerId);
          const available = await registry.availability(scorerId);
          if (!available.available) throw new Error(`scorer unavailable: ${available.detail}`);
          const candidates = combineCandidates(graph, node.id, execution.candidates, true);
          const scores: Record<string, number | null> = {};
          let scorerLatency = 0;
          for (const candidate of candidates) {
            if (candidate.error !== null || candidate.text.trim().length === 0) continue;
            const scoreStarted = performanceSafe();
            const result = await scorer.score(
              {
                imagePath: page.imagePath ?? "",
                pageNo: page.pageNo,
                filePath: page.imagePath ?? "",
              },
              candidate.text,
              { config, timeoutMs: cfg.timeoutMs ?? config.defaultTimeoutMs },
            );
            const latency = performanceSafe() - scoreStarted;
            scorerLatency += latency;
            candidate.score = result.score;
            candidate.scoreLatencyMs = latency;
            scores[candidate.engine] = result.score;
            if (result.error) scores[`${candidate.engine}:error`] = null;
          }
          execution.scores.set(node.id, scores);
          execution.nodeResults[node.id] = {
            ...base,
            status: Object.values(scores).some((value) => value !== null) ? "ok" : "error",
            latencyMs: scorerLatency,
            chars: 0,
            error:
              Object.values(scores).some((value) => value !== null)
                ? null
                : "no candidate received a score",
            meta: { scores },
          };
          continue;
        }

        if (node.type === "combine") {
          ensureReference();
          for (const candidate of execution.candidates.values()) {
            candidate.metrics = metricsFor(candidate);
          }
          const strategy = (node.data.strategy ?? "consensus") as StrategyId;
          const candidates = combineCandidates(graph, node.id, execution.candidates);
          let selected: SimCandidate | null = null;
          let text = "";
          let error: string | null = null;
          let meta: Record<string, unknown> = {};
          let latencyMs = 0;

          if (strategy === "best-jev") {
            const scored = candidates
              .filter((candidate) => candidate.error === null && candidate.score !== null)
              .sort(
                (a, b) =>
                  (b.score ?? -1) - (a.score ?? -1) ||
                  a.latencyMs - b.latencyMs,
              );
            selected = scored[0] ?? null;
            if (selected) {
              text = selected.text;
              latencyMs =
                selected.latencyMs +
                scored.reduce((total, candidate) => total + candidate.scoreLatencyMs, 0);
              meta = {
                selectedEngine: selected.engine,
                selectedScore: selected.score,
                scores: Object.fromEntries(
                  scored.map((candidate) => [candidate.engine, candidate.score]),
                ),
              };
            } else {
              error = "best-jev needs a scored candidate; connect and enable a scorer";
            }
          } else if (strategy === "consensus") {
            const minEngines = Math.max(node.data.minEngines ?? config.consensusMinEngines, 2);
            const consensus = consensusReference(
              candidates
                .filter((candidate) => candidate.error === null)
                .map((candidate) => ({ engine: candidate.engine, text: candidate.text })),
              minEngines,
            );
            if (consensus) {
              selected = candidates.find((candidate) => candidate.engine === consensus.engine) ?? null;
              text = consensus.text;
              latencyMs = candidates.reduce(
                (total, candidate) => total + candidate.latencyMs,
                0,
              );
              meta = {
                selectedEngine: consensus.engine,
                support: consensus.support,
                minEngines,
                contaminated: execution.reference.source === "consensus",
              };
              if (consensus.support < config.consensusThreshold) {
                error = `consensus agreement ${consensus.support.toFixed(3)} is below ${config.consensusThreshold}`;
              }
            } else {
              error = `consensus needs at least ${minEngines} non-empty results`;
            }
          } else if (strategy === "cascade") {
            const threshold = node.data.threshold ?? config.cascadeThreshold;
            const cascade = candidates
              .filter((candidate) => candidate.error === null)
              .slice()
              .sort((a, b) => {
                const nodeA = nodesById.get(a.nodeId);
                const nodeB = nodesById.get(b.nodeId);
                return (nodeA?.position.y ?? 0) - (nodeB?.position.y ?? 0);
              });
            const steps: Array<{ engine: string; score: number | null }> = [];
            let selectedScored: SimCandidate | null = null;
            for (const candidate of cascade) {
              steps.push({ engine: candidate.engine, score: candidate.score });
              latencyMs += candidate.latencyMs + candidate.scoreLatencyMs;
              if (candidate.score !== null) {
                selectedScored = candidate;
                if (candidate.score >= threshold) break;
              }
            }
            selected = selectedScored;
            if (selected) {
              text = selected.text;
              meta = {
                selectedEngine: selected.engine,
                threshold,
                steps,
              };
            } else {
              error = "cascade needs at least one Jev-scored candidate";
            }
          } else if (strategy === "digital-first") {
            const result = chooseDigitalFirst(page, candidates, execution.reference, "digital-first");
            selected = result.selected;
            text = result.text;
            error = result.error;
            meta = result.meta;
            latencyMs = selected ? selected.latencyMs : 0;
          } else if (strategy === "oracle") {
            if (execution.reference.text === null) {
              error = "oracle needs a reference";
            } else {
              const scored = candidates
                .filter(
                  (candidate) =>
                    candidate.error === null &&
                    candidate.metrics?.cer !== null &&
                    candidate.metrics?.cer !== undefined,
                )
                .sort(
                  (a, b) => (a.metrics?.cer ?? 1) - (b.metrics?.cer ?? 1),
                );
              selected = scored[0] ?? null;
              if (selected) {
                text = selected.text;
                latencyMs = candidates.reduce(
                  (total, candidate) => total + candidate.latencyMs,
                  0,
                );
                meta = {
                  selectedEngine: selected.engine,
                  oracle: true,
                  contaminated: true,
                };
              } else {
                error = "oracle has no candidate with an independent reference";
              }
            }
          } else {
            error = `unknown strategy ${strategy}`;
          }

          if (error === null && text.trim().length > 0) {
            const candidate: SimCandidate = selected
              ? {
                  ...selected,
                  nodeId: node.id,
                  latencyMs,
                  meta: { ...selected.meta, ...meta },
                  metrics: null,
                }
              : {
                  nodeId: node.id,
                  engine:
                    typeof meta.selectedEngine === "string"
                      ? meta.selectedEngine
                      : "digital-first",
                  text,
                  latencyMs,
                  score: null,
                  scoreLatencyMs: 0,
                  error: null,
                  meta,
                  metrics: null,
                };
            execution.candidates.set(node.id, candidate);
          }
          const metrics =
            error === null && execution.reference.text !== null
              ? computeMetrics({
                  text,
                  reference: execution.reference.text,
                  referenceSource: execution.reference.source,
                  latencyMs,
                  costPerHour: 0,
                })
              : null;
          if (
            (strategy === "oracle" || meta.contaminated === true) &&
            metrics !== null
          ) {
            meta = { ...meta, contaminated: true };
          }
          execution.nodeResults[node.id] = {
            ...base,
            status: error ? "error" : text.trim() ? "ok" : "empty",
            latencyMs,
            chars: text.length,
            textPreview: preview(text),
            error,
            selectedEngine:
              typeof meta.selectedEngine === "string" ? meta.selectedEngine : undefined,
            metrics,
            meta,
          };
          continue;
        }

        if (node.type === "output") {
          ensureReference();
          for (const candidate of execution.candidates.values()) {
            if (candidate.metrics === null) candidate.metrics = metricsFor(candidate);
          }
          const incoming = combineCandidates(graph, node.id, execution.candidates, false);
          const best = incoming
            .filter((candidate) => candidate.error === null)
            .sort((a, b) => {
              const qa = a.metrics?.qualityScore ?? a.score ?? -1;
              const qb = b.metrics?.qualityScore ?? b.score ?? -1;
              return qb - qa;
            })[0];
          if (best) {
            execution.final = {
              nodeId: best.nodeId,
              text: best.text,
              chars: best.text.length,
              metrics: best.metrics,
            };
          }
          execution.nodeResults[node.id] = {
            ...base,
            status: best ? "ok" : "empty",
            latencyMs: 0,
            chars: best?.text.length ?? 0,
            text: best?.text,
            textPreview: best ? preview(best.text) : null,
            metrics: best?.metrics ?? null,
            selectedEngine: best?.engine,
            error: best ? null : "no candidate reached the output",
            meta: best ? { selectedNode: best.nodeId, selectedEngine: best.engine } : {},
          };
          continue;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        execution.nodeResults[node.id] = {
          ...base,
          status: "error",
          latencyMs: performanceSafe() - started,
          chars: 0,
          error: message,
        };
      }
    }

    // Apply final metrics to every candidate that was not scored by a combine.
    for (const candidate of execution.candidates.values()) {
      if (candidate.metrics === null) candidate.metrics = metricsFor(candidate);
      const nodeResult = execution.nodeResults[candidate.nodeId];
      if (nodeResult && nodeResult.metrics === undefined) {
        nodeResult.metrics = candidate.metrics;
      }
    }

    // Refresh the reference node after a consensus was resolved downstream.
    if (referenceNode) {
      const nodeResult = execution.nodeResults[referenceNode.id];
      if (nodeResult && nodeResult.status === "empty" && execution.reference.text) {
        nodeResult.status = "ok";
        nodeResult.chars = execution.reference.text.length;
        nodeResult.textPreview = preview(execution.reference.text);
        nodeResult.meta = {
          ...(nodeResult.meta ?? {}),
          source: execution.reference.source,
          confidence: execution.reference.confidence,
        };
      }
    }

    const pageResult: SimulationPageResult = {
      pageId: page.pageId,
      fileId: task.file.id,
      relPath: task.file.relPath,
      pageNo: task.pageNo,
      pageClass: page.pageClass,
      reference: {
        source: execution.reference.source,
        chars: execution.reference.text?.length ?? 0,
        confidence: execution.reference.confidence,
        textPreview: execution.reference.text ? preview(execution.reference.text) : null,
      },
      nodes: execution.nodeResults,
      final: execution.final,
    };
    pages.push(pageResult);
    for (const node of graph.nodes) {
      const result = execution.nodeResults[node.id];
      if (!result) continue;
      const list = nodeRuns.get(node.id) ?? [];
      list.push(result);
      nodeRuns.set(node.id, list);
    }
  }

  const nodeSummaries: SimulationNodeSummary[] = [];
  for (const node of graph.nodes) {
    const runs = nodeRuns.get(node.id) ?? [];
    if (runs.length === 0) continue;
    const measured = runs.filter((run) => run.status !== "error");
    const qualityRuns = runs.filter((run) => {
      if (run.meta?.contaminated === true) return false;
      return (
        run.metrics?.referenceSource === "sidecar" ||
        run.metrics?.referenceSource === "pdf-text-layer"
      );
    });
    nodeSummaries.push({
      nodeId: node.id,
      type: node.type,
      label: node.data.label ?? node.type,
      runs: runs.length,
      errors: runs.filter((run) => run.status === "error").length,
      empty: runs.filter((run) => run.status === "empty").length,
      meanLatencyMs: mean(measured.map((run) => run.latencyMs)),
      meanQuality: mean(
        qualityRuns
          .map((run) => run.metrics?.qualityScore)
          .filter((value): value is number => value !== null && value !== undefined),
      ),
      meanCer: mean(
        qualityRuns
          .map((run) => run.metrics?.cer)
          .filter((value): value is number => value !== null && value !== undefined),
      ),
      meanChars: mean(runs.map((run) => run.chars)),
      selected: runs.filter((run) => run.selectedEngine !== undefined).length,
    });
  }

  const finalResults = pages.map((page) => page.final).filter(Boolean);
  const finalMetrics = finalResults
    .map((result) => result?.metrics)
    .filter((metrics): metrics is OcrMetrics => metrics !== null && metrics !== undefined);
  const referencePages = pages.filter(
    (page) =>
      page.reference.source !== null &&
      page.reference.source !== "none" &&
      page.reference.source !== "consensus-below-threshold",
  );
  const independentPages = pages.filter(
    (page) =>
      page.reference.source === "sidecar" ||
      page.reference.source === "pdf-text-layer",
  );
  const byClass = new Map<
    string,
    Array<{ quality: number | null; latency: number | null }>
  >();
  for (const page of pages) {
    const list = byClass.get(page.pageClass) ?? [];
    list.push({
      quality: page.final?.metrics?.qualityScore ?? null,
      latency: page.final?.metrics?.latencyMs ?? null,
    });
    byClass.set(page.pageClass, list);
  }

  const summary: SimulationSummary = {
    pages: pages.length,
    files: new Set(pages.map((page) => page.fileId)).size,
    nodes: nodeSummaries,
    errors:
      pageErrors +
      nodeSummaries.reduce((total, node) => total + node.errors, 0),
    totalLatencyMs: nodeSummaries.reduce(
      (total, node) => total + (node.meanLatencyMs ?? 0) * node.runs,
      0,
    ),
    meanQuality: mean(
      finalMetrics
        .map((metrics) => metrics.qualityScore)
        .filter((value): value is number => value !== null),
    ),
    meanCer: mean(
      finalMetrics
        .map((metrics) => metrics.cer)
        .filter((value): value is number => value !== null),
    ),
    referenceCoverage: pages.length === 0 ? 0 : referencePages.length / pages.length,
    independentReferenceCoverage:
      pages.length === 0 ? 0 : independentPages.length / pages.length,
    finalCoverage: pages.length === 0 ? 0 : finalResults.length / pages.length,
    byPageClass: [...byClass.entries()].map(([pageClass, items]) => ({
      pageClass,
      pages: items.length,
      meanQuality: mean(
        items
          .map((item) => item.quality)
          .filter((value): value is number => value !== null),
      ),
      meanLatencyMs: mean(
        items
          .map((item) => item.latency)
          .filter((value): value is number => value !== null),
      ),
    })),
  };

  return {
    pipelineId,
    config: {
      ...options,
      referenceMode,
      dpi,
      maxFiles,
      maxPagesPerFile,
    },
    summary,
    pages,
    validation,
  };
}

export function evaluatePipelineTests(
  tests: PipelineTestRecord[],
  result: SimulationResult,
): PipelineTestResult[] {
  return tests.map((test) => {
    const checks = test.assertions.map((assertion) => {
      const actual = assertionActual(assertion, result);
      const passed = assertionPassed(assertion, actual);
      return {
        assertion,
        passed,
        actual,
        message: assertionMessage(assertion, actual, passed),
      };
    });
    return {
      testId: test.id,
      name: test.name,
      passed: checks.every((check) => check.passed),
      checks,
    };
  });
}

function nodeSummary(result: SimulationResult, nodeId?: string) {
  if (!nodeId) return undefined;
  return result.summary.nodes.find((node) => node.nodeId === nodeId);
}

function assertionActual(
  assertion: import("./types").PipelineAssertion,
  result: SimulationResult,
): unknown {
  switch (assertion.type) {
    case "noErrors":
      return result.summary.errors;
    case "minPages":
      return result.summary.pages;
    case "minMeanQuality":
      return result.summary.meanQuality;
    case "maxMeanCer":
      return result.summary.meanCer;
    case "maxMeanLatencyMs":
      return result.summary.totalLatencyMs / Math.max(1, result.summary.pages);
    case "minReferenceCoverage":
      return result.summary.referenceCoverage;
    case "minIndependentReferenceCoverage":
      return result.summary.independentReferenceCoverage;
    case "minFinalCoverage":
      return result.summary.finalCoverage;
    case "nodeSucceeded":
      return nodeSummary(result, assertion.nodeId)?.errors ?? null;
    case "nodeMeanQualityAtLeast":
      return nodeSummary(result, assertion.nodeId)?.meanQuality ?? null;
    case "outputExists":
      return result.pages.filter((page) => page.final !== null).length;
    case "minChars":
      return result.pages.reduce(
        (total, page) => total + (page.final?.chars ?? 0),
        0,
      );
    default:
      return null;
  }
}

function assertionPassed(
  assertion: import("./types").PipelineAssertion,
  actual: unknown,
): boolean {
  switch (assertion.type) {
    case "noErrors":
      return actual === 0;
    case "minPages":
      return typeof actual === "number" && actual >= Number(assertion.value ?? 1);
    case "minMeanQuality":
      return typeof actual === "number" && actual >= Number(assertion.value ?? 0.8);
    case "maxMeanCer":
      return typeof actual === "number" && actual <= Number(assertion.value ?? 0.2);
    case "maxMeanLatencyMs":
      return typeof actual === "number" && actual <= Number(assertion.value ?? 5000);
    case "minReferenceCoverage":
      return typeof actual === "number" && actual >= Number(assertion.value ?? 0.5);
    case "minIndependentReferenceCoverage":
      return typeof actual === "number" && actual >= Number(assertion.value ?? 0.5);
    case "minFinalCoverage":
      return typeof actual === "number" && actual >= Number(assertion.value ?? 1);
    case "nodeSucceeded":
      return actual === 0;
    case "nodeMeanQualityAtLeast":
      return typeof actual === "number" && actual >= Number(assertion.value ?? 0.8);
    case "outputExists":
      return typeof actual === "number" && actual >= Number(assertion.value ?? 1);
    case "minChars":
      return typeof actual === "number" && actual >= Number(assertion.value ?? 100);
    default:
      return false;
  }
}

function assertionMessage(
  assertion: import("./types").PipelineAssertion,
  actual: unknown,
  passed: boolean,
): string {
  if (passed) return "ok";
  const value = assertion.value ?? "(none)";
  switch (assertion.type) {
    case "noErrors":
      return `expected no node errors, found ${String(actual)}`;
    case "minPages":
      return `expected at least ${String(value)} pages, found ${String(actual)}`;
    case "minMeanQuality":
      return `expected mean quality ≥ ${String(value)}, found ${String(actual)}`;
    case "maxMeanCer":
      return `expected mean CER ≤ ${String(value)}, found ${String(actual)}`;
    case "maxMeanLatencyMs":
      return `expected mean latency ≤ ${String(value)} ms, found ${String(actual)}`;
    case "minReferenceCoverage":
      return `expected reference coverage ≥ ${String(value)}, found ${String(actual)}`;
    case "minIndependentReferenceCoverage":
      return `expected independent reference coverage ≥ ${String(value)}, found ${String(actual)}`;
    case "minFinalCoverage":
      return `expected final output coverage ≥ ${String(value)}, found ${String(actual)}`;
    case "nodeSucceeded":
      return `expected node ${String(assertion.nodeId)} to have no errors, found ${String(actual)}`;
    case "nodeMeanQualityAtLeast":
      return `expected node ${String(assertion.nodeId)} quality ≥ ${String(value)}, found ${String(actual)}`;
    case "outputExists":
      return `expected at least ${String(value)} pages with output, found ${String(actual)}`;
    case "minChars":
      return `expected at least ${String(value)} output chars, found ${String(actual)}`;
    default:
      return "unknown assertion";
  }
}

export function simulationTimestamp(): string {
  return nowIso();
}
