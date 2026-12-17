# OpenCode server

`myOpencode` runs the [OpenCode](https://opencode.ai) server (`opencode serve`)
in hardened Docker on the host. It is defined in `opencode.nix`, deployed from
`services/templates/opencode/compose.yaml` to `/var/lib/opencode` by the module,
and enabled in `configuration.nix`.

## Endpoints

| Service | Address |
| --- | --- |
| Web UI / HTTP API (Tailscale) | <http://nixos.tail8e6471.ts.net:4096/> (tailnet only) |
| Published host address | `100.86.218.104:4096` (Tailscale interface) |
| Container port | `4096` |

The HTTP listener is published on the host's Tailscale address
(`100.86.218.104:4096`) so Tailscale clients can connect directly. Docker-published
ports bypass the NixOS INPUT firewall, so binding the Tailscale address instead
of `0.0.0.0` is what keeps port `4096` unreachable from the LAN. From another
machine either use the Tailscale URL or tunnel the port:

```bash
ssh -N -L 4096:100.86.218.104:4096 nixos@192.168.178.5
```

## Authentication

The server uses HTTP Basic auth. The username is always `opencode`; the
password is generated on first start and stored at:

```bash
sudo cat /var/lib/opencode/secrets/server_password
```

Check the API from the host or another Tailscale machine:

```bash
password="$(sudo cat /var/lib/opencode/secrets/server_password)"
curl -u "opencode:$password" http://nixos.tail8e6471.ts.net:4096/api/info
```

Connect an OpenCode client to the server by setting the same password in
`OPENCODE_PASSWORD` and passing `--server`:

```bash
export OPENCODE_PASSWORD="$(ssh nixos@192.168.178.5 'sudo cat /var/lib/opencode/secrets/server_password')"
opencode --server http://nixos.tail8e6471.ts.net:4096
```

Open <http://nixos.tail8e6471.ts.net:4096/> for the web UI and sign in with
username `opencode` and the generated password. The password only changes if
`/var/lib/opencode/secrets/server_password` is removed before a restart.

## Configuration

```nix
myOpencode = {
  enable = true;
  port = 4096;                      # host port
  bindAddress = "100.86.218.104";   # Tailscale address (not the LAN)
  # workspaceDir = "/mnt/tank/projects";
  # image = "ghcr.io/anomalyco/opencode:2.5.1";
};
```

- `workspaceDir` defaults to `/var/lib/opencode/workspace` and is mounted
  read-write at `/workspace` as the server's working directory. Point it at a
  repository or project tree you want the server to work in. The container runs
  as UID/GID `1000:1000` (the host `nixos` user), so the directory must be
  writable by that user. The module creates the default directory.
- `image` is the official OpenCode image, pinned by tag. The upstream image is
  a minimal Alpine image with the OpenCode binary and busybox shell; if sessions
  need tools such as `git`, Node or a language toolchain, set `image` to a
  derived image that adds them.

### Provider credentials and OpenCode config

OpenCode keeps its config, credentials, sessions, database, states and logs in
its home directory, which is bind-mounted from `/var/lib/opencode/home` and
survives restarts and rebuilds. Global config lives at:

```text
/var/lib/opencode/home/.config/opencode/opencode.jsonc
```

Configuration changes are picked up live by OpenCode. For provider API keys,
edit the root-only environment file created on first start:

```bash
sudoedit /var/lib/opencode/env
```

For example:

```sh
ANTHROPIC_API_KEY=...
# OPENAI_API_KEY=...
```

Then restart the service to recreate the container with the new environment:

```bash
sudo systemctl restart opencode
```

Do not put `OPENCODE_PASSWORD` in `/var/lib/opencode/env`: the module generates
`secrets/server.env` from `secrets/server_password` and passes it to compose
last, so the generated password always wins.

## How it runs

`opencode.service` is a oneshot systemd unit that runs the module's start
script and then starts the compose stack. On every start it:

1. Creates `/var/lib/opencode/{home,secrets}`, the default workspace directory
   and the optional `env` file; fixes ownership for the container user
   (`1000:1000`) where needed.
2. Installs `compose.yaml` from `services/templates/opencode/`.
3. Generates the server password if missing and writes it to
   `secrets/server.env` for compose's `env_file`.
4. Starts the hardened `opencode` container.

The container runs with `read_only: true`, all capabilities dropped,
`no-new-privileges`, a pids limit, a tmpfs `/tmp`, a non-root user and no host
Docker socket. Only `/var/lib/opencode/home` (at `/home/opencode`) and
`workspaceDir` (at `/workspace`) are writable. The compose file uses the
`/var/lib/opencode/...` defaults, so manual `docker compose` commands work
without exporting the systemd unit's environment; with non-default module
options, use `systemctl` or export the same `OPENCODE_*` variables when running
manual compose commands.

The healthcheck calls the authenticated `/api/info` endpoint on loopback inside
the container.

## State and backup

```text
/var/lib/opencode/
  compose.yaml
  env                    optional provider keys / environment variables
  home/                  OpenCode config, credentials, sessions DB, state, logs
  workspace/             default working directory mounted at /workspace
  secrets/server_password  generated HTTP Basic auth password
  secrets/server.env       generated env file consumed by compose
```

For a consistent backup, stop the service, copy `/var/lib/opencode` and start
it again:

```bash
sudo systemctl stop opencode
sudo tar -C /var/lib -czf /mnt/tank/backup/opencode-data.tgz opencode
sudo systemctl start opencode
```

The archive contains sessions, provider credentials and the server password;
protect it accordingly. The workspace is included if it lives under
`/var/lib/opencode`; back up a custom `workspaceDir` with the rest of your code.

## Operations

```bash
sudo systemctl status opencode
sudo systemctl restart opencode
sudo journalctl -u opencode -n 100 --no-pager
sudo docker compose -f /var/lib/opencode/compose.yaml ps
sudo docker compose -f /var/lib/opencode/compose.yaml logs -f opencode
```

## Upgrades

The image tag is pinned by `myOpencode.image`. Change the tag in
`configuration.nix` and run `nixos-rebuild switch` to pull the new image and
recreate the container. State, workspace, config and credentials stay under
`/var/lib/opencode`. Check the upstream release notes for config or API changes
before moving tags.

To wipe all OpenCode state (sessions, credentials and the generated password)
while keeping the workspace:

```bash
sudo systemctl stop opencode
sudo rm -rf /var/lib/opencode/home /var/lib/opencode/secrets
sudo systemctl start opencode
```

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Web UI / API unavailable | `ss -ltn | grep 4096`; `journalctl -u opencode -n 100`; `docker compose -f /var/lib/opencode/compose.yaml ps` |
| `401 Unauthorized` | read `/var/lib/opencode/secrets/server_password`; use `curl -u "opencode:$password" ...` |
| Container exits immediately | `docker compose -f /var/lib/opencode/compose.yaml logs opencode`; check `/var/lib/opencode/home` and `workspaceDir` are owned by `1000:1000` |
| Container reports unhealthy | verify `/var/lib/opencode/secrets/server.env` exists; test `/api/info` with the password; check logs |
| Provider authentication fails | add the provider key to `/var/lib/opencode/env` and `systemctl restart opencode`, or configure the provider in the UI |
| Tailscale clients cannot connect | check `ss -ltn | grep 4096` shows the Tailscale address (`100.86.218.104:4096`) and that `myOpencode.bindAddress` is set to it |
