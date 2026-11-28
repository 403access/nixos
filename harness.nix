# Harness Open Source (gitness) in Docker, with a private pipeline daemon.
#
# The web UI, SSH and registry run in the unprivileged `harness` container.
# Pipelines run on a dedicated rootless dockerd sidecar (`dind`) instead of the
# host daemon: there is no /var/run/docker.sock mount, and every pipeline
# container is nested inside dind's user namespace. The host daemon, its
# images and all host paths stay invisible to Harness.
#
# Why `privileged` on dind is still acceptable here:
#   - rootlesskit needs /dev/fuse, namespace creation and slirp4netns, which
#     only a privileged container can set up on this host;
#   - the daemon and all nested containers run as UID 1000 inside a new user
#     namespace, so they cannot mount host block devices, load modules or
#     otherwise obtain host root the way a privileged *service* container
#     could;
#   - the harness container itself is read-only, capability-free and cannot
#     talk to the host daemon at all.
# It is a helper, not a general-purpose privileged runtime. See docs/harness.md
# and SECURITY.md before changing images or enabling gitspaces.
#
# Data lives in ${myServices.dataRoot}/harness/data (bind mount, root-only) and
# the `harness-dind` volume. The admin password is generated once and stored in
# ${myServices.dataRoot}/harness/secrets/admin_password.
{ config, lib, pkgs, ... }:

let
  cfg = config.myHarness;
  stack = ./services/templates/harness;
  projectDir = "${config.myServices.dataRoot}/harness";
  dataDir = "${projectDir}/data";
  secretFile = "${projectDir}/secrets/admin_password";

  compose = "${pkgs.docker-compose}/bin/docker-compose "
    + "--project-directory ${projectDir} -f ${projectDir}/compose.yaml";
  profile = lib.optionalString cfg.pipelines.enable " --profile pipelines";
  composeProject = "${compose}${profile}";

  start = pkgs.writeShellScript "harness-start" ''
    set -euo pipefail

    ${pkgs.coreutils}/bin/install -d -m 0750 -o root -g root "${projectDir}"
    ${pkgs.coreutils}/bin/install -d -m 0750 -o root -g root "${dataDir}"
    # Update the compose file without touching the live database or secrets.
    ${pkgs.rsync}/bin/rsync -a --delete \
      --exclude '/data/' \
      --exclude '/secrets/' \
      --chmod=D755,F644 "${stack}/" "${projectDir}/"

    ${pkgs.coreutils}/bin/install -d -m 0700 -o root -g root "${projectDir}/secrets"
    if [ ! -s "${secretFile}" ]; then
      (umask 077; ${pkgs.openssl}/bin/openssl rand -base64 32 > "${secretFile}")
    fi
    ${pkgs.coreutils}/bin/chmod 0600 "${secretFile}"
    export HARNESS_ADMIN_PASSWORD="$(${pkgs.coreutils}/bin/cat "${secretFile}")"

    ${lib.optionalString cfg.pipelines.enable ''
      # Wait for the private daemon before Harness starts its runner.
      ${composeProject} up -d --wait dind
    ''}

    exec ${composeProject} up -d --remove-orphans
  '';
in
{
  options.myHarness = {
    enable = lib.mkEnableOption "Harness Open Source (gitness) with a private pipeline daemon";

    port = lib.mkOption {
      type = lib.types.port;
      default = 3001;
      description = "Loopback TCP port for the Harness web UI and API.";
    };

    sshPort = lib.mkOption {
      type = lib.types.port;
      default = 3022;
      description = "Loopback TCP port for git-over-SSH.";
    };

    bindAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = ''
        Host address to publish. The default keeps Harness on loopback; use
        Tailscale Serve or an SSH tunnel instead of binding to the LAN.
      '';
    };

    openFirewall = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = ''
        Open `port` and `sshPort` in the host firewall. Only meaningful when
        `bindAddress` is not loopback; prefer Tailscale Serve instead.
      '';
    };

    baseUrl = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "https://nixos.tailnet-name.ts.net";
      description = ''
        External URL written into clone and checkout instructions. Defaults to
        `http://127.0.0.1:<port>`; set this when serving Harness through
        Tailscale or a reverse proxy.
      '';
    };

    adminEmail = lib.mkOption {
      type = lib.types.str;
      default = "admin@nixos.invalid";
      description = "Email of the bootstrap admin user (created only on first start).";
    };

    image = lib.mkOption {
      type = lib.types.str;
      default = "docker.io/harness/harness:3.3.0";
      description = ''
        Harness image. Pin a release tag; `latest` moved from 3.3.0 and 3.3.0
        is still the newest stable release. `unstable` tracks main.
      '';
    };

    pipelines = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = ''
          Run CI pipelines on a private rootless Docker daemon. When disabled,
          no privileged helper container is started and pipeline features stay
          unavailable.
        '';
      };

      dindImage = lib.mkOption {
        type = lib.types.str;
        default = "docker.io/library/docker:29.10.1-dind-rootless";
        description = "Rootless Docker-in-Docker helper image.";
      };

      subnet = lib.mkOption {
        type = lib.types.str;
        default = "172.31.240.0/24";
        description = "Private compose subnet shared by Harness and the pipeline daemon.";
      };

      harnessIp = lib.mkOption {
        type = lib.types.str;
        default = "172.31.240.10";
        description = ''
          Static address of the Harness container on the private subnet. It is
          what pipeline containers use for cloning; keep it inside `subnet`.
        '';
      };

      apiVersion = lib.mkOption {
        type = lib.types.str;
        default = "1.44";
        description = ''
          Docker API version used by the pipeline client. Harness 3.3.0 pins
          1.41, which some Docker 29 builds reject. Set to `""` for a newer
          Harness image that negotiates the version with the daemon.
        '';
      };
    };

    extraEnvironment = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = "Extra environment variables for docker compose.";
    };
  };

  config = lib.mkIf cfg.enable {
    myServices.enable = lib.mkDefault true;
    virtualisation.docker.enable = lib.mkDefault true;

    # Rootlesskit needs more than zero namespaces for the dind sidecar.
    boot.kernel.sysctl = lib.mkIf cfg.pipelines.enable {
      "user.max_user_namespaces" = lib.mkDefault 15000;
    };

    networking.firewall = lib.mkIf cfg.openFirewall {
      allowedTCPPorts = [ cfg.port cfg.sshPort ];
    };

    systemd.services.harness = {
      description = "Harness Open Source (Docker)";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" "docker.service" ];
      after = [ "network-online.target" "docker.service" ];
      requires = [ "docker.service" ];

      environment = {
        HARNESS_IMAGE = cfg.image;
        HARNESS_DIND_IMAGE = cfg.pipelines.dindImage;
        HARNESS_DATA_DIR = dataDir;
        HARNESS_BIND_ADDRESS = cfg.bindAddress;
        HARNESS_PORT = toString cfg.port;
        HARNESS_SSH_PORT = toString cfg.sshPort;
        HARNESS_ADMIN_EMAIL = cfg.adminEmail;
        HARNESS_URL_BASE = if cfg.baseUrl != null then cfg.baseUrl
          else "http://127.0.0.1:${toString cfg.port}";
        HARNESS_SUBNET = cfg.pipelines.subnet;
        HARNESS_IP = cfg.pipelines.harnessIp;
        HARNESS_DOCKER_API_VERSION = cfg.pipelines.apiVersion;
      } // lib.optionalAttrs cfg.pipelines.enable {
        HARNESS_DOCKER_HOST = "tcp://dind:2375";
        HARNESS_URL_CONTAINER = "http://${cfg.pipelines.harnessIp}:3000";
      } // cfg.extraEnvironment;

      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = start;
        ExecStop = "${composeProject} down --remove-orphans";
        TimeoutStartSec = "10min";
        TimeoutStopSec = "2min";
        Restart = "on-failure";
        RestartSec = "30s";
      };
    };
  };
}
