# tank-index

A read-only index of `/mnt/tank` with metadata, extracted text, local
multilingual embeddings, Prometheus metrics, provisioned Grafana dashboards, an
MCP server for LLM agents, and optional visualisation/Datasette profiles.

```text
/mnt/tank ──ro──► indexer ──/metrics──► prometheus ──► grafana :3000
                    │  │
                    │  └── FTS5 + sqlite-vec (index-data volume)
                    │
                    ├──/api/ai/*──► mcp :9109 ──► socat :9109
                    │
                    └── explorer :3010 ──► projector, clusters, chunks,
                        │                 retrieval comparison, traces
                        └── datasette :3011 (SQL snapshot)
```

The indexer never writes to the pool. See
[`docs/tank-index.md`](../../../docs/tank-index.md) for extraction formats,
security, metrics, MCP registration and tuning, and
[`docs/index-explorer.md`](../../../docs/index-explorer.md) for the
visualisation views and roadmap.

## Quick start with the NixOS module

`configuration.nix` imports [`../../../tank-index.nix`](../../../tank-index.nix)
and enables `myTankIndex`, so `nixos-rebuild switch` installs and starts the
stack. Open <http://127.0.0.1:3000/> and log in as `admin` with the password
from `/var/lib/projects/tank-index/secrets/grafana_admin_password`. MCP is at
`http://127.0.0.1:9109/mcp`. Index Explorer is at <http://127.0.0.1:3010/> and
Datasette at <http://127.0.0.1:3011/> when their options are enabled.

## Quick start without the module

```bash
sudo services/templates/tank-index/install.sh
sudo project-logs tank-index
```

Then open <http://127.0.0.1:3000/>. The provisioned dashboards include
**Tank file index**, **Tank AI index**, **Tank AI coverage**, **Tank AI stack**
and **Tank AI SQL**.

The explorer and Datasette are compose profiles, so a manual install keeps them
off unless requested:

```bash
sudo env EXPLORER=1 DATASETTE=1 services/templates/tank-index/install.sh
# or, for an existing project directory:
cd /var/lib/projects/tank-index
sudo docker compose --profile explorer --profile datasette up -d --build
```

Index Explorer: <http://127.0.0.1:3010/>. Datasette:
<http://127.0.0.1:3011/>.

The `tank-index-watchdog.timer` runs every two minutes, checks container
health, the indexer queue and the explorer build, and restarts a stuck service
with a ten-minute cooldown. Logs:

```bash
systemctl status tank-index-watchdog.timer
journalctl -u tank-index-watchdog -n 100
tail -f /var/log/tank-index-watchdog/watchdog.log
```

Set `WATCHDOG_DRY_RUN=1` in the watchdog environment (or use the NixOS
`watchdogDryRun` option) to observe without restarting anything.

## MCP

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "tank-index": {
        "type": "remote",
        "url": "http://127.0.0.1:9109/mcp",
        "oauth": false,
        "codemode": false
      }
    }
  }
}
```

Tools: `tank_search`, `tank_read`, `tank_file_info`, `tank_list`,
`tank_status`, `tank_coverage`, `tank_coverage_files`, `tank_tuning`.

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /metrics` | Prometheus text metrics |
| `GET /healthz` | Liveness, scan and worker state |
| `GET /api/ai/status` | Extraction and embedding progress |
| `GET /api/ai/coverage?group=top\|ext\|category&limit=` | Coverage/quality rows for analysis |
| `GET /api/ai/coverage/files?state=&order=&limit=&offset=` | Per-file drill-down |
| `GET /api/ai/tuning` | Data-driven tuning recommendations |
| `GET /api/ai/search?q=&mode=&limit=` | Hybrid/text/semantic/metadata search |
| `GET /api/ai/explain?q=&limit=&path=&ext=` | Text/vector/hybrid rankings with raw scores |
| `GET /api/ai/file?path=&start=&count=` | Extracted chunks or raw text |
| `GET /api/ai/file-info?path=` | Metadata and extraction status |
| `GET /api/ai/list?path=&limit=` | Directory listing |
| `GET /api/search?q=needle&limit=50` | Path substring search |
| `GET /api/largest?limit=20` | Largest indexed files |
| `POST /api/scan` | Request an immediate metadata scan |

The indexer HTTP port is only on the internal Docker network. Use
`docker exec -i tank-index-indexer-1 python3 ...` or a temporary `docker run`
on that network to query it. MCP is the published loopback endpoint.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `TANK_PATH` | `/mnt/tank` | Host path mounted read-only at `/tank` |
| `GRAFANA_PORT` | `3000` | Loopback port for Grafana |
| `MCP_PORT` | `9109` | Loopback port for MCP |
| `EXPLORER_PORT` | `3010` | Loopback port for Index Explorer (profile `explorer`) |
| `EXPLORER_SAMPLE` | `12000` | Embedded chunks in the projection sample |
| `EXPLORER_REFRESH_HOURS` | `24` | Automatic atlas rebuild interval |
| `DATASETTE_PORT` | `3011` | Loopback port for Datasette (profile `datasette`) |
| `SCAN_INTERVAL` | `12h` | Time between full metadata scans |
| `AI_ENABLE` | `1` | Master switch for the AI pass |
| `AI_EXTRACT` | `1` | Extract content and metadata |
| `AI_EMBED` | `1` | Build local embeddings |
| `AI_OCR` | `1` | OCR images and scanned PDFs |
| `AI_OCR_PROVIDER` | `tesseract` | `tesseract` or `ocrlab` (local evaluation service) |
| `AI_OCR_URL` | `http://ocr-lab:8790` | OCR Lab endpoint for the opt-in provider |
| `AI_OCR_ENGINE` | `tesseract` | Engine id sent to OCR Lab |
| `AI_OCR_TOKEN` | — | Optional bearer token for OCR Lab |
| `AI_OCR_LAB_FALLBACK` | `1` | Fall back to Tesseract when OCR Lab is down |
| `AI_SENSITIVE_FILTER` | `1` | Skip/purge credential-looking content |
| `AI_EXCLUDE_SENSITIVE` | `1` | Exclude credential containers by path |
| `AI_EXCLUDE_GENERATED` | `1` | Skip `.git`, `node_modules`, build/cache trees |
| `AI_HARDLINK_DEDUPE` | `1` | One extraction per hard-linked inode |
| `AI_REPORT` | `1` | Aggregate report DB for Grafana SQL |
| `AI_OCR_IMAGES` | `1` | OCR images as well as PDF pages |
| `AI_MODEL` | multilingual MiniLM | Embedding model baked into the image |
| `AI_MAX_FILE_BYTES` | `104857600` | Content extraction limit |
| `AI_COVERAGE_CACHE_SECONDS` | `120` | Cache for coverage joins |
| `AI_EXCLUDE_NAMES` | credential list | Path segments excluded from content indexing (empty disables) |
| `AI_EXCLUDE_PATHS` | — | Relative prefixes excluded from content indexing |
| `INDEX_EXCLUDE` | — | Extra names to skip (`.zfs`, `lost+found` always skipped) |

Set these in the systemd unit (the module) or in a local `.env` next to
`compose.yaml` for a manual install.
