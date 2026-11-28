# Harness Open Source (gitness)

`myHarness` runs [Harness Open Source](https://github.com/harness/harness)
(formerly Drone/Gitness) in Docker: web UI and REST API, git-over-SSH, the OCI
registry and CI pipelines. It is deployed from
`services/templates/harness/compose.yaml` to `/var/lib/projects/harness` by the
`harness.nix` module.

## Endpoints

| Service | Address |
| --- | --- |
| Web UI / API | <http://127.0.0.1:3001> |
| Git over SSH | `ssh://git@127.0.0.1:3022/<space>/<repo>.git` |
| Registry | same host, `/v2/` and `/registry/` paths on `:3001` |

Both ports are loopback-only. Nothing is opened in `networking.firewall`.

## First login

The bootstrap admin is created on the first start with a generated password:

```bash
sudo cat /var/lib/projects/harness/secrets/admin_password
```

Log in as `admin` with that password and change it in the UI. The password is
only used to create the account; changing it in Harness is not overwritten on
restart. User signup and public resource creation are disabled.

## Isolation model

```text
host docker daemon ──x── (no socket mounted)
        │
        └── compose network 172.31.240.0/24
              ├── harness   (read-only rootfs, cap_drop ALL,
              │              no-new-privileges, no host paths)
              │      ├── /data            → /var/lib/projects/harness/data
              │      └── dind:2375        → private pipeline daemon
              └── dind       (rootless dockerd, UID 1000 in a user namespace)
                     └── pipeline containers (nested inside that namespace)
```

- Harness itself cannot see `/var/run/docker.sock`, host images, host block
  devices, `/mnt/tank` or any other host path. Only `data/` is writable.
- Pipelines run on a dedicated `docker:29-dind-rootless` sidecar. Pipeline
  images and workspaces live in the `harness-dind` Docker volume, not in the
  host daemon's image store, so the host `docker images` never shows them.
- The dind helper is `privileged: true` because rootlesskit needs
  `/dev/fuse`, subuid mapping and slirp4netns. Dockerd and every pipeline
  container run as UID 1000 inside a user namespace; a pipeline `privileged:
  true` step only gets privileges inside that namespace, not on the host.
- The Harness container is `read_only`, drops all capabilities and sets
  `no-new-privileges`. The generated SQLite database, repositories, SSH host
  key and registry blobs live in `data/`.

The dind helper is the only privileged container in this repository. It is a
runtime helper, not a general-purpose privileged service. If you do not need
CI, set `myHarness.pipelines.enable = false`; the helper is then not started at
all.

### Limits

- Nested containers share the host kernel. The user namespace prevents normal
  container escapes and host-root access, but a kernel vulnerability or a
  deliberate resource exhaustion attack (CPU, RAM, disk in the dind volume)
  still affects the host. Run untrusted code in `mySandbox` (KVM microVMs)
  instead.
- Pipelines can pull any image their YAML asks for. Use trusted registries and
  review pipeline files like code.
- Ports published by pipeline containers stay inside the private daemon; they
  are not forwarded to the host. Pipeline steps should talk to each other on
  their Docker network.
- Gitspaces are disabled. They would publish random ports on the private
  daemon and need extra routing; pipelines do not.

## Operations

```bash
sudo systemctl status harness
sudo systemctl restart harness
docker ps --filter name=harness
docker logs -f harness-harness-1
docker logs -f harness-dind-1
```

The compose project lives at `/var/lib/projects/harness`:

```bash
cd /var/lib/projects/harness
sudo docker compose --profile pipelines ps
sudo docker compose --profile pipelines logs -f
```

Rebuilds re-deploy `compose.yaml` from this repository and keep `data/` and
`secrets/`. To wipe all Harness state (including the admin password):

```bash
sudo systemctl stop harness
sudo rm -rf /var/lib/projects/harness/data /var/lib/projects/harness/secrets
sudo docker volume rm harness_harness-dind
sudo systemctl start harness
```

## Pipelines

Pipelines clone the repository over the compose network at
`http://172.31.240.10:3000` (`GITNESS_URL_CONTAINER`), not via loopback, so the
clone step works from inside a pipeline container. Other containers in the
pipeline reach the Harness API through the same static address.

- The private daemon has outbound internet access for image pulls and build
  steps; it has no route to `127.0.0.1` on the host.
- Pipeline workspaces and images live in the `harness-dind` volume. They
  survive `systemctl restart harness` and `docker compose down`, and are only
  removed by `docker volume rm harness_harness-dind`.
- `GITNESS_DOCKER_API_VERSION` is pinned to `1.44` because the 3.3.0 image
  defaults to 1.41. Set `myHarness.pipelines.apiVersion = ""` for a newer image
  that negotiates the version with the daemon.

## Remote access

Keep the ports on loopback and use Tailscale:

```bash
sudo tailscale serve --bg http://127.0.0.1:3001
```

Then set the external URL so clone instructions are correct:

```nix
myHarness.baseUrl = "https://nixos.<tailnet>.ts.net";
```

Git-over-SSH is reachable through the host's tailnet address on port 3022, or
through an SSH tunnel:

```bash
ssh -N -L 3001:127.0.0.1:3001 -L 3022:127.0.0.1:3022 nixos@nixos
```

Do not bind `myHarness.bindAddress` to the LAN and do not open the ports in the
firewall.

## Backup

The complete state is:

- `/var/lib/projects/harness/data` — SQLite database, repositories, SSH key,
  registry blobs, pipeline logs;
- the `harness-dind` Docker volume — pipeline images and workspaces (cache,
  safe to lose);
- `/var/lib/projects/harness/secrets/admin_password` — bootstrap password.

For a consistent database copy, stop the service first:

```bash
sudo systemctl stop harness
sudo tar -C /var/lib/projects/harness -czf /mnt/tank/backup/harness-data.tgz data secrets
sudo systemctl start harness
```

## Upgrading

Change `myHarness.image` to a newer release tag and rebuild. Do not use
`latest`; the Docker tag has not moved since 3.3.0. `unstable` tracks the main
branch and negotiates the daemon API: set
`myHarness.pipelines.apiVersion = ""`. Check the upstream release notes for
database migrations before switching major versions.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `harness` service fails at start | `journalctl -u harness -n 100`; the start script fails if compose cannot start |
| dind unhealthy | `docker logs harness-dind-1`; rootlesskit needs `user.max_user_namespaces` > 0 and cgroup v2 |
| `newuidmap: Could not set caps` | a daemon-wide `no-new-privileges` is set; this repository only sets it per container for that reason |
| pipeline cannot clone | the pipeline container must reach `172.31.240.10:3000`; test with `docker exec harness-dind-1 docker -H tcp://127.0.0.1:2375 run --rm alpine wget -q -O- http://172.31.240.10:3000/` |
| disk fills up | images live in the `harness-dind` volume; prune with `docker exec harness-dind-1 docker -H tcp://127.0.0.1:2375 system prune -a` |
| wrong clone URLs | set `myHarness.baseUrl` to the address users actually open |
