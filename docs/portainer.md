# Portainer evaluation

Status: **evaluated — not adopted** (December 2026).

## Question

Should the homelab add Portainer to manage Docker containers, images, volumes
and Compose stacks?

## Recommendation

**No, not at this time.** Portainer would be a useful general Docker console,
but in this setup it would become a third control plane on top of NixOS and
Coolify while mostly duplicating capabilities that already exist. Revisit only
if a concrete gap appears or the host topology changes materially.

## Current stack ownership

| Layer | Responsibility |
| --- | --- |
| **NixOS modules** (`zot.nix`, `verdaccio.nix`, `glitchtip.nix`, etc.) | Declarative source of truth for host services, hardened Compose templates, state paths, secrets and backups. `nixos-rebuild switch` reconciles them. |
| **Coolify** | Application deployment control plane: Dockerfile/Compose/image apps, builds, webhooks, proxy routing and deployments. |
| **NixOS Control dashboard** | Host, systemd service, resource, storage and journal log visibility. |
| **Zot + `myDockerCache`** | Private OCI registry/cache and safe weekly pruning of unused host Docker images and BuildKit cache. |
| **Tailscale + Caddy + Pocket ID** | Private ingress and human single sign-on. |

## Benefits considered

- **Single visual Docker view**: containers, images, volumes, networks, health,
  logs, stats, mounts, environment and exec console.
- **Ad-hoc troubleshooting**: inspect a container, restart it, check a volume or
  diagnose an unhealthy container without SSH.
- **Delegated container access**: useful if someone needs container visibility
  or operations without a full NixOS shell.
- **Compose stack editing**: convenient for quick experiments, env edits and
  stack templates.
- **Multi-host path**: if another Docker host or NAS is added later, Portainer
  agents can provide one UI across hosts.
- **Access control**: user/team roles and possibly OIDC, depending on the
  current Community vs Business Edition feature split. Verify the chosen
  edition before relying on Pocket ID SSO or RBAC.
- **Hostname fit**: if adopted, the service name pattern would be
  `https://portainer.intern.olimo.me/` via Caddy, Tailscale-only and Pocket ID
  OIDC if supported by the chosen edition.

## Deficits and risks

- **Overlap with existing tools**: Coolify already owns application
  deployments/builds; NixOS declaratively owns core services; NixOS Control
  already covers services, resources and logs. Portainer mostly duplicates
  that view.
- **Third control plane and drift**: editing or removing a NixOS-managed
  container or Compose stack in Portainer can be undone or replaced by
  `nixos-rebuild switch`, or can remove volumes/networks NixOS still expects.
  Volumes are the highest-risk case.
- **Root-equivalent Docker access**: Portainer needs the Docker socket (or
  equivalent agent/API access). A Portainer admin compromise is effectively
  host root, even with Pocket ID SSO. It adds another high-value credential,
  session store and attack surface.
- **Accidental destructive actions**: one-click prune/remove, stack edits, or
  deleting volumes/networks from the UI can cause real outages or data loss.
  This conflicts with the deliberate dry-run and safe-prune behavior of
  `scripts/docker-cache-maintenance.sh`.
- **Lifecycle burden**: pinned image updates, CVE patching, database volume,
  backup/restore, secret handling, SSO configuration, Caddy/domains
  integration, monitoring and security documentation. Small, but permanent.
- **No NixOS awareness**: Portainer has no concept of “this container is owned
  by `/etc/nixos/zot.nix`”; UI state can diverge from the repository.
- **Licensing/feature split**: advanced capabilities such as RBAC, GitOps or
  external authentication may require Portainer Business Edition. Community
  Edition may provide a nicer Docker UI without the governance/SSO story that
  would justify adopting it.
- **Not declarative infrastructure**: if the goal is reproducible host state,
  Portainer moves in the wrong direction; if the goal is emergency inspection,
  narrower read-only tooling is safer.

## Narrower alternatives to try first

If a specific operational gap appears, prefer a smaller tool before adding a
full Docker control plane:

- **Dozzle** for quick log tailing across containers.
- **cAdvisor/Grafana** for container resource metrics.
- **`lazydocker` or the `docker` CLI over SSH** for ad-hoc terminal
  inspection.
- **A read-only Docker API proxy** if the need is purely observational.

## When to revisit

Portainer becomes more justifiable only if one of these becomes true:

- Multiple Docker hosts need a shared container/compose management UI.
- Non-NixOS administrators need delegated container visibility/operations.
- There is an explicit need for a full container/compose management console
  that the existing dashboards do not satisfy.

## Guardrails if adopted later

If Portainer is added later, treat it as break-glass/diagnostics rather than a
replacement for NixOS or Coolify:

- Expose it only at `https://portainer.intern.olimo.me/` through Caddy,
  Tailscale-only; bind its backend to the tailnet address, never `0.0.0.0` or
  the public Cloudflare Tunnel.
- Require Pocket ID OIDC in the chosen edition if available (`admins` group
  only), disable self-registration, and keep a root-only local break-glass
  admin credential.
- Do not expose the Docker socket over TCP; mount it locally into a hardened
  container, pin the image by version/digest, drop capabilities, use
  `no-new-privileges`, keep state under `/var/lib/portainer` with root-owned
  backups, and document restore/upgrade procedures.
- Establish ownership rules: do not edit, delete or prune NixOS- or
  Coolify-managed containers, stacks, volumes or networks from Portainer; use
  it only for diagnostics and explicit emergency actions. Never use the UI for
  cache pruning; keep `docker-cache-maintenance.sh` as the supported path.
- Update `docs/sso.md`, `SECURITY.md`, `README.md` and the `infrastructure/domains`
  service map/topology before rollout.
