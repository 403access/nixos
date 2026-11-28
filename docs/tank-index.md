# Tank file index

A read-only metadata index of `/mnt/tank`, with Prometheus metrics and a
provisioned Grafana dashboard. The stack runs as the Docker project
`tank-index` under `/var/lib/projects`, next to the other trusted services.

```text
/mnt/tank ──ro──► indexer ──/metrics──► Prometheus ──► Grafana :3000
                    │
                    └── SQLite index (Docker volume, never on tank)
```

`myTankIndex` is enabled in `configuration.nix`. `nixos-rebuild switch`
installs the stack files, generates a Grafana password once and starts
`tank-index.service`.

## What is indexed

For every directory entry below `/mnt/tank` the indexer stores:

- relative path, extension and first path component
- size, modification time, mode, UID, GID, inode, device and link count
- whether the entry is a directory or a symbolic link

File **contents are never opened**. Symlinks are recorded but not followed.
Sockets, FIFOs and device nodes are skipped.

`.zfs` is excluded at every level. Indexing snapshot trees would multiply the
file count by the number of retained snapshots and read the same data many
times. `lost+found` is also excluded, and `INDEX_EXCLUDE` adds more names.

## Read-only guarantee

The compose file mounts the pool as:

```yaml
- "${TANK_PATH:-/mnt/tank}:/tank:ro"
```

Docker asks the kernel for a read-only bind mount, so the container cannot
write even as root. The indexer runs as root **inside the container** with
every capability dropped except `CAP_DAC_READ_SEARCH`, which is read/search
only and lets it traverse directories owned by any UID. Its root filesystem is
read-only and `no-new-privileges` is set. Its only writable path is the
`index-data` volume at `/data`.

Verify it on the host:

```bash
docker inspect tank-index-indexer-1 \
  --format '{{range .Mounts}}{{.Source}} -> {{.Destination}} rw={{.RW}}{{println}}{{end}}'
docker exec -i tank-index-indexer-1 \
  python3 -c "open('/tank/nope','w')"
# OSError: [Errno 30] Read-only file system: '/tank/nope'
```

## Scan behaviour

- The first scan starts when the index is empty. After a restart, a recent
  successful scan is reused: the next walk waits until `SCAN_INTERVAL`
  (default `12h`) has elapsed since the last finish. Failed or interrupted
  scans retry immediately, and `POST /api/scan` forces one now. A full scan
  catches deletions and renames without a separate change journal.
- Rows are upserted in batches into SQLite in WAL mode, so `/metrics` keeps
  answering during a scan. Entries not seen by the completed walk are deleted
  in one transaction at the end.
- A scan interrupted by a stop is marked `interrupted`; the table stays
  queryable (with a mix of already-refreshed rows and the previous scan's
  rows) and the next scan repairs it.
- The first scan is the slow one. A metadata walk of a few million files on
  spinning disks can take minutes to tens of minutes; later scans are similar
  because the design favours correctness over incremental directory tracking.
  Adjust `scanInterval` if the disk activity is unwelcome.

## Metrics

Prometheus scrapes `indexer:9108/metrics` every 60 seconds. The main series:

| Metric | Meaning |
| --- | --- |
| `tank_index_files_total` | Regular files currently indexed |
| `tank_index_directories_total` | Directories |
| `tank_index_symlinks_total` | Symbolic links |
| `tank_index_bytes_total` | Sum of logical file sizes |
| `tank_index_files_by_extension{ext}` | File count by extension (top 40, rest `other`) |
| `tank_index_bytes_by_extension{ext}` | Bytes by extension |
| `tank_index_files_by_top_directory{dir}` | Count by first path component (top 24) |
| `tank_index_bytes_by_top_directory{dir}` | Bytes by first path component |
| `tank_index_files_by_age{age}` | `7d`, `30d`, `90d`, `1y`, `older` |
| `tank_index_files_by_size{size}` | `<1MiB` … `>=10GiB` |
| `tank_index_scan_success` | 1 when the latest scan succeeded |
| `tank_index_scan_running` | 1 while a scan is in progress |
| `tank_index_last_scan_duration_seconds` | Duration of the latest scan |
| `tank_index_last_scan_errors` | Stat/list errors (usually permissions) |
| `tank_index_seconds_since_last_successful_scan` | Freshness, computed at scrape |
| `tank_index_scans_total` | Successful scans since the index was created |
| `tank_index_db_size_bytes` | SQLite index size including WAL |

The dashboard **Tank → Tank file index** is provisioned from
`services/templates/tank-index/grafana/dashboards/tank-index.json`.

## Access

Grafana listens on loopback only:

```text
http://127.0.0.1:3000/
user: admin
password: sudo cat /var/lib/projects/tank-index/secrets/grafana_admin_password
```

The password is generated with `openssl rand` (or `/dev/urandom`) the first
time the service starts and is never copied into the Nix store. The file is
mode 0644 inside a root-only 0700 directory because Docker Compose preserves
the host mode on file secrets and Grafana runs as UID 472; host users still
cannot traverse the directory. To reach Grafana from the phone
or another machine, use Tailscale Serve rather than opening a firewall port:

```bash
sudo tailscale serve --bg https+insecure://127.0.0.1:3000
```

Prometheus and the indexer are on the `backend` network with
`internal: true`, so they have no egress and no published ports. Grafana joins
that network to query Prometheus and `edge` only so its loopback port can be
published.

## HTTP API

The indexer API is intentionally not published on the host. Query it from the
project network:

```bash
docker exec -i tank-index-indexer-1 python3 - <<'PY'
import json, urllib.request
for url in (
    "http://127.0.0.1:9108/healthz",
    "http://127.0.0.1:9108/api/search?q=invoice&limit=10",
    "http://127.0.0.1:9108/api/largest?limit=10",
):
    print(url)
    print(json.dumps(json.load(urllib.request.urlopen(url)), indent=2))
PY
```

| Endpoint | Purpose |
| --- | --- |
| `GET /metrics` | Prometheus metrics |
| `GET /healthz` | Liveness and database check |
| `GET /api/search?q=needle&limit=50` | Substring search over indexed paths |
| `GET /api/largest?limit=20` | Largest regular files |
| `POST /api/scan` | Start a scan now if none is running |

Search returns paths under `/mnt/tank` (the host label), not the container
mount path.

## Operations

```bash
systemctl status tank-index
sudo journalctl -u tank-index -f       # install/build/start output
sudo project-logs tank-index indexer   # indexer scan logs
sudo project-logs tank-index           # all three services
sudo project-down tank-index
sudo project-up tank-index
```

Request a rescan without waiting:

```bash
docker exec -i tank-index-indexer-1 python3 -c \
  "import urllib.request; urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:9108/api/scan', method='POST'))"
```

The index lives in the `tank-index_index-data` volume. Prometheus keeps 90
days or 2 GB in `tank-index_prometheus-data`; Grafana state is in
`tank-index_grafana-data`. `docker compose down` keeps all three;
`down -v` deletes them.

## Configuration

```nix
myTankIndex = {
  enable = true;
  tankPath = "/mnt/tank";
  port = 3000;          # loopback only
  scanInterval = "12h";
};
```

| Variable (compose) | Default | Meaning |
| --- | --- | --- |
| `TANK_PATH` | `/mnt/tank` | Host path mounted read-only at `/tank` |
| `GRAFANA_PORT` | `3000` | Loopback port for Grafana |
| `SCAN_INTERVAL` | `12h` | Full-scan interval |
| `INDEX_EXCLUDE` | — | Extra comma-separated names to skip |

The module copies `services/templates/tank-index` into
`/var/lib/projects/tank-index` on every start, so a rebuild updates the
dashboards and indexer code. The `secrets` directory is preserved.

## Limitations

- **Logical bytes.** `tank_index_bytes_total` sums `st_size`. Hard-linked
  files count once per path, and ZFS compression does not reduce the number.
  Compare with `zfs list -o used` for the physical picture.
- **Metadata only.** This is not full-text search. File contents are never
  read, so the index stays fast and the pool is only touched for directory
  metadata.
- **No snapshot history.** `.zfs` is deliberately skipped.
- **Permission errors** are counted in `tank_index_last_scan_errors` and logged;
  they do not fail the scan.
- **Single full walk.** There is no inotify watcher. Changes appear after the
  next scan, or immediately after `POST /api/scan`.
