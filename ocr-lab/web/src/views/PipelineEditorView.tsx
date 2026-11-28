import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  addEdge,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type NodeTypes,
} from "@xyflow/react";
import { api, post } from "../api";
import { navigate, useAsync } from "../hooks";
import type {
  PipelineGraph,
  PipelineNodeData,
  PipelineNodeType,
  PipelineRecord,
  PipelineSimulationRecord,
  PipelineTestRecord,
  PipelineTestResult,
  PipelineValidation,
  SimulationNodeSummary,
  SimulationOptions,
  SimulationResult,
} from "../../../src/pipelines/types";
import type { PublicEngine } from "../../../src/types";
import { allowedConnection } from "../../../src/pipelines/rules";
import { date, ms, pct, qualityTone } from "../format";
import {
  Badge,
  Button,
  Card,
  CpuBadge,
  Empty,
  ErrorBox,
  KeyValue,
  Loading,
  Tabs,
} from "../components/ui";
import PipelineNodeCard from "../components/PipelineNodeCard";
import {
  PIPELINE_NODE_META,
  type PipelineFlowEdge,
  type PipelineFlowNode,
} from "../pipeline-flow";

const nodeTypes = Object.fromEntries(
  (Object.keys(PIPELINE_NODE_META) as PipelineNodeType[]).map((type) => [
    type,
    PipelineNodeCard,
  ]),
) as NodeTypes;

const DEFAULT_SIM: SimulationOptions = {
  maxFiles: 5,
  maxPagesPerFile: 2,
  dpi: 180,
};

function toFlowNodes(graph: PipelineGraph): PipelineFlowNode[] {
  return graph.nodes.map((node) => ({
    id: node.id,
    type: node.type,
    position: { ...node.position },
    data: { ...node.data } as PipelineNodeData,
  }));
}

function toFlowEdges(graph: PipelineGraph): PipelineFlowEdge[] {
  return graph.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: "smoothstep",
    markerEnd: { type: MarkerType.ArrowClosed },
  }));
}

function stripSim(data: PipelineNodeData): PipelineNodeData {
  const { sim: _sim, ...rest } = data;
  return rest;
}

function graphFrom(
  nodes: PipelineFlowNode[],
  edges: PipelineFlowEdge[],
  notes?: string,
): PipelineGraph {
  return {
    nodes: nodes.map((node) => ({
      id: node.id,
      type: node.type as PipelineNodeType,
      position: { x: Math.round(node.position.x), y: Math.round(node.position.y) },
      data: stripSim(node.data),
    })),
    edges: edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
    })),
    notes,
  };
}

function defaultData(type: PipelineNodeType, engines: PublicEngine[]): PipelineNodeData {
  switch (type) {
    case "source":
      return { label: "Corpus sample", maxFiles: 5, maxPagesPerFile: 2, dpi: 180, referenceMode: "auto" };
    case "reference":
      return { label: "Reference", referenceMode: "auto" };
    case "engine":
      return {
        label: "Engine",
        engineId:
          engines.find((engine) => engine.id === "tesseract")?.id ??
          engines.find((engine) => engine.enabled && !engine.scorer)?.id ??
          "tesseract",
      };
    case "scorer":
      return {
        label: "Jev scorer",
        scorerId: engines.find((engine) => engine.scorer)?.id ?? "minicpm-jev",
      };
    case "combine":
      return { label: "Combine", strategy: "consensus", threshold: 0.8, minEngines: 3 };
    case "output":
      return { label: "Output" };
  }
}

export default function PipelineEditorView({ pipelineId }: { pipelineId: number }) {
  const loaded = useAsync(
    () =>
      api<{ pipeline: PipelineRecord; validation: PipelineValidation }>(
        `/api/pipelines/${pipelineId}`,
      ),
    [pipelineId],
  );
  const engines = useAsync(() => api<{ engines: PublicEngine[] }>("/api/engines"), []);
  const [nodes, setNodes, onNodesChange] = useNodesState<PipelineFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<PipelineFlowEdge>([]);
  const [loadedId, setLoadedId] = useState<number | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [version, setVersion] = useState(1);
  const [validation, setValidation] = useState<PipelineValidation | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<"node" | "simulate" | "tests">("node");
  const [simulation, setSimulation] = useState<SimulationResult | null>(null);
  const [simOptions, setSimOptions] = useState<SimulationOptions>(DEFAULT_SIM);
  const [tests, setTests] = useState<PipelineTestRecord[]>([]);
  const [history, setHistory] = useState<PipelineSimulationRecord[]>([]);
  const [testResults, setTestResults] = useState<PipelineTestResult[]>([]);
  const [testDraft, setTestDraft] = useState({
    name: "Quality gate",
    type: "minMeanQuality",
    value: "0.85",
    nodeId: "",
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  useEffect(() => {
    const pipeline = loaded.data?.pipeline;
    if (!pipeline || loadedId === pipeline.id) return;
    setNodes(toFlowNodes(pipeline.graph));
    setEdges(toFlowEdges(pipeline.graph));
    setName(pipeline.name);
    setDescription(pipeline.description);
    setVersion(pipeline.version);
    setValidation(loaded.data?.validation ?? null);
    setLoadedId(pipeline.id);
    const source = pipeline.graph.nodes.find((node) => node.type === "source");
    setSimOptions({
      maxFiles: source?.data.maxFiles ?? 5,
      maxPagesPerFile: source?.data.maxPagesPerFile ?? 2,
      dpi: source?.data.dpi ?? 180,
      referenceMode: source?.data.referenceMode,
    });
  }, [loaded.data, loadedId, setEdges, setNodes]);

  const reloadHistory = useCallback(async (id: number) => {
    const response = await api<{ simulations: PipelineSimulationRecord[] }>(
      `/api/pipelines/${id}/simulations?limit=12`,
    );
    setHistory(response.simulations);
  }, []);

  useEffect(() => {
    if (!loadedId) return;
    api<{ tests: PipelineTestRecord[] }>(`/api/pipelines/${loadedId}/tests`)
      .then((response) => setTests(response.tests))
      .catch(() => undefined);
    reloadHistory(loadedId).catch(() => undefined);
  }, [loadedId, reloadHistory]);

  const selectedNode = nodes.find((node) => node.id === selectedId) ?? null;
  const selectedType = (selectedNode?.type ?? "source") as PipelineNodeType;
  const sourceNode = nodes.find((node) => node.type === "source");
  const availableEngines = engines.data?.engines ?? [];
  const ocrEngines = availableEngines.filter((engine) => !engine.scorer && engine.kind !== "unavailable");
  const scorers = availableEngines.filter((engine) => engine.scorer);

  const updateNode = useCallback(
    (patch: Partial<PipelineNodeData>) => {
      if (!selectedId) return;
      setValidation(null);
      setNodes((current) =>
        current.map((node) =>
          node.id === selectedId ? { ...node, data: { ...node.data, ...patch } } : node,
        ),
      );
      if (selectedType === "source") {
        setSimOptions((current) => ({
          ...current,
          ...(patch.maxFiles !== undefined ? { maxFiles: patch.maxFiles } : {}),
          ...(patch.maxPagesPerFile !== undefined
            ? { maxPagesPerFile: patch.maxPagesPerFile }
            : {}),
          ...(patch.dpi !== undefined ? { dpi: patch.dpi } : {}),
          ...(patch.referenceMode !== undefined
            ? { referenceMode: patch.referenceMode }
            : {}),
        }));
      }
    },
    [selectedId, selectedType, setNodes],
  );

  const addNode = (type: PipelineNodeType) => {
    const id = `${type}-${Date.now().toString(36)}`;
    const index = nodes.length;
    const node: PipelineFlowNode = {
      id,
      type,
      position: { x: 420 + (index % 3) * 190, y: 100 + (index % 4) * 95 },
      data: defaultData(type, availableEngines),
    };
    setValidation(null);
    setNodes((current) => [...current, node]);
    setSelectedId(id);
    setTab("node");
  };

  const deleteSelected = () => {
    if (!selectedId) return;
    setValidation(null);
    setNodes((current) => current.filter((node) => node.id !== selectedId));
    setEdges((current) =>
      current.filter((edge) => edge.source !== selectedId && edge.target !== selectedId),
    );
    setSelectedId(null);
  };

  const onConnect = useCallback(
    (connection: Connection) => {
      if (!connection.source || !connection.target) return;
      const graph = graphFrom(nodes, edges);
      if (!allowedConnection(graph, connection.source, connection.target)) return;
      if (edges.some((edge) => edge.source === connection.source && edge.target === connection.target)) {
        return;
      }
      setValidation(null);
      setEdges((current) =>
        addEdge(
          {
            ...connection,
            id: `e-${connection.source}-${connection.target}`,
            type: "smoothstep",
            markerEnd: { type: MarkerType.ArrowClosed },
          },
          current,
        ),
      );
    },
    [edges, nodes, setEdges],
  );

  const isValidConnection = useCallback(
    (connection: Connection | Edge) => {
      if (!connection.source || !connection.target) return false;
      return allowedConnection(graphFrom(nodes, edges), connection.source, connection.target);
    },
    [edges, nodes],
  );

  const save = async () => {
    if (!loadedId) return;
    setBusy("save");
    setError(null);
    try {
      const graph = graphFrom(nodes, edges, loaded.data?.pipeline.graph.notes);
      const checked = await post<{ validation: PipelineValidation }>(
        `/api/pipelines/${loadedId}/validate`,
        { graph },
      );
      setValidation(checked.validation);
      if (!checked.validation.valid) {
        setTab("node");
        return;
      }
      const response = await api<{ pipeline: PipelineRecord; validation: PipelineValidation }>(
        `/api/pipelines/${loadedId}`,
        {
          method: "PUT",
          body: JSON.stringify({ name, description, graph }),
        },
      );
      setValidation(response.validation);
      setVersion(response.pipeline.version);
      setSavedAt(new Date().toISOString());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const fork = async () => {
    if (!loadedId) return;
    setBusy("fork");
    setError(null);
    try {
      const response = await post<{ pipeline: PipelineRecord }>(
        `/api/pipelines/${loadedId}/fork`,
        { name: `${name} (fork)` },
      );
      navigate(`/pipelines/${response.pipeline.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const loadSimulation = async (simulationId: number) => {
    if (!loadedId) return;
    setBusy("history");
    try {
      const response = await api<{ details: SimulationResult | null }>(
        `/api/pipelines/${loadedId}/simulations/${simulationId}`,
      );
      if (response.details) {
        applySimulation(response.details);
        setTab("simulate");
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const deletePipeline = async () => {
    if (!loadedId) return;
    if (!window.confirm("Delete this pipeline and its simulations/tests?")) return;
    setBusy("delete");
    try {
      await api(`/api/pipelines/${loadedId}`, { method: "DELETE" });
      navigate("/pipelines");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const applySimulation = (result: SimulationResult) => {
    setSimulation(result);
    const summary = new Map(result.summary.nodes.map((node) => [node.nodeId, node]));
    setNodes((current) =>
      current.map((node) => {
        const sim = summary.get(node.id);
        return {
          ...node,
          data: {
            ...node.data,
            sim: sim
              ? {
                  status: sim.errors > 0 ? "error" : sim.empty > 0 ? "empty" : "ok",
                  meanQuality: sim.meanQuality,
                  meanLatencyMs: sim.meanLatencyMs,
                  errors: sim.errors,
                  selected: sim.selected,
                }
              : undefined,
          },
        };
      }),
    );
  };

  const simulate = async () => {
    if (!loadedId) return;
    setBusy("simulate");
    setError(null);
    try {
      const response = await post<{ simulationId: number; result: SimulationResult }>(
        `/api/pipelines/${loadedId}/simulate`,
        simOptions,
      );
      applySimulation(response.result);
      setTab("simulate");
      if (loadedId) await reloadHistory(loadedId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const reloadTests = async () => {
    if (!loadedId) return;
    const response = await api<{ tests: PipelineTestRecord[] }>(
      `/api/pipelines/${loadedId}/tests`,
    );
    setTests(response.tests);
  };

  const addTest = async () => {
    if (!loadedId) return;
    setBusy("test");
    setError(null);
    try {
      const assertion: Record<string, unknown> = { type: testDraft.type };
      if (testDraft.value.trim() !== "") {
        assertion.value =
          testDraft.type === "noErrors" || testDraft.type === "outputExists"
            ? Number(testDraft.value)
            : Number.isFinite(Number(testDraft.value))
              ? Number(testDraft.value)
              : testDraft.value;
      }
      if (testDraft.nodeId.trim() !== "") assertion.nodeId = testDraft.nodeId.trim();
      if (
        assertion.nodeId === undefined &&
        testDraft.type.startsWith("node") &&
        selectedId
      ) {
        assertion.nodeId = selectedId;
      }
      await post(`/api/pipelines/${loadedId}/tests`, {
        name: testDraft.name || "Pipeline test",
        assertions: [assertion],
      });
      await reloadTests();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const deleteTest = async (testId: number) => {
    if (!loadedId) return;
    await api(`/api/pipelines/${loadedId}/tests/${testId}`, { method: "DELETE" });
    await reloadTests();
  };

  const runTests = async () => {
    if (!loadedId) return;
    setBusy("tests");
    setError(null);
    try {
      const response = await post<{
        result: SimulationResult;
        tests: PipelineTestResult[];
        passed: boolean;
      }>(`/api/pipelines/${loadedId}/tests/run`, simOptions);
      applySimulation(response.result);
      setTestResults(response.tests);
      setTab("tests");
      if (loadedId) await reloadHistory(loadedId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  };

  const pipeline = loaded.data?.pipeline;
  if (loaded.loading && !pipeline) return <Loading label="Loading pipeline" />;
  if (loaded.error && !pipeline) return <ErrorBox message={loaded.error} />;
  if (!pipeline) return null;

  return (
    <div className="pipeline-studio">
      <header className="pipeline-bar">
        <button className="button button-ghost" onClick={() => navigate("/pipelines")}>
          ← Pipelines
        </button>
        <input
          className="input pipeline-name-input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          aria-label="Pipeline name"
        />
        <div className="pipeline-bar-meta">
          <Badge tone="accent">v{version}</Badge>
          {validation && (
            <Badge tone={validation.valid ? "good" : "bad"}>
              {validation.valid ? "valid" : `${validation.errors.length} errors`}
            </Badge>
          )}
          {savedAt && <span className="muted">saved {date(savedAt)}</span>}
        </div>
        <div className="run-actions">
          <Button variant="ghost" onClick={fork} disabled={busy !== null}>
            {busy === "fork" ? "Forking…" : "Fork"}
          </Button>
          <Button variant="ghost" onClick={simulate} disabled={busy !== null}>
            {busy === "simulate" ? "Simulating…" : "Simulate"}
          </Button>
          <Button variant="primary" onClick={save} disabled={busy !== null}>
            {busy === "save" ? "Saving…" : "Save"}
          </Button>
          <Button variant="danger" onClick={deletePipeline} disabled={busy !== null}>
            {busy === "delete" ? "Deleting…" : "Delete"}
          </Button>
        </div>
      </header>
      <ErrorBox message={error} />
      {validation && !validation.valid && (
        <div className="validation-box">
          <strong>Pipeline needs work</strong>
          <ul>
            {validation.errors.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      )}
      {validation && validation.warnings.length > 0 && (
        <details className="validation-warnings">
          <summary>{validation.warnings.length} warning(s)</summary>
          <ul>
            {validation.warnings.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </details>
      )}

      <div className="pipeline-workspace">
        <aside className="pipeline-palette">
          <span className="palette-title">Add node</span>
          {(Object.keys(PIPELINE_NODE_META) as PipelineNodeType[]).map((type) => {
            const meta = PIPELINE_NODE_META[type];
            return (
              <button
                key={type}
                type="button"
                className="palette-item"
                onClick={() => addNode(type)}
                title={meta.description}
              >
                <span style={{ color: meta.color }}>{meta.icon}</span>
                {meta.label}
              </button>
            );
          })}
          <div className="palette-hint">
            Drag from the right handle to the left handle. The canvas validates node
            types before it creates an edge.
          </div>
        </aside>

        <div className="pipeline-canvas">
          <ReactFlow<PipelineFlowNode, PipelineFlowEdge>
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            isValidConnection={isValidConnection}
            onNodeClick={(_, node) => {
              setSelectedId(node.id);
              setTab("node");
            }}
            onPaneClick={() => setSelectedId(null)}
            fitView
            fitViewOptions={{ padding: 0.15, minZoom: 0.6 }}
            minZoom={0.25}
            maxZoom={1.8}
            deleteKeyCode={["Backspace", "Delete"]}
            defaultEdgeOptions={{
              type: "smoothstep",
              markerEnd: { type: MarkerType.ArrowClosed },
              style: { stroke: "#46515d", strokeWidth: 1.5 },
            }}
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#2a3038" />
            <Controls showInteractive={false} />
            <MiniMap
              pannable
              zoomable
              nodeColor={(node) => {
                const type = node.type as PipelineNodeType;
                return PIPELINE_NODE_META[type]?.color ?? "#666";
              }}
              maskColor="rgba(8, 10, 12, 0.72)"
              style={{ background: "#111418" }}
            />
          </ReactFlow>
        </div>

        <aside className="pipeline-panel">
          <Tabs
            active={tab}
            onChange={setTab}
            tabs={[
              { id: "node", label: "Node" },
              { id: "simulate", label: "Simulate" },
              { id: "tests", label: "Tests", count: tests.length },
            ]}
          />
          {tab === "node" && (
            <NodeInspector
              node={selectedNode}
              type={selectedType}
              engines={ocrEngines}
              scorers={scorers}
              onChange={updateNode}
              onDelete={deleteSelected}
            />
          )}
          {tab === "simulate" && (
            <SimulationPanel
              options={simOptions}
              onChange={setSimOptions}
              simulation={simulation}
              history={history}
              busy={busy === "simulate"}
              onRun={simulate}
              onLoad={loadSimulation}
              sourceNode={sourceNode}
            />
          )}
          {tab === "tests" && (
            <TestsPanel
              tests={tests}
              results={testResults}
              draft={testDraft}
              selectedNodeId={selectedId}
              busy={busy === "tests" || busy === "test"}
              onDraft={setTestDraft}
              onAdd={addTest}
              onDelete={deleteTest}
              onRun={runTests}
            />
          )}
        </aside>
      </div>
    </div>
  );
}

function NodeInspector({
  node,
  type,
  engines,
  scorers,
  onChange,
  onDelete,
}: {
  node: PipelineFlowNode | null;
  type: PipelineNodeType;
  engines: PublicEngine[];
  scorers: PublicEngine[];
  onChange: (patch: Partial<PipelineNodeData>) => void;
  onDelete: () => void;
}) {
  if (!node) {
    return (
      <div className="pipeline-panel-empty">
        <div className="empty-mark">◌</div>
        <h3>Select a node</h3>
        <p>Click a node on the canvas to edit its configuration. Drag nodes to rearrange them.</p>
      </div>
    );
  }
  const data = node.data;
  return (
    <div className="pipeline-inspector">
      <div className="inspector-head">
        <div>
          <span className="eyebrow">{PIPELINE_NODE_META[type].label}</span>
          <h3>{data.label ?? type}</h3>
        </div>
        <Badge>{node.id}</Badge>
      </div>
      <label>
        Label
        <input value={data.label ?? ""} onChange={(event) => onChange({ label: event.target.value })} />
      </label>

      {type === "source" && (
        <>
          <div className="form-grid">
            <label>
              Max files
              <input
                type="number"
                min="1"
                max="20"
                value={data.maxFiles ?? 5}
                onChange={(event) => onChange({ maxFiles: Number(event.target.value) })}
              />
            </label>
            <label>
              Pages/file
              <input
                type="number"
                min="1"
                max="5"
                value={data.maxPagesPerFile ?? 2}
                onChange={(event) => onChange({ maxPagesPerFile: Number(event.target.value) })}
              />
            </label>
            <label>
              DPI
              <input
                type="number"
                min="72"
                max="600"
                value={data.dpi ?? 180}
                onChange={(event) => onChange({ dpi: Number(event.target.value) })}
              />
            </label>
            <label>
              Reference mode
              <select
                value={data.referenceMode ?? "auto"}
                onChange={(event) =>
                  onChange({ referenceMode: event.target.value as PipelineNodeData["referenceMode"] })
                }
              >
                <option value="auto">auto</option>
                <option value="sidecar">sidecar</option>
                <option value="pdf-text">pdf-text</option>
                <option value="consensus">consensus</option>
                <option value="none">none</option>
              </select>
            </label>
          </div>
          <label>
            File IDs (optional, comma separated)
            <input
              placeholder="1, 2, 3"
              value={(data.fileIds ?? []).join(", ")}
              onChange={(event) =>
                onChange({
                  fileIds: event.target.value
                    .split(",")
                    .map((value) => Number.parseInt(value, 10))
                    .filter((value) => Number.isFinite(value) && value > 0),
                })
              }
            />
          </label>
        </>
      )}

      {type === "reference" && (
        <label>
          Reference mode
          <select
            value={data.referenceMode ?? "auto"}
            onChange={(event) =>
              onChange({ referenceMode: event.target.value as PipelineNodeData["referenceMode"] })
            }
          >
            <option value="auto">auto — sidecar, then PDF text layer</option>
            <option value="sidecar">sidecar ground truth</option>
            <option value="pdf-text">PDF text layer</option>
            <option value="consensus">cross-engine consensus</option>
            <option value="none">none — quantity only</option>
          </select>
        </label>
      )}

      {type === "engine" && (
        <>
          <label>
            Engine
            <select
              value={data.engineId ?? ""}
              onChange={(event) => onChange({ engineId: event.target.value })}
            >
              {engines.map((engine) => (
                <option value={engine.id} key={engine.id}>
                  {engine.label} {engine.availability.available ? "" : "(offline)"}
                </option>
              ))}
            </select>
          </label>
          <EngineHint engine={engines.find((engine) => engine.id === data.engineId)} />
        </>
      )}

      {type === "scorer" && (
        <>
          <label>
            Scorer
            <select
              value={data.scorerId ?? ""}
              onChange={(event) => onChange({ scorerId: event.target.value })}
            >
              {scorers.map((engine) => (
                <option value={engine.id} key={engine.id}>
                  {engine.label} {engine.availability.available ? "" : "(offline)"}
                </option>
              ))}
            </select>
          </label>
          <EngineHint engine={scorers.find((engine) => engine.id === data.scorerId)} />
        </>
      )}

      {type === "combine" && (
        <>
          <label>
            Strategy
            <select
              value={data.strategy ?? "consensus"}
              onChange={(event) =>
                onChange({ strategy: event.target.value as PipelineNodeData["strategy"] })
              }
            >
              <option value="best-jev">best-jev</option>
              <option value="consensus">consensus</option>
              <option value="cascade">cascade</option>
              <option value="digital-first">digital-first</option>
              <option value="oracle">oracle (upper bound)</option>
            </select>
          </label>
          <div className="form-grid">
            <label>
              Cascade threshold
              <input
                type="number"
                min="0"
                max="1"
                step="0.05"
                value={data.threshold ?? 0.8}
                onChange={(event) => onChange({ threshold: Number(event.target.value) })}
              />
            </label>
            <label>
              Min engines
              <input
                type="number"
                min="2"
                max="10"
                value={data.minEngines ?? 3}
                onChange={(event) => onChange({ minEngines: Number(event.target.value) })}
              />
            </label>
          </div>
          {data.strategy === "oracle" && (
            <p className="warning-line">
              The oracle uses the reference to choose. It is an upper bound, not a
              deployable strategy.
            </p>
          )}
        </>
      )}

      <label>
        Notes
        <textarea
          rows={3}
          value={data.notes ?? ""}
          onChange={(event) => onChange({ notes: event.target.value })}
          placeholder="Why this node exists…"
        />
      </label>
      <Button variant="danger" onClick={onDelete}>Delete node</Button>
    </div>
  );
}

function EngineHint({ engine }: { engine?: PublicEngine }) {
  if (!engine) return <p className="warning-line">This engine is not in the current catalog.</p>;
  return (
    <div className="engine-hint">
      <div className="tag-row">
        <CpuBadge cpu={engine.cpu} />
        <span className={engine.availability.available ? "ready" : "not-ready"}>
          {engine.availability.available ? "ready" : "offline"}
        </span>
      </div>
      <p>{engine.availability.detail}</p>
    </div>
  );
}

function SimulationPanel({
  options,
  onChange,
  simulation,
  history,
  busy,
  onRun,
  onLoad,
  sourceNode,
}: {
  options: SimulationOptions;
  onChange: (value: SimulationOptions) => void;
  simulation: SimulationResult | null;
  history: PipelineSimulationRecord[];
  busy: boolean;
  onRun: () => void;
  onLoad: (simulationId: number) => void;
  sourceNode: PipelineFlowNode | undefined;
}) {
  const set = (patch: Partial<SimulationOptions>) => onChange({ ...options, ...patch });
  return (
    <div className="pipeline-sim">
      <div className="form-grid">
        <label>
          Max files
          <input
            type="number"
            min="1"
            max="20"
            value={options.maxFiles ?? sourceNode?.data.maxFiles ?? 5}
            onChange={(event) => set({ maxFiles: Number(event.target.value) })}
          />
        </label>
        <label>
          Pages/file
          <input
            type="number"
            min="1"
            max="5"
            value={options.maxPagesPerFile ?? sourceNode?.data.maxPagesPerFile ?? 2}
            onChange={(event) => set({ maxPagesPerFile: Number(event.target.value) })}
          />
        </label>
        <label>
          DPI
          <input
            type="number"
            min="72"
            max="600"
            value={options.dpi ?? sourceNode?.data.dpi ?? 180}
            onChange={(event) => set({ dpi: Number(event.target.value) })}
          />
        </label>
        <label>
          Reference override
          <select
            value={options.referenceMode ?? ""}
            onChange={(event) =>
              set({
                referenceMode: (event.target.value || undefined) as SimulationOptions["referenceMode"],
              })
            }
          >
            <option value="">from source node</option>
            <option value="auto">auto</option>
            <option value="sidecar">sidecar</option>
            <option value="pdf-text">pdf-text</option>
            <option value="consensus">consensus</option>
            <option value="none">none</option>
          </select>
        </label>
      </div>
      <Button variant="primary" onClick={onRun} disabled={busy}>
        {busy ? "Running simulation…" : "Run simulation"}
      </Button>
      <p className="footnote">
        Simulation is bounded to 20 files / 5 pages per file / 30 pages total. It
        materializes pages read-only and does not create a benchmark run.
      </p>

      {simulation && (
        <>
          <div className="sim-stat-grid">
            <SimStat label="Pages" value={simulation.summary.pages} />
            <SimStat label="Final" value={pct(simulation.summary.finalCoverage, 0)} />
            <SimStat label="Independent refs" value={pct(simulation.summary.independentReferenceCoverage, 0)} />
            <SimStat
              label="Mean quality"
              value={pct(simulation.summary.meanQuality)}
              tone={qualityTone(simulation.summary.meanQuality)}
            />
            <SimStat label="Node errors" value={simulation.summary.errors} />
          </div>
          <h3 className="mini-title">Recent simulations</h3>
          <div className="sim-history">
            {history.length === 0 && <p className="muted">No saved simulations yet.</p>}
            {history.map((entry) => (
              <button
                type="button"
                key={entry.id}
                className="sim-history-item"
                onClick={() => onLoad(entry.id)}
              >
                <span>#{entry.id}</span>
                <span className={entry.status === "done" ? "ready" : "not-ready"}>
                  {entry.status}
                </span>
                <span>
                  {entry.summary
                    ? `${entry.summary.pages}p · ${entry.summary.errors} err · ${pct(entry.summary.meanQuality)}`
                    : entry.error ?? "no summary"}
                </span>
                <span>{date(entry.startedAt)}</span>
              </button>
            ))}
          </div>
          <h3 className="mini-title">Node results</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Node</th>
                  <th>Runs</th>
                  <th>Errors</th>
                  <th>Quality</th>
                  <th>Latency</th>
                  <th>Chars</th>
                </tr>
              </thead>
              <tbody>
                {simulation.summary.nodes.map((node) => (
                  <tr key={node.nodeId}>
                    <td>
                      <strong>{node.label}</strong>
                      <div className="subline">{node.nodeId}</div>
                    </td>
                    <td>{node.runs}</td>
                    <td className={node.errors > 0 ? "bad" : ""}>{node.errors}</td>
                    <td>{pct(node.meanQuality)}</td>
                    <td>{ms(node.meanLatencyMs)}</td>
                    <td>{node.meanChars === null ? "—" : Math.round(node.meanChars)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <h3 className="mini-title">Pages</h3>
          <div className="sim-pages">
            {simulation.pages.map((page, index) => (
              <details key={`${page.pageId}-${index}`}>
                <summary>
                  <span>{page.relPath} · p{page.pageNo}</span>
                  <span className="badge">{page.pageClass}</span>
                  <span className={page.final ? "ready" : "not-ready"}>
                    {page.final ? `${page.final.chars} chars` : "no output"}
                  </span>
                </summary>
                <div className="sim-page-body">
                  <KeyValue
                    items={[
                      { label: "Reference", value: page.reference.source ?? "none" },
                      { label: "Final quality", value: pct(page.final?.metrics?.qualityScore ?? null) },
                      { label: "Final latency", value: ms(page.final?.metrics?.latencyMs ?? null) },
                    ]}
                  />
                  <pre className="ocr-text sim-output">{page.final?.text ?? "No final output."}</pre>
                </div>
              </details>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function SimStat({
  label,
  value,
  tone,
}: {
  label: string;
  value: string | number;
  tone?: string;
}) {
  return (
    <div className="sim-stat">
      <span>{label}</span>
      <strong className={tone}>{value}</strong>
    </div>
  );
}

function TestsPanel({
  tests,
  results,
  draft,
  selectedNodeId,
  busy,
  onDraft,
  onAdd,
  onDelete,
  onRun,
}: {
  tests: PipelineTestRecord[];
  results: PipelineTestResult[];
  draft: { name: string; type: string; value: string; nodeId: string };
  selectedNodeId: string | null;
  busy: boolean;
  onDraft: (value: { name: string; type: string; value: string; nodeId: string }) => void;
  onAdd: () => void;
  onDelete: (id: number) => void;
  onRun: () => void;
}) {
  return (
    <div className="pipeline-tests">
      <div className="test-draft">
        <label>
          Test name
          <input
            value={draft.name}
            onChange={(event) => onDraft({ ...draft, name: event.target.value })}
          />
        </label>
        <label>
          Assertion
          <select
            value={draft.type}
            onChange={(event) => onDraft({ ...draft, type: event.target.value })}
          >
            <option value="noErrors">no node errors</option>
            <option value="minPages">minimum pages</option>
            <option value="minMeanQuality">minimum mean quality</option>
            <option value="maxMeanCer">maximum mean CER</option>
            <option value="maxMeanLatencyMs">maximum mean latency</option>
            <option value="minReferenceCoverage">minimum reference coverage</option>
            <option value="minIndependentReferenceCoverage">minimum independent reference coverage</option>
            <option value="minFinalCoverage">minimum final coverage</option>
            <option value="nodeSucceeded">node has no errors</option>
            <option value="nodeMeanQualityAtLeast">node mean quality</option>
            <option value="outputExists">pages with output</option>
            <option value="minChars">minimum total chars</option>
          </select>
        </label>
        <div className="form-grid">
          <label>
            Value
            <input
              value={draft.value}
              onChange={(event) => onDraft({ ...draft, value: event.target.value })}
              placeholder="0.85"
            />
          </label>
          <label>
            Node ID (optional)
            <input
              value={draft.nodeId || selectedNodeId || ""}
              onChange={(event) => onDraft({ ...draft, nodeId: event.target.value })}
              placeholder="combine"
            />
          </label>
        </div>
        <Button variant="ghost" onClick={onAdd} disabled={busy}>Add test</Button>
      </div>

      <div className="test-list">
        {tests.length === 0 && <p className="muted">No tests yet.</p>}
        {tests.map((test) => {
          const result = results.find((item) => item.testId === test.id);
          return (
            <div className={`test-item ${result ? (result.passed ? "passed" : "failed") : ""}`} key={test.id}>
              <div className="test-item-head">
                <strong>{test.name}</strong>
                <div className="tag-row">
                  {result && <Badge tone={result.passed ? "good" : "bad"}>{result.passed ? "pass" : "fail"}</Badge>}
                  <button className="inline-link" onClick={() => onDelete(test.id)}>delete</button>
                </div>
              </div>
              <div className="tag-row">
                {test.assertions.map((assertion, index) => (
                  <Badge key={`${assertion.type}-${index}`}>
                    {assertion.type}
                    {assertion.nodeId ? `:${assertion.nodeId}` : ""}
                    {assertion.value !== undefined
                      ? `${assertion.type.startsWith("max") ? " ≤" : " ≥"} ${String(assertion.value)}`
                      : ""}
                  </Badge>
                ))}
              </div>
              {result && (
                <div className="test-checks">
                  {result.checks.map((check, index) => (
                    <div key={index} className={check.passed ? "check-pass" : "check-fail"}>
                      <span>{check.passed ? "✓" : "✕"}</span>
                      <span>{check.message}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <Button variant="primary" onClick={onRun} disabled={busy || tests.length === 0}>
        {busy ? "Running tests…" : "Run all tests"}
      </Button>
      <p className="footnote">
        Tests run on the same bounded simulation as the Simulate tab. They do not
        create a benchmark run and do not write to the corpus.
      </p>
    </div>
  );
}
