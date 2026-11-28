/**
 * Shared domain types. The dashboard imports these with `import type`, so this
 * file must stay free of Node/Bun-only imports.
 */

export type EngineKind =
  | "tesseract"
  | "openai"
  | "bridge"
  | "command"
  | "unavailable";

export type CpuClass = "native" | "small" | "experimental" | "not-feasible";

export type ReferenceMode =
  | "auto"
  | "sidecar"
  | "pdf-text"
  | "consensus"
  | "none";

export type StrategyId =
  | "best-jev"
  | "consensus"
  | "cascade"
  | "digital-first"
  | "oracle";

export type RunStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface EngineConfig {
  id: string;
  label: string;
  kind: EngineKind;
  enabled: boolean;
  /** CPU feasibility, shown in the dashboard and docs. */
  cpu: CpuClass;
  description: string;
  /** Why an engine cannot run on CPU, or how to enable an experimental one. */
  notes?: string;
  /** OpenAI-compatible base URL, bridge base URL, or command prefix. */
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  prompt?: string;
  maxTokens?: number;
  timeoutMs?: number;
  /** Tesseract language packs. */
  langs?: string;
  /** Cost estimate for local accounting. CPU engines are usually 0. */
  costPerHour?: number;
  /** Command adapter: argv template with `{image}` and `{prompt}`. */
  command?: string[];
  /** Scorer rather than a document parser. */
  scorer?: boolean;
  /** For `unavailable`, a stable machine-readable reason. */
  reason?: string;
}

export interface EngineAvailability {
  id: string;
  available: boolean;
  version?: string;
  detail: string;
  checkedAt: string;
}

export interface PublicEngine extends EngineConfig {
  availability: EngineAvailability;
}

export interface CorpusFile {
  id: number;
  path: string;
  relPath: string;
  ext: string;
  size: number;
  mtime: number;
  pages: number;
  status: string;
  error: string | null;
  scannedAt: string;
}

export interface CorpusPage {
  id: number;
  fileId: number;
  pageNo: number;
  imagePath: string | null;
  width: number | null;
  height: number | null;
  refSource: string | null;
  refConfidence: number | null;
  pageClass: string | null;
  charCount: number | null;
  pdfText: string | null;
}

export interface RunPageRow {
  pageId: number;
  pageNo: number;
  fileId: number;
  filePath: string;
  relPath: string;
  imagePath: string | null;
  width: number | null;
  height: number | null;
  status: string;
  error: string | null;
  refText: string | null;
  pdfText: string | null;
  refSource: string | null;
  refConfidence: number | null;
  pageClass: string | null;
}

export interface RunConfig {
  name: string;
  engineIds: string[];
  strategies: StrategyId[];
  scorerId: string | null;
  referenceMode: ReferenceMode;
  fileIds: number[];
  maxFiles: number;
  maxPagesPerFile: number;
  dpi: number;
  concurrency: number;
  cascadeOrder: string[];
  cascadeThreshold: number;
  consensusMinEngines: number;
  consensusThreshold: number;
  timeoutMs: number;
}

export interface RunRow {
  id: number;
  name: string;
  status: RunStatus;
  config: RunConfig;
  engineIds: string[];
  strategies: StrategyId[];
  totalPages: number;
  processedPages: number;
  failedPages: number;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  error: string | null;
}

export interface OcrMetrics {
  referenceSource: string | null;
  referenceChars: number | null;
  chars: number;
  words: number;
  lines: number;
  cer: number | null;
  wer: number | null;
  charAccuracy: number | null;
  wordAccuracy: number | null;
  exact: boolean | null;
  lineF1: number | null;
  tableCellF1: number | null;
  tableRowF1: number | null;
  lengthRatio: number | null;
  repetition: number;
  empty: boolean;
  latencyMs: number;
  charsPerSecond: number;
  pagesPerMinute: number;
  costUsd: number;
  qualityScore: number | null;
}

export interface ResultRow {
  id: number;
  runId: number;
  pageId: number;
  engine: string;
  kind: "single" | "combo" | "scorer";
  text: string;
  chars: number;
  latencyMs: number;
  error: string | null;
  meta: Record<string, unknown>;
  metrics: OcrMetrics | null;
  createdAt: string;
}

export interface PageResultView {
  pageId: number;
  pageNo: number;
  fileId: number;
  filePath: string;
  relPath: string;
  imagePath: string | null;
  width: number | null;
  height: number | null;
  refText: string | null;
  refSource: string | null;
  refConfidence: number | null;
  pageClass: string | null;
  results: Array<{
    engine: string;
    kind: string;
    text: string;
    chars: number;
    latencyMs: number;
    error: string | null;
    metrics: OcrMetrics | null;
    meta: Record<string, unknown>;
  }>;
  scores: Array<{
    scorer: string;
    target: string;
    score: number | null;
    payload: Record<string, unknown>;
    error: string | null;
  }>;
}

export interface EngineAggregate {
  engine: string;
  kind: string;
  pages: number;
  pagesWithReference: number;
  pagesWithIndependentReference: number;
  errors: number;
  empty: number;
  meanCer: number | null;
  medianCer: number | null;
  meanWer: number | null;
  meanCharAccuracy: number | null;
  ci95CharAccuracy: number | null;
  meanLineF1: number | null;
  meanTableF1: number | null;
  meanQuality: number | null;
  meanLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  pagesPerMinute: number | null;
  charsPerSecond: number | null;
  totalChars: number;
  totalCostUsd: number;
  costPer1kPages: number | null;
  qualityPerSecond: number | null;
  wins: number;
  pareto: boolean;
}

export interface ClassAggregate {
  pageClass: string;
  engine: string;
  pages: number;
  meanCer: number | null;
  meanLatencyMs: number | null;
  meanQuality: number | null;
}

export interface RunDetail {
  run: RunRow;
  aggregates: EngineAggregate[];
  byClass: ClassAggregate[];
  files: number;
  pagesWithReference: number;
  strategySummary: Array<{
    strategy: string;
    pages: number;
    meanQuality: number | null;
    meanLatencyMs: number | null;
    selectedEngines: Record<string, number>;
  }>;
}

export interface LeaderboardRow extends EngineAggregate {
  runs: number;
  lastRunAt: string | null;
}

export interface Stats {
  files: number;
  pages: number;
  indexedBytes: number;
  runs: number;
  completedRuns: number;
  results: number;
  pagesWithReference: number;
  enginesAvailable: number;
  enginesTotal: number;
  lastScanAt: string | null;
  dataDir: string;
  tankRoot: string;
  readOnly: true;
}

export interface CreateRunRequest {
  name?: string;
  engineIds?: string[];
  strategies?: StrategyId[];
  scorerId?: string | null;
  referenceMode?: ReferenceMode;
  fileIds?: number[];
  maxFiles?: number;
  maxPagesPerFile?: number;
  dpi?: number;
  concurrency?: number;
  cascadeOrder?: string[];
  cascadeThreshold?: number;
  consensusMinEngines?: number;
  consensusThreshold?: number;
  timeoutMs?: number;
}

export interface ApiError {
  error: string;
  detail?: string;
}

export interface ScanResult {
  scanned: number;
  added: number;
  updated: number;
  skipped: number;
  removed: number;
  pages: number;
  truncated: boolean;
  durationMs: number;
}
