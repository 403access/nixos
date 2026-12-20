# Verdaccio

`myVerdaccio` runs [Verdaccio](https://verdaccio.org/) as a private npm
registry on the host in Docker. It is defined in `verdaccio.nix` and enabled
in `configuration.nix`. Verdaccio is not packaged in nixpkgs, so the module
runs the pinned `verdaccio/verdaccio` image with a hardened compose file from
`services/templates/verdaccio/`.

## Endpoints

| Service | Address |
| --- | --- |
| Web UI / npm registry (Tailscale HTTPS, canonical) | <https://verdaccio.intern.olimo.me/> (tailnet only) |
| Published host address (HTTP backend) | `100.86.218.104:4873` (Tailscale interface) |
| Container port | `4873` |

`https://verdaccio.intern.olimo.me/` is the canonical registry URL served by
the `olimo-me` Caddy vhost on the Tailscale-only `*.intern.olimo.me` namespace;
it proxies to the host's Tailscale backend address (`100.86.218.104:4873`).
The raw HTTP listener is published there so Tailscale clients and Coolify's
`coolify` Docker network (`172.22.0.0/16`) can reach the registry. Docker-published ports
bypass the NixOS INPUT firewall, so binding the Tailscale address instead of
`0.0.0.0` is what keeps port `4873` unreachable from the LAN. From another
machine either use the canonical HTTPS URL or tunnel the raw HTTP port:

```bash
ssh -N -L 4873:100.86.218.104:4873 nixos@192.168.178.5
```

Then open <http://127.0.0.1:4873/>.

## Configuration

```nix
myVerdaccio = {
  enable = true;
  port = 4873;                       # host port
  bindAddress = "100.86.218.104";    # Tailscale address (not the LAN)
  adminUser = "admin";               # bootstrap user seeded once
  image = "docker.io/verdaccio/verdaccio:7.2.0";
  openid = {
    enable = true;
    providerHost = "https://id.intern.olimo.me";
    clientId = "<Pocket ID OIDC client ID>";
    # clientSecretFile defaults to /var/lib/verdaccio/secrets/oidc_client_secret
    authorizedGroups = [ "admins" ];
    usernameClaim = "email";
  };
};
```

The default `settings` generate a `config.yaml` with:

- `storage` under `/verdaccio/storage/data`
- bcrypt `htpasswd` authentication at `/verdaccio/storage/htpasswd`
- `max_users = -1` (self-registration disabled; only the bootstrap admin exists)
- optional Pocket ID OIDC authentication and web UI login via the pinned
  `verdaccio-openid` plugin mounted from the Nix store when `openid.enable` is on
- anonymous read access (`access: $all`) and authenticated
  publish/unpublish (`publish/unpublish: $authenticated`)
- the `npmjs` uplink proxying packages from `https://registry.npmjs.org/` with `cache: true` (missing package metadata and tarballs are downloaded once and cached under `/verdaccio/storage/data`, then served locally)

Set `myVerdaccio.settings` to override the generated Verdaccio configuration;
keep using container paths for `storage`, `plugins` and `auth.htpasswd.file`.

## First login

The bootstrap admin account is seeded into the htpasswd file on first start:

- Username: `admin`
- Password: generated at `/var/lib/verdaccio/secrets/admin_password`

```bash
sudo cat /var/lib/verdaccio/secrets/admin_password
```

Use it to log in at <https://verdaccio.intern.olimo.me/> or with npm:

```bash
npm login --registry https://verdaccio.intern.olimo.me/ --auth-type=legacy
```

Verdaccio 7 accepts Basic auth on the login endpoint (`basicLogin: true` in
the generated config), so `npm login` prompts for the username and password
from the files above.

The password file is only used to seed the htpasswd file once; later password
changes made through the registry are preserved across restarts and rebuilds.
The seeded admin is the only local htpasswd user because registration is disabled;
it remains as the break-glass login while Pocket ID is unavailable.

## Pocket ID single sign-on

Verdaccio uses the pinned [`verdaccio-openid`](https://github.com/kuoruan/verdaccio-openid)
plugin (`0.21.1`, built and mounted read-only from the Nix store) for Pocket ID
OIDC login in the web UI and npm CLI. The `Pocket ID`/`Sign in with Pocket ID`
button appears alongside the local password dialog because `keep-passwd-login`
is enabled. Only users whose Pocket ID `groups` claim includes `admins` may
sign in.

The Pocket ID client **Verdaccio** has these callback URLs:

- `https://verdaccio.intern.olimo.me/-/oauth/callback` — web UI
- `https://verdaccio.intern.olimo.me/-/oauth/callback/authn` — npm Web Authn CLI

The plugin does not send a PKCE challenge, so the Pocket ID client must keep
`pkce_enabled=0` (like the Gitea client); otherwise Pocket ID rejects the
authorize request with `invalid_request: This client requires PKCE, but the
'code_challenge' parameter is missing.` The client ID is configured in
`configuration.nix` (`myVerdaccio.openid.clientId`) and the client secret is
stored root-only at `/var/lib/verdaccio/secrets/oidc_client_secret` (mode
`0600`). The secret is passed to the container only through the service
environment and is not written into the Nix store. OIDC state and user-info
cache are stored under `/var/lib/verdaccio/storage/openid`.

Web UI / npm login:

```bash
# opens Pocket ID in the browser (npm v9+ uses Web Authn by default)
npm login --registry https://verdaccio.intern.olimo.me/
# npm v8.14–v8.x:
npm login --auth-type=web --registry https://verdaccio.intern.olimo.me/
# older npm / alternative CLI helper:
npx verdaccio-openid@latest --registry https://verdaccio.intern.olimo.me/
```

Existing `npm`, `pnpm` or Yarn sessions can also keep using the seeded
htpasswd admin login as break-glass. When the OIDC client is recreated or the
client secret rotates, write the new secret to
`/var/lib/verdaccio/secrets/oidc_client_secret` (root, `0600`) and restart
`verdaccio.service`.

Operations:

```bash
sudo systemctl restart verdaccio
sudo docker logs --tail 100 verdaccio-verdaccio-1
```

Verify discovery and the authorize start redirect from the host:

```bash
docker exec verdaccio-verdaccio-1 \
  wget -qO- https://id.intern.olimo.me/.well-known/openid-configuration | head
curl -sS -D - -o /dev/null https://verdaccio.intern.olimo.me/-/oauth/authorize | head
```

The second command should return `302` to
`https://id.intern.olimo.me/authorize?...redirect_uri=https%3A%2F%2Fverdaccio.intern.olimo.me%2F-%2Foauth%2Fcallback...`.
Pocket ID must accept that URL into `/interaction?...`; if it redirects back
with `error=invalid_request` mentioning PKCE, set `pkce_enabled=0` on the
Pocket ID client.

## Using the registry

```bash
npm config set registry https://verdaccio.intern.olimo.me/
npm whoami --registry https://verdaccio.intern.olimo.me/
npm publish
```

To point a single project at the registry, add a `.npmrc`:

```ini
registry=https://verdaccio.intern.olimo.me/
```

Packages not published privately are proxied to and cached from npmjs.org.
The first request for a package stores its metadata and tarball under
`/var/lib/verdaccio/storage/data`; subsequent installs are served locally.

## Builds and local clients

**Coolify Docker builds.** Coolify applications and services receive these
environment variables (build-time and runtime) so npm, pnpm, Yarn, Bun and
Corepack in Docker builds use Verdaccio:

```text
NPM_CONFIG_REGISTRY=https://verdaccio.intern.olimo.me/
npm_config_registry=https://verdaccio.intern.olimo.me/
YARN_REGISTRY=https://verdaccio.intern.olimo.me/
YARN_NPM_REGISTRY_SERVER=https://verdaccio.intern.olimo.me/
PNPM_CONFIG_REGISTRY=https://verdaccio.intern.olimo.me/
COREPACK_NPM_REGISTRY=https://verdaccio.intern.olimo.me
BUN_CONFIG_REGISTRY=https://verdaccio.intern.olimo.me/
```

Coolify injects build-time variables into Dockerfile builds as build ARGs
(`ARG` declarations are added automatically), passes them to Nixpacks/Railpack
and exposes them to Docker Compose builds through the build-time env file.
They are currently set on the `demo-compose` and `modular-ai-platform`
applications; add the same variables to any new Coolify application or service
that runs JavaScript package installs during its build. The IP is used because Coolify build
containers have a separate resolver from the host.

**NixOS local builds.** `myNpmRegistry` (`npm-registry.nix`) sets
`NPM_CONFIG_REGISTRY`, `npm_config_registry`, `YARN_REGISTRY`,
`YARN_NPM_REGISTRY_SERVER`, `PNPM_CONFIG_REGISTRY`,
`COREPACK_NPM_REGISTRY` and `BUN_CONFIG_REGISTRY` in NixOS session variables,
and writes matching `~/.npmrc`, `~/.yarnrc`, `~/.yarnrc.yml` and
`~/.bunfig.toml` files for `root` and `nixos`. The configured registry URL is
`https://verdaccio.intern.olimo.me/`.

**macOS local builds.** The workstation's `~/.npmrc`, `~/.yarnrc`,
`~/.yarnrc.yml`, `~/.bunfig.toml` and `~/.zshenv` are configured with the same
Verdaccio URL (`https://verdaccio.intern.olimo.me/`). This relies on the Mac
being connected to Tailscale.

Local Docker builds on a machine do not inherit the host's npm configuration:
pass `--build-arg NPM_CONFIG_REGISTRY=https://verdaccio.intern.olimo.me/`
(or declare an `ARG` in the Dockerfile) or use Coolify, which injects the
build-time variables automatically.

## How it runs

`verdaccio.service` is a oneshot systemd unit that runs the module's start
script and then starts the compose stack. On every start it:

1. Creates `/var/lib/verdaccio/{conf,storage,secrets}` and fixes ownership for
   the image user (`10001:65533`).
2. Installs `compose.yaml` from `services/templates/verdaccio/` and writes the
   generated `config.yaml` read-only into the container.
3. Generates the admin password if missing and seeds `htpasswd` if missing.
4. Starts the hardened `verdaccio` container.

The container runs with `read_only: true`, all capabilities dropped,
`no-new-privileges`, a pids limit, a read-only config mount and only the
storage directory bind-mounted writable. No host Docker socket is mounted.
The compose file uses `/var/lib/verdaccio/...` defaults for the config and
storage mounts, so manual `docker compose -f /var/lib/verdaccio/compose.yaml`
commands work without exporting the systemd unit's environment.

## State and backup

```text
/var/lib/verdaccio/
  compose.yaml
  conf/config.yaml       generated from myVerdaccio.settings
  storage/data/          package metadata and tarballs
  storage/htpasswd       registry users (bcrypt hashes)
  secrets/admin_password bootstrap admin password
```

For a consistent backup, stop the service, copy `/var/lib/verdaccio` and
start it again:

```bash
sudo systemctl stop verdaccio
sudo tar -C /var/lib -czf /mnt/tank/backup/verdaccio-data.tgz verdaccio
sudo systemctl start verdaccio
```

The archive contains the private packages, credentials and bootstrap admin
password; protect it accordingly.

## Operations

```bash
sudo systemctl status verdaccio
sudo systemctl restart verdaccio
sudo journalctl -u verdaccio -n 100 --no-pager
sudo docker compose -f /var/lib/verdaccio/compose.yaml ps
sudo docker compose -f /var/lib/verdaccio/compose.yaml logs -f verdaccio
```

## Upgrades

The image tag is pinned by `myVerdaccio.image`. Change the tag in
`configuration.nix` and run `nixos-rebuild switch` to pull the new image and
recreate the container. Package storage and users stay under
`/var/lib/verdaccio`.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Web UI / registry unavailable | `ss -ltn | grep 4873`; `journalctl -u verdaccio -n 100`; `docker compose -f /var/lib/verdaccio/compose.yaml ps` |
| Container exits immediately | `docker compose -f /var/lib/verdaccio/compose.yaml logs verdaccio`; verify `/var/lib/verdaccio/storage` is owned by `10001:65533` |
| Login rejected | `sudo cat /var/lib/verdaccio/secrets/admin_password`; check `/var/lib/verdaccio/storage/htpasswd` exists and is readable |
| Registration rejected | expected: `max_users: -1` disables self-registration; the bootstrap admin is the only user |
| Cannot publish | confirm you ran `npm login --registry https://verdaccio.intern.olimo.me/`; publish requires an authenticated user |
| Tailscale clients cannot connect | check `ss -ltn | grep 4873` shows the Tailscale address (`100.86.218.104:4873`) and that `myVerdaccio.bindAddress` is set to it |
