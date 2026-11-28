import type { Edge, Node } from "@xyflow/react";
import type {
  PipelineNodeData,
  PipelineNodeType,
} from "../../src/pipelines/types";

export type PipelineFlowNode = Node<PipelineNodeData, PipelineNodeType>;
export type PipelineFlowEdge = Edge;

export const PIPELINE_NODE_META: Record<
  PipelineNodeType,
  { label: string; color: string; icon: string; description: string }
> = {
  source: {
    label: "Source",
    color: "#ff6b3d",
    icon: "▤",
    description: "Read-only corpus sample and page render settings.",
  },
  reference: {
    label: "Reference",
    color: "#7aa2ff",
    icon: "≋",
    description: "Sidecar, PDF text layer or consensus reference.",
  },
  engine: {
    label: "Engine",
    color: "#c7f464",
    icon: "◈",
    description: "Run one OCR engine on the page.",
  },
  scorer: {
    label: "Scorer",
    color: "#f7c948",
    icon: "✦",
    description: "Grade engine candidates with Jev.",
  },
  combine: {
    label: "Combine",
    color: "#b78cff",
    icon: "⌁",
    description: "Choose a candidate with a combination strategy.",
  },
  output: {
    label: "Output",
    color: "#62d394",
    icon: "↳",
    description: "Collect the final page text.",
  },
};
