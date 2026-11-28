import type {
  PipelineEdge,
  PipelineGraph,
  PipelineNode,
} from "./types";

function node(
  id: string,
  type: PipelineNode["type"],
  x: number,
  y: number,
  data: PipelineNode["data"],
): PipelineNode {
  return { id, type, position: { x, y }, data };
}

function edge(source: string, target: string): PipelineEdge {
  return { id: `e-${source}-${target}`, source, target };
}

function sourceNode(): PipelineNode {
  return node("source", "source", 10, 210, {
    label: "Corpus sample",
    maxFiles: 10,
    maxPagesPerFile: 2,
    dpi: 180,
    referenceMode: "auto",
    notes: "Read-only /mnt/tank. The simulation samples pages evenly.",
  });
}

function referenceNode(mode: "auto" | "sidecar" | "pdf-text" | "consensus" | "none" = "auto"): PipelineNode {
  return node("reference", "reference", 215, 210, {
    label: "Reference",
    referenceMode: mode,
    notes:
      "Sidecar first, then a usable PDF text layer. Consensus is agreement, not accuracy.",
  });
}

function engineNode(
  id: string,
  engineId: string,
  y: number,
  label: string,
): PipelineNode {
  return node(id, "engine", 405, y, { label, engineId });
}

function scorerNode(y = 210): PipelineNode {
  return node("scorer", "scorer", 600, y, {
    label: "Jev scorer",
    scorerId: "minicpm-jev",
    notes: "Grades candidates; required by best-jev and cascade.",
  });
}

function combineNode(
  id: string,
  strategy: PipelineNode["data"]["strategy"],
  x: number,
  y: number,
  label: string,
  extra: PipelineNode["data"] = {},
): PipelineNode {
  return node(id, "combine", x, y, {
    label,
    strategy,
    threshold: 0.8,
    minEngines: 3,
    ...extra,
  });
}

function outputNode(x = 990, y = 210): PipelineNode {
  return node("output", "output", x, y, { label: "Output" });
}

export function blankPipelineGraph(engineId = "tesseract"): PipelineGraph {
  return {
    nodes: [
      sourceNode(),
      referenceNode(),
      engineNode("engine-primary", engineId, 210, engineLabel(engineId)),
      outputNode(620, 210),
    ],
    edges: [
      edge("source", "reference"),
      edge("reference", "engine-primary"),
      edge("engine-primary", "output"),
    ],
    notes: "A minimal pipeline. Add engines, a scorer and a combine node to test a strategy.",
  };
}

function engineLabel(engineId: string): string {
  const labels: Record<string, string> = {
    tesseract: "Tesseract 5",
    "ocria-nano-1": "OCRia-nano-1",
    "ocria-1": "OCRia-1 (4B)",
    "minicpm-ocr-1": "MiniCPM-OCR 1.0",
  };
  return labels[engineId] ?? engineId;
}

export function defaultPipelines(): Array<{
  name: string;
  description: string;
  graph: PipelineGraph;
}> {
  return [
    {
      name: "Baseline — Tesseract",
      description:
        "The current tank-index baseline: read-only source, layered reference, Tesseract, output.",
      graph: blankPipelineGraph("tesseract"),
    },
    {
      name: "CPU matrix — best Jev",
      description:
        "Run Tesseract, OCRia-nano and MiniCPM on the same pages, let Jev grade them, keep the highest.",
      graph: {
        nodes: [
          sourceNode(),
          referenceNode(),
          engineNode("engine-tesseract", "tesseract", 70, "Tesseract 5"),
          engineNode("engine-nano", "ocria-nano-1", 210, "OCRia-nano-1"),
          engineNode("engine-minicpm", "minicpm-ocr-1", 350, "MiniCPM-OCR 1.0"),
          scorerNode(210),
          combineNode("combine", "best-jev", 795, 210, "Best Jev"),
          outputNode(),
        ],
        edges: [
          edge("source", "reference"),
          edge("reference", "engine-tesseract"),
          edge("reference", "engine-nano"),
          edge("reference", "engine-minicpm"),
          edge("engine-tesseract", "scorer"),
          edge("engine-nano", "scorer"),
          edge("engine-minicpm", "scorer"),
          edge("engine-tesseract", "combine"),
          edge("engine-nano", "combine"),
          edge("engine-minicpm", "combine"),
          edge("scorer", "combine"),
          edge("combine", "output"),
        ],
        notes:
          "Requires the local Jev scorer. Scorer latency is included in the combination result.",
      },
    },
    {
      name: "Cascade — cheap first",
      description:
        "Tesseract runs first. Jev gates escalation to MiniCPM; the storefront order is cheap to expensive.",
      graph: {
        nodes: [
          sourceNode(),
          referenceNode(),
          engineNode("engine-tesseract", "tesseract", 90, "Tesseract 5"),
          engineNode("engine-minicpm", "minicpm-ocr-1", 280, "MiniCPM-OCR 1.0"),
          scorerNode(185),
          combineNode("combine", "cascade", 795, 185, "Cascade", {
            threshold: 0.8,
          }),
          outputNode(),
        ],
        edges: [
          edge("source", "reference"),
          edge("reference", "engine-tesseract"),
          edge("reference", "engine-minicpm"),
          edge("engine-tesseract", "scorer"),
          edge("engine-minicpm", "scorer"),
          edge("engine-tesseract", "combine"),
          edge("engine-minicpm", "combine"),
          edge("scorer", "combine"),
          edge("combine", "output"),
        ],
        notes:
          "The lab simulates the cascade post-hoc. To deploy it, route only to the selected engine and keep the same threshold.",
      },
    },
    {
      name: "Digital first — PDF text layer",
      description:
        "Use a usable PDF text layer before spending CPU on OCR; fall back to Tesseract when the page is a scan.",
      graph: {
        nodes: [
          sourceNode(),
          referenceNode(),
          engineNode("engine-tesseract", "tesseract", 120, "Tesseract 5"),
          combineNode("combine", "digital-first", 650, 210, "Digital first"),
          outputNode(850, 210),
        ],
        edges: [
          edge("source", "reference"),
          edge("reference", "engine-tesseract"),
          edge("reference", "combine"),
          edge("engine-tesseract", "combine"),
          edge("combine", "output"),
        ],
        notes:
          "If the PDF text layer is also the reference, the result is marked contaminated in a normal run.",
      },
    },
    {
      name: "Consensus trio",
      description:
        "Three CPU engines vote on a medoid. Useful for agreement and outlier detection, not absolute accuracy.",
      graph: {
        nodes: [
          sourceNode(),
          referenceNode("consensus"),
          engineNode("engine-tesseract", "tesseract", 70, "Tesseract 5"),
          engineNode("engine-nano", "ocria-nano-1", 210, "OCRia-nano-1"),
          engineNode("engine-minicpm", "minicpm-ocr-1", 350, "MiniCPM-OCR 1.0"),
          combineNode("combine", "consensus", 795, 210, "Consensus"),
          outputNode(),
        ],
        edges: [
          edge("source", "reference"),
          edge("reference", "engine-tesseract"),
          edge("reference", "engine-nano"),
          edge("reference", "engine-minicpm"),
          edge("engine-tesseract", "combine"),
          edge("engine-nano", "combine"),
          edge("engine-minicpm", "combine"),
          edge("combine", "output"),
        ],
        notes:
          "Consensus is a pseudo-reference. The editor labels it and tests can target independent coverage instead.",
      },
    },
  ];
}
