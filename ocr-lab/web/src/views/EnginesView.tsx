import { api } from "../api";
import { useAsync } from "../hooks";
import type { PublicEngine } from "../../../src/types";
import {
  Badge,
  Card,
  CpuBadge,
  Empty,
  ErrorBox,
  Loading,
} from "../components/ui";

export default function EnginesView() {
  const engines = useAsync(
    () => api<{ engines: PublicEngine[] }>("/api/engines?refresh=1"),
    [],
  );

  if (engines.loading && !engines.data) return <Loading label="Probing local engines" />;

  const list = engines.data?.engines ?? [];
  const available = list.filter((engine) => engine.availability.available);

  return (
    <div className="stack">
      <div className="page-actions">
        <p className="lede">
          Every engine is local: a subprocess in this container or a loopback HTTP server
          on the same CPU. Nothing is sent to a cloud API. Non-loopback URLs are rejected
          unless both <code>OCR_LAB_ALLOW_REMOTE=1</code> and a token are configured.
        </p>
        <button className="button button-ghost" onClick={engines.reload}>Probe again</button>
      </div>
      <ErrorBox message={engines.error} />

      <div className="stat-grid four">
        <div className="stat-card">
          <span className="stat-kicker">Registered</span>
          <strong>{list.length}</strong>
          <span>parsers and scorers</span>
        </div>
        <div className="stat-card">
          <span className="stat-kicker">Ready</span>
          <strong>{available.length}</strong>
          <span>responded locally</span>
        </div>
        <div className="stat-card">
          <span className="stat-kicker">CPU-native</span>
          <strong>{list.filter((engine) => engine.cpu === "native").length}</strong>
          <span>Tesseract, OCRia-nano</span>
        </div>
        <div className="stat-card">
          <span className="stat-kicker">Out of scope</span>
          <strong>{list.filter((engine) => engine.cpu === "not-feasible").length}</strong>
          <span>documented, not benchmarked</span>
        </div>
      </div>

      {list.length === 0 && <Empty title="No engines registered" />}
      <div className="engine-grid">
        {list.map((engine) => (
          <Card key={engine.id} className={`engine-card ${engine.availability.available ? "ready-card" : ""}`}>
            <div className="engine-card-head">
              <div>
                <h2>{engine.label}</h2>
                <code>{engine.id}</code>
              </div>
              <span className={engine.availability.available ? "ready" : "not-ready"}>
                {engine.availability.available ? "ready" : "unavailable"}
              </span>
            </div>
            <div className="tag-row">
              <CpuBadge cpu={engine.cpu} />
              {engine.scorer && <Badge tone="warn">scorer</Badge>}
              {engine.enabled ? <Badge tone="ok">enabled</Badge> : <Badge>disabled</Badge>}
              {engine.kind === "openai" && <Badge>OpenAI-compatible</Badge>}
              {engine.kind === "bridge" && <Badge>HTTP bridge</Badge>}
              {engine.kind === "tesseract" && <Badge>CLI</Badge>}
            </div>
            <p>{engine.description}</p>
            {engine.notes && <p className="engine-note">{engine.notes}</p>}
            <div className="engine-detail">
              <span>Endpoint</span>
              <code>{engine.baseUrl ?? "local subprocess"}</code>
              {engine.model && (
                <>
                  <span>Model</span>
                  <code>{engine.model}</code>
                </>
              )}
              <span>Status</span>
              <span>{engine.availability.detail}</span>
            </div>
            {!engine.enabled && engine.cpu !== "not-feasible" && (
              <div className="setup">
                <span>Enable locally</span>
                <code>{enableHint(engine)}</code>
              </div>
            )}
            {engine.cpu === "not-feasible" && (
              <div className="setup danger">
                <span>Why it is not in the benchmark</span>
                <p>{engine.reason}</p>
              </div>
            )}
          </Card>
        ))}
      </div>

      <Card title="CPU feasibility matrix">
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Model</th>
                <th>Parameters</th>
                <th>CPU path</th>
                <th>Default</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Tesseract 5</td>
                <td>—</td>
                <td><Badge tone="good">native</Badge></td>
                <td>enabled</td>
                <td>Current tank-index baseline; fast and offline.</td>
              </tr>
              <tr>
                <td>OCRia-nano-1</td>
                <td>8.1M</td>
                <td><Badge tone="good">native</Badge></td>
                <td>opt-in</td>
                <td>HF bridge by default; use a GGUF/Ollama release if one is published.</td>
              </tr>
              <tr>
                <td>OCRia-1</td>
                <td>4B</td>
                <td><Badge tone="warn">experimental</Badge></td>
                <td>opt-in</td>
                <td>Quantized CPU inference is a batch job; 6–10 GB RAM and minutes/page.</td>
              </tr>
              <tr>
                <td>MiniCPM-OCR 1.0</td>
                <td>1.3B</td>
                <td><Badge tone="ok">small</Badge></td>
                <td>opt-in</td>
                <td>Ollama/llama.cpp GGUF; whole-page Markdown prompt for comparability.</td>
              </tr>
              <tr>
                <td>MiniCPM-OCR Jev</td>
                <td>2B</td>
                <td><Badge tone="ok">small</Badge></td>
                <td>opt-in</td>
                <td>Scorer only; grades text/table/formula fidelity.</td>
              </tr>
              <tr>
                <td>Unlimited-OCR 2</td>
                <td>—</td>
                <td><Badge tone="bad">not feasible</Badge></td>
                <td>skipped</td>
                <td>Upstream needs CUDA + a customized SGLang wheel; no CPU backend.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

function enableHint(engine: PublicEngine): string {
  switch (engine.id) {
    case "ocria-nano-1":
      return "OCR_LAB_OCRIA_NANO=1  # start the bridges/ service first";
    case "ocria-1":
      return "OCR_LAB_OCRIA=1 OCR_LAB_OCRIA_MODEL=ocria-1  # ollama pull first";
    case "minicpm-ocr-1":
      return "OCR_LAB_MINICPM=1 OCR_LAB_MINICPM_MODEL=minicpm-ocr:latest";
    case "minicpm-jev":
      return "OCR_LAB_JEV=1 OCR_LAB_JEV_MODEL=minicpm-ocr-jev:latest";
    default:
      return `enable ${engine.id} in OCR_LAB_CONFIG`;
  }
}
