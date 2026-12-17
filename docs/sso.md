# Single sign-on (SSO)

Status: design documented; **Phase 1 (Pocket ID identity provider)** implemented
in `pocket-id.nix`. Per-application OIDC clients and forward-auth are the next
phases tracked at the end of this file.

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

## Phase 1: Pocket ID (`pocket-id.nix`)

`myPocketId` wraps the upstream `services.pocket-id` module:

```nix
myPocketId = {
  enable = true;
  port = 1411;                 # loopback listener
  bindAddress = "127.0.0.1";
  publicUrl = "https://nixos.tail8e6471.ts.net:8443";
  tailscaleServe = {
    enable = true;             # HTTPS serving inside the tailnet
    httpsPort = 8443;          # 443 is used by nixos-control
  };
};
```

### Endpoints

| Service | Address |
| --- | --- |
| Issuer / web UI (tailnet HTTPS) | <https://nixos.tail8e6471.ts.net:8443/> |
| OIDC discovery | <https://nixos.tail8e6471.ts.net:8443/.well-known/openid-configuration> |
| Loopback listener | <http://127.0.0.1:1411/> |

The listener is loopback-only. `pocket-id-tailscale-serve.service` publishes it
through Tailscale Serve with automatic HTTPS, matching the pattern used for
`nixos-control`. Tailscale Serve allows other tailnet devices to reach the
tailnet DNS name; the host firewall allows the Serve HTTPS port from Docker
subnets (`172.16.0.0/12`) so Coolify and other containers can reach the token,
userinfo and JWKS endpoints.

### Important constraints

- **`publicUrl` is the WebAuthn origin and OIDC issuer.** It must be HTTPS and
  must match what browsers use. The hostname is the WebAuthn RP ID, so changing
  it after passkeys are registered breaks the existing passkeys (new RP ID);
  any URL or port change also requires updating every OIDC client's issuer.
  If you move from the `*.ts.net:8443` default to a Caddy-served private name
  such as `https://id.intern.olimo.me`, do it **before** onboarding users and
  clients, set `publicUrl` accordingly, and disable `tailscaleServe` (the
  Caddy ingress lives in `olimo-me.nix`, outside this repository).
- **OIDC redirect URIs must be HTTPS.** Pocket ID rejects `http://` callback
  URLs except for localhost (`ALLOW_INSECURE_CALLBACK_URLS=false`). Gitea was
  previously `http://nixos.tail8e6471.ts.net:3002`; Phase 2 publishes it at
  `https://nixos.tail8e6471.ts.net:9443/` through Tailscale Serve and sets
  `ROOT_URL` to that URL, while the legacy HTTP listener stays for Coolify
  helper clones. Do not enable `ALLOW_INSECURE_CALLBACK_URLS` globally.
- **Containers must resolve and reach `publicUrl`.** Coolify's helper
  containers already use `nixos.tail8e6471.ts.net` for Gitea, so the tailnet
  DNS name resolves there. Verify discovery from inside a container before
  enabling OIDC on a containerised app.
- **IdP availability is critical for new logins only.** Existing sessions and
  tokens remain valid until expiry. Keep local break-glass admins in Gitea,
  Coolify, Grafana and nixos-control, and keep the IdP out of Coolify.

### Seeded configuration

`pocket-id.nix` sets these settings:

| Setting | Value | Why |
| --- | --- | --- |
| `APP_URL` | `myPocketId.publicUrl` | Issuer, passkey origin, links |
| `HOST` / `PORT` | `bindAddress` / `port` | Loopback only |
| `TRUST_PROXY` | `true` | Behind Tailscale Serve; listener is loopback-only |
| `ANALYTICS_DISABLED` | `true` | No heartbeat phone-home |
| `VERSION_CHECK_DISABLED` | `true` | No GitHub version check |
| `ALLOW_USER_SIGNUPS` | `disabled` | Admin-created accounts only |
| `EMAILS_VERIFIED` | `true` | Private IdP; OIDC clients such as Coolify can trust the email claim |
| `ALLOW_INSECURE_CALLBACK_URLS` | `false` | Only HTTPS redirect URIs (except localhost); Pocket ID 2.x still defaults this to `true` in nixpkgs, so it is pinned |

`ENCRYPTION_KEY` is **not** stored in the Nix store. A oneshot unit
(`pocket-id-secrets.service`) generates it once at
`/var/lib/pocket-id/secrets/encryption_key` (root-owned, mode 0640, group
`pocket-id`) and the service loads it through the NixOS module's
`credentials.ENCRYPTION_KEY` mechanism (systemd `LoadCredential`). The
`pocket-id` binary is added to `environment.systemPackages` for account
recovery.

nixpkgs 26.11 currently packages Pocket ID 2.19.1 (the upstream docs site
already describes v3). The settings above use env names supported by 2.19.1;
`ALLOW_INSECURE_CALLBACK_URLS=false` is set explicitly because 2.19.1 still
defaults it to `true`.

### State, recovery and backup

```text
/var/lib/pocket-id/
  data/            SQLite database (pocket-id.db and related files)
  cache/           cache, including optional GeoLite data
  secrets/
    encryption_key encryption key (generated once; back it up)
```

First login: after `nixos-rebuild switch`, open the `publicUrl`, complete the
setup wizard to create the first account (admin) and register its passkey.
Immediately add a **second passkey** on another device (or a hardware security
key) and keep it offline. There are no passwords to reset.

If the only admin loses every passkey, run the CLI as the service user:

```bash
sudo -u pocket-id sh -c 'cd /var/lib/pocket-id && \
  APP_URL=https://nixos.tail8e6471.ts.net:8443 \
  ENCRYPTION_KEY_FILE=/var/lib/pocket-id/secrets/encryption_key \
  pocket-id one-time-access-token <username>'
```

The printed link is single-use and expires after 1 hour. Open it, sign in once,
and add a new passkey immediately.

Operations:

```bash
sudo systemctl status pocket-id pocket-id-secrets pocket-id-tailscale-serve
sudo journalctl -u pocket-id -n 100 --no-pager
sudo tailscale serve status
curl -fsS http://127.0.0.1:1411/.well-known/openid-configuration | jq .issuer
curl -fsS https://nixos.tail8e6471.ts.net:8443/.well-known/openid-configuration | jq .issuer
```

Stop the service before copying the state for a consistent SQLite snapshot.
Back up `/var/lib/pocket-id` (including `secrets/encryption_key`) with the
other host state; losing the key makes encrypted stored secrets unreadable.

## Phase 2: Native OIDC applications

Create one confidential OIDC client per application in Pocket ID
(**Administration → Clients**), restrict **Who can sign in** to the appropriate
group (create an `admins` group and add your user to it), and use HTTPS
redirect URIs.

| Service | Integration | Redirect URI / state |
| --- | --- | --- |
| **Gitea** (`gitea.nix`, `docs/gitea.md`) | HTTPS via Tailscale Serve (port `9443`); Admin → Authentication Sources → OAuth2/OIDC | Callback `https://nixos.tail8e6471.ts.net:9443/user/oauth2/pocket-id/callback`; `publicUrl = "https://nixos.tail8e6471.ts.net:9443/"` sets `ROOT_URL`; legacy HTTP `:3002` remains for Coolify helper clones; keep local `nixos` admin as break-glass |
| **Coolify** (`coolify.nix`, 4.7.11) | Settings → Authentication → OpenID Connect | Dashboard is `https://coolify.intern.olimo.me`; copy the callback Coolify displays into the Pocket ID client; issuer `https://nixos.tail8e6471.ts.net:8443`; scopes `openid email profile`; PKCE on; keep local root admin; leave auto-join to Root team off |
| **Grafana** (`tank-index.nix`) | Generic OAuth env wiring in `tank-index.nix` + compose; HTTPS via Tailscale Serve (port `9444`) | Callback `https://nixos.tail8e6471.ts.net:9444/login/generic_oauth`; disabled until client files exist (steps below); maps Pocket ID group `admins` to Grafana Admin, other allowed groups to Viewer; keep local admin fallback |
| **Coolify-deployed apps** | Native OIDC per app | For preview URLs use a shared BFF/proxy or wildcard callback URLs; verify app-specific redirect paths |
| **Own apps** | OIDC clients (see below) | Callbacks `/auth/callback` or BFF-local paths |

Gitea HTTPS is wired in `myGitea` (`publicUrl` plus `tailscaleServe` on
`9443`); existing Tailscale direct HTTP on `3002` and the Coolify Docker
firewall rule remain so current deployment clone URLs and webhooks do not
break. Grafana's OIDC plumbing is implemented but disabled until you create
the Pocket ID client and secret files.

### Gitea OIDC

1. In Pocket ID: **Administration → Clients → Add client**, name `Gitea`,
   callback URL
   `https://nixos.tail8e6471.ts.net:9443/user/oauth2/pocket-id/callback`,
   allowed group `admins`; copy the client ID and secret.
2. In Gitea: **Site Administration → Authentication Sources → Add
   Authentication Source → OAuth2**:
   - Name `pocket-id`, provider `OpenID Connect`
   - Client ID/secret from Pocket ID
   - Auto Discovery URL
     `https://nixos.tail8e6471.ts.net:8443/.well-known/openid-configuration`
   - Scopes `openid email profile groups`
3. Keep the local authentication source; test with `pocket-id` in a private
   browser window and log out/in; verify git-over-SSH and API tokens still work.

### Coolify OIDC

1. Confirm Coolify's instance URL is `https://coolify.intern.olimo.me` before
   enabling OIDC so it generates the correct callback.
2. In Coolify: **Settings → Authentication → OpenID Connect**: issuer
   `https://nixos.tail8e6471.ts.net:8443`, client ID/secret, scopes including
   `openid email profile`, PKCE and verified email enabled.
3. Copy the redirect URI displayed by Coolify into the Pocket ID client's
   callback URL. Keep the local root login; leave "Allow OIDC user creation"
   off or create your mapped user deliberately rather than auto-joining Root.

### Grafana OIDC

1. In Pocket ID: add a confidential client named `Grafana` with callback URL
   `https://nixos.tail8e6471.ts.net:9444/login/generic_oauth`, allowed group
   `admins`; copy the client ID and secret.
2. Store the credentials root-only (the directory `/var/lib/projects/tank-index`
   is already `0700 root`):
   ```bash
   sudo install -d -m 0700 -o root -g root /var/lib/projects/tank-index/secrets
   printf '%s' '<client-id>' | sudo tee /var/lib/projects/tank-index/secrets/pocket_id_client_id >/dev/null
   printf '%s' '<client-secret>' | sudo tee /var/lib/projects/tank-index/secrets/pocket_id_client_secret >/dev/null
   sudo chmod 0600 /var/lib/projects/tank-index/secrets/pocket_id_client_id \
     /var/lib/projects/tank-index/secrets/pocket_id_client_secret
   ```
3. In `configuration.nix` set:
   ```nix
   myTankIndex.grafanaOidc = {
     enable = true;
     issuerUrl = "https://nixos.tail8e6471.ts.net:8443";
     publicUrl = "https://nixos.tail8e6471.ts.net:9444/";
     # clientIdFile / clientSecretFile default to the paths above
     adminGroup = "admins";
     tailscaleServe = { enable = true; httpsPort = 9444; };
   };
   ```
   and run `sudo nixos-rebuild switch`. This starts
   `tank-index-grafana-tailscale-serve.service`, sets Grafana's `root_url` and
   `GF_AUTH_GENERIC_OAUTH_*`, validates ID tokens against the Pocket ID JWKS,
   and maps `admins` to Grafana Admin (everyone else allowed becomes Viewer).
4. Keep the local Grafana admin password as break-glass; update or create the
   matching Grafana user with the same email as the Pocket ID user, then test
   the **Sign in with Pocket ID** button in a private browser window.

Operational notes:

- **Coolify containers and the IdP**: confirm from a Coolify helper container
  that `https://nixos.tail8e6471.ts.net:8443/.well-known/openid-configuration`
  is reachable before enabling an app. `pocket-id.nix` already allows the
  Serve HTTPS port from Docker subnets, but verify on the live host.
- **Break-glass**: keep one local admin account in each critical app, with
  its generated password stored root-only under the existing secrets paths.
  Do not delete local authentication sources until OIDC has been verified in a
  private browser window.
- **User creation**: leave OIDC auto-creation disabled where the app supports
  it; create the user in Pocket ID and grant group access on the client.
- **Preview deployments** (`*.<project>.preview.olimo.me`): registering a
  redirect URI per PR is impractical. Protect previews with forward-auth at
  the Traefik layer, or route them through a single callback/BFF.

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

Status legend: `[x]` done in repo, `[ ]` pending.

### Phase 1 — identity core

- [x] Pocket ID NixOS module (`pocket-id.nix`) with loopback listener,
      generated encryption key, hardened upstream systemd unit, Tailscale
      Serve HTTPS publishing and Docker-subnet firewall allowance.
- [x] `configuration.nix` imports/enables `myPocketId`.
- [x] Design and runbook documented in `docs/sso.md`.
- [ ] Run `nixos-rebuild switch` on the host, verify `pocket-id` units and the
      discovery endpoint over HTTPS.
- [ ] Complete first-run setup, register two passkeys, create groups, store
      recovery material, and test backup/restore of `/var/lib/pocket-id`.

### Phase 2 — native OIDC

- [x] Publish Gitea over HTTPS via Tailscale Serve (`myGitea.publicUrl` +
      9443) so OIDC callbacks use HTTPS; legacy HTTP remains for Coolify.
- [x] Add optional Grafana generic-OAuth/Tailscale Serve wiring
      (`myTankIndex.grafanaOidc`, disabled until credentials exist).
- [ ] On the host: `nixos-rebuild switch`, verify `gitea-tailscale-serve` and
      that `https://nixos.tail8e6471.ts.net:9443/api/v1/version` answers.
- [ ] Complete Pocket ID first-run, then create the `admins` group and the
      Coolify, Gitea and Grafana clients.
- [ ] Enable Gitea's OIDC authentication source (`pocket-id`) and verify
      login, git-over-SSH and existing API tokens.
- [ ] Enable Coolify generic OIDC and verify login with local root fallback.
- [ ] Write Grafana client secrets, enable `myTankIndex.grafanaOidc`, rebuild
      and verify sign-in, group role mapping and local admin fallback.
- [ ] Align canonical hostnames for internal services
      (`git.intern.olimo.me`, `coolify.intern.olimo.me`, etc.) and redirect
      URIs with them if you move away from `*.ts.net`.

### Phase 3 — forward-auth

- [ ] Deploy oauth2-proxy or Tinyauth as a Pocket ID client behind
      Caddy/Traefik; attach middleware to non-OIDC UIs only.
- [ ] Protect Coolify-deployed apps and previews that lack native OIDC.

### Phase 4 — own apps

- [ ] Add OIDC JWT validation and group/role mapping to `nixos-control`.
- [ ] Move the web console to BFF sessions and remove browser token storage.
- [ ] Add PKCE login to the iOS app and device-flow/PAT support to the CLI.
- [ ] Update `SECURITY.md` to retire resolved exposures once rolled out.
