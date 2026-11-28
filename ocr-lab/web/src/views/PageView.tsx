import { useMemo, useState } from "react";
import { api, downloadUrl } from "../api";
import { useAsync } from "../hooks";
import type { PageResultView, RunPageRow } from "../../../src/types";
import { ms, pct, qualityTone } from "../format";
import {
  Badge,
  Card,
  Empty,
  ErrorBox,
  KeyValue,
  LinkButton,
  Loading,
  Meter,
  Tabs,
} from "../components/ui";
import { DiffView } from "../components/diff";

export default function PageView({ runId, pageId }: { runId: number; pageId: number }) {
  const page = useAsync(
    () => api<PageResultView>(`/api/runs/${runId}/page/${pageId}`),
    [runId, pageId],
  );
  const siblings = useAsync(
    () => api<{ pages: RunPageRow[] }>(`/api/runs/${runId}/pages?limit=2000`),
    [runId],
  );
  const [tab, setTab] = useState<string>("reference");

  const view = page.data;
  const results = view?.results ?? [];
  const reference = view?.refText ?? null;
  const selected =
    tab === "reference"
      ? null
      : results.find((result) => result.engine === tab) ?? results[0] ?? null;

  const index = siblings.data?.pages.findIndex((row) => row.pageId === pageId) ?? -1;
  const previous = index > 0 ? siblings.data?.pages[index - 1] : undefined;
  const next =
    index >= 0 && index < (siblings.data?.pages.length ?? 0) - 1
      ? siblings.data?.pages[index + 1]
      : undefined;

  const scoreFor = (engine: string) =>
    view?.scores.find((score) => score.target === engine && score.score !== null);

  const tabs = useMemo(
    () => [
      { id: "reference", label: "Reference", count: reference ? 1 : 0 },
      ...results.map((result) => ({
        id: result.engine,
        label: result.engine.replace("combo:", "⌁ "),
        count: result.error ? 0 : 1,
      })),
      { id: "diff", label: "Diff" },
    ],
    [reference, results],
  );

  if (page.loading && !page.data) return <Loading label="Loading page" />;
  if (page.error) return <ErrorBox message={page.error} />;
  if (!view) return null;

  return (
    <div className="stack">
      <div className="page-actions">
        <div>
          <div className="tag-row">
            <Badge>{view.pageClass ?? "unclassified"}</Badge>
            <Badge tone={view.refSource ? "ok" : "warn"}>{view.refSource ?? "no reference"}</Badge>
            {view.refConfidence !== null && (
              <Badge>confidence {pct(view.refConfidence, 0)}</Badge>
            )}
            <Badge>page {view.pageNo}</Badge>
          </div>
          <h2 className="run-title">{view.relPath}</h2>
          <p className="muted">
            {view.width && view.height ? `${view.width}×${view.height}px · ` : ""}
            {results.length} engine results · run #{runId}
          </p>
        </div>
        <div className="run-actions">
          <LinkButton to={`/runs/${runId}`} variant="ghost">← Run</LinkButton>
          {previous && (
            <LinkButton to={`/runs/${runId}/pages/${previous.pageId}`} variant="ghost">← Previous</LinkButton>
          )}
          {next && (
            <LinkButton to={`/runs/${runId}/pages/${next.pageId}`} variant="ghost">Next →</LinkButton>
          )}
        </div>
      </div>

      <div className="inspector">
        <Card title="Page image" className="image-card">
          {view.imagePath ? (
            <a href={downloadUrl(`/api/pages/${pageId}/image`)} target="_blank" rel="noreferrer">
              <img
                className="page-image"
                src={downloadUrl(`/api/pages/${pageId}/image`)}
                alt={`Page ${view.pageNo} of ${view.relPath}`}
                loading="lazy"
              />
            </a>
          ) : (
            <Empty title="No rendered image">Page materialization failed; see the run error.</Empty>
          )}
          <div className="image-caption">
            <code>{view.filePath}</code>
          </div>
        </Card>

        <div className="stack">
          <Card>
            <Tabs active={tab} onChange={setTab} tabs={tabs} />
            {tab === "reference" && (
              <TextPane
                text={reference}
                empty="No independent reference was available for this page. The engine outputs are still stored."
              />
            )}
            {tab === "diff" && (
              <DiffView
                reference={reference}
                hypothesis={selected?.text ?? ""}
              />
            )}
            {tab !== "reference" && tab !== "diff" && selected && (
              <div className="result-pane">
                <div className="result-head">
                  <div className="tag-row">
                    <Badge tone="accent">{selected.engine}</Badge>
                    {selected.kind === "combo" && <Badge tone="warn">combination</Badge>}
                    {selected.meta.contaminated === true && <Badge tone="bad">contaminated</Badge>}
                    <Badge>{ms(selected.latencyMs)}</Badge>
                    <Badge>{selected.chars.toLocaleString()} chars</Badge>
                  </div>
                  {scoreFor(selected.engine) && (
                    <span className={`score-chip ${qualityTone(scoreFor(selected.engine)?.score ?? null)}`}>
                      Jev {pct(scoreFor(selected.engine)?.score ?? null)}
                    </span>
                  )}
                </div>
                {selected.error && <ErrorBox message={selected.error} />}
                {selected.metrics && (
                  <div className="metric-row">
                    <Metric label="Char acc." value={pct(selected.metrics.charAccuracy)} tone={qualityTone(selected.metrics.charAccuracy)} />
                    <Metric label="CER" value={selected.metrics.cer === null ? "—" : `${(selected.metrics.cer * 100).toFixed(2)}%`} />
                    <Metric label="WER" value={selected.metrics.wer === null ? "—" : `${(selected.metrics.wer * 100).toFixed(2)}%`} />
                    <Metric label="Line F1" value={pct(selected.metrics.lineF1)} />
                    <Metric label="Table F1" value={pct(selected.metrics.tableCellF1)} />
                    <Metric label="Quality" value={pct(selected.metrics.qualityScore)} tone={qualityTone(selected.metrics.qualityScore)} />
                  </div>
                )}
                <TextPane text={selected.text} empty="This engine returned an empty page." />
                <details className="meta-details">
                  <summary>Engine metadata</summary>
                  <pre className="json-block">{JSON.stringify(selected.meta, null, 2)}</pre>
                </details>
                {Object.keys(selected.meta).length > 0 && selected.meta.contaminated === true && (
                  <p className="footnote">
                    This combination used the reference or a shared source, so its quality
                    is excluded from the leaderboard. It is useful as an upper bound only.
                  </p>
                )}
              </div>
            )}
            {tab !== "reference" && tab !== "diff" && !selected && (
              <Empty title="No result">The engine did not produce a result for this page.</Empty>
            )}
          </Card>

          <div className="grid-2">
            <Card title="References & scores">
              <KeyValue
                items={[
                  { label: "Reference", value: view.refSource ?? "none" },
                  {
                    label: "Reference chars",
                    value: reference?.length.toLocaleString() ?? "0",
                  },
                  {
                    label: "Agreement confidence",
                    value: view.refConfidence === null ? "—" : pct(view.refConfidence),
                  },
                  {
                    label: "Jev scores",
                    value:
                      view.scores.length === 0
                        ? "not scored"
                        : `${view.scores.filter((score) => score.score !== null).length}/${view.scores.length} parsed`,
                  },
                ]}
              />
              {view.scores.length > 0 && (
                <div className="score-list">
                  {view.scores.map((score) => (
                    <div key={`${score.scorer}-${score.target}`}>
                      <span>{score.target}</span>
                      <Meter value={score.score} label={pct(score.score)} tone="accent" />
                    </div>
                  ))}
                </div>
              )}
            </Card>
            <Card title="All results">
              <div className="result-list">
                {results.map((result) => (
                  <button
                    type="button"
                    key={result.engine}
                    className={tab === result.engine ? "result-item active" : "result-item"}
                    onClick={() => setTab(result.engine)}
                  >
                    <span>{result.engine.replace("combo:", "⌁ ")}</span>
                    <span className={qualityTone(result.metrics?.qualityScore ?? null)}>
                      {result.error ? "error" : pct(result.metrics?.qualityScore ?? null)}
                    </span>
                    <small>{ms(result.latencyMs)}</small>
                  </button>
                ))}
              </div>
            </Card>
          </div>
        </div>
      </div>
    </div>
  );
}

function Metric({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: string;
}) {
  return (
    <div className="metric">
      <span>{label}</span>
      <strong className={tone}>{value}</strong>
    </div>
  );
}

function TextPane({ text, empty }: { text: string | null; empty: string }) {
  if (text === null || text.trim().length === 0) {
    return <div className="text-empty">{empty}</div>;
  }
  return <pre className="ocr-text">{text}</pre>;
}
