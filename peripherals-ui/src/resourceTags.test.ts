import { describe, expect, test } from "bun:test";

import { compareTags, resourceTags } from "./resourceTags";

describe("resourceTags", () => {
  test("categorizes sandbox processes before their executable", () => {
    const tags = resourceTags({
      name: "mailr-opencode",
      kind: "sandbox",
      unit: "sandbox:mailr-opencode",
      command: "krunvm start mailr-opencode",
    });
    expect(tags.category).toBe("Sandbox");
    expect(tags.tags).toEqual(["Sandbox", "MicroVM"]);
  });

  test("categorizes kernel threads", () => {
    const tags = resourceTags({
      name: "kworker/0:1",
      kind: "kernel",
      unit: "kernel",
      command: "[kworker/0:1]",
    });
    expect(tags.category).toBe("Kernel");
    expect(tags.tags).toContain("System-wide");
  });

  test("uses the process command for host workloads", () => {
    const tags = resourceTags({
      name: "qemu-system-x86_64",
      kind: "machine",
      unit: "machine-qemu-8-win11-stock.scope",
      command: "qemu-system-x86_64 -name guest=win11-stock",
    });
    expect(tags.category).toBe("Virtualization");
    expect(tags.tags).toContain("VM");
    expect(tags.tags).toContain("System-wide");
  });

  test("separates internet-facing and desktop applications", () => {
    const browser = resourceTags({
      name: "chromium",
      kind: "app",
      unit: "app-org.chromium.Chromium-42.scope",
      command: "/nix/store/hash/bin/chromium --type=renderer",
    });
    expect(browser.category).toBe("Browsers");
    expect(browser.tags).toContain("Web");

    const daemon = resourceTags({
      name: "sshd",
      kind: "service",
      unit: "sshd.service",
    });
    expect(daemon.category).toBe("Network");
    expect(daemon.tags).toContain("SSH");
  });

  test("prefers specific unit tags over the generic systemd rule", () => {
    const tags = resourceTags({
      name: "systemd-resolved",
      kind: "service",
      unit: "systemd-resolved.service",
    });
    expect(tags.category).toBe("Network");
    expect(tags.tags).toContain("DNS");
    expect(tags.tags).not.toContain("Core");
  });

  test("falls back to system for unknown services", () => {
    const tags = resourceTags({
      name: "custom-daemon",
      kind: "service",
      unit: "custom-daemon.service",
    });
    expect(tags.category).toBe("System");
    expect(tags.tags).toContain("Service");
  });

  test("orders categories before loose tags", () => {
    const ordered = ["Web", "Network", "Service"].sort(compareTags);
    expect(ordered).toEqual(["Network", "Service", "Web"]);
  });
});
