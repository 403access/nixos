# Edit this configuration file to define what should be installed on
# your system. Help is available in the configuration.nix(5) man page, on
# https://search.nixos.org/options and in the NixOS manual (`nixos-help`).

{ config, lib, pkgs, ... }:

{

  # === ZFS ===
  boot.supportedFilesystems = [ "zfs" ];
  #boot.kernelPackages = pkgs.linuxPackages_6_10;
  #boot.zfs.package = pkgs.zfsStable.compatibleLinuxPackages_6_10;
  boot.kernelModules = [ "zfs" "btusb" "hidp" "hid_apple" ];
  # Bluetooth for the Apple keyboard and Logitech peripherals.  This host has
  # no built-in adapter; a USB dongle or a wired Apple keyboard is required.
  hardware.bluetooth = {
    enable = true;
    powerOnBoot = true;
  };
  # The stock unit refuses to start when no adapter exists and is only wanted
  # by the passive bluetooth.target.  Start it at boot and reset the condition
  # so a USB dongle is detected when plugged in later.
  systemd.services.bluetooth = {
    wantedBy = lib.mkForce [ "multi-user.target" ];
    unitConfig.ConditionPathIsDirectory = lib.mkForce "";
  };
  boot.initrd.supportedFilesystems = [ "zfs" ];
  boot.initrd.kernelModules = [ "zfs" ];
  # Ensure your machine has a stable hostId (4 bytes hex string)
  networking.hostId = "c0debabe";
  # Automatically import your ZFS pool on boot
  boot.zfs.extraPools = [ "tank" ];

  # /mnt/tank is intentionally NOT declared in fileSystems.  ZFS mounts each
  # dataset from its own `mountpoint` property, so `nixos-rebuild` can never
  # format, empty or re-create it.  Do not add a fileSystems entry here and
  # never re-run install/install.sh against this disk: the installer now
  # refuses to touch a disk that carries ZFS data (see install/README.md).
  boot.zfs.forceImportRoot = true;  # da es kein root-pool ist
  boot.zfs.forceImportAll = true;    # erzwingt Import aller Pools
  # ZFS services
  services.zfs.trim.enable = true;
  services.zfs.autoScrub.enable = true;
  services.zfs = {
#    autoImport.enable = true;
    autoSnapshot.enable = false;  # unless you want snapshots
  };
#  fileSystems."/mnt/tank" = {
#    device = "tank";
#    fsType = "zfs";
#    options = [ "zfsutil" ];
#  };

  imports =
    [ # Include the results of the hardware scan.
      ./hardware-configuration.nix
      # Installation layout chosen by install/install.sh:
      # nixos (default), vm (Windows 11 VM), or dual (Windows dual boot).
      ./installation-mode.nix
      ./install
      ./nixos-control.nix
      ./nixos-control-web.nix
      ./input-leap-client.nix
      ./console-desktop.nix
      ./audio-bridge.nix
      ./ungoogled-chromium.nix
      ./jotta-cli.nix
      ./zfs.nix
      ./desktop
      ./sandbox
      ./services
      ./tank-index.nix
      ./harness.nix
      ./ocr-lab.nix
      ./gitea.nix
      ./coolify.nix
      ./verdaccio.nix
      ./zot.nix
      ./docker-cache.nix
      ./opencode.nix
      ./glitchtip.nix
      ./glitchtip-coolify-sync.nix
      ./pocket-id.nix
      ./gitea-coolify-bridge.nix
      ./npm-registry.nix
      ./mail-relay.nix
    ];

  # Choose the desktop profile.  `xfce` preserves the original setup;
  # `rice`, `plasma`, `hyprland`, and `gnome` are the themed alternatives.
  myDesktop = {
    enable = true;
    profile = "xfce";
    user = "nixos";
    # GTK theme family: "catppuccin" (default) or "whitesur".
    gtkTheme = "whitesur";
    whiteSur = {
      variant = "dark";      # light | dark
      accent = "blue";       # default | blue | purple | pink | red | orange | yellow | green | grey
      icons = true;          # WhiteSur icons; false keeps Papirus-Dark
      cursors = true;        # WhiteSur cursors; false keeps Catppuccin
      plank = true;          # WhiteSur Plank dock
    };
  };

  # Untrusted agents run in KVM microVMs, not in containers on the host kernel.
  mySandbox.enable = true;

  # Trusted project services run in Docker with per-project networks.
  myServices.enable = true;

  # Read-only file index of /mnt/tank with Prometheus and Grafana in Docker.
  # Grafana listens on 127.0.0.1:3000; the indexer never writes to the pool.
  myTankIndex = {
    enable = true;
    tankPath = "/mnt/tank";
    port = 3000;
    mcpPort = 9109;
    scanInterval = "12h";
    aiExtract = true;
    aiEmbed = true;
    aiOcr = true;
    aiOcrImages = true;
    aiSensitiveFilter = true;
    aiExcludeSensitive = true;
    aiExcludeGenerated = true;
    aiHardlinkDedupe = true;
    aiReport = true;
    aiMaxFileMB = 100;
    # Visualisation lab: compare UMAP/t-SNE/PCA, clusters, chunk browsing,
    # FTS/vector/hybrid retrieval and query traces against the same index.
    explorerEnable = true;
    explorerPort = 3010;
    explorerSample = 12000;
    explorerRefreshHours = 24.0;
    datasetteEnable = true;
    datasettePort = 3011;
    # Restart unhealthy or stuck stack services with a cooldown.
    watchdogEnable = true;
    watchdogInterval = "2min";
    watchdogCooldown = 600;
  };

  # Harness Open Source (gitness) in Docker on 127.0.0.1:3001. Git-over-SSH is
  # on 127.0.0.1:3022. Pipelines use a private rootless Docker daemon, not the
  # host socket; the admin password is generated in
  # /var/lib/projects/harness/secrets/admin_password. See docs/harness.md.
  myHarness = {
    enable = true;
    port = 3001;
    sshPort = 3022;
    pipelines.enable = true;
  };

  # CPU-first OCR benchmark on the same read-only pool. The dashboard, docs and
  # marketing site share 127.0.0.1:8790. Model engines are opt-in; Tesseract is
  # the always-available baseline.
  myOcrLab = {
    enable = true;
    tankPath = "/mnt/tank";
    port = 8790;
    tesseractLangs = "eng+deu";
    minicpm = false;
    jev = false;
    ocria = false;
    ocriaNano = false;
  };

  # Gitea on the host. HTTP listens on all interfaces so Coolify's Docker
  # network can reach it (and existing deployment clone URLs keep working);
  # the Tailscale HTTPS URL (9443) is the canonical ROOT_URL for browsers and
  # OIDC callbacks. Git SSH stays on loopback at 127.0.0.1:2222.
  myGitea = {
    enable = true;
    port = 3002;
    sshPort = 2222;
    bindAddress = "0.0.0.0";
    publicUrl = "https://nixos.tail8e6471.ts.net:9443/";
    tailscaleServe = {
      enable = true;
      httpsPort = 9443;
    };
  };

  # Coolify on the host (loopback dashboard 127.0.0.1:8001). It manages the
  # host Docker daemon over SSH; state lives in /data/coolify.
  myCoolify = {
    enable = true;
    port = 8001;
    realtimePort = 6001;
    terminalPort = 6002;
  };

  # Verdaccio private npm registry on the host. HTTP is published on the
  # Tailscale address so Tailscale and Coolify's Docker network can reach it
  # without exposing the Docker port to the LAN. State lives in /var/lib/verdaccio.
  myVerdaccio = {
    enable = true;
    port = 4873;
    bindAddress = "100.86.218.104";
    openid = {
      enable = true;
      clientId = "b37e2262-e7a7-49b2-9226-218bfd3b22de";
      # Keep the local htpasswd admin usable as break-glass for npm publish;
      # Pocket ID users still need the admins group.
      authorizedGroups = [ "admins" "admin" ];
    };
  };

  # Zot OCI registry, built-image store, BuildKit cache and upstream
  # Docker Hub/GHCR pull-through cache. HTTP is published on the Tailscale
  # address and exposed as https://zot.intern.olimo.me/ by olimo-me. Browser
  # login uses Pocket ID OIDC; local htpasswd users remain for CI/break-glass.
  # State lives in /var/lib/zot. See docs/container-registry.md and docs/sso.md.
  myZot = {
    enable = true;
    port = 5000;
    bindAddress = "100.86.218.104";
    publicUrl = "https://zot.intern.olimo.me";
    openid = {
      enable = true;
      clientId = "898357da-9fc6-49da-a67e-083588551530";
    };
  };

  # Safely prune unused Docker images and BuildKit cache weekly while keeping
  # active container images and a cache budget. See docs/container-registry.md.
  myDockerCache = {
    enable = true;
    imageUntil = "168h";
    buildCacheUntil = "168h";
    buildCacheKeep = "10GB";
  };

  # OpenCode server in hardened Docker on the host. HTTP is published on the
  # Tailscale address so Tailscale clients can connect without exposing it to
  # the LAN. State, workspace and the generated server password live in
  # /var/lib/opencode. See docs/opencode.md.
  myOpencode = {
    enable = true;
    port = 4096;
    bindAddress = "100.86.218.104";
  };

  # GlitchTip error tracking (Sentry-compatible) in hardened Docker on the
  # host. HTTP is published on the Tailscale address and canonical HTTPS is
  # https://glitchtip.intern.olimo.me/ via the olimo-me Caddy vhost. State,
  # uploads and generated secrets live in /var/lib/glitchtip. See
  # docs/glitchtip.md.
  myGlitchtip = {
    enable = true;
    port = 8002;
    bindAddress = "100.86.218.104";
    publicUrl = "https://glitchtip.intern.olimo.me";
    allowedHosts = [ "nixos.tail8e6471.ts.net" ];
    openid = {
      enable = true;
      clientId = "82b32d04-1840-400b-b939-dcee825e2757";
    };
  };

  # Keep real Coolify applications assigned to GlitchTip projects (documentation,
  # Storybook, static landing and demo apps are skipped). Tokens live in
  # /var/lib/glitchtip-coolify-sync/env. See docs/glitchtip.md.
  myGlitchtipCoolifySync = {
    enable = true;
    interval = "1min";
  };

  # Pocket ID identity provider (OIDC) for SSO. Loopback listener published
  # only inside the tailnet via Tailscale Serve HTTPS (8443; 443 is
  # nixos-control). State and the generated encryption key live under
  # /var/lib/pocket-id. See docs/sso.md.
  myPocketId = {
    enable = true;
    port = 1411;
    publicUrl = "https://nixos.tail8e6471.ts.net:8443";
    tailscaleServe = {
      enable = true;
      httpsPort = 8443;
    };
  };

  # Outbound-only SMTP relay to the Strato mailbox. Set the real Strato login
  # below and write its password to
  # /var/lib/mail-relay/secrets/upstream_password before sending mail. See
  # docs/mail-relay.md.
  myMailRelay = {
    enable = true;
    username = "replace-with-strato-mailbox@olimo.me";
    allowedSenderDomains = [ "olimo.me" ];
  };

  # Mirror Coolify deployment pipelines, deployed URLs and PR preview URLs into
  # Gitea commit statuses and PR comments. See docs/gitea-coolify-bridge.md.
  myGiteaCoolifyBridge.enable = true;

  # Route local npm/yarn/pnpm/bun/corepack builds on this host through the
  # Verdaccio registry above (session env vars plus root/nixos config files).
  myNpmRegistry.enable = true;

  nixpkgs.config.allowUnfree = true;

  # Use the systemd-boot EFI boot loader.
  boot.loader.systemd-boot.enable = true;
  boot.loader.efi.canTouchEfiVariables = true;

  # Sleep and power management
  #systemd.targets.sleep.enable = false;
  #systemd.targets.suspend.enable = false;
  #systemd.targets.hibernate.enable = false;
  #systemd.targets.hybrid-sleep.enable = false;

  #networking.hostName = "nixos"; # Define your hostname.

  networking.firewall = {
    enable = true;
    allowedTCPPorts = [ 3050 3389 ];
  }; 

  # Remote management API used by the iOS app. The server listens on
  # 127.0.0.1:8787 and is exposed over Tailscale Serve (HTTPS).
  services.nixos-control.enable = true;

  # Private networking for the phone and automatic HTTPS for the API.
  services.tailscale.enable = true;
  networking.firewall.trustedInterfaces = [ "tailscale0" ];

 networking.nameservers = [
     # Google DNS
     "8.8.8.8"
     "8.8.4.4"
  ];


  # Pick only one of the below networking options.
  # networking.wireless.enable = true;  # Enables wireless support via wpa_supplicant.
  # networking.networkmanager.enable = true;  # Easiest to use and most distros use this by default.

  # Set your time zone.
  time.timeZone = "Europe/Amsterdam";

  # Configure network proxy if necessary
  # networking.proxy.default = "http://user:password@proxy:port/";
  # networking.proxy.noProxy = "127.0.0.1,localhost,internal.domain";

  # Select internationalisation properties.
  # i18n.defaultLocale = "en_US.UTF-8";
  console = {
  #   font = "Lat2-Terminus16";
    keyMap = "de";
  #   useXkbConfig = true; # use xkb.options in tty.
  };

  # Enable Hyprland
  #programs.hyprland.enable = true;
  #programs.hyprland.xwayland.enable = true; 

#  environment.sessionVariables.WLR_NO_HARDWARE_CURSORS = "1";
#  environment.sessionVariables.NIXOS_OZONE_WL = "1";
#  hardware.nvidia.modesetting.enable = true;

  # Enable the X11 windowing system.  The selected desktop profile in
  # ./desktop owns the display manager, desktop environment and xrdp
  # window-manager command.
  services.xrdp.enable = true;

  systemd.targets.sleep.enable = lib.mkForce false;
  systemd.targets.suspend.enable = lib.mkForce false;
  systemd.targets.hibernate.enable = lib.mkForce false;
  systemd.targets.hybrid-sleep.enable = lib.mkForce false;

  powerManagement.enable = false;

systemd.sleep.extraConfig = ''
  AllowSuspend=no
  AllowHibernation=no
  AllowHybridSleep=no
  AllowSuspendThenHibernate=no
'';


#  systemd.extraConfig = {
#    "sleep.target" = {
#      wantedBy = [ ];
#      requiredBy = [ ];
#      aliases = [ ];
#    };
#    "suspend.target" = {
#      wantedBy = [ ];
#      requiredBy = [ ];
#      aliases = [ ];
#    };
#    "hibernate.target" = {
#      wantedBy = [ ];
#      requiredBy = [ ];
#      aliases = [ ];
#    };
#    "hybrid-sleep.target" = {
#      wantedBy = [ ];
#      requiredBy = [ ];
#      aliases = [ ];
#    };
#  };

  # Sleep and power management
  services.logind.extraConfig = ''
    HandleSuspendKey=ignore
    HandleLidSwitch=ignore
    HandleLidSwitchDocked=ignore
    IdleAction=ignore
  '';

# Known, accepted exposure: this exposes "/" read-write as user nixos and
  # /mnt/tank read-write as root.  It is left unchanged on purpose; read
  # SECURITY.md before widening it or adding users.
  services.samba = {
    enable = true;
    openFirewall = true;
    settings = {
      global = {
        "workgroup" = "WORKGROUP";
        "server string" = "NixOS Samba Server";
        "netbios name" = "nixos";
        "security" = "user";

        # macOS VFS extensions
        "vfs objects" = "catia fruit streams_xattr";
        "fruit:aappl" = "yes";
        "fruit:metadata" = "stream";
        "fruit:model" = "MacSamba";
        "fruit:posix_rename" = "yes";
        "fruit:veto_appledouble" = "no";
        "fruit:wipe_intentionally_left_blank_rf" = "yes";
        "fruit:delete_empty_adfiles" = "yes";

        # Enable Apple SMB2/SMB3 file locking and extended attribute support
        "ea support" = "yes";
        "store dos attributes" = "yes";
        "map archive" = "no";
        "map hidden" = "no";
        "map readonly" = "no";
        "map system" = "no";     
      };

      # Full System Share
      "root" = {
        "path" = "/";
        "browseable" = "yes";
        "read only" = "no";
        "guest ok" = "no";
        "force user" = "nixos";
      };

      # Dedicated Tank Share
      "tank" = {
        "path" = "/mnt/tank";
        "browseable" = "yes";
        "read only" = "no";
        "guest ok" = "no";
        "force user" = "root";
      };
    };
  };

  

  # Keyboard layout is set by the desktop module.

  # Enable CUPS to print documents.
  # services.printing.enable = true;

  # Enable sound.
  # services.pulseaudio.enable = true;
  # OR
  # services.pipewire = {
  #   enable = true;
  #   pulse.enable = true;
  # };

  # Enable touchpad support (enabled default in most desktopManager).
  # services.libinput.enable = true;

  # Define a user account. Don't forget to set a password with ‘passwd’.
    users.users.nixos = {
      isNormalUser = true;
      password = "nixos";
      extraGroups = [ "wheel" "networkmanager" "bluetooth" ]; # Enable ‘sudo’ for the user.
  #   packages = with pkgs; [
  #     tree
  #   ];
    };
    users.groups.bluetooth = { };

  # programs.firefox.enable = true;

# Enable nix-ld for dynamically linked executables like VS Code Server
  programs.nix-ld.enable = true;
  programs.nix-ld.libraries = with pkgs; [
    stdenv.cc.cc.lib
    zlib
    glibc
    openssl
    icu
    libxml2
    curl
  ];

  # List packages installed in system profile.
  # You can use https://search.nixos.org/ to find more packages (and options).
    environment.systemPackages = with pkgs; [
  #   vim # Do not forget to add an editor to edit configuration.nix! The Nano editor is also installed by default.
  #   wget
      wget git nano vim firefox
      sassc libsass
      glib glib.dev
      libxml2

      # virtual machine
      swtpm virtio-win qemu quickemu

      # remote access / management
      tailscale

      # hardware inspection (lspci, lsusb, ...)
      pciutils

      # backup
      jotta-cli
      rclone #rclone-ui

      # file system
      zfs
      gptfdisk

      # windows
      #wimtools
      wimlib ntfs3g gptfdisk util-linux parted

      # Bluetooth, e.g. for Logitech Mouse and Apple Keyboard
      solaar
      bluez

      vlc

      # Hyprland
#      kitty
#      wofi
#      waybar
#      kdePackages.dolphin
#      wl-clipboard
#      xdg-utils

#      (waybar.overrideAttrs (oldAttrs: {
#         mesonFlags = oldAttrs.mesonFlags ++ [ "-Dexperimental=true"];
#        })
#      )

     # Hyprland - Notifications are installed by the rice/hyprland profiles.
#     libnotify
     
     # Hyprland - Wallpaper
#    swww
    ];

  # The Windows VM is given every host thread (8 vCPUs). Keep the host's
  # system and user slices ahead of it whenever the host actually needs CPU or
  # I/O; weights only matter under contention, so the VM can still use all
  # cores while the host is idle.
  systemd.slices.machine.sliceConfig = {
    CPUWeight = 10;
    IOWeight = 10;
  };

# Hyprland configs
#security.polkit.enable = true;
#services.dbus.enable = true;
#xdg.portal.enable = true;
#xdg.portal.extraPortals = [
#pkgs.xdg-desktop-portal-hyprland
#];
#hardware.graphics.enable = true;

  # Some programs need SUID wrappers, can be configured further or are
  # started in user sessions.
  # programs.mtr.enable = true;
  # programs.gnupg.agent = {
  #   enable = true;
  #   enableSSHSupport = true;
  # };

  # List services that you want to enable:

  # Enable the OpenSSH daemon.
  # services.openssh.enable = true;
services.openssh = {
  enable = true;
  ports = [ 22 ];
  settings = {
    PasswordAuthentication = true;
    AllowUsers = null; # Allows all users by default. Can be [ "user1" "user2" ]
    UseDns = true;
    X11Forwarding = false;
    PermitRootLogin = "prohibit-password"; # "yes", "without-password", "prohibit-password", "forced-commands-only", "no"
  };
};

  # KSM zero-page merging for the Windows VM.  `hardware.ksm` only flips
  # /sys/kernel/mm/ksm/run, so set use_zero_pages and the scan rate explicitly.
  # This keeps QEMU RSS near 2 GiB for the 4 GiB guest at idle.
  systemd.services.ksm-zero-pages = {
    description = "Enable KSM with zero-page merging for the Windows VM";
    wantedBy = [ "multi-user.target" ];
    after = [ "local-fs.target" ];
    unitConfig.ConditionPathExists = "/sys/kernel/mm/ksm/run";
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
    };
    script = ''
      echo 1 > /sys/kernel/mm/ksm/run
      echo 1 > /sys/kernel/mm/ksm/use_zero_pages
      echo 500 > /sys/kernel/mm/ksm/pages_to_scan
      echo 50 > /sys/kernel/mm/ksm/sleep_millisecs
    '';
  };


  # Open ports in the firewall.
  # networking.firewall.allowedTCPPorts = [ ... ];
  # networking.firewall.allowedUDPPorts = [ ... ];
  # Or disable the firewall altogether.
  # networking.firewall.enable = false;

  # Copy the NixOS configuration file and link it from the resulting system
  # (/run/current-system/configuration.nix). This is useful in case you
  # accidentally delete configuration.nix.
  # system.copySystemConfiguration = true;

  # This option defines the first version of NixOS you have installed on this particular machine,
  # and is used to maintain compatibility with application data (e.g. databases) created on older NixOS versions.
  #
  # Most users should NEVER change this value after the initial install, for any reason,
  # even if you've upgraded your system to a new NixOS release.
  #
  # This value does NOT affect the Nixpkgs version your packages and OS are pulled from,
  # so changing it will NOT upgrade your system - see https://nixos.org/manual/nixos/stable/#sec-upgrading for how
  # to actually do that.
  #
  # This value being lower than the current NixOS release does NOT mean your system is
  # out of date, out of support, or vulnerable.
  #
  # Do NOT change this value unless you have manually inspected all the changes it would make to your configuration,
  # and migrated your data accordingly.
  #
  # For more information, see `man configuration.nix` or https://nixos.org/manual/nixos/stable/options#opt-system.stateVersion .
  system.stateVersion = "25.05"; # Did you read the comment?

}

