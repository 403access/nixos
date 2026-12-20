# GlitchTip

`myGlitchtip` runs [GlitchTip](https://glitchtip.com/) (Sentry-compatible
error tracking) in hardened Docker on the host: one GlitchTip 7 web/task
container, PostgreSQL 18 and Valkey 9. It is defined in `glitchtip.nix` and
enabled in `configuration.nix`. The login page signs in through Pocket ID
(OIDC, restricted to the `admins` group). GlitchTip is not packaged in
nixpkgs, so the module runs the pinned upstream images with a hardened compose
file from `services/templates/glitchtip/`.

## Endpoints

| Service | Address |
| --- | --- |
| Web UI / ingest API (Tailscale HTTPS, canonical) | <https://glitchtip.intern.olimo.me/> (tailnet only) |
| Published host address (HTTP backend) | `100.86.218.104:8002` (Tailscale interface) |
| Container port | `8000` |
| PostgreSQL / Valkey | internal compose network only, not published |

`https://glitchtip.intern.olimo.me/` is the canonical URL served by the
host-local `olimo-me` Caddy vhost on the Tailscale-only `*.intern.olimo.me`
namespace; it proxies to the host's Tailscale backend address
(`100.86.218.104:8002`). The raw HTTP listener is published there so Tailscale
clients (`http://nixos.tail8e6471.ts.net:8002/`) and Coolify's Docker network
can reach GlitchTip. Docker-published ports bypass the NixOS INPUT firewall, so
binding the Tailscale address instead of `0.0.0.0` is what keeps port `8002`
unreachable from the LAN. From another machine either use the canonical HTTPS
URL or tunnel the raw HTTP port:

```bash
ssh -N -L 8002:100.86.218.104:8002 nixos@192.168.178.5
```

Then open <http://127.0.0.1:8002/>.

The Caddy vhost lives in `/etc/nixos/olimo-me.nix` on the host (outside this
repository); add an entry next to the other services:

```caddyfile
glitchtip.intern.olimo.me {
    reverse_proxy 100.86.218.104:8002
}
```

## Configuration

```nix
myGlitchtip = {
  enable = true;
  port = 8002;                         # host port
  bindAddress = "100.86.218.104";      # Tailscale address; LAN not exposed
  publicUrl = "https://glitchtip.intern.olimo.me";
  # allowedHosts = [ "nixos.tail8e6471.ts.net" ];
  # subnet = "172.31.241.0/24";       # must stay inside 172.16.0.0/12 for SSO hairpin NAT
  # emailUrl = "smtp://100.86.218.104:587";
  # defaultFromEmail = "glitchtip@olimo.me";
  # image = "docker.io/glitchtip/glitchtip:7.0.1";
  # extraEnvironment.GLITCHTIP_RETENTION_DAYS = "30";
  openid = {
    enable = true;
    clientId = "82b32d04-1840-400b-b939-dcee825e2757";
    # providerHost = "https://id.intern.olimo.me";
    # clientSecretFile = "/var/lib/glitchtip/secrets/oidc_client_secret";
  };
};
```

- `publicUrl` becomes `GLITCHTIP_DOMAIN` (used for DSNs, email links and
  CSRF/origin checks). Its hostname, `localhost`, `127.0.0.1` and a
  non-wildcard `bindAddress` are automatically added to `ALLOWED_HOSTS`;
  `allowedHosts` adds any other names the direct backend is reached through.
- `emailUrl` sets Django's `EMAIL_URL`. The default `consolemail://` logs
  messages to the container output instead of sending them. To deliver
  invitations, password resets and alerts, point it at the host mail relay
  (`smtp://100.86.218.104:587`, sender domains configured in
  [`mail-relay.md`](mail-relay.md)) or another SMTP server, and adjust
  `defaultFromEmail`.
- `extraEnvironment` is merged over the generated GlitchTip environment. The
  module sets `ENABLE_USER_REGISTRATION=False` (so the first account can sign
  up and later self-registration is closed), `ENABLE_ADMIN=False`,
  `ENABLE_OPENAPI=False`, `GLITCHTIP_ENABLE_MCP=False` and
  `GLITCHTIP_ENABLE_DUCKDB=False` by default. Override them with
  `extraEnvironment` when needed, for example
  `extraEnvironment.ENABLE_USER_REGISTRATION = "True"` to reopen registration.
  Do not set `SECRET_KEY` or `DATABASE_URL` there; they are generated and
  managed by the module.

The images are pinned by `image`, `postgresImage` and `valkeyImage`. Change a
tag in `configuration.nix` and run `nixos-rebuild switch` to pull and recreate
that service; state stays under `/var/lib/glitchtip`.

## First login and Sentry DSN

Open <https://glitchtip.intern.olimo.me/> (or the raw tailnet address) and
click **Pocket ID** to sign in with a passkey. The Pocket ID client only allows
members of the `admins` group. Because this is the first user on the instance,
the first Pocket ID login can create the GlitchTip account even though
`ENABLE_USER_REGISTRATION=False`; later public sign-ups are disabled. The first
organization creation is also allowed; after that only superusers can create
more organizations unless `ENABLE_ORGANIZATION_CREATION` is enabled.

In the UI create an organization and project, then copy the project DSN:

```text
http://<project-key>@glitchtip.intern.olimo.me/<project-id>
```

It works with the regular Sentry SDKs (for example `sentry-sdk` for Python,
`@sentry/browser` for JavaScript or `sentry` for Go). Errors, performance
transactions, uptime checks and OTLP logs are accepted at the same origin.
The Django admin is available at `/admin/` only if `ENABLE_ADMIN=True` is set
through `extraEnvironment` (create a superuser with
`docker compose exec web ./manage.py createsuperuser`).

## Pocket ID single sign-on

GlitchTip uses its native OpenID Connect social login with a Pocket ID client
from <https://id.intern.olimo.me/>:

| Setting | Value |
| --- | --- |
| Pocket ID client name | `GlitchTip` |
| Client ID | `82b32d04-1840-400b-b939-dcee825e2757` |
| Callback URL | `https://glitchtip.intern.olimo.me/accounts/oidc/pocket-id/login/callback/` |
| PKCE | enabled (`S256`), GlitchTip sends `code_challenge` |
| Allowed group | `admins` (group-restricted client) |
| Provider id / login button | `pocket-id` / `Pocket ID` |

The Pocket ID client secret is stored only on the host at
`/var/lib/glitchtip/secrets/oidc_client_secret` (root:root, mode `0600`) and is
passed to the container through the root-only generated
`secrets/glitchtip.env`. On every start the module runs an idempotent
`SocialApp.objects.update_or_create(...)` inside the web container to keep the
allauth `openid_connect` provider row (`provider_id=pocket-id`, PKCE enabled)
in sync with `myGlitchtip.openid`.

The `edge` network is pinned to `172.31.241.0/24` via
`myGlitchtip.subnet` (override with `GLITCHTIP_SUBNET`/`myGlitchtip.subnet` if
it overlaps another Docker network). That keeps Docker-originated discovery
and token requests to `https://id.intern.olimo.me` inside
`172.16.0.0/12`, where the `pocket-id.nix` SSO hairpin NAT redirects them to
Caddy on `:8443` instead of hitting Coolify's Traefik listener on `:443`.

If the Pocket ID client is recreated or its secret rotates, write the new
secret to `/var/lib/glitchtip/secrets/oidc_client_secret` (root, `0600`),
update `myGlitchtip.openid.clientId` if the client ID changed, and restart
`glitchtip.service`. The service start script reseeds the SocialApp row.

## Coolify application assignment and SDK package

`myGlitchtipCoolifySync` (`glitchtip-coolify-sync.nix`) reconciles Coolify
applications into GlitchTip every minute. For every runnable application it
creates a GlitchTip project under the `Infrastructure` organization
(`infrastructure` slug, `default` team) and writes Coolify environment
variables for both production and preview deployments:

| Variable | Value |
| --- | --- |
| `GLITCHTIP_DSN` | Project DSN, e.g. `https://<key>@glitchtip.intern.olimo.me/<id>` |
| `SENTRY_DSN` | Same DSN (compatibility alias for Sentry SDKs) |
| `GLITCHTIP_ENVIRONMENT` | `production` or `preview` |
| `GLITCHTIP_PROJECT` | GlitchTip project slug |

Documentation, Storybook, static landing/marketing and demo applications are
intentionally skipped: their app name contains `docs`, `documentation`,
`docusaurus`, `storybook`, `website`, `landing`, `marketing` or `demo`, their
build pack is `static`, or their repository path points at a docs/website
directory. `GLITCHTIP_SYNC_EXCLUDE` and `GLITCHTIP_SYNC_INCLUDE` (comma-separated
app names or UUIDs) override the heuristic. In the current fleet this assigns
`managr`, `downlink`, `fritzbox-api`, `modular-ai-platform` and
`domains-visualization`, while skipping `managr-docs`, `ui-storybook`,
`stuttgart-uni-assistant` and `demo-compose`.

Tokens live only at `/var/lib/glitchtip-coolify-sync/env` (root:root, `0600`):

```bash
COOLIFY_API_TOKEN=<Coolify token with read, write, delete abilities>
GLITCHTIP_API_TOKEN=<GlitchTip API token with org/team/project scopes>
# optional overrides:
# GLITCHTIP_ORG_NAME=Infrastructure
# GLITCHTIP_ORG_SLUG=infrastructure
# GLITCHTIP_TEAM_SLUG=default
# GLITCHTIP_SYNC_EXCLUDE=
# GLITCHTIP_SYNC_INCLUDE=
```

The sync runner stores its last mapping in
`/var/lib/glitchtip-coolify-sync/state.json` and removes managed variables from
apps that are deleted or reclassified as documentation. It does not redeploy
applications; new environment variables take effect on the next deployment.

The client package is [`@infrastructure/glitchtip`](https://gitea.intern.olimo.me/infrastructure/glitchtip),
published to Verdaccio. Install it with `npm install @infrastructure/glitchtip`
(or `bun add @infrastructure/glitchtip`) and initialize it from the injected
variables:

```ts
import { createGlitchTipFromEnv } from "@infrastructure/glitchtip";

const glitchtip = createGlitchTipFromEnv(process.env);
glitchtip?.installGlobalHandlers();
```

It is a zero-dependency Sentry-envelope client with exception/message capture,
breadcrumbs, tags, user/contexts, `beforeSend`, global handlers, `wrapFetch`
and `flush()`. See the repository README for the full API.

## How it runs

`glitchtip.service` is a oneshot systemd unit that runs the module's start
script and then starts the compose stack. On every start it:

1. Creates `/var/lib/glitchtip/{secrets,postgres,uploads}` with root-only
   secrets (`0700`), PostgreSQL data owned by `999:999` and uploads owned by
   `5000:5000`.
2. Installs `compose.yaml` from `services/templates/glitchtip/`.
3. Generates `SECRET_KEY` and the PostgreSQL password once if missing and
   writes the root-only `secrets/postgres.env` and `secrets/glitchtip.env`
   files consumed by compose (`env_file`). When `myGlitchtip.openid.enable` is
   on, the Pocket ID client secret is read from
   `secrets/oidc_client_secret` into that env file.
4. Starts the hardened `glitchtip` stack: PostgreSQL, Valkey and web. With
   OpenID enabled it waits for health and then seeds the Pocket ID SocialApp
   row before returning.

The `web` container runs as UID/GID `5000:5000` (the image's `app` user),
`read_only: true`, all capabilities dropped, `no-new-privileges`, a pids limit,
a tmpfs `/tmp` and no host Docker socket. Only the uploads directory is
bind-mounted writable. `postgres` runs as `999:999` and `valkey` as
`999:1000` with read-only root filesystems and tmpfs scratch space; both are on
the internal `backend` compose network with no egress and no published ports.
Only `web` also joins the normal `edge` network so its loopback/Tailscale port
can be published. PostgreSQL runs with `max_locks_per_transaction=512`, as
recommended upstream for GlitchTip's partitioned tables.

Web and PostgreSQL healthchecks gate startup; GlitchTip 7 is a single process
that serves HTTP and consumes the background task queue (there is no separate
worker container any more). Database migrations run automatically on start via
`init_database`.

The compose file uses `/var/lib/glitchtip/...` defaults for the state/env
paths, so manual `docker compose -f /var/lib/glitchtip/compose.yaml` commands
work without exporting the systemd unit's environment. With non-default module
options, use `systemctl` or export the same `GLITCHTIP_*` variables when
running manual compose commands.

## State and backup

```text
/var/lib/glitchtip/
  compose.yaml
  postgres/              PostgreSQL data (PGDATA 18/docker, owned by 999:999)
  uploads/               source maps, debug files and symbolication caches (owned by 5000:5000)
  secrets/secret_key     generated Django SECRET_KEY (root, 0600)
  secrets/postgres_password  generated database password (root, 0600)
  secrets/oidc_client_secret Pocket ID OIDC client secret (root, 0600)
  secrets/glitchtip.env  generated GlitchTip env file (root, 0600)
  secrets/postgres.env   generated PostgreSQL env file (root, 0600)

/var/lib/glitchtip-coolify-sync/
  env                    Coolify + GlitchTip API tokens and sync options (root, 0600)
  state.json             last Coolify app -> GlitchTip project mapping
```

For a consistent backup, stop the service, copy `/var/lib/glitchtip` and start
it again:

```bash
sudo systemctl stop glitchtip
sudo tar -C /var/lib -czf /mnt/tank/backup/glitchtip-data.tgz glitchtip
sudo systemctl start glitchtip
```

The archive contains error events, user accounts, uploaded artifacts and the
secrets/passwords (including the Pocket ID OIDC client secret); protect it
accordingly. Back up `secrets/` with the database: deleting the password or
secret key while the PostgreSQL data directory still exists breaks
authentication and signs users out, and deleting `oidc_client_secret` prevents
the service from starting while OpenID is enabled. Valkey only holds cache,
sessions and queued tasks, so it is not backed up.

## Operations

```bash
sudo systemctl status glitchtip
sudo systemctl restart glitchtip
sudo journalctl -u glitchtip -n 100 --no-pager
sudo docker compose -f /var/lib/glitchtip/compose.yaml ps
sudo docker compose -f /var/lib/glitchtip/compose.yaml logs -f web
sudo systemctl status glitchtip-coolify-sync glitchtip-coolify-sync.timer
sudo journalctl -u glitchtip-coolify-sync -n 100 --no-pager
cat /var/lib/glitchtip-coolify-sync/state.json
```

## Upgrades

GlitchTip 7 requires PostgreSQL 15 or newer and runs the web server, background
worker and scheduler in one process; `glitchtip/glitchtip:7.0.1` is pinned by
`myGlitchtip.image`. Change the tag in `configuration.nix` and run
`nixos-rebuild switch`; migrations run automatically on container start.
Check the upstream release notes before moving major versions (7.0 renamed
several retention/registration environment variables and removed separate
worker settings).

PostgreSQL is pinned separately by `myGlitchtip.postgresImage`. A major
PostgreSQL upgrade (for example 18 to 19) needs a dump and restore into the new
data directory, not just a new tag:

```bash
sudo systemctl stop glitchtip
sudo docker compose -f /var/lib/glitchtip/compose.yaml up -d postgres
sudo docker compose -f /var/lib/glitchtip/compose.yaml exec -T postgres \
  pg_dump -U glitchtip glitchtip | gzip > /mnt/tank/backup/glitchtip-db.sql.gz
# After changing the image tag and rebuilding, restore into the fresh database:
# gunzip -c /mnt/tank/backup/glitchtip-db.sql.gz | \
#   sudo docker compose -f /var/lib/glitchtip/compose.yaml exec -T postgres \
#   psql -U glitchtip glitchtip
```

To wipe all GlitchTip state while keeping the module enabled:

```bash
sudo systemctl stop glitchtip
sudo rm -rf /var/lib/glitchtip/postgres /var/lib/glitchtip/uploads /var/lib/glitchtip/secrets
sudo systemctl start glitchtip
```

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Web UI / ingest API unavailable | `ss -ltn | grep 8002`; `journalctl -u glitchtip -n 100`; `docker compose -f /var/lib/glitchtip/compose.yaml ps` |
| Web container unhealthy or exits | `docker compose -f /var/lib/glitchtip/compose.yaml logs web`; verify `/var/lib/glitchtip/secrets/glitchtip.env` exists and PostgreSQL is healthy |
| `400 Bad Request` / `DisallowedHost` | add the hostname used to `myGlitchtip.allowedHosts` (or fix `publicUrl`) and restart the service |
| `CSRF verification failed` behind Caddy | `publicUrl` must match the external origin (`https://glitchtip.intern.olimo.me`); Caddy forwards `X-Forwarded-Proto: https` |
| Pocket ID button missing on login page | check `/api/settings/` contains `socialApps` with `provider: "pocket-id"`; `journalctl -u glitchtip -n 100` and `docker compose -f /var/lib/glitchtip/compose.yaml logs web` |
| Pocket ID sign-in fails with TLS/self-signed or `TRAEFIK DEFAULT CERT` | the edge subnet fell outside `172.16.0.0/12`; check `myGlitchtip.subnet` / `GLITCHTIP_SUBNET` (default `172.31.241.0/24`) and `docker network inspect glitchtip_edge` |
| OpenID service start fails | ensure `/var/lib/glitchtip/secrets/oidc_client_secret` exists (root, `0600`) and matches the Pocket ID client secret |
| Registration rejected | self-registration closes after the first account; temporarily set `extraEnvironment.ENABLE_USER_REGISTRATION = "True"` or invite users from an organization |
| Database authentication fails | `/var/lib/glitchtip/postgres` must be owned by `999:999` and `/var/lib/glitchtip/secrets/postgres.env` must match the password set on first init; do not delete `secrets/` while `postgres/` exists |
| `out of shared memory` / lock errors | keep `max_locks_per_transaction=512` in the compose command and make sure the Postgres container was recreated |
| Source map / upload errors | verify `/var/lib/glitchtip/uploads` is owned by `5000:5000` and writable |
| No emails arrive | default `emailUrl` is `consolemail://` (logs only); configure `smtp://` via `myGlitchtip.emailUrl` or `extraEnvironment.EMAIL_URL` |
| Coolify app not assigned a project | check `journalctl -u glitchtip-coolify-sync -n 100` and `state.json`; add the app name/UUID to `myGlitchtipCoolifySync` env file `GLITCHTIP_SYNC_INCLUDE`/`GLITCHTIP_SYNC_EXCLUDE` if the docs/demo heuristic is wrong |
| Sync fails with 401/403 | `/var/lib/glitchtip-coolify-sync/env` tokens must be readable by root; Coolify token needs read/write/delete and GlitchTip token needs org/team/project scopes |
| Tailscale clients cannot connect | check `ss -ltn | grep 8002` shows the Tailscale address (`100.86.218.104:8002`) and that `myGlitchtip.bindAddress` is set to it |
