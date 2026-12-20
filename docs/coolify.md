# Coolify

`myCoolify` runs [Coolify](https://coolify.io/) on the host in Docker. Coolify
is a self-hosted PaaS: unlike the isolated project stacks under
`/var/lib/projects`, it must manage the host Docker daemon and deploy
containers as root. It is defined in `coolify.nix` and enabled in
`configuration.nix`.

Upstream Coolify ships an install script that does not list NixOS as a
supported OS. This repository bootstraps the same stack declaratively through
NixOS and the upstream compose files in `services/templates/coolify/`.

## Endpoints

| Service | Address |
| --- | --- |
| Dashboard / API | <http://127.0.0.1:8001/> |
| Realtime WebSocket | `127.0.0.1:6001` |
| Terminal WebSocket | `127.0.0.1:6002` |
| Coolify proxy (Traefik) | `0.0.0.0:80`, `0.0.0.0:443`, `0.0.0.0:8080` |

The dashboard and its WebSocket ports are published on loopback only by the
generated `docker-compose.custom.yml`. Coolify's own proxy is created by
Coolify on the host and publishes 80, 443 and 8080 on all interfaces, as
Coolify does by default. The dashboard uses port `8001` instead of the upstream
default `8000` because `8000` is used by another service on this host; `8080`
is reserved for Coolify's proxy.

From another machine, tunnel the dashboard:

```bash
ssh -N -L 8001:127.0.0.1:8001 nixos@192.168.178.5
```

Then open <http://127.0.0.1:8001/>.

## Configuration

```nix
myCoolify = {
  enable = true;
  port = 8001;             # loopback dashboard / API
  realtimePort = 6001;
  terminalPort = 6002;
  bindAddress = "127.0.0.1";
  version = "4.7.11";      # first-install image tag
  rootUsername = "admin";
  rootEmail = "admin@nixos.local";
};
```

The module adds `curl`, `git`, `jq`, `openssl` and `wget` to the system path
because Coolify executes them over SSH on this host.

## First login

The initial root account is created by Coolify's `RootUserSeeder` on first
start:

- Email: `admin@nixos.local`
- Username: `admin`
- Password: generated at `/data/coolify/root-password`

```bash
sudo cat /data/coolify/root-password
```

The password is also present in `/data/coolify/source/.env` as
`ROOT_USER_PASSWORD`. Change it in the Coolify UI after logging in.
Registration is disabled once the root user exists.

### Single sign-on (Pocket ID)

On the live host Coolify's root user email is mapped to
`pocket-id.intern@olimo.me` so Pocket ID OIDC login links to the existing root
account; the local root password remains break-glass. Live OIDC configuration
in `oauth_settings` (provider `oidc`): enabled,
`base_url=https://id.intern.olimo.me`, callback
`https://coolify.intern.olimo.me/auth/oidc/callback`, scopes
`openid email profile`, PKCE, verified email required,
`allow_registration=false`, `auto_join_root_team=false`. Coolify accepts the
login only when Pocket ID returns `email_verified: true` for the user (mark
the user's email verified in Pocket ID **Administration → Users**, using the
mail button next to **Email**). See [`sso.md`](sso.md) for client
registration, tests and troubleshooting.

## How it runs

`coolify.service` is a oneshot systemd unit that runs
`scripts/coolify-start.sh`. On every start it:

1. Creates the directory layout under `/data/coolify` (Coolify's hard-coded
   state path), owned by UID 9999.
2. Seeds `docker-compose.yml`, `docker-compose.prod.yml`, `.env.production`,
   `upgrade.sh` and `upgrade-postgres.sh` from the repository templates when
   they are missing.
3. Writes `docker-compose.custom.yml` to override the published ports to
   loopback (`127.0.0.1:8001`, `6001`, `6002`).
4. Generates `/data/coolify/source/.env` once with random application,
   database, Redis, Reverb and root-user secrets if it does not exist.
5. Generates the SSH key Coolify uses to manage this host as root and
   authorizes it in `/root/.ssh/authorized_keys`. The initial key is imported
   by Coolify's seeder into its database; a public-key marker is kept at
   `/data/coolify/root-ssh-key.pub` so restarts do not generate duplicate
   keys.
6. Ensures the `coolify` Docker network exists and starts the compose project
   (`coolify`, `coolify-db`, `coolify-redis`).

Coolify then manages its own `coolify-proxy` and `coolify-sentinel` containers
over root SSH. These containers mount the host Docker socket by design; do not
run untrusted applications with Coolify. Use `mySandbox` for untrusted code.

## State and backup

State lives under `/data/coolify/` apart from the Docker volumes for the
database and Redis:

- `/data/coolify/source/.env` — generated secrets and configuration; back this
  up.
- `/data/coolify/root-password` — initial root password marker.
- `/data/coolify/root-ssh-key.pub` — public key authorized for Coolify's root
  SSH access.
- `/data/coolify/applications`, `databases`, `services`, `backups`, `images`,
  `proxy`, `sentinel` — Coolify-managed project data and proxy config.
- Docker volumes `coolify-db` and `coolify-redis` — Coolify database and Redis.
- `/data/coolify/ssh` — Coolify's SSH keys.

For a consistent backup, stop Coolify, back up `/data/coolify` and the volumes,
then start it again. At minimum back up `/data/coolify/source/.env`,
`/data/coolify/root-password` and a database dump.

## Container registry image deployments

Built application images can be pushed to the internal Zot registry and pulled
by Coolify instead of rebuilt on the host. The `downlink` application
(`pjfo0nidt8n8x2p0zusqhi0f`) is configured as a Docker-image application using
`registry.intern.olimo.me/infrastructure/downlink:<git-sha>`; publish updates
with `scripts/registry-publish-image.sh` and roll out an immutable tag with
`scripts/coolify-deploy-image.sh`. Coolify's local deployment helper uses root's
`/root/.docker/config.json` registry login. See
[`container-registry.md`](container-registry.md) for the registry, pull-through
cache, BuildKit cache and Docker maintenance timer.

## Gitea webhook deployments

Coolify can receive signed Gitea push webhooks through its manual webhook
endpoint:

```text
http://127.0.0.1:8001/webhooks/source/gitea/events/manual
```

Create an organization or repository webhook in Gitea with content type
`json`, event `push`, and the same secret configured as
`manual_webhook_secret_gitea` on the Coolify application. The Gitea module sets
`webhook.ALLOWED_HOST_LIST = "external,loopback"` so Gitea may deliver to the
loopback Coolify endpoint.

The deployed examples use the Gitea organization **Bravecrumb Innovations UG**
(`bravecrumb-innovations-ug`) and the public repositories `demo-compose` and
`modular-ai-platform` on branch `main`. Coolify's deployment helper container
clones them from
`http://nixos.tail8e6471.ts.net:3002/bravecrumb-innovations-ug/<repo>.git`;
Gitea's HTTP listener accepts Tailscale and the Coolify Docker subnet while
the LAN remains firewalled. A push to `main` queues an automatic Coolify
deployment.

`modular-ai-platform` runs the core stack from
`deploy/coolify/docker-compose.yml` (base directory `/deploy/coolify`), with
PostgreSQL/pgvector, Redis, SeaweedFS, LiteLLM, Control/Query API, worker,
mock services, and the nginx web studio. The compose file exposes no host
ports; Coolify's proxy serves the web service at
`http://modular-ai-platform.100.86.218.104.sslip.io` (the `sslip.io` hostname
resolves to the host's Tailscale IP `100.86.218.104`). The `litellm` service
builds `deploy/docker/Dockerfile.litellm` so its config is part of the image
instead of a relative file mount. Application secrets (`POSTGRES_PASSWORD`,
`QUERY_API_TOKEN_SECRET`, `AI_GATEWAY_API_KEY`) are generated in Coolify's
environment variables, alongside the Verdaccio registry build variables.

## Operations

```bash
sudo systemctl status coolify
sudo systemctl restart coolify
sudo journalctl -u coolify -n 100 --no-pager
docker ps --filter name=coolify --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
docker logs --tail 100 coolify
```

The compose project files are in `/data/coolify/source`:

```bash
sudo docker compose --env-file /data/coolify/source/.env \
  -f /data/coolify/source/docker-compose.yml \
  -f /data/coolify/source/docker-compose.prod.yml \
  -f /data/coolify/source/docker-compose.custom.yml ps
```

`systemctl stop coolify` stops the core compose stack through
`scripts/coolify-stop.sh`. Coolify's `coolify-proxy` and `coolify-sentinel`
containers are created outside that compose project and may need to be stopped
separately with `docker stop` if you want to take the whole platform down.

## Upgrades

The installed image tag is pinned in `/data/coolify/source/.env` as
`LATEST_IMAGE` (initially `4.7.11`) and Coolify auto-updates are disabled with
`AUTOUPDATE=false`. To upgrade, use Coolify's manual update action in the UI
(which runs its upstream `upgrade.sh`), or change the tag and compose files
manually. The `myCoolify.version` option is used when `.env` is first
generated; changing it later does not rewrite an existing `.env`.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Dashboard unavailable | `ss -ltn | grep 8001`; `journalctl -u coolify -n 100` |
| Proxy container fails to start | `docker logs coolify-proxy`; port 8080/80/443 must be free; keep the Coolify dashboard off 8080 |
| Server validation says OS not supported | upstream `Server::validateOS()` does not list NixOS; the pre-seeded `localhost` server is already marked reachable/usable and deployments work. Avoid re-running the upstream OS validation flow. |
| Coolify cannot reach the host over SSH | check `/root/.ssh/authorized_keys` and `docker exec coolify ssh -i /var/www/html/storage/app/ssh/keys/ssh_key@* root@host.docker.internal` |
| Root login rejected | `sudo cat /data/coolify/root-password`; the seeder only creates the user once |
| OIDC login says "Your sign-in provider did not verify your email address" | Pocket ID returned `email_verified: false`. In Pocket ID **Administration → Users** edit the user and click the mail button next to **Email** to **Mark as verified**, save, then retry. Enable **Emails verified by default** under **Application Configuration → Email** (or set `UI_CONFIG_DISABLED=true` plus `EMAILS_VERIFIED=true` in `pocket-id.nix`) so future email changes stay verified. |
| Disk usage grows | inspect Docker images/volumes in the Coolify UI or `docker system df`; `myDockerCache` prunes unused images/BuildKit cache weekly (see [`container-registry.md`](container-registry.md)); Coolify pulls deployment images on the host daemon |
