# Verdaccio private npm registry on the host (in Docker, not a VM).
# Canonical HTTPS URL on the tailnet: https://verdaccio.intern.olimo.me/
# (Caddy olimo-me vhost proxying to the raw Tailscale/loopback HTTP backend).
#
# HTTP is published on bindAddress. Docker-published ports bypass the NixOS
# INPUT firewall, so configuration.nix binds the Tailscale address (and not
# 0.0.0.0) to keep the registry off the LAN:
#   ssh -N -L 4873:100.86.218.104:4873 nixos@192.168.178.5
#
# The bootstrap admin user and generated password live under
# /var/lib/verdaccio; the password is stored in /var/lib/verdaccio/secrets/admin_password.
{ config, lib, pkgs, ... }:

let
  cfg = config.myVerdaccio;
  stateDir = "/var/lib/verdaccio";
  confDir = "${stateDir}/conf";
  storageDir = "${stateDir}/storage";
  secretDir = "${stateDir}/secrets";
  adminPasswordFile = "${secretDir}/admin_password";
  htpasswdFile = "${storageDir}/htpasswd";
  configFile = "${confDir}/config.yaml";
  composeTemplate = ./services/templates/verdaccio/compose.yaml;

  compose = "${pkgs.docker-compose}/bin/docker-compose "
    + "--project-directory ${stateDir} -f ${stateDir}/compose.yaml";

  # verdaccio-openid adds Pocket ID OIDC login for the web UI and npm CLI.
  # Build the pinned plugin with its production dependencies; it is mounted
  # read-only into the container's plugin directory.
  openidPluginVersion = "0.21.1";
  openidPluginTarball = pkgs.fetchurl {
    url = "https://registry.npmjs.org/verdaccio-openid/-/verdaccio-openid-${openidPluginVersion}.tgz";
    hash = "sha256-s7r+VOJv6+gOmO02cPBLXLH6vHRw0IiFDe65fX/tNu8=";
  };
  openidPluginSrc = pkgs.runCommand "verdaccio-openid-src-${openidPluginVersion}" { } ''
    mkdir -p $out
    ${pkgs.gnutar}/bin/tar -xzf ${openidPluginTarball} --strip-components=1 -C $out
    ${pkgs.coreutils}/bin/install -m 0644 ${./services/templates/verdaccio/openid/package.json} $out/package.json
    ${pkgs.coreutils}/bin/install -m 0644 ${./services/templates/verdaccio/openid/package-lock.json} $out/package-lock.json
  '';
  openidPlugin = pkgs.buildNpmPackage {
    pname = "verdaccio-openid";
    version = openidPluginVersion;
    src = openidPluginSrc;
    npmDepsHash = "sha256-88dY4OnYIHM00uOhWAmyLgTP2gCEysMGl2U9086YCZU=";
    npmInstallFlags = [ "--omit=optional" "--omit=peer" ];
    dontNpmBuild = true;
  };

  openidSettings = lib.optionalAttrs cfg.openid.enable {
    middlewares.openid.enabled = true;
    auth.openid = {
      "provider-host" = cfg.openid.providerHost;
      "client-id" = cfg.openid.clientId;
      # The plugin resolves this value from the environment; the secret is
      # loaded from cfg.openid.clientSecretFile by the service start script.
      "client-secret" = "VERDACCIO_OPENID_CLIENT_SECRET";
      "username-claim" = cfg.openid.usernameClaim;
      scope = "openid email profile groups";
      "groups-claim" = "groups";
      "keep-passwd-login" = true;
      "login-button-text" = "Sign in with Pocket ID";
      "store-type" = "file";
      store-config.dir = "/verdaccio/storage/openid";
    } // lib.optionalAttrs (cfg.openid.authorizedGroups != [ ]) {
      "authorized-groups" = cfg.openid.authorizedGroups;
    };
  };

  effectiveSettings = lib.recursiveUpdate cfg.settings openidSettings;
  configYaml = (pkgs.formats.yaml { }).generate "verdaccio-config.yaml" effectiveSettings;

  start = pkgs.writeShellScript "verdaccio-start" ''
    set -euo pipefail

    ${pkgs.coreutils}/bin/install -d -m 0750 -o root -g root "${stateDir}"
    ${pkgs.coreutils}/bin/install -d -m 0750 -o root -g root "${confDir}"
    ${pkgs.coreutils}/bin/install -d -m 0700 -o root -g root "${secretDir}"
    ${pkgs.coreutils}/bin/install -d -m 0750 -o 10001 -g 65533 "${storageDir}"
    ${pkgs.coreutils}/bin/install -d -m 0750 -o root -g root "${stateDir}/plugins"

    # Update the compose file on rebuild without touching package storage,
    # credentials or secrets.
    ${pkgs.coreutils}/bin/install -m 0644 "${composeTemplate}" "${stateDir}/compose.yaml"
    ${pkgs.coreutils}/bin/install -m 0640 -o root -g 65533 "${configYaml}" "${configFile}"

    if [ ! -s "${adminPasswordFile}" ]; then
      (umask 077; ${pkgs.openssl}/bin/openssl rand -base64 32 \
        | ${pkgs.coreutils}/bin/tr -d '/+=\n' \
        | ${pkgs.coreutils}/bin/cut -c1-28 > "${adminPasswordFile}")
    fi
    ${pkgs.coreutils}/bin/chown root:root "${adminPasswordFile}"
    ${pkgs.coreutils}/bin/chmod 0600 "${adminPasswordFile}"

    # Seed the htpasswd file once. Later password changes made through the
    # registry are preserved across restarts and rebuilds.
    if [ ! -s "${htpasswdFile}" ]; then
      password="$(${pkgs.coreutils}/bin/cat "${adminPasswordFile}")"
      ${pkgs.apacheHttpd}/bin/htpasswd -c -B -C 10 -b \
        "${htpasswdFile}" "${cfg.adminUser}" "$password"
    fi
    ${pkgs.coreutils}/bin/chown 10001:65533 "${htpasswdFile}"
    ${pkgs.coreutils}/bin/chmod 0600 "${htpasswdFile}"

    ${lib.optionalString cfg.openid.enable ''
      if [ ! -s "${cfg.openid.clientSecretFile}" ]; then
        echo "Verdaccio OpenID is enabled but ${cfg.openid.clientSecretFile} is missing." >&2
        exit 1
      fi
      export VERDACCIO_OPENID_CLIENT_SECRET="$(${pkgs.coreutils}/bin/cat "${cfg.openid.clientSecretFile}")"
    ''}

    exec ${compose} up -d --remove-orphans
  '';
in
{
  options.myVerdaccio = {
    enable = lib.mkEnableOption "Verdaccio private npm registry on the NixOS host";

    port = lib.mkOption {
      type = lib.types.port;
      default = 4873;
      description = "Host TCP port for the Verdaccio web UI and npm registry API.";
    };

    bindAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = ''
        Host address Docker publishes the registry port on. Docker-published
        ports bypass the NixOS INPUT firewall, so use the Tailscale address (as
        in `configuration.nix`) or loopback rather than `0.0.0.0` to avoid
        exposing the registry to the LAN.
      '';
    };

    image = lib.mkOption {
      type = lib.types.str;
      default = "docker.io/verdaccio/verdaccio:7.2.0";
      description = ''
        Verdaccio container image. Pin a release tag; update this option and
        rebuild to upgrade.
      '';
    };

    adminUser = lib.mkOption {
      type = lib.types.str;
      default = "admin";
      description = ''
        Bootstrap registry user seeded into the htpasswd file on first start.
        The generated password is stored at
        `/var/lib/verdaccio/secrets/admin_password`.
      '';
    };

    openid = {
      enable = lib.mkEnableOption "Pocket ID OIDC login for the Verdaccio web UI and npm CLI";

      providerHost = lib.mkOption {
        type = lib.types.str;
        default = "https://id.intern.olimo.me";
        description = "Pocket ID issuer URL (without a trailing slash).";
      };

      clientId = lib.mkOption {
        type = lib.types.str;
        default = "";
        description = "Pocket ID OIDC client ID for Verdaccio.";
      };

      clientSecretFile = lib.mkOption {
        type = lib.types.str;
        default = "${secretDir}/oidc_client_secret";
        description = ''
          Root-only file containing the Pocket ID OIDC client secret. It is
          passed to Verdaccio only through the container environment and is
          never written into the world-readable Nix store.
        '';
      };

      usernameClaim = lib.mkOption {
        type = lib.types.str;
        default = "email";
        description = "OIDC claim used as the Verdaccio username.";
      };

      authorizedGroups = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ "admins" ];
        description = ''
          Pocket ID group claim values allowed to sign in. Leave empty to allow
          any authenticated Pocket ID user.
        '';
      };
    };

    settings = lib.mkOption {
      type = lib.types.attrsOf lib.types.anything;
      default = {
        storage = "/verdaccio/storage/data";
        plugins = "/verdaccio/plugins";
        web.title = "Verdaccio";

        # Registration is disabled; the bootstrap admin is the only user.
        auth.htpasswd = {
          file = "/verdaccio/storage/htpasswd";
          max_users = -1;
          algorithm = "bcrypt";
          rounds = 10;
        };

        uplinks.npmjs = {
          url = "https://registry.npmjs.org/";
          # Cache npmjs.org metadata and tarballs locally on first request.
          cache = true;
        };

        packages = {
          "@*/*" = {
            access = "$all";
            publish = "$authenticated";
            unpublish = "$authenticated";
            proxy = "npmjs";
          };
          "**" = {
            access = "$all";
            publish = "$authenticated";
            unpublish = "$authenticated";
            proxy = "npmjs";
          };
        };

        log = {
          type = "stdout";
          format = "pretty";
          level = "http";
        };
      };
      description = ''
        Verdaccio `config.yaml` contents. Container paths must be used for
        `storage`, `plugins` and `auth.htpasswd.file`; the host directory
        `/var/lib/verdaccio/storage` is mounted at `/verdaccio/storage`.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    myServices.enable = lib.mkDefault true;
    virtualisation.docker.enable = lib.mkDefault true;

    assertions = [
      {
        assertion = !cfg.openid.enable || cfg.openid.clientId != "";
        message = "myVerdaccio.openid.clientId is required when OpenID login is enabled.";
      }
    ];

    systemd.services.verdaccio = {
      description = "Verdaccio private npm registry (Docker)";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" "docker.service" ];
      after = [ "network-online.target" "docker.service" ];
      requires = [ "docker.service" ];

      environment = {
        VERDACCIO_IMAGE = cfg.image;
        VERDACCIO_BIND_ADDRESS = cfg.bindAddress;
        VERDACCIO_HOST_PORT = toString cfg.port;
        VERDACCIO_CONFIG_FILE = configFile;
        VERDACCIO_STORAGE_DIR = storageDir;
        VERDACCIO_OPENID_PLUGIN_DIR = "${openidPlugin}/lib/node_modules/verdaccio-openid";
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
