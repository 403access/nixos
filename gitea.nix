# Gitea on the host (not in a VM).
#
# Web UI and built-in git-over-SSH listen on loopback by default; reach them
# through an SSH tunnel:
#   ssh -N -L 3002:127.0.0.1:3002 -L 2222:127.0.0.1:2222 nixos@192.168.178.5
#
# The first admin account (`nixos`) is created once on the first start. Its
# generated password is stored on the host at:
#   /var/lib/gitea/secrets/admin_password
{ config, lib, pkgs, ... }:

let
  cfg = config.myGitea;
  stateDir = "/var/lib/gitea";
  secretDir = "${stateDir}/secrets";
  adminPasswordFile = "${secretDir}/admin_password";
  adminUser = "nixos";
  adminEmail = "nixos@localhost";

  createAdmin = pkgs.writeShellApplication {
    name = "gitea-create-admin";
    runtimeInputs = [ pkgs.gitea pkgs.gnugrep pkgs.coreutils ];
    text = ''
      if gitea admin user list 2>/dev/null | grep -qE '(^|[[:space:]])${adminUser}([[:space:]]|$)'; then
        exit 0
      fi
      password="$(cat ${adminPasswordFile})"
      gitea admin user create \
        --username ${adminUser} \
        --email ${adminEmail} \
        --password "$password" \
        --admin \
        --must-change-password=false
    '';
  };
in
{
  options.myGitea = {
    enable = lib.mkEnableOption "Gitea git forge on the NixOS host";

    port = lib.mkOption {
      type = lib.types.port;
      default = 3002;
      description = "TCP port for the Gitea web UI and API.";
    };

    sshPort = lib.mkOption {
      type = lib.types.port;
      default = 2222;
      description = "TCP port for Gitea's built-in git-over-SSH server.";
    };

    bindAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = ''
        Address for the Gitea web UI and built-in SSH server. The default keeps
        them on loopback; use an SSH tunnel or a reverse proxy instead of
        exposing them to the LAN.
      '';
    };

    openFirewall = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Open the web and SSH ports in the host firewall.";
    };
  };

  config = lib.mkIf cfg.enable {
    services.gitea = {
      enable = true;
      appName = "Gitea";
      stateDir = stateDir;

      settings = {
        server = {
          PROTOCOL = "http";
          HTTP_ADDR = cfg.bindAddress;
          HTTP_PORT = cfg.port;
          DOMAIN = cfg.bindAddress;
          ROOT_URL = "http://${cfg.bindAddress}:${toString cfg.port}/";
          SSH_DOMAIN = cfg.bindAddress;
          SSH_PORT = cfg.sshPort;
          SSH_LISTEN_HOST = cfg.bindAddress;
          SSH_LISTEN_PORT = cfg.sshPort;
          START_SSH_SERVER = true;
          BUILTIN_SSH_SERVER_USER = "git";
          DISABLE_SSH = false;
        };

        service = {
          DISABLE_REGISTRATION = true;
        };

        repository = {
          DEFAULT_BRANCH = "main";
        };
      };
    };

    networking.firewall = lib.mkIf cfg.openFirewall {
      allowedTCPPorts = [ cfg.port cfg.sshPort ];
    };

    systemd.services.gitea-secrets = {
      description = "Generate Gitea admin password";
      wantedBy = [ "multi-user.target" ];
      before = [ "gitea.service" ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
      };
      script = ''
        set -euo pipefail
        ${pkgs.coreutils}/bin/install -d -m 0700 -o gitea -g gitea "${secretDir}"
        if [ ! -s "${adminPasswordFile}" ]; then
          (umask 077; ${pkgs.openssl}/bin/openssl rand -base64 32 \
            | ${pkgs.coreutils}/bin/tr -d '/+=\n' \
            | ${pkgs.coreutils}/bin/cut -c1-28 > "${adminPasswordFile}")
        fi
        ${pkgs.coreutils}/bin/chown gitea:gitea "${adminPasswordFile}"
        ${pkgs.coreutils}/bin/chmod 0600 "${adminPasswordFile}"
      '';
    };

    systemd.services.gitea-admin = {
      description = "Create the initial Gitea admin user";
      wantedBy = [ "multi-user.target" ];
      after = [ "gitea.service" ];
      wants = [ "gitea.service" "gitea-secrets.service" ];
      environment = {
        USER = "gitea";
        HOME = stateDir;
        GITEA_WORK_DIR = stateDir;
        GITEA_CUSTOM = "${stateDir}/custom";
      };
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        User = "gitea";
        Group = "gitea";
        WorkingDirectory = stateDir;
        ExecStart = "${createAdmin}/bin/gitea-create-admin";
      };
    };
  };
}
