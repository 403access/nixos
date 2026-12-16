# Route local npm/yarn/pnpm/bun/corepack builds through the Verdaccio
# registry on this host. `myVerdaccio` serves it on the Tailscale address;
# anonymous reads are allowed and missing packages are proxied/cached from
# npmjs.org. See docs/verdaccio.md.
{ config, lib, pkgs, ... }:

let
  cfg = config.myNpmRegistry;
in
{
  options.myNpmRegistry = {
    enable = lib.mkEnableOption "configure local package managers to use the Verdaccio registry";

    registryUrl = lib.mkOption {
      type = lib.types.str;
      default = "http://nixos.tail8e6471.ts.net:4873/";
      description = ''
        Registry URL written into session environment variables and the
        npm/yarn/pnpm/bun configuration files of the selected users.
      '';
    };

    users = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ "root" "nixos" ];
      description = "Local users whose shell environment gets the registry configuration.";
    };
  };

  config = lib.mkIf cfg.enable {
    environment.sessionVariables = {
      NPM_CONFIG_REGISTRY = cfg.registryUrl;
      npm_config_registry = cfg.registryUrl;
      YARN_REGISTRY = cfg.registryUrl;
      YARN_NPM_REGISTRY_SERVER = cfg.registryUrl;
      PNPM_CONFIG_REGISTRY = cfg.registryUrl;
      COREPACK_NPM_REGISTRY = lib.removeSuffix "/" cfg.registryUrl;
      BUN_CONFIG_REGISTRY = cfg.registryUrl;
    };

    # Also write per-user config files for builds/tools that do not inherit a
    # login shell environment (and for SSH commands run as root through sudo).
    system.activationScripts.npmRegistryClients = lib.stringAfter [ "users" ] ''
      for user in ${lib.escapeShellArgs cfg.users}; do
        if [ "$user" = "root" ]; then
          home="/root"
        else
          home="/home/$user"
        fi
        if [ -d "$home" ]; then
          cat > "$home/.npmrc" <<'EOF'
registry=${cfg.registryUrl}
EOF
          cat > "$home/.yarnrc" <<'EOF'
registry "${cfg.registryUrl}"
EOF
          cat > "$home/.yarnrc.yml" <<'EOF'
npmRegistryServer: "${cfg.registryUrl}"
EOF
          cat > "$home/.bunfig.toml" <<'EOF'
[install]
registry = "${cfg.registryUrl}"
EOF
          ${pkgs.coreutils}/bin/chown "$user" \
            "$home/.npmrc" "$home/.yarnrc" "$home/.yarnrc.yml" "$home/.bunfig.toml"
          ${pkgs.coreutils}/bin/chmod 0644 \
            "$home/.npmrc" "$home/.yarnrc" "$home/.yarnrc.yml" "$home/.bunfig.toml"
        fi
      done
    '';
  };
}
