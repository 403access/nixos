import { useMemo, useState } from "react";
import { api, downloadUrl, post } from "../api";
import { useAsync } from "../hooks";
import type { RunDetail, RunPageRow } from "../../../src/types";
import { date, ms, num, pct, qualityTone, relative } from "../format";
import {
  Badge,
  Button,
  Card,
  Empty,
  ErrorBox,
  LinkButton,
  Loading,
  Meter,
  Progress,
  Stat,
  StatusBadge,
  Tabs,
} from "../components/ui";
import { PALETTE, ScatterPlot } from "../components/charts";

type Tab = "leaderboard" | "strategies" | "pages" | "classes";

export default function RunView({ runId }: { runId: number }) {
  const detail = useAsync(() => api<RunDetail>(`/api/runs/${runId}`), [runId], {
    pollMs: 2500,
  });
  const pages = useAsync(
    () => api<{ pages: RunPageRow[] }>(`/api/runs/${runId}/pages?limit=300`),
    [runId],
    { pollMs: 5000 },
  );
  const [tab, setTab] = useState<Tab>("leaderboard");
  const [busy, setBusy] = useState(false);

  const run = detail.data?.run;
  const aggregates = detail.data?.aggregates ?? [];
  const best = useMemo(
    () =>
      [...aggregates]
        .filter((row) => row.meanQuality !== null)
        .sort((a, b) => (b.meanQuality ?? 0) - (a.meanQuality ?? 0))[0] ?? null,
    [aggregates],
  );

  if (detail.loading && !detail.data) return <Loading label="Loading run" />;
  if (detail.error) return <ErrorBox message={detail.error} />;
  if (!detail.data || !run) return null;

  const points = aggregates
    .filter((row) => row.meanQuality !== null && row.meanLatencyMs !== null)
    .map((row, index) => ({
      label: row.engine,
      x: Math.max(1, row.meanLatencyMs ?? 1),
      y: row.meanQuality,
      color: PALETTE[index % PALETTE.length],
      pareto: row.pareto,
      detail: `${row.pagesWithIndependentReference} independent refs`,
    }));

  const cancel = async () => {
    setBusy(true);
    try {
      await post(`/api/runs/${runId}/cancel`, {});
      detail.reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <div className="run-hero">
        <div>
          <div className="tag-row">
            <StatusBadge status={run.status} />
            <Badge tone="accent">{run.config.referenceMode} reference</Badge>
            <Badge>{run.config.dpi} DPI</Badge>
            <Badge>{run.config.concurrency}× concurrency</Badge>
          </div>
          <h2 className="run-title">{run.name}</h2>
          <p className="muted">
            Started {date(run.startedAt)} · {run.totalPages} planned pages ·{" "}
            {detail.data.files} files · scorer {run.config.scorerId ?? "none"}
          </p>
        </div>
        <div className="run-actions">
          <a className="button button-ghost" href={downloadUrl(`/api/runs/${runId}/export`)}>
            Export JSON
          </a>
          <a className="button button-ghost" href={downloadUrl(`/api/runs/${runId}/results.csv`)}>
            CSV
          </a>
          {["queued", "running"].includes(run.status) && (
            <Button variant="danger" onClick={cancel} disabled={busy}>
              {busy ? "Cancelling…" : "Cancel run"}
            </Button>
          )}
        </div>
      </div>

      {run.error && <ErrorBox message={run.error} />}
      {detail.data.run.status === "running" && (
        <Card>
          <Progress
            value={run.processedPages}
            max={run.totalPages}
            label={`${run.processedPages}/${run.totalPages} pages · ${run.failedPages} failed`}
          />
        </Card>
      )}

      <div className="stat-grid four">
        <Stat label="Best quality" value={best ? pct(best.meanQuality) : "—"} hint={best?.engine ?? "no independent reference"} />
        <Stat label="Fastest scored" value={fastest(aggregates)} hint="mean latency per page" />
        <Stat label="Pages with a reference" value={detail.data.pagesWithReference} hint="resolved on this run, all sources" />
        <Stat label="Total engine errors" value={sum(aggregates, "errors")} hint="errors are stored per result" />
      </div>

      <div className="grid-2">
        <Card title="Quality / latency frontier">
          {points.length > 0 ? (
            <>
              <ScatterPlot points={points} xLabel="mean latency per page (log scale)" />
              <p className="footnote">
                Combos have a <code>combo:</code> prefix. The oracle is an upper bound and
                is excluded from the frontier; consensus references are excluded from the
                quality axis.
              </p>
            </>
          ) : (
            <Empty title="No independently scored results">
              Add sidecar ground truth or use a PDF with a text layer. Consensus-only runs
              report agreement, not accuracy.
            </Empty>
          )}
        </Card>
        <Card title="What this run found">
          <div className="insight-list">
            {best && (
              <div className="insight">
                <span className="insight-number">01</span>
                <div>
                  <strong>{best.engine}</strong> leads on quality with{" "}
                  {pct(best.meanQuality)} char accuracy
                  {best.meanLatencyMs !== null && ` at ${ms(best.meanLatencyMs)}/page`}.
                </div>
              </div>
            )}
            {aggregates
              .filter((row) => row.kind === "combo" && row.meanQuality !== null && !row.engine.includes("oracle"))
              .slice(0, 3)
              .map((row, index) => (
                <div className="insight" key={row.engine}>
                  <span className="insight-number">0{index + 2}</span>
                  <div>
                    <strong>{row.engine.replace("combo:", "")}</strong> scores{" "}
                    {pct(row.meanQuality)} across {row.pagesWithIndependentReference} pages
                    {row.meanLatencyMs !== null && ` · ${ms(row.meanLatencyMs)}/page`}.
                  </div>
                </div>
              ))}
            {best === null && (
              <p className="muted">
                This run has no independent reference. Its results are still useful for
                latency, output shape, failures and cross-engine agreement.
              </p>
            )}
          </div>
        </Card>
      </div>

      <Card>
        <div className="toolbar">
          <Tabs
            active={tab}
            onChange={setTab}
            tabs={[
              { id: "leaderboard", label: "Leaderboard", count: aggregates.length },
              { id: "strategies", label: "Strategies", count: detail.data.strategySummary.length },
              { id: "classes", label: "Page classes", count: detail.data.byClass.length },
              { id: "pages", label: "Pages", count: pages.data?.pages.length },
            ]}
          />
          <Button variant="ghost" onClick={() => { detail.reload(); pages.reload(); }}>
            Refresh
          </Button>
        </div>

        {tab === "leaderboard" && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Engine</th>
                  <th>Pages</th>
                  <th>Char acc.</th>
                  <th>CER</th>
                  <th>Line F1</th>
                  <th>Table F1</th>
                  <th>Quality</th>
                  <th>p50</th>
                  <th>p95</th>
                  <th>Pages/min</th>
                  <th>Wins</th>
                  <th>Errors</th>
                </tr>
              </thead>
              <tbody>
                {aggregates.map((row) => (
                  <tr key={row.engine} className={row.pareto ? "pareto-row" : ""}>
                    <td>
                      <strong>{row.engine.replace("combo:", "⌁ ")}</strong>
                      <div className="tag-row">
                        {row.kind === "combo" && <Badge tone="accent">combo</Badge>}
                        {row.pareto && <Badge tone="good">pareto</Badge>}
                      </div>
                    </td>
                    <td>
                      {row.pages}
                      <div className="subline">{row.pagesWithIndependentReference} refs</div>
                    </td>
                    <td className={qualityTone(row.meanCharAccuracy)}>{pct(row.meanCharAccuracy)}</td>
                    <td>{row.meanCer === null ? "—" : `${(row.meanCer * 100).toFixed(2)}%`}</td>
                    <td>{row.meanLineF1 === null ? "—" : pct(row.meanLineF1)}</td>
                    <td>{row.meanTableF1 === null ? "—" : pct(row.meanTableF1)}</td>
                    <td>
                      <Meter value={row.meanQuality} label={pct(row.meanQuality)} />
                    </td>
                    <td>{ms(row.p50LatencyMs)}</td>
                    <td>{ms(row.p95LatencyMs)}</td>
                    <td>{num(row.pagesPerMinute, 1)}</td>
                    <td>{row.wins}</td>
                    <td className={row.errors > 0 ? "bad" : ""}>{row.errors}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {aggregates.length === 0 && (
              <Empty title="No results yet">
                The run is still materializing pages, or every engine failed.
              </Empty>
            )}
          </div>
        )}

        {tab === "strategies" && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Strategy</th>
                  <th>Pages</th>
                  <th>Quality</th>
                  <th>Mean latency</th>
                  <th>Selected engines</th>
                </tr>
              </thead>
              <tbody>
                {detail.data.strategySummary.map((row) => (
                  <tr key={row.strategy}>
                    <td><strong>{row.strategy}</strong></td>
                    <td>{row.pages}</td>
                    <td>{pct(row.meanQuality)}</td>
                    <td>{ms(row.meanLatencyMs)}</td>
                    <td>
                      <div className="tag-row">
                        {Object.entries(row.selectedEngines).map(([engine, count]) => (
                          <Badge key={engine}>{engine} × {count}</Badge>
                        ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="footnote">
              Cascade and best-jev include scorer latency. Consensus latency sums the
              candidate engines because CPU inference is assumed sequential. Oracle is
              deliberately contaminated: it uses the reference to pick a winner.
            </p>
          </div>
        )}

        {tab === "classes" && <ClassTable rows={detail.data.byClass} />}

        {tab === "pages" && (
          <>
            {pages.error && <ErrorBox message={pages.error} />}
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>File / page</th>
                    <th>Class</th>
                    <th>Reference</th>
                    <th>Status</th>
                    <th>Results</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {(pages.data?.pages ?? []).map((page) => (
                    <tr key={page.pageId}>
                      <td>
                        <a className="table-link" href={`#/runs/${runId}/pages/${page.pageId}`}>
                          {page.relPath}
                        </a>
                        <div className="subline">page {page.pageNo}</div>
                      </td>
                      <td><Badge>{page.pageClass ?? "—"}</Badge></td>
                      <td><Badge tone={page.refSource ? "ok" : "warn"}>{page.refSource ?? "none"}</Badge></td>
                      <td><StatusBadge status={page.status} /></td>
                      <td>{page.status === "done" ? run.engineIds.length + run.strategies.length : "—"}</td>
                      <td>
                        <a className="inline-link" href={`#/runs/${runId}/pages/${page.pageId}`}>
                          Inspect →
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Card>

      <Card title="Run parameters">
        <pre className="json-block">{JSON.stringify(run.config, null, 2)}</pre>
      </Card>
    </div>
  );
}

function fastest(rows: RunDetail["aggregates"]): string {
  const candidates = rows
    .filter(
      (row) =>
        row.meanLatencyMs !== null &&
        row.meanLatencyMs > 0 &&
        row.errors === 0 &&
        !row.engine.includes("oracle"),
    )
    .sort((a, b) => (a.meanLatencyMs ?? 1e12) - (b.meanLatencyMs ?? 1e12));
  const first = candidates[0];
  return first ? `${first.engine} · ${ms(first.meanLatencyMs)}` : "—";
}

function sum(rows: RunDetail["aggregates"], key: "pagesWithIndependentReference" | "errors"): number {
  return rows.reduce((total, row) => total + row[key], 0);
}

function ClassTable({ rows }: { rows: RunDetail["byClass"] }) {
  const classes = [...new Set(rows.map((row) => row.pageClass))];
  const engines = [...new Set(rows.map((row) => row.engine))];
  return (
    <div className="table-wrap">
      <table className="matrix">
        <thead>
          <tr>
            <th>Page class</th>
            {engines.map((engine) => <th key={engine}>{engine.replace("combo:", "⌁ ")}</th>)}
          </tr>
        </thead>
        <tbody>
          {classes.map((pageClass) => (
            <tr key={pageClass}>
              <td><strong>{pageClass}</strong></td>
              {engines.map((engine) => {
                const cell = rows.find((row) => row.pageClass === pageClass && row.engine === engine);
                return (
                  <td key={engine}>
                    {cell?.meanQuality !== null && cell?.meanQuality !== undefined ? (
                      <span className={`matrix-cell ${qualityTone(cell.meanQuality)}`}>
                        {pct(cell.meanQuality, 0)}
                        <small>{cell.pages}p</small>
                      </span>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="footnote">
        Page classes are lightweight heuristics (table, formula, dense, short, scanned).
        They show where a model’s strengths cluster, not a layout benchmark.
      </p>
      {rows.length === 0 && <Empty title="No class breakdown">Run more pages with independent references.</Empty>}
    </div>
  );
}
