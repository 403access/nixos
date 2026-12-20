# Project services with Docker

Long-running, trusted services run in Docker. Untrusted agents do **not** —
they use the KVM microVMs from `mySandbox`.

## Layout

```text
/var/lib/projects/
  example/
    compose.yaml
    data/            # bind mounts, owned by the service user
  tank-index/        # read-only tank index, Prometheus, Grafana, MCP, explorer
    compose.yaml
    indexer/
    explorer/        # projected atlas, chunk browser, retrieval lab, traces
    datasette/       # generic SQL browser over an index snapshot
    grafana/
    prometheus/
    secrets/         # generated Grafana admin password, never committed
  harness/           # Harness (gitness): code hosting, UI, registry, pipelines
    compose.yaml
    data/            # SQLite database, repositories, SSH key, registry blobs
    secrets/         # generated Harness admin password, never committed
  ocr-lab/           # CPU-first OCR benchmark, dashboard, docs, marketing
    compose.yaml
    Dockerfile
    src/
    web/
    docs-site/
    site/
```

Images and layers stay in `/var/lib/docker` on the ext4 root. Do not move the
Docker root onto `tank`: it is a 128K-record dataset holding your data, and
Docker rewrites its storage constantly.

Host-level services live outside `/var/lib/projects`:

- **Gitea** (`myGitea`, `gitea.nix`) is a native NixOS service with state in
  `/var/lib/gitea`. HTTP listens on `:3002` for Tailscale/Coolify (LAN
  firewalled) and built-in SSH stays on loopback `127.0.0.1:2222`. See
  [`docs/gitea.md`](../docs/gitea.md).
- **Verdaccio** (`myVerdaccio`, `verdaccio.nix`) is a private npm registry in
  hardened Docker with state in `/var/lib/verdaccio`, Pocket ID OIDC login for
  the web UI/npm CLI via `verdaccio-openid`, and a local htpasswd admin
  break-glass. HTTP is published on the
  Tailscale address `100.86.218.104:4873` (canonical HTTPS:
  <https://verdaccio.intern.olimo.me/>) for Tailscale/Coolify without
  exposing it to the LAN, and its admin password is generated at
  `/var/lib/verdaccio/secrets/admin_password`. See
  [`docs/verdaccio.md`](../docs/verdaccio.md).
- **Zot registry** (`myZot`, `zot.nix`) is a private OCI container registry,
  upstream Docker Hub/GHCR pull-through cache, built-image store and BuildKit
  registry cache at <https://zot.intern.olimo.me/> (HTTP bound to
  `100.86.218.104:5000`, Tailscale-only). The web UI signs in via Pocket ID
  OIDC (`myZot.openid`; client secret at
  `/var/lib/zot/secrets/oidc_client_secret`, `admins` group has full policy),
  with generated `admin`/`ci` htpasswd credentials as break-glass/automation.
  State lives in `/var/lib/zot`. `myDockerCache` (`docker-cache.nix`) runs a
  weekly safe prune of unused Docker images and BuildKit cache. See
  [`docs/container-registry.md`](../docs/container-registry.md) and
  [`docs/sso.md`](../docs/sso.md).
- **OpenCode server** (`myOpencode`, `opencode.nix`) is the OpenCode HTTP
  API and web UI in hardened Docker with state and workspace in
  `/var/lib/opencode`. HTTP is published on the Tailscale address
  `100.86.218.104:4096` without exposing it to the LAN; the server password is
  generated at `/var/lib/opencode/secrets/server_password`. See
  [`docs/opencode.md`](../docs/opencode.md).
- **GlitchTip** (`myGlitchtip`, `glitchtip.nix`) is a Sentry-compatible error
  tracker in hardened Docker (web + PostgreSQL + Valkey) with Pocket ID OIDC
  login and state in
  `/var/lib/glitchtip`. HTTP is published on the Tailscale address
  `100.86.218.104:8002` (canonical HTTPS:
  <https://glitchtip.intern.olimo.me/>) without exposing it to the LAN;
  PostgreSQL and Valkey stay on an internal compose network. See
  [`docs/glitchtip.md`](../docs/glitchtip.md).
- **Mail relay** (`myMailRelay`, `mail-relay.nix`) is an outbound-only Postfix
  relay on host loopback, Docker subnets and the tailnet (port 587) that
  authenticates to `smtp.strato.de` and enforces configured sender domains. Its
  Strato password lives only at
  `/var/lib/mail-relay/secrets/upstream_password`. See
  [`docs/mail-relay.md`](../docs/mail-relay.md).
- **Coolify** (`myCoolify`, `coolify.nix`) is a deployment platform that
  manages the host Docker daemon over root SSH. Its state and compose files
  live in `/data/coolify` (not `/var/lib/projects`), and its dashboard is
  loopback-only on `127.0.0.1:8001`. See [`docs/coolify.md`](../docs/coolify.md).
  Unlike the project stacks below, Coolify and its proxy/sentinel containers
  intentionally have root/Docker access; do not deploy untrusted code with it.

### Tank file index

`templates/tank-index` is deployed and started by the `myTankIndex` NixOS
module (`tank-index.nix`), so it normally needs no manual step. It mounts
`/mnt/tank` read-only, indexes metadata and extracted content, builds local
embeddings, and exposes Grafana on `127.0.0.1:3000` and MCP on
`127.0.0.1:9109`. Two optional compose profiles add comparison views on the
same index: **Index Explorer** on `127.0.0.1:3010` (PCA/UMAP/t-SNE projector,
HDBSCAN clusters, complete-index chunk browser, text/vector/hybrid retrieval
comparison and query traces) and **Datasette** on `127.0.0.1:3011` (generic SQL
over a consistent snapshot). See [`docs/tank-index.md`](../docs/tank-index.md)
for the formats, metrics, MCP tools, password location and manual commands, and
[`docs/index-explorer.md`](../docs/index-explorer.md) for the visualisation
roadmap and operations.

### OCR Lab

`ocr-lab/` is the CPU-first OCR benchmark. The `myOcrLab` module
(`ocr-lab.nix`) copies it to `/var/lib/projects/ocr-lab`, mounts `/mnt/tank`
read-only and publishes the dashboard, docs and marketing site on
`127.0.0.1:8790` through a loopback proxy. It does not replace the tank index;
it measures engines and exports measured preferences back to the index. See
[`docs/ocr-lab.md`](../docs/ocr-lab.md) and
[`ocr-lab/README.md`](../ocr-lab/README.md).

## Commands

```bash
sudo cp -r services/templates/example /var/lib/projects/example
sudo project-up example
sudo project-logs example
sudo project-down example
project-list
```

`project-up`, `project-down`, `project-logs` and `project-list` are covered by
a narrow sudo rule: they only accept a project name, only look under
`/var/lib/projects`, and refuse names containing `/`. The desktop user is
deliberately **not** in the `docker` group, because that group is equivalent
to root on the host.

## What the module hardens

| Setting | Effect |
| --- | --- |
| `icc = false` | containers on the default bridge cannot talk to each other |
| per-service `security_opt` | setuid helpers inside each container cannot escalate; every compose file sets `no-new-privileges:true` itself |
| `live-restore` | restarting Docker does not kill running projects |
| `log-driver = local` | bounded, compressed container logs |

`no-new-privileges` is deliberately **not** a daemon-wide default any more: a
daemon default cannot be unset per container, and the Harness pipeline helper
needs rootlesskit's setuid `newuidmap`. Keep setting it per compose file.

Per compose file, also use:

```yaml
read_only: true
cap_drop: [ALL]
security_opt: ["no-new-privileges:true"]
user: "1000:1000"
tmpfs: ["/tmp:rw,noexec,nosuid,size=64m"]
ports: ["127.0.0.1:8080:8080"]
networks: [internal]
```

Never add `network_mode: host`, `privileged: true`, or
`/var/run/docker.sock` as a volume. Those three undo the isolation.

The single exception is the optional `dind` helper in
`templates/harness/compose.yaml`: it is a rootless dockerd in a user namespace
and exists precisely so Harness never needs the host socket. It is privileged
only so rootlesskit can set up `/dev/fuse`, subuid mapping and slirp4netns;
pipeline containers stay inside that user namespace. See
[`docs/harness.md`](../docs/harness.md).

### Networks: published service vs. no egress

Docker **does not publish ports from an `internal: true` network** (the
network has no default gateway), so a service that must be reachable from the
host belongs on a normal project bridge.  That is what the example now uses.

For a service that must have no outbound route, put it on an internal network
and add a small proxy attached to both the internal network and a normal one:

```yaml
services:
  app:
    networks: [backend]
  proxy:
    image: alpine/socat
    command: ["TCP-LISTEN:8080,fork,reuseaddr", "TCP:app:8080"]
    ports: ["127.0.0.1:8080:8080"]
    networks: [backend, edge]   # backend: internal; edge: normal

networks:
  backend:
    internal: true
  edge:
```

The app then has no egress; only the trusted proxy does.  Agents use the KVM
microVM sandbox instead: offline by default, internet-only with `--online`,
and never able to initiate a connection to the host or another sandbox.  See
[`docs/sandbox.md`](../docs/sandbox.md).

## Verify the sandbox

```bash
sudo ./scripts/sandbox-smoke-test.sh
```

It starts a throwaway project from the template, checks the published port,
read-only rootfs, dropped capabilities and the denial of direct Docker access,
and also exercises the agent microVM isolation model (offline guest, host-only
access, peer isolation and shared folders), then removes everything.

## Remote access

Nothing is published beyond loopback. To reach a service from the phone or
another machine, use Tailscale:

```bash
sudo tailscale serve --bg https+insecure://127.0.0.1:8080
```

or an SSH tunnel. Do not open the port in `networking.firewall`.

## Backup

Bind mounts and named volumes are the only state. Back up the project
directory (and `docker volume ls` if you use named volumes) with the same
tooling you use for `tank`; `project-down` first is not required but makes
the copy consistent.

## Limits

- Docker shares the host kernel. A service container is not a security
  boundary against a malicious image; run only code you trust, and keep
  agents in `mySandbox`.
- Compose files are trusted input. Anyone who can write to
  `/var/lib/projects` can request `privileged: true`; keep that directory
  root-owned (the module creates it as `root:root 0750`).