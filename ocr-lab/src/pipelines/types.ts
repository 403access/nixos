import type { ReferenceMode, StrategyId } from "../types";

export type PipelineNodeType =
  | "source"
  | "reference"
  | "engine"
  | "scorer"
  | "combine"
  | "output";

export interface PipelineNodeData {
  [key: string]: unknown;
  label?: string;
  /** Source */
  maxFiles?: number;
  maxPagesPerFile?: number;
  dpi?: number;
  fileIds?: number[];
  /** Reference */
  referenceMode?: ReferenceMode;
  /** Engine */
  engineId?: string;
  /** Scorer */
  scorerId?: string;
  /** Combine */
  strategy?: StrategyId;
  threshold?: number;
  minEngines?: number;
  /** Free text shown on the node / inspector. */
  notes?: string;
  /** Transient simulation decoration, never persisted. */
  sim?: {
    status?: "ok" | "error" | "empty";
    meanQuality?: number | null;
    meanLatencyMs?: number | null;
    errors?: number;
    selected?: number;
  };
}

export interface PipelineNode {
  id: string;
  type: PipelineNodeType;
  position: { x: number; y: number };
  data: PipelineNodeData;
}

export interface PipelineEdge {
  id: string;
  source: string;
  target: string;
  animated?: boolean;
}

export interface PipelineGraph {
  nodes: PipelineNode[];
  edges: PipelineEdge[];
  notes?: string;
}

export interface PipelineRecord {
  id: number;
  name: string;
  description: string;
  graph: PipelineGraph;
  version: number;
  parentId: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface PipelineValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
  order: string[];
}

export interface SimulationOptions {
  fileIds?: number[];
  maxFiles?: number;
  maxPagesPerFile?: number;
  dpi?: number;
  referenceMode?: ReferenceMode;
}

export interface SimulationNodeResult {
  nodeId: string;
  type: PipelineNodeType;
  label: string;
  status: "ok" | "empty" | "error";
  latencyMs: number;
  chars: number;
  text?: string | null;
  textPreview?: string | null;
  error: string | null;
  selectedEngine?: string;
  score?: number | null;
  metrics?: import("../types").OcrMetrics | null;
  meta?: Record<string, unknown>;
}

export interface SimulationPageResult {
  pageId: number;
  fileId: number;
  relPath: string;
  pageNo: number;
  pageClass: string;
  reference: {
    source: string | null;
    chars: number;
    confidence: number | null;
    textPreview: string | null;
  };
  nodes: Record<string, SimulationNodeResult>;
  final: {
    nodeId: string;
    text: string;
    chars: number;
    metrics: import("../types").OcrMetrics | null;
  } | null;
}

export interface SimulationNodeSummary {
  nodeId: string;
  type: PipelineNodeType;
  label: string;
  runs: number;
  errors: number;
  empty: number;
  meanLatencyMs: number | null;
  meanQuality: number | null;
  meanCer: number | null;
  meanChars: number | null;
  selected: number;
}

export interface SimulationSummary {
  pages: number;
  files: number;
  nodes: SimulationNodeSummary[];
  errors: number;
  totalLatencyMs: number;
  meanQuality: number | null;
  meanCer: number | null;
  referenceCoverage: number;
  independentReferenceCoverage: number;
  finalCoverage: number;
  byPageClass: Array<{
    pageClass: string;
    pages: number;
    meanQuality: number | null;
    meanLatencyMs: number | null;
  }>;
}

export interface SimulationResult {
  pipelineId: number;
  config: SimulationOptions & {
    referenceMode: ReferenceMode;
    dpi: number;
    maxFiles: number;
    maxPagesPerFile: number;
  };
  summary: SimulationSummary;
  pages: SimulationPageResult[];
  validation: PipelineValidation;
}

export interface PipelineSimulationRecord {
  id: number;
  pipelineId: number;
  status: string;
  config: SimulationOptions;
  summary: SimulationSummary | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export type PipelineAssertionType =
  | "noErrors"
  | "minPages"
  | "minMeanQuality"
  | "maxMeanCer"
  | "maxMeanLatencyMs"
  | "minReferenceCoverage"
  | "minIndependentReferenceCoverage"
  | "minFinalCoverage"
  | "nodeSucceeded"
  | "nodeMeanQualityAtLeast"
  | "outputExists"
  | "minChars";

export interface PipelineAssertion {
  type: PipelineAssertionType;
  value?: number | string | boolean;
  nodeId?: string;
}

export interface PipelineTestRecord {
  id: number;
  pipelineId: number;
  name: string;
  assertions: PipelineAssertion[];
  createdAt: string;
}

export interface PipelineTestResult {
  testId: number;
  name: string;
  passed: boolean;
  checks: Array<{
    assertion: PipelineAssertion;
    passed: boolean;
    actual: unknown;
    message: string;
  }>;
}
