import { Handle, Position, type NodeProps } from "@xyflow/react";
import type {
  PipelineFlowNode,
} from "../pipeline-flow";
import { PIPELINE_NODE_META } from "../pipeline-flow";
import { ms, pct } from "../format";

export default function PipelineNodeCard({
  type,
  data,
  selected,
}: NodeProps<PipelineFlowNode>) {
  const meta = PIPELINE_NODE_META[type as keyof typeof PIPELINE_NODE_META];
  if (!meta) return null;
  const sim = data.sim;
  return (
    <div
      className={`pipeline-node ${selected ? "selected" : ""} ${sim?.status ? `sim-${sim.status}` : ""}`}
      style={{ "--node-color": meta.color } as React.CSSProperties}
    >
      {type !== "source" && (
        <Handle type="target" position={Position.Left} id="in" className="pipeline-handle" />
      )}
      <div className="pipeline-node-head">
        <span className="pipeline-node-icon">{meta.icon}</span>
        <span className="pipeline-node-type">{meta.label}</span>
        {sim?.status && (
          <span className={`pipeline-node-dot sim-${sim.status}`} title={sim.status} />
        )}
      </div>
      <strong>{data.label ?? meta.label}</strong>
      <small>{subtitle(type, data)}</small>
      {sim && (
        <div className="pipeline-node-sim">
          {sim.meanQuality !== null && sim.meanQuality !== undefined && (
            <span>{pct(sim.meanQuality)}</span>
          )}
          {sim.meanLatencyMs !== null && sim.meanLatencyMs !== undefined && (
            <span>{ms(sim.meanLatencyMs)}</span>
          )}
          {sim.errors !== undefined && sim.errors > 0 && (
            <span className="bad">{sim.errors} err</span>
          )}
          {sim.selected !== undefined && sim.selected > 0 && (
            <span>{sim.selected} selected</span>
          )}
        </div>
      )}
      {type !== "output" && (
        <Handle type="source" position={Position.Right} id="out" className="pipeline-handle" />
      )}
    </div>
  );
}

function subtitle(type: string, data: PipelineFlowNode["data"]): string {
  switch (type) {
    case "source":
      return `${data.maxFiles ?? 5} files · ${data.maxPagesPerFile ?? 2}p/file · ${data.dpi ?? 180} DPI`;
    case "reference":
      return `mode: ${data.referenceMode ?? "auto"}`;
    case "engine":
      return data.engineId ?? "no engine";
    case "scorer":
      return data.scorerId ?? "no scorer";
    case "combine":
      return `${data.strategy ?? "consensus"}${data.strategy === "cascade" ? ` · ${data.threshold ?? 0.8}` : ""}`;
    case "output":
      return "final text";
    default:
      return "";
  }
}
