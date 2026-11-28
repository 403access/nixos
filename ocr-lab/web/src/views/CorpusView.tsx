import { useState } from "react";
import { api, post } from "../api";
import { navigate, useAsync, useSelection } from "../hooks";
import type { CorpusFile, ScanResult, Stats } from "../../../src/types";
import { bytes, date, num } from "../format";
import {
  Badge,
  Button,
  Card,
  Empty,
  ErrorBox,
  LinkButton,
  Loading,
  StatusBadge,
} from "../components/ui";

export default function CorpusView({ query }: { query: URLSearchParams }) {
  const [search, setSearch] = useState(query.get("q") ?? "");
  const [ext, setExt] = useState(query.get("ext") ?? "");
  const [limit, setLimit] = useState(200);
  const [maxScan, setMaxScan] = useState(2000);
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<ScanResult | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const files = useAsync(
    () =>
      api<{ files: CorpusFile[]; total: number }>(
        `/api/corpus?limit=${limit}&query=${encodeURIComponent(search)}&ext=${encodeURIComponent(ext)}`,
      ),
    [limit, search, ext],
  );
  const stats = useAsync(() => api<Stats>("/api/stats"), []);
  const selection = useSelection();

  const scan = async () => {
    setScanning(true);
    setScanError(null);
    try {
      const result = await post<ScanResult>("/api/corpus/scan", { maxFiles: maxScan });
      setScanResult(result);
      files.reload();
      stats.reload();
    } catch (caught) {
      setScanError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setScanning(false);
    }
  };

  const useInRun = () => {
    if (selection.selected.size === 0) return;
    navigate(`/new?files=${selection.array.join(",")}`);
  };

  return (
    <div className="stack">
      <div className="page-actions">
        <p className="lede">
          The corpus is a read-only view of <code>{stats.data?.tankRoot ?? "/mnt/tank"}</code>.
          OCR Lab never writes to the pool; rendered pages and the SQLite index live under{" "}
          <code>{stats.data?.dataDir ?? "data/"}</code>.
        </p>
        <div className="run-actions">
          <input
            className="input narrow"
            type="number"
            min="1"
            max="100000"
            value={maxScan}
            onChange={(event) => setMaxScan(Number(event.target.value))}
            title="Maximum files to scan in this pass"
          />
          <Button variant="primary" onClick={scan} disabled={scanning}>
            {scanning ? "Scanning…" : "Scan corpus"}
          </Button>
        </div>
      </div>

      <ErrorBox message={scanError} />
      {scanResult && (
        <div className="notice">
          Scanned {scanResult.scanned.toLocaleString()} files in{" "}
          {(scanResult.durationMs / 1000).toFixed(1)}s: {scanResult.added} added,{" "}
          {scanResult.updated} updated, {scanResult.removed} removed, {scanResult.pages} pages.
          {scanResult.truncated && " The walk hit the file cap; it is a sample, not the whole pool."}
        </div>
      )}

      <div className="stat-grid four">
        <div className="stat-card">
          <span className="stat-kicker">Files indexed</span>
          <strong>{stats.data?.files.toLocaleString() ?? "—"}</strong>
          <span>{bytes(stats.data?.indexedBytes ?? 0)}</span>
        </div>
        <div className="stat-card">
          <span className="stat-kicker">Pages known</span>
          <strong>{stats.data?.pages.toLocaleString() ?? "—"}</strong>
          <span>rendered lazily</span>
        </div>
        <div className="stat-card">
          <span className="stat-kicker">With reference</span>
          <strong>{stats.data?.pagesWithReference.toLocaleString() ?? "—"}</strong>
          <span>sidecar or PDF text layer</span>
        </div>
        <div className="stat-card">
          <span className="stat-kicker">Last scan</span>
          <strong className="small-value">{stats.data?.lastScanAt ? date(stats.data.lastScanAt) : "never"}</strong>
          <span>samples are labelled</span>
        </div>
      </div>

      <Card>
        <div className="toolbar">
          <input
            className="input"
            placeholder="Search paths…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <select className="input narrow" value={ext} onChange={(event) => setExt(event.target.value)}>
            <option value="">all formats</option>
            <option value="pdf">PDF</option>
            <option value="png">PNG</option>
            <option value="jpg">JPEG</option>
            <option value="tif">TIFF</option>
            <option value="webp">WebP</option>
          </select>
          <select
            className="input narrow"
            value={limit}
            onChange={(event) => setLimit(Number(event.target.value))}
          >
            <option value={100}>100 rows</option>
            <option value={200}>200 rows</option>
            <option value={500}>500 rows</option>
            <option value={1000}>1000 rows</option>
          </select>
          <Badge>{files.data?.total ?? 0} matching</Badge>
          {selection.selected.size > 0 && (
            <>
              <Badge tone="accent">{selection.selected.size} selected</Badge>
              <Button variant="primary" onClick={useInRun}>Use in new run</Button>
              <Button variant="ghost" onClick={selection.clear}>Clear</Button>
            </>
          )}
        </div>
        <ErrorBox message={files.error} />
        {files.loading && !files.data && <Loading label="Reading corpus index" />}
        {files.data?.files.length === 0 && (
          <Empty
            title="No corpus files yet"
            action={<Button variant="primary" onClick={scan}>Scan corpus</Button>}
          >
            Point <code>OCR_LAB_TANK</code> at a mounted directory, then scan. The default
            is <code>/mnt/tank</code> and the Docker compose file mounts it read-only.
          </Empty>
        )}
        {files.data && files.data.files.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th className="check-col" />
                  <th>Path</th>
                  <th>Format</th>
                  <th>Size</th>
                  <th>Pages</th>
                  <th>Status</th>
                  <th>Scanned</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {files.data.files.map((file) => (
                  <tr key={file.id} className={selection.has(file.id) ? "selected-row" : ""}>
                    <td className="check-col">
                      <input
                        type="checkbox"
                        checked={selection.has(file.id)}
                        onChange={() => selection.toggle(file.id)}
                        aria-label={`select ${file.relPath}`}
                      />
                    </td>
                    <td>
                      <span className="file-path" title={file.path}>{file.relPath}</span>
                    </td>
                    <td><Badge>{file.ext}</Badge></td>
                    <td>{bytes(file.size)}</td>
                    <td>{num(file.pages, 0)}</td>
                    <td><StatusBadge status={file.status} /></td>
                    <td>{date(file.scannedAt)}</td>
                    <td>
                      <LinkButton to={`/new?files=${file.id}`} variant="ghost">Run</LinkButton>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Ground truth next to the corpus">
        <div className="grid-3">
          <div>
            <h3 className="mini-title">Sidecar</h3>
            <p className="muted">
              Add <code>invoice.pdf.gt.md</code> or <code>invoice.gt.md</code> next to a file.
              For multi-page PDFs use <code>invoice.p0001.gt.md</code> or page markers.
            </p>
          </div>
          <div>
            <h3 className="mini-title">PDF text layer</h3>
            <p className="muted">
              Digital PDFs already carry a text layer. The lab uses it only when it passes a
              usability check; scans fall back to consensus or no reference.
            </p>
          </div>
          <div>
            <h3 className="mini-title">Consensus</h3>
            <p className="muted">
              Cross-engine agreement is recorded with source <code>consensus</code>. It is
              excluded from absolute quality scores and shown as agreement.
            </p>
          </div>
        </div>
      </Card>
    </div>
  );
}
