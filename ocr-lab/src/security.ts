import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Path and content guards for the read-only side of the lab.
 *
 * The Docker mount is the real enforcement (`/mnt/tank:/tank:ro`). These
 * checks prevent accidental writes and traversal when the server runs outside
 * Docker, and they make the guarantee testable.
 */

export class UnsafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafePathError";
  }
}

export function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

export async function canonicalRoot(root: string): Promise<string> {
  const resolved = await realpath(path.resolve(root));
  return resolved;
}

export function resolveUnderRoot(root: string, input: string): string {
  const absolute = path.isAbsolute(input)
    ? path.resolve(input)
    : path.resolve(root, input);
  if (!isInside(path.resolve(root), absolute)) {
    throw new UnsafePathError(`path escapes the corpus root: ${input}`);
  }
  return absolute;
}

/**
 * Resolve symlinks and require the final target to stay inside `root`.
 * Symlinks are refused outright for corpus files; an admin can mount the
 * real path instead.
 */
export async function assertReadableFile(
  root: string,
  input: string,
  maxBytes = Number.MAX_SAFE_INTEGER,
): Promise<{ path: string; size: number }> {
  const absolute = resolveUnderRoot(root, input);
  const info = await stat(absolute);
  if (!info.isFile()) throw new UnsafePathError(`not a regular file: ${input}`);
  if (info.size > maxBytes) {
    throw new UnsafePathError(
      `file is ${info.size} bytes, above the ${maxBytes} byte limit`,
    );
  }
  const canonicalRootPath = await canonicalRoot(root);
  const canonicalFile = await realpath(absolute);
  if (!isInside(canonicalRootPath, canonicalFile)) {
    throw new UnsafePathError(`symlink escapes the corpus root: ${input}`);
  }
  return { path: canonicalFile, size: info.size };
}

export async function readBounded(
  root: string,
  input: string,
  maxBytes: number,
): Promise<Uint8Array> {
  const { path: file, size } = await assertReadableFile(root, input, maxBytes);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        size - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === size ? buffer : buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export function isExcludedRelative(
  relativePath: string,
  excludes: readonly string[],
): boolean {
  const parts = relativePath.split("/").filter(Boolean);
  const names = new Set(excludes);
  if (parts.some((part) => names.has(part))) return true;
  // Snapshot trees multiply every file and are never useful for a benchmark.
  return parts.some((part) => part === ".zfs" || part === "lost+found");
}

export const SENSITIVE_PATTERNS: RegExp[] = [
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
  /\b(?:password|passwd|passwort|kennwort)\b\s*[:=]\s*\S+/i,
  /\b(?:api[ _-]?key|secret|token)\b\s*[:=]\s*\S+/i,
  /\b(?:pin|tan)\b[^\n]{0,40}\n?\s*\d{4,}/i,
  /\b(?:seed phrase|mnemonic|recovery phrase)\b/i,
  /\b(?:IBAN|BIC|Kreditkarte|card number)\b/i,
];

export function looksSensitive(text: string): boolean {
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(text));
}

export function mimeFor(file: string): string {
  const ext = path.extname(file).toLowerCase();
  switch (ext) {
    case ".pdf":
      return "application/pdf";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".tif":
    case ".tiff":
      return "image/tiff";
    case ".bmp":
      return "image/bmp";
    case ".gif":
      return "image/gif";
    case ".avif":
      return "image/avif";
    case ".heic":
    case ".heif":
      return "image/heic";
    default:
      return "application/octet-stream";
  }
}

export function imageSize(buffer: Uint8Array): {
  width: number | null;
  height: number | null;
} {
  // PNG
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  // JPEG: walk markers until SOF.
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1] ?? 0;
      if (marker === 0xd8 || marker === 0xd9) {
        offset += 2;
        continue;
      }
      const length =
        ((buffer[offset + 2] ?? 0) << 8) | (buffer[offset + 3] ?? 0);
      if (length < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        const view = new DataView(
          buffer.buffer,
          buffer.byteOffset,
          buffer.byteLength,
        );
        return {
          height: view.getUint16(offset + 5),
          width: view.getUint16(offset + 7),
        };
      }
      offset += 2 + length;
    }
  }
  return { width: null, height: null };
}

export function clampText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[truncated at ${maxChars} characters]`;
}
