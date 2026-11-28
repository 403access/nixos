import { useMemo, useState } from "react";
import { api } from "../api";
import { useAsync } from "../hooks";
import type { LeaderboardRow } from "../../../src/types";
import { ms, num, pct, qualityTone, relative } from "../format";
import {
  Badge,
  Card,
  Empty,
  ErrorBox,
  LinkButton,
  Loading,
  Meter,
  Tabs,
} from "../components/ui";
import { PALETTE, ScatterPlot } from "../components/charts";

type Filter = "all" | "single" | "combo";

export default function LeaderboardView() {
  const data = useAsync(
    () => api<{ leaderboard: LeaderboardRow[] }>("/api/leaderboard"),
    [],
    { pollMs: 30_000 },
  );
  const [filter, setFilter] = useState<Filter>("all");
  const rows = useMemo(() => {
    const list = data.data?.leaderboard ?? [];
    return list.filter((row) => {
      if (filter === "single") return row.kind === "single";
      if (filter === "combo") return row.kind === "combo";
      return true;
    });
  }, [data.data, filter]);
  const points = rows
    .filter((row) => row.meanQuality !== null && row.meanLatencyMs !== null)
    .map((row, index) => ({
      label: row.engine,
      x: Math.max(1, row.meanLatencyMs ?? 1),
      y: row.meanQuality,
      color: PALETTE[index % PALETTE.length],
      pareto: row.pareto,
      detail: `${row.pagesWithIndependentReference} refs`,
    }));

  if (data.loading && !data.data) return <Loading label="Aggregating every run" />;

  return (
    <div className="stack">
      <div className="page-actions">
        <p className="lede">
          Cross-run leaderboard. Quality only includes independent references (sidecar
          ground truth or a usable PDF text layer). Consensus pseudo-references and
          reference-aware combos are excluded.
        </p>
        <LinkButton to="/new" variant="primary">New run</LinkButton>
      </div>
      <ErrorBox message={data.error} />

      <Card>
        <div className="toolbar">
          <Tabs
            active={filter}
            onChange={setFilter}
            tabs={[
              { id: "all", label: "All", count: data.data?.leaderboard.length },
              { id: "single", label: "Single engines", count: data.data?.leaderboard.filter((row) => row.kind === "single").length },
              { id: "combo", label: "Combinations", count: data.data?.leaderboard.filter((row) => row.kind === "combo").length },
            ]}
          />
        </div>
        {points.length > 0 ? (
          <ScatterPlot points={points} xLabel="mean latency per page across runs (log scale)" />
        ) : (
          <Empty title="No independent quality data yet">
            Add <code>.gt.md</code> sidecars or benchmark digital PDFs with a text layer.
            A consensus-only run is still listed with agreement, but not ranked here.
          </Empty>
        )}
      </Card>

      <Card title="All results">
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Engine</th>
                <th>Runs</th>
                <th>Pages</th>
                <th>Refs</th>
                <th>Char acc.</th>
                <th>CER</th>
                <th>Line F1</th>
                <th>Quality</th>
                <th>p50</th>
                <th>Pages/min</th>
                <th>Quality/s</th>
                <th>Wins</th>
                <th>Last run</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.engine} className={row.pareto ? "pareto-row" : ""}>
                  <td>
                    <strong>{row.engine.replace("combo:", "⌁ ")}</strong>
                    <div className="tag-row">
                      {row.kind === "combo" && <Badge tone="accent">combo</Badge>}
                      {row.pareto && <Badge tone="good">pareto</Badge>}
                    </div>
                  </td>
                  <td>{row.runs}</td>
                  <td>{row.pages}</td>
                  <td>{row.pagesWithIndependentReference}</td>
                  <td className={qualityTone(row.meanCharAccuracy)}>{pct(row.meanCharAccuracy)}</td>
                  <td>{row.meanCer === null ? "—" : `${(row.meanCer * 100).toFixed(2)}%`}</td>
                  <td>{pct(row.meanLineF1)}</td>
                  <td><Meter value={row.meanQuality} label={pct(row.meanQuality)} /></td>
                  <td>{ms(row.p50LatencyMs)}</td>
                  <td>{num(row.pagesPerMinute, 1)}</td>
                  <td>{num(row.qualityPerSecond, 2)}</td>
                  <td>{row.wins}</td>
                  <td>{relative(row.lastRunAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && <Empty title="No benchmark results yet" action={<LinkButton to="/new" variant="primary">Start a run</LinkButton>} />}
        </div>
      </Card>
    </div>
  );
}
