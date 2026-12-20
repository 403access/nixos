# Periodic safe Docker image and BuildKit cache maintenance.
#
# Hotfixes runaway image/build-cache growth on the Coolify host without
# touching images used by running containers or named volumes.
{ config, lib, pkgs, ... }:

let
  cfg = config.myDockerCache;
in
{
  options.myDockerCache = {
    enable = lib.mkEnableOption "periodic Docker image and BuildKit cache pruning";

    imageUntil = lib.mkOption {
      type = lib.types.str;
      default = "168h";
      description = "Prune unused Docker images older than this age.";
    };

    buildCacheUntil = lib.mkOption {
      type = lib.types.str;
      default = "168h";
      description = "Prune unused BuildKit cache older than this age.";
    };

    buildCacheKeep = lib.mkOption {
      type = lib.types.str;
      default = "10GB";
      description = "Keep at least this much BuildKit cache.";
    };

    onCalendar = lib.mkOption {
      type = lib.types.str;
      default = "weekly";
      description = "systemd OnCalendar schedule for maintenance.";
    };
  };

  config = lib.mkIf cfg.enable {
    virtualisation.docker.enable = lib.mkDefault true;

    systemd.services.docker-cache-maintenance = {
      description = "Prune stale unused Docker images and BuildKit cache";
      wantedBy = [ "multi-user.target" ];
      wants = [ "docker.service" ];
      after = [ "docker.service" ];
      path = [ config.virtualisation.docker.package ];
      environment = {
        IMAGE_UNTIL = cfg.imageUntil;
        BUILD_CACHE_UNTIL = cfg.buildCacheUntil;
        BUILD_CACHE_KEEP = cfg.buildCacheKeep;
      };
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${pkgs.bash}/bin/bash ${./scripts/docker-cache-maintenance.sh} --apply";
        TimeoutStartSec = "30min";
        Nice = 10;
        IOSchedulingClass = "idle";
      };
    };

    systemd.timers.docker-cache-maintenance = {
      description = "Periodic Docker image and BuildKit cache maintenance";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = cfg.onCalendar;
        Persistent = true;
        RandomizedDelaySec = "15min";
      };
    };
  };
}
