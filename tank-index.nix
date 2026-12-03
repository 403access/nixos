# Read-only file index for /mnt/tank, with Prometheus and Grafana in Docker.
#
# The indexer container mounts tank read-only and writes only its SQLite index
# to a Docker volume.  Prometheus and the indexer share an internal network
# with no egress; Grafana is the only container that can be reached from the
# host, on 127.0.0.1 only.
#
# The stack files are copied from this repository into
# ${myServices.dataRoot}/tank-index on every start, so `nixos-rebuild switch`
# updates the dashboards and the indexer.  The Grafana admin password is
# generated once and kept outside the Nix store.
{ config, lib, pkgs, ... }:

let
  cfg = config.myTankIndex;
  stack = ./services/templates/tank-index;
  projectDir = "${config.myServices.dataRoot}/tank-index";
  compose = "${pkgs.docker-compose}/bin/docker-compose "
    + "--project-directory ${projectDir} -f ${projectDir}/compose.yaml";
  # Datasette reads the snapshot produced by the explorer, so enabling it
  # always starts the explorer profile as well.
  explorerActive = cfg.explorerEnable || cfg.datasetteEnable;
  profiles = lib.concatStringsSep " " (
    lib.optional explorerActive "--profile explorer"
    ++ lib.optional cfg.datasetteEnable "--profile datasette"
  );
  watchdogServices = [ "indexer" "mcp" "mcp-proxy" "prometheus" "grafana" "blackbox" ]
    ++ lib.optionals explorerActive [ "explorer" "explorer-proxy" ]
    ++ lib.optionals cfg.datasetteEnable [ "datasette" "datasette-proxy" ];
  watchdog = pkgs.writeShellApplication {
    name = "tank-index-watchdog";
    runtimeInputs = with pkgs; [
      coreutils
      curl
      docker
      docker-compose
      python3
    ];
    text = builtins.readFile ./scripts/tank-index-watchdog.sh;
  };

  start = pkgs.writeShellScript "tank-index-start" ''
    set -euo pipefail

    ${pkgs.coreutils}/bin/install -d -m 0750 -o root -g root "${projectDir}"
    # Replace the runtime copy so removed dashboards and config do not linger.
    # ``secrets/`` is excluded: the generated password must survive rebuilds.
    ${pkgs.rsync}/bin/rsync -a --delete --exclude '/secrets/' \
      --chmod=D755,F644 "${stack}/" "${projectDir}/"
    ${pkgs.coreutils}/bin/chown -R root:root "${projectDir}"

    ${pkgs.coreutils}/bin/install -d -m 0700 -o root -g root "${projectDir}/secrets"
    if [ ! -s "${projectDir}/secrets/grafana_admin_password" ]; then
      (umask 077; ${pkgs.openssl}/bin/openssl rand -base64 32 \
        > "${projectDir}/secrets/grafana_admin_password")
    fi
    # Compose preserves the host mode for file secrets and Grafana runs as
    # UID 472; the directory stays 0700 root, so host users cannot read it.
    ${pkgs.coreutils}/bin/chmod 0644 "${projectDir}/secrets/grafana_admin_password"

    if ! ${pkgs.util-linux}/bin/mountpoint -q "${cfg.tankPath}"; then
      printf 'tank-index: %s is not mounted; refusing to index an empty path\n' \
        "${cfg.tankPath}" >&2
      exit 1
    fi

    exec ${compose} ${profiles} up -d --build --remove-orphans
  '';
in
{
  options.myTankIndex = {
    enable = lib.mkEnableOption "read-only tank file index with Prometheus and Grafana";

    port = lib.mkOption {
      type = lib.types.port;
      default = 3000;
      description = "Loopback TCP port for the Grafana web UI.";
    };

    mcpPort = lib.mkOption {
      type = lib.types.port;
      default = 9109;
      description = "Loopback TCP port for the MCP server.";
    };

    aiExtract = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Extract text and metadata from file contents.";
    };

    aiEmbed = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Build local multilingual embeddings for hybrid search.";
    };

    aiOcr = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        Run Tesseract on images and scanned PDFs.  This is the slowest phase;
        set to false to finish the text/PDF/Office pass much sooner.
      '';
    };

    aiSensitiveFilter = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        Skip content that looks like credentials (private keys, passwords,
        PINs/TANs, seed phrases, card data) and purge already-indexed matches.
        Disabling this exposes those documents to MCP clients.
      '';
    };

    aiOcrImages = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Run OCR on images as well as PDF pages.";
    };

    aiExcludeSensitive = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Exclude common credential containers from content indexing.";
    };

    aiExcludeGenerated = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        Exclude generated trees (node_modules, .git, build, dist, virtualenvs,
        caches) from content indexing.  Metadata remains indexed.
      '';
    };

    aiExcludeNames = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "Extra path segment names excluded from content indexing.";
    };

    aiExcludePaths = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = "Extra relative path prefixes excluded from content indexing.";
    };

    aiHardlinkDedupe = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Extract one path per hard-linked inode and skip duplicate paths.";
    };

    aiReport = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Write the small reporting database used by the Grafana SQLite datasource.";
    };

    aiMaxFileMB = lib.mkOption {
      type = lib.types.ints.positive;
      default = 100;
      description = "Maximum file size for content extraction (media metadata is still read).";
    };

    aiOcrProvider = lib.mkOption {
      type = lib.types.enum [ "tesseract" "ocrlab" ];
      default = "tesseract";
      description = ''
        OCR backend. `ocrlab` sends each rendered page to the local OCR Lab
        HTTP API and falls back to Tesseract when it is unreachable. The two
        containers must share a Docker network for this to resolve.
      '';
    };

    aiOcrUrl = lib.mkOption {
      type = lib.types.str;
      default = "http://ocr-lab:8790";
      description = "OCR Lab base URL for the opt-in provider.";
    };

    aiOcrEngine = lib.mkOption {
      type = lib.types.str;
      default = "tesseract";
      description = "Engine id sent to OCR Lab when aiOcrProvider = ocrlab.";
    };

    tankPath = lib.mkOption {
      type = lib.types.str;
      default = "/mnt/tank";
      description = "Host path mounted read-only into the indexer.";
    };

    scanInterval = lib.mkOption {
      type = lib.types.str;
      default = "12h";
      description = ''
        Time between full index scans.  Accepts seconds or a suffix such as
        `30m`, `12h` or `1d`.
      '';
    };

    explorerEnable = lib.mkEnableOption ''
      the Index Explorer visualisation lab (projector, clusters, ten aggregate
      visualisation variants, chunk browser, retrieval comparison and query
      traces) on a loopback port
    '';

    explorerPort = lib.mkOption {
      type = lib.types.port;
      default = 3010;
      description = "Loopback TCP port for Index Explorer.";
    };

    explorerSample = lib.mkOption {
      type = lib.types.ints.positive;
      default = 12000;
      description = ''
        Number of embedded chunks in the projection sample.  Larger samples
        show more structure but make UMAP/t-SNE builds slower; the complete
        index remains available in the chunk browser and Datasette.
      '';
    };

    explorerRefreshHours = lib.mkOption {
      type = lib.types.float;
      default = 24.0;
      description = ''
        Hours between automatic atlas rebuilds.  Set to 0 to rebuild only when
        requested from the UI or the HTTP API.
      '';
    };

    datasetteEnable = lib.mkEnableOption ''
      Datasette, a generic SQL browser over a consistent snapshot of the
      index.  It is published on its own loopback port and implies
      `explorerEnable` because the explorer writes the snapshot
    '';

    datasettePort = lib.mkOption {
      type = lib.types.port;
      default = 3011;
      description = "Loopback TCP port for Datasette.";
    };

    watchdogEnable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        Run a small root watchdog every few minutes.  It inspects Docker
        health, the indexer queue state and the explorer build, logs actions,
        and restarts a container (with a cooldown) when it is unhealthy or
        stuck.  Prometheus/Grafana remain the long-term metrics store.
      '';
    };

    watchdogInterval = lib.mkOption {
      type = lib.types.str;
      default = "2min";
      description = "systemd timer interval for the watchdog.";
    };

    watchdogCooldown = lib.mkOption {
      type = lib.types.ints.positive;
      default = 600;
      description = "Seconds before the watchdog may restart the same service again.";
    };

    watchdogDryRun = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Log what the watchdog would do without restarting anything.";
    };
  };

  config = lib.mkIf cfg.enable {
    # The stack lives under myServices.dataRoot next to the other projects.
    myServices.enable = lib.mkDefault true;
    virtualisation.docker.enable = lib.mkDefault true;

    systemd.services.tank-index = {
      description = "Tank file index, Prometheus and Grafana (Docker)";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" "zfs-mount.service" ];
      after = [ "docker.service" "network-online.target" "zfs-mount.service" ];
      requires = [ "docker.service" ];

      environment = {
        TANK_PATH = cfg.tankPath;
        GRAFANA_PORT = toString cfg.port;
        MCP_PORT = toString cfg.mcpPort;
        EXPLORER_PORT = toString cfg.explorerPort;
        EXPLORER_SAMPLE = toString cfg.explorerSample;
        EXPLORER_REFRESH_HOURS = toString cfg.explorerRefreshHours;
        DATASETTE_PORT = toString cfg.datasettePort;
        SCAN_INTERVAL = cfg.scanInterval;
        AI_EXTRACT = if cfg.aiExtract then "1" else "0";
        AI_EMBED = if cfg.aiEmbed then "1" else "0";
        AI_OCR = if cfg.aiOcr then "1" else "0";
        AI_OCR_IMAGES = if cfg.aiOcrImages then "1" else "0";
        AI_OCR_PROVIDER = cfg.aiOcrProvider;
        AI_OCR_URL = cfg.aiOcrUrl;
        AI_OCR_ENGINE = cfg.aiOcrEngine;
        AI_OCR_LAB_FALLBACK = "1";
        AI_SENSITIVE_FILTER = if cfg.aiSensitiveFilter then "1" else "0";
        AI_EXCLUDE_SENSITIVE = if cfg.aiExcludeSensitive then "1" else "0";
        AI_EXCLUDE_GENERATED = if cfg.aiExcludeGenerated then "1" else "0";
        AI_EXCLUDE_NAMES = lib.concatStringsSep "," cfg.aiExcludeNames;
        AI_EXCLUDE_PATHS = lib.concatStringsSep "," cfg.aiExcludePaths;
        AI_HARDLINK_DEDUPE = if cfg.aiHardlinkDedupe then "1" else "0";
        AI_REPORT = if cfg.aiReport then "1" else "0";
        AI_REPORT_PATH = "/report/report.db";
        AI_MAX_FILE_BYTES = toString (cfg.aiMaxFileMB * 1024 * 1024);
      };

      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = start;
        ExecStop = "${compose} ${profiles} down --remove-orphans";
        TimeoutStartSec = "15min";
        TimeoutStopSec = "2min";
        Restart = "on-failure";
        RestartSec = "30s";
      };
    };

    systemd.services.tank-index-watchdog = lib.mkIf cfg.watchdogEnable {
      description = "Watchdog for the tank-index AI stack";
      wants = [ "tank-index.service" ];
      after = [ "docker.service" "tank-index.service" ];
      environment = {
        TANK_PROJECT_DIR = projectDir;
        TANK_COMPOSE_BIN = "${pkgs.docker-compose}/bin/docker-compose";
        TANK_PROFILES = profiles;
        TANK_SERVICES = lib.concatStringsSep " " watchdogServices;
        TANK_PATH = cfg.tankPath;
        GRAFANA_PORT = toString cfg.port;
        MCP_PORT = toString cfg.mcpPort;
        EXPLORER_PORT = toString cfg.explorerPort;
        DATASETTE_PORT = toString cfg.datasettePort;
        WATCHDOG_COOLDOWN = toString cfg.watchdogCooldown;
        WATCHDOG_DRY_RUN = if cfg.watchdogDryRun then "1" else "0";
      };
      serviceConfig = {
        Type = "oneshot";
        User = "root";
        StateDirectory = "tank-index-watchdog";
        LogsDirectory = "tank-index-watchdog";
        ExecStart = "${watchdog}/bin/tank-index-watchdog";
        Nice = 10;
        PrivateTmp = true;
        ProtectHome = true;
        ProtectSystem = "full";
      };
    };

    systemd.timers.tank-index-watchdog = lib.mkIf cfg.watchdogEnable {
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "2min";
        OnUnitActiveSec = cfg.watchdogInterval;
        Unit = "tank-index-watchdog.service";
      };
    };
  };
}
