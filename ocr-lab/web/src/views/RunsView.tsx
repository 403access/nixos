import { useMemo, useState } from "react";
import { api } from "../api";
import { useAsync } from "../hooks";
import type { RunRow } from "../../../src/types";
import { date, relative } from "../format";
import {
  Badge,
  Button,
  Card,
  Empty,
  ErrorBox,
  LinkButton,
  Loading,
  Progress,
  StatusBadge,
  Tabs,
} from "../components/ui";

type Filter = "all" | "running" | "done" | "failed";

export default function RunsView() {
  const runs = useAsync(() => api<{ runs: RunRow[] }>("/api/runs?limit=100"), [], {
    pollMs: 3000,
  });
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const list = runs.data?.runs ?? [];
    return list.filter((run) => {
      if (filter === "running" && !["running", "queued"].includes(run.status)) return false;
      if (filter === "done" && run.status !== "done") return false;
      if (filter === "failed" && !["failed", "cancelled"].includes(run.status)) return false;
      if (query && !run.name.toLowerCase().includes(query.toLowerCase())) return false;
      return true;
    });
  }, [runs.data, filter, query]);

  if (runs.loading && !runs.data) return <Loading label="Loading runs" />;

  return (
    <div className="stack">
      <div className="page-actions">
        <div>
          <p className="lede">
            Every run is reproducible from the stored page selection, engine list,
            reference mode and parameters. Results are immutable except for status.
          </p>
        </div>
        <LinkButton to="/new" variant="primary">New run</LinkButton>
      </div>
      <ErrorBox message={runs.error} />
      <Card>
        <div className="toolbar">
          <Tabs
            active={filter}
            onChange={setFilter}
            tabs={[
              { id: "all", label: "All", count: runs.data?.runs.length },
              {
                id: "running",
                label: "Active",
                count: runs.data?.runs.filter((run) => ["running", "queued"].includes(run.status)).length,
              },
              {
                id: "done",
                label: "Done",
                count: runs.data?.runs.filter((run) => run.status === "done").length,
              },
              {
                id: "failed",
                label: "Failed",
                count: runs.data?.runs.filter((run) => ["failed", "cancelled"].includes(run.status)).length,
              },
            ]}
          />
          <input
            className="input"
            placeholder="Filter runs…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <Button variant="ghost" onClick={runs.reload}>Refresh</Button>
        </div>
        {filtered.length === 0 ? (
          <Empty
            title="No runs here"
            action={<LinkButton to="/new" variant="primary">Configure a run</LinkButton>}
          >
            Run a benchmark against the corpus, then compare engines and combinations here.
          </Empty>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Status</th>
                  <th>Progress</th>
                  <th>Engines</th>
                  <th>Strategies</th>
                  <th>Reference</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((run) => (
                  <tr key={run.id}>
                    <td>
                      <a className="table-link" href={`#/runs/${run.id}`}>{run.name}</a>
                      <div className="subline">#{run.id} · {run.config.dpi} DPI · {run.config.maxPagesPerFile} pages/file</div>
                    </td>
                    <td><StatusBadge status={run.status} /></td>
                    <td className="progress-cell">
                      <Progress
                        value={run.processedPages}
                        max={run.totalPages}
                        label={`${run.processedPages}/${run.totalPages || "?"}`}
                      />
                      {run.failedPages > 0 && <div className="subline warn">{run.failedPages} failed</div>}
                    </td>
                    <td>
                      <div className="tag-row">
                        {run.engineIds.map((engine) => <Badge key={engine}>{engine}</Badge>)}
                      </div>
                    </td>
                    <td>
                      <div className="tag-row">
                        {run.strategies.map((strategy) => <Badge key={strategy} tone="accent">{strategy}</Badge>)}
                      </div>
                    </td>
                    <td><Badge>{run.config.referenceMode}</Badge></td>
                    <td title={date(run.createdAt)}>{relative(run.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
