# Zot OCI container registry, built-image store, BuildKit cache and upstream
# pull-through cache for Docker Hub and GHCR.
#
# HTTP is published on bindAddress (the Tailscale address on the live host) so
# Tailscale clients, CI runners and Coolify's Docker network can reach it, while
# the LAN cannot. The canonical HTTPS endpoint is the olimo-me Caddy vhost
# https://registry.intern.olimo.me/.
#
# State lives under /var/lib/zot (OCI storage under storage/, config under
# conf/, generated passwords under secrets/). See docs/container-registry.md.
{ config, lib, pkgs, ... }:

let
  cfg = config.myZot;
  stateDir = "/var/lib/zot";
  confDir = "${stateDir}/conf";
  storageDir = "${stateDir}/storage";
  secretDir = "${stateDir}/secrets";
  configFile = "${confDir}/config.json";
  syncCredentialsFile = "${confDir}/sync-credentials.json";
  htpasswdFile = "${confDir}/htpasswd";
  adminPasswordFile = "${secretDir}/admin_password";
  ciPasswordFile = "${secretDir}/ci_password";
  composeTemplate = ./services/templates/zot/compose.yaml;

  compose = "${pkgs.docker-compose}/bin/docker-compose "
    + "--project-directory ${stateDir} -f ${stateDir}/compose.yaml";

  zotSettings = lib.recursiveUpdate cfg.settings {
    http.auth.htpasswd.path = "/etc/zot/htpasswd";
    http.accessControl.repositories = {
      "**" = {
        anonymousPolicy = [ "read" ];
        policies = [
          {
            users = [ cfg.adminUser ];
            actions = [ "read" "create" "update" "delete" ];
          }
          {
            users = [ cfg.ciUser ];
            actions = [ "read" "create" "update" ];
          }
        ];
        defaultPolicy = [ "read" ];
      };
    };
    extensions.sync.credentialsFile = "/etc/zot/sync-credentials.json";
  };

  configJson = (pkgs.formats.json { }).generate "zot-config.json" zotSettings;
  syncCredentialsJson = (pkgs.formats.json { }).generate "zot-sync-credentials.json" cfg.syncCredentials;

  start = pkgs.writeShellScript "zot-start" ''
    set -euo pipefail

    ${pkgs.coreutils}/bin/install -d -m 0750 -o root -g root "${stateDir}"
    ${pkgs.coreutils}/bin/install -d -m 0750 -o root -g 65533 "${confDir}"
    ${pkgs.coreutils}/bin/install -d -m 0700 -o root -g root "${secretDir}"
    ${pkgs.coreutils}/bin/install -d -m 0750 -o 10001 -g 65533 "${storageDir}"

    # Refresh deployable config/compose without touching OCI storage.
    ${pkgs.coreutils}/bin/install -m 0644 "${composeTemplate}" "${stateDir}/compose.yaml"
    ${pkgs.coreutils}/bin/install -m 0640 -o root -g 65533 "${configJson}" "${configFile}"
    ${pkgs.coreutils}/bin/install -m 0640 -o root -g 65533 "${syncCredentialsJson}" "${syncCredentialsFile}"

    if [ ! -s "${adminPasswordFile}" ]; then
      (umask 077; ${pkgs.openssl}/bin/openssl rand -base64 32 \
        | ${pkgs.coreutils}/bin/tr -d '/+=\n' \
        | ${pkgs.coreutils}/bin/cut -c1-28 > "${adminPasswordFile}")
    fi
    if [ ! -s "${ciPasswordFile}" ]; then
      (umask 077; ${pkgs.openssl}/bin/openssl rand -base64 32 \
        | ${pkgs.coreutils}/bin/tr -d '/+=\n' \
        | ${pkgs.coreutils}/bin/cut -c1-28 > "${ciPasswordFile}")
    fi
    ${pkgs.coreutils}/bin/chown root:root "${adminPasswordFile}" "${ciPasswordFile}"
    ${pkgs.coreutils}/bin/chmod 0600 "${adminPasswordFile}" "${ciPasswordFile}"

    # Seed htpasswd once; later registry-side password changes are preserved.
    if [ ! -s "${htpasswdFile}" ]; then
      admin_password="$(${pkgs.coreutils}/bin/cat "${adminPasswordFile}")"
      ci_password="$(${pkgs.coreutils}/bin/cat "${ciPasswordFile}")"
      ${pkgs.apacheHttpd}/bin/htpasswd -c -B -C 10 -b \
        "${htpasswdFile}" "${cfg.adminUser}" "$admin_password"
      ${pkgs.apacheHttpd}/bin/htpasswd -B -C 10 -b \
        "${htpasswdFile}" "${cfg.ciUser}" "$ci_password"
    fi
    ${pkgs.coreutils}/bin/chown root:65533 "${htpasswdFile}"
    ${pkgs.coreutils}/bin/chmod 0640 "${htpasswdFile}"

    if ! ${pkgs.docker}/bin/docker image inspect "${cfg.image}" >/dev/null 2>&1; then
      ${pkgs.docker}/bin/docker pull "${cfg.image}"
    fi

    exec ${compose} up -d --remove-orphans
  '';
in
{
  options.myZot = {
    enable = lib.mkEnableOption "Zot OCI registry, image store and pull-through cache";

    port = lib.mkOption {
      type = lib.types.port;
      default = 5000;
      description = "Host TCP port for the Zot registry API.";
    };

    bindAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = ''
        Host address Docker publishes the registry on. Use the Tailscale
        address so Tailscale clients/CI and Coolify's Docker network can reach
        it without exposing the registry to the LAN.
      '';
    };

    image = lib.mkOption {
      type = lib.types.str;
      default = "ghcr.io/project-zot/zot-linux-amd64:v2.1.24";
      description = "Pinned Zot container image.";
    };

    adminUser = lib.mkOption {
      type = lib.types.str;
      default = "admin";
      description = "Registry admin htpasswd user (seeded from secrets/admin_password).";
    };

    ciUser = lib.mkOption {
      type = lib.types.str;
      default = "ci";
      description = "CI registry push user (seeded from secrets/ci_password).";
    };

    syncCredentials = lib.mkOption {
      type = lib.types.attrsOf lib.types.anything;
      default = { };
      description = ''
        Credentials map passed to Zot's sync extension for private upstream
        registries. Public Docker Hub/GHCR on-demand caching needs none.
      '';
    };

    settings = lib.mkOption {
      type = lib.types.attrsOf lib.types.anything;
      default = {
        distSpecVersion = "1.1.1";
        storage = {
          rootDirectory = "/var/lib/zot";
          dedupe = true;
          gc = true;
          gcDelay = "1h";
          gcInterval = "24h";
          retention = {
            dryRun = false;
            delay = "24h";
            policies = [
              {
                repositories = [ "infrastructure/**" ];
                deleteReferrers = true;
                deleteUntagged = true;
                keepTags = [ { mostRecentlyPushedCount = 20; } ];
              }
              {
                repositories = [ "buildcache/**" ];
                deleteReferrers = true;
                deleteUntagged = true;
                keepTags = [
                  {
                    pulledWithin = "168h";
                    pushedWithin = "168h";
                  }
                ];
              }
              {
                repositories = [ "docker.io/**" "ghcr.io/**" ];
                deleteReferrers = true;
                deleteUntagged = true;
                keepTags = [ { mostRecentlyPulledCount = 10; } ];
              }
            ];
          };
        };
        http = {
          address = "0.0.0.0";
          port = "5000";
          compat = [ "docker2s2" ];
          auth.failDelay = 5;
        };
        log.level = "info";
        extensions.sync = {
          enable = true;
          registries = [
            {
              urls = [ "https://index.docker.io" ];
              onDemand = true;
              tlsVerify = true;
              manifestCheckInterval = "1h";
              content = [
                {
                  prefix = "**";
                  destination = "/docker.io";
                }
              ];
            }
            {
              urls = [ "https://ghcr.io" ];
              onDemand = true;
              tlsVerify = true;
              manifestCheckInterval = "1h";
              content = [
                {
                  prefix = "**";
                  destination = "/ghcr.io";
                }
              ];
            }
          ];
        };
      };
      description = ''
        Zot configuration merged with the module's auth/access-control and sync
        credentials settings. See https://zotregistry.dev/.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    virtualisation.docker.enable = lib.mkDefault true;

    systemd.services.zot = {
      description = "Zot OCI registry and image cache (Docker)";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" "docker.service" ];
      after = [ "network-online.target" "docker.service" ];
      requires = [ "docker.service" ];

      environment = {
        ZOT_IMAGE = cfg.image;
        ZOT_BIND_ADDRESS = cfg.bindAddress;
        ZOT_HOST_PORT = toString cfg.port;
        ZOT_CONF_DIR = confDir;
        ZOT_STORAGE_DIR = storageDir;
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
