# Outbound-only SMTP relay to a Strato mailbox.
#
# Postfix accepts mail from the host, Docker bridge containers and the tailnet
# on port 587, enforces the configured sender domains and relays everything to
# smtp.strato.de with STARTTLS and SASL authentication. It does not accept
# inbound mail and does not deliver locally.
#
# The Strato password never lives in the Nix store or in this repository. Write
# it on the host to /var/lib/mail-relay/secrets/upstream_password (root:root
# 0600); `mail-relay-auth.service` compiles the Postfix SASL map from that file.
# The nixos-control API/web dashboard shows the queue, relayed mail, bounces and
# analysis via `GET /api/mail-relay`. See docs/mail-relay.md.
{ config, lib, pkgs, options, ... }:

let
  cfg = config.myMailRelay;
  stateDir = "/var/lib/mail-relay";
  secretDir = "${stateDir}/secrets";
  saslPasswdMap = "${secretDir}/upstream_sasl_passwd";
  submissionPort = 587;

  # Nixpkgs 26.x replaced the flat postfix options and `config` with
  # `settings.main` / `settings.master`; keep the module usable on both the
  # host's 25.05 tree and newer nixpkgs checkouts.
  postfixSettingsApi = options.services.postfix ? settings;

  senderAccessFile = pkgs.writeText "postfix-sender-access" (
    lib.concatMapStringsSep "\n"
      (domain: "${domain} OK\n.${domain} OK\n@${domain} OK")
      cfg.allowedSenderDomains
    + "\n"
  );

  mainSettings = {
    smtpd_client_restrictions = "permit_mynetworks, reject";
    smtpd_sender_restrictions = "check_sender_access hash:/etc/postfix/sender_access, reject";
    smtpd_recipient_restrictions = "permit_mynetworks, reject";
    smtpd_relay_restrictions = "permit_mynetworks, reject";
    smtpd_helo_required = true;
    disable_vrfy_command = true;

    smtp_sasl_auth_enable = true;
    smtp_sasl_password_maps = "hash:${saslPasswdMap}";
    smtp_sasl_security_options = "noanonymous";
    smtp_sasl_tls_security_options = "noanonymous";
    smtp_sasl_mechanism_filter = "plain, login";
    smtp_tls_security_level = "secure";
    smtp_tls_note_starttls_offer = true;
  };

  commonSettings = {
    enable = true;
    enableSubmission = true;

    # Internal clients use the relay without SASL/TLS. Upstream delivery is
    # the authenticated, encrypted hop handled by the smtp client below.
    submissionOptions = {
      smtpd_tls_security_level = "none";
      smtpd_sasl_auth_enable = "no";
      smtpd_client_restrictions = "permit_mynetworks, reject";
      smtpd_recipient_restrictions = "permit_mynetworks, reject";
      smtpd_sender_restrictions = "check_sender_access hash:/etc/postfix/sender_access, reject";
      smtpd_relay_restrictions = "permit_mynetworks, reject";
      milter_macro_daemon_name = "ORIGINATING";
    };

    mapFiles.sender_access = senderAccessFile;
  };

  modernSettings = commonSettings // {
    settings = {
      main = mainSettings // {
        myhostname = cfg.hostname;
        relayhost = [ "[${cfg.upstreamHost}]:${toString cfg.upstreamPort}" ];
        mydestination = [ ];
        relay_domains = [ ];
        mynetworks = cfg.trustedNetworks;
      };
      # Keep the delivery agents outside the Postfix chroot so they can read
      # the host-local password map under /var/lib/mail-relay/secrets.
      master = {
        smtp.chroot = false;
        relay.chroot = false;
        submission.chroot = false;
      };
    };
  };

  legacySettings = commonSettings // {
    hostname = cfg.hostname;
    relayHost = cfg.upstreamHost;
    relayPort = cfg.upstreamPort;
    lookupMX = false;
    destination = [ ];
    networks = cfg.trustedNetworks;
    config = mainSettings;
    masterConfig = {
      smtp.chroot = false;
      relay.chroot = false;
      submission.chroot = false;
    };
  };
in
{
  options.myMailRelay = {
    enable = lib.mkEnableOption "outbound SMTP relay to a Strato mailbox";

    username = lib.mkOption {
      type = lib.types.str;
      example = "github@olimo.me";
      description = ''
        Strato mailbox login used for upstream SMTP authentication. This is
        normally the full mailbox email address, not the display name. It is
        written into the host-local SASL password map together with the
        password from `passwordFile`.
      '';
    };

    passwordFile = lib.mkOption {
      type = lib.types.str;
      default = "${secretDir}/upstream_password";
      defaultText = lib.literalExpression ''"/var/lib/mail-relay/secrets/upstream_password"'';
      description = ''
        Host file containing the Strato mailbox password. It is created empty
        (root:root 0600) on the first start if missing and is never copied into
        the Nix store. Restart `mail-relay-auth.service` and `postfix.service`
        after changing it.
      '';
    };

    upstreamHost = lib.mkOption {
      type = lib.types.str;
      default = "smtp.strato.de";
      description = "Upstream SMTP host that receives relayed mail.";
    };

    upstreamPort = lib.mkOption {
      type = lib.types.port;
      default = 587;
      description = ''
        Upstream SMTP submission port. Port 587 uses STARTTLS; certificate
        verification is mandatory via `smtp_tls_security_level = secure`.
      '';
    };

    hostname = lib.mkOption {
      type = lib.types.str;
      default = "nixos.tail8e6471.ts.net";
      description = "FQDN announced by Postfix in its HELO/EHLO and Received headers.";
    };

    allowedSenderDomains = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      example = [ "olimo.me" ];
      description = ''
        Domains accepted in the envelope sender (MAIL FROM). Senders outside
        these domains are rejected before the message is queued. Add every
        domain the Strato mailbox is allowed to send as.
      '';
    };

    trustedNetworks = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [
        "127.0.0.0/8"
        "::1/128"
        "172.16.0.0/12"
        "100.64.0.0/10"
      ];
      description = ''
        Postfix `mynetworks`: clients permitted to relay without authorizing to
        the local relay. Defaults to loopback, Docker bridge subnets and the
        Tailscale CGNAT range. The NixOS firewall still blocks LAN clients.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = cfg.username != "" && !(lib.hasInfix ":" cfg.username);
        message = "myMailRelay.username must be a non-empty Strato mailbox address without ':'.";
      }
      {
        assertion = cfg.allowedSenderDomains != [ ];
        message = "myMailRelay.allowedSenderDomains must list at least one sender domain.";
      }
      {
        assertion = lib.all (domain: domain != "" && !(lib.hasInfix "\n" domain)) cfg.allowedSenderDomains;
        message = "myMailRelay.allowedSenderDomains entries must be non-empty single-line domains.";
      }
    ];

    services.postfix = if postfixSettingsApi then modernSettings else legacySettings;

    # Compile the SASL password map from the host-local secret. Running as a
    # separate unit keeps the password out of the Nix store and makes rotation
    # a simple restart of this unit plus Postfix.
    systemd.services.mail-relay-auth = {
      description = "Build the Strato SASL map for the mail relay";
      wantedBy = [ "multi-user.target" ];
      before = [ "postfix.service" ];
      wants = [ "postfix-setup.service" ];
      after = [ "postfix-setup.service" ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
      };
      script = ''
        set -euo pipefail
        ${pkgs.coreutils}/bin/install -d -m 0700 -o root -g root "${secretDir}"
        if [ ! -s "${cfg.passwordFile}" ]; then
          if [ ! -e "${cfg.passwordFile}" ]; then
            ${pkgs.coreutils}/bin/install -m 0600 -o root -g root /dev/null "${cfg.passwordFile}"
          fi
          echo "mail-relay: write the Strato mailbox password to ${cfg.passwordFile} (root:root 0600), then restart mail-relay-auth.service and postfix.service" >&2
          exit 1
        fi
        password="$(${pkgs.coreutils}/bin/tr -d '\r\n' < "${cfg.passwordFile}")"
        if [ -z "$password" ]; then
          echo "mail-relay: ${cfg.passwordFile} is empty" >&2
          exit 1
        fi

        tmp="$(${pkgs.coreutils}/bin/mktemp "${secretDir}/.upstream_sasl_passwd.XXXXXX")"
        trap '${pkgs.coreutils}/bin/rm -f "$tmp"' EXIT
        umask 027
        ${pkgs.coreutils}/bin/printf '[%s]:%s %s:%s\n' \
          "${cfg.upstreamHost}" "${toString cfg.upstreamPort}" "${cfg.username}" "$password" > "$tmp"
        ${pkgs.coreutils}/bin/install -m 0640 -o root -g postfix "$tmp" "${saslPasswdMap}"
        ${pkgs.coreutils}/bin/rm -f "$tmp"
        trap - EXIT

        ${pkgs.postfix}/bin/postmap "${saslPasswdMap}"
        ${pkgs.coreutils}/bin/chown root:postfix "${saslPasswdMap}.db"
        ${pkgs.coreutils}/bin/chmod 0640 "${saslPasswdMap}.db"
      '';
    };

    systemd.services.postfix = {
      wants = [ "mail-relay-auth.service" ];
      requires = [ "mail-relay-auth.service" ];
      after = [ "mail-relay-auth.service" ];
    };

    # The firewall denies LAN access to Postfix by default. Docker bridge
    # containers need an explicit rule for the submission port; the tailnet is
    # already trusted through `networking.firewall.trustedInterfaces`.
    networking.firewall.extraCommands = ''
      iptables -w -A nixos-fw -s 172.16.0.0/12 -p tcp --dport ${toString submissionPort} -j nixos-fw-accept
    '';
  };
}
