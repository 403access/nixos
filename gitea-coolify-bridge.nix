# Mirror Coolify deployments and preview URLs into Gitea commit statuses and PR
# comments. Polls the local Coolify API and Gitea API every 15 seconds.
#
# Tokens live in /var/lib/gitea-coolify-bridge/env (root, 0600):
#   COOLIFY_API_TOKEN=<Coolify personal access token with read ability>
#   GITEA_API_TOKEN=<Gitea token with write:repository and write:issue scopes>
#
# See docs/gitea-coolify-bridge.md for setup, tokens and troubleshooting.
{ config, lib, pkgs, ... }:

let
  cfg = config.myGiteaCoolifyBridge;
in
{
  options.myGiteaCoolifyBridge = {
    enable = lib.mkEnableOption "Gitea/Coolify deployment status and PR preview bridge";

    envFile = lib.mkOption {
      type = lib.types.str;
      default = "/var/lib/gitea-coolify-bridge/env";
      description = "Root-readable file containing COOLIFY_API_TOKEN and GITEA_API_TOKEN.";
    };

    interval = lib.mkOption {
      type = lib.types.str;
      default = "15s";
      description = "How often to poll Coolify for deployment updates.";
    };
  };

  config = lib.mkIf cfg.enable {
    systemd.tmpfiles.rules = [
      "d /var/lib/gitea-coolify-bridge 0700 root root -"
    ];

    systemd.services.gitea-coolify-bridge = {
      description = "Mirror Coolify deployments and preview URLs into Gitea";
      wantedBy = [ "multi-user.target" ];
      after = [
        "network-online.target"
        "gitea.service"
        "docker.service"
      ];
      wants = [
        "network-online.target"
        "gitea.service"
        "docker.service"
      ];
      environment = {
        COOLIFY_API_URL = "http://127.0.0.1:8001/api/v1";
        GITEA_API_URL = "http://127.0.0.1:3002/api/v1";
        COOLIFY_PUBLIC_URL = "https://coolify.intern.olimo.me";
        PREVIEW_BASE_DOMAIN = "olimo.me";
        STATE_FILE = "/var/lib/gitea-coolify-bridge/state.json";
      };
      serviceConfig = {
        Type = "oneshot";
        EnvironmentFile = cfg.envFile;
        ExecStart = "${pkgs.python3}/bin/python3 ${./scripts/gitea-coolify-bridge.py}";
        User = "root";
        Group = "root";
        PrivateTmp = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        NoNewPrivileges = true;
        ReadWritePaths = [ "/var/lib/gitea-coolify-bridge" ];
      };
    };

    systemd.timers.gitea-coolify-bridge = {
      description = "Poll Coolify deployments for Gitea status sync";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "20s";
        OnUnitActiveSec = cfg.interval;
        AccuracySec = "1s";
        Unit = "gitea-coolify-bridge.service";
      };
    };
  };
}
