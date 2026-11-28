import type { AppConfig } from "../config";
import type {
  CreateRunRequest,
  ReferenceMode,
  RunConfig,
  StrategyId,
} from "../types";

export const STRATEGIES: StrategyId[] = [
  "best-jev",
  "consensus",
  "cascade",
  "digital-first",
  "oracle",
];

const REFERENCE_MODES: ReferenceMode[] = [
  "auto",
  "sidecar",
  "pdf-text",
  "consensus",
  "none",
];

function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function clampFloat(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

export function normalizeRunRequest(
  config: AppConfig,
  request: CreateRunRequest,
): RunConfig {
  const requestedEngines = Array.isArray(request.engineIds)
    ? unique(request.engineIds.filter((id): id is string => typeof id === "string"))
    : [];
  const known = new Map(config.engines.map((engine) => [engine.id, engine]));
  for (const id of requestedEngines) {
    if (!known.has(id)) throw new Error(`unknown engine: ${id}`);
  }

  let scorerId: string | null = request.scorerId ?? null;
  let engineIds = requestedEngines.filter((id) => {
    const engine = known.get(id);
    if (engine?.scorer && !scorerId) {
      scorerId = id;
      return false;
    }
    return !engine?.scorer;
  });

  if (engineIds.length === 0) {
    engineIds = config.engines
      .filter((engine) => engine.enabled && !engine.scorer && engine.kind !== "unavailable")
      .map((engine) => engine.id);
  }
  if (engineIds.length === 0) engineIds = ["tesseract"];

  if (!scorerId) {
    scorerId =
      config.engines.find(
        (engine) => engine.enabled && engine.scorer && engine.kind !== "unavailable",
      )?.id ?? null;
  }
  if (scorerId) {
    const scorer = known.get(scorerId);
    if (!scorer) throw new Error(`unknown scorer: ${scorerId}`);
    if (!scorer.scorer) throw new Error(`${scorerId} is not a scorer engine`);
    if (!scorer.enabled) {
      throw new Error(`scorer ${scorerId} is disabled; enable it in the engine config`);
    }
  }

  const strategies = Array.isArray(request.strategies)
    ? unique(
        request.strategies.filter((item): item is StrategyId =>
          STRATEGIES.includes(item),
        ),
      )
    : (["best-jev", "consensus", "cascade", "digital-first"] as StrategyId[]);

  const referenceMode = REFERENCE_MODES.includes(
    request.referenceMode as ReferenceMode,
  )
    ? (request.referenceMode as ReferenceMode)
    : config.defaultReferenceMode;

  const fileIds = Array.isArray(request.fileIds)
    ? unique(
        request.fileIds
          .map((id) => (typeof id === "number" ? Math.trunc(id) : Number(id)))
          .filter((id) => Number.isFinite(id) && id > 0),
      ).slice(0, 500)
    : [];

  const cascadeOrderRaw = Array.isArray(request.cascadeOrder)
    ? request.cascadeOrder.filter((id): id is string => typeof id === "string")
    : [];
  const cascadeOrder = unique([
    ...cascadeOrderRaw.filter((id) => engineIds.includes(id)),
    ...engineIds,
  ]);

  const name =
    typeof request.name === "string" && request.name.trim().length > 0
      ? request.name.trim().slice(0, 120)
      : `CPU run ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;

  return {
    name,
    engineIds,
    strategies: strategies.length > 0 ? strategies : ["consensus"],
    scorerId,
    referenceMode,
    fileIds,
    maxFiles: clampInt(request.maxFiles, 20, 1, 500),
    maxPagesPerFile: clampInt(request.maxPagesPerFile, config.defaultMaxPagesPerFile, 1, 50),
    dpi: clampInt(request.dpi, config.defaultDpi, 72, 600),
    concurrency: clampInt(request.concurrency, config.defaultConcurrency, 1, 8),
    cascadeOrder,
    cascadeThreshold: clampFloat(
      request.cascadeThreshold,
      config.cascadeThreshold,
      0,
      1,
    ),
    consensusMinEngines: clampInt(
      request.consensusMinEngines,
      config.consensusMinEngines,
      2,
      10,
    ),
    consensusThreshold: clampFloat(
      request.consensusThreshold,
      config.consensusThreshold,
      0,
      1,
    ),
    timeoutMs: clampInt(request.timeoutMs, config.defaultTimeoutMs, 10_000, 3_600_000),
  };
}
