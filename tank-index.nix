# Read-only file index for /mnt/tank, with Prometheus and Grafana in Docker.
#
# The indexer container mounts tank read-only and writes only its SQLite index
# to a Docker volume.  Prometheus and the indexer share an internal network
# with no egress; Grafana is the only container that can be reached from the
# host, on 127.0.0.1 only.
#
# The stack files are copied from this repository into
# ${myServices.dataRoot}/tank-index on every start, so `nixos-rebuild switch`
# updates the dashboards and the indexer.  The Grafana admin password is
# generated once and kept outside the Nix store.
{ config, lib, pkgs, ... }:

let
  cfg = config.myTankIndex;
  stack = ./services/templates/tank-index;
  projectDir = "${config.myServices.dataRoot}/tank-index";
  compose = "${pkgs.docker-compose}/bin/docker-compose "
    + "--project-directory ${projectDir} -f ${projectDir}/compose.yaml";

  start = pkgs.writeShellScript "tank-index-start" ''
    set -euo pipefail

    ${pkgs.coreutils}/bin/install -d -m 0750 -o root -g root "${projectDir}"
    # Replace the runtime copy so removed dashboards and config do not linger.
    # ``secrets/`` is excluded: the generated password must survive rebuilds.
    ${pkgs.rsync}/bin/rsync -a --delete --exclude '/secrets/' \
      --chmod=D755,F644 "${stack}/" "${projectDir}/"
    ${pkgs.coreutils}/bin/chown -R root:root "${projectDir}"

    ${pkgs.coreutils}/bin/install -d -m 0700 -o root -g root "${projectDir}/secrets"
    if [ ! -s "${projectDir}/secrets/grafana_admin_password" ]; then
      (umask 077; ${pkgs.openssl}/bin/openssl rand -base64 32 \
        > "${projectDir}/secrets/grafana_admin_password")
    fi
    # Compose preserves the host mode for file secrets and Grafana runs as
    # UID 472; the directory stays 0700 root, so host users cannot read it.
    ${pkgs.coreutils}/bin/chmod 0644 "${projectDir}/secrets/grafana_admin_password"

    if ! ${pkgs.util-linux}/bin/mountpoint -q "${cfg.tankPath}"; then
      printf 'tank-index: %s is not mounted; refusing to index an empty path\n' \
        "${cfg.tankPath}" >&2
      exit 1
    fi

    exec ${compose} up -d --build --remove-orphans
  '';
in
{
  options.myTankIndex = {
    enable = lib.mkEnableOption "read-only tank file index with Prometheus and Grafana";

    port = lib.mkOption {
      type = lib.types.port;
      default = 3000;
      description = "Loopback TCP port for the Grafana web UI.";
    };

    tankPath = lib.mkOption {
      type = lib.types.str;
      default = "/mnt/tank";
      description = "Host path mounted read-only into the indexer.";
    };

    scanInterval = lib.mkOption {
      type = lib.types.str;
      default = "12h";
      description = ''
        Time between full index scans.  Accepts seconds or a suffix such as
        `30m`, `12h` or `1d`.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    # The stack lives under myServices.dataRoot next to the other projects.
    myServices.enable = lib.mkDefault true;
    virtualisation.docker.enable = lib.mkDefault true;

    systemd.services.tank-index = {
      description = "Tank file index, Prometheus and Grafana (Docker)";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" "zfs-mount.service" ];
      after = [ "docker.service" "network-online.target" "zfs-mount.service" ];
      requires = [ "docker.service" ];

      environment = {
        TANK_PATH = cfg.tankPath;
        GRAFANA_PORT = toString cfg.port;
        SCAN_INTERVAL = cfg.scanInterval;
      };

      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = start;
        ExecStop = "${compose} down --remove-orphans";
        TimeoutStartSec = "15min";
        TimeoutStopSec = "2min";
        Restart = "on-failure";
        RestartSec = "30s";
      };
    };
  };
}
