# Gitea

`myGitea` runs [Gitea](https://about.gitea.com/) as a native NixOS service on
the host, not inside a VM or Docker. It is defined in `gitea.nix` and enabled
in `configuration.nix`.

## Endpoints

| Service | Address |
| --- | --- |
| Web UI / API (Tailscale HTTPS, canonical) | <https://nixos.tail8e6471.ts.net:9443/> (tailnet only) |
| Web UI / API (loopback) | <http://127.0.0.1:3002/> |
| Legacy HTTP (Coolify helper / existing clone URLs) | <http://nixos.tail8e6471.ts.net:3002/> (tailnet only) |
| Git over SSH | `ssh://git@127.0.0.1:2222/<owner>/<repo>.git` |

The canonical external URL is published through Tailscale Serve on HTTPS port
`9443` (automatic Tailscale certificate) to the loopback listener. It is set
as `publicUrl` and written into Gitea's `ROOT_URL`, so generated links and OIDC
callbacks use HTTPS. The built-in SSH server stays on loopback. The HTTP
listener is still bound to `0.0.0.0:3002`: Coolify's `coolify` Docker network
(`172.22.0.0/16`) uses it to clone repositories and existing deployment clone
URLs point at it. The host firewall still blocks port `3002` from the LAN.
Nothing is opened with `openFirewall`.

From another machine, either open
<https://nixos.tail8e6471.ts.net:9443/> on the tailnet or use an SSH tunnel:

```bash
ssh -N -L 3002:127.0.0.1:3002 -L 2222:127.0.0.1:2222 nixos@192.168.178.5
```

Then open <http://127.0.0.1:3002/> (or the HTTPS tailnet URL). Git clone and
push commands work through the forwarded SSH port, using
`ssh://git@127.0.0.1:2222/...` or an `~/.ssh/config` entry with `HostName
127.0.0.1` and `Port 2222`.

## Configuration

```nix
myGitea = {
  enable = true;
  port = 3002;             # web UI / API
  sshPort = 2222;          # git-over-SSH
  bindAddress = "0.0.0.0"; # HTTP: Tailscale + Coolify Docker network; LAN firewalled
  sshBindAddress = "127.0.0.1"; # built-in SSH stays loopback
  domain = "127.0.0.1";    # host used in generated web/SSH URLs
  publicUrl = "https://nixos.tail8e6471.ts.net:9443/"; # ROOT_URL (HTTPS)
  tailscaleServe = {
    enable = true;         # automatic HTTPS certificate on the tailnet
    httpsPort = 9443;      # 443 = nixos-control, 8443 = Pocket ID
  };
  openFirewall = false;
};
```

The module configures Gitea's built-in SSH server (`START_SSH_SERVER = true`),
the SQLite database, `main` as the default branch and disabled registration.
It sets `webhook.ALLOWED_HOST_LIST = "external,loopback"` so organization
webhooks may POST to the local Coolify instance at `127.0.0.1:8001`. The
generated `app.ini` and secrets are managed by the NixOS `services.gitea`
module; the secret files live under `/var/lib/gitea/custom/conf/`.

`publicUrl` must end with a slash and is required when
`tailscaleServe.enable` is true. With `tailscaleServe` enabled the module adds
`gitea-tailscale-serve.service`, which runs
`tailscale serve --bg --https=9443 http://127.0.0.1:3002`. `PROTOCOL` stays
`http` because the internal listener is plain HTTP behind Tailscale Serve;
`ROOT_URL` carries the external HTTPS URL, and Gitea reads the forwarded
scheme from the reverse-proxy headers.

## First login

The first admin account is created once on the first start:

- Username: `nixos`
- Email: `nixos@localhost`
- Password: generated at `/var/lib/gitea/secrets/admin_password`

```bash
sudo cat /var/lib/gitea/secrets/admin_password
```

Log in and change the password in the UI. The bootstrap service only creates
the account when it does not exist; later password changes are not
overwritten on rebuild or restart. Public registration is disabled.

## State and services

```text
/var/lib/gitea/
  data/gitea.db          SQLite database
  repositories/          Git repositories
  custom/conf/           generated app.ini and secrets
  secrets/admin_password bootstrap admin password
```

| Unit | Purpose |
| --- | --- |
| `gitea.service` | Gitea web and built-in SSH server |
| `gitea-secrets.service` | One-shot generation of the admin password |
| `gitea-admin.service` | One-shot creation of the `nixos` admin account |
| `gitea-tailscale-serve.service` | Publishes HTTPS (port `9443`) through Tailscale Serve |

## Operations

```bash
sudo systemctl status gitea gitea-admin gitea-secrets gitea-tailscale-serve
sudo systemctl restart gitea
sudo journalctl -u gitea -n 100 --no-pager
sudo tailscale serve status
```

The module runs Gitea's database migration in the service `preStart` hook, so
upgrading the `gitea` package through nixpkgs and running `nixos-rebuild
switch` is the normal upgrade path.

## Remote access

The canonical URL is reachable over Tailscale at
`https://nixos.tail8e6471.ts.net:9443/`; the LAN remains blocked by the
firewall and port 443 is used by other Tailscale Serve handlers. Keep
`openFirewall = false` and use the SSH tunnel for loopback access or
git-over-SSH. `publicUrl` controls Gitea's generated links and OIDC callback
base; the legacy HTTP listener on port `3002` stays available for Coolify's
Docker network and existing deployment clone URLs.

## Single sign-on (Pocket ID OIDC)

Pocket ID runs at <https://nixos.tail8e6471.ts.net:8443/> (see
[`sso.md`](sso.md)). To sign in to Gitea through it:

1. In Pocket ID, create a confidential client named `Gitea` with callback URL
   `https://nixos.tail8e6471.ts.net:9443/user/oauth2/pocket-id/callback` and
   allow the `admins` group. Copy the client ID and secret.
2. In Gitea, open **Site Administration → Authentication Sources → Add
   Authentication Source → OAuth2** (OpenID Connect):
   - Name: `pocket-id` (the callback path above uses this name)
   - Provider: `OpenID Connect`
   - Client ID / Client Secret: from Pocket ID
   - Auto Discovery URL:
     `https://nixos.tail8e6471.ts.net:8443/.well-known/openid-configuration`
   - Scopes: `openid email profile groups`
3. Keep the local **Local** authentication source and the `nixos` admin
   password as break-glass. Test in a private browser window before relying
   on Pocket ID.

Pocket ID rejects `http://` callback URLs (except localhost), which is why
Gitea's canonical URL is the HTTPS Tailscale Serve endpoint. The OIDC client
secret lives in Gitea's database under `/var/lib/gitea`; the Pocket ID client
secret is stored in Pocket ID's encrypted database.

## Repositories and profile pages

Gitea hosts 146 repositories: 145 migrated from GitHub (account `403access`
and its organisations, with GitHub left untouched) plus the existing
`bravecrumb-innovations-ug/demo-compose` repository. Personal repositories
live under the `nixos` user; organisation repositories live under
same-named Gitea organisations. `modular-ai-platform` was moved from `nixos`
into `bravecrumb-innovations-ug` and is deployed there through Coolify.

| Owner | Repositories | Source |
| --- | ---: | --- |
| `nixos` | 68 | GitHub `403access` (personal) |
| `AgileEyes` | 21 | GitHub organisation |
| `BeataraLabs` | 2 | GitHub organisation |
| `bonuz-market-archive` | 35 | GitHub organisation |
| `BotPotter` | 2 | GitHub organisation |
| `bravecrumb-innovations-ug` | 2 | Local (`demo-compose`) and `modular-ai-platform` (moved from `403access`) |
| `NeuralCombat` | 2 | GitHub organisation |
| `savegame-labs` | 1 | GitHub organisation |
| `SolaceMarket` | 1 | GitHub organisation |
| `WalletWick` | 3 | GitHub organisation |
| `webxauth` | 9 | GitHub organisation |

Each user and organisation has a public `.profile` repository containing a
`README.md`; Gitea renders it as an Overview above the built-in repository
list on the profile page (for example
<https://nixos.tail8e6471.ts.net:9443/nixos>). The profile READMEs list all
repositories in category-grouped Markdown tables with links, descriptions,
languages and visibility.

Gitea rewrites root-relative Markdown links in a `.profile` README under
`/<owner>/.profile/src/branch/main/...`, so profile README links to
repositories must use absolute URLs such as
`https://nixos.tail8e6471.ts.net:9443/<owner>/<repo>` (existing
`http://…:3002` links still resolve while the legacy listener remains).
Because the `.profile` repository must be public for Gitea to display it,
private repository names listed in the README are visible on the tailnet. See
[`../SECURITY.md`](../SECURITY.md#gitea-http-is-reachable-from-tailscale-and-coolifys-docker-network).

## Webhooks and Coolify

The organization **Bravecrumb Innovations UG**
(`bravecrumb-innovations-ug`) has an organization-level Gitea webhook that
sends `push` events on `main` to Coolify's manual Gitea webhook endpoint:

```text
http://127.0.0.1:8001/webhooks/source/gitea/events/manual
```

The organization webhook is signed with the secret stored in Coolify's
`manual_webhook_secret_gitea` for the `demo-compose` application. The
`modular-ai-platform` repository has its own repository-level `push` webhook
on `main` to the same endpoint, signed with that application's separate
`manual_webhook_secret_gitea`. Coolify clones
`http://nixos.tail8e6471.ts.net:3002/bravecrumb-innovations-ug/demo-compose.git`
and `http://nixos.tail8e6471.ts.net:3002/bravecrumb-innovations-ug/modular-ai-platform.git`
from its helper container because Docker containers do not use the host's
`/etc/hosts`. These Coolify application settings keep using the legacy HTTP
listener on port 3002 (the new HTTPS `ROOT_URL` does not remove it). The
firewall rule above lets the helper reach Gitea on that Tailscale address
while keeping the LAN blocked.

## Backup

Gitea's complete state is `/var/lib/gitea`. For a consistent copy, stop the
service first:

```bash
sudo systemctl stop gitea
sudo tar -C /var/lib -czf /mnt/tank/backup/gitea-data.tgz gitea
sudo systemctl start gitea
```

The archive includes repositories, the SQLite database, generated secrets and
the bootstrap admin password file; protect it accordingly.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Web UI unavailable | `ss -ltn | grep 3002`; `journalctl -u gitea -n 100` |
| Admin account missing | `journalctl -u gitea-admin -n 50`; the unit is a one-shot after `gitea.service` |
| SSH clone fails | confirm Gitea built-in SSH is listening on `127.0.0.1:2222`; check `~/.ssh/authorized_keys` or the client key in the Gitea UI |
| Password rejected | `sudo cat /var/lib/gitea/secrets/admin_password`; if the password was changed in the UI, use the new one |
