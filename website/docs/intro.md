---
id: intro
slug: /
title: Introduction
sidebar_label: Introduction
description: An iPhone app and a small authenticated API server for monitoring and managing a NixOS machine.
---

import dashboard from '@site/static/img/screenshots/dashboard.png';
import services from '@site/static/img/screenshots/services.png';
import storage from '@site/static/img/screenshots/storage.png';
import system from '@site/static/img/screenshots/system.png';
import settings from '@site/static/img/screenshots/settings.png';
import desktopRice from '@site/static/img/screenshots/desktop-rice.png';
import Link from '@docusaurus/Link';

# NixOS Control

An iPhone app and a matching web console for monitoring and managing a NixOS
machine, backed by a small authenticated API server that runs on the machine
itself.

<div style={{display: 'flex', gap: '12px', justifyContent: 'center', alignItems: 'flex-start'}}>
  <img src={dashboard} style={{width: '19%', height: 'auto', borderRadius: '8px'}} alt="Dashboard" />
  <img src={services} style={{width: '19%', height: 'auto', borderRadius: '8px'}} alt="Services" />
  <img src={storage} style={{width: '19%', height: 'auto', borderRadius: '8px'}} alt="Storage" />
  <img src={system} style={{width: '19%', height: 'auto', borderRadius: '8px'}} alt="System" />
  <img src={settings} style={{width: '19%', height: 'auto', borderRadius: '8px'}} alt="Settings" />
</div>

<p align="center"><em>Screenshots use fixture data from the iOS Simulator.</em></p>

## Why

A home server is a wonderful thing until you need to check why a service died,
whether the pool is healthy, or whether last night's rebuild actually switched.
NixOS Control puts those answers on your phone without exposing another web
panel to the internet.

- **Dashboard** — hostname, NixOS/kernel version, uptime, CPU usage, memory,
  load, root disk, ZFS pool health, temperatures, IP addresses, and Tailscale
  state, with one-hour history charts behind each metric.
- **Services** — search and filter systemd units grouped by role with technology
  tags, start/stop/restart, enable/disable at boot, and read journal logs.
- **Resources** — CPU, memory, disk and network I/O attribution for services,
  apps, agent sandboxes and processes, with time-series charts and
  per-consumer detail.
- **Logs** — structured journal entries with severity, search and metadata.
- **Themes** — desktop profile and GTK theme gallery with screenshots and
  one-click apply.
- **Storage** — ZFS pool usage and health, `zpool status`, datasets,
  filesystem usage, and a read-only file browser with search, sorting and
  filters.
- **System** — NixOS generations with package-level configuration diffs, `nixos-rebuild switch/boot/test` with live job
  output and cancellation, reboot, and shutdown.
- **Peripherals** — read the Logitech receiver and paired devices over HID++:
  names, battery, signal strength and firmware.
- **Agent sandboxes** — run untrusted agents and their containers in KVM
  microVMs with a separate kernel and network namespace. The host can reach a
  sandbox; a sandbox cannot reach the host or another sandbox. Create, start,
  stop and read logs from the web console or the iOS app.
- **Secure by default** — the server binds to `127.0.0.1`, authenticates every
  request with a 256-bit bearer token, and can be exposed over Tailscale Serve
  with automatic HTTPS. No router ports are opened.
- **Tailscale or WireGuard** — reach the machine through your tailnet, or use
  the WireGuard VPN that already runs on your FRITZ!Box.
- **Desktop profiles** — keep XFCE, or switch to a Catppuccin i3 rice, KDE
  Plasma 6, or Hyprland with a single `myDesktop.profile` option.

## Desktop profiles

The repository also ships a selectable desktop layer. The default remains the
original XFCE; switch it with one option:

```nix
myDesktop.profile = "rice";   # xfce | rice | plasma | hyprland
```

<img src={desktopRice} style={{width: '100%', borderRadius: '12px'}} alt="The Catppuccin i3 rice profile" />

See [Desktop profiles](./guides/desktop.md) for screenshots, theming, remote
access and the rice keybindings.

## What you need

- A NixOS machine where you can run `nixos-rebuild switch`.
- One way to reach it from your phone: a Tailscale account and client, or an
  existing WireGuard VPN such as the one built into a FRITZ!Box.
- An iPhone on iOS 17 or newer, plus Xcode 26 and
  [XcodeGen](https://github.com/yonaskolb/XcodeGen) to build the app.

The server is a Rust program with a locked dependency set, and Nix builds it
for you.

## How it works

```text
┌─────────────┐      HTTPS (Tailscale)      ┌──────────────────────────┐
│  iPhone app │ ──────────────────────────► │  tailscale serve :443    │
└─────────────┘                             └────────────┬─────────────┘
                                                         │ HTTP localhost
                                                         ▼
                                            ┌──────────────────────────┐
                                            │ nixos-control (Rust)     │
                                            │ 127.0.0.1:8787           │
                                            └────────────┬─────────────┘
                                                         │
                                      systemd · journalctl · zfs · nixos-rebuild
                                                         ▼
                                            ┌──────────────────────────┐
                                            │        NixOS host        │
                                            └──────────────────────────┘
```

With Tailscale, the API never listens on a public interface. Tailscale Serve
terminates TLS and forwards requests to loopback, so the phone can reach the
machine anywhere on the tailnet without any inbound firewall rules.

If you use FRITZ!Box WireGuard instead, the server listens on the LAN and the
router's VPN encrypts the path from the phone. Inside the tunnel the API uses
plain HTTP. See [FRITZ!Box WireGuard](./guides/fritzbox-wireguard.md).

## Next steps

- [Server quickstart](./getting-started/quickstart.md) — enable the module and
  verify the API.
- [Build the iOS app](./getting-started/ios-app.md) — generate the Xcode project
  and pair your phone.
- [Configuration](./guides/configuration.md) — every module option.
- [Desktop profiles](./guides/desktop.md) — choose the host desktop.
- [Agent sandboxes](./guides/sandboxes.md) — run agents and containers in
  isolated KVM microVMs.
- <Link to="/docs/guides/windows-11-slim-image">Ultra-slim Windows 11</Link> —
  build a lean, unattended Windows ISO in Docker or natively on NixOS.
- [FRITZ!Box WireGuard](./guides/fritzbox-wireguard.md) — use an existing router
  VPN instead of Tailscale.
- [API reference](./reference/api.md) — routes, payloads and authentication.
