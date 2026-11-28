import type { ResultListRow } from "../db";
import type {
  ClassAggregate,
  EngineAggregate,
  OcrMetrics,
  StrategyId,
} from "../types";
import {
  clamp,
  json,
  mean,
  median,
  percentile,
  stdev,
} from "../util";

function metricsOf(row: ResultListRow): OcrMetrics | null {
  return row.metrics ? json<OcrMetrics | null>(row.metrics, null) : null;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function byEngine(rows: ResultListRow[]): Map<string, ResultListRow[]> {
  const groups = new Map<string, ResultListRow[]>();
  for (const row of rows) {
    const list = groups.get(row.engine) ?? [];
    list.push(row);
    groups.set(row.engine, list);
  }
  return groups;
}

function isContaminated(row: ResultListRow): boolean {
  const meta = row.meta ? json<Record<string, unknown>>(row.meta, {}) : {};
  return meta.contaminated === true || meta.oracle === true;
}

function isIndependentReference(metrics: OcrMetrics | null): boolean {
  if (!metrics) return false;
  return (
    metrics.referenceSource !== null &&
    metrics.referenceSource !== "consensus" &&
    metrics.referenceSource !== "consensus-below-threshold" &&
    metrics.referenceSource !== "filtered-sensitive"
  );
}

function winsByEngine(rows: ResultListRow[]): Map<string, number> {
  const byPage = new Map<string, ResultListRow[]>();
  for (const row of rows) {
    if (isContaminated(row)) continue;
    const metrics = metricsOf(row);
    if (metrics?.cer === null || metrics?.cer === undefined) continue;
    if (!isIndependentReference(metrics)) continue;
    const key = `${row.runId}:${row.pageId}`;
    const list = byPage.get(key) ?? [];
    list.push(row);
    byPage.set(key, list);
  }
  const wins = new Map<string, number>();
  for (const list of byPage.values()) {
    const scored = list
      .map((row) => ({ row, metrics: metricsOf(row) }))
      .filter(
        (item): item is { row: ResultListRow; metrics: OcrMetrics } =>
          item.metrics?.cer !== null && item.metrics?.cer !== undefined,
      );
    if (scored.length === 0) continue;
    const best = Math.min(...scored.map((item) => item.metrics.cer ?? 0));
    for (const item of scored) {
      if ((item.metrics.cer ?? 0) <= best + 1e-9) {
        wins.set(item.row.engine, (wins.get(item.row.engine) ?? 0) + 1);
      }
    }
  }
  return wins;
}

function aggregateOne(
  engine: string,
  rows: ResultListRow[],
  wins: number,
  kind: string,
): EngineAggregate {
  const withMetrics = rows.map((row) => ({ row, metrics: metricsOf(row) }));
  const qualityRows = withMetrics.filter(
    (item) =>
      item.row.error === null &&
      !isContaminated(item.row) &&
      isIndependentReference(item.metrics),
  );
  const cerValues = qualityRows
    .map((item) => item.metrics?.cer)
    .filter((value): value is number => value !== null && value !== undefined);
  const werValues = qualityRows
    .map((item) => item.metrics?.wer)
    .filter((value): value is number => value !== null && value !== undefined);
  const accuracyValues = qualityRows
    .map((item) => item.metrics?.charAccuracy)
    .filter((value): value is number => value !== null && value !== undefined);
  const qualityValues = qualityRows
    .map((item) => item.metrics?.qualityScore)
    .filter((value): value is number => value !== null && value !== undefined);
  const lineValues = qualityRows
    .map((item) => item.metrics?.lineF1)
    .filter((value): value is number => value !== null && value !== undefined);
  const tableValues = qualityRows
    .map((item) => item.metrics?.tableCellF1)
    .filter((value): value is number => value !== null && value !== undefined);
  const latencies = withMetrics.map(
    (item) => item.metrics?.latencyMs ?? item.row.latencyMs,
  );
  const totalSeconds = sum(latencies) / 1000;
  const totalChars = sum(withMetrics.map((item) => item.metrics?.chars ?? item.row.chars));
  const totalCost = sum(withMetrics.map((item) => item.metrics?.costUsd ?? 0));
  const successful = withMetrics.filter((item) => item.row.error === null);
  const averageQuality = mean(qualityValues);
  const averageLatency = mean(latencies);
  const accuracyStdev = stdev(accuracyValues);
  const pagesWithReference = withMetrics.filter(
    (item) =>
      item.metrics?.referenceSource !== null &&
      item.metrics?.referenceSource !== undefined,
  ).length;
  const pagesWithIndependentReference = qualityRows.length;
  const errors = rows.filter((row) => row.error !== null).length;
  const empty = withMetrics.filter((item) => item.metrics?.empty === true).length;

  return {
    engine,
    kind,
    pages: rows.length,
    pagesWithReference,
    pagesWithIndependentReference,
    errors,
    empty,
    meanCer: mean(cerValues),
    medianCer: median(cerValues),
    meanWer: mean(werValues),
    meanCharAccuracy: mean(accuracyValues),
    ci95CharAccuracy:
      accuracyStdev === null || accuracyValues.length < 2
        ? null
        : 1.96 * accuracyStdev / Math.sqrt(accuracyValues.length),
    meanLineF1: mean(lineValues),
    meanTableF1: mean(tableValues),
    meanQuality: averageQuality,
    meanLatencyMs: averageLatency,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    pagesPerMinute:
      totalSeconds > 0 ? (successful.length / totalSeconds) * 60 : null,
    charsPerSecond: totalSeconds > 0 ? totalChars / totalSeconds : null,
    totalChars,
    totalCostUsd: totalCost,
    costPer1kPages: rows.length > 0 ? (totalCost / rows.length) * 1000 : null,
    qualityPerSecond:
      averageQuality !== null && averageLatency !== null && averageLatency > 0
        ? averageQuality / (averageLatency / 1000)
        : null,
    wins,
    pareto: false,
  };
}

export function markPareto(aggregates: EngineAggregate[]): void {
  for (const candidate of aggregates) {
    if (candidate.meanQuality === null || candidate.meanLatencyMs === null) {
      candidate.pareto = false;
      continue;
    }
    const dominated = aggregates.some((other) => {
      if (other.engine === candidate.engine) return false;
      if (
        candidate.meanQuality === null ||
        other.meanQuality === null ||
        candidate.meanLatencyMs === null ||
        other.meanLatencyMs === null
      ) {
        return false;
      }
      const betterQuality =
        other.meanQuality >= candidate.meanQuality - 1e-9;
      const betterLatency =
        other.meanLatencyMs <= candidate.meanLatencyMs + 1e-9;
      const strict =
        other.meanQuality > candidate.meanQuality + 1e-9 ||
        other.meanLatencyMs < candidate.meanLatencyMs - 1e-9;
      return betterQuality && betterLatency && strict;
    });
    candidate.pareto = !dominated;
  }
}

export function aggregateRun(
  rows: ResultListRow[],
  runId: number,
): {
  aggregates: EngineAggregate[];
  byClass: ClassAggregate[];
  strategySummary: Array<{
    strategy: string;
    pages: number;
    meanQuality: number | null;
    meanLatencyMs: number | null;
    selectedEngines: Record<string, number>;
  }>;
} {
  const runRows = rows.filter((row) => row.runId === runId);
  const wins = winsByEngine(runRows);
  const groups = byEngine(runRows);
  const aggregates = [...groups.entries()].map(([engine, group]) =>
    aggregateOne(
      engine,
      group,
      wins.get(engine) ?? 0,
      group[0]?.kind ?? "single",
    ),
  );
  markPareto(aggregates);

  const classGroups = new Map<string, ResultListRow[]>();
  for (const row of runRows) {
    if (!row.pageClass) continue;
    const key = `${row.pageClass}\u0000${row.engine}`;
    const list = classGroups.get(key) ?? [];
    list.push(row);
    classGroups.set(key, list);
  }
  const byClass: ClassAggregate[] = [];
  for (const [key, group] of classGroups.entries()) {
    const [pageClass, engine] = key.split("\u0000");
    if (!pageClass || !engine) continue;
    const metrics = group
      .filter((row) => !isContaminated(row))
      .map((row) => metricsOf(row))
      .filter((item): item is OcrMetrics => item !== null && isIndependentReference(item));
    byClass.push({
      pageClass,
      engine,
      pages: group.length,
      meanCer: mean(
        metrics
          .map((item) => item.cer)
          .filter((value): value is number => value !== null),
      ),
      meanLatencyMs: mean(
        metrics.map((item) => item.latencyMs),
      ),
      meanQuality: mean(
        metrics
          .map((item) => item.qualityScore)
          .filter((value): value is number => value !== null),
      ),
    });
  }
  byClass.sort(
    (a, b) => a.pageClass.localeCompare(b.pageClass) || a.engine.localeCompare(b.engine),
  );

  const comboRows = runRows.filter((row) => row.engine.startsWith("combo:"));
  const strategies = new Map<string, ResultListRow[]>();
  for (const row of comboRows) {
    const strategy = row.engine.slice("combo:".length) as StrategyId;
    const list = strategies.get(strategy) ?? [];
    list.push(row);
    strategies.set(strategy, list);
  }
  const strategySummary = [...strategies.entries()].map(([strategy, group]) => {
    const selectedEngines: Record<string, number> = {};
    for (const row of group) {
      const meta = json<Record<string, unknown>>(row.meta, {});
      const selected = meta.selectedEngine;
      if (typeof selected === "string") {
        selectedEngines[selected] = (selectedEngines[selected] ?? 0) + 1;
      }
    }
    const metrics = group
      .filter((row) => !isContaminated(row))
      .map((row) => metricsOf(row))
      .filter((item): item is OcrMetrics => item !== null && isIndependentReference(item));
    return {
      strategy,
      pages: group.length,
      meanQuality: mean(
        metrics
          .map((item) => item.qualityScore)
          .filter((value): value is number => value !== null),
      ),
      meanLatencyMs: mean(metrics.map((item) => item.latencyMs)),
      selectedEngines,
    };
  });
  strategySummary.sort((a, b) => a.strategy.localeCompare(b.strategy));

  return { aggregates, byClass, strategySummary };
}

export function aggregateLeaderboard(
  rows: Array<ResultListRow & { runCreatedAt: string }>,
): Array<
  EngineAggregate & { runs: number; lastRunAt: string | null }
> {
  const groups = byEngine(rows);
  const wins = winsByEngine(rows);
  const result = [...groups.entries()].map(([engine, group]) => {
    const base = aggregateOne(
      engine,
      group,
      wins.get(engine) ?? 0,
      group[0]?.kind ?? "single",
    );
    const runIds = new Set(group.map((row) => row.runId));
    const lastRunAt =
      rows
        .filter((row) => row.engine === engine)
        .map((row) => row.runCreatedAt)
        .sort()
        .at(-1) ?? null;
    return { ...base, runs: runIds.size, lastRunAt };
  });
  markPareto(result);
  return result.sort((a, b) => {
    const aq = a.meanQuality ?? -1;
    const bq = b.meanQuality ?? -1;
    if (Math.abs(aq - bq) > 1e-9) return bq - aq;
    return (a.meanLatencyMs ?? Number.POSITIVE_INFINITY) -
      (b.meanLatencyMs ?? Number.POSITIVE_INFINITY);
  });
}

export function normalizeQuality(value: number | null): number | null {
  return value === null ? null : clamp(value);
}
