import type { AppConfig } from "../config";
import { engineById } from "../config";
import type { StrategyId } from "../types";
import type {
  PipelineEdge,
  PipelineGraph,
  PipelineNode,
  PipelineNodeType,
  PipelineValidation,
} from "./types";
import { INCOMING, OUTGOING } from "./rules";

const STRATEGIES: StrategyId[] = [
  "best-jev",
  "consensus",
  "cascade",
  "digital-first",
  "oracle",
];

const NODE_TYPES: PipelineNodeType[] = [
  "source",
  "reference",
  "engine",
  "scorer",
  "combine",
  "output",
];

function byId(nodes: PipelineNode[]): Map<string, PipelineNode> {
  return new Map(nodes.map((node) => [node.id, node]));
}

function incomingEdges(graph: PipelineGraph, id: string): PipelineEdge[] {
  return graph.edges.filter((edge) => edge.target === id);
}

function outgoingEdges(graph: PipelineGraph, id: string): PipelineEdge[] {
  return graph.edges.filter((edge) => edge.source === id);
}

function ancestors(
  graph: PipelineGraph,
  id: string,
  nodes: Map<string, PipelineNode>,
): PipelineNode[] {
  const seen = new Set<string>();
  const stack = incomingEdges(graph, id).map((edge) => edge.source);
  const result: PipelineNode[] = [];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    const node = nodes.get(current);
    if (node) result.push(node);
    for (const edge of incomingEdges(graph, current)) stack.push(edge.source);
  }
  return result;
}

function topoOrder(
  graph: PipelineGraph,
  nodes: Map<string, PipelineNode>,
): { order: PipelineNode[]; cycle: boolean } {
  const indegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const node of graph.nodes) {
    indegree.set(node.id, 0);
    outgoing.set(node.id, []);
  }
  for (const edge of graph.edges) {
    if (!nodes.has(edge.source) || !nodes.has(edge.target)) continue;
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
    outgoing.get(edge.source)?.push(edge.target);
  }
  const queue = [...indegree.entries()]
    .filter(([, count]) => count === 0)
    .map(([id]) => id);
  const order: PipelineNode[] = [];
  while (queue.length > 0) {
    const id = queue.shift();
    if (!id) continue;
    const node = nodes.get(id);
    if (node) order.push(node);
    for (const target of outgoing.get(id) ?? []) {
      const next = (indegree.get(target) ?? 1) - 1;
      indegree.set(target, next);
      if (next === 0) queue.push(target);
    }
  }
  return {
    order,
    cycle: order.length !== graph.nodes.length,
  };
}

export function validatePipeline(
  config: AppConfig,
  graph: PipelineGraph,
): PipelineValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const nodes = byId(graph.nodes);
  if (graph.nodes.length === 0) errors.push("The pipeline has no nodes.");
  if (graph.edges.length === 0) errors.push("The pipeline has no edges.");

  for (const node of graph.nodes) {
    if (!NODE_TYPES.includes(node.type)) {
      errors.push(`Node ${node.id}: unknown type ${String(node.type)}.`);
    }
    if (typeof node.position?.x !== "number" || typeof node.position?.y !== "number") {
      errors.push(`Node ${node.id}: missing canvas position.`);
    }
  }

  const sourceNodes = graph.nodes.filter((node) => node.type === "source");
  const outputNodes = graph.nodes.filter((node) => node.type === "output");
  const engineNodes = graph.nodes.filter((node) => node.type === "engine");
  if (sourceNodes.length !== 1) {
    errors.push(`Expected exactly one source node, found ${sourceNodes.length}.`);
  }
  if (outputNodes.length === 0) errors.push("Expected at least one output node.");
  if (engineNodes.length === 0) errors.push("Expected at least one engine node.");

  const seenEdges = new Set<string>();
  for (const edge of graph.edges) {
    const source = nodes.get(edge.source);
    const target = nodes.get(edge.target);
    if (!source) {
      errors.push(`Edge ${edge.id}: source ${edge.source} does not exist.`);
      continue;
    }
    if (!target) {
      errors.push(`Edge ${edge.id}: target ${edge.target} does not exist.`);
      continue;
    }
    if (source.id === target.id) errors.push(`Edge ${edge.id}: a node cannot connect to itself.`);
    const key = `${edge.source}->${edge.target}`;
    if (seenEdges.has(key)) warnings.push(`Duplicate edge ${key}.`);
    seenEdges.add(key);
    if (!(OUTGOING[source.type] ?? []).includes(target.type)) {
      errors.push(
        `${source.type} cannot connect to ${target.type} (${edge.source} → ${edge.target}).`,
      );
    }
    if (!(INCOMING[target.type] ?? []).includes(source.type)) {
      errors.push(
        `${target.type} cannot receive from ${source.type} (${edge.source} → ${edge.target}).`,
      );
    }
  }

  for (const node of graph.nodes) {
    if (node.type === "source" && incomingEdges(graph, node.id).length > 0) {
      errors.push("The source node cannot have incoming edges.");
    }
    if (node.type === "output" && outgoingEdges(graph, node.id).length > 0) {
      errors.push("The output node cannot have outgoing edges.");
    }
  }

  const { order, cycle } = topoOrder(graph, nodes);
  if (cycle) errors.push("The pipeline contains a cycle.");

  const reachable = new Set<string>();
  const source = sourceNodes[0];
  if (source) {
    const stack = [source.id];
    while (stack.length > 0) {
      const id = stack.pop();
      if (!id || reachable.has(id)) continue;
      reachable.add(id);
      for (const edge of outgoingEdges(graph, id)) stack.push(edge.target);
    }
    for (const node of graph.nodes) {
      if (!reachable.has(node.id)) {
        errors.push(`Node ${node.id} is not reachable from the source.`);
      }
    }
  }

  for (const node of graph.nodes) {
    if (node.type === "engine") {
      const engine = node.data.engineId
        ? engineById(config, node.data.engineId)
        : undefined;
      if (!engine) {
        errors.push(`Engine node ${node.id}: unknown engine ${node.data.engineId ?? "(none)"}.`);
      } else {
        if (engine.kind === "unavailable" || !engine.enabled) {
          warnings.push(
            `Engine node ${node.id}: ${engine.id} is ${engine.enabled ? "unavailable" : "disabled"} in this deployment.`,
          );
        }
      }
    }
    if (node.type === "scorer") {
      const scorer = node.data.scorerId
        ? engineById(config, node.data.scorerId)
        : undefined;
      if (!scorer) {
        errors.push(`Scorer node ${node.id}: unknown scorer ${node.data.scorerId ?? "(none)"}.`);
      } else if (!scorer.scorer) {
        errors.push(`Scorer node ${node.id}: ${scorer.id} is not a scorer engine.`);
      } else if (!scorer.enabled) {
        warnings.push(`Scorer node ${node.id}: ${scorer.id} is disabled.`);
      }
      if (incomingEdges(graph, node.id).every((edge) => nodes.get(edge.source)?.type !== "engine")) {
        errors.push(`Scorer node ${node.id} needs at least one engine as input.`);
      }
    }
    if (node.type === "combine") {
      const strategy = node.data.strategy ?? "consensus";
      if (!STRATEGIES.includes(strategy)) {
        errors.push(`Combine node ${node.id}: unknown strategy ${strategy}.`);
      }
      const upstream = ancestors(graph, node.id, nodes);
      const upstreamEngines = upstream.filter((item) => item.type === "engine");
      if (upstreamEngines.length === 0) {
        errors.push(`Combine node ${node.id} has no upstream engine.`);
      }
      const hasScorer = upstream.some((item) => item.type === "scorer");
      if ((strategy === "best-jev" || strategy === "cascade") && !hasScorer) {
        warnings.push(
          `Combine node ${node.id}: ${strategy} needs a scorer; the run will record a clear error until one is connected.`,
        );
      }
      const minEngines = node.data.minEngines ?? 3;
      if (minEngines < 2) warnings.push(`Combine node ${node.id}: minEngines should be at least 2.`);
      if (strategy === "cascade") {
        const yOrder = upstreamEngines
          .slice()
          .sort((a, b) => a.position.y - b.position.y)
          .map((item) => item.data.engineId ?? item.id);
        warnings.push(
          `Cascade order is read from top to bottom: ${yOrder.join(" → ")}.`,
        );
      }
    }
    if (node.type === "reference") {
      const mode = node.data.referenceMode ?? "auto";
      if (!["auto", "sidecar", "pdf-text", "consensus", "none"].includes(mode)) {
        errors.push(`Reference node ${node.id}: unknown mode ${mode}.`);
      }
      if (incomingEdges(graph, node.id).length === 0) {
        errors.push(`Reference node ${node.id} needs the source as input.`);
      }
    }
  }

  const referenceNodes = graph.nodes.filter((node) => node.type === "reference");
  if (referenceNodes.length === 0) {
    warnings.push("No reference node: metrics will be limited to quantity and self-consistency.");
  }
  if (referenceNodes.length > 1) {
    warnings.push("Multiple reference nodes: the first one in topological order is used.");
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    order: order.map((node) => node.id),
  };
}
