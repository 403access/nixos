# Gitea

`myGitea` runs [Gitea](https://about.gitea.com/) as a native NixOS service on
the host, not inside a VM or Docker. It is defined in `gitea.nix` and enabled
in `configuration.nix`.

## Endpoints

| Service | Address |
| --- | --- |
| Web UI / API (Tailscale HTTPS, canonical) | <https://gitea.intern.olimo.me/> (tailnet only) |
| Web UI / API (loopback) | <http://127.0.0.1:3002/> |
| Legacy HTTP (Coolify helper / existing clone URLs) | <http://nixos.tail8e6471.ts.net:3002/> (tailnet only) |
| Git over SSH | `ssh://git@127.0.0.1:2222/<owner>/<repo>.git` |

On the live host, `olimo-me.nix` terminates TLS with the wildcard
`*.intern.olimo.me` certificate in Caddy (port `8443` behind Tailscale Serve
and the hairpin-NAT ingress) and `mkForce`s Gitea's `ROOT_URL` to
`https://gitea.intern.olimo.me/`. Gitea's internal listener remains plain HTTP
on `0.0.0.0:3002`; Coolify's `coolify` Docker network (`172.22.0.0/16`) uses
it to clone repositories and existing deployment clone URLs point at it. The
host firewall still blocks port `3002` from the LAN. Nothing is opened with
`openFirewall`.

The repository's `myGitea` module also has optional `publicUrl` and
`tailscaleServe` options for hosts that do not use `olimo-me.nix`; the live
host does not enable `tailscaleServe` (it uses Caddy `gitea.intern.olimo.me`).

From another machine, open <https://gitea.intern.olimo.me/> on the tailnet or
use an SSH tunnel:

```bash
ssh -N -L 3002:127.0.0.1:3002 -L 2222:127.0.0.1:2222 nixos@192.168.178.5
```

Then open <http://127.0.0.1:3002/> (or the HTTPS URL). Git clone and push
commands work through the forwarded SSH port, using
`ssh://git@127.0.0.1:2222/...` or an `~/.ssh/config` entry with `HostName
127.0.0.1` and `Port 2222`.

## Configuration

```nix
# Live host (olimo-me.nix overrides ROOT_URL with mkForce):
myGitea = {
  enable = true;
  port = 3002;              # web UI / API
  sshPort = 2222;           # git-over-SSH
  bindAddress = "0.0.0.0";  # Tailscale/Caddy + Coolify Docker network; LAN firewalled
  sshBindAddress = "127.0.0.1";
  openFirewall = false;
};

# Optional standalone module path (not used on the live host):
# publicUrl = "https://gitea.intern.olimo.me/";
# tailscaleServe = { enable = true; httpsPort = 9443; };
```

The module configures Gitea's built-in SSH server (`START_SSH_SERVER = true`),
the SQLite database, `main` as the default branch and disabled registration.
It sets `webhook.ALLOWED_HOST_LIST = "external,loopback"` so organization
webhooks may POST to the local Coolify instance at `127.0.0.1:8001`. The
generated `app.ini` and secrets are managed by the NixOS `services.gitea`
module; the secret files live under `/var/lib/gitea/custom/conf/`.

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

## Operations

```bash
sudo systemctl status gitea gitea-admin gitea-secrets caddy
sudo systemctl restart gitea
sudo journalctl -u gitea -n 100 --no-pager
sudo /etc/nixos/scripts/sso-ingress-test.sh host
```

The module runs Gitea's database migration in the service `preStart` hook, so
upgrading the `gitea` package through nixpkgs and running `nixos-rebuild
switch` is the normal upgrade path.

## Remote access

The canonical URL is reachable over Tailscale at
<https://gitea.intern.olimo.me/> (via Caddy `olimo-me`); the LAN remains blocked
by the firewall. Keep `openFirewall = false` and use the SSH tunnel for
loopback access or git-over-SSH. The legacy HTTP listener on port `3002`
stays available for Coolify's Docker network and existing deployment clone
URLs.

## Single sign-on (Pocket ID OIDC)

Pocket ID runs at <https://id.intern.olimo.me/> (see [`sso.md`](sso.md)).
Gitea's live OIDC setup:

- Pocket ID client **Gitea**, callback
  `https://gitea.intern.olimo.me/user/oauth2/pocket-id/callback`.
- Gitea authentication source `pocket-id` (`gitea admin auth add-oauth`,
  provider `openidConnect`) with discovery
  `https://id.intern.olimo.me/.well-known/openid-configuration`, scopes
  `openid email profile groups`, group claim `groups`, admin group `admins`,
  skip-local-2FA.
- `[oauth2_client]` in `app.ini`: `ENABLE_AUTO_REGISTRATION=true`,
  `ACCOUNT_LINKING=auto`, `USERNAME=preferred_username`,
  `OPENID_CONNECT_SCOPES=openid email profile groups`.
- The local **Local** source and `nixos` admin password remain as break-glass.
  The first OIDC login auto-creates a Gitea user; when the Pocket ID user is in
  the `admins` group the Gitea user is promoted to admin on login.
- **PKCE:** Pocket ID clients can require PKCE (`pkce_enabled=1`). Gitea 1.23
  does not send `code_challenge`, so the Gitea Pocket ID client must keep
  `pkce_enabled=0`; otherwise Pocket ID rejects `/authorize` with
  `invalid_request: This client requires PKCE, but the 'code_challenge'
  parameter is missing.` and Gitea shows a generic authorization error.
- Coolify and Grafana keep PKCE enabled (see [`sso.md`](sso.md)).
- **Existing admin account linking:** on the live host the Pocket ID external
  identity (`external_login_user`, source `pocket-id`) is linked to the
  existing local admin account `nixos` (id 1, email
  `pocket-id.intern@olimo.me`), not a separate auto-registered user. The
  duplicate OIDC-created `admin` account was removed. To link a different
  existing account later, sign in locally as that account and complete the
  Pocket ID OAuth flow while authenticated (or use Gitea's account-linking
  settings); keep `ACCOUNT_LINKING`/auto-registration in mind so it does not
  silently create a duplicate first.

Pocket ID rejects `http://` callback URLs (except localhost), so Gitea's
canonical URL must stay HTTPS. The OIDC client secret lives in Gitea's
database under `/var/lib/gitea`; the Pocket ID client secret is stored in
Pocket ID's encrypted database.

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
<https://gitea.intern.olimo.me/nixos>). The profile READMEs list all
repositories in category-grouped Markdown tables with links, descriptions,
languages and visibility.

Gitea rewrites root-relative Markdown links in a `.profile` README under
`/<owner>/.profile/src/branch/main/...`, so profile README links to
repositories must use absolute URLs such as
`https://gitea.intern.olimo.me/<owner>/<repo>` (existing
`http://…:3002` links still resolve while the legacy listener remains).
Because the `.profile` repository must be public for Gitea to display it,
private repository names listed in the README are visible on the tailnet. See
[`../SECURITY.md`](../SECURITY.md#gitea-http-is-reachable-from-tailscale-and-coolifys-docker-network).

### App categories and repository topics

The service overview at <https://domains.intern.olimo.me/> (from
`infrastructure/domains`) has a grouping switch: by default it groups services
first by **public / private** access and then by app-category type areas;
switched off it shows type-only areas (**DevOps**, **Product** and
**AI & Data**). The source repositories for those services carry the matching
repository topics in Gitea:

| Area | Topic | Repositories |
| --- | --- | --- |
| DevOps | `type-devops` | `infrastructure/nixos`, `infrastructure/domains` |
| Product | `type-product` | `bravecrumb-innovations-ug/demo-compose`, `nixos/ui-storybook`, `bravecrumb-innovations-ug/modular-ai-platform`, `bravecrumb-innovations-ug/managr` |
| AI & Data | `type-ai-data` | `infrastructure/nixos` |

Gitea topic names only accept lowercase letters, digits and hyphens, so the
category topics use the `type-` prefix instead of `type_` (the API rejects
underscores as invalid topics). Repositories that back services in several
categories (such as `infrastructure/nixos`) carry one `type-*` topic per
category. Type topics are additive and also cover repository-level roles
independent of the overview area:

| Type | Topic | Repositories |
| --- | --- | --- |
| Infrastructure | `type-infrastructure` | `infrastructure/nixos`, `infrastructure/domains` |
| Experiment | `type-experiment` | `bravecrumb-innovations-ug/demo-compose`, `nixos/neues-repo`, `nixos/Philosophy-Trinary-System`, `nixos/simplesystem-recruitment-task`, `nixos/test-nextjs-app-router-api-cache`, `BeataraLabs/web-audio-api-realtime-processing-performance`, `webxauth/auth-prototype`, `webxauth/useWalletAuth-example`, `webxauth/webxauth-ui-demo` |

Add the matching topic when a new service or repository is added to the
overview and keep the tables in `infrastructure/domains/README.md` in sync.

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
