# OpenCode server on the host (in Docker, not a VM).
#
# HTTP is published on bindAddress. Docker-published ports bypass the NixOS
# INPUT firewall, so configuration.nix binds the Tailscale address (and not
# 0.0.0.0) to keep the server off the LAN:
#   ssh -N -L 4096:100.86.218.104:4096 nixos@192.168.178.5
#
# The container runs as UID/GID 1000 (the host `nixos` user) with a read-only
# root filesystem. Only /var/lib/opencode/home and workspaceDir are writable.
# The generated server password lives in
# /var/lib/opencode/secrets/server_password.
{ config, lib, pkgs, ... }:

let
  cfg = config.myOpencode;
  stateDir = "/var/lib/opencode";
  homeDir = "${stateDir}/home";
  secretDir = "${stateDir}/secrets";
  passwordFile = "${secretDir}/server_password";
  passwordEnvFile = "${secretDir}/server.env";
  envFile = "${stateDir}/env";
  composeTemplate = ./services/templates/opencode/compose.yaml;

  compose = "${pkgs.docker-compose}/bin/docker-compose "
    + "--project-directory ${stateDir} -f ${stateDir}/compose.yaml";

  start = pkgs.writeShellScript "opencode-start" ''
    set -euo pipefail

    ${pkgs.coreutils}/bin/install -d -m 0750 -o root -g root "${stateDir}"
    ${pkgs.coreutils}/bin/install -d -m 0700 -o root -g root "${secretDir}"
    ${pkgs.coreutils}/bin/install -d -m 0750 -o 1000 -g 1000 "${homeDir}"
    if [ ! -d "${cfg.workspaceDir}" ]; then
      ${pkgs.coreutils}/bin/install -d -m 0750 -o 1000 -g 1000 "${cfg.workspaceDir}"
    fi

    # Update the compose file on rebuild without touching state, config,
    # workspace or secrets.
    ${pkgs.coreutils}/bin/install -m 0644 "${composeTemplate}" "${stateDir}/compose.yaml"

    if [ ! -s "${passwordFile}" ]; then
      (umask 077; ${pkgs.openssl}/bin/openssl rand -base64 32 \
        | ${pkgs.coreutils}/bin/tr -d '/+=\n' \
        | ${pkgs.coreutils}/bin/cut -c1-28 > "${passwordFile}")
    fi
    ${pkgs.coreutils}/bin/chown root:root "${passwordFile}"
    ${pkgs.coreutils}/bin/chmod 0600 "${passwordFile}"

    # Compose reads env_file; keep the password in a root-only generated file
    # so manual `docker compose` commands work without exporting it.
    password="$(${pkgs.coreutils}/bin/cat "${passwordFile}")"
    (umask 077; printf 'OPENCODE_PASSWORD=%s\n' "$password" > "${passwordEnvFile}")
    ${pkgs.coreutils}/bin/chown root:root "${passwordEnvFile}"
    ${pkgs.coreutils}/bin/chmod 0600 "${passwordEnvFile}"

    # Optional provider keys and other OpenCode environment variables.
    if [ ! -e "${envFile}" ]; then
      (umask 077; printf '# Optional environment variables for OpenCode, e.g. ANTHROPIC_API_KEY=...\n' > "${envFile}")
    fi
    ${pkgs.coreutils}/bin/chown root:root "${envFile}"
    ${pkgs.coreutils}/bin/chmod 0600 "${envFile}"

    exec ${compose} up -d --remove-orphans
  '';
in
{
  options.myOpencode = {
    enable = lib.mkEnableOption "OpenCode server in Docker on the NixOS host";

    port = lib.mkOption {
      type = lib.types.port;
      default = 4096;
      description = "Host TCP port for the OpenCode HTTP API and web UI.";
    };

    bindAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = ''
        Host address Docker publishes the OpenCode port on. Docker-published
        ports bypass the NixOS INPUT firewall, so use the Tailscale address (as
        in `configuration.nix`) or loopback rather than `0.0.0.0` to avoid
        exposing the server to the LAN.
      '';
    };

    image = lib.mkOption {
      type = lib.types.str;
      default = "ghcr.io/anomalyco/opencode:2.5.1";
      description = ''
        OpenCode container image. Pin a release tag; update this option and
        rebuild to upgrade.
      '';
    };

    workspaceDir = lib.mkOption {
      type = lib.types.str;
      default = "${stateDir}/workspace";
      description = ''
        Host directory mounted at `/workspace` in the container and used as
        the OpenCode working directory. It must be writable by UID/GID 1000
        (the host `nixos` user). Point this at a repository or project tree to
        give the server access to it; the mount is read-write.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    myServices.enable = lib.mkDefault true;
    virtualisation.docker.enable = lib.mkDefault true;

    systemd.services.opencode = {
      description = "OpenCode server (Docker)";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" "docker.service" ];
      after = [ "network-online.target" "docker.service" ];
      requires = [ "docker.service" ];

      environment = {
        OPENCODE_IMAGE = cfg.image;
        OPENCODE_BIND_ADDRESS = cfg.bindAddress;
        OPENCODE_HOST_PORT = toString cfg.port;
        OPENCODE_HOME_DIR = homeDir;
        OPENCODE_WORKSPACE_DIR = cfg.workspaceDir;
        OPENCODE_ENV_FILE = envFile;
        OPENCODE_PASSWORD_ENV_FILE = passwordEnvFile;
      };

      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = start;
        ExecStop = "${compose} down --remove-orphans";
        TimeoutStartSec = "5min";
        TimeoutStopSec = "2min";
        Restart = "on-failure";
        RestartSec = "30s";
      };
    };
  };
}
