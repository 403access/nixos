---
title: Build the iOS app
sidebar_position: 2
description: Generate, sign and run the SwiftUI iPhone app.
---

# Build the iOS app

Requirements: Xcode 26 or newer,
[XcodeGen](https://github.com/yonaskolb/XcodeGen)
(`brew install xcodegen`), and iOS 17+.

```bash
cd ios
xcodegen generate
open NixOSControl.xcodeproj
```

In Xcode:

1. Select the **NixOSControl** target → **Signing & Capabilities**.
2. Choose your personal team. Change the bundle identifier if Xcode asks.
3. Connect your iPhone, select it as the run destination, and press **Run**.
4. On the phone, trust the developer certificate if prompted:
   **Settings → General → VPN & Device Management**.

:::note
The AppIcon asset is intentionally empty. Add a 1024×1024 PNG to
`ios/NixOSControl/Resources/Assets.xcassets/AppIcon.appiconset` if you want a
custom home-screen icon.
:::

## Connection methods

The setup screen lets you choose how the phone reaches the server:

| Method | Server URL | Use when |
| --- | --- | --- |
| **Tailscale** | `https://<machine>.<tailnet>.ts.net` | You use Tailscale Serve with automatic HTTPS |
| **WireGuard** | `http://<LAN-IP>:8787` | Your FRITZ!Box already provides a WireGuard VPN |
| **LAN proxy** | `http://<LAN-IP>:3050` | The web dashboard is running on the host and proxies `/api` to loopback. A `.local` name such as `http://my-mac.local:3050` also works and survives DHCP changes |

The LAN proxy option uses the Bun web dashboard as a reverse proxy, so the Rust
API can stay on `127.0.0.1`. It requires the web dashboard from
`peripherals-ui/` to be running on port `3050`; use the same bearer token.

Both choices use the same bearer token and API. The selection is stored in
`UserDefaults`; changing it later in **Settings** does not change the saved URL.
When you enter a bare IP address, a single-label hostname, an mDNS name
(`.local`) or a `.fritz.box` hostname, the app assumes `http://`. Other
hostnames default to `https://`.

For the FRITZ!Box setup, see
[FRITZ!Box WireGuard](../guides/fritzbox-wireguard.md).

## First launch

Enter:

- **Server URL** — the Tailscale or WireGuard address from the table above
  (no trailing slash)
- **API token** — the value from `sudo nixos-control-token`

Tap **Save & Connect**.

The app stores the token in the iOS Keychain. The URL is stored in
`UserDefaults`.

## Peripherals

Open **Dashboard → Peripherals** or **System → Peripherals** to read the Logitech
receiver, its paired devices, battery, signal and firmware. The screen uses the
same server URL and token as the rest of the app and is read-only.

The Apple Magic Keyboard does not appear there: it is not a Logitech device and
the receiver cannot enroll it. See
[Peripherals](../guides/peripherals.md) for details.

## Sessions

Open the **Sessions** tab to see what happened on the machine. The list combines
actions taken through the web console and this app (service start/stop/restart,
rebuilds, power changes) with the host's current console, SSH and RDP logins.
Each entry shows its start time, status and action count; open one to read the
individual actions, rebuild output, session journal and shell commands. Commands
show their start time, execution duration and exit status when the shell audit
log is enabled; older entries fall back to shell history.

## Generations

**System → Generations** lists the available NixOS generations. Tap
**Compare generations**, choose a **From** and **To** generation, and compare
their package closures, including added, removed and changed packages with
version and size deltas.

## Resources

**Dashboard → Resources** shows CPU, resident memory, disk I/O and network I/O
by service, application and individual process. Switch between the three views
and sort by CPU, memory, disk read, disk write, network in or network out. The
**Usage over time** chart shows the top services or apps over 5, 15, 30 or 60
minutes for CPU, memory, disk or network; the server samples every five seconds.
Tap any consumer for its own timeline and the processes behind it.
Values refresh automatically; CPU is relative to one core and can exceed 100% on
multi-core machines. Network rates come from per-socket TCP counters, so UDP
traffic is not included.

## Network

Open **Dashboard → Network** or **More → Network** to see the host topology:
the default gateway and DNS, physical and virtual interfaces with their
addresses and bridge/VLAN membership, the routing table, Tailscale identity and
the point-to-point host link for each agent sandbox. The page is read-only.

## Services

The **Services** tab groups units by role (NixOS Control, Virtualization, Desktop,
Network, Storage, Containers and so on) with tags for the technology behind each
one. Filter by status or group, search units, descriptions, groups and tags, and
open a unit to start, stop, restart or enable it and read its journal.

## Storage

**More → Storage** lists ZFS pools, datasets and mounted filesystems. Tap a
filesystem to browse it read-only: navigate with breadcrumbs, search the current
folder and below, sort by name, size, modified time or type, filter files or
folders, and show hidden entries. Pools open their `zpool status` output.

## Dashboard history

Tap the CPU, memory, load average or root disk tile on the **Dashboard** for a
one-hour server-side history chart with min/average/max, the current values and
the most recent samples.

## Logs

The Logs screen parses the system journal and per-service journals into
structured entries. Filter by severity, search messages, follow the tail,
collapse repeated messages and tap an entry for its unit, PID, host, transport
and executable metadata. Open it from **System → Journal** or from a service's
**Open journal** row.

## Themes

**Dashboard → Themes** shows the desktop profile, GTK theme and wallpaper
gallery with screenshots, descriptions and details. Applying a theme writes the
selection and starts a NixOS rebuild; the job output is shown on the page. The
previous generation remains available for rollback. A **Reset RDP session**
action recovers a stuck xrdp display; the server also resets it automatically
after a successful theme apply.

## Other LAN access

WireGuard mode uses the same server settings as direct LAN access. Enable them
with:

```nix
services.nixos-control = {
  address = "0.0.0.0";
  openFirewall = true;
  tailscaleServe.enable = false;
};
```

Then connect to `http://<LAN-IP>:8787`. Traffic is unencrypted unless it travels
through a VPN such as FRITZ!Box WireGuard, so use it only on a trusted network.
The app allows plain HTTP (`NSAllowsArbitraryLoads`) to support this; Tailscale
HTTPS remains the recommended path when you are away from home without a VPN.

## Simulator fixtures

In `DEBUG` builds, these environment variables can point the app at a local
fixture server:

- `NIXOS_CONTROL_SERVER`
- `NIXOS_CONTROL_TOKEN`
- `NIXOS_CONTROL_TAB` (`dashboard`, `sessions`, `services`, `sandboxes`, `more`, `network`, `storage`, `system`, `settings`)

They are ignored in release builds.

To point the simulator at a real server instead, the repository includes a
throwaway NixOS machine for OrbStack:

```bash
./vm/vm.sh ios services
```

See [Local NixOS VM](../development.md#local-nixos-vm) for details.

```bash
cd ios
xcodebuild -project NixOSControl.xcodeproj \
  -scheme NixOSControl \
  -sdk iphonesimulator \
  -destination 'platform=iOS Simulator,name=iPhone 17' \
  CODE_SIGNING_ALLOWED=NO build
```
