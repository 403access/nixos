import { api } from "../api";
import { useAsync } from "../hooks";
import type {
  EngineAvailability,
  LeaderboardRow,
  PublicEngine,
  RunRow,
  Stats,
} from "../../../src/types";
import { bytes, date, ms, num, pct, relative } from "../format";
import {
  Badge,
  Card,
  CpuBadge,
  Empty,
  ErrorBox,
  LinkButton,
  Loading,
  Progress,
  StatusBadge,
} from "../components/ui";
import { ScatterPlot, PALETTE } from "../components/charts";

export default function OverviewView() {
  const stats = useAsync(() => api<Stats>("/api/stats"), [], { pollMs: 20_000 });
  const runs = useAsync(() => api<{ runs: RunRow[] }>("/api/runs?limit=8"), [], {
    pollMs: 5000,
  });
  const leaderboard = useAsync(
    () => api<{ leaderboard: LeaderboardRow[] }>("/api/leaderboard"),
    [],
    { pollMs: 30_000 },
  );
  const engines = useAsync(
    () => api<{ engines: PublicEngine[] }>("/api/engines"),
    [],
    { pollMs: 60_000 },
  );

  if (stats.loading && !stats.data) return <Loading label="Opening the lab" />;
  if (stats.error) return <ErrorBox message={stats.error} />;
  const s = stats.data;
  if (!s) return null;

  const top = (leaderboard.data?.leaderboard ?? []).slice(0, 8);
  const points = top
    .filter((row) => row.meanQuality !== null && row.meanLatencyMs !== null)
    .map((row, index) => ({
      label: row.engine,
      x: row.meanLatencyMs ?? 1,
      y: row.meanQuality,
      color: PALETTE[index % PALETTE.length],
      pareto: row.pareto,
      detail: `${row.pages} pages`,
    }));

  return (
    <div className="stack">
      <div className="stat-grid">
        <div className="stat-card">
          <span className="stat-kicker">Corpus</span>
          <strong>{s.files.toLocaleString()}</strong>
          <span>{bytes(s.indexedBytes)} · {s.pages.toLocaleString()} pages</span>
        </div>
        <div className="stat-card">
          <span className="stat-kicker">Runs</span>
          <strong>{s.runs}</strong>
          <span>{s.completedRuns} completed · {s.results.toLocaleString()} results</span>
        </div>
        <div className="stat-card">
          <span className="stat-kicker">Reference coverage</span>
          <strong>{s.pages > 0 ? pct(s.pagesWithReference / s.pages, 0) : "—"}</strong>
          <span>{s.pagesWithReference.toLocaleString()} pages with a reference</span>
        </div>
        <div className="stat-card">
          <span className="stat-kicker">CPU engines</span>
          <strong>
            {s.enginesAvailable}
            <em>/{s.enginesTotal}</em>
          </strong>
          <span>local · loopback only</span>
        </div>
      </div>

      <div className="grid-2">
        <Card
          title="Quality vs. cost of compute"
          action={<LinkButton to="/leaderboard" variant="ghost">Full leaderboard →</LinkButton>}
        >
          {points.length > 0 ? (
            <>
              <ScatterPlot points={points} xLabel="mean latency per page (log scale)" />
              <p className="footnote">
                Higher and further left is better. The dashed line is the Pareto frontier;
                only independent references (sidecar ground truth or the PDF text layer)
                enter the quality axis.
              </p>
            </>
          ) : (
            <Empty
              title="No scored results yet"
              action={<LinkButton to="/new" variant="primary">Start the first run</LinkButton>}
            >
              Scan the corpus, choose engines, and OCR Lab will fill this chart with
              measured CER, latency and reference coverage.
            </Empty>
          )}
        </Card>

        <Card title="Engine readiness" action={<LinkButton to="/engines" variant="ghost">Details →</LinkButton>}>
          <div className="engine-mini-list">
            {(engines.data?.engines ?? []).map((engine) => (
              <div className="engine-mini" key={engine.id}>
                <div>
                  <strong>{engine.label}</strong>
                  <div className="engine-mini-meta">
                    <CpuBadge cpu={engine.cpu} />
                    <Availability availability={engine.availability} />
                  </div>
                </div>
                <span className="engine-mini-detail">{engine.availability.detail}</span>
              </div>
            ))}
            {!engines.data && <Loading label="Checking engines" />}
          </div>
        </Card>
      </div>

      <Card
        title="Recent runs"
        action={<LinkButton to="/new" variant="primary">New run</LinkButton>}
      >
        {runs.error && <ErrorBox message={runs.error} />}
        {runs.data?.runs.length === 0 && (
          <Empty
            title="No benchmark runs"
            action={<LinkButton to="/corpus" variant="primary">Scan the corpus</LinkButton>}
          >
            Start by scanning <code>{s.tankRoot}</code>. The lab only reads it and caches
            page renders under <code>{s.dataDir}</code>.
          </Empty>
        )}
        {runs.data && runs.data.runs.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Status</th>
                  <th>Progress</th>
                  <th>Engines</th>
                  <th>Created</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {runs.data.runs.map((run) => (
                  <tr key={run.id}>
                    <td>
                      <a className="table-link" href={`#/runs/${run.id}`}>
                        {run.name}
                      </a>
                      <div className="subline">#{run.id}</div>
                    </td>
                    <td>
                      <StatusBadge status={run.status} />
                    </td>
                    <td className="progress-cell">
                      <Progress
                        value={run.processedPages}
                        max={run.totalPages}
                        label={`${run.processedPages}/${run.totalPages || "?"}`}
                      />
                    </td>
                    <td>
                      <div className="tag-row">
                        {run.engineIds.slice(0, 4).map((engine) => (
                          <Badge key={engine}>{engine}</Badge>
                        ))}
                        {run.engineIds.length > 4 && (
                          <Badge>+{run.engineIds.length - 4}</Badge>
                        )}
                      </div>
                    </td>
                    <td title={date(run.createdAt)}>{relative(run.createdAt)}</td>
                    <td>
                      <a className="inline-link" href={`#/runs/${run.id}`}>
                        Open →
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="grid-3">
        <Card title="Reference strategy" className="compact-card">
          <p className="muted">
            OCR Lab never pretends an unlabeled page has ground truth. Quality is only
            scored against sidecar <code>.gt.md</code> files or a usable PDF text layer.
            Cross-engine consensus is shown as agreement, not accuracy.
          </p>
          <Badge tone="good">CER / WER</Badge> <Badge tone="ok">line F1</Badge>{" "}
          <Badge tone="warn">table proxy</Badge>
        </Card>
        <Card title="Combination strategies" className="compact-card">
          <p className="muted">
            Run single engines, then compare <strong>best-jev</strong>,{" "}
            <strong>consensus</strong>, <strong>cascade</strong>,{" "}
            <strong>digital-first</strong> and an <strong>oracle</strong> upper bound
            on the same pages.
          </p>
          <LinkButton to="/new" variant="ghost">Configure a run →</LinkButton>
        </Card>
        <Card title="CPU honesty" className="compact-card">
          <p className="muted">
            Unlimited-OCR 2 is documented as out of scope: its upstream serving path needs
            CUDA and a custom SGLang wheel. OCRia-1 (4B) is marked experimental, not
            silently recommended for interactive use.
          </p>
          <LinkButton to="/engines" variant="ghost">Read the matrix →</LinkButton>
        </Card>
      </div>
    </div>
  );
}

function Availability({ availability }: { availability: EngineAvailability }) {
  return (
    <span className={availability.available ? "ready" : "not-ready"}>
      {availability.available ? "ready" : "unavailable"}
    </span>
  );
}
