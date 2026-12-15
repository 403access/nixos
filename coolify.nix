# Coolify on the host (not in a VM).
#
# Unlike the other project stacks in this repository, Coolify is a deployment
# platform: it must manage the host Docker daemon and run containers as root.
# It reaches the host over SSH as root with a key generated into
# /data/coolify/ssh/keys and authorized in /root/.ssh/authorized_keys. Keep the
# dashboard on loopback and reach it through an SSH tunnel:
#   ssh -N -L 8001:127.0.0.1:8001 nixos@192.168.178.5
#
# State lives under /data/coolify, matching Coolify's hard-coded paths. The
# generated root login is stored in /data/coolify/root-password.
{ config, lib, pkgs, ... }:

let
  cfg = config.myCoolify;
  stack = ./services/templates/coolify;
  start = pkgs.writeShellApplication {
    name = "coolify-start";
    runtimeInputs = with pkgs; [
      coreutils
      docker
      docker-compose
      findutils
      gnugrep
      gnused
      openssh
      openssl
    ];
    text = builtins.readFile ./scripts/coolify-start.sh;
  };
  stop = pkgs.writeShellApplication {
    name = "coolify-stop";
    runtimeInputs = with pkgs; [
      docker
      docker-compose
    ];
    text = builtins.readFile ./scripts/coolify-stop.sh;
  };
in
{
  options.myCoolify = {
    enable = lib.mkEnableOption "Coolify self-hosted PaaS on the NixOS host";

    port = lib.mkOption {
      type = lib.types.port;
      default = 8001;
      description = ''
        TCP port for the Coolify dashboard and API. Coolify's own proxy uses
        8080, and 8000 is commonly used by other services on this host.
      '';
    };

    realtimePort = lib.mkOption {
      type = lib.types.port;
      default = 6001;
      description = "TCP port for Coolify's Reverb realtime WebSocket server.";
    };

    terminalPort = lib.mkOption {
      type = lib.types.port;
      default = 6002;
      description = "TCP port for Coolify's terminal WebSocket server.";
    };

    bindAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = ''
        Address for the published Coolify ports. The default keeps them on
        loopback; use an SSH tunnel or a reverse proxy instead of exposing
        them to the LAN.
      '';
    };

    version = lib.mkOption {
      type = lib.types.str;
      default = "4.7.11";
      description = ''
        Coolify image tag to install on the first start. Upstream auto-updates
        are disabled; update this option and remove /data/coolify/source/.env
        only for a fresh install, or use Coolify's manual update button.
      '';
    };

    rootUsername = lib.mkOption {
      type = lib.types.str;
      default = "admin";
      description = "Initial Coolify root user name.";
    };

    rootEmail = lib.mkOption {
      type = lib.types.str;
      default = "admin@nixos.local";
      description = "Initial Coolify root user email address.";
    };
  };

  config = lib.mkIf cfg.enable {
    myServices.enable = lib.mkDefault true;
    virtualisation.docker.enable = lib.mkDefault true;

    # Coolify executes git/curl/jq over SSH as root on this host.
    environment.systemPackages = with pkgs; [
      curl
      git
      jq
      openssl
      wget
    ];

    systemd.services.coolify = {
      description = "Coolify (Docker)";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" "docker.service" ];
      after = [ "network-online.target" "docker.service" ];
      requires = [ "docker.service" ];

      environment = {
        COOLIFY_SOURCE_TEMPLATE = "${stack}";
        COOLIFY_BIND_ADDRESS = cfg.bindAddress;
        COOLIFY_PORT = toString cfg.port;
        COOLIFY_REALTIME_PORT = toString cfg.realtimePort;
        COOLIFY_TERMINAL_PORT = toString cfg.terminalPort;
        COOLIFY_VERSION = cfg.version;
        COOLIFY_ROOT_USERNAME = cfg.rootUsername;
        COOLIFY_ROOT_EMAIL = cfg.rootEmail;
      };

      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = "${start}/bin/coolify-start";
        ExecStop = "${stop}/bin/coolify-stop";
        TimeoutStartSec = "20min";
        TimeoutStopSec = "2min";
        Restart = "on-failure";
        RestartSec = "30s";
      };
    };
  };
}
