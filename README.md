# NixOS Control

An iPhone app and a matching web console for monitoring and managing a NixOS machine, backed by a small authenticated API server that runs on the machine itself.

<p align="center">
  <img src="docs/screenshots/dashboard.png" width="200" alt="Dashboard">
  <img src="docs/screenshots/services.png" width="200" alt="Services">
  <img src="docs/screenshots/storage.png" width="200" alt="Storage">
  <img src="docs/screenshots/system.png" width="200" alt="System">
  <img src="docs/screenshots/settings.png" width="200" alt="Settings">
</p>

<p align="center"><em>Screenshots use fixture data from the iOS Simulator.</em></p>

## Features

- **Dashboard** — hostname, NixOS/kernel version, uptime, CPU usage, memory, load, root disk, ZFS pool health, temperatures, IP addresses, and Tailscale state. Tap or click CPU, memory, load or root disk for a one-hour history chart.
- **Sessions** — a combined timeline of actions taken through the web and iOS apps (service changes, rebuilds, power) and the host's current console, SSH and RDP logins, with per-session logs, job output and shell commands including timestamps, execution time and exit status.
- **Services** — search and filter systemd units grouped by role with technology tags, start/stop/restart, enable/disable at boot, and read journal logs.
- **Resources** — live CPU, memory, disk and network I/O attribution for services, apps, agent sandboxes and individual processes, with time-series charts for the last hour.
- **Logs** — parsed system and service journals with severity filters, search, follow-tail, repeat collapsing and expandable metadata.
- **Themes** — desktop profile, GTK theme and wallpaper gallery with screenshots, details and one-click apply.
- **Storage** — ZFS pool usage and health, `zpool status`, datasets, filesystem usage, and a read-only file explorer that opens beside the list.
- **Tank file index** — a read-only Docker indexer scans every path on `/mnt/tank`, extracts text from documents/PDFs/Office/archives/images (OCR), builds local multilingual embeddings and exposes hybrid search plus an MCP server for LLMs. Grafana shows file, extraction, embedding and coverage progress by folder/extension, skip reasons and optimization signals; the Index Explorer compares UMAP/t-SNE/PCA projections, HDBSCAN clusters, ten aggregate visualisations (word cloud, 3D network, treemap, sunburst, heatmap, Sankey, radial bars, density map, bubbles, violins), chunk browsing and text/vector/hybrid retrieval, and Datasette offers generic SQL over a snapshot; the indexer cannot write to the pool.
- **OCR Lab** — a CPU-first benchmark for Tesseract, OCRia, MiniCPM-OCR and Jev on the same read-only pool, with layered references, quality/quantity metrics, combination strategies, a React dashboard, a forkable visual pipeline studio with simulations/tests, Docusaurus docs and a marketing site.
- **Host services** — Gitea runs as a native NixOS service (loopback SSH; HTTP on loopback and Tailscale with LAN firewalled); Verdaccio runs as a private npm registry in hardened Docker with HTTP on the Tailscale address for Tailscale/Coolify (LAN not exposed); Zot runs a private OCI container registry with Docker Hub/GHCR pull-through cache, built-image storage and BuildKit cache at `https://zot.intern.olimo.me/`; OpenCode server runs in hardened Docker with its API/web UI on the Tailscale address and a workspace under `/var/lib/opencode`; GlitchTip runs a Sentry-compatible error tracker in hardened Docker (web, PostgreSQL and Valkey) with Pocket ID OIDC login, HTTP on the Tailscale address, state under `/var/lib/glitchtip` and canonical HTTPS at `https://glitchtip.intern.olimo.me/`; Coolify runs in Docker with its dashboard on loopback, manages the host Docker daemon through a dedicated root SSH key, and receives Gitea push webhooks for deployments. See [`docs/gitea.md`](docs/gitea.md), [`docs/verdaccio.md`](docs/verdaccio.md), [`docs/container-registry.md`](docs/container-registry.md), [`docs/opencode.md`](docs/opencode.md), [`docs/glitchtip.md`](docs/glitchtip.md) and [`docs/coolify.md`](docs/coolify.md).
- **Mail relay** — an outbound-only Postfix relay on loopback, Docker subnets and the tailnet (`:587`) validates sender domains and forwards mail to `smtp.strato.de` with verified STARTTLS and SASL. The web console has a **Mail relay** dashboard with queue items, relayed/deferred/bounced/rejected events, analysis and downloadable reports; the Strato password stays in a host-local file, never in Git or the Nix store. See [`docs/mail-relay.md`](docs/mail-relay.md).
- **Single sign-on** — Pocket ID runs natively at `https://id.intern.olimo.me/` (clean HTTPS `:443` via Tailscale Serve/Caddy and host-local + Docker hairpin NAT) with passkey login. Gitea (`https://gitea.intern.olimo.me/`), Coolify, Grafana (`https://grafana.intern.olimo.me/`), Verdaccio and Zot use native OIDC; ingress scenarios, PKCE details, runbook and the diagram are in [`docs/sso.md`](docs/sso.md) and [`docs/sso-ingress-scenarios.svg`](docs/sso-ingress-scenarios.svg), with integration tests in [`scripts/sso-ingress-test.sh`](scripts/sso-ingress-test.sh).
- **System** — NixOS generations with package-level configuration diffs, `nixos-rebuild switch/boot/test` with live job output and cancellation, reboot, and shutdown.
- **Peripherals** — Logitech receiver details, paired devices, battery, signal strength, and firmware, read over HID++.
- **Agent sandboxes** — untrusted agents and their Docker containers run in KVM microVMs with a separate kernel and network namespace. The host can reach a sandbox; a sandbox cannot reach the host or another sandbox. Work is shared only through an exclusive workspace or explicit `--share` folders. The web console and iOS app can list, create, start, stop, remove and read logs from sandboxes.
- **Secure by default** — the server binds to `127.0.0.1`, authenticates every request with a 256-bit bearer token, and is exposed over Tailscale Serve with automatic HTTPS. No router ports are opened.
- **Tailscale or WireGuard** — the iPhone reaches the machine through the tailnet, or through the WireGuard VPN that already runs on your FRITZ!Box.

## Agent sandboxes

`mySandbox` runs untrusted agents and their Docker containers in KVM
microVMs. Each sandbox has its own kernel and its own network namespace:

```bash
cd ~/src/project
sudo agent-vm                        # interactive
sudo agent-vm --ephemeral -- pytest  # one-shot
sudo agent-vm --online -- npm ci     # internet, but not the host
sudo agent-vm --name web --detach --port 8080:8080 -- my-server
```

- The host can reach a sandbox: published ports and the guest IP work.
- A sandbox cannot reach the host, the LAN or another sandbox. New
  connections to any host address, including `127.0.0.1`, are dropped.
- The workspace is exclusive while a sandbox runs. `--share` adds explicit
  host folders; giving two sandboxes the same share is the only way for A and
  B to exchange files.
- `--online` is internet-only; `--lan` also allows private ranges, never the
  host.
- `--docker` starts `dockerd` inside the guest. Build the included image with
  `sudo ./sandbox/build-agent-image.sh`.

See [docs/sandbox.md](docs/sandbox.md) for the threat model, the operator
guide and troubleshooting, or [sandbox/README.md](sandbox/README.md) for the
design notes.

## Tank file index

`myTankIndex` runs a read-only index of `/mnt/tank` in Docker, next to
Prometheus, a provisioned Grafana and an MCP server. The metadata pass records
paths, sizes, ownership and timestamps. The AI pass extracts text from text,
code, PDF, Office, EPUB, email, archives, images (OCR), media metadata and
SQLite schemas, then builds local multilingual embeddings for hybrid search.
The bind mount is kernel-enforced read-only and the container has a read-only
root filesystem with every capability except read/search dropped.

```nix
myTankIndex = {
  enable = true;
  tankPath = "/mnt/tank";
  port = 3000;          # Grafana, loopback only
  mcpPort = 9109;       # MCP, loopback only
  scanInterval = "12h";
  aiExtract = true;
  aiEmbed = true;
  aiOcr = true;         # slowest phase; set false to finish text/docs sooner
  aiSensitiveFilter = true;
  aiMaxFileMB = 100;
  explorerEnable = true;   # projector, clusters, chunks, retrieval lab
  explorerPort = 3010;
  explorerSample = 12000;
  datasetteEnable = true;  # generic SQL browser over an index snapshot
  datasettePort = 3011;
  watchdogEnable = true;   # restart unhealthy/stuck stack services
  watchdogCooldown = 600;
};
```

After `sudo nixos-rebuild switch`, open <http://127.0.0.1:3000/>. The Grafana
admin password is generated once at
`/var/lib/projects/tank-index/secrets/grafana_admin_password`. The **Tank AI
index** dashboard shows extraction and embedding queues; the first pass over a
large pool can take hours or days. **Tank AI coverage** and **Tank AI SQL**
expose per-folder/extension/file-type coverage, pending files, skip reasons,
tuning candidates and hard-link signals.

LLM agents connect to the MCP server at `http://127.0.0.1:9109/mcp`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "tank-index": {
        "type": "remote",
        "url": "http://127.0.0.1:9109/mcp",
        "oauth": false,
        "codemode": false
      }
    }
  }
}
```

The tools are `tank_search`, `tank_read`, `tank_file_info`, `tank_list`,
`tank_status`, `tank_coverage`, `tank_coverage_files` and `tank_tuning`. From the Mac, forward the ports over SSH:

```bash
ssh -N -L 3000:127.0.0.1:3000 -L 3010:127.0.0.1:3010 \
  -L 3011:127.0.0.1:3011 -L 9109:127.0.0.1:9109 nixos@192.168.178.5
```

For visualisation, open <http://127.0.0.1:3010/> (**Index Explorer**) to compare
PCA/UMAP/t-SNE projections, HDBSCAN clusters, ten aggregate views (word cloud,
3D network, treemap, sunburst, heatmap, Sankey, radial bars, density map,
bubbles and violins), the complete-index chunk browser, BM25 vs vector vs
hybrid retrieval, and logged query traces. Open
<http://127.0.0.1:3011/> (**Datasette**) for generic SQL and canned queries over
a consistent snapshot. Both are loopback-only and run on the same read-only
index. See [docs/index-explorer.md](docs/index-explorer.md) for the roadmap,
view comparison and operations.

See [docs/tank-index.md](docs/tank-index.md) for extraction formats, metrics,
the internal API, MCP registration, tuning and troubleshooting.

## OCR Lab

`myOcrLab` runs a CPU-first OCR benchmark on the same read-only pool. It keeps
Tesseract as the baseline and adds opt-in adapters for OCRia-nano-1, OCRia-1
(4B, experimental), MiniCPM-OCR 1.0 and the MiniCPM-OCR Jev quality scorer. It
measures CER/WER, line and table F1, latency, pages/min, quality/s, failures and
a Pareto frontier, then compares `best-jev`, `consensus`, `cascade`,
`digital-first` and an oracle upper bound on the same pages. A visual pipeline
studio forks the DAG, simulates it on real pages and runs assertion-based tests.

The dashboard, Docusaurus documentation and marketing site share
`127.0.0.1:8790`; the app is on an internal Docker network and only a loopback
proxy publishes the port. `/mnt/tank` is mounted `:ro` and page renders live in a
separate volume.

```nix
myOcrLab = {
  enable = true;
  tankPath = "/mnt/tank";
  port = 8790;
  tesseractLangs = "eng+deu";
  minicpm = false;    # opt-in local Ollama/llama.cpp
  jev = false;
  ocria = false;      # 4B CPU inference is a batch job
  ocriaNano = false;  # HF bridge profile
};
```

Unlimited-OCR 2 is deliberately skipped: its upstream serving path needs CUDA
and a customized SGLang wheel, with no supported CPU backend. The lab documents
the decision instead of benchmarking a different implementation.

See [docs/ocr-lab.md](docs/ocr-lab.md), [`ocr-lab/README.md`](ocr-lab/README.md)
and the full site under [`ocr-lab/docs-site`](ocr-lab/docs-site).

## Harness

`myHarness` runs [Harness Open Source](https://github.com/harness/harness)
(formerly Gitness): code hosting, web UI and API, git-over-SSH, OCI registry
and CI pipelines. The server is `read_only`, drops all capabilities and only
sees its own data directory. Pipelines use a private **rootless** Docker daemon
instead of the host socket, so no pipeline can touch host images, the host
daemon or host paths.

```nix
myHarness = {
  enable = true;
  port = 3001;          # loopback web UI / API
  sshPort = 3022;       # loopback git-over-SSH
  pipelines.enable = true;  # private rootless daemon; false = no privileged helper
  # baseUrl = "https://nixos.<tailnet>.ts.net";
};
```

The first admin password is generated once at
`/var/lib/projects/harness/secrets/admin_password`. Data lives in
`/var/lib/projects/harness/data` (SQLite database, repositories, SSH key,
registry blobs); pipeline images live in the `harness-dind` volume. See
[docs/harness.md](docs/harness.md) for the isolation model, pipeline clone
routing, Tailscale access, backup and upgrade steps.

## Gitea

`myGitea` runs [Gitea](https://about.gitea.com/) as a native NixOS service on
the host (not in a VM). HTTP listens on `0.0.0.0:3002` so it is reachable on
the tailnet (`http://nixos.tail8e6471.ts.net:3002/`) and from Coolify's Docker
network; the firewall still blocks the LAN. Built-in SSH stays on
`127.0.0.1:2222`. Webhooks to loopback (Coolify) are explicitly allowed.

```nix
myGitea = {
  enable = true;
  port = 3002;          # web UI / API
  sshPort = 2222;       # git-over-SSH (loopback)
  bindAddress = "0.0.0.0";
};
```

Reach it through Tailscale or an SSH tunnel:

```bash
ssh -N -L 3002:127.0.0.1:3002 -L 2222:127.0.0.1:2222 nixos@192.168.178.5
```

The initial admin is `nixos`; its generated password is at
`/var/lib/gitea/secrets/admin_password`. State lives under `/var/lib/gitea`.
Gitea hosts 145 repositories migrated from GitHub plus the local
`bravecrumb-innovations-ug/demo-compose` repository; the `nixos` user and all
organisations have `.profile` READMEs with category-grouped repository tables.
The organization **Bravecrumb Innovations UG** (`bravecrumb-innovations-ug`)
also has a signed push webhook to Coolify and hosts `modular-ai-platform`,
which is deployed there through Coolify. The service overview at
<https://domains.intern.olimo.me/> has a switch between public/private → type
grouping (default) and type-only app-category areas (**DevOps**, **Product**,
**AI & Data**); the corresponding repositories
carry `type-devops`, `type-product` and `type-ai-data` Gitea topics (Gitea
rejects underscores in topic names, so `type-` is used instead of `type_`).
Additional repository-level types include `type-infrastructure` on both
`infrastructure` organisation repositories and `type-experiment` on
experimental/prototype repositories.
See [docs/gitea.md](docs/gitea.md#app-categories-and-repository-topics)
for login, profiles, categories, operations, backup and troubleshooting.

## Verdaccio

`myVerdaccio` runs [Verdaccio](https://verdaccio.org/) as a private npm
registry in hardened Docker on the host. HTTP is published on the Tailscale
address `100.86.218.104:4873` so Tailscale clients
(`https://verdaccio.intern.olimo.me/` via the `olimo-me` Caddy vhost, or the
raw backend `http://nixos.tail8e6471.ts.net:4873/`) and Coolify's Docker
network can reach it; Docker-published ports bypass the NixOS INPUT firewall,
so binding the Tailscale address (not `0.0.0.0`) keeps the LAN blocked.

```nix
myVerdaccio = {
  enable = true;
  port = 4873;                    # host port
  bindAddress = "100.86.218.104"; # Tailscale address; LAN not exposed
  openid = {
    enable = true;                # Pocket ID login via verdaccio-openid
    clientId = "<Pocket ID OIDC client ID>";
  };
};
```

The web UI and npm CLI sign in through Pocket ID (`admins` group required; the
OIDC client secret is root-only at
`/var/lib/verdaccio/secrets/oidc_client_secret`). The bootstrap local user
`admin` remains as break-glass; its generated password is at
`/var/lib/verdaccio/secrets/admin_password`. State lives under
`/var/lib/verdaccio` (packages, htpasswd, config, secrets, OIDC state).
Registration is disabled and only authenticated users may publish. Missing
packages are proxied and cached locally from npmjs.org.
`myNpmRegistry` (`npm-registry.nix`) configures local npm/yarn/pnpm/bun/corepack
builds on the NixOS host to use it, and Coolify applications get matching
build-time environment variables; the macOS workstation is configured with the
same registry URL. See [docs/verdaccio.md](docs/verdaccio.md) for build
configuration, npm usage, backup, upgrades and troubleshooting.

## Zot container registry and Docker cache

`myZot` (`zot.nix`) runs a private OCI registry and pull-through cache at
<https://zot.intern.olimo.me/> (Tailscale-only via `olimo-me`), caching
Docker Hub and GHCR images on demand, storing built `infrastructure/**` images,
and hosting BuildKit remote cache under `buildcache/**`. The Zot web UI signs
in through Pocket ID OIDC (`myZot.openid`, Pocket ID `admins` group), while
generated `admin`/`ci` htpasswd credentials remain for automation and
break-glass. State lives in `/var/lib/zot` with 20-tag/7-day cache retention;
the OIDC client secret is root-only at `/var/lib/zot/secrets/oidc_client_secret`.
`scripts/registry-publish-image.sh` builds/pushes images with registry cache,
`scripts/coolify-deploy-image.sh` updates image-based Coolify apps, and
`myDockerCache` (`docker-cache.nix`) runs a weekly safe prune of unused Docker
images and BuildKit cache. See
[docs/container-registry.md](docs/container-registry.md) for the research,
migration, rollback and operations runbook, including how Zot caches and how to
inspect OCI layers.

## Docker management UI (Portainer) evaluation

Portainer was evaluated for ad-hoc Docker container, image, volume and Compose
management but is intentionally **not adopted**: Coolify, declarative NixOS
service definitions and the NixOS Control dashboard already cover the host's
needs, while a root-equivalent Docker UI would add another control plane,
drift risk and security surface. See [docs/portainer.md](docs/portainer.md) for
the benefits, trade-offs, revisit criteria and guardrails if it is reconsidered.

## OpenCode server

`myOpencode` runs the [OpenCode](https://opencode.ai) server (`opencode serve`)
in hardened Docker on the host. HTTP and the web UI are published on the
Tailscale address `100.86.218.104:4096` so Tailscale clients can connect
directly (`http://nixos.tail8e6471.ts.net:4096/`); binding the Tailscale
address instead of `0.0.0.0` keeps the server off the LAN.

```nix
myOpencode = {
  enable = true;
  port = 4096;                      # host port
  bindAddress = "100.86.218.104";   # Tailscale address; LAN not exposed
  # workspaceDir = "/mnt/tank/projects";
};
```

The server uses HTTP Basic auth with username `opencode`; its generated
password is at `/var/lib/opencode/secrets/server_password`. State, config,
sessions and provider credentials live under `/var/lib/opencode/home`, the
default workspace is `/var/lib/opencode/workspace`, and optional provider keys
go in `/var/lib/opencode/env`. Connect a client with
`OPENCODE_PASSWORD=... opencode --server http://nixos.tail8e6471.ts.net:4096`.
See [docs/opencode.md](docs/opencode.md) for configuration, workspace layout,
backup, upgrades and troubleshooting.

## GlitchTip

`myGlitchtip` runs [GlitchTip](https://glitchtip.com/) (Sentry-compatible
error tracking) in hardened Docker on the host: a GlitchTip 7 web/task
container, PostgreSQL 18 and Valkey 9. HTTP is published on the Tailscale
address `100.86.218.104:8002` and the canonical HTTPS URL is
<https://glitchtip.intern.olimo.me/> through the `olimo-me` Caddy vhost;
binding the Tailscale address instead of `0.0.0.0` keeps it off the LAN.

```nix
myGlitchtip = {
  enable = true;
  port = 8002;
  bindAddress = "100.86.218.104";
  publicUrl = "https://glitchtip.intern.olimo.me";
  openid = {
    enable = true;
    clientId = "82b32d04-1840-400b-b939-dcee825e2757";
  };
};
```

The login page signs in through Pocket ID (`admins` group only, PKCE enabled).
The first Pocket ID login creates the first user and organization; later
registration is disabled. State, uploads, the generated `SECRET_KEY` and
PostgreSQL password, and the root-only Pocket ID client secret
(`secrets/oidc_client_secret`) live under `/var/lib/glitchtip` (`secrets/` is
root-only, and PostgreSQL/Valkey are on an internal compose network with no
published ports or egress). See [docs/glitchtip.md](docs/glitchtip.md) for
configuration, Sentry DSN usage, SSO, email, backup, upgrades and
troubleshooting.

## Coolify

`myCoolify` runs [Coolify](https://coolify.io/) on the host in Docker. Coolify
is a deployment platform and needs root access to the host Docker daemon, so
it intentionally differs from the isolated project stacks. Its dashboard/API
is loopback-only on `127.0.0.1:8001` (`8000` is already used on this host and
`8080` is used by Coolify's own proxy, which publishes 80/443/8080).

```nix
myCoolify = {
  enable = true;
  port = 8001;             # loopback dashboard / API
  realtimePort = 6001;
  terminalPort = 6002;
  version = "4.7.11";      # first-install image tag
};
```

Reach the dashboard through an SSH tunnel:

```bash
ssh -N -L 8001:127.0.0.1:8001 nixos@192.168.178.5
```

The initial login is `admin@nixos.local` (username `admin`); its generated
password is at `/data/coolify/root-password`. State lives under `/data/coolify`.
See [docs/coolify.md](docs/coolify.md) for how the stack is bootstrapped,
Coolify's root SSH access, backup, upgrades and troubleshooting.

## Desktop profiles

The host configuration now selects a desktop profile instead of hard-coding
XFCE. The original setup remains the default; switch by changing one value.

<p align="center">
  <img src="docs/screenshots/desktop-rice.png" width="49%" alt="Catppuccin i3 rice">
  <img src="docs/screenshots/desktop-rofi.png" width="49%" alt="Rofi launcher">
</p>
<p align="center"><em>The <code>rice</code> profile in the OrbStack VM: i3, polybar, picom, Rofi, xterm and Catppuccin Mocha.</em></p>

<p align="center">
  <img src="docs/screenshots/desktop-plasma.png" width="60%" alt="KDE Plasma 6 with the Catppuccin theme">
</p>
<p align="center"><em>The <code>plasma</code> profile: KDE Plasma 6 with the Catppuccin KDE theme and the same wallpaper.</em></p>

| Profile | What you get |
| --- | --- |
| `xfce` | The original XFCE desktop (default), now with the Catppuccin GTK theme, icons, cursor and fonts. |
| `rice` | A Catppuccin Mocha i3 rice: polybar, picom, Rofi, dunst, xterm, Thunar and Firefox. Works over VNC and xrdp. |
| `plasma` | KDE Plasma 6 with the Catppuccin KDE colour scheme, window decoration and SDDM login theme. Works over the VM's X11 VNC display too. |
| `hyprland` | Hyprland + waybar + mako + Rofi + hyprpaper/hypridle. Wayland only; xrdp is disabled for this profile. |
| `gnome` | GNOME Shell with the WhiteSur GNOME Shell theme, dash-to-dock and blur-my-shell for the macOS-style top bar. Uses GDM. |

The web console and iOS app include a **Themes** page with screenshots and
details for these profiles, the GTK theme family and the wallpapers. Applying a
theme writes `desktop/selected.nix` (with `lib.mkForce`) and runs
`nixos-rebuild switch` through the API; `allowRebuild` must be enabled. The
previous generation remains available for rollback. Selecting a GTK theme also
selects its matching wallpaper; a wallpaper can be pinned separately.

A theme rebuild restarts xrdp, which can leave the old RDP session orphaned on
its display. The Themes page has a **Reset RDP session** action and the server
runs the same reset automatically after a successful theme apply, so the next
connection starts on a clean display.

```nix
myDesktop = {
  enable = true;
  profile = "rice";          # xfce | rice | plasma | hyprland | gnome
  user = "nixos";
  flavour = "mocha";         # mocha | macchiato | frappe | latte
  accent = "blue";
  gtkTheme = "catppuccin";   # catppuccin | whitesur
  wallpaperPreset = "catppuccin"; # catppuccin | whitesur (defaults to gtkTheme)
};
```

Then rebuild:

```bash
sudo nixos-rebuild switch
```

### WhiteSur GTK theme

The GTK, icon and cursor theme is independent of the desktop profile. Set
`myDesktop.gtkTheme = "whitesur"` to use the macOS-like
[WhiteSur GTK theme](https://github.com/vinceliuice/WhiteSur-gtk-theme)
instead of Catppuccin:

```nix
myDesktop = {
  enable = true;
  profile = "rice";
  user = "nixos";
  gtkTheme = "whitesur";

  whiteSur = {
    variant = "dark";        # light | dark
    accent = "blue";         # default | blue | purple | pink | red | orange | yellow | green | grey
    icons = true;            # WhiteSur icon theme (Papirus-Dark if false)
    cursors = true;          # WhiteSur cursors (Catppuccin cursors if false)
    plank = true;            # WhiteSur Plank dock
  };
};
```

WhiteSur is installed from the `whitesur-gtk-theme`, `whitesur-icon-theme`
and `whitesur-cursors` nixpkgs packages. The Catppuccin SDDM and Qt/Kvantum
themes remain in place, so the login screen and Qt applications keep their
Catppuccin styling. Rebuild to switch; setting `gtkTheme = "catppuccin"` (the
default) restores the previous look. The WhiteSur wallpaper is selected
automatically with the GTK theme; set `wallpaperPreset = "catppuccin"` to keep
the aurora wallpaper instead.

`whiteSur.plank = true` installs Plank, autostarts it, and uses the WhiteSur
dock theme. Hide the lower XFCE panel yourself if you want Plank to be the only
dock.

### Dedicated Hyprland config

On real hardware, the repository includes a dedicated wrapper and switch
script, so you do not have to edit `configuration.nix` to try Hyprland:

```bash
./switch-hyprland.sh dry-build   # evaluate/build only
./switch-hyprland.sh switch      # make Hyprland the active session
```

`configuration-hyprland.nix` imports the normal configuration and only forces
`myDesktop.profile = "hyprland"`. The profile is Wayland-only and disables xrdp.
Revert with `sudo nixos-rebuild switch`.

The Hyprland session also starts `wayvnc` on `127.0.0.1:5900` so you can reach
it from another machine without opening a public port:

```bash
ssh -L 5900:127.0.0.1:5900 <user>@<host>
open vnc://127.0.0.1:5900
```

If the host has no monitor, a headless `HEADLESS-VNC` output is created
automatically. VNC is bound to loopback; use the SSH tunnel or Tailscale rather
than exposing port 5900.

The dedicated config also enables SDDM auto-login so the Hyprland session (and
`wayvnc`) starts without a physical login. Remove the
`services.displayManager.autoLogin` block from `configuration-hyprland.nix` if
you prefer to log in manually.

> OrbStack has no DRM device and cannot run a real Hyprland session; Hyprland's
> headless/nested backend fails without `/dev/dri`. Use the `rice` or `plasma`
> profile in the VM and Hyprland on the host.

### Dedicated GNOME config

For the actual macOS-style WhiteSur top bar, the repository also ships a GNOME
wrapper. GNOME Shell renders the WhiteSur shell theme, while `dash-to-dock` and
`blur-my-shell` provide the dock and blur:

```bash
./switch-gnome.sh dry-build   # evaluate/build only
./switch-gnome.sh switch      # replace XFCE with GNOME/GDM
```

`configuration-gnome.nix` imports the normal configuration and forces
`myDesktop.profile = "gnome"`. Revert with `sudo nixos-rebuild switch`.

The theme files are declarative: edit `desktop/rice/...`,
`desktop/hyprland/...` or `desktop/wallpaper.svg` and rebuild. Dotfiles are
linked from the Nix store into `~/.config`; they are read-only by design.

The rice starts picom's GLX backend (blur, rounded corners, shadows) when a
DRM device is present, and falls back to XRender in the GPU-less OrbStack VM.

Plasma and the rice use SDDM with the Catppuccin theme, XFCE keeps lightdm,
and GNOME uses GDM. `myDesktop.enableDisplayManager = false` is available for
machines that start a session themselves (the OrbStack VM does this).

### Rice keybindings

| Keys | Action |
| --- | --- |
| `Super+Return` / `Super+Shift+Return` | xterm / kitty |
| `Super+D` | Rofi application launcher |
| `Super+Tab` | Rofi window switcher |
| `Super+B` / `Super+E` | Firefox / Thunar |
| `Super+Q` | close window |
| `Super+1…0` / `Super+Shift+1…0` | switch / move workspace |
| `Super+R` | resize mode |
| `Super+Escape` | lock |
| `Super+Shift+X` | power menu |
| `Super+Shift+S` | screenshot |
| `Super+Shift+C` / `Super+Shift+R` | reload / restart i3 |

## Windows 11 slim image

The repository also ships a toolkit for building a lean, unattended Windows 11
ISO. It extracts the official ISO, selects an edition, injects
`autounattend.xml`, removes consumer apps and telemetry at first boot,
recompresses the WIM and repacks a bootable ISO with xorriso. The build runs in
Docker, so the host does not need wimlib, 7-Zip or xorriso:

```bash
cd windows
./build-win11-docker.sh --iso ~/Downloads/Win11.iso --profile lean --locale de-DE
```

On NixOS, `nix-shell` plus `./build-win11.sh` provides the same build natively.

Profiles: `safe` (media only), `lean` (consumer AppX and telemetry removed;
Store, Defender and Update stay) and `micro` (experimental; Store, Xbox,
OneDrive, search and SysMain removed).

The image can also register one or more Windows themes and apply the first one
at logon. Theme packs stay user-supplied; the catalog starts with niivu's
[Catppuccin for Windows 11](https://www.deviantart.com/niivu/art/Catppuccin-for-Windows-11-1076249390):

```bash
cd windows
./build-win11-docker.sh --iso ~/Downloads/Win11.iso --profile lean \
  --theme catppuccin-niivu --theme-dir ~/Downloads \
  --theme-default "Catppuccin Mocha"
```

See [`windows/themes/README.md`](windows/themes/README.md) for download steps,
multiple themes and the catalog format. The complete guide is available in
English and German:

- <https://403access.github.io/nixos/docs/guides/windows-11-slim-image>
- <https://403access.github.io/nixos/de/docs/guides/windows-11-slim-image>

For the installed VM — current CD layout, helper-CD mount/replace steps, RDP
and SSH — see [`docs/windows-vm.md`](docs/windows-vm.md). For the scheduled-task
inventory and safe-to-disable recommendations, see
[`docs/windows-scheduled-tasks.md`](docs/windows-scheduled-tasks.md).

See [`windows/README.md`](windows/README.md) for the short command reference and
[`PLAN-windows-11-slim-image.md`](PLAN-windows-11-slim-image.md) for the design
notes.

## Image Studio (MCP server + web builder)

`image-studio/` is a dependency-free Node app that exposes the Windows/NixOS
operations as an **MCP stdio server** and a **local web app** for building
custom NixOS and Windows 11 ISOs. It can also mount raw disks offline, edit
registry hives, run trim recipes, export/import image bundles, and run the test
suite.

```bash
cd image-studio
node bin/image-studio.js web        # http://127.0.0.1:8788
node src/mcp.js                     # MCP over stdio
npm test
```

See [`image-studio/README.md`](image-studio/README.md) for the tool list,
SSH/host setup, bundle format and NixOS module. The architecture and API summary
is in [`docs/image-studio.md`](docs/image-studio.md).

## Installation layouts

`install/install.sh` prepares a machine for one of three layouts:

| Mode | What you get |
| --- | --- |
| `nixos` | NixOS only. |
| `vm` | NixOS only, with Windows 11 running in libvirt/QEMU. |
| `dual` | NixOS and Windows 11 on the same disk, selected from systemd-boot. |

The script runs from the NixOS installer ISO, defaults to a dry run, and only
writes with `--apply`:

```bash
git clone https://github.com/403access/nixos
cd nixos

# Dry run: show the layout, change nothing
sudo ./install/install.sh --mode nixos --disk /dev/nvme0n1

# NixOS only
sudo ./install/install.sh --mode nixos --disk /dev/nvme0n1 --apply

# NixOS + Windows 11 VM
sudo ./install/install.sh --mode vm --disk /dev/nvme0n1 \
  --windows-iso ~/Downloads/Win11.iso --apply

# Dual boot (Windows already installed)
sudo ./install/install.sh --mode dual --disk /dev/nvme0n1 \
  --dual-order windows-first --apply

# Dual boot (NixOS first, install Windows into the prepared partition later)
sudo ./install/install.sh --mode dual --disk /dev/nvme0n1 \
  --dual-order nixos-first --apply
```

The installer also asks how to provide the Windows ISO build toolchain. Choose
native packages on the host (the default), Docker, both, or neither with
`--windows-toolchain native|docker|both|none`. Native installs `wimlib`, 7-Zip,
`xorriso`, `ntfs-3g`, `chntpw`, `hivex`, `python3` and a `windows-build`
wrapper; Docker enables the Docker service and adds your user to the `docker`
group.

The installer writes `myInstall.mode` to `installation-mode.nix`; the `install`
NixOS module then enables libvirt, a virtual TPM and `windows-vm-create` for VM
mode, or the Windows boot entry and local-time RTC handling for dual boot. The
full walkthrough, partition tables, BitLocker/Fast Startup notes and recovery
steps are in [`install/README.md`](install/README.md).

## Architecture

```text
┌─────────────┐      HTTPS (Tailscale)      ┌──────────────────────────┐
│  iPhone app │ ──────────────────────────► │  tailscale serve :443    │
└─────────────┘                             └────────────┬─────────────┘
                                                         │ HTTP localhost
                                                         ▼
                                            ┌──────────────────────────┐
                                            │ nixos-control (Rust)     │
                                            │ 127.0.0.1:8787           │
                                            └────────────┬─────────────┘
                                                         │
                                      systemd · journalctl · zfs · nixos-rebuild
                                                         ▼
                                            ┌──────────────────────────┐
                                            │        NixOS host        │
                                            └──────────────────────────┘
```

## Repository layout

```text
configuration.nix          Existing NixOS config (now imports the module)
installation-mode.nix      Layout chosen by install/install.sh (nixos|vm|dual)
install/                   Interactive installer and layout module
nixos-control.nix          NixOS module: packages and runs the server
nixos-control-web.nix      Systemd web dashboard on port 3050
desktop/                   Desktop profile selector, Catppuccin themes, wallpaper
sandbox/                   Agent sandbox: KVM microVMs and per-sandbox networks
sandbox/agent-base/        Docker-capable agent image (Containerfile)
sandbox/agents/opencode/   OpenCode + git + Mailr project profile
services/                  Isolated Docker project services (project-up/down)
services/templates/tank-index/  Read-only tank index, Prometheus, Grafana, MCP
services/templates/tank-index/explorer/   Projections, chunks, retrieval lab, traces
services/templates/tank-index/datasette/  Generic SQL browser over a snapshot
tank-index.nix             NixOS module: deploy the tank index stack at boot
docs/index-explorer.md     Visualisation lab: views, build, roadmap, limitations
services/templates/harness/  Harness (gitness) server + private rootless pipeline daemon
harness.nix                NixOS module: deploy Harness on 127.0.0.1:3001
docs/harness.md            Harness: endpoints, isolation model, pipelines, backup
gitea.nix                  NixOS module: native Gitea (HTTP tailnet/Coolify, git SSH 2222)
docs/gitea.md              Gitea: login, endpoints, repositories/profiles, operations, backup
services/templates/verdaccio/  Verdaccio hardened npm registry compose file
verdaccio.nix              NixOS module: Verdaccio npm registry (HTTP tailnet/Coolify), state /var/lib/verdaccio
npm-registry.nix           Route local npm/yarn/pnpm/bun/corepack builds through Verdaccio
docs/verdaccio.md          Verdaccio: npm registry, build clients/cache, admin login, state, backup, upgrades
services/templates/zot/    Zot hardened OCI registry/cache compose template
zot.nix                    NixOS module: Zot registry, image store, pull-through cache, BuildKit cache
docker-cache.nix           NixOS module: weekly safe Docker image/BuildKit cache maintenance timer
scripts/registry-publish-image.sh  Build/push app images to Zot with BuildKit registry cache
scripts/coolify-deploy-image.sh    Update image-based Coolify app tag and trigger deploy
scripts/docker-cache-maintenance.sh  Safe Docker image/BuildKit cache prune (dry-run default)
scripts/registry-smoke-test.sh      Zot/Caddy registry smoke test (host + tailnet peer modes)
docs/container-registry.md  Zot OCI registry, pull-through cache, built images, BuildKit cache, layer inspection, Docker hygiene
docs/portainer.md          Portainer evaluation: benefits, trade-offs, decision (not adopted)
services/templates/opencode/  OpenCode server hardened compose file
opencode.nix               NixOS module: OpenCode server (HTTP tailnet), state /var/lib/opencode
docs/opencode.md           OpenCode server: auth, workspace, provider keys, state, backup, upgrades
services/templates/glitchtip/  GlitchTip hardened compose file (web + PostgreSQL + Valkey)
glitchtip.nix              NixOS module: GlitchTip error tracking (HTTP tailnet), state /var/lib/glitchtip
docs/glitchtip.md          GlitchTip: endpoints, config, first login, state, backup, upgrades
pocket-id.nix              NixOS module: Pocket ID OIDC identity provider (SSO)
docs/mail-relay.md         Outbound SMTP relay to Strato, secrets and operations
docs/sso.md                Single sign-on design, live ingress/PKCE runbook, rollout phases and tests
docs/sso-ingress-scenarios.svg  Diagram of the 443/8443 ingress scenarios
scripts/sso-ingress-test.sh    SSO ingress integration tests (host + tailnet peer modes)
.github/workflows/sso.yml      CI: shell syntax, script arguments, SVG and docs checks
gitea-coolify-bridge.nix  NixOS module: sync Coolify deployments, URLs and PR previews into Gitea
docs/gitea-coolify-bridge.md  Gitea/Coolify statuses, preview routing and bridge operations
services/templates/coolify/  Coolify compose templates and upstream upgrade scripts
coolify.nix                NixOS module: Coolify on 127.0.0.1:8001, bootstrapped in /data/coolify
scripts/coolify-start.sh   Coolify state/env bootstrap and compose startup
scripts/coolify-stop.sh    Coolify compose shutdown
docs/coolify.md            Coolify: endpoints, root SSH model, backup, upgrades
ocr-lab/                   CPU-first OCR benchmark: Bun API, React UI, docs, site
ocr-lab.nix                NixOS module: deploy OCR Lab on 127.0.0.1:8790
docs/ocr-lab.md            OCR Lab: setup, engine matrix, read-only guarantee
SECURITY.md                Known exposures and accepted risks
docs/sandbox.md            Sandbox operator guide: network model, verify, limits
docs/tank-index.md         Tank index: extraction, embeddings, MCP, Grafana
docs/backup.md             Snapshot and offsite backup status for tank
docs/apple-keyboard.md     Apple keyboard: Bluetooth pairing, RDP and InputLeap bridges
docs/peripherals.md        Logitech receiver, HID++ probe, API and UIs
docs/image-studio.md       MCP server + web image builder architecture and API
image-studio/README.md     NixOS/Windows image builder, MCP tools and bundles
docs/windows-vm.md         Windows guest: install record, helper CD, RDP/SSH
docs/windows-scheduled-tasks.md  Task inventory and safe-to-disable analysis
docs/windows-memory-analysis.md  Live process inventory and RAM reduction plan
docs/windows-vm-inventory-commands.md  Host→guest process/service/app inventory commands
docs/windows-ai-removal.md  Microsoft AI services, apps, tasks and policies removed
docs/windows-edge-removal.md  Edge uninstall, profile backup and WebView2 note
docs/windows-store-removal.md  Microsoft Store removal, winget retention and rollback
docs/windows-recovery-removal.md  WinRE/recovery-partition removal and redeploy path
scripts/sandbox-smoke-test.sh  Agent microVM + Docker service verification
scripts/vm-stats.sh        Host + guest resource summary (read-only)
scripts/zfs-audit.sh       Read-only ZFS/NixOS audit
server/                    Rust API server (Cargo crate)
archive/server-go/         Original Go implementation, kept for reference
ios/                       SwiftUI app and XcodeGen project
peripherals-ui/            Bun + React receiver dashboard
windows/                   Windows 11 ISO build toolkit (Docker or Nix shell)
website/                   Marketing site and documentation (Docusaurus, en/de)
docs/screenshots/          App screenshots
```

## Website and documentation

The marketing site lives at `/` and the documentation at `/docs`. Both are
built from `website/` with [Docusaurus](https://docusaurus.io/). The new Windows
image guide is also available at `/de/docs/...`; the locale switcher is in the
navbar.

Live site: <https://403access.github.io/nixos/>

Every push to `main` triggers the **Deploy website** workflow
(`.github/workflows/deploy-website.yml`), which builds the site and publishes it
to GitHub Pages. To enable it the first time, set **Settings → Pages → Build and
deployment → Source** to **GitHub Actions**.

Run the site locally:

```bash
cd website
npm install
npm run start    # http://localhost:3000/nixos/
npm run build    # production output in website/build
```

## Deploy the server

The server is a Rust program packaged with `rustPlatform.buildRustPackage`, so there is nothing to install manually on the NixOS machine.

1. Put this repository at `/etc/nixos` (or copy `configuration.nix`, `nixos-control.nix`, and the `server/` directory there). The existing config already contains:

   ```nix
   imports = [
     ./hardware-configuration.nix
     ./nixos-control.nix
   ];

   services.nixos-control.enable = true;

   services.tailscale.enable = true;
   networking.firewall.trustedInterfaces = [ "tailscale0" ];
   ```

2. Rebuild:

   ```bash
   sudo nixos-rebuild switch
   ```

   The first start generates `/var/lib/nixos-control/token`.

3. Set up Tailscale:

   ```bash
   sudo tailscale up
   ```

   In the [Tailscale admin console](https://login.tailscale.com/admin/dns):
   - Enable **MagicDNS**.
   - Enable **HTTPS Certificates**.

   Then start the Serve unit (it may already be running and retrying):

   ```bash
   sudo systemctl restart nixos-control-tailscale-serve
   sudo systemctl status nixos-control nixos-control-tailscale-serve
   sudo tailscale serve status
   ```

   The Serve unit runs:

   ```bash
   tailscale serve --bg --https=443 http://127.0.0.1:8787
   ```

4. Read the API token:

   ```bash
   sudo nixos-control-token
   # or: sudo cat /var/lib/nixos-control/token
   ```

5. Verify the API:

   ```bash
   TOKEN=$(sudo nixos-control-token)
   curl -s -H "Authorization: Bearer $TOKEN" \
     "https://<machine>.<tailnet>.ts.net/api/health"
   ```

   Use the machine name shown by `tailscale status` and your tailnet's
   `ts.net` domain.

   You should see `{"ok":true,"version":"0.1.0",...}`.

   > **Using FRITZ!Box WireGuard instead?** Skip the Tailscale steps and follow
   > the [WireGuard section](#wireguard-and-lan-access) below.

   > `nixos-control` deliberately does not restart itself during
   > `nixos-rebuild` (so an in-flight rebuild cannot kill its own process).
   > After changing the server or this module, run
   > `sudo systemctl restart nixos-control` manually.

## Build the iOS app

Requirements: Xcode 26 or newer, [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`), and iOS 17+.

```bash
cd ios
xcodegen generate
open NixOSControl.xcodeproj
```

In Xcode:

1. Select the **NixOSControl** target → **Signing & Capabilities**.
2. Choose your personal team. Change the bundle identifier if Xcode asks.
3. Connect your iPhone, select it as the run destination, and press **Run**.
4. On the phone, trust the developer certificate if prompted: **Settings → General → VPN & Device Management**.

> The AppIcon asset is intentionally empty. Add a 1024×1024 PNG to
> `ios/NixOSControl/Resources/Assets.xcassets/AppIcon.appiconset` if you want a
> custom home-screen icon.

On first launch, choose a connection method and enter:

- **Server URL**: `https://<machine>.<tailnet>.ts.net` for Tailscale, or `http://<LAN-IP>:8787` over WireGuard (no trailing slash)
- **API token**: the value from `sudo nixos-control-token`

Tap **Save & Connect**.

> The app stores the token in the iOS Keychain. The URL and connection method are stored in `UserDefaults`. Bare IP addresses, single-label hostnames, `.local` names and `.fritz.box` hostnames default to `http://`.

The app also has a **Peripherals** screen (**Dashboard → Peripherals** or **System → Peripherals**) for the Logitech receiver. It is read-only; see [`docs/peripherals.md`](docs/peripherals.md).

For LAN access without Tailscale, use `http://<LAN-IP>:3050` while the web dashboard from `peripherals-ui/` is running; it proxies `/api` to the loopback API. A `.local` name such as `http://my-mac.local:3050` also works and survives DHCP address changes.

### WireGuard and LAN access

The module already supports an existing FRITZ!Box WireGuard VPN; no WireGuard configuration is needed on the NixOS host. Set:

```nix
services.nixos-control = {
  address = "0.0.0.0";
  openFirewall = true;
  tailscaleServe.enable = false;
};
```

Rebuild and restart the server so the listen address changes:

```bash
sudo nixos-rebuild switch
sudo systemctl restart nixos-control
```

Then connect to `http://<LAN-IP>:8787` with the WireGuard tunnel active. The app exposes both **Tailscale** and **WireGuard** presets in setup and Settings. WireGuard encrypts the phone-to-router leg; direct LAN access is unencrypted, so use it only on a trusted network. The app allows plain HTTP (`NSAllowsArbitraryLoads`) to support this; Tailscale HTTPS remains the recommended path when away from home without a VPN.

See the [FRITZ!Box WireGuard guide](website/docs/guides/fritzbox-wireguard.md) for the router steps.

## Configuration options

| Option | Default | Description |
| --- | --- | --- |
| `services.nixos-control.enable` | `false` | Enable the API server |
| `address` | `127.0.0.1` | Listen address |
| `port` | `8787` | Listen port |
| `openFirewall` | `false` | Open the port in the firewall on all interfaces |
| `tokenFile` | `/var/lib/nixos-control/token` | Bearer-token file, generated if missing |
| `flake` | `null` | When set, rebuilds use `--flake <value>` |
| `allowRebuild` | `true` | Allow `nixos-rebuild` actions |
| `allowPower` | `true` | Allow reboot/shutdown |
| `commandLog.enable` | `true` | Record shell commands with timing and exit status for Sessions |
| `tailscaleServe.enable` | `true` | Expose the API via Tailscale Serve |
| `tailscaleServe.httpsPort` | `443` | HTTPS port used by Tailscale Serve |

### Flakes

The current `configuration.nix` is channel-based, so the default `nixos-rebuild switch` is used. If you migrate to flakes, set the flake reference:

```nix
services.nixos-control.flake = "/etc/nixos#nixos";
```

With a git-backed flake, make sure `server/` and `nixos-control.nix` are tracked (`git add`), otherwise Nix will not see them.

### Read-only mode

If you only want monitoring:

```nix
services.nixos-control = {
  enable = true;
  allowRebuild = false;
  allowPower = false;
};
```

The app reads these capabilities from `/api/status` and hides the corresponding actions.

## API

Every route requires:

```http
Authorization: Bearer <token>
```

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Version and hostname |
| `GET` | `/api/status` | Full system snapshot |
| `GET` | `/api/status/history?minutes=60` | In-memory status history for charts |
| `GET` | `/api/resources` | CPU, memory, disk and network I/O per service, app and process |
| `GET` | `/api/resources/history?kind=services&minutes=15&metric=cpu` | Per-entity time series (`services`, `apps`, `sandboxes`) |
| `GET` | `/api/themes` | Desktop theme catalog and current selection |
| `POST` | `/api/themes/apply` | Apply a profile, GTK theme or wallpaper (starts a rebuild) |
| `POST` | `/api/rdp/reset` | Reset stale xrdp sessions |
| `GET` | `/api/peripherals` | Logitech receiver and paired devices (read-only) |
| `GET` | `/api/sessions?limit=50` | App action sessions and host logins |
| `GET` | `/api/sessions/{id}?lines=300` | Session actions, logs and shell history |
| `GET` | `/api/sandboxes` | Sandbox inventory, status, ports and shares |
| `POST` | `/api/sandboxes` | Create and start a sandbox (returns a job) |
| `GET` | `/api/sandboxes/{name}/logs?lines=200` | Sandbox runtime log |
| `POST` | `/api/sandboxes/{name}/{action}` | `start`, `stop`, `restart` or `remove` |
| `GET` | `/api/services` | systemd service units |
| `POST` | `/api/services/{unit}/{action}` | `start`, `stop`, `restart`, `reload`, `enable`, `disable`, `reset-failed`, … |
| `GET` | `/api/services/{unit}/logs?lines=200` | Service journal |
| `GET` | `/api/network` | Interfaces, routes, DNS, VPN and sandbox links |
| `GET` | `/api/storage` | Pools, datasets, filesystems |
| `GET` | `/api/storage/files` | Read-only directory listing and search |
| `GET` | `/api/storage/pools/{name}` | `zpool status` output |
| `GET` | `/api/system/generations` | NixOS generations |
| `GET` | `/api/system/generations/diff?from=91&to=93` | Package-level diff between two generations |
| `POST` | `/api/system/rebuild` | `{"action":"switch"\|"boot"\|"test"\|"dry-activate"\|"dry-build"}` |
| `GET` | `/api/jobs/{id}` | Rebuild job status/output |
| `POST` | `/api/jobs/{id}/cancel` | Cancel a rebuild |
| `POST` | `/api/system/power` | `{"action":"reboot"\|"shutdown"\|"poweroff"}` |
| `GET` | `/api/logs?lines=300` | System journal |

`GET /api/peripherals` is read-only. It and `/api/health` allow CORS so the
standalone `peripherals-ui` dashboard can read them; the other routes remain
same-origin. See [`docs/peripherals.md`](docs/peripherals.md).

Mutating API requests (service actions, rebuilds, power and job cancellation)
are written to `/var/lib/nixos-control/activity.jsonl` and grouped into
sessions per client. Host sessions come from `loginctl`, with the session
journal attached. Interactive bash and zsh commands are recorded in
`~/.local/state/nixos-control/commands.jsonl` with start time, duration, exit
status, TTY and working directory, so the Sessions view can show execution time
and whether each command succeeded. Older commands fall back to shell history.
Open **Sessions** in either app to browse them.

### Sandboxes

`mySandbox.enable = true` also exposes the sandbox inventory when
`nixos-control` is enabled. Create one with:

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "agent-task",
    "image": "docker.io/library/alpine:latest",
    "workspace": "agent-task",
    "cpus": 2,
    "memory": 1024,
    "online": false,
    "command": ["/bin/sh", "-c", "sleep 3600"]
  }' \
  http://127.0.0.1:8787/api/sandboxes
```

The response is a job; poll `GET /api/jobs/{id}` until it finishes, then use
`GET /api/sandboxes`. The workspace is created below the `mySandbox`
workspace root. Shared folders in API create requests must already exist below
the configured share root. `POST /api/sandboxes/{name}/start` re-runs the
original command, `stop` keeps the VM and workspace, and `remove` deletes the
VM but leaves the workspace.

### Rotate the token

```bash
sudo systemctl stop nixos-control
sudo rm /var/lib/nixos-control/token
sudo systemctl start nixos-control
sudo nixos-control-token
```

Update the token in the app afterwards.

## Security notes

- The server **never listens on a public interface** by default. Tailscale Serve terminates TLS and forwards to `127.0.0.1:8787`.
- In WireGuard/LAN mode the server listens on `0.0.0.0:8787` behind the firewall. Do not forward that port from the internet; the FRITZ!Box VPN is the only outside path. `openFirewall` opens the port on all interfaces, so bind to a LAN address and scope the rule per interface if the host has a public IPv6 address or joins untrusted networks.
- The token is 32 random bytes (hex-encoded), compared in constant time, with a small delay on failures.
- `/api/health` and `/api/peripherals` are CORS-readable; the bearer token is still required. The optional web dashboard stores the token in `localStorage`, so use a trusted browser profile.
- The unit runs as root because it talks to systemd, reads the journal, manages ZFS, and invokes `nixos-rebuild`. It is token-protected; **a leaked token is effectively root access to the machine**.
- Restrict access with Tailscale ACLs so only your phone can reach this machine on port 443.
- Keep `allowRebuild`/`allowPower` disabled if you do not need them.
- The shell audit log (`commandLog.enable`, enabled by default) stores interactive bash/zsh commands, working directories, exit statuses and timings in each user's `~/.local/state/nixos-control/commands.jsonl` (mode 0600). The root API service reads it for the Sessions view; disable it if you do not want that history exposed to the bearer token.
- Keep ZFS snapshots/backups before using `switch`; use the `test` action to validate a configuration first.
- Do not expose port `8787` to the internet. If you use the LAN mode, keep it behind the firewall and on a trusted network.
- Agent sandboxes are KVM microVMs, not confidential VMs, and the host can reach them by design. Keep the workspace read-write only for projects you can afford to lose, and read [`docs/sandbox.md`](docs/sandbox.md) before using `--lan` or `--publish`.
- The sandbox API can create VMs and run arbitrary commands inside them. The bearer token is therefore root-equivalent here too. API-created workspaces are restricted to the `mySandbox` workspace root and shares to the share root; the CLI remains the way to expose other directories.

## Development

### Server

```bash
cd server
cargo test
cargo run -- \
  --listen 127.0.0.1:8787 \
  --token-file /tmp/nixos-control-token \
  --allow-rebuild=false \
  --allow-power=false
```

The server is a Rust crate with a locked dependency set (`Cargo.lock`). It is built by NixOS with `buildRustPackage`. The original Go implementation is kept under `archive/server-go/` as a reference and still passes `go test ./...`.

Running it on macOS is enough for API and app work, but `/proc`, `systemctl`, `journalctl`, and `zpool` are Linux-only, so the dashboard and system endpoints stay empty.

The same crate builds the read-only receiver probe:

```bash
cargo run --bin hidpp-probe
```

It needs Linux `/dev/hidraw*` access; on macOS it reports that no receiver is found.

### Peripherals UI

```bash
cd peripherals-ui
bun install
API_TARGET=http://127.0.0.1:8787 bun run dev
```

Open <http://localhost:5173> and paste the API token in Settings. See
[`docs/peripherals.md`](docs/peripherals.md) for the endpoint, deployment and
troubleshooting.

### Local NixOS VM

The module needs a real NixOS userspace. With [OrbStack](https://orbstack.dev):

```bash
./vm/vm.sh up
```

This creates a `control-test` NixOS machine (if needed), copies the module, server and desktop profiles into it, and runs `nixos-rebuild switch`. You get:

- the API at `http://control-test.orb.local:8787`
- the selected desktop profile over VNC at `vnc://control-test.orb.local:5901` (VNC password `nixos`; the `vnc` Linux user is `vnc` / `nixos` for lock screens); the VM defaults to the `rice` profile
- the real systemd unit, token generation, `/proc`, `systemctl`, and `journalctl`

Switch desktop profiles in the VM without recreating it:

```bash
./vm/vm.sh desktop rice      # default: Catppuccin i3
./vm/vm.sh desktop plasma    # KDE Plasma 6
./vm/vm.sh desktop xfce      # original XFCE
```

Hyprland is Wayland-only and cannot be shown on the VM's X11 VNC display;
test it on real hardware.

Day-to-day helpers:

```bash
./vm/vm.sh status          # machine, desktop profile, units, API health, URLs
./vm/vm.sh ios services    # build/install/launch the app against the VM
./vm/vm.sh vnc             # open the desktop
./vm/vm.sh stop            # pause; `start` resumes, `delete` destroys
```

Point the iOS app at it manually with the debug environment variables below (`NIXOS_CONTROL_SERVER=http://control-test.orb.local:8787`). See [vm/README.md](vm/README.md) for details, limitations (no ZFS, no Tailscale, OrbStack kernel), and teardown.

### iOS

```bash
cd ios
xcodegen generate
xcodebuild -project NixOSControl.xcodeproj \
  -scheme NixOSControl \
  -sdk iphonesimulator \
  -destination 'platform=iOS Simulator,name=iPhone 17' \
  CODE_SIGNING_ALLOWED=NO build
```

In `DEBUG` builds, these environment variables can point the app at a local fixture server:

- `NIXOS_CONTROL_SERVER`
- `NIXOS_CONTROL_TOKEN`
- `NIXOS_CONTROL_TAB` (`dashboard`, `sessions`, `services`, `sandboxes`, `more`, `network`, `storage`, `system`, `settings`)

They are ignored in release builds.

## Troubleshooting

**`401 unauthorized`**
: The token does not match. Read it again with `sudo nixos-control-token`, then save it in Settings.

**Tailscale Serve fails**
: HTTPS certificates or MagicDNS are not enabled for the tailnet, or `tailscale up` has not completed. Check `journalctl -u nixos-control-tailscale-serve -e` and `tailscale serve status`, then restart the unit.

**App cannot connect**
: Confirm the app's connection method. For Tailscale, check that it is connected on the phone and the machine, and use the MagicDNS HTTPS name. For WireGuard, turn on the tunnel, use `http://<LAN-IP>:8787`, and confirm the server listens on `0.0.0.0:8787` (`ss -ltnp | grep 8787`).

**WireGuard connection fails**
: Check the FRITZ!Box WireGuard connection, the server's listen address, `openFirewall`, and `journalctl -u nixos-control -e`. A `401` means the network path works and only the token is wrong.

**Rebuild fails**
: The job output is shown in the System tab. For channel-based systems, `NIX_PATH` is passed through from `config.nix.nixPath`; for flakes, set `services.nixos-control.flake`.

**No ZFS data**
: Confirm `zpool`/`zfs` are on the system path and the pool is imported (`zpool status`).

**Logs are empty**
: The server reads the journal as root; check `journalctl -u nixos-control -e` for server-side errors.

**Monitor stays black after plugging it in**
: The kernel sees the monitor (`/sys/class/drm/card*-*/status` says `connected`), but an X server that lightdm/SDDM started before the monitor was attached leaves the output `enabled=disabled` with DPMS off, so nothing is sent to the screen. The `myDesktop` module installs a `desktop-xrandr-hotplug` udev/systemd hook that enables the connected outputs on a DRM hotplug whenever X has no active output at all, so an existing multi-monitor layout is left alone. To fix a running system before that rebuild, run as root on the console display:

```bash
# lightdm (xfce, gnome)
sudo env DISPLAY=:0 XAUTHORITY=/var/run/lightdm/root/:0 \
  xrandr --output HDMI-2 --auto --primary

# SDDM (rice, plasma)
sudo env DISPLAY=:0 XAUTHORITY="$(echo /run/sddm/xauth_*)" \
  xrandr --output HDMI-2 --auto --primary
```

Use the connector name from `xrandr --query` (`HDMI-2`, `DP-1`, …). `journalctl -u desktop-xrandr-hotplug` shows the automatic runs.

**The xrdp desktop never appears on the monitor**
: `xrdp` starts its own X display (usually `:10`) for each remote login. That display is not mirrored to the local console (`:0`): the monitor shows the display-manager greeter, or a separate local session after you log in there. Use the RDP client to see the remote session; the monitor is the machine's own console.

**Service status**
: `systemctl status nixos-control nixos-control-tailscale-serve`

## Limitations / next steps

- Logs and status are polled, not streamed.
- Rebuild jobs are kept in memory and are lost if the server restarts.
- Single-host only.
- No Docker/container management in the API yet; sandboxes are managed with `agent-vm` on the host. The server is structured so new endpoints can be added easily.
- Token rotation is manual.
- No push notifications for failed units or completed rebuilds.
