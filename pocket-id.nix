# Pocket ID: self-hosted OpenID Connect identity provider for SSO.
#
# Runs natively via the NixOS `services.pocket-id` module and listens on
# loopback. HTTPS is published only inside the tailnet through Tailscale Serve
# by default (port 8443; port 443 is used by nixos-control). All browsers and
# OIDC clients must use `publicUrl` as the issuer, so it must match the
# Tailscale DNS name and Serve HTTPS port unless published through another
# reverse proxy.
#
# State lives in /var/lib/pocket-id (SQLite data under data/, cache under
# cache/). The ENCRYPTION_KEY is generated once at
# /var/lib/pocket-id/secrets/encryption_key; back it up with the database.
# See docs/sso.md.
{ config, lib, pkgs, ... }:

let
  cfg = config.myPocketId;
  stateDir = "/var/lib/pocket-id";
  secretDir = "${stateDir}/secrets";
  encryptionKeyFile = "${secretDir}/encryption_key";
  serveEnabled = cfg.tailscaleServe.enable && config.services.tailscale.enable;

  tailscaleServeScript = pkgs.writeShellScript "pocket-id-tailscale-serve" ''
    set +e
    output=$(${pkgs.tailscale}/bin/tailscale serve --bg \
      --https=${toString cfg.tailscaleServe.httpsPort} \
      http://${cfg.bindAddress}:${toString cfg.port} 2>&1)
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
in
{
  options.myPocketId = {
    enable = lib.mkEnableOption "Pocket ID OIDC identity provider on the NixOS host";

    port = lib.mkOption {
      type = lib.types.port;
      default = 1411;
      description = "Loopback TCP port for Pocket ID.";
    };

    bindAddress = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = ''
        Address Pocket ID listens on. Keep the default loopback address and
        publish through Tailscale Serve or another reverse proxy.
      '';
    };

    publicUrl = lib.mkOption {
      type = lib.types.str;
      default = "https://nixos.tail8e6471.ts.net:8443";
      example = "https://id.intern.olimo.me";
      description = ''
        Public issuer URL, without a trailing slash or path. This URL is the
        OIDC issuer, its hostname is the WebAuthn RP ID for passkeys, and
        Pocket ID requires it to match the address bar origin. Changing the
        hostname after setup invalidates existing passkeys; changing the URL or
        port requires updating all OIDC clients. It must be HTTPS: Pocket ID
        rejects http callback URLs except for localhost. When using Tailscale
        Serve it must use the machine's tailnet DNS name and
        `tailscaleServe.httpsPort`.
      '';
    };

    tailscaleServe = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = ''
          Publish Pocket ID through Tailscale Serve with automatic HTTPS.
          Requires `services.tailscale` and HTTPS certificates for the
          tailnet. Port 443 is already used by nixos-control.
        '';
      };

      httpsPort = lib.mkOption {
        type = lib.types.port;
        default = 8443;
        description = "Tailscale Serve HTTPS port for Pocket ID.";
      };
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = !(lib.hasSuffix "/" cfg.publicUrl);
        message = "myPocketId.publicUrl must not have a trailing slash.";
      }
    ];

    services.pocket-id = {
      enable = true;
      dataDir = stateDir;
      credentials = {
        ENCRYPTION_KEY = encryptionKeyFile;
      };
      settings = {
        APP_URL = cfg.publicUrl;
        HOST = cfg.bindAddress;
        PORT = toString cfg.port;
        TRUST_PROXY = true;
        ANALYTICS_DISABLED = true;
        # Private IdP: only admins create users. Treat addresses as verified so
        # OIDC clients such as Coolify can trust the email claim.
        # Application-level settings (including EMAILS_VERIFIED) are only read
        # from the environment when UI config is disabled; otherwise Pocket ID
        # uses the database-stored app config and ignores these env vars.
        UI_CONFIG_DISABLED = "true";
        ALLOW_USER_SIGNUPS = "disabled";
        EMAILS_VERIFIED = "true";
        VERSION_CHECK_DISABLED = "true";
        # Required for OIDC redirect URIs except localhost. Pocket ID 2.x
        # still defaults this to true, so pin it explicitly until nixpkgs
        # ships v3.
        ALLOW_INSECURE_CALLBACK_URLS = "false";
      };
    };

    # Generate the encryption key before Pocket ID's first start. The NixOS
    # module runs the service as the pocket-id user and loads ENCRYPTION_KEY
    # through systemd credentials from this file. The pocket-id group keeps it
    # readable for the CLI used in account recovery.
    systemd.services.pocket-id-secrets = {
      description = "Generate Pocket ID encryption key";
      wantedBy = [ "multi-user.target" ];
      before = [ "pocket-id.service" ];
      after = [ "systemd-tmpfiles-setup.service" ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
      };
      script = ''
        set -euo pipefail
        ${pkgs.coreutils}/bin/install -d -m 0750 -o root -g pocket-id "${secretDir}"
        if [ ! -s "${encryptionKeyFile}" ]; then
          (umask 027; ${pkgs.openssl}/bin/openssl rand -base64 32 \
            | ${pkgs.coreutils}/bin/tr -d '\n' > "${encryptionKeyFile}")
        fi
        ${pkgs.coreutils}/bin/chown root:pocket-id "${encryptionKeyFile}"
        ${pkgs.coreutils}/bin/chmod 0640 "${encryptionKeyFile}"
      '';
    };

    systemd.services.pocket-id = {
      wants = [ "pocket-id-secrets.service" ];
      after = [ "pocket-id-secrets.service" ];
    };

    systemd.services.pocket-id-tailscale-serve = lib.mkIf serveEnabled {
      description = "Expose Pocket ID through Tailscale Serve";
      wantedBy = [ "multi-user.target" ];
      after = [
        "tailscaled.service"
        "pocket-id.service"
        "network-online.target"
      ];
      wants = [
        "pocket-id.service"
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

    # Coolify and other Docker services resolve publicUrl to the tailnet
    # address and connect from Docker bridge subnets. The host firewall only
    # trusts tailscale0 by default, so allow the Serve HTTPS port from Docker.
    networking.firewall.extraCommands = lib.mkIf serveEnabled ''
      iptables -w -A nixos-fw -s 172.16.0.0/12 -p tcp --dport ${toString cfg.tailscaleServe.httpsPort} -j nixos-fw-accept
    '';

    # Expose the CLI for account recovery (see docs/sso.md).
    environment.systemPackages = [ config.services.pocket-id.package ];
  };
}
