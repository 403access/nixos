# Single sign-on (SSO)

Status: **Phases 1 and 2 are deployed live on the host.** Pocket ID runs at
**https://id.intern.olimo.me:8443/** and serves Gitea, Coolify and Grafana over
native OIDC. The first human account/passkey still has to be created at
`/setup`; forward-auth (Phase 3) and own-app OIDC (Phase 4) are tracked at the
end of this file. See [Ingress topology and 443 vs 8443 scenarios](#ingress-topology-and-443-vs-8443-scenarios)
for the port decision and its alternatives, with the diagram
[`sso-ingress-scenarios.svg`](sso-ingress-scenarios.svg).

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
| **Pocket ID** (chosen) | OIDC-only identity provider | Passkey login, small single service, SQLite, official `services.pocket-id` NixOS module, OpenID Certified, groups, device-code and client-credentials grants, API keys, wildcard callback URLs | Passkeys only (recovery via extra passkeys and one-time admin tokens); no LDAP/SAML/PAM; non-OIDC apps need a forward-auth proxy |
| Authelia | OIDC provider + forward-auth in one | One service covers IdP and forward-auth; YAML policies; TOTP/passkeys/LDAP; device-code and client-credentials grants; `services.authelia` | OIDC provider labelled open beta; no admin UI/dynamic client registration; opaque access tokens by default (introspection for APIs) |
| Kanidm | Identity platform + directory | Rust, low footprint; passkeys, LDAP, RADIUS, SSH keys, PAM; `services.kanidm`; useful if Unix/SSH identities should be centralised | CLI-driven provisioning; app-specific OIDC claim quirks; still needs forward-auth for non-OIDC apps |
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
that downloads the pinned upstream Pocket ID **v2.19.1** static `linux/amd64`
release binary, installs it as `pocket-id`, and runs it as the unprivileged
`pocket-id` system user with systemd hardening. The repository's
`pocket-id.nix` is the equivalent `services.pocket-id`-based variant for newer
nixpkgs.

### Endpoints

| Service | Address |
| --- | --- |
| Issuer / web UI / admin UI | <https://id.intern.olimo.me:8443/> |
| First-run setup wizard | <https://id.intern.olimo.me:8443/setup> (alias `/signup/setup`) |
| OIDC discovery | <https://id.intern.olimo.me:8443/.well-known/openid-configuration> |
| Loopback listener | <http://127.0.0.1:1411/> |
| Caddy direct listener (host / Docker) | `100.86.218.104:8443` for vhost `id.intern.olimo.me` |

`https://id.intern.olimo.me:8443/` is the canonical issuer origin and **must
always include `:8443`**. The plain `https://id.intern.olimo.me/` also reaches
the same UI through Tailscale Serve, but its origin does not match `APP_URL`,
so passkey registration/validation fails there. The root `/` always redirects
to `/login`; the first-run wizard is only at `/setup`.

### Live host integration

- `/etc/nixos/olimo-me.nix` (Caddy on loopback `127.0.0.1:8443`) defines the
  `id` virtual host (`myOlimoMe.services.id = { upstream = "127.0.0.1:1411";
  direct = true; }`), using the wildcard Let's Encrypt certificate for
  `*.intern.olimo.me` (Cloudflare DNS-01). `direct = true` adds a listener on
  the tailnet address `100.86.218.104:8443` so host processes and Docker
  containers can reach the same HTTPS vhost without going through Tailscale
  Serve.
- Tailscale Serve forwards raw TCP 443 to Caddy `127.0.0.1:8443` for tailnet
  browsers.
- `pocket-id.nix` allows Docker bridge subnets through the host firewall to
  TCP `8443`:
  `iptables -w -A nixos-fw -s 172.16.0.0/12 -p tcp --dport 8443 -j nixos-fw-accept`.
- Units: `pocket-id.service` and `pocket-id-secrets.service` (both enabled).
- Pocket ID environment: `APP_URL=https://id.intern.olimo.me:8443`,
  `HOST=127.0.0.1`, `PORT=1411`, `ENCRYPTION_KEY_FILE=...`,
  `TRUST_PROXY=true`, `ANALYTICS_DISABLED=true`,
  `VERSION_CHECK_DISABLED=true`, `ALLOW_USER_SIGNUPS=disabled`,
  `EMAILS_VERIFIED=true`, `ALLOW_INSECURE_CALLBACK_URLS=false` (pinned
  explicitly because Pocket ID 2.x still defaults it to true).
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
  APP_URL=https://id.intern.olimo.me:8443 \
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
sudo docker exec tank-index-grafana-1 \
  wget -qO- https://id.intern.olimo.me:8443/.well-known/openid-configuration | head -c 120
```

### First-run setup

Open **https://id.intern.olimo.me:8443/setup** (not the root URL, and with
`:8443`), create the first admin account and passkey, immediately add a second
passkey, then add your user to the `admins` group. That group drives Gitea's
`admin-group` mapping and Grafana's `admins` → Admin role mapping.

## Ingress topology and 443 vs 8443 scenarios

![SSO ingress scenarios: current :8443, naive :443, proposed hairpin NAT :443, Traefik-routed :443](sso-ingress-scenarios.svg)

### Who owns which listener

| Listener | Owner | Used for |
| --- | --- | --- |
| `0.0.0.0:443`, `0.0.0.0:80` | Coolify proxy (Traefik via `docker-proxy`) | Public `*.olimo.me` apps, previews, Cloudflare Tunnel origin |
| Tailscale interface `:443` | `tailscale serve --tcp=443` | Tailnet ingress forwarded to Caddy loopback `127.0.0.1:8443` |
| `127.0.0.1:8443` | Caddy (`olimo-me`) | TLS termination for all `*.intern.olimo.me` vhosts |
| `100.86.218.104:8443` | Caddy (`id` vhost with `direct = true`) | Direct host/Docker access to `id.intern.olimo.me` |
| `127.0.0.1:1411` | Pocket ID | Loopback OIDC backend |
| Docker subnets `172.16.0.0/12` → TCP `8443` | `nixos-fw` rule | Containers reaching the direct Caddy listener |

### Scenario A — current: direct `:8443` (working)

- **Tailnet browser**: `https://id.intern.olimo.me:8443` → DNS `100.86.218.104`
  → Tailscale Serve TCP 443 → Caddy `127.0.0.1:8443` → Pocket ID `:1411`.
- **Host Gitea / Docker (Coolify, Grafana)**: same URL → Caddy direct listener
  `100.86.218.104:8443` (allowed from Docker subnets by the `nixos-fw` rule) →
  Pocket ID `:1411`.
- One origin (`https://id.intern.olimo.me:8443`) and one valid wildcard
  certificate work for every client; `APP_URL` and all issuer configs match.
- Passkeys use RP ID `id.intern.olimo.me` (ports do not affect RP ID, but the
  browser origin in WebAuthn does).

### Scenario B — naive `:443` (broken)

Pointing `APP_URL` at `https://id.intern.olimo.me` without changing routing
fails for host/Docker clients:

- Tailnet browsers still work through Tailscale Serve → Caddy.
- Host Gitea and Docker containers resolve `id.intern.olimo.me` to the local
  tailnet address and connect to `100.86.218.104:443`, which belongs to
  Coolify's Traefik, not Caddy/Tailscale Serve. Traefik answers with its
  default self-signed certificate (`*.traefik.default`).
- Observed failure from Gitea OIDC auto-discovery over `:443`:
  `x509: certificate is valid for *.<deployment>.traefik.default, not id.intern.olimo.me`.
  Server-side discovery, token, userinfo and JWKS calls fail, even though a
  browser can still open the UI.

### Scenario C — proposed clean `:443` via hairpin NAT (not implemented)

Keep Caddy on `8443` and redirect local traffic that targets the public URL on
443 into Caddy:

1. NixOS-managed NAT rules:
   - host `OUTPUT`: destination `100.86.218.104` TCP 443 → local Caddy `8443`
     (for host Gitea);
   - Docker `PREROUTING` for `172.16.0.0/12`: destination
     `100.86.218.104:443` → Caddy redirect target (for Coolify/Grafana
     containers). The redirect target must be an address Caddy listens on
     (e.g. the Docker bridge gateway, or `0.0.0.0:8443` with LAN still blocked
     by `nixos-fw`).
2. Set `myPocketId.publicUrl = "https://id.intern.olimo.me"` (no port) and
   reload Pocket ID.
3. Update issuer/discovery settings; client IDs, secrets and callback URLs do
   **not** change:
   - Gitea: `pocket-id` auth source `OpenIDConnectAutoDiscoveryURL` →
     `https://id.intern.olimo.me/.well-known/openid-configuration`;
   - Coolify: `oauth_settings.base_url` for provider `oidc`;
   - Grafana: `myTankIndex.grafanaOidc.issuerUrl` (rebuild `tank-index`).
4. Verify discovery from the Mac, the host, and inside the Coolify and Grafana
   containers before declaring success.

Issues/risks to accept:

- More moving parts: NAT rules must be declarative, ordered after
  Docker/firewall setup and tested across reboots and firewall reloads.
- Caddy listener must accept the redirected destination address for containers
  (e.g. bridge gateway vs loopback).
- Failure mode is confusing: browsers can open the login page via Tailscale
  Serve while server-side token/discovery calls fail TLS or time out.
- Source IPs seen by Pocket ID become loopback/bridge-gateway addresses, which
  reduces rate-limit/audit-log granularity.
- Do this **before** registering the first passkey. Passkey RP ID is unchanged,
  but changing the origin later invalidates existing sessions and requires
  careful retesting of all clients.

Rollback: restore `publicUrl` to `https://id.intern.olimo.me:8443`, remove the
NAT rules, and point the three issuer settings back to `:8443`.

### Scenario D — Traefik-routed `:443` (not recommended)

Routing `id.intern.olimo.me` through Coolify's Traefik would require a custom
router and wildcard certificate inside a Coolify-managed proxy. Coolify
rewrites/recreates its proxy configuration and could drop custom routers; the
TLS certificate is ACME/Caddy-managed, not Traefik-managed; and the IdP would
become dependent on Coolify's proxy container. Only revisit if the public
ingress design changes wholesale.

## Phase 2: Native OIDC applications (live)

Pocket ID clients created (confidential, PKCE enabled, consent skipped, group
restriction off — signups are disabled in Pocket ID so only the admin user
exists):

| Service | Pocket ID client callback URL | Live integration |
| --- | --- | --- |
| **Gitea** | `https://git.intern.olimo.me/user/oauth2/pocket-id/callback` | Caddy `olimo-me` vhost `git.intern.olimo.me` → `127.0.0.1:3002`; OIDC source `pocket-id` added via `gitea admin auth add-oauth` (provider `openidConnect`, discovery `https://id.intern.olimo.me:8443/.well-known/openid-configuration`, scopes `openid email profile groups`, group claim `groups`, admin group `admins`, skip local 2FA); `[oauth2_client] ENABLE_AUTO_REGISTRATION=true`, `ACCOUNT_LINKING=auto`, `USERNAME=preferred_username`; local `nixos` admin remains break-glass |
| **Coolify** | `https://coolify.intern.olimo.me/auth/oidc/callback` | Caddy `olimo-me` vhost `coolify.intern.olimo.me` → `127.0.0.1:8001`; Coolify `oauth_settings` provider `oidc`: enabled, `base_url=https://id.intern.olimo.me:8443`, explicit redirect URI, scopes `openid email profile`, PKCE, verified email required, `allow_registration=false`, `auto_join_root_team=false`, label `Pocket ID`; local root admin remains break-glass |
| **Grafana** | `https://grafana.intern.olimo.me/login/generic_oauth` | Caddy `olimo-me` vhost `grafana.intern.olimo.me` → `127.0.0.1:3000`; `myTankIndex.grafanaOidc` enabled with `issuerUrl=https://id.intern.olimo.me:8443`, `publicUrl=https://grafana.intern.olimo.me/`, `tailscaleServe.enable=false`; client ID/secret files under `/var/lib/projects/tank-index/secrets/pocket_id_client_id` (and `_secret`), mounted by the compose start script as environment variables; JWKS validation enabled; role path `contains(groups[*], 'admins') && 'Admin' || 'Viewer'`; local admin remains break-glass |
| **Coolify-deployed apps** | per app | Native OIDC where supported; previews use forward-auth or a shared callback in Phase 3 |

Verified from the Mac after deployment:

- Gitea `GET /user/oauth2/pocket-id` → `307` to Pocket ID `:8443/authorize`
- Coolify `GET /auth/oidc/redirect` → `302` to Pocket ID `:8443/authorize`
- Grafana `GET /login/generic_oauth` → `302` to Pocket ID `:8443/authorize`
- Grafana and Coolify login pages show the **Pocket ID** button.
- Coolify and Grafana containers resolve and fetch Pocket ID discovery over
  HTTPS on `:8443`.

### First user onboarding

1. In Pocket ID open **https://id.intern.olimo.me:8443/setup**, create the
   admin account and first passkey; add a second passkey immediately.
2. Add your Pocket ID user to the **admins** group
   (Administration → Groups → `admins`). This grants Gitea admin and Grafana
   Admin through group claims.
3. Sign in to each app through its Pocket ID button:
   - Gitea: auto-registration creates your OIDC user; keep local `nixos` as
     break-glass.
   - Coolify: `allow_registration=false`, so the Pocket ID email must match
     the existing Coolify admin user email (update it first via local root) or
     recreate/enable registration deliberately.
   - Grafana: update/create the Grafana user with the same email; local admin
     remains as fallback.

### Operational notes

- **Break-glass**: keep local admin passwords for Gitea (`/var/lib/gitea/secrets/admin_password`),
  Coolify (`/data/coolify/root-password`), Grafana (`/var/lib/projects/tank-index/secrets/grafana_admin_password`)
  and nixos-control.
- **Callback URLs** stay valid if the issuer moves between `:8443` and `:443`;
  only issuer/discovery settings change (see Scenario C).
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
| **Verdaccio UI** (`verdaccio.nix`) | Keep htpasswd/npm tokens for registry clients; forward-auth only the web UI if exposed. Do not break `npm login` |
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
- [x] Caddy `olimo-me` ingress at `https://id.intern.olimo.me:8443` via
      Tailscale Serve and direct tailnet-IP listener; Docker firewall rule.
- [x] Live deployment verified: `pocket-id` and `pocket-id-secrets` active and
      enabled; discovery served over HTTPS from Mac, host and containers.
- [x] Docs and ingress scenario diagram (`docs/sso.md`,
      `docs/sso-ingress-scenarios.svg`).
- [ ] Complete first-run setup at
      `https://id.intern.olimo.me:8443/setup`, register two passkeys and join
      the `admins` group.
- [ ] Test backup/restore of `/var/lib/pocket-id` including `encryption_key`.

### Phase 2 — native OIDC

- [x] Gitea served over HTTPS at `https://git.intern.olimo.me/` via Caddy
      `olimo-me` (legacy HTTP `:3002` retained for Coolify helper clones).
- [x] Pocket ID clients created for Gitea, Coolify and Grafana.
- [x] Gitea OIDC auth source `pocket-id` configured with auto-registration and
      `admins` group mapping; local admin break-glass retained.
- [x] Coolify generic OIDC enabled against Pocket ID with PKCE and verified
      emails; local root break-glass retained.
- [x] Grafana published at `https://grafana.intern.olimo.me/` and configured
      with Pocket ID OIDC, JWKS validation and group role mapping; local admin
      break-glass retained.
- [x] All three authorization redirects start successfully from the Mac.
- [ ] Complete Pocket ID first-run and verify an actual login in each app,
      including group-derived admin roles and local break-glass fallback.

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
