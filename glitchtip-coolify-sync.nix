# Keep real Coolify applications assigned to GlitchTip projects.
#
# Polls the local Coolify API, creates a GlitchTip project for each runnable
# application (documentation, Storybook, static landing and demo apps are
# skipped), and injects GLITCHTIP_DSN/SENTRY_DSN plus environment/project
# metadata into the Coolify application for production and previews.
#
# Tokens live in /var/lib/glitchtip-coolify-sync/env (root, 0600):
#   COOLIFY_API_TOKEN=<Coolify personal access token with read, write, delete>
#   GLITCHTIP_API_TOKEN=<GlitchTip API token with org/team/project scopes>
#
# See docs/glitchtip.md for setup, classification rules and troubleshooting.
{ config, lib, pkgs, ... }:

let
  cfg = config.myGlitchtipCoolifySync;
in
{
  options.myGlitchtipCoolifySync = {
    enable = lib.mkEnableOption "automatic Coolify application assignment to GlitchTip projects";

    envFile = lib.mkOption {
      type = lib.types.str;
      default = "/var/lib/glitchtip-coolify-sync/env";
      description = "Root-readable file containing COOLIFY_API_TOKEN and GLITCHTIP_API_TOKEN and optional sync settings.";
    };

    interval = lib.mkOption {
      type = lib.types.str;
      default = "1min";
      description = "How often to reconcile Coolify applications and GlitchTip projects.";
    };
  };

  config = lib.mkIf cfg.enable {
    systemd.tmpfiles.rules = [
      "d /var/lib/glitchtip-coolify-sync 0700 root root -"
    ];

    systemd.services.glitchtip-coolify-sync = {
      description = "Assign Coolify applications to GlitchTip projects";
      wantedBy = [ "multi-user.target" ];
      after = [
        "network-online.target"
        "docker.service"
      ];
      wants = [
        "network-online.target"
        "docker.service"
      ];
      environment = {
        COOLIFY_API_URL = "http://127.0.0.1:8001/api/v1";
        GLITCHTIP_API_URL = "https://glitchtip.intern.olimo.me";
        GLITCHTIP_ORG_NAME = "Infrastructure";
        GLITCHTIP_ORG_SLUG = "infrastructure";
        GLITCHTIP_TEAM_SLUG = "default";
        STATE_FILE = "/var/lib/glitchtip-coolify-sync/state.json";
        SSL_CERT_FILE = "/etc/ssl/certs/ca-certificates.crt";
      };
      serviceConfig = {
        Type = "oneshot";
        EnvironmentFile = cfg.envFile;
        ExecStart = "${pkgs.python3}/bin/python3 ${./scripts/glitchtip-coolify-sync.py}";
        User = "root";
        Group = "root";
        PrivateTmp = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        NoNewPrivileges = true;
        ReadWritePaths = [ "/var/lib/glitchtip-coolify-sync" ];
      };
    };

    systemd.timers.glitchtip-coolify-sync = {
      description = "Periodic Coolify/GlitchTip project sync";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "30s";
        OnUnitActiveSec = cfg.interval;
        AccuracySec = "5s";
        Unit = "glitchtip-coolify-sync.service";
      };
    };
  };
}
