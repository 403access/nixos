# Security notes

Known exposures on `nixos` and the decisions taken about them. Nothing in this
file changes behaviour; it records what is open, why, and how to close it.

Last reviewed: **2026-11-29** (from `scripts/zfs-audit.sh` on the live host).

## Accepted risks (left unchanged on purpose)

### Samba exposes `/` and `tank` read-write

`testparm -s` on the host:

```text
[root]
    force user = nixos
    path = /
    read only = No

[tank]
    force user = root
    path = /mnt/tank
    read only = No
```

Why this is dangerous:

- `[root]` lets any authenticated SMB user write **anywhere**, including
  `/etc`, `/nix` and `/boot`. Writes are performed as `nixos`, which is in
  `wheel`, so file ownership checks do not help.
- `[tank]` runs writes as **root**, bypassing all ownership and permission
  checks on the data that matters most.
- `services.samba.openFirewall = true` publishes 139/445 to the whole LAN.
- Samba reports `Weak crypto is allowed by GnuTLS (e.g. NTLM as a
  compatibility fallback)`.
- The account password is still the repository placeholder unless it has been
  changed with `passwd`.

**Decision:** leave the shares unchanged for now, documented here. Revisit
before adding more users, before exposing the machine beyond the LAN, and
before enabling Docker or agents that bind ports.

**Remediation when wanted** (`configuration.nix`, `services.samba.settings`):

```nix
# Remove the whole "root" share.
"tank" = {
  path = "/mnt/tank";
  browseable = "yes";
  "read only" = "no";
  "guest ok" = "no";
  "valid users" = "nixos";   # no anonymous, no other accounts
  "force user" = "nixos";    # never root
};
```

Then rebuild. Verify with `testparm -s` and
`smbclient -L localhost -U nixos`.

### SSH password login

`services.openssh.settings.PasswordAuthentication = true`, port 22 open.
Root login is key-only (`PermitRootLogin = prohibit-password`), but the
desktop account is still brute-forceable.

**Decision:** unchanged. Close it when you have keys everywhere:

```nix
services.openssh.settings.PasswordAuthentication = false;
```

### Peripherals API is CORS-readable and the web UI stores its token

`GET /api/peripherals` and `/api/health` send
`Access-Control-Allow-Origin: *` so the standalone `peripherals-ui` dashboard
can read them from any desktop. Both routes still require the bearer token.

The dashboard stores that token in the browser's `localStorage`, so use a
trusted browser profile and serve the dashboard from a trusted origin. The
route is read-only: it cannot send input, pair devices or write firmware.

**Decision:** accepted. The alternative is to serve the dashboard from the same
origin as the API or put it behind a reverse proxy; use that if the browser
profile is shared. See [`docs/peripherals.md`](docs/peripherals.md).

### Index Explorer and Datasette are unauthenticated loopback services

The `explorer` and `datasette` compose profiles publish
`127.0.0.1:3010` and `127.0.0.1:3011` with no authentication. They expose
sampled and complete extracted document text, embeddings-derived projections,
query strings and result snippets. Anyone who can reach the loopback interface
locally, through an SSH forward, or through a Tailscale Serve mapping can read
that content. The explorer mounts the index read-only and Datasette reads a
snapshot read-only, so neither can modify the pool or the live index.

The snapshot duplicates the sensitive index into the `explorer-data` Docker
volume; it usually drops the vector table, but the snapshot is still a full
copy of the chunk text and metadata. Treat that volume like the index database
itself.

**Decision:** accepted for loopback-only use, matching the unauthenticated MCP
endpoint. If you expose either port beyond the host, put an authenticating
reverse proxy in front, or disable `datasetteEnable` and `explorerEnable` when
the views are not needed. See [`docs/index-explorer.md`](docs/index-explorer.md).

### tank-index watchdog has Docker control

`tank-index-watchdog.service` runs as root so it can inspect Docker health and
restart stack services through `/var/run/docker.sock`. It reads a fixed service
list from the NixOS unit, does not accept user input and makes only loopback
HTTP calls plus Docker API calls. The script and its Nix-built closure are
root-equivalent if modified, like the stack's own systemd unit. The state and
log directories are root-owned.

**Decision:** accepted for a host-local operational watchdog. Disable it with
`myTankIndex.watchdogEnable = false` if you do not want automated restarts;
Prometheus and Grafana remain read-only observers.

### xrdp and the firewall

`xrdp` listens on `*:3389`, and `networking.firewall.allowedTCPPorts` includes
`3389` and `3000`. RDP is reachable from the whole LAN.

**Decision:** unchanged. Prefer reaching it through Tailscale and removing
3389 from `allowedTCPPorts` when you no longer need direct LAN RDP.

### `tank` is not encrypted

`zfs get encryption tank` reports `off`; the `encryption` pool feature is
enabled but unused. Data at rest on the two HDDs is readable by anyone who
removes a disk.

This cannot be enabled on an existing dataset. The safe migration is:

1. `zfs create -o encryption=on -o keyformat=passphrase tank/encrypted`
2. `rsync`/`zfs send` the data into it, verify checksums.
3. Delete the plaintext copy **only after** the encrypted copy is verified
   and backed up.

**Decision:** unchanged; no space for a second full copy today (81% used).

## Agent sandboxes

`mySandbox` is deliberately asymmetric and root-run:

- `agent-vm` needs root for KVM, network namespaces, nftables and buildah.
  There is no passwordless sudo rule by default; adding one grants the user
  the ability to boot arbitrary OCI images inside the VM boundary.
- The host can reach a sandbox (published ports and the guest IP by design).
  A sandbox cannot initiate a connection to the host, the LAN or another
  sandbox. New connections to host addresses, including `127.0.0.1`, are
  dropped in the `inet agent_vm` nftables table.
- Workspaces and `--share` folders are read-write. A compromised agent can
  delete project files; it cannot write elsewhere on the host. Keep backups.
- The web/iOS sandbox API can create VMs and execute arbitrary commands inside
  them. The bearer token is therefore root-equivalent for this feature too.
  API-created workspaces are confined to the `mySandbox` workspace root and
  shares to the share root; use the CLI for other host paths.
- Images are pulled by root buildah. Use only trusted registries.
- This is a KVM microVM, not a confidential VM: the boundary is the hypervisor
  plus the guest kernel.

See [`docs/sandbox.md`](docs/sandbox.md) and
[`sandbox/README.md`](sandbox/README.md) for the full model.

## Harness pipeline helper is privileged

`myHarness` runs Harness itself unprivileged, but its optional pipeline daemon
(`harness-dind-1`) is `privileged: true`. This is deliberate:

- rootlesskit needs `/dev/fuse`, subuid/subgid mapping via the setuid
  `newuidmap` helper and slirp4netns, which a normal container cannot set up;
- dockerd then runs as UID 1000 in a new user namespace, and every pipeline
  container is nested inside that namespace. A pipeline `privileged: true` step
  gets privileges only there, not on the host;
- Harness never gets `/var/run/docker.sock`, so it cannot control the host
  daemon, use host images or mount host paths.

Residual risk: nested containers still share the host kernel, and a kernel
vulnerability or resource-exhaustion attack can affect the host. Untrusted code
belongs in `mySandbox` (KVM microVMs), not in a pipeline. Disable pipelines with
`myHarness.pipelines.enable = false` if CI is not needed.

Because a daemon-wide `no-new-privileges` default cannot be unset for the dind
container and breaks `newuidmap`, it is now set per compose service instead of
in `virtualisation.docker.daemon.settings`. Every compose file in this
repository still sets it.

## Coolify controls the host Docker daemon as root

`myCoolify` intentionally gives Coolify full control of the host Docker daemon:
it manages the host over SSH as root with a generated key in
`/data/coolify/ssh/keys` authorized in `/root/.ssh/authorized_keys`, and its
`coolify-proxy` and `coolify-sentinel` containers mount
`/var/run/docker.sock`. This is required for Coolify's deployment, proxy and
metrics features and is the main exception to the isolation model of
`myServices`/`myHarness`.

- Anyone with access to the Coolify dashboard (`127.0.0.1:8001`, loopback by
  default) or its root credentials can run arbitrary containers as root on the
  host.
- Applications deployed through Coolify should be trusted. Untrusted code must
  still use `mySandbox` (KVM microVMs), not Coolify.
- Coolify's proxy publishes `80`, `443` and `8080` on all interfaces; the
  dashboard itself is bound to loopback by the module's custom compose
  override. Restrict or firewall the proxy ports if the host is on an
  untrusted network.
- Coolify upstream does not list NixOS as a supported OS; the localhost server
  is pre-seeded and usable, but the upstream validation UI may report the OS
  as unsupported. Auto-updates are disabled and the image tag is pinned.

**Decision:** accepted for this host because Coolify was requested explicitly.
Disable `myCoolify.enable` and remove `/data/coolify` if a full root-equivalent
Docker control plane is not wanted. See [`docs/coolify.md`](docs/coolify.md).

## Gitea HTTP is reachable from Tailscale and Coolify's Docker network

`myGitea` keeps its built-in SSH server on loopback (`127.0.0.1:2222`), but
its HTTP listener is bound to `0.0.0.0:3002` so Tailscale clients
(`http://nixos.tail8e6471.ts.net:3002/`) and Coolify's deployment helper on
the `coolify` Docker network (`172.22.0.0/16`) can clone repositories and
reach the web UI. The host firewall blocks port `3002` from the LAN, and
`openFirewall` remains `false`. Loopback SSH tunnels remain available.

The Gitea admin password lives at `/var/lib/gitea/secrets/admin_password`
(mode 0600, owned by `gitea`); protect backups of `/var/lib/gitea` and change
the initial password in the UI. Public registration is disabled.
`webhook.ALLOWED_HOST_LIST` includes `loopback` so organization webhooks can
deliver signed push events to Coolify on `127.0.0.1:8001`; external webhooks
remain allowed as well.

Profile READMEs are stored in public `.profile` repositories (Gitea hides a
private `.profile`), and the `nixos` and organisation profile READMEs list all
repositories, including private ones, in category tables. Private repository
names are therefore readable by unauthenticated clients that can reach port
`3002` on the tailnet. The port stays firewalled from the LAN and Tailscale
ACLs can further restrict access; remove private entries from `.profile`
READMEs if private names must not be visible on the tailnet.

## Verdaccio HTTP is reachable from Tailscale and Coolify's Docker network

`myVerdaccio` runs Verdaccio in a hardened Docker container with its HTTP
port published only on the Tailscale address (`100.86.218.104:4873`), with
the canonical Tailscale-only HTTPS URL <https://verdaccio.intern.olimo.me/>
through the `olimo-me` Caddy vhost. Tailscale clients
(`http://nixos.tail8e6471.ts.net:4873/`) and Coolify's
deployment containers on the `coolify` Docker network (`172.22.0.0/16`) can
use the private npm registry. Docker-published ports bypass the NixOS INPUT
firewall, so binding the Tailscale interface address rather than `0.0.0.0`
is what keeps the registry off the LAN; no host port is opened in the
firewall. The container drops all capabilities, sets `no-new-privileges`, uses
a read-only root filesystem and does not mount the host Docker socket; only
`/var/lib/verdaccio/storage` is writable.

The bootstrap admin password lives at
`/var/lib/verdaccio/secrets/admin_password` (mode 0600, root-owned) and the
bcrypt htpasswd file at `/var/lib/verdaccio/storage/htpasswd` (mode 0600,
owned by the container user). Pocket ID OIDC login uses the pinned
`verdaccio-openid` plugin with the root-only client secret at
`/var/lib/verdaccio/secrets/oidc_client_secret` (mode 0600); only Pocket ID
users in the `admins` group may sign in. The OIDC plugin is mounted read-only
from the Nix store, while OIDC state lives under
`/var/lib/verdaccio/storage/openid`. Protect backups of `/var/lib/verdaccio`.
Self-registration is disabled (`max_users: -1`); anonymous clients on the
tailnet can read/proxy packages (`access: $all`), while publishing and
unpublishing require authentication (`$authenticated`). Tighten
`myVerdaccio.settings.packages` to require authentication for access if the
registry should not be readable anonymously.

## Zot container registry is reachable from Tailscale and Coolify's Docker network

`myZot` runs the Zot OCI registry in a hardened Docker container with HTTP
published only on the Tailscale address (`100.86.218.104:5000`) and exposed as
the Tailscale-only HTTPS endpoint <https://zot.intern.olimo.me/> through
the `olimo-me` Caddy vhost. The container runs as UID/GID `10001:65533` with a
read-only root filesystem, all capabilities dropped, `no-new-privileges`, no
host socket and only `/var/lib/zot/storage` writable. Registry storage is
under `/var/lib/zot/storage`; generated bootstrap passwords are root-only at
`/var/lib/zot/secrets/admin_password` and `ci_password`, and the bcrypt
htpasswd file is `/var/lib/zot/conf/htpasswd` (root:65533 `0640`).

Push/update is authenticated (`ci` can read/create/update, `admin` can also
delete); browser login to the Zot web UI uses Pocket ID OIDC (`myZot.openid`, with
the Pocket ID `admins` group granted full policy actions), and anonymous
HTTP/API read is allowed on the tailnet for Coolify pulls. The Pocket ID client
secret is root-only at `/var/lib/zot/secrets/oidc_client_secret` (`0600`); the
start script creates `/var/lib/zot/conf/openid-credentials.json` (`0640
root:65533`) for the container, and persistent session keys live at
`/var/lib/zot/conf/session-keys.json` (`0640 root:65533`). Neither is written
to the Nix store. Docker clients (including Coolify's deployment helper) use
the root-only `/root/.docker/config.json` CI login because Zot advertises
Basic auth on `/v2/`. Protect `/var/lib/zot`, root's Docker config and backups.
The registry retains 20 recent `infrastructure/**` tags, 7 days of
`buildcache/**`, and 10 recent upstream mirror tags; `myDockerCache` separately
prunes unused host Docker images and BuildKit cache older than 7 days while
keeping a 10 GB cache budget. See
[`docs/container-registry.md`](docs/container-registry.md).

## OpenCode server HTTP is reachable from Tailscale

`myOpencode` runs the OpenCode server in a hardened Docker container with its
HTTP port published only on the Tailscale address (`100.86.218.104:4096`) so
Tailscale clients (`http://nixos.tail8e6471.ts.net:4096/`) can connect without
exposing it to the LAN. Docker-published ports bypass the NixOS INPUT firewall,
so binding the Tailscale interface address rather than `0.0.0.0` is what keeps
the server off the LAN; no host port is opened in the firewall. The container
runs as UID/GID `1000:1000` (`nixos`), drops all capabilities, sets
`no-new-privileges`, uses a read-only root filesystem and does not mount the
host Docker socket. Only `/var/lib/opencode/home` and the configured
`workspaceDir` (default `/var/lib/opencode/workspace`) are writable.

The generated HTTP Basic auth password lives at
`/var/lib/opencode/secrets/server_password` (mode 0600, root-owned), and the
compose `env_file` copy at `/var/lib/opencode/secrets/server.env` (mode 0600).
The server can execute shell commands and edit files as UID 1000 inside the
container, so anyone with the password (or code running in the workspace) can
change the mounted workspace and OpenCode's home directory. Pointing
`workspaceDir` at a host directory grants that container access to it; do not
mount paths with data the server should not modify. Provider API keys in
`/var/lib/opencode/env` are root-owned and read by compose, and backups of
`/var/lib/opencode` contain sessions, credentials and the server password;
protect them accordingly. The container shares the host kernel, so it is a
convenience boundary for trusted code, not the KVM isolation used by
`mySandbox`.

## GlitchTip HTTP is reachable from Tailscale

`myGlitchtip` runs GlitchTip, PostgreSQL and Valkey in hardened Docker
containers with the HTTP port published only on the Tailscale address
(`100.86.218.104:8002`), with the canonical Tailscale-only HTTPS URL
<https://glitchtip.intern.olimo.me/> through the `olimo-me` Caddy vhost.
Docker-published ports bypass the NixOS INPUT firewall, so binding the
Tailscale interface address rather than `0.0.0.0` is what keeps GlitchTip off
the LAN; no host port is opened in the firewall. All three containers use
read-only root filesystems, drop all capabilities and set
`no-new-privileges`. The `web` container runs as UID/GID `5000:5000` (the
image's `app` user) with only `/var/lib/glitchtip/uploads` writable (source
maps, debug files and symbolication caches). PostgreSQL runs as `999:999` with
`/var/lib/glitchtip/postgres` writable, and Valkey runs as `999:1000` with
tmpfs-only cache/session storage. PostgreSQL and Valkey are attached only to
the internal `backend` compose network, so they have no egress and no
published ports; only `web` also joins the `edge` bridge for its published
port. None of the containers mounts the host Docker socket.

`SECRET_KEY` and the PostgreSQL password are generated once and stored in
`/var/lib/glitchtip/secrets/secret_key` and `postgres_password`, with generated
`glitchtip.env`/`postgres.env` copies consumed by compose's `env_file` (all
mode 0600, root-owned). Pocket ID OIDC login uses a client restricted to the
Pocket ID `admins` group with PKCE; its client secret is stored root-only at
`/var/lib/glitchtip/secrets/oidc_client_secret` (mode 0600) and passed only
through `secrets/glitchtip.env` to seed/keep the allauth OpenID Connect
`SocialApp` row. Backups of `/var/lib/glitchtip` contain error events, user
accounts, uploaded artifacts and these secrets; protect them accordingly.
`ALLOWED_HOSTS` is restricted to the `publicUrl` host, loopback and configured
hostnames; set `myGlitchtip.allowedHosts` rather than widening it to `*`. Error
ingestion accepts untrusted Sentry envelopes and stored events may contain
application data, so expose GlitchTip only on the tailnet and patch releases
promptly; the containers share the host kernel and are not a KVM boundary.
Self-registration closes after the first account
(`ENABLE_USER_REGISTRATION=False`), and Django admin/OpenAPI/MCP/DuckDB
features are disabled by default. The compose `edge` network is pinned inside
`172.16.0.0/12` (`myGlitchtip.subnet`, default `172.31.241.0/24`) so Docker
OIDC discovery/token traffic to Pocket ID matches the `pocket-id.nix` SSO
hairpin NAT to Caddy instead of Coolify's Traefik listener on `:443`; keep
that subnet private and non-overlapping with other Docker networks.

`myGlitchtipCoolifySync` runs as root from a systemd timer every minute and
reads `/var/lib/glitchtip-coolify-sync/env` (mode 0600, root-owned). That file
holds a Coolify API token with read/write/delete abilities and a GlitchTip API
token with org/team/project scopes; protect backups/access to it. The service
creates GlitchTip projects and writes `GLITCHTIP_DSN`/`SENTRY_DSN` (public
ingestion keys, not API tokens) into Coolify application environments; it
skips documentation, Storybook, static landing and demo apps. Its state file
`/var/lib/glitchtip-coolify-sync/state.json` contains DSNs and project
metadata, not secrets. The client package `@infrastructure/glitchtip` is
published to Verdaccio alongside `@infrastructure/pocket-id`.

## Not a risk, but worth knowing

- `/etc/nixos` is **not** a git checkout. Pulling the GitHub repo into
  `~/Desktop/nixos` changes nothing until the files are deployed to
  `/etc/nixos` and `nixos-rebuild switch` runs.
- `/dev/sdc` (465 GB) is unformatted and unused.
- The pool is at 81% capacity; ZFS performance and snapshot headroom both
  degrade above ~80%.

## Related

- Offsite backup gap: [`../docs/backup.md`](../docs/backup.md)
- Installer ZFS guard: [`../install/README.md`](../install/README.md)