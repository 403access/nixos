import { useState } from "react";
import { api, post } from "../api";
import { navigate, useAsync } from "../hooks";
import type { PipelineRecord } from "../../../src/pipelines/types";
import { date, relative } from "../format";
import {
  Badge,
  Button,
  Card,
  Empty,
  ErrorBox,
  LinkButton,
  Loading,
} from "../components/ui";
import { PIPELINE_NODE_META } from "../pipeline-flow";

export default function PipelinesView() {
  const pipelines = useAsync(
    () => api<{ pipelines: PipelineRecord[] }>("/api/pipelines"),
    [],
    { pollMs: 15_000 },
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const createBlank = async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await post<{ pipeline: PipelineRecord }>("/api/pipelines", {
        name: "Untitled pipeline",
      });
      navigate(`/pipelines/${response.pipeline.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  const fork = async (pipeline: PipelineRecord) => {
    setBusy(true);
    setError(null);
    try {
      const response = await post<{ pipeline: PipelineRecord }>(
        `/api/pipelines/${pipeline.id}/fork`,
        { name: `${pipeline.name} (fork)` },
      );
      navigate(`/pipelines/${response.pipeline.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  if (pipelines.loading && !pipelines.data) return <Loading label="Loading pipelines" />;

  return (
    <div className="stack">
      <div className="page-actions">
        <p className="lede">
          Pipelines are editable DAGs. Fork a template, move nodes, connect a scorer,
          simulate on real corpus pages, then save assertion-based tests. Nothing here
          writes to <code>/mnt/tank</code>.
        </p>
        <Button variant="primary" onClick={createBlank} disabled={busy}>
          Blank pipeline
        </Button>
      </div>
      <ErrorBox message={error ?? pipelines.error} />

      {(pipelines.data?.pipelines.length ?? 0) === 0 ? (
        <Empty
          title="No pipelines yet"
          action={<Button variant="primary" onClick={createBlank}>Create one</Button>}
        >
          A pipeline starts with a read-only source, a reference node, an engine and an
          output. Add scorers and combinations from the canvas palette.
        </Empty>
      ) : (
        <div className="pipeline-list">
          {(pipelines.data?.pipelines ?? []).map((pipeline) => {
            const counts = countTypes(pipeline);
            return (
              <Card key={pipeline.id} className="pipeline-list-card">
                <div className="pipeline-list-head">
                  <div>
                    <div className="tag-row">
                      <Badge tone="accent">v{pipeline.version}</Badge>
                      {pipeline.parentId && <Badge>fork of #{pipeline.parentId}</Badge>}
                    </div>
                    <h2>{pipeline.name}</h2>
                    <p>{pipeline.description || "No description yet."}</p>
                  </div>
                  <div className="run-actions">
                    <LinkButton to={`/pipelines/${pipeline.id}`} variant="primary">
                      Open canvas
                    </LinkButton>
                    <Button variant="ghost" onClick={() => fork(pipeline)} disabled={busy}>
                      Fork
                    </Button>
                  </div>
                </div>
                <div className="pipeline-list-foot">
                  <div className="pipeline-type-row">
                    {Object.entries(counts).map(([type, count]) => {
                      const meta = PIPELINE_NODE_META[type as keyof typeof PIPELINE_NODE_META];
                      return (
                        <span key={type} className="pipeline-type-chip">
                          <i style={{ background: meta?.color ?? "#999" }} />
                          {meta?.label ?? type} × {count}
                        </span>
                      );
                    })}
                  </div>
                  <span className="muted" title={date(pipeline.updatedAt)}>
                    updated {relative(pipeline.updatedAt)}
                  </span>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <Card title="How the canvas works">
        <div className="grid-3">
          <div>
            <h3 className="mini-title">Edit and fork</h3>
            <p className="muted">
              Drag nodes, connect handles, edit configuration in the inspector. Save
              creates a new version; Fork creates an independent copy for a different
              experiment.
            </p>
          </div>
          <div>
            <h3 className="mini-title">Simulate</h3>
            <p className="muted">
              A simulation samples real pages, materializes them read-only, runs the DAG,
              computes metrics and decorates every node with quality, latency and errors.
            </p>
          </div>
          <div>
            <h3 className="mini-title">Test</h3>
            <p className="muted">
              Add assertions such as “no node errors”, “mean quality ≥ 0.9” or “final
              coverage = 100%”. Tests run against the same simulation and return pass/fail
              with the actual value.
            </p>
          </div>
        </div>
      </Card>
    </div>
  );
}

function countTypes(pipeline: PipelineRecord): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const node of pipeline.graph.nodes) {
    counts[node.type] = (counts[node.type] ?? 0) + 1;
  }
  return counts;
}
