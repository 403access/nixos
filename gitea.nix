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
  rootUrl = if cfg.publicUrl != null then cfg.publicUrl
    else "http://${cfg.domain}:${toString cfg.port}/";

  tailscaleServeScript = pkgs.writeShellScript "gitea-tailscale-serve" ''
    set +e
    output=$(${pkgs.tailscale}/bin/tailscale serve --bg \
      --https=${toString cfg.tailscaleServe.httpsPort} \
      http://127.0.0.1:${toString cfg.port} 2>&1)
    code=$?
    printf '%s\n' "$output"
    if [ "$code" -eq 0 ]; then
      exit 0
    fi
    case "$output" in
      *"Logged out."*|*"logged out"*|*"not logged in"*)
        echo "Tailscale is logged out; skipping serve setup." >&2
        exit 0
        ;;
    esac
    exit "$code"
  '';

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
        Address for the Gitea web UI. The default keeps it on loopback; use an
        SSH tunnel, Tailscale, or a reverse proxy instead of exposing it to the
        LAN.
      '';
    };

    sshBindAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = ''
        Address for Gitea's built-in git-over-SSH server. Keep this on loopback
        unless git-over-SSH should be reachable from another interface.
      '';
    };

    domain = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = "Host name written into Gitea's generated web and SSH URLs.";
    };

    openFirewall = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Open the web and SSH ports in the host firewall.";
    };

    publicUrl = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "https://nixos.tail8e6471.ts.net:9443/";
      description = ''
        External base URL with trailing slash, written into Gitea's ROOT_URL.
        Set this when Gitea is served over HTTPS (Tailscale Serve or another
        reverse proxy); OIDC authentication sources require an HTTPS callback.
        When null, `http://<domain>:<port>/` is used.
      '';
    };

    tailscaleServe = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = ''
          Publish the Gitea web UI through Tailscale Serve with automatic
          HTTPS. Requires `services.tailscale` and HTTPS certificates for the
          tailnet. The loopback listener and the direct HTTP port stay
          available for Coolify and existing callers.
        '';
      };

      httpsPort = lib.mkOption {
        type = lib.types.port;
        default = 9443;
        description = "Tailscale Serve HTTPS port for the Gitea web UI.";
      };
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = cfg.publicUrl == null || lib.hasSuffix "/" cfg.publicUrl;
        message = "myGitea.publicUrl must end with a trailing slash.";
      }
      {
        assertion = !(cfg.tailscaleServe.enable && cfg.publicUrl == null);
        message = "myGitea.publicUrl is required when tailscaleServe.enable is true.";
      }
    ];

    services.gitea = {
      enable = true;
      appName = "Gitea";
      stateDir = stateDir;

      settings = {
        server = {
          # The listener stays plain HTTP; TLS terminates at Tailscale Serve.
          PROTOCOL = "http";
          HTTP_ADDR = cfg.bindAddress;
          HTTP_PORT = cfg.port;
          DOMAIN = cfg.domain;
          ROOT_URL = rootUrl;
          SSH_DOMAIN = cfg.domain;
          SSH_PORT = cfg.sshPort;
          SSH_LISTEN_HOST = cfg.sshBindAddress;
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

        webhook = {
          # Coolify runs on loopback (127.0.0.1:8001). Keep external webhooks
          # allowed, and explicitly permit loopback targets for local hooks.
          ALLOWED_HOST_LIST = "external,loopback";
        };
      };
    };

    networking.firewall = lib.mkMerge [
      (lib.mkIf cfg.openFirewall {
        allowedTCPPorts = [ cfg.port cfg.sshPort ];
      })
      # Allow Coolify's deployment helper container on the `coolify` Docker
      # network to clone repositories over HTTP. LAN traffic is still blocked.
      (lib.mkIf (cfg.bindAddress != "127.0.0.1") {
        extraCommands = ''
          iptables -w -A nixos-fw -s 172.22.0.0/16 -p tcp --dport ${toString cfg.port} -j nixos-fw-accept
        '';
      })
    ];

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

    systemd.services.gitea-tailscale-serve = lib.mkIf
      (cfg.tailscaleServe.enable && config.services.tailscale.enable)
      {
        description = "Expose Gitea through Tailscale Serve";
        wantedBy = [ "multi-user.target" ];
        after = [
          "tailscaled.service"
          "gitea.service"
          "network-online.target"
        ];
        wants = [
          "gitea.service"
          "network-online.target"
        ];
        serviceConfig = {
          Type = "oneshot";
          RemainAfterExit = true;
          Restart = "on-failure";
          RestartSec = 30;
          ExecStart = tailscaleServeScript;
        };
      };
  };
}
