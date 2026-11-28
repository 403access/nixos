import { useEffect, useState } from "react";
import { api, setToken, token } from "../api";
import { useAsync } from "../hooks";
import type { Stats } from "../../../src/types";
import { Badge, Button, Card, ErrorBox, KeyValue, Loading } from "../components/ui";

interface ConfigView {
  tankRoot: string;
  dataDir: string;
  readOnly: boolean;
  tokenRequired: boolean;
  allowRemote: boolean;
  tesseractLangs: string;
  sensitiveFilter: boolean;
  docsAvailable: boolean;
  dashboardBuilt: boolean;
  defaults: Record<string, string | number>;
}

export default function SettingsView() {
  const config = useAsync(() => api<ConfigView>("/api/config"), []);
  const stats = useAsync(() => api<Stats>("/api/stats"), []);
  const [tokenValue, setTokenValue] = useState(token());
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (config.data?.tokenRequired && !token()) setTokenValue("");
  }, [config.data]);

  if (config.loading && !config.data) return <Loading label="Reading configuration" />;

  return (
    <div className="stack">
      <ErrorBox message={config.error} />
      <div className="grid-2">
        <Card title="Safety posture">
          <div className="safety-list">
            <div>
              <Badge tone="good">read-only</Badge>
              <p>
                The corpus is opened with read-only syscalls. Docker mounts it{" "}
                <code>:ro</code>; the scanner rejects symlinks and path traversal; page
                renders go to the data volume.
              </p>
            </div>
            <div>
              <Badge tone="good">CPU-only</Badge>
              <p>
                Engines are subprocesses or loopback HTTP servers. Non-local base URLs are
                rejected by default. Cloud keys are not part of the design.
              </p>
            </div>
            <div>
              <Badge tone="warn">sensitive data</Badge>
              <p>
                OCR text and scores are stored in the local SQLite database. The sensitive
                filter withholds credential-looking outputs. Treat the data directory as
                sensitive as the pool.
              </p>
            </div>
          </div>
        </Card>
        <Card title="Runtime">
          <KeyValue
            items={[
              { label: "Corpus", value: <code>{config.data?.tankRoot}</code> },
              { label: "Data", value: <code>{config.data?.dataDir}</code> },
              { label: "Tesseract", value: <code>{config.data?.tesseractLangs}</code> },
              { label: "Sensitive filter", value: config.data?.sensitiveFilter ? "on" : "off" },
              { label: "Dashboard build", value: config.data?.dashboardBuilt ? "present" : "missing" },
              { label: "Docs build", value: config.data?.docsAvailable ? "present" : "missing" },
              { label: "Files / pages", value: `${stats.data?.files ?? "—"} / ${stats.data?.pages ?? "—"}` },
            ]}
          />
        </Card>
      </div>

      <Card title="API token">
        <p className="muted">
          Loopback deployments do not need a token. If you expose the lab beyond loopback,
          set <code>OCR_LAB_TOKEN</code>; the server refuses a non-loopback host without
          one. The dashboard stores the token in <code>localStorage</code> and sends it as
          a Bearer header.
        </p>
        <div className="toolbar">
          <input
            className="input"
            type="password"
            placeholder="OCR_LAB_TOKEN"
            value={tokenValue}
            onChange={(event) => setTokenValue(event.target.value)}
          />
          <Button
            variant="primary"
            onClick={() => {
              setToken(tokenValue);
              setSaved(true);
              window.setTimeout(() => setSaved(false), 1500);
            }}
          >
            Save token
          </Button>
          {saved && <Badge tone="good">saved</Badge>}
        </div>
      </Card>

      <div className="grid-2">
        <Card title="CLI">
          <pre className="json-block">{`# scan a bounded sample, then benchmark
bun run src/cli.ts scan --max-files 500
bun run src/cli.ts engines --refresh
bun run src/cli.ts run \\
  --engines tesseract,ocria-nano-1,minicpm-ocr-1 \\
  --pages 3 --dpi 180 \\
  --strategies best-jev,consensus,cascade,digital-first \\
  --reference auto

# inspect
bun run src/cli.ts leaderboard
bun run src/cli.ts export --run 1 --out run-1.json`}</pre>
        </Card>
        <Card title="Promote an engine into tank-index">
          <p className="muted">
            OCR Lab exposes <code>POST /api/ocr</code> for a single page. The tank-index
            extractor can opt in with <code>AI_OCR_PROVIDER=ocrlab</code> and{" "}
            <code>AI_OCR_URL=http://ocr-lab:8790</code>. Tesseract remains the default and
            the fallback.
          </p>
          <pre className="json-block">{`curl -s http://127.0.0.1:8790/api/ocr \\
  -H 'Content-Type: application/json' \\
  -d '{"engine":"tesseract","imageBase64":"…"}'`}</pre>
          <p className="footnote">
            The provider is deliberately opt-in: the tank-index network is egress-free, so
            the deployment has to attach the two services to a shared Docker network.
          </p>
        </Card>
      </div>

      <Card title="Configuration defaults">
        <pre className="json-block">{JSON.stringify(config.data?.defaults ?? {}, null, 2)}</pre>
      </Card>
    </div>
  );
}
