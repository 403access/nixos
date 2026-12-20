# Single sign-on (SSO)

Status: **Phases 1 and 2 are deployed live on the host.** Pocket ID runs at
**https://id.intern.olimo.me/** (standard HTTPS port 443, clean issuer) and
serves Gitea, Coolify, Grafana, Verdaccio and Zot over native OIDC. Host-local and Docker
players reach the public URL through hairpin NAT rules redirecting
`100.86.218.104:443` to Caddy on `:8443`. The first admin account
(`admin`, `pocket-id.intern@olimo.me`) and passkeys are registered and in the
`admins` group; Gitea OIDC login is verified, and Coolify/Grafana admin
accounts are mapped to the same email. Forward-auth (Phase 3) and own-app OIDC
(Phase 4) are tracked at the end of this file.

See [Ingress topology and 443 vs 8443 scenarios](#ingress-topology-and-443-vs-8443-scenarios)
for the traffic paths and [`sso-ingress-scenarios.svg`](sso-ingress-scenarios.svg)
for the diagram. Live smoke tests are in
[`scripts/sso-ingress-test.sh`](../scripts/sso-ingress-test.sh).

## Goal

One identity for every human-facing service on the host and on the tailnet:

- Gitea, Coolify, Grafana and Coolify-deployed applications sign people in with
  their own native OpenID Connect (OIDC) support.
- Own applications (`nixos-control` Rust API, web console, iOS app, OCR Lab,
  peripherals UI) accept OIDC tokens or sit behind an authenticating proxy.
- Applications without OIDC are gated by a forward-auth reverse proxy at the
  ingress.
- Machine identities (git-over-SSH, npm publish tokens, webhooks, the
  Gitea↔Coolify bridge, CI, API tokens) stay as scoped service credentials.
  Interactive SSO is for people, not daemons.

The tailnet remains the outer network boundary. SSO adds per-person identity,
group/role mapping and removes shared admin passwords from daily use; it does
not replace the firewall or Tailscale ACLs.

## Options considered

| Option | Role | Strengths | Trade-offs |
| --- | --- | --- | --- |
| **Pocket ID** (chosen) | OIDC-only identity provider | Passkey login, small single service, SQLite, OpenID Certified, groups, device-code and client-credentials grants, API keys, wildcard callback URLs | Passkeys only (recovery via extra passkeys and one-time admin tokens); no LDAP/SAML/PAM; non-OIDC apps need a forward-auth proxy |
| Authelia | OIDC provider + forward-auth in one | One service covers IdP and forward-auth; YAML policies; TOTP/passkeys/LDAP; device-code and client-credentials grants | OIDC provider labelled open beta; no admin UI/dynamic client registration; opaque access tokens by default (introspection for APIs) |
| Kanidm | Identity platform + directory | Rust, low footprint; passkeys, LDAP, RADIUS, SSH keys, PAM; useful if Unix/SSH identities should be centralised | CLI-driven provisioning; app-specific OIDC claim quirks; still needs forward-auth for non-OIDC apps |
| Keycloak | Enterprise IdP | OIDC + SAML + LDAP + admin UI + flows | JVM + PostgreSQL footprint and operational weight; overkill for one host unless SAML/enterprise federation is required |
| Authentik | IdP with proxy outposts | Rich UI and flows, SAML/OIDC/LDAP, forward-auth outposts | Not in nixpkgs (community flake/containers); PostgreSQL + Redis + workers |
| Zitadel / Dex | Alternative OIDC providers | Zitadel has good UX and a NixOS module; Dex is tiny | Zitadel is heavier with no advantage here; Dex has no passkey/TOTP/admin user management |
| Tailscale identity headers | No IdP | Zero extra software for tailnet-only apps; `Tailscale-User-*` headers via Tailscale Serve | Only works through Serve; header trust requires loopback-only backends; no cross-app groups/roles or public/Coolify routes; not a general SSO solution |
| Cloudflare Access | Managed edge SSO | Low ops if apps are exposed through Cloudflare | Traffic must go through Cloudflare; external dependency; does not cover tailnet-only services or own-app API tokens |

## Decision

Use **Pocket ID** as the OIDC identity provider and, in a later phase, a small
forward-auth proxy (oauth2-proxy or Tinyauth) behind Caddy/Traefik for
applications that cannot speak OIDC. The IdP runs as a **native NixOS systemd
service**, never as a Coolify-managed application, so authentication does not
depend on Coolify being healthy.

If requirements later change to a central directory for OS/SSH/LDAP
identities, Kanidm is the natural upgrade path; if SAML or enterprise
federation becomes necessary, use Keycloak.

## Phase 1: Pocket ID identity provider (live)

The live host runs NixOS 25.05, which has no `services.pocket-id` module. The
host therefore runs a self-contained systemd module at `/etc/nixos/pocket-id.nix`
that installs the pinned upstream Pocket ID **v2.19.1** static `linux/amd64`
release binary and runs it as the unprivileged `pocket-id` system user with
systemd hardening. The repository's `pocket-id.nix` is the equivalent
`services.pocket-id`-based variant for newer nixpkgs.

### Endpoints

| Service | Address |
| --- | --- |
| Issuer / web UI / admin UI | <https://id.intern.olimo.me/> |
| First-run setup wizard | <https://id.intern.olimo.me/setup> (alias `/signup/setup`) |
| OIDC discovery | <https://id.intern.olimo.me/.well-known/openid-configuration> |
| Loopback listener | <http://127.0.0.1:1411/> |
| Caddy internal TLS listener | `0.0.0.0:8443` (Tailscale Serve and hairpin NAT target) |

`https://id.intern.olimo.me` is the canonical issuer origin on standard port
443. The root `/` always redirects to `/login`; the first-run wizard is only at
`/setup`. The `:8443` URL is now an internal Caddy listener and should not be
used as an app/issuer origin.

### Live host integration

- `/etc/nixos/olimo-me.nix` runs Caddy with all `*.intern.olimo.me` vhosts
  (including `id`, `git`, `coolify`, `grafana`) listening on `0.0.0.0:8443`
  using the wildcard Let's Encrypt certificate (Cloudflare DNS-01). The
  `id` vhost proxies to `127.0.0.1:1411`.
- Tailscale Serve forwards raw TCP 443 to Caddy `127.0.0.1:8443` for tailnet
  browsers.
- `pocket-id.nix` installs host-local hairpin NAT rules in the `nat` table:
  - `SSO_OUTPUT` (jumped from `OUTPUT`) redirects host-local traffic for
    `100.86.218.104:443` to Caddy `:8443` — this covers Gitea discovery/token
    calls;
  - `SSO_PREROUTING` (jumped from `PREROUTING`) redirects traffic from Docker
    bridge subnets (`172.16.0.0/12`) for `100.86.218.104:443` to Caddy `:8443`
    — this covers Coolify and Grafana containers.
  - `nixos-fw` allows `172.16.0.0/12` to TCP `8443` (the redirect target).
  The rules are created idempotently from `networking.firewall.extraCommands`
  with dedicated chains and `-C ... || -I` jumps, so firewall reloads and
  rebuilds do not duplicate them.
- Units: `pocket-id.service` and `pocket-id-secrets.service` (both enabled).
- Pocket ID environment: `APP_URL=https://id.intern.olimo.me`,
  `HOST=127.0.0.1`, `PORT=1411`, `ENCRYPTION_KEY_FILE=...`,
  `TRUST_PROXY=true`, `ANALYTICS_DISABLED=true`,
  `VERSION_CHECK_DISABLED=true`, `UI_CONFIG_DISABLED=true`,
  `ALLOW_USER_SIGNUPS=disabled`, `EMAILS_VERIFIED=true`,
  `ALLOW_INSECURE_CALLBACK_URLS=false` (pinned explicitly because Pocket ID
  2.x still defaults it to true). `UI_CONFIG_DISABLED=true` is required for
  `EMAILS_VERIFIED=true` and the other application-level settings to be read
  from the environment instead of Pocket ID's database-stored app config.
  `EMAILS_VERIFIED=true` only sets the default for new users and email
  changes; existing accounts still need their email marked verified in the
  Pocket ID admin UI.
- The temporary `STATIC_API_KEY_FILE` used to provision the three OIDC clients
  through the admin API was removed and the `staticApiKey` option disabled
  after provisioning. The synthetic API user is excluded from user counts, so
  first-run setup remains available.

### State, recovery and backup

```text
/var/lib/pocket-id/
  data/pocket-id.db          SQLite database (wal/shm alongside)
  secrets/encryption_key     encryption key, root:pocket-id 0640
```

Back up `/var/lib/pocket-id` (including `encryption_key`); stop `pocket-id`
first for a consistent SQLite copy. Losing the key makes encrypted stored
secrets (client secrets, signing material) unreadable.

If the only admin loses every passkey, run the CLI as the service user:

```bash
sudo -u pocket-id sh -c 'cd /var/lib/pocket-id && \
  APP_URL=https://id.intern.olimo.me \
  ENCRYPTION_KEY_FILE=/var/lib/pocket-id/secrets/encryption_key \
  pocket-id one-time-access-token <username>'
```

The printed link is single-use and expires after 1 hour. Open it, sign in once,
and add a new passkey immediately.

Operations:

```bash
sudo systemctl status pocket-id pocket-id-secrets caddy
sudo journalctl -u pocket-id -n 100 --no-pager
sudo tailscale serve status
curl -fsS http://127.0.0.1:1411/.well-known/openid-configuration | jq .issuer
curl -fsS https://id.intern.olimo.me/.well-known/openid-configuration | jq .issuer
sudo /etc/nixos/scripts/sso-ingress-test.sh host
```

### First-run setup

Open **https://id.intern.olimo.me/setup**, create the first admin account and
passkey, immediately add a second passkey, then add your user to the `admins`
group. That group drives Gitea's `admin-group` mapping and Grafana's
`admins` → Admin role mapping.

## Ingress topology and 443 vs 8443 scenarios

![SSO ingress scenarios: implemented clean :443 via hairpin NAT, naive :443 without NAT, previous :8443 workaround, Traefik-routed :443](sso-ingress-scenarios.svg)

### Who owns which listener

| Listener | Owner | Used for |
| --- | --- | --- |
| `0.0.0.0:443`, `0.0.0.0:80` | Coolify proxy (Traefik via `docker-proxy`) | Public `*.olimo.me` apps, previews, Cloudflare Tunnel origin |
| Tailscale interface `:443` | `tailscale serve --tcp=443` | Tailnet ingress forwarded to Caddy loopback `127.0.0.1:8443` |
| `0.0.0.0:8443` | Caddy (`olimo-me`) | TLS termination for all `*.intern.olimo.me` vhosts; hairpin NAT target |
| `127.0.0.1:1411` | Pocket ID | Loopback OIDC backend |
| NAT `OUTPUT` + `PREROUTING` (Docker `172.16.0.0/12`) | `iptables` chains `SSO_OUTPUT`, `SSO_PREROUTING` | Redirect local/Docker traffic for `100.86.218.104:443` to Caddy `:8443` |
| Docker subnets `172.16.0.0/12` → TCP `8443` | `nixos-fw` rule | Allow containers to reach the Caddy redirect target |

### Scenario A — implemented: clean `:443` via hairpin NAT (working)

- **Tailnet browser**: `https://id.intern.olimo.me` → DNS `100.86.218.104` →
  Tailscale Serve TCP 443 → Caddy `127.0.0.1:8443` → Pocket ID `:1411`.
- **Host Gitea**: resolves `id.intern.olimo.me` to `100.86.218.104:443` →
  `SSO_OUTPUT` REDIRECT → Caddy `:8443` → Pocket ID.
- **Docker Coolify/Grafana**: same URL → bridge → `SSO_PREROUTING` REDIRECT →
  Caddy `:8443` → Pocket ID.
- One standard origin (`https://id.intern.olimo.me`), valid wildcard cert and
  issuer everywhere. No non-standard port appears in bookmarks, passkeys,
  issuer configs or redirects.

### Scenario B — naive `:443` without NAT (broken; why NAT exists)

Without the hairpin rules, Tailnet browsers still work through Tailscale Serve
→ Caddy, but host Gitea and Docker containers connect to the local tailnet
address `100.86.218.104:443`, which is owned by Coolify's Traefik
(`0.0.0.0:443`) and returns its default self-signed certificate
(`*.traefik.default`). Observed error during Gitea OIDC discovery:

```text
x509: certificate is valid for *.<deployment>.traefik.default, not id.intern.olimo.me
```

Server-side discovery, token, userinfo and JWKS calls fail while a browser can
still open the login UI.

### Scenario C — previous `:8443` workaround (replaced)

Before the hairpin rules, Pocket ID used the issuer
`https://id.intern.olimo.me:8443` and Caddy exposed a direct listener on
`100.86.218.104:8443`. That worked but required `:8443` everywhere, was
non-standard for bookmarks/passkeys, and split the origin between port 443
(UIs) and 8443 (issuer). Replaced by Scenario A.

### Scenario D — Traefik-routed `:443` (not recommended)

Routing `id.intern.olimo.me` through Coolify's Traefik would require a custom
router and wildcard certificate inside a Coolify-managed proxy. Coolify
rewrites/recreates its proxy configuration and could drop custom routers; the
TLS certificate is ACME/Caddy-managed, not Traefik-managed; and the IdP would
become dependent on Coolify's proxy container. Only revisit if the public
ingress design changes wholesale.

### Tests and verification

`scripts/sso-ingress-test.sh` is a read-only integration test for this design.
Run both modes after any ingress/auth change:

```bash
# On the host (root): units, NAT chains/jumps, firewall, Caddy bind, loopback
# and host-hairpin discovery, loopback OIDC redirects, Gitea/Coolify/Grafana/
# Verdaccio/Zot config, and container discovery over :443.
sudo /etc/nixos/scripts/sso-ingress-test.sh host

# From a tailnet peer (no root): DNS to tailnet IP, discovery via Tailscale
# Serve :443, and public OIDC login redirects from Gitea/Coolify/Grafana/
# Verdaccio/Zot.
./scripts/sso-ingress-test.sh peer
```

The script checks that:
- the discovery `issuer` is `https://id.intern.olimo.me` and every endpoint
  (`authorization_endpoint`, `token_endpoint`, `userinfo_endpoint`,
  `jwks_uri`) is under that issuer;
- `SSO_OUTPUT`/`SSO_PREROUTING` contain the expected REDIRECT rules for
  `100.86.218.104:443` → `:8443` and are jumped from `OUTPUT`/`PREROUTING`;
- `nixos-fw` allows Docker subnets to `8443` and Caddy listens on wildcard
  `:8443`;
- host and container discovery over `:443` succeeds with a valid certificate;
- Gitea, Coolify, Grafana, Verdaccio and Zot redirect starts use the new issuer
  with no `:8443`, and Gitea/Coolify/Grafana/Zot issuer configs match;
- each app's `/authorize` request is accepted by Pocket ID and lands in the
  `/interaction` flow instead of bouncing back with `error=invalid_request`.

`.github/workflows/sso.yml` runs static checks on the script (shell syntax and
argument handling) and validates the SVG/documentation references.

Rollback to the old `:8443` origin: set `myPocketId.publicUrl` and
`myTankIndex.grafanaOidc.issuerUrl` back to `https://id.intern.olimo.me:8443`,
remove the NAT chains/jumps, restore `olimo-me` Caddy listener if changed,
set Gitea's `login_source.cfg.OpenIDConnectAutoDiscoveryURL` and Coolify's
`oauth_settings.base_url` back to `:8443`, and restart `pocket-id`, `gitea`,
and `tank-index`.

## Phase 2: Native OIDC applications (live)

Pocket ID clients created (confidential, consent skipped, group restriction off —
signups are disabled in Pocket ID so only the admin user exists; PKCE is
enabled except where a client does not support it yet):

| Service | Pocket ID client callback URL | Live integration |
| --- | --- | --- |
| **Gitea** | `https://gitea.intern.olimo.me/user/oauth2/pocket-id/callback` | Caddy `olimo-me` vhost `gitea.intern.olimo.me` → `127.0.0.1:3002`; OIDC source `pocket-id` (provider `openidConnect`, discovery `https://id.intern.olimo.me/.well-known/openid-configuration`, scopes `openid email profile groups`, group claim `groups`, admin group `admins`, skip local 2FA); Pocket ID client has `pkce_enabled=0` because Gitea 1.23 does not send `code_challenge`; `[oauth2_client] ENABLE_AUTO_REGISTRATION=true`, `ACCOUNT_LINKING=auto`, `USERNAME=preferred_username`; Pocket ID external identity is linked via `external_login_user` to the existing local admin account `nixos` (id 1, email `pocket-id.intern@olimo.me`), duplicate auto-created `admin` user removed; local `nixos` password remains break-glass |
| **Coolify** | `https://coolify.intern.olimo.me/auth/oidc/callback` | Caddy `olimo-me` vhost `coolify.intern.olimo.me` → `127.0.0.1:8001`; Coolify `oauth_settings` provider `oidc`: enabled, `base_url=https://id.intern.olimo.me`, explicit redirect URI, scopes `openid email profile`, PKCE, verified email required, `allow_registration=false`, `auto_join_root_team=false`, label `Pocket ID`; local root admin remains break-glass |
| **Grafana** | `https://grafana.intern.olimo.me/login/generic_oauth` | Caddy `olimo-me` vhost `grafana.intern.olimo.me` → `127.0.0.1:3000`; `myTankIndex.grafanaOidc` enabled with `issuerUrl=https://id.intern.olimo.me`, `publicUrl=https://grafana.intern.olimo.me/`, `tailscaleServe.enable=false`; client ID/secret files under `/var/lib/projects/tank-index/secrets/pocket_id_client_id` (and `_secret`); `GF_AUTH_GENERIC_OAUTH_USE_PKCE=true`; JWKS validation enabled; role path `contains(groups[*], 'admins') && 'Admin' || 'Viewer'`; local admin remains break-glass |
| **Verdaccio** | `https://verdaccio.intern.olimo.me/-/oauth/callback` and `https://verdaccio.intern.olimo.me/-/oauth/callback/authn` | Caddy `olimo-me` vhost `verdaccio.intern.olimo.me` → `100.86.218.104:4873`; `myVerdaccio.openid` enabled with `verdaccio-openid@0.21.1` (pinned Nix build mounted read-only), `provider-host=https://id.intern.olimo.me`, scopes `openid email profile groups`, groups claim `groups`, `authorized-groups = ["admins"]`, `username-claim=email`, `keep-passwd-login=true`, file state store under `/var/lib/verdaccio/storage/openid`; client ID in `configuration.nix` (`b37e2262-e7a7-49b2-9226-218bfd3b22de`) and secret in `/var/lib/verdaccio/secrets/oidc_client_secret`; Pocket ID client has `pkce_enabled=0` because the plugin does not send `code_challenge`; local htpasswd admin remains break-glass |
| **Zot** | `https://zot.intern.olimo.me/zot/auth/callback/oidc` | Caddy `olimo-me` vhost `zot.intern.olimo.me` → `100.86.218.104:5000`; `myZot.openid` enabled with `externalUrl=https://zot.intern.olimo.me`, client ID in `configuration.nix` (`898357da-9fc6-49da-a67e-083588551530`) and secret at `/var/lib/zot/secrets/oidc_client_secret`; issuer `https://id.intern.olimo.me`, scopes `openid email profile groups`, claim mapping `email`→username and `groups`→groups, Pocket ID `admins` group granted full Zot policy; Pocket ID client has `pkce_enabled=0` because Zot sends a confidential client secret and only enables PKCE without one; persistent session keys at `/var/lib/zot/conf/session-keys.json`; Zot web UI enabled via `search`+`ui` extensions; local htpasswd `admin`/`ci` remain break-glass/automation |
| **Coolify-deployed apps** | per app | Native OIDC where supported; previews use forward-auth or a shared callback in Phase 3 |

Verified from the Mac and host after switching to clean `:443`:

- Gitea `GET /user/oauth2/pocket-id` → `307` to `https://id.intern.olimo.me/authorize?...`
  and Pocket ID accepts the request (`302` to `/interaction?...`);
  `external_login_user` maps the Pocket ID identity to the existing `nixos`
  admin account (id 1), with no duplicate OIDC user
- Coolify `GET /auth/oidc/redirect` → `302` to `https://id.intern.olimo.me/authorize?...`
  with PKCE `code_challenge`, accepted by Pocket ID
- Grafana `GET /login/generic_oauth` → `302` to `https://id.intern.olimo.me/authorize?...`
  with PKCE `code_challenge` (`GF_AUTH_GENERIC_OAUTH_USE_PKCE=true`), accepted by
  Pocket ID
- Verdaccio `GET /-/oauth/authorize` → `302` to `https://id.intern.olimo.me/authorize?...`
  with callback `https://verdaccio.intern.olimo.me/-/oauth/callback` (and CLI
  `/callback/authn`), accepted by Pocket ID into the interaction flow; the web
  UI shows the **Sign in with Pocket ID** button alongside local password login.
- Zot `GET /zot/auth/login?provider=oidc&callback_ui=/` → `302` to
  `https://id.intern.olimo.me/authorize?...` with callback
  `https://zot.intern.olimo.me/zot/auth/callback/oidc`, accepted by Pocket ID
  into the interaction flow; `GET https://zot.intern.olimo.me/login` serves the
  Zot web UI and the local htpasswd admin remains as break-glass.
- Grafana, Coolify and Verdaccio login pages show the **Pocket ID** button, and
  Zot's web UI signs in through Pocket ID.
- Coolify and Grafana containers fetch Pocket ID discovery over HTTPS on
  `:443` through the hairpin rules.
- `sudo /etc/nixos/scripts/sso-ingress-test.sh host` and
  `./scripts/sso-ingress-test.sh peer` both pass all checks.

### First user onboarding (completed for the current admin)

1. In Pocket ID open **https://id.intern.olimo.me/setup**, create the admin
   account and first passkey; add a second passkey immediately.
2. Mark the user's email verified: **Administration → Users**, edit the user,
   and toggle the mail button next to **Email** until it shows as verified
   (green / **Mark as unverified**). Optionally also enable **Emails verified by
   default** under **Application Configuration → Email** when UI config is
   enabled. Without this, Pocket ID emits `email_verified: false` and OIDC
   clients that require verified emails, such as Coolify, reject sign-in.
3. Add your Pocket ID user to the **admins** group
   (Administration → Groups → `admins`). This grants Gitea admin and Grafana
   Admin through group claims.
4. Sign in to each app through its Pocket ID button:
   - Gitea: auto-registration creates your OIDC user; keep local `nixos` as
     break-glass.
   - Coolify: `allow_registration=false`, so the Pocket ID email must match
     the existing Coolify admin user email (update it first via local root) or
     recreate/enable registration deliberately.
   - Grafana: update/create the Grafana user with the same email; local admin
     remains as fallback.

### Operational notes

- **Break-glass**: keep local admin passwords for Gitea (`/var/lib/gitea/secrets/admin_password`),
  Coolify (`/data/coolify/root-password`), Grafana
  (`/var/lib/projects/tank-index/secrets/grafana_admin_password`), Verdaccio
  (`/var/lib/verdaccio/secrets/admin_password`), Zot
  (`/var/lib/zot/secrets/admin_password`, `ci`) and nixos-control.
- **Verified email claim (`email_verified`):** Coolify requires
  `email_verified: true` from the OIDC provider, both for its
  `require_email_verified` setting and when linking an OIDC identity to an
  existing account by email. Pocket ID only returns `true` when the user's
  email is marked verified (`users.email_verified` in
  `/var/lib/pocket-id/data/pocket-id.db`); `EMAILS_VERIFIED=true` is a default
  for new/changed emails and does not retroactively verify existing users, and
  Pocket ID ignores that env var unless `UI_CONFIG_DISABLED=true`. If Coolify
  fails with **"Your sign-in provider did not verify your email address.
  Verify it with the provider and try again."**, open Pocket ID
  **Administration → Users**, edit the admin user, toggle the mail button next
  to **Email** to **Mark as verified**, save, then retry the Coolify login
  (also enable **Emails verified by default** under **Application
  Configuration → Email** if UI config is enabled).
- **Callback URLs** are independent of the issuer origin; moving the issuer
  between `:8443` and `:443` only changes issuer/discovery settings.
- **PKCE per client:** Pocket ID can require PKCE (`pkce_enabled=1`). Gitea
  1.23 and `verdaccio-openid@0.21.1` do not send `code_challenge`, so their
  Pocket ID clients must have `pkce_enabled=0`; otherwise `/authorize` returns
  `invalid_request: This client requires PKCE, but the 'code_challenge'
  parameter is missing.` Coolify sends PKCE natively; Grafana needs
  `GF_AUTH_GENERIC_OAUTH_USE_PKCE=true`. The smoke test follows each app's
  authorize redirect to catch this class of error.
- **Preview deployments** (`*.<project>.preview.olimo.me`): registering a
  redirect URI per PR is impractical; protect previews with forward-auth at the
  Traefik layer in Phase 3.

## Phase 3: Forward-auth for non-OIDC applications

Choose one forward-auth proxy (oauth2-proxy or Tinyauth; Tinyauth has a
`services.tinyauth` module and a simple UI; oauth2-proxy is the most widely
deployed) and configure it as a confidential OIDC client of Pocket ID. Point
Caddy `forward_auth` / Traefik `ForwardAuth` middleware at it.

| Service | Plan |
| --- | --- |
| **OpenCode** (`opencode.nix`) | Basic-auth-only server; OIDC is an open upstream feature. Gate the browser UI with forward-auth while planning a separate hostname/path for CLI/API Basic clients, or keep it tailnet-only for now |
| **Verdaccio UI** (`verdaccio.nix`) | Native Pocket ID OIDC is enabled via `verdaccio-openid` for both web UI and npm CLI; keep local htpasswd admin as break-glass (no forward-auth needed) |
| **tank-index** Explorer, Datasette, Prometheus, MCP | No built-in auth on these endpoints; keep loopback/tailnet-only or forward-auth every human route; never expose Prometheus/MCP unauthenticated |
| **OCR Lab** (`ocr-lab.nix`) | Forward-auth for the dashboard; existing optional token file for API; OIDC bearer later for state-changing APIs |
| **peripherals UI** (`nixos-control-web.nix`) | Replace shared token in `localStorage` with BFF session (below), then forward-auth/origin-gate as needed |
| **Coolify apps without OIDC** | Attach a Traefik forward-auth middleware using Coolify custom middlewares/container labels; prefer native OIDC when the app supports it |

Rules:

- Only gate human-facing routes. Escape hatches for machine endpoints
  (webhooks, git HTTP, OCI registry, health checks) must be explicit,
  path-scoped and documented; never leave an API broadly unauthenticated by
  accident.
- Forward-auth proxies must strip client-supplied identity headers and only
  trust headers from the proxy. Backends protected by headers must stay
  loopback-only.
- Forward-auth is not a substitute for application authorization (roles,
  groups, per-resource permissions).

## Phase 4: Own applications

All own apps should support standard OIDC (Authorization Code + PKCE, S256).
Do not use ID tokens as API bearer tokens; use access tokens for APIs.

### `nixos-control` Rust API (`server/src/api.rs`)

- Keep the root-only local bearer token file as a break-glass/admin credential
  only (automation that cannot use OIDC may retain a scoped token).
- Add an OIDC verifier alongside `require_auth`: discover endpoints from
  Pocket ID, cache JWKS, validate signature, `iss`, `aud` (an API-specific
  audience/resource), `exp`/`nbf`, and map `sub`, `email` and `groups` claims to
  roles/scopes.
- If a provider issues opaque access tokens, use token introspection instead of
  local JWT validation (Pocket ID issues signed tokens; Authelia defaults to
  opaque).
- Tighten CORS: remove `Access-Control-Allow-Origin: *` once browser traffic
  goes through the same-origin BFF.

### Web console (`peripherals-ui/server.ts`, `nixos-control-web.nix`)

- Convert the Bun server into a BFF: it runs the Authorization Code flow with
  a confidential Pocket ID client, stores tokens server-side, sets
  `HttpOnly; Secure; SameSite` session cookies with CSRF protection, and proxies
  `/api` to `127.0.0.1:8787` while injecting the access token.
- The browser keeps no bearer token in `localStorage`, and the API does not need
  permissive CORS for the web UI.
- Use the same-origin callback `/auth/callback` registered in Pocket ID.

### iOS app

- Use `ASWebAuthenticationSession` with Authorization Code + PKCE against the
  issuer; store refresh/access tokens in Keychain; refresh short-lived access
  tokens silently.
- Present "Sign in with Pocket ID" (passkey/Face ID) instead of pasting a
  static bearer token. Keep the old token path gated as admin/break-glass.

### CLI and machine identities

- Interactive CLI: use the OIDC device authorization grant (Pocket ID supports
  device code per client) or app-minted personal access tokens with scopes and
  expiry.
- Daemons and webhooks: OIDC client-credentials where the target accepts it
  (mind audience scoping and keep Pocket ID patched) or scoped service tokens
  stored root-only. The Gitea↔Coolify bridge keeps its Coolify and Gitea API
  tokens.
- Never put service tokens in browser storage or expose them to frontend code.

## Rollout checklist

Status legend: `[x]` done in repo/live, `[ ]` pending.

### Phase 1 — identity core

- [x] Pocket ID service module, generated encryption key, hardened systemd
      unit, loopback listener.
- [x] Clean HTTPS issuer at `https://id.intern.olimo.me` on standard port 443:
      Caddy wildcard cert, Tailscale Serve for tailnets, and host/Docker
      hairpin NAT to Caddy `:8443`.
- [x] Live deployment verified via `scripts/sso-ingress-test.sh host` and
      `scripts/sso-ingress-test.sh peer` (discovery, NAT rules, firewall,
      Caddy bind, Gitea/Coolify/Grafana configs and redirects, container
      hairpin discovery).
- [x] Docs, ingress scenario diagram and CI static checks
      (`docs/sso.md`, `docs/sso-ingress-scenarios.svg`,
      `.github/workflows/sso.yml`).
- [x] Complete first-run setup at `https://id.intern.olimo.me/setup`, register
      passkeys and join the `admins` group.
- [ ] Test backup/restore of `/var/lib/pocket-id` including `encryption_key`.

### Phase 2 — native OIDC

- [x] Gitea served over HTTPS at `https://gitea.intern.olimo.me/` via Caddy
      `olimo-me` (legacy HTTP `:3002` retained for Coolify helper clones).
- [x] Pocket ID clients created for Gitea, Coolify, Grafana and Verdaccio.
- [x] Verdaccio Pocket ID login via pinned `verdaccio-openid` plugin
      (`myVerdaccio.openid`, callbacks `/-/oauth/callback` and
      `/-/oauth/callback/authn`, `admins` group restriction, local htpasswd
      admin retained as break-glass).
- [x] Gitea OIDC auth source `pocket-id` configured with discovery at
      `https://id.intern.olimo.me/.well-known/openid-configuration`,
      auto-registration and `admins` group mapping; local admin break-glass
      retained.
- [x] Coolify generic OIDC enabled against `https://id.intern.olimo.me` with
      PKCE and verified emails; local root break-glass retained.
- [x] Grafana published at `https://grafana.intern.olimo.me/` and configured
      with Pocket ID OIDC (`issuerUrl=https://id.intern.olimo.me`), JWKS
      validation and group role mapping; local admin break-glass retained.
- [x] All four authorization redirects (Gitea, Coolify, Grafana, Verdaccio)
      start at `https://id.intern.olimo.me/authorize` with no `:8443` and are
      accepted by Pocket ID into the interaction flow.
- [x] Gitea OIDC login verified end to end; Gitea Pocket ID client has
      `pkce_enabled=0` (Gitea 1.23 lacks PKCE), Grafana has PKCE enabled,
      Coolify sends PKCE natively; the `admins` group claim drives Gitea admin
      and Grafana Admin roles.
- [x] Pocket ID external identity linked to existing Gitea admin account
      `nixos` (duplicate auto-created user removed).
- [ ] Verify interactive OIDC logins in Coolify and Grafana (admin emails
      already mapped to `pocket-id.intern@olimo.me`; local break-glass
      credentials retained). Mark the Pocket ID user's email verified first so
      the `email_verified` claim is `true` for Coolify.
- [ ] Verify local break-glass fallback credentials still work where needed.

### Phase 3 — forward-auth

- [ ] Deploy oauth2-proxy or Tinyauth as a Pocket ID client behind
      Caddy/Traefik; attach middleware to non-OIDC UIs only (OpenCode, Verdaccio
      UI, tank-index Explorer/Datasette/Prometheus/MCP, OCR Lab, peripherals
      UI) with explicit machine-endpoint escapes.
- [ ] Protect Coolify-deployed apps and previews that lack native OIDC.

### Phase 4 — own apps

- [ ] Add OIDC JWT validation and group/role mapping to `nixos-control`.
- [ ] Move the web console (`peripherals-ui/server.ts`) to BFF sessions and
      remove browser `localStorage` token storage.
- [ ] Add PKCE login to the iOS app and device-flow/PAT support to the CLI.
- [ ] Update `SECURITY.md` to retire resolved exposures once rolled out.
