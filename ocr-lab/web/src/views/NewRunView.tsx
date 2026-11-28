import { useEffect, useMemo, useState } from "react";
import { api, post } from "../api";
import { navigate, useAsync, useSelection } from "../hooks";
import type {
  CorpusFile,
  PublicEngine,
  RunRow,
  StrategyId,
} from "../../../src/types";
import { bytes } from "../format";
import {
  Badge,
  Button,
  Card,
  CpuBadge,
  Empty,
  ErrorBox,
  Loading,
} from "../components/ui";

const STRATEGY_INFO: Record<StrategyId, { label: string; detail: string }> = {
  "best-jev": {
    label: "best-jev",
    detail: "Ask the Jev scorer to grade each candidate and keep the highest. Needs a scorer.",
  },
  consensus: {
    label: "consensus",
    detail: "Keep the candidate that agrees most with the other engines. Needs ≥3 results by default.",
  },
  cascade: {
    label: "cascade",
    detail: "Run cheap engines first; stop when the Jev score passes the threshold. Scorer required.",
  },
  "digital-first": {
    label: "digital-first",
    detail: "Use the PDF text layer when it is usable, otherwise fall back to the best scored engine.",
  },
  oracle: {
    label: "oracle",
    detail: "Upper bound: pick the best candidate using the reference. Never deployable.",
  },
};

export default function NewRunView({ query }: { query: URLSearchParams }) {
  const engines = useAsync(
    () => api<{ engines: PublicEngine[] }>("/api/engines?refresh=1"),
    [],
  );
  const files = useAsync(
    () => api<{ files: CorpusFile[]; total: number }>("/api/corpus?limit=250"),
    [],
  );
  const [name, setName] = useState("");
  const [engineIds, setEngineIds] = useState<string[]>([]);
  const [scorerId, setScorerId] = useState<string>("");
  const [strategies, setStrategies] = useState<StrategyId[]>([
    "best-jev",
    "consensus",
    "cascade",
    "digital-first",
  ]);
  const [referenceMode, setReferenceMode] = useState("auto");
  const [maxFiles, setMaxFiles] = useState(10);
  const [maxPagesPerFile, setMaxPagesPerFile] = useState(3);
  const [dpi, setDpi] = useState(180);
  const [concurrency, setConcurrency] = useState(1);
  const [threshold, setThreshold] = useState(0.8);
  const [consensusMin, setConsensusMin] = useState(3);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selection = useSelection();

  const available = engines.data?.engines ?? [];
  const ocrEngines = available.filter((engine) => !engine.scorer);
  const scorers = available.filter((engine) => engine.scorer);

  useEffect(() => {
    if (engineIds.length > 0) return;
    const ready = ocrEngines.filter(
      (engine) => engine.enabled && engine.cpu !== "not-feasible",
    );
    setEngineIds(ready.length > 0 ? ready.map((engine) => engine.id) : ["tesseract"]);
    const scorer = scorers.find((engine) => engine.enabled);
    if (scorer) setScorerId(scorer.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engines.data]);

  useEffect(() => {
    const ids = (query.get("files") ?? "")
      .split(",")
      .map((value) => Number.parseInt(value, 10))
      .filter((value) => Number.isFinite(value) && value > 0);
    if (ids.length > 0) selection.all(ids);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  const selectedFiles = selection.array;
  const chosen = selectedFiles.length > 0 ? selectedFiles : (files.data?.files ?? []).slice(0, maxFiles).map((file) => file.id);
  const estimatedPages = Math.min(chosen.length * maxPagesPerFile, 1000);
  const selectedEngineObjects = ocrEngines.filter((engine) => engineIds.includes(engine.id));
  const noScorer = strategies.some((strategy) => strategy === "best-jev" || strategy === "cascade") && !scorerId;

  const toggleEngine = (id: string) => {
    setEngineIds((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  };

  const toggleStrategy = (id: StrategyId) => {
    setStrategies((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  };

  const submit = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const result = await post<{ run: RunRow }>("/api/runs", {
        name: name || undefined,
        engineIds,
        strategies,
        scorerId: scorerId || null,
        referenceMode,
        fileIds: selectedFiles,
        maxFiles,
        maxPagesPerFile,
        dpi,
        concurrency,
        cascadeThreshold: threshold,
        consensusMinEngines: consensusMin,
      });
      navigate(`/runs/${result.run.id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSubmitting(false);
    }
  };

  if (engines.loading && !engines.data) return <Loading label="Reading engine catalog" />;

  return (
    <div className="stack">
      <div className="page-actions">
        <p className="lede">
          A run is a frozen page selection plus engines and strategies. It reads the
          corpus, renders pages into the cache, and never modifies the source file.
        </p>
        <Button variant="ghost" onClick={() => navigate("/corpus")}>Browse corpus →</Button>
      </div>
      <ErrorBox message={error} />
      {files.data && files.data.files.length === 0 && (
        <ErrorBox message="The corpus is empty. Scan /mnt/tank from the Corpus page first." />
      )}

      <div className="new-run-grid">
        <div className="stack">
          <Card title="Engines">
            <p className="muted">
              Single engines are benchmarked on every selected page. Scorers grade the
              candidates and never produce page text themselves.
            </p>
            <div className="engine-choice-grid">
              {ocrEngines.map((engine) => {
                const disabled = engine.cpu === "not-feasible";
                const active = engineIds.includes(engine.id);
                return (
                  <button
                    type="button"
                    key={engine.id}
                    className={`engine-choice ${active ? "active" : ""} ${disabled ? "disabled" : ""}`}
                    onClick={() => !disabled && toggleEngine(engine.id)}
                    disabled={disabled}
                  >
                    <div className="engine-choice-head">
                      <strong>{engine.label}</strong>
                      <span className={engine.availability.available ? "ready" : "not-ready"}>
                        {engine.availability.available ? "ready" : "offline"}
                      </span>
                    </div>
                    <div className="tag-row">
                      <CpuBadge cpu={engine.cpu} />
                      {!engine.enabled && <Badge tone="warn">disabled in config</Badge>}
                    </div>
                    <p>{engine.description}</p>
                    {engine.notes && <small>{engine.notes}</small>}
                  </button>
                );
              })}
            </div>
          </Card>

          <Card title="Strategies">
            <div className="strategy-grid">
              {(Object.keys(STRATEGY_INFO) as StrategyId[]).map((id) => {
                const info = STRATEGY_INFO[id];
                return (
                  <label
                    key={id}
                    className={`strategy-choice ${strategies.includes(id) ? "active" : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={strategies.includes(id)}
                      onChange={() => toggleStrategy(id)}
                    />
                    <span>
                      <strong>{info.label}</strong>
                      <small>{info.detail}</small>
                    </span>
                  </label>
                );
              })}
            </div>
            <div className="form-grid">
              <label>
                Scorer
                <select value={scorerId} onChange={(event) => setScorerId(event.target.value)}>
                  <option value="">none</option>
                  {scorers.map((scorer) => (
                    <option key={scorer.id} value={scorer.id}>
                      {scorer.label} {scorer.availability.available ? "" : "(offline)"}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Cascade threshold
                <input
                  type="number"
                  min="0"
                  max="1"
                  step="0.05"
                  value={threshold}
                  onChange={(event) => setThreshold(Number(event.target.value))}
                />
              </label>
              <label>
                Consensus minimum engines
                <input
                  type="number"
                  min="2"
                  max="10"
                  value={consensusMin}
                  onChange={(event) => setConsensusMin(Number(event.target.value))}
                />
              </label>
            </div>
            {noScorer && (
              <p className="warning-line">
                best-jev and cascade will record a clear “needs scorer” result until a Jev
                model is enabled. That is intentional: the lab shows the missing dependency
                instead of silently dropping the strategy.
              </p>
            )}
          </Card>

          <Card title="Page selection">
            {selection.selected.size > 0 ? (
              <p className="muted">
                {selection.selected.size} files explicitly selected.{" "}
                <button className="inline-link" onClick={() => selection.clear()}>
                  clear selection
                </button>
              </p>
            ) : (
              <p className="muted">
                No explicit selection: the first {maxFiles} corpus files by path are used.
                Select files on the Corpus page or from the list below.
              </p>
            )}
            {files.error && <ErrorBox message={files.error} />}
            <div className="file-picker">
              {(files.data?.files ?? []).slice(0, 60).map((file) => (
                <label key={file.id} className={selection.has(file.id) ? "file-row active" : "file-row"}>
                  <input
                    type="checkbox"
                    checked={selection.has(file.id)}
                    onChange={() => selection.toggle(file.id)}
                  />
                  <span className="file-name">{file.relPath}</span>
                  <span className="file-meta">{file.ext} · {bytes(file.size)}</span>
                  <span className="file-meta">{file.pages}p</span>
                </label>
              ))}
            </div>
          </Card>
        </div>

        <div className="stack">
          <Card title="Run settings">
            <div className="form-stack">
              <label>
                Run name
                <input
                  value={name}
                  placeholder="e.g. invoices — CPU baseline"
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <label>
                Reference mode
                <select
                  value={referenceMode}
                  onChange={(event) => setReferenceMode(event.target.value)}
                >
                  <option value="auto">auto — sidecar, then PDF text layer</option>
                  <option value="sidecar">sidecar ground truth only</option>
                  <option value="pdf-text">PDF text layer</option>
                  <option value="consensus">cross-engine consensus only</option>
                  <option value="none">none — quantity only</option>
                </select>
              </label>
              <div className="form-grid">
                <label>
                  Max files
                  <input
                    type="number"
                    min="1"
                    max="500"
                    value={maxFiles}
                    onChange={(event) => setMaxFiles(Number(event.target.value))}
                    disabled={selection.selected.size > 0}
                  />
                </label>
                <label>
                  Pages per file
                  <input
                    type="number"
                    min="1"
                    max="50"
                    value={maxPagesPerFile}
                    onChange={(event) => setMaxPagesPerFile(Number(event.target.value))}
                  />
                </label>
                <label>
                  DPI
                  <input
                    type="number"
                    min="72"
                    max="600"
                    step="10"
                    value={dpi}
                    onChange={(event) => setDpi(Number(event.target.value))}
                  />
                </label>
                <label>
                  Concurrency
                  <input
                    type="number"
                    min="1"
                    max="8"
                    value={concurrency}
                    onChange={(event) => setConcurrency(Number(event.target.value))}
                  />
                </label>
              </div>
              <div className="selection-summary">
                <div>
                  <span>Estimated pages</span>
                  <strong>{estimatedPages}</strong>
                </div>
                <div>
                  <span>Files</span>
                  <strong>{chosen.length}</strong>
                </div>
                <div>
                  <span>Engine calls</span>
                  <strong>{chosen.length * maxPagesPerFile * engineIds.length}</strong>
                </div>
              </div>
              <p className="footnote">
                CPU inference is serial by default. Raising concurrency usually makes the
                wall clock worse when one model server owns every core.
              </p>
              <Button
                variant="primary"
                onClick={submit}
                disabled={submitting || engineIds.length === 0 || chosen.length === 0}
              >
                {submitting ? "Starting run…" : "Start CPU run"}
              </Button>
            </div>
          </Card>

          <Card title="Selected engines">
            {selectedEngineObjects.length === 0 && <Empty title="Pick at least one engine" />}
            <div className="selected-engine-list">
              {selectedEngineObjects.map((engine) => (
                <div key={engine.id}>
                  <div>
                    <strong>{engine.label}</strong>
                    <small>{engine.availability.detail}</small>
                  </div>
                  <span className={engine.availability.available ? "ready" : "not-ready"}>
                    {engine.availability.available ? "ready" : "offline"}
                  </span>
                </div>
              ))}
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
