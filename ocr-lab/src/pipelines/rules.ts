import type { PipelineGraph, PipelineNodeType } from "./types";

export const OUTGOING: Record<PipelineNodeType, PipelineNodeType[]> = {
  source: ["reference", "engine", "combine", "output"],
  reference: ["engine", "combine", "output"],
  engine: ["scorer", "combine", "output"],
  scorer: ["combine", "output"],
  combine: ["output"],
  output: [],
};

export const INCOMING: Record<PipelineNodeType, PipelineNodeType[]> = {
  source: [],
  reference: ["source"],
  engine: ["source", "reference"],
  scorer: ["engine"],
  combine: ["source", "reference", "engine", "scorer", "combine"],
  output: ["source", "reference", "engine", "scorer", "combine"],
};

export function allowedConnection(
  graph: PipelineGraph,
  sourceId: string,
  targetId: string,
): boolean {
  const source = graph.nodes.find((node) => node.id === sourceId);
  const target = graph.nodes.find((node) => node.id === targetId);
  if (!source || !target || source.id === target.id) return false;
  return (OUTGOING[source.type] ?? []).includes(target.type);
}
