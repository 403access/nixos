pub mod activity;
pub mod api;
pub mod commands;
pub mod config;
pub mod files;
pub mod history;
pub mod jobs;
pub mod mail;
pub mod models;
pub mod peripherals;
pub mod rdp;
pub mod resources;
pub mod sandboxes;
pub mod system;
pub mod themes;
pub mod util;

/// Build-time version. The Nix derivation sets `NIXOS_CONTROL_VERSION`;
/// ordinary cargo builds report `dev`.
pub const VERSION: &str = match option_env!("NIXOS_CONTROL_VERSION") {
    Some(version) => version,
    None => "dev",
};
