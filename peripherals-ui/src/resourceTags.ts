import { unitMeta } from "./serviceGroups";

/**
 * Categories are the primary tag for a resource consumer. They are listed in
 * display order so grouped views stay stable between refreshes.
 */
export const RESOURCE_CATEGORY_ORDER = [
  "NixOS Control",
  "Sandbox",
  "Bridge",
  "Virtualization",
  "Containers",
  "Browsers",
  "Development",
  "AI",
  "Desktop",
  "Audio",
  "Media",
  "Network",
  "Storage",
  "System",
  "Kernel",
  "Session",
  "Other",
];

export interface ResourceTagInput {
  name: string;
  kind: string;
  unit: string;
  command?: string;
  sandbox?: string | null;
}

export interface ResourceTags {
  category: string;
  tags: string[];
}

interface Rule {
  test: RegExp;
  category: string;
  tags: string[];
}

// First matching category wins. Tags from later rules are only kept when they
// belong to the same category, which keeps service tags from bleeding into an
// unrelated process classification. Rules are ordered from most specific to
// most general.
const RULES: Rule[] = [
  { test: /\bnixos-control-web\b/, category: "NixOS Control", tags: ["Web"] },
  {
    test: /\bnixos-control-tailscale\b/,
    category: "NixOS Control",
    tags: ["Tailscale", "VPN"],
  },
  { test: /\bnixos-control\b/, category: "NixOS Control", tags: [] },

  { test: /\b(input-leap|barrier|synergy)\b/, category: "Bridge", tags: ["Input"] },
  { test: /\bairpods-audio\b/, category: "Bridge", tags: ["AirPods", "Sound"] },

  {
    test: /\b(qemu|qemu-system[\w-]*|kvm|libvirt|virt[\w-]*|spice[\w-]*|krunvm|agent-vm)\b/,
    category: "Virtualization",
    tags: ["VM"],
  },
  {
    test: /\b(docker|dockerd|podman|containerd|buildkitd|buildkit|nerdctl|k3s|kubelet)\b/,
    category: "Containers",
    tags: ["Container"],
  },
  {
    test: /\b(chromium|ungoogled-chromium|google-chrome|chrome|firefox|firefox-bin|webkit|safari|brave|epiphany)\b/,
    category: "Browsers",
    tags: ["Web"],
  },
  {
    test: /\b(ollama|llama-server|llama|whisper|mlx|torch|onnxruntime|comfyui|vllm|text-generation|stable-diffusion)\b/,
    category: "AI",
    tags: ["LLM"],
  },

  { test: /\b(node|nodejs|bun|deno)\b/, category: "Development", tags: ["JavaScript"] },
  {
    test: /\b(python|python3|pytest|ruff|mypy|uv|jupyter)\b/,
    category: "Development",
    tags: ["Python"],
  },
  {
    test: /\b(rustc|cargo|rust-analyzer)\b/,
    category: "Development",
    tags: ["Rust"],
  },
  {
    test: /\b(gcc|clang|clangd|g\+\+|cmake|make|ninja|meson)\b/,
    category: "Development",
    tags: ["Build"],
  },
  { test: /\b(git|gh)\b/, category: "Development", tags: ["Git"] },
  {
    test: /\b(opencode|code|cursor|zed|vim|nvim|emacs)\b/,
    category: "Development",
    tags: ["Editor"],
  },
  {
    test: /\b(tsc|typescript|vite|esbuild|webpack|rollup|pnpm|yarn|npm)\b/,
    category: "Development",
    tags: ["JavaScript", "Build"],
  },
  { test: /\b(go|gopls)\b/, category: "Development", tags: ["Go"] },
  {
    test: /\b(java|javac|kotlinc|dotnet|swiftc)\b/,
    category: "Development",
    tags: ["Compiler"],
  },

  {
    test: /\b(lightdm|display-manager|gdm|sddm)\b/,
    category: "Desktop",
    tags: ["Login"],
  },
  {
    test: /\b(xfce|xfwm|xfsettings|xfdesktop|xfconf|plank)\b/,
    category: "Desktop",
    tags: ["Xfce"],
  },
  {
    test: /\b(gnome-shell|mutter)\b/,
    category: "Desktop",
    tags: ["GNOME"],
  },
  {
    test: /\b(sway|hyprland|hyprctl|wayland|Xorg|kwin|plasmashell|i3|openbox|bspwm|awesome)\b/,
    category: "Desktop",
    tags: ["Compositor"],
  },
  {
    test: /\b(gnome-terminal|alacritty|kitty|wezterm|foot|xterm|konsole|tmux)\b/,
    category: "Desktop",
    tags: ["Terminal"],
  },
  {
    test: /\b(picom|dunst|polybar|waybar)\b/,
    category: "Desktop",
    tags: ["Shell"],
  },

  {
    test: /\b(pipewire|pipewire-pulse|wireplumber)\b/,
    category: "Audio",
    tags: ["PipeWire"],
  },
  {
    test: /\b(pulseaudio|pactl|mpd|alsa)\b/,
    category: "Audio",
    tags: ["Sound"],
  },

  {
    test: /\b(ffmpeg|ffprobe|mpv|vlc|obs|obs-studio|gst-launch[\w-]*|magick|convert|blender|gimp|inkscape)\b/,
    category: "Media",
    tags: ["Graphics"],
  },

  {
    test: /\b(sshd?)\b/,
    category: "Network",
    tags: ["SSH"],
  },
  {
    test: /\b(tailscaled|tailscale)\b/,
    category: "Network",
    tags: ["Tailscale", "VPN"],
  },
  {
    test: /\b(dhcpcd|dhcpd)\b/,
    category: "Network",
    tags: ["DHCP"],
  },
  {
    test: /\b(avahi-daemon|systemd-resolved|nscd)\b/,
    category: "Network",
    tags: ["DNS"],
  },
  {
    test: /\b(systemd-networkd|NetworkManager|wpa_supplicant|iwd|hostapd)\b/,
    category: "Network",
    tags: ["Link"],
  },
  {
    test: /\b(nginx|apache2|httpd|caddy)\b/,
    category: "Network",
    tags: ["Web", "Server"],
  },
  {
    test: /\b(nft|iptables|iptables-nft|firewall)\b/,
    category: "Network",
    tags: ["Firewall"],
  },
  {
    test: /\b(curl|wget|rsync|scp|syncthing|cloudflared|wireguard|wg)\b/,
    category: "Network",
    tags: ["Transfer"],
  },

  { test: /\b(zfs|zpool|zdb)\b/, category: "Storage", tags: ["ZFS"] },
  {
    test: /\b(smbd|nmbd|samba|winbind)\b/,
    category: "Storage",
    tags: ["Samba"],
  },
  {
    test: /\b(udisksd|udisks|smartd|mount|nfs|borg|restic|rclone|btrfs|mdadm|lvm)\b/,
    category: "Storage",
    tags: ["Disk"],
  },

  {
    test: /\b(nix-daemon|nixos|nix-build|nix-store|nix-env)\b/,
    category: "System",
    tags: ["Nix"],
  },
  {
    test: /\b(systemd|journald|dbus-daemon|dbus|polkit|accounts-daemon|logind|getty|agetty|udev|kworker|kthreadd|ksoftirqd|rcu|watchdog|systemd-oomd|chronyd|ntpd|cron|atd)\b/,
    category: "System",
    tags: ["Core"],
  },
];

const KIND_LABELS: Record<string, string> = {
  service: "Service",
  app: "App",
  sandbox: "Sandbox",
  kernel: "Kernel",
  machine: "Machine",
  session: "Session",
  scope: "Scope",
};

function unique(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function contextTag(kind: string, unit: string): string {
  if (kind === "kernel" || unit === "kernel" || unit === "init.scope") {
    return "System-wide";
  }
  if (unit.startsWith("machine-") || unit.includes("/machine.slice/")) {
    return "System-wide";
  }
  if (
    kind === "app" ||
    kind === "session" ||
    unit.startsWith("app-") ||
    unit.startsWith("session-") ||
    unit.startsWith("user@")
  ) {
    return "User-session";
  }
  if (kind === "service" || kind === "machine") {
    return "System-wide";
  }
  return "";
}

function buildTags(
  category: string,
  extra: string[],
  input: ResourceTagInput,
): ResourceTags {
  const tags = unique([
    category,
    ...extra,
    KIND_LABELS[input.kind] ?? input.kind,
    contextTag(input.kind, input.unit),
  ]);
  return { category, tags };
}

/**
 * Derive the category and descriptive tags for a service, app, sandbox or
 * process row. Unit-level metadata from the Services view is used as a fallback
 * so both pages categorize the same systemd unit consistently.
 */
export function resourceTags(input: ResourceTagInput): ResourceTags {
  if (
    input.sandbox ||
    input.kind === "sandbox" ||
    input.unit.startsWith("sandbox:")
  ) {
    return buildTags("Sandbox", ["MicroVM"], input);
  }

  if (input.kind === "kernel" || input.unit === "kernel") {
    return buildTags("Kernel", [], input);
  }

  const haystack = `${input.unit} ${input.name} ${input.command ?? ""}`.toLowerCase();
  let category = "";
  const extra: string[] = [];
  for (const rule of RULES) {
    if (!rule.test.test(haystack)) {
      continue;
    }
    category = category || rule.category;
    if (rule.category === category) {
      extra.push(...rule.tags);
    }
  }

  if (!category) {
    const meta = unitMeta(input.unit);
    if (meta.group !== "Other") {
      return buildTags(meta.group, meta.tags, input);
    }
  }

  if (!category) {
    if (input.kind === "session") {
      category = "Session";
    } else if (input.kind === "app") {
      category = "Desktop";
    } else if (input.kind === "service") {
      category = "System";
      extra.push("Service");
    } else {
      category = "Other";
    }
  }

  return buildTags(category, extra, input);
}

export function categoryRank(category: string): number {
  const index = RESOURCE_CATEGORY_ORDER.indexOf(category);
  return index === -1 ? RESOURCE_CATEGORY_ORDER.length : index;
}

export function compareCategories(left: string, right: string): number {
  const rank = categoryRank(left) - categoryRank(right);
  return rank !== 0 ? rank : left.localeCompare(right);
}

export function compareTags(left: string, right: string): number {
  const leftCategory = RESOURCE_CATEGORY_ORDER.includes(left);
  const rightCategory = RESOURCE_CATEGORY_ORDER.includes(right);
  if (leftCategory !== rightCategory) {
    return leftCategory ? -1 : 1;
  }
  return leftCategory
    ? compareCategories(left, right)
    : left.localeCompare(right);
}
