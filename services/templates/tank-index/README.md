# tank-index

A read-only index of `/mnt/tank` with Prometheus metrics and a provisioned
Grafana dashboard.

```text
/mnt/tank  ──ro──►  indexer ──/metrics──► prometheus ──► grafana :3000
                    │
                    └── SQLite metadata index (index-data volume)
```

The indexer records file metadata only: path, size, mtime, ownership, mode,
inode and extension. It never opens file contents and never writes to the
pool. See [`docs/tank-index.md`](../../../docs/tank-index.md) for the design,
security model and deployment notes.

## Quick start with the NixOS module

`configuration.nix` imports [`../../../tank-index.nix`](../../../tank-index.nix)
and enables `myTankIndex`, so `nixos-rebuild switch` installs and starts the
stack. Open <http://127.0.0.1:3000/> and log in as `admin` with the password
from `/var/lib/projects/tank-index/secrets/grafana_admin_password`.

## Quick start without the module

```bash
sudo services/templates/tank-index/install.sh
sudo project-logs tank-index
```

Then open <http://127.0.0.1:3000/>.

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /metrics` | Prometheus text metrics |
| `GET /healthz` | Liveness/readiness JSON |
| `GET /api/search?q=needle&limit=50` | Substring search over indexed paths |
| `GET /api/largest?limit=20` | Largest indexed files |
| `POST /api/scan` | Request an immediate rescan |

The HTTP port is only on the internal Docker network. Use
`docker exec -i tank-index-indexer-1 python3 ...` or a temporary `docker run`
on that network to query the API; it is deliberately not published on the
host.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `TANK_PATH` | `/mnt/tank` | Host path mounted read-only at `/tank` |
| `GRAFANA_PORT` | `3000` | Loopback port for Grafana |
| `SCAN_INTERVAL` | `12h` | Time between full scans (`30m`, `1d`, seconds) |
| `INDEX_EXCLUDE` | — | Extra comma-separated names to skip (`.zfs` and `lost+found` are always skipped) |

Set these in the systemd unit (the module) or in a local `.env` next to
`compose.yaml` for a manual install.
