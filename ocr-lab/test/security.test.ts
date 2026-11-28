import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import {
  assertReadableFile,
  imageSize,
  isExcludedRelative,
  isInside,
  looksSensitive,
  resolveUnderRoot,
} from "../src/security";
import { loadConfig } from "../src/config";

const directories: string[] = [];

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ocr-lab-sec-"));
  directories.push(root);
  return root;
}

afterAll(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("read-only path guard", () => {
  test("accepts a regular file inside the root", async () => {
    const root = await tempRoot();
    const file = path.join(root, "page.png");
    await writeFile(file, "hello");
    const checked = await assertReadableFile(root, file);
    expect(checked.path.endsWith("page.png")).toBe(true);
  });

  test("rejects traversal", async () => {
    const root = await tempRoot();
    expect(() => resolveUnderRoot(root, "../etc/passwd")).toThrow();
  });

  test("rejects a symlink that escapes the root", async () => {
    const root = await tempRoot();
    const outside = await tempRoot();
    const secret = path.join(outside, "secret.txt");
    await writeFile(secret, "secret");
    const link = path.join(root, "link.txt");
    await symlink(secret, link);
    await expect(assertReadableFile(root, link)).rejects.toThrow();
  });

  test("rejects oversized files", async () => {
    const root = await tempRoot();
    const file = path.join(root, "big.bin");
    await writeFile(file, "x".repeat(64));
    await expect(assertReadableFile(root, file, 8)).rejects.toThrow();
  });
});

describe("corpus exclusions and sensitivity", () => {
  test("path segments are excluded", () => {
    expect(isExcludedRelative(".zfs/snap/file.pdf", [])).toBe(true);
    expect(isExcludedRelative("docs/Credentials/invoice.pdf", ["Credentials"])).toBe(true);
    expect(isExcludedRelative("docs/invoice.pdf", ["Credentials"])).toBe(false);
  });

  test("detects credential-like text", () => {
    expect(looksSensitive("password: hunter2")).toBe(true);
    expect(looksSensitive("-----BEGIN OPENSSH PRIVATE KEY-----")).toBe(true);
    expect(looksSensitive("Invoice total 12.00 EUR")).toBe(false);
  });

  test("image dimensions are read without an image library", () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=",
      "base64",
    );
    expect(imageSize(png)).toEqual({ width: 1, height: 1 });
  });
});

describe("local-only configuration", () => {
  test("rejects a remote engine URL", () => {
    expect(() =>
      loadConfig({
        allowRemote: false,
        engines: [
          {
            id: "remote",
            label: "Remote",
            kind: "openai",
            enabled: true,
            cpu: "native",
            description: "",
            baseUrl: "https://api.example.com/v1",
          },
        ],
      }),
    ).toThrow();
  });

  test("accepts a loopback engine URL", () => {
    const config = loadConfig({
      allowRemote: false,
      engines: [
        {
          id: "local",
          label: "Local",
          kind: "openai",
          enabled: true,
          cpu: "native",
          description: "",
          baseUrl: "http://127.0.0.1:11434/v1",
        },
      ],
    });
    expect(config.engines[0]?.id).toBe("local");
  });

  test("inside check is not fooled by a prefix", () => {
    expect(isInside("/tank", "/tank/file")).toBe(true);
    expect(isInside("/tank", "/tank-other/file")).toBe(false);
  });
});
