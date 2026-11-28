# OpenCode in an agent sandbox

Spawn [OpenCode](https://opencode.ai) inside the KVM agent sandbox, with git
and the [Mailr](https://github.com/403access/mailr) project checked out in the
workspace. The sandbox is online for model providers and package installs but
cannot reach the host or another sandbox.

## Layout

```text
sandbox/agents/opencode/
  Containerfile          OpenCode + git + Node tooling image
  build-image.sh         Build it with buildah (as root)
  run.sh                 Ensure the clone, shares and VM, then start OpenCode
  opencode-sandbox       Guest entrypoint; drops to the desktop UID
  opencode.jsonc         Global OpenCode config and sandbox policy
  AGENTS.md              Sandbox context loaded by OpenCode
  profiles/mailr.env     Repository, workspace, resources and network profile
```

## First run

The host must have `mySandbox.enable = true` and the packages from that module.
From the repository (or `/etc/nixos` on the host):

```bash
sudo ./sandbox/agents/opencode/run.sh
```

On the first run the launcher:

1. creates `/var/lib/agent-workspaces/mailr` and clones
   `https://github.com/403access/mailr.git` there as your user;
2. creates `/var/lib/agent-shares/opencode-mailr/{config,data}`;
3. seeds `opencode.jsonc` and `AGENTS.md` into the config directory;
4. builds `localhost/nixos-opencode:uid-<uid>-gid-<gid>` with buildah;
5. starts `agent-vm` with the workspace at `/workspace` and the OpenCode data
   directory mounted so auth and sessions survive VM recreation.

Inside the TUI, use `/connect` to sign in to a provider. OpenCode also ships
free models. Auth, sessions and the database live in
`/var/lib/agent-shares/opencode-mailr/data/opencode` on the host. If OpenCode
is already installed on the host, its `auth.json` is copied on first run
unless a sandbox auth already exists.

Git commit identity comes from the host's `git config --global user.name` and
`user.email`. Override it with `GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL`; the
committer values use the same identity. The launcher refuses to start without
an identity.

## Options

```bash
sudo ./sandbox/agents/opencode/run.sh --profile profiles/mailr.env
sudo ./sandbox/agents/opencode/run.sh --pull        # fast-forward the clone
sudo ./sandbox/agents/opencode/run.sh --rebuild     # rebuild the image
sudo ./sandbox/agents/opencode/run.sh --recreate    # new VM, keep repo/data
sudo ./sandbox/agents/opencode/run.sh -- --version  # pass args to OpenCode
```

A stopped sandbox is started with `agent-vm start`; its saved command is the
OpenCode entrypoint. Use `--recreate` after changing the image or the OpenCode
arguments. The Mailr workspace and OpenCode data are kept across
`--recreate`, `agent-vm stop` and `agent-vm rm`.

## Configuration

`profiles/mailr.env` is a shell profile:

```sh
PROFILE_NAME=mailr
REPO_URL=https://github.com/403access/mailr.git
REPO_REF=main
WORKSPACE_NAME=mailr
SANDBOX_NAME=mailr-opencode
CPUS=4
MEMORY=4096
ONLINE=1
```

- `WORKSPACE_NAME` is a directory below `mySandbox.workspaceRoot`.
- `ONLINE=1` adds `--online` (internet, never the host). Set it to `0` for an
  offline editing session; providers will not work.
- `opencode.jsonc` sets `update: disable` (the image pins OpenCode 2.4.2) and
  allows edit and shell tools inside the isolated guest. Add a model or
  provider there if you do not want to use `/connect`.
- The load order is OpenCode's normal one: system, the global config in the
  mounted config directory, then any `opencode.json`/`.opencode` files in the
  Mailr checkout. Your host OpenCode config is not copied, so host-only MCP
  servers and credentials do not leak into the sandbox.

To use a different repository, copy `profiles/mailr.env`, set `PROFILE_NAME`,
`REPO_URL`, `WORKSPACE_NAME` and `SANDBOX_NAME`, and pass it with `--profile`.

## Optional remote iOS builds

A Linux guest cannot run Xcode, and Mailr is a SwiftUI app. The sandbox can
optionally stream `/workspace` to a Mac and run `make ios-build` there. This is
disabled unless a host-side config file exists; it is not part of the default
Mailr profile.

### Mac setup

1. Enable **System Settings → General → Sharing → Remote Login**. Use a
   dedicated macOS account or a disposable macOS VM if the repository is not
   fully trusted; the remote build runs the repository's Makefile.
2. Install the forced-command script on that Mac:

   ```bash
   mkdir -p ~/bin
   cp sandbox/agents/opencode/ios-builder/remote-build.sh ~/bin/mailr-ios-build
   chmod 0755 ~/bin/mailr-ios-build
   ```

3. On the NixOS host, create a dedicated key and host-key file:

   ```bash
   share=/var/lib/agent-shares/opencode-mailr
   mkdir -p "$share/ios-builder"
   ssh-keygen -t ed25519 -f "$share/ios-builder/id_ed25519" -N ''
   ssh-keyscan -H mac.local > "$share/ios-builder/known_hosts"
   ```

4. Add the **public** key to the Mac account's `~/.ssh/authorized_keys` with a
   forced command and no PTY/forwarding:

   ```text
   command="/Users/you/bin/mailr-ios-build",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAA...
   ```

5. Enable the builder on the host:

   ```bash
   share=/var/lib/agent-shares/opencode-mailr
   cp "$share/ios-builder.env.example" "$share/ios-builder.env"
   $EDITOR "$share/ios-builder.env"   # set IOS_BUILDER=user@mac.local
   chmod 600 "$share/ios-builder.env"
   sudo ./sandbox/agents/opencode/run.sh --recreate
   ```

   `ios-builder.env` and `ios-builder/` live outside the sandbox-writable
   config directory, so the guest cannot change the launcher or replace the
   key. The key is mounted read-only into the guest.

### Use

Inside OpenCode run:

```bash
ios-build
```

It tars the workspace (excluding `.git`, `build`, `.build` and
`node_modules`), sends it to the forced command, and prints the `make
ios-build` log. The remote script refuses absolute/parent paths and builds in
a disposable directory.

`make ios-build` builds the simulator app. To build or install on a device,
change the final command in the Mac-side `remote-build.sh` to `make
device-build` or `make device-install`; signing, team and device are configured
on the Mac.

### Security

- Enabling the builder adds `--lan` to the sandbox so it can reach the Mac.
  The host and other sandboxes remain blocked.
- The forced key can only invoke `remote-build.sh`, but that script executes
  the repository's Makefile. Treat the Mac account/VM as running the agent's
  code. Do not enable this for untrusted repositories.
- The private key is readable by the sandbox user by design. Use a dedicated
  key and a dedicated Mac account.

## Mailr and Linux

Mailr is a SwiftUI app for iOS/iPadOS/macOS. The sandbox is a Linux guest, so
Xcode, the iOS Simulator and `Network.framework` builds are unavailable. The
agent can edit and review Swift, use git, and run the Node-based documentation
site (`make docs`/`make docs-build`). Build and test the Apple targets on the
Mac.

Git pushes need credentials. The clone is made on the host with your existing
git credentials; do not put tokens in the profile. Commit in the sandbox and
push from the host, or deliberately add a credential helper/token to the
sandbox environment.

## Security

- OpenCode runs as the desktop user's numeric UID inside the guest, so files
  in `/workspace` and the shared data directory keep normal ownership.
- The sandbox cannot reach the host or another sandbox. `--online` only adds
  internet egress; `--lan` is not used here.
- The OpenCode data directory contains provider credentials. It is mode 0700
  on the host and is not committed.
- The image pins OpenCode `2.4.2` and disables self-updates. Change the
  `OPENCODE_VERSION` build argument and rebuild to upgrade.
