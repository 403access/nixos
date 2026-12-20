# Container registry and Docker image cache

Status: **live** — `myZot` runs a private [Zot](https://zotregistry.dev/) OCI
registry at <https://zot.intern.olimo.me/> (tailnet only) with upstream
pull-through caching for Docker Hub and GHCR, internal built-image storage,
BuildKit remote cache, Pocket ID OIDC browser login, and retention/GC. The
host also runs a weekly safe Docker image/build-cache maintenance timer
(`myDockerCache`).

## Research and decision record

Before this setup the host only had Docker's implicit local cache:

- `docker system df` showed **86 images / 17.9 GB** (8.7 GB unused), **226
  BuildKit cache records / 2.7 GB**, and 45 containers on 45 GB of volumes.
- Coolify built Dockerfile and Compose apps on the host Docker daemon and tagged
  them `<app-uuid>:<commit-sha>`; built images were never pushed anywhere.
- There was no `/etc/docker/daemon.json` registry mirror, no pull-through cache
  and no internal OCI registry.
- Gitea's container registry endpoint exists (`/v2/` returns 401) but was
  unused. Verdaccio only serves npm packages.
- Old Coolify per-commit images accumulated without a retention policy, and
  ephemeral CI runners got none of the host cache.

The cache is needed for four separate jobs:

1. **Base-image pull-through cache**: avoid repeated Docker Hub/GHCR pulls,
   rate limits and cold base-image downloads for Coolify, CI and dev machines.
2. **Built-image store**: build each application once, push immutable git-SHA
   tags, and have Coolify pull the already-built image instead of rebuilding.
3. **Remote BuildKit cache**: share compiled dependency/build layers across
   ephemeral CI runners.
4. **Local host hygiene**: bound the Docker daemon's image/BuildKit cache growth
   without deleting images used by active containers.

### Option analysis

| Option | Assessment |
| --- | --- |
| Keep Docker daemon cache only | Zero setup and already helps repeated Coolify builds on one host, but is not shared with CI/dev machines, is lost on prune/rebuild, and has no upstream pull-through protection. |
| CNCF Distribution `registry:2` | Simple, battle-tested pull-through cache, but one upstream registry per instance, proxy mode does not mix well with private pushes, and GC is manual/offline. |
| Gitea Container Registry | Integrated auth/org scopes and already reachable, but no pull-through cache or remote BuildKit cache, and ties deploys to Gitea storage. |
| Harbor | Rich but operationally heavy (Postgres, Redis, jobservice, portal, registry, scanners). Overkill for one host. |
| Spegel / Dragonfly / Kraken | P2P image distribution is valuable for clusters with many nodes; unnecessary complexity for a single Docker host. |
| **Zot** (chosen) | Single static Go binary/container, no database, OCI-native, one service can act as an on-demand mirror for multiple upstreams **and** accept private pushes, supports content/destination mapping, online GC with retention policies, and OCI artifacts. |

### Architecture

```text
                 Tailscale HTTPS :443 (Caddy olimo-me)
https://zot.intern.olimo.me/
   |  Caddy reverse_proxy
   v
100.86.218.104:5000 (Zot container, loopback/tailnet only, no LAN port)
   |
   +-- /docker.io/**   on-demand pull-through cache -> index.docker.io
   +-- /ghcr.io/**     on-demand pull-through cache -> ghcr.io
   +-- infrastructure/**  pushed built app images (immutable git-SHA tags)
   +-- buildcache/**      BuildKit registry cache (mode=max)
```

- `http.compat: ["docker2s2"]` preserves Docker manifest v2 schema 2 content and
  digests for the upstream mirror.
- Public HTTP/API reads are allowed on the tailnet (`anonymousPolicy: ["read"]`)
  and push/update require authentication. Browser login to the Zot web UI uses
  Pocket ID OIDC (`admins` group gets `read/create/update/delete`); local
  htpasswd users remain for CI and break-glass operations (`ci` for CI/build,
  `admin` for full management). Because Zot advertises a Basic auth challenge
  on `/v2/`, Docker-compatible clients such as Coolify still need a one-time
  `docker login` using the `ci` credential (stored in root's
  `/root/.docker/config.json` and used by Coolify's deployment helper) even
  though anonymous manifest reads succeed with curl.
- Retention/GC: `infrastructure/**` keeps the 20 most recently pushed tags;
  `buildcache/**` drops untagged/stale cache older than 7 days;
  `docker.io/**` and `ghcr.io/**` keep the 10 most recently pulled tags. The GC
  runs periodically inside Zot so storage does not grow without bound.

### What Zot caches (OCI content and layers)

Zot caches **OCI content by digest: manifests, configs and individual layer
blobs** — not one flattened “resulting image” file.

For the pull-through mirrors (`docker.io/**`, `ghcr.io/**`):

- On the first `docker pull`, Zot fetches and stores the **manifest/index** from
  Docker Hub or GHCR.
- As the client requests them, Zot fetches and caches the **config blob** and
  **layer blobs** in `/var/lib/zot/storage`.
- Caching is lazy/on-demand: it stores what is requested, not every tag,
  architecture or layer from upstream proactively.
- Multi-arch images cache the index and the platform-specific manifest/layers
  actually pulled; other architectures may not be cached until requested.
- Layers are content-addressed and deduplicated via `storage.dedupe = true`, so
  identical layers shared across images/tags are stored once (hardlinked across
  repository paths) and reused.
- Blobs are kept in the upstream OCI format (compressed layer tar blobs), not
  recompressed or flattened.

For **built images** pushed under `infrastructure/**`, `docker buildx --push`
uploads the full manifest/config/layer set, and Zot stores those layer blobs
under the same content-addressed storage. For the **BuildKit cache** under
`buildcache/**`, BuildKit pushes cache layer/result blobs as OCI artifacts, and
Zot stores and deduplicates them like any other registry content.

Retention and GC operate at the manifest/tag level (`keepTags`,
`deleteUntagged`, etc.). Shared layer blobs remain as long as any retained
manifest references them; once nothing retained references a blob, GC can
remove it. Upstream cache layers can always be re-fetched from the upstream
registry, while pruned `infrastructure/**` tags would need to be rebuilt or
re-pushed.

### Inspecting cached layers

#### Zot web UI

Open <https://zot.intern.olimo.me/> and sign in with Pocket ID. Use **Explore /
Search** to open a repository and tag (for example `infrastructure/downlink`,
`buildcache/infrastructure-downlink` or `docker.io/library/hello-world`); the
image detail shows the manifest, config and layer digests/sizes.

#### Registry API

Anonymous read works on the tailnet.

```bash
# Repositories currently stored
curl -fsS https://zot.intern.olimo.me/v2/_catalog | jq

# Tags for one repository
curl -fsS https://zot.intern.olimo.me/v2/infrastructure/downlink/tags/list | jq

# Manifest and layer list for a tag
ACCEPT='application/vnd.oci.image.index.v1+json,application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.docker.distribution.manifest.v2+json'
curl -fsS -H "Accept: $ACCEPT" \
  https://zot.intern.olimo.me/v2/infrastructure/downlink/manifests/24f4d8b0eabb |
  jq '{
    mediaType,
    config,
    layers: ((.layers // []) | map({mediaType, size, digest})),
    manifests: ((.manifests // []) | map({digest, platform}))
  }'
```

If the response is a multi-arch index, fetch one platform manifest using its
digest from `.manifests[]`:

```bash
curl -fsS -H "Accept: $ACCEPT" \
  "https://zot.intern.olimo.me/v2/infrastructure/downlink/manifests/<platform-manifest-digest>" |
  jq '.layers[] | {mediaType, size, digest}'
```

Each entry in `layers[]` is a cached (or on-demand-fetchable) compressed layer
blob identified by `sha256:...`; `config` is the small image config JSON, not a
layer. Buildx/Skopeo/crane clients can also inspect the raw manifest:

```bash
docker buildx imagetools inspect --raw \
  zot.intern.olimo.me/infrastructure/downlink:24f4d8b0eabb | jq
```

#### Host filesystem

On the NixOS host, Zot stores OCI content under `/var/lib/zot/storage`:

```bash
sudo ls -la /var/lib/zot/storage

sudo find /var/lib/zot/storage -maxdepth 4 -type d

# List blobs with logical size and hardlink count:
# %s = logical size, %n = link count
sudo find /var/lib/zot/storage -path '*/blobs/sha256/*' -type f \
  -printf '%s\t%n\t%p\n' | sort -nr | head -30

# Actual disk usage, accounting for dedupe/hardlinks
sudo du -sh /var/lib/zot/storage /var/lib/zot/storage/*
```

The filesystem contains all OCI blobs — manifests, configs and layers — under
paths like `/var/lib/zot/storage/<repo>/blobs/sha256/<digest>`. The filesystem
alone does not label which digest is a layer; use the manifest API above to map
`layers[].digest` to the corresponding file.

Because `storage.dedupe = true`, shared layers across repositories are
hardlinked: a layer used by both `infrastructure/downlink` and
`buildcache/infrastructure-downlink` appears as two paths but is one inode with
link count `2` (for example layer digest
`16ad01fcb899fc71c504e8903f205fe33dbc44d187e12658dc7ef83375f5e9cb`). That is
why logical blob sizes can exceed `du` disk usage. Inspect an individual blob:

```bash
sudo stat -c '%i %h %s %n' \
  /var/lib/zot/storage/infrastructure/downlink/blobs/sha256/16ad01fcb899fc71c504e8903f205fe33dbc44d187e12658dc7ef83375f5e9cb \
  /var/lib/zot/storage/buildcache/infrastructure-downlink/blobs/sha256/16ad01fcb899fc71c504e8903f205fe33dbc44d187e12658dc7ef83375f5e9cb
```

On the live host at rollout time, `/var/lib/zot/storage` held 39 blob files
with roughly 170 MiB of logical blob size but about 86 MB of actual disk usage
because shared layers were deduplicated.

## Phase 1: Zot registry and pull-through cache

Defined in `zot.nix` with hardened compose template
`services/templates/zot/compose.yaml`. The Zot image is pinned to
`ghcr.io/project-zot/zot-linux-amd64:v2.1.24`, runs as UID/GID `10001:65533`
with a read-only root filesystem, dropped capabilities, `no-new-privileges`, no
host socket, and only `/var/lib/zot/storage` writable. The image is distroless,
so there is no in-container healthcheck binary; smoke tests verify the API from
the host/tailnet instead.

```nix
myZot = {
  enable = true;
  port = 5000;
  bindAddress = "100.86.218.104"; # Tailscale address; LAN not exposed
  publicUrl = "https://zot.intern.olimo.me";
  openid = {
    enable = true;                # Pocket ID login for the Zot web UI
    clientId = "<Pocket ID OIDC client ID>";
  };
};
```

The official `zot-linux-amd64` release image includes the web UI. The module
enables both `extensions.search` and `extensions.ui` (Zot requires search when
the UI is enabled), so the browser UI is available at
<https://zot.intern.olimo.me/>.

State layout on the host:

```text
/var/lib/zot/
  compose.yaml                 generated compose file
  conf/config.json             generated read-only Zot configuration
  conf/sync-credentials.json   empty/public upstream credentials map
  conf/session-keys.json       persistent browser session hash/encrypt keys (0640)
  conf/openid-credentials.json Pocket ID client ID/secret for Zot (0640)
  conf/htpasswd                bcrypt users (admin, ci)
  secrets/admin_password       generated one-time admin password (0600)
  secrets/ci_password          generated one-time CI push password (0600)
  secrets/oidc_client_secret   Pocket ID OIDC client secret (0600)
  storage/                     OCI image storage + Zot metadata/state
```

Useful credentials:

```bash
sudo cat /var/lib/zot/secrets/admin_password
sudo cat /var/lib/zot/secrets/ci_password
sudo sh -c 'cat /var/lib/zot/secrets/ci_password | docker login https://zot.intern.olimo.me/ -u ci --password-stdin'
```

The `ci` login is stored root-only in `/root/.docker/config.json`; Coolify's
local deployment helper uses the host's root Docker config to pull private
registry images. Re-run the login if `/root/.docker/config.json` is lost or the
CI password is rotated.

### Single sign-on (Pocket ID OIDC)

Browsers sign in to the Zot web UI through Pocket ID rather than reusing the
htpasswd admin password:

- Pocket ID client name **Zot**, client ID
  `898357da-9fc6-49da-a67e-083588551530` (stored in
  `myZot.openid.clientId`), confidential client with callback URL
  `https://zot.intern.olimo.me/zot/auth/callback/oidc` and post-logout callback
  `https://zot.intern.olimo.me/login`.
- Pocket ID's `pkce_enabled` is `0` because Zot sends a client secret (it only
  enables PKCE when no client secret is configured).
- Scopes are `openid email profile groups`; Zot maps `email` to the username
  and the Pocket ID `groups` claim to Zot groups. Members of the Pocket ID
  `admins` group receive full `read/create/update/delete` repository policy.
  Unauthenticated tailnet clients retain `read` access. Zot also enables API
  keys (`http.auth.apikey`) for creating scoped CLI keys from a logged-in UI
  session.
- The client secret is root-only at `/var/lib/zot/secrets/oidc_client_secret`
  (`0600`); the start script writes the container-readable
  `/var/lib/zot/conf/openid-credentials.json` (`0640 root:65533`). Session
  signing/encryption keys are generated once at
  `/var/lib/zot/conf/session-keys.json` so browser sessions survive restarts.
  Neither secret is written to the Nix store.
- Open the UI at <https://zot.intern.olimo.me/login> and choose **Sign in with
  Pocket ID** (or visit
  `/zot/auth/login?provider=oidc&callback_ui=/`). The local htpasswd `admin`
  account and `ci` credential remain available as break-glass/automation
  fallbacks.

### Using the upstream mirrors

Explicit prefixes are used instead of Docker Hub-only daemon mirror config, so
both Docker Hub and GHCR work predictably:

```bash
# Docker Hub -> cache under /docker.io
docker pull zot.intern.olimo.me/docker.io/library/nginx:1.27
docker pull zot.intern.olimo.me/docker.io/oven/bun:1.4.4-slim

# GHCR -> cache under /ghcr.io
docker pull zot.intern.olimo.me/ghcr.io/berriai/litellm:main-stable
```

Pin production images by tag+digest or immutable version; mutable tags such as
`latest` can be refreshed by Zot's on-demand manifest check (`manifestCheckInterval:
1h`) but should not be treated as immutable.

### Operations and smoke test

```bash
sudo systemctl status zot
sudo systemctl restart zot
sudo docker logs --tail 100 zot-zot-1
sudo ./scripts/registry-smoke-test.sh host
./scripts/registry-smoke-test.sh peer
```

The live host has Caddy vhost `zot.intern.olimo.me` proxying
`100.86.218.104:5000`; the NixOS module binds the HTTP backend to the Tailscale
address only.

The host mode verifies systemd/docker/caddy, the tailnet listener, anonymous
and authenticated `/v2/` responses, registry headers, the UI login page,
persistent OIDC/session credential files, and that OIDC login redirects to
Pocket ID; peer mode checks the HTTPS API, UI login page and Pocket ID redirect
over the tailnet. Set `PULL_TEST=1` to also pull a tiny image through the
cache. The broader `scripts/sso-ingress-test.sh` also checks Zot OIDC redirect
acceptance through Pocket ID alongside Gitea, Coolify, Grafana and Verdaccio.

Back up `/var/lib/zot` if cached/built images and registry credentials must be
preserved; upstream cache layers and BuildKit cache can be rebuilt. The Zot
docs describe Zot's GC/retention configuration; `nixos-rebuild switch` rewrites
`conf/` and restarts the container without deleting `storage/`.

## Phase 2: built images and Coolify image deployments

Build and push using `scripts/registry-publish-image.sh`, which creates or
reuses a BuildKit `docker-container` builder and pushes immutable git-SHA tags
plus optional convenience tags:

```bash
docker login https://zot.intern.olimo.me/ -u ci --password-stdin < /var/lib/zot/secrets/ci_password

REGISTRY=zot.intern.olimo.me \
IMAGE_PATH=infrastructure/downlink \
IMAGE_TAG="$(git rev-parse --short=12 HEAD)" \
IMAGE_EXTRA_TAG=main \
scripts/registry-publish-image.sh .

# Equivalent to:
# docker buildx build --platform linux/amd64 \
#   --cache-from type=registry,ref=zot.intern.olimo.me/buildcache/infrastructure-downlink:main \
#   --cache-to type=registry,ref=zot.intern.olimo.me/buildcache/infrastructure-downlink:main,mode=max \
#   --tag zot.intern.olimo.me/infrastructure/downlink:<sha> \
#   --tag zot.intern.olimo.me/infrastructure/downlink:main \
#   --push .
```

For Coolify image applications, update the immutable image tag and trigger a
deployment with `scripts/coolify-deploy-image.sh`:

```bash
COOLIFY_API_TOKEN=... \
  scripts/coolify-deploy-image.sh <APPLICATION_UUID> <git-sha-tag>
```

The live `downlink` Coolify application (`pjfo0nidt8n8x2p0zusqhi0f`) is
configured as `build_pack=dockerimage` with
`docker_registry_image_name=zot.intern.olimo.me/infrastructure/downlink`
and immutable tag `24f4d8b0eabb` (the current `main` commit). It was migrated
from a Coolify Dockerfile build using the build/push script and
`scripts/coolify-deploy-image.sh`; the running container now uses the registry
image and the old host-local build remains available by switching the app back
to `dockerfile` if the registry is unavailable. Production deployments use
immutable SHA tags for rollback and should not rely on mutable `main` alone.

Recommended CI flow:

1. Run tests/build with the cached remote BuildKit ref (Phase 3).
2. Push the immutable tag (and optionally a branch tag).
3. Trigger Coolify deploy with the immutable tag/digest.
4. Keep old tags in `infrastructure/**` according to Zot retention for fast
   rollback.

## Phase 3: shared BuildKit cache

`scripts/registry-publish-image.sh` uses the registry cache backend:

```text
ref=zot.intern.olimo.me/buildcache/<path-slug>:<cache-tag>
mode=max
```

Any CI system can do the same with Buildx:

```bash
docker buildx build \
  --cache-from type=registry,ref=zot.intern.olimo.me/buildcache/myapp:main \
  --cache-to type=registry,ref=zot.intern.olimo.me/buildcache/myapp:main,mode=max \
  --tag zot.intern.olimo.me/infrastructure/myapp:$GITHUB_SHA \
  --push .
```

Notes:

- Use a `docker-container` buildx builder (or GitHub
  `docker/setup-buildx-action`); the default Docker `docker` driver cannot
  export registry cache.
- Split cache refs between trusted main builds and untrusted PRs, or grant PRs
  no write access, to avoid cache poisoning.
- Tailnet-connected self-hosted runners (Gitea Actions/GitHub self-hosted) can
  use `zot.intern.olimo.me` directly. GitHub-hosted runners need either a
  self-hosted runner in the tailnet, a secure tunnel/Tailscale action, or
  `type=gha` cache + GHCR as a CI-only fallback; do not expose the internal
  registry publicly without scoped auth.
- BuildKit cache entries live under `buildcache/**` and are cleaned by Zot
  retention as well as the host maintenance timer.
- Measured on the live host with the `downlink` context: cold build/push was
  **28s** and the second build with the registry cache imported
  (`buildcache/infrastructure-downlink:main`) completed in **2s** with every
  step `CACHED`.

## Phase 4: Docker cache hygiene

`myDockerCache` installs `scripts/docker-cache-maintenance.sh` as a weekly
systemd oneshot/timer. It removes only **unused** images older than `IMAGE_UNTIL`
(default 168h) and prunes unused BuildKit cache older than `BUILD_CACHE_UNTIL`
(default 168h) while retaining at least `BUILD_CACHE_KEEP` (default 10GB,
passed to `docker builder prune --max-used-space`).
Images used by running containers and named volumes are never removed by
`docker image prune`.

```nix
myDockerCache = {
  enable = true;
  imageUntil = "168h";
  buildCacheUntil = "168h";
  buildCacheKeep = "10GB";
};
```

Manual dry-run and apply:

```bash
sudo ./scripts/docker-cache-maintenance.sh            # dry run
sudo ./scripts/docker-cache-maintenance.sh --apply
sudo systemctl list-timers docker-cache-maintenance.timer
sudo systemctl start docker-cache-maintenance.service
```

This complements Coolify's image cleanup settings and Zot's own retention:
`docker system df` should now be checked periodically for both host Docker
cache and `/var/lib/zot/storage`. The live timer is enabled (`systemctl
list-timers docker-cache-maintenance.timer`) and the oneshot service was run
once successfully as a smoke test; the script defaults to dry-run when invoked
manually.

## Security notes

- Registry HTTP binds only `100.86.218.104:5000` (Tailscale interface); LAN/WAN
  ports are not exposed. HTTPS is only through the existing Caddy wildcard
  tailnet TLS vhost.
- Push/update is authenticated; the `ci` user cannot delete tags, while `admin`
  has full policy access. Browser SSO uses Pocket ID OIDC with the `admins`
  group granted full policy access; other authenticated Pocket ID users have
  read access, as do anonymous tailnet clients. Keep `/var/lib/zot/secrets`
  root-only (`0600`), protect `/var/lib/zot/conf/session-keys.json` and
  `/var/lib/zot/conf/openid-credentials.json`, and protect backups; rotate by
  updating htpasswd/client secret and restarting Zot or recreating the Pocket
  ID client.
- Anonymous HTTP/API read is allowed on the tailnet; Docker/Coolify pulls use
  the root-only `/root/.docker/config.json` CI login. Protect root's Docker
  config and restrict Tailscale ACLs if untrusted devices join the tailnet.
- GC/retention keeps registry storage bounded; monitor disk usage of
  `/var/lib/zot` and Docker `/var/lib/docker`.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Registry API unavailable | `systemctl status zot`; `docker logs zot-zot-1`; `ss -ltn | grep 5000`; `curl -fsS https://zot.intern.olimo.me/v2/` should return 200 with `Docker-Distribution-Api-Version: registry/2.0` |
| Push denied | `docker login` as `ci` or `admin`; confirm `whoami` works with `/var/lib/zot/conf/htpasswd`; check `zot-zot-1` logs for auth errors |
| Pull-through misses/fails | `docker pull zot.intern.olimo.me/docker.io/library/hello-world:latest`; inspect Zot logs; verify egress DNS/HTTPS from the host to `index.docker.io`/`ghcr.io`; mutable tag metadata check interval is 1h |
| Built image missing in Coolify | confirm image tag was pushed and repository path matches `infrastructure/<app>:<sha>`; Coolify can read anonymously; check `coolify-deploy-image.sh` API token/uuid |
| Build cache not reused | use a `docker-container` buildx builder and check `--cache-to type=registry`; verify `buildcache/...` tags exist via `docker buildx imagetools inspect <ref>` |
| Disk usage grows | run `sudo ./scripts/docker-cache-maintenance.sh` dry-run; inspect `docker system df`; check Zot GC retention logs and `/var/lib/zot/storage` size |
| Caddy 404 for Zot host | live `/etc/nixos/olimo-me.nix` needs `zot.upstream = "100.86.218.104:5000"` and was rebuilt/reloaded |
| Zot OIDC login fails/503 | check `docker logs --tail 100 zot-zot-1`; verify `http://127.0.0.1:1411/.well-known/openid-configuration` and `https://id.intern.olimo.me/.well-known/openid-configuration`; confirm `/var/lib/zot/conf/openid-credentials.json` exists and matches the Pocket ID client, and that the Zot callback URL is `https://zot.intern.olimo.me/zot/auth/callback/oidc` with PKCE disabled |
