# Gitea ↔ Coolify deployment bridge

`myGiteaCoolifyBridge` (`gitea-coolify-bridge.nix`) mirrors Coolify deployments
into Gitea so CI/CD activity and deployments are visible where the code lives.
The Coolify dashboard/pipeline links use the private `https://coolify.intern.olimo.me`
namespace (Tailscale only); deployed URLs point at the public `https://<app>.olimo.me`
apps or private `.preview.olimo.me` previews.

## What appears in Gitea

For every Coolify application and deployment, the bridge posts two commit
statuses on the deployed commit (production push or pull-request head):

| Status context | Links to | Meaning |
| --- | --- | --- |
| `coolify/pipeline/<app>` | Coolify deployment/log page | queued/in progress (`pending`), `success`, or `failure` |
| `coolify/deployed/<app>` | Deployed URL (production URL or PR preview URL) | `pending` while deploying, then `success`/`failure` |

Gitea shows both checks on commits and pull requests; the deployed URL is the
target of the `coolify/deployed/<app>` check. For pull request deployments the
bridge also creates and updates one comment per app per PR with the preview
URL, Coolify pipeline link, commit and current status.

The bridge polls `GET /api/v1/applications` and
`GET /api/v1/deployments/applications/{uuid}` on Coolify every 15 seconds.
State is kept in `/var/lib/gitea-coolify-bridge/state.json` so unchanged
deployments are not re-posted.

## Gitea webhooks and Coolify preview deployments

Each Coolify application has:

- `is_auto_deploy_enabled = true`
- `is_preview_deployments_enabled = true`
- `preview_url_template = "{{pr_id}}.<project>.preview.olimo.me"` where
  `<project>` is the subdomain part of the production URL (`managr.olimo.me`
  → `42.managr.preview.olimo.me`).
- `manual_webhook_secret_gitea` shared by apps on the same repository.

The repositories have Gitea webhooks (`push` and `pull_request`) pointing at:

```text
http://127.0.0.1:8001/webhooks/source/gitea/events/manual
```

with the matching webhook secret:

| Gitea repository | Coolify apps | Project preview pattern |
| --- | --- | --- |
| `infrastructure/domains` | `domains-visualization` | `<pr>.domains.preview.olimo.me` |
| `nixos/ui-storybook` | `ui-storybook` | `<pr>.storybook.preview.olimo.me` |
| `bravecrumb-innovations-ug/demo-compose` | `demo-compose` | `<pr>.demo.preview.olimo.me` |
| `bravecrumb-innovations-ug/modular-ai-platform` | `modular-ai-platform` | `<pr>.modular.preview.olimo.me` |
| `bravecrumb-innovations-ug/managr` | `managr`, `managr-docs` | `<pr>.managr.preview.olimo.me` (app at `/app`) |

Preview routing is handled by `olimo-me.nix`: each project in
`myOlimoMe.previewProjects` gets a wildcard Cloudflare A record
`*.<project>.preview.olimo.me → 100.86.218.104` (DNS-only) and a wildcard
Let's Encrypt certificate via Cloudflare DNS-01, served by Caddy on loopback
and forwarded to Coolify's Traefik proxy. Preview names resolve and are
reachable only from the tailnet, like the production `*.olimo.me` names.

## Credentials

Create the two tokens and store them in `/var/lib/gitea-coolify-bridge/env`
(root, mode `0600`):

```bash
# Coolify: Profile/Settings or API token, ability "read" (name: gitea-coolify-bridge)
# Gitea: POST /api/v1/users/nixos/tokens with scopes write:repository,write:issue
#        (or Settings -> Applications -> Generate New Token)
sudo install -d -m 0700 /var/lib/gitea-coolify-bridge
sudo install -m 0600 /dev/null /var/lib/gitea-coolify-bridge/env
sudo tee /var/lib/gitea-coolify-bridge/env >/dev/null <<'EOF'
COOLIFY_API_TOKEN=<coolify-read-token>
GITEA_API_TOKEN=<gitea-token>
EOF
```

Coolify's API must be enabled (`instance_settings.is_api_enabled = true`) for
the bridge; the Coolify dashboard/API remains loopback/tailnet only. The bot
Gitea user is the existing `nixos` admin token; revoke it if the bridge is
removed.

## Operations

```bash
sudo systemctl status gitea-coolify-bridge.timer
sudo systemctl start gitea-coolify-bridge.service
sudo journalctl -u gitea-coolify-bridge -n 100 --no-pager

# State
sudo cat /var/lib/gitea-coolify-bridge/state.json
```

The first run backfills statuses/comments for all deployments returned by the
Coolify API. Subsequent runs update only deployments whose state or deployed
URL changed. If Gitea or Coolify is temporarily unavailable the timer retries
on the next tick; add `[skip ci]`/`[skip cd]` to a commit or PR title when a
deployment should be skipped by Coolify.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No statuses on new commits | `journalctl -u gitea-coolify-bridge -n 100`; verify Coolify webhook secret on the app matches the Gitea repo webhook secret. |
| Webhook deliveries fail | Gitea repo Settings → Webhooks → Recent Deliveries; response should be `200`/`202` with a queued deployment. A push to a non-main branch is ignored by Coolify. |
| 403 from Gitea API | Token needs `write:repository` (commit statuses) and `write:issue` (PR comments). |
| Preview URL does not open | Check DNS wildcard `*.<project>.preview.olimo.me`, Caddy certificate for `*.<project>.preview.olimo.me` in `/var/lib/acme/preview-<project>/`, and Coolify preview deployment labels (`Host(<pr>.<project>.preview.olimo.me)`). |

## Branch protection and PR-only changes

The `main` branch is protected on `infrastructure/domains`,
`infrastructure/nixos`, and the Coolify-connected repositories
(`nixos/ui-storybook`, `bravecrumb-innovations-ug/demo-compose`,
`bravecrumb-innovations-ug/modular-ai-platform`,
`bravecrumb-innovations-ug/managr`). The rule for `main` is:

- `enable_push = false`, `enable_push_whitelist = false` (no direct push,
  including admins)
- `enable_force_push = false`
- `block_admin_merge_override = true`
- `required_approvals = 0`
- `enable_status_check = false`

Direct pushes are rejected with `Not allowed to push to protected branch main`;
changes must be pushed to a feature branch and merged through a Gitea pull
request. On Coolify-connected repos, opening/updating a PR creates the preview
deployment and bridge statuses/comments described above; merging the PR updates
`main` and triggers the production deployment. The same branch protection can be
applied to a new repository with the Gitea API:

```bash
curl -u nixos:<admin-token-or-password> -H 'Content-Type: application/json' \
  -X POST http://127.0.0.1:3002/api/v1/repos/<owner>/<repo>/branch_protections \
  -d '{"rule_name":"main","enable_push":false,"enable_push_whitelist":false,
       "enable_force_push":false,"block_admin_merge_override":true,
       "required_approvals":0,"enable_status_check":false}'
```
