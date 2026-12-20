# GlitchTip error tracking (Sentry-compatible) on the host (in Docker, not a VM).
#
# HTTP is published on bindAddress. Docker-published ports bypass the NixOS
# INPUT firewall, so configuration.nix binds the Tailscale address (and not
# 0.0.0.0) to keep GlitchTip off the LAN:
#   ssh -N -L 8002:100.86.218.104:8002 nixos@192.168.178.5
#
# The canonical HTTPS URL is served by the host-local olimo-me Caddy vhost,
# e.g. https://glitchtip.intern.olimo.me/ -> 100.86.218.104:8002.
#
# GlitchTip runs as a single process together with its task worker. PostgreSQL
# and Valkey stay on an internal compose network with no egress. Uploads and
# database files live under /var/lib/glitchtip; SECRET_KEY and the PostgreSQL
# password are generated once under /var/lib/glitchtip/secrets and only passed
# to compose through root-only env files.
{ config, lib, pkgs, ... }:

let
  cfg = config.myGlitchtip;
  stateDir = "/var/lib/glitchtip";
  secretDir = "${stateDir}/secrets";
  postgresDir = "${stateDir}/postgres";
  uploadsDir = "${stateDir}/uploads";
  secretKeyFile = "${secretDir}/secret_key";
  postgresPasswordFile = "${secretDir}/postgres_password";
  appEnvFile = "${secretDir}/glitchtip.env";
  postgresEnvFile = "${secretDir}/postgres.env";
  composeTemplate = ./services/templates/glitchtip/compose.yaml;

  compose = "${pkgs.docker-compose}/bin/docker-compose "
    + "--project-directory ${stateDir} -f ${stateDir}/compose.yaml";

  defaultPublicUrl = "http://${
    if cfg.bindAddress == "0.0.0.0" || cfg.bindAddress == "::" then
      "127.0.0.1"
    else
      cfg.bindAddress
  }:${toString cfg.port}";
  effectivePublicUrl = lib.removeSuffix "/" (
    if cfg.publicUrl != null then cfg.publicUrl else defaultPublicUrl
  );

  # Host part of the public URL (without scheme, port or path) for Django's
  # ALLOWED_HOSTS. Extra hostnames can be added through myGlitchtip.allowedHosts.
  publicAuthority = lib.head (lib.splitString "/" (
    lib.last (lib.splitString "://" effectivePublicUrl)
  ));
  publicHost = lib.head (lib.splitString ":" publicAuthority);
  allowedHosts = lib.concatStringsSep "," (lib.unique (
    [ publicHost "localhost" "127.0.0.1" ]
    ++ lib.optional (cfg.bindAddress != "0.0.0.0" && cfg.bindAddress != "::") cfg.bindAddress
    ++ cfg.allowedHosts
  ));

  baseEnvironment = {
    VALKEY_URL = "redis://valkey:6379/0";
    GLITCHTIP_DOMAIN = effectivePublicUrl;
    ALLOWED_HOSTS = allowedHosts;
    CSRF_TRUSTED_ORIGINS = effectivePublicUrl;
    DEFAULT_FROM_EMAIL = cfg.defaultFromEmail;
    EMAIL_URL = cfg.emailUrl;
    # The first user can still sign up and create the first organization;
    # afterwards self-registration and additional organizations are closed.
    ENABLE_USER_REGISTRATION = "False";
    ENABLE_ADMIN = "False";
    ENABLE_OPENAPI = "False";
    GLITCHTIP_ENABLE_MCP = "False";
    GLITCHTIP_ENABLE_DUCKDB = "False";
  };
  environment = baseEnvironment // cfg.extraEnvironment;
  envLines = lib.concatStringsSep "\n" (
    lib.mapAttrsToList (name: value:
      "printf '%s=%s\\n' ${lib.escapeShellArg name} ${lib.escapeShellArg value}"
    ) environment
  );

  start = pkgs.writeShellScript "glitchtip-start" ''
    set -euo pipefail

    ${pkgs.coreutils}/bin/install -d -m 0750 -o root -g root "${stateDir}"
    ${pkgs.coreutils}/bin/install -d -m 0700 -o root -g root "${secretDir}"
    ${pkgs.coreutils}/bin/install -d -m 0700 -o 999 -g 999 "${postgresDir}"
    ${pkgs.coreutils}/bin/install -d -m 0750 -o 5000 -g 5000 "${uploadsDir}"

    # Update the compose file on rebuild without touching state, uploads,
    # secrets or the generated env files.
    ${pkgs.coreutils}/bin/install -m 0644 "${composeTemplate}" "${stateDir}/compose.yaml"

    if [ ! -s "${secretKeyFile}" ]; then
      (umask 077; ${pkgs.openssl}/bin/openssl rand -hex 32 > "${secretKeyFile}")
    fi
    ${pkgs.coreutils}/bin/chown root:root "${secretKeyFile}"
    ${pkgs.coreutils}/bin/chmod 0600 "${secretKeyFile}"

    if [ ! -s "${postgresPasswordFile}" ]; then
      (umask 077; ${pkgs.openssl}/bin/openssl rand -hex 32 > "${postgresPasswordFile}")
    fi
    ${pkgs.coreutils}/bin/chown root:root "${postgresPasswordFile}"
    ${pkgs.coreutils}/bin/chmod 0600 "${postgresPasswordFile}"

    secret_key="$(${pkgs.coreutils}/bin/cat "${secretKeyFile}")"
    postgres_password="$(${pkgs.coreutils}/bin/cat "${postgresPasswordFile}")"

    (umask 077; {
      printf 'POSTGRES_DB=glitchtip\n'
      printf 'POSTGRES_USER=glitchtip\n'
      printf 'POSTGRES_PASSWORD=%s\n' "$postgres_password"
    } > "${postgresEnvFile}")
    ${pkgs.coreutils}/bin/chown root:root "${postgresEnvFile}"
    ${pkgs.coreutils}/bin/chmod 0600 "${postgresEnvFile}"

    (umask 077; {
      printf 'SECRET_KEY=%s\n' "$secret_key"
      printf 'DATABASE_URL=postgres://glitchtip:%s@postgres:5432/glitchtip\n' "$postgres_password"
      ${envLines}
    } > "${appEnvFile}")
    ${pkgs.coreutils}/bin/chown root:root "${appEnvFile}"
    ${pkgs.coreutils}/bin/chmod 0600 "${appEnvFile}"

    exec ${compose} up -d --remove-orphans
  '';
in
{
  options.myGlitchtip = {
    enable = lib.mkEnableOption "GlitchTip error tracking (Sentry-compatible) in Docker on the NixOS host";

    port = lib.mkOption {
      type = lib.types.port;
      default = 8002;
      description = "Host TCP port for the GlitchTip web UI and Sentry-compatible ingest API.";
    };

    bindAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = ''
        Host address Docker publishes the GlitchTip port on. Docker-published
        ports bypass the NixOS INPUT firewall, so use the Tailscale address (as
        in `configuration.nix`) or loopback rather than `0.0.0.0` to avoid
        exposing GlitchTip to the LAN.
      '';
    };

    publicUrl = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "https://glitchtip.intern.olimo.me";
      description = ''
        External URL written into `GLITCHTIP_DOMAIN` (DSN generation, email
        links and CSRF/origin checks). Include the scheme and no trailing
        slash. Defaults to `http://<bindAddress>:<port>` (loopback when binding
        a wildcard address).
      '';
    };

    allowedHosts = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      example = [ "nixos.tail8e6471.ts.net" ];
      description = ''
        Additional hostnames accepted in the HTTP `Host` header. The hostname
        from `publicUrl`, `localhost`, `127.0.0.1` and a non-wildcard
        `bindAddress` are always included.
      '';
    };

    emailUrl = lib.mkOption {
      type = lib.types.str;
      default = "consolemail://";
      example = "smtp://100.86.218.104:587";
      description = ''
        Django `EMAIL_URL` used for invitations, password resets and alerts.
        The default logs mail to the container output instead of sending it;
        point it at the host mail relay (`smtp://100.86.218.104:587`) or
        another SMTP server to deliver mail.
      '';
    };

    defaultFromEmail = lib.mkOption {
      type = lib.types.str;
      default = "glitchtip@localhost";
      example = "glitchtip@olimo.me";
      description = "Default sender address used for outgoing GlitchTip mail.";
    };

    image = lib.mkOption {
      type = lib.types.str;
      default = "docker.io/glitchtip/glitchtip:7.0.1";
      description = ''
        GlitchTip container image. Pin a release tag; update this option and
        rebuild to upgrade. GlitchTip 7 runs web and background tasks in one
        process and requires PostgreSQL 15 or newer.
      '';
    };

    postgresImage = lib.mkOption {
      type = lib.types.str;
      default = "docker.io/library/postgres:18.7-bookworm";
      description = ''
        PostgreSQL container image. Pin a release tag; a major PostgreSQL
        upgrade needs a dump/restore, not just a new image tag.
      '';
    };

    valkeyImage = lib.mkOption {
      type = lib.types.str;
      default = "docker.io/valkey/valkey:9.2.2-alpine";
      description = "Valkey container image used for cache, sessions and the task queue.";
    };

    extraEnvironment = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      example = {
        ENABLE_USER_REGISTRATION = "True";
        GLITCHTIP_RETENTION_DAYS = "30";
      };
      description = ''
        Extra environment variables written into the generated GlitchTip env
        file, merged over the module defaults. Use this for optional GlitchTip
        settings such as registration, retention or feature toggles. Do not
        set `SECRET_KEY` or `DATABASE_URL` here; they are generated and
        managed by the module.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    myServices.enable = lib.mkDefault true;
    virtualisation.docker.enable = lib.mkDefault true;

    systemd.services.glitchtip = {
      description = "GlitchTip error tracking (Docker)";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" "docker.service" ];
      after = [ "network-online.target" "docker.service" ];
      requires = [ "docker.service" ];

      environment = {
        GLITCHTIP_IMAGE = cfg.image;
        GLITCHTIP_POSTGRES_IMAGE = cfg.postgresImage;
        GLITCHTIP_VALKEY_IMAGE = cfg.valkeyImage;
        GLITCHTIP_BIND_ADDRESS = cfg.bindAddress;
        GLITCHTIP_HOST_PORT = toString cfg.port;
        GLITCHTIP_POSTGRES_DIR = postgresDir;
        GLITCHTIP_UPLOADS_DIR = uploadsDir;
        GLITCHTIP_ENV_FILE = appEnvFile;
        GLITCHTIP_POSTGRES_ENV_FILE = postgresEnvFile;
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
