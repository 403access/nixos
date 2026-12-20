# GlitchTip

`myGlitchtip` runs [GlitchTip](https://glitchtip.com/) (Sentry-compatible
error tracking) in hardened Docker on the host: one GlitchTip 7 web/task
container, PostgreSQL 18 and Valkey 9. It is defined in `glitchtip.nix` and
enabled in `configuration.nix`. GlitchTip is not packaged in nixpkgs, so the
module runs the pinned upstream images with a hardened compose file from
`services/templates/glitchtip/`.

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
  # emailUrl = "smtp://100.86.218.104:587";
  # defaultFromEmail = "glitchtip@olimo.me";
  # image = "docker.io/glitchtip/glitchtip:7.0.1";
  # extraEnvironment.GLITCHTIP_RETENTION_DAYS = "30";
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
create the first account. Because `ENABLE_USER_REGISTRATION=False` still allows
the first user to register, the bootstrap account succeeds and later public
sign-ups are disabled. The first organization creation is also allowed; after
that only superusers can create more organizations unless
`ENABLE_ORGANIZATION_CREATION` is enabled.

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

## How it runs

`glitchtip.service` is a oneshot systemd unit that runs the module's start
script and then starts the compose stack. On every start it:

1. Creates `/var/lib/glitchtip/{secrets,postgres,uploads}` with root-only
   secrets (`0700`), PostgreSQL data owned by `999:999` and uploads owned by
   `5000:5000`.
2. Installs `compose.yaml` from `services/templates/glitchtip/`.
3. Generates `SECRET_KEY` and the PostgreSQL password once if missing and
   writes the root-only `secrets/postgres.env` and `secrets/glitchtip.env`
   files consumed by compose (`env_file`).
4. Starts the hardened `glitchtip` stack: PostgreSQL, Valkey and web.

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
  secrets/glitchtip.env  generated GlitchTip env file (root, 0600)
  secrets/postgres.env   generated PostgreSQL env file (root, 0600)
```

For a consistent backup, stop the service, copy `/var/lib/glitchtip` and start
it again:

```bash
sudo systemctl stop glitchtip
sudo tar -C /var/lib -czf /mnt/tank/backup/glitchtip-data.tgz glitchtip
sudo systemctl start glitchtip
```

The archive contains error events, user accounts, uploaded artifacts and the
secrets/passwords; protect it accordingly. Back up `secrets/` with the
database: deleting the password or secret key while the PostgreSQL data
directory still exists breaks authentication and signs users out. Valkey only
holds cache, sessions and queued tasks, so it is not backed up.

## Operations

```bash
sudo systemctl status glitchtip
sudo systemctl restart glitchtip
sudo journalctl -u glitchtip -n 100 --no-pager
sudo docker compose -f /var/lib/glitchtip/compose.yaml ps
sudo docker compose -f /var/lib/glitchtip/compose.yaml logs -f web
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
| Registration rejected | self-registration closes after the first account; temporarily set `extraEnvironment.ENABLE_USER_REGISTRATION = "True"` or invite users from an organization |
| Database authentication fails | `/var/lib/glitchtip/postgres` must be owned by `999:999` and `/var/lib/glitchtip/secrets/postgres.env` must match the password set on first init; do not delete `secrets/` while `postgres/` exists |
| `out of shared memory` / lock errors | keep `max_locks_per_transaction=512` in the compose command and make sure the Postgres container was recreated |
| Source map / upload errors | verify `/var/lib/glitchtip/uploads` is owned by `5000:5000` and writable |
| No emails arrive | default `emailUrl` is `consolemail://` (logs only); configure `smtp://` via `myGlitchtip.emailUrl` or `extraEnvironment.EMAIL_URL` |
| Tailscale clients cannot connect | check `ss -ltn | grep 8002` shows the Tailscale address (`100.86.218.104:8002`) and that `myGlitchtip.bindAddress` is set to it |
