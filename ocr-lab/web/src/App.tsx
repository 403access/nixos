import { lazy, Suspense, useEffect, useState } from "react";
import { useAsync, useDocumentTitle, useHashRoute } from "./hooks";
import { api, setToken, token } from "./api";
import type { Stats } from "../../src/types";
import { Badge, Loading } from "./components/ui";
import OverviewView from "./views/OverviewView";
import RunsView from "./views/RunsView";
import RunView from "./views/RunView";
import PageView from "./views/PageView";
import NewRunView from "./views/NewRunView";
import CorpusView from "./views/CorpusView";
import EnginesView from "./views/EnginesView";
import LeaderboardView from "./views/LeaderboardView";
import SettingsView from "./views/SettingsView";
import PipelinesView from "./views/PipelinesView";

const PipelineEditorView = lazy(() => import("./views/PipelineEditorView"));

const NAV = [
  { to: "/", label: "Overview", mark: "◫" },
  { to: "/runs", label: "Runs", mark: "▤" },
  { to: "/new", label: "New run", mark: "＋" },
  { to: "/corpus", label: "Corpus", mark: "▥" },
  { to: "/engines", label: "Engines", mark: "◈" },
  { to: "/pipelines", label: "Pipelines", mark: "⌘" },
  { to: "/leaderboard", label: "Leaderboard", mark: "↗" },
  { to: "/settings", label: "Settings", mark: "⚙" },
];

function routeTitle(segments: string[]): string {
  if (segments.length === 0) return "Overview";
  if (segments[0] === "runs" && segments[2] === "pages") return "Page inspector";
  if (segments[0] === "runs" && segments[1]) return "Run";
  const map: Record<string, string> = {
    runs: "Runs",
    new: "New run",
    corpus: "Corpus",
    engines: "Engines",
    pipelines: "Pipelines",
    leaderboard: "Leaderboard",
    settings: "Settings",
  };
  return map[segments[0] ?? ""] ?? "OCR Lab";
}

export default function App() {
  const route = useHashRoute();
  const health = useAsync(
    () =>
      api<{ ok: boolean; tankRoot: string; tankMounted: boolean; readOnly: boolean }>(
        "/api/health",
      ),
    [],
    { pollMs: 15_000 },
  );
  const stats = useAsync(() => api<Stats>("/api/stats"), [], { pollMs: 30_000 });
  const [authValue, setAuthValue] = useState(token());
  useDocumentTitle(routeTitle(route.segments));

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
  }, [route.path]);

  if (stats.error === "unauthorized") {
    return (
      <div className="auth-screen">
        <div className="auth-card">
          <div className="brand">
            <span className="brand-mark">
              OCR<span>/</span>
            </span>
            <span className="brand-name">LAB</span>
          </div>
          <h1>API token required</h1>
          <p>
            This OCR Lab deployment is protected by <code>OCR_LAB_TOKEN</code>.
            Paste the token once; the dashboard stores it in this browser.
          </p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              setToken(authValue);
              window.location.reload();
            }}
          >
            <input
              className="input"
              type="password"
              value={authValue}
              placeholder="Bearer token"
              onChange={(event) => setAuthValue(event.target.value)}
              autoFocus
            />
            <button className="button button-primary" type="submit">
              Continue
            </button>
          </form>
          <p className="footnote">
            The token is sent as an <code>Authorization: Bearer</code> header.
            It is not written to the server.
          </p>
        </div>
      </div>
    );
  }

  const [first, second, third, fourth] = route.segments;
  let content;
  if (first === undefined) {
    content = <OverviewView />;
  } else if (first === "runs" && second && third === "pages" && fourth) {
    content = <PageView runId={Number(second)} pageId={Number(fourth)} />;
  } else if (first === "runs" && second) {
    content = <RunView runId={Number(second)} />;
  } else if (first === "runs") {
    content = <RunsView />;
  } else if (first === "new") {
    content = <NewRunView query={route.query} />;
  } else if (first === "corpus") {
    content = <CorpusView query={route.query} />;
  } else if (first === "engines") {
    content = <EnginesView />;
  } else if (first === "pipelines" && second) {
    content = (
      <Suspense fallback={<Loading label="Loading canvas" />}>
        <PipelineEditorView pipelineId={Number(second)} />
      </Suspense>
    );
  } else if (first === "pipelines") {
    content = <PipelinesView />;
  } else if (first === "leaderboard") {
    content = <LeaderboardView />;
  } else if (first === "settings") {
    content = <SettingsView />;
  } else {
    content = (
      <div className="empty">
        <div className="empty-mark">404</div>
        <h3>Route not found</h3>
        <p>The dashboard only knows the routes in the sidebar.</p>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#/">
          <span className="brand-mark">
            OCR<span>/</span>
          </span>
          <span className="brand-name">LAB</span>
        </a>
        <p className="brand-sub">CPU-first document intelligence</p>
        <nav>
          {NAV.map((item) => {
            const active =
              item.to === "/"
                ? first === undefined
                : first === item.to.slice(1);
            return (
              <a
                key={item.to}
                className={active ? "nav-item active" : "nav-item"}
                href={`#${item.to}`}
              >
                <span className="nav-mark">{item.mark}</span>
                {item.label}
              </a>
            );
          })}
        </nav>
        <div className="sidebar-foot">
          <div className="tank-card">
            <span className="tank-label">Corpus</span>
            <code>{health.data?.tankRoot ?? "/mnt/tank"}</code>
            <div className="tank-meta">
              <span className={health.data?.tankMounted ? "dot good" : "dot bad"} />
              {health.data?.tankMounted ? "mounted" : "not mounted"}
              <Badge tone="good">read-only</Badge>
            </div>
          </div>
          <a className="side-link" href="/docs/">
            Documentation ↗
          </a>
          <a className="side-link" href="/">
            Marketing site ↗
          </a>
          <div className="version">OCR Lab 0.1 · local · no cloud</div>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div>
            <span className="eyebrow">Local OCR evaluation</span>
            <h1>{routeTitle(route.segments)}</h1>
          </div>
          <div className="topbar-meta">
            <span className="topbar-stat">
              <strong>{stats.data?.files ?? "—"}</strong> files
            </span>
            <span className="topbar-stat">
              <strong>{stats.data?.pages ?? "—"}</strong> pages
            </span>
            <span className="topbar-stat">
              <strong>{stats.data?.runs ?? "—"}</strong> runs
            </span>
            <span className="topbar-pill">
              <span className={health.error ? "dot bad" : "dot good"} />
              {health.error ? "API offline" : "API online"}
            </span>
          </div>
        </header>
        <div className="content">{content}</div>
      </main>
    </div>
  );
}
