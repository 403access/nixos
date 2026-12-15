# Gitea

`myGitea` runs [Gitea](https://about.gitea.com/) as a native NixOS service on
the host, not inside a VM or Docker. It is defined in `gitea.nix` and enabled
in `configuration.nix`.

## Endpoints

| Service | Address |
| --- | --- |
| Web UI / API | <http://127.0.0.1:3002/> |
| Git over SSH | `ssh://git@127.0.0.1:2222/<owner>/<repo>.git` |

Both listeners are loopback-only by default. Nothing is opened in
`networking.firewall`.

From another machine, use an SSH tunnel:

```bash
ssh -N -L 3002:127.0.0.1:3002 -L 2222:127.0.0.1:2222 nixos@192.168.178.5
```

Then open <http://127.0.0.1:3002/>. Git clone and push commands work through
the forwarded SSH port, using `ssh://git@127.0.0.1:2222/...` or an
`~/.ssh/config` entry with `HostName 127.0.0.1` and `Port 2222`.

## Configuration

```nix
myGitea = {
  enable = true;
  port = 3002;             # loopback web UI / API
  sshPort = 2222;          # loopback built-in git-over-SSH server
  bindAddress = "127.0.0.1";
  openFirewall = false;
};
```

The module configures Gitea's built-in SSH server (`START_SSH_SERVER = true`),
the SQLite database, `main` as the default branch and disabled registration.
The generated `app.ini` and secrets are managed by the NixOS `services.gitea`
module; the secret files live under `/var/lib/gitea/custom/conf/`.

## First login

The first admin account is created once on the first start:

- Username: `nixos`
- Email: `nixos@localhost`
- Password: generated at `/var/lib/gitea/secrets/admin_password`

```bash
sudo cat /var/lib/gitea/secrets/admin_password
```

Log in and change the password in the UI. The bootstrap service only creates
the account when it does not exist; later password changes are not
overwritten on rebuild or restart. Public registration is disabled.

## State and services

```text
/var/lib/gitea/
  data/gitea.db          SQLite database
  repositories/          Git repositories
  custom/conf/           generated app.ini and secrets
  secrets/admin_password bootstrap admin password
```

| Unit | Purpose |
| --- | --- |
| `gitea.service` | Gitea web and built-in SSH server |
| `gitea-secrets.service` | One-shot generation of the admin password |
| `gitea-admin.service` | One-shot creation of the `nixos` admin account |

## Operations

```bash
sudo systemctl status gitea gitea-admin gitea-secrets
sudo systemctl restart gitea
sudo journalctl -u gitea -n 100 --no-pager
```

The module runs Gitea's database migration in the service `preStart` hook, so
upgrading the `gitea` package through nixpkgs and running `nixos-rebuild
switch` is the normal upgrade path.

## Remote access

Keep the listeners on loopback and use an SSH tunnel or Tailscale Serve. Do
not bind Gitea directly to the LAN or open `3002`/`2222` in the firewall
unless you have a reverse proxy and TLS in front of it. If you publish Gitea
through Tailscale or another reverse proxy, update the advertised `ROOT_URL`
and `SSH_DOMAIN` in `gitea.nix` so clone and web links use the public address.

## Backup

Gitea's complete state is `/var/lib/gitea`. For a consistent copy, stop the
service first:

```bash
sudo systemctl stop gitea
sudo tar -C /var/lib -czf /mnt/tank/backup/gitea-data.tgz gitea
sudo systemctl start gitea
```

The archive includes repositories, the SQLite database, generated secrets and
the bootstrap admin password file; protect it accordingly.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Web UI unavailable | `ss -ltn | grep 3002`; `journalctl -u gitea -n 100` |
| Admin account missing | `journalctl -u gitea-admin -n 50`; the unit is a one-shot after `gitea.service` |
| SSH clone fails | confirm Gitea built-in SSH is listening on `127.0.0.1:2222`; check `~/.ssh/authorized_keys` or the client key in the Gitea UI |
| Password rejected | `sudo cat /var/lib/gitea/secrets/admin_password`; if the password was changed in the UI, use the new one |
