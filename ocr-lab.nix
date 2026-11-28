# OCR Lab: CPU-first OCR benchmarking on /mnt/tank, read-only.
#
# The stack files live in ./ocr-lab. They are copied to
# ${myServices.dataRoot}/ocr-lab on every start, so a rebuild updates the server,
# dashboard, docs and marketing site. Results live in the `ocr-data` Docker
# volume; the pool is mounted read-only.
{ config, lib, pkgs, ... }:

let
  cfg = config.myOcrLab;
  # Keep node_modules, benchmark output and local secrets out of the Nix store.
  stack = pkgs.lib.cleanSourceWith {
    src = ./ocr-lab;
    filter = path: _type:
      let
        base = baseNameOf (toString path);
      in
      !(builtins.elem base [
        "node_modules" "data" "data-demo" "demo-corpus" "dist" "build"
        ".docusaurus" ".git" ".env"
      ]);
  };
  projectDir = "${config.myServices.dataRoot}/ocr-lab";
  compose = "${pkgs.docker-compose}/bin/docker-compose "
    + "--project-directory ${projectDir} -f ${projectDir}/compose.yaml";

  start = pkgs.writeShellScript "ocr-lab-start" ''
    set -euo pipefail

    ${pkgs.coreutils}/bin/install -d -m 0750 -o root -g root "${projectDir}"
    # Runtime cache/build output is rebuilt by Docker; never copy it from the
    # repository checkout, and never delete the named data volume.
    ${pkgs.rsync}/bin/rsync -a --delete \
      --exclude '/node_modules/' \
      --exclude '/docs-site/node_modules/' \
      --exclude '/docs-site/.docusaurus/' \
      --exclude '/docs-site/build/' \
      --exclude '/web/dist/' \
      --exclude '/data/' \
      --exclude '/data-demo/' \
      --exclude '/demo-corpus/' \
      --exclude '/.env' \
      --exclude '/.env.*' \
      --exclude '/.git/' \
      "${stack}/" "${projectDir}/"
    ${pkgs.coreutils}/bin/chown -R root:root "${projectDir}"

    if ! ${pkgs.util-linux}/bin/mountpoint -q "${cfg.tankPath}"; then
      printf 'ocr-lab: %s is not mounted; refusing to start an empty corpus\n' \
        "${cfg.tankPath}" >&2
      exit 1
    fi

    exec ${compose} up -d --build --remove-orphans
  '';
in
{
  options.myOcrLab = {
    enable = lib.mkEnableOption "CPU-first OCR benchmarking lab on /mnt/tank";

    port = lib.mkOption {
      type = lib.types.port;
      default = 8790;
      description = "Loopback TCP port for the dashboard, docs and API.";
    };

    tankPath = lib.mkOption {
      type = lib.types.str;
      default = "/mnt/tank";
      description = "Host path mounted read-only at /tank.";
    };

    tesseractLangs = lib.mkOption {
      type = lib.types.str;
      default = "eng+deu";
      description = "Tesseract language packs installed in the image.";
    };

    minicpm = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Enable MiniCPM-OCR 1.0 through a local Ollama/llama.cpp endpoint.";
    };

    jev = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Enable the MiniCPM-OCR Jev scorer.";
    };

    ocria = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Enable OCRia-1 (4B, experimental CPU inference).";
    };

    ocriaNano = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Enable the OCRia-nano-1 Hugging Face bridge profile.";
    };

    ollamaUrl = lib.mkOption {
      type = lib.types.str;
      default = "http://ollama:11434";
      description = ''
        Local Ollama endpoint. The default is the optional compose service on
        the internal network. A host Ollama needs a route from the container and
        is a deliberate networking change.
      '';
    };

    tokenFile = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      description = ''
        Optional bearer-token file. The dashboard stores the token in
        localStorage. Keep it root-readable; it is mounted read-only into the
        container.
      '';
    };

    extraEnvironment = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = "Extra environment variables for docker compose.";
    };
  };

  config = lib.mkIf cfg.enable {
    myServices.enable = lib.mkDefault true;
    virtualisation.docker.enable = lib.mkDefault true;

    systemd.services.ocr-lab = {
      description = "OCR Lab: CPU-first OCR benchmark on /mnt/tank (Docker)";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" "zfs-mount.service" ];
      after = [ "docker.service" "network-online.target" "zfs-mount.service" ];
      requires = [ "docker.service" ];

      environment = {
        TANK_PATH = cfg.tankPath;
        OCR_LAB_PUBLISH_PORT = toString cfg.port;
        OCR_LAB_TESSERACT = "1";
        OCR_LAB_TESSERACT_LANGS = cfg.tesseractLangs;
        OCR_LAB_MINICPM = if cfg.minicpm then "1" else "0";
        OCR_LAB_JEV = if cfg.jev then "1" else "0";
        OCR_LAB_OCRIA = if cfg.ocria then "1" else "0";
        OCR_LAB_OCRIA_NANO = if cfg.ocriaNano then "1" else "0";
        OCR_LAB_OLLAMA_URL = cfg.ollamaUrl;
        OCR_LAB_SENSITIVE_FILTER = "1";
        OCR_LAB_ALLOW_REMOTE = "0";
      } // lib.optionalAttrs (cfg.tokenFile != null) {
        OCR_LAB_TOKEN_FILE = toString cfg.tokenFile;
      } // cfg.extraEnvironment;

      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = start;
        ExecStop = "${compose} down --remove-orphans";
        TimeoutStartSec = "30min";
        TimeoutStopSec = "2min";
        Restart = "on-failure";
        RestartSec = "30s";
      };
    };
  };
}
