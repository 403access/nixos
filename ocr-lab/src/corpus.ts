import { mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "./config";
import type { CorpusFile, ReferenceMode, ScanResult } from "./types";
import type { LabDatabase } from "./db";
import {
  assertReadableFile,
  clampText,
  imageSize,
  isExcludedRelative,
  looksSensitive,
  mimeFor,
  readBounded,
} from "./security";
import { nowIso, runCommand, which } from "./util";

export const SUPPORTED_EXTS = new Set([
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "tif",
  "tiff",
  "webp",
  "bmp",
  "gif",
  "avif",
]);

export interface PageMaterialization {
  pageId: number;
  pageNo: number;
  imagePath: string | null;
  width: number | null;
  height: number | null;
  refText: string | null;
  pdfText: string | null;
  refSource: string | null;
  refConfidence: number | null;
  pageClass: string;
}

async function exists(file: string): Promise<boolean> {
  try {
    const info = await stat(file);
    return info.isFile();
  } catch {
    return false;
  }
}

async function* walk(
  root: string,
  excludes: readonly string[],
  maxFiles: number,
): AsyncGenerator<string> {
  const stack = [""];
  let found = 0;
  while (stack.length > 0 && found < maxFiles) {
    const relative = stack.pop();
    if (relative === undefined) continue;
    const directory = relative === "" ? root : path.join(root, relative);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirectories: string[] = [];
    for (const entry of entries) {
      const childRelative = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (isExcludedRelative(childRelative, excludes)) continue;
      // Never follow links: the benchmark must not escape the read-only mount.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        subdirectories.push(childRelative);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).slice(1).toLowerCase();
        if (!SUPPORTED_EXTS.has(ext)) continue;
        yield childRelative;
        found += 1;
        if (found >= maxFiles) return;
      }
    }
    // Depth-first, but push in reverse so the final order is alphabetical.
    for (let index = subdirectories.length - 1; index >= 0; index -= 1) {
      const item = subdirectories[index];
      if (item !== undefined) stack.push(item);
    }
  }
}

export async function pdfPageCount(file: string): Promise<number> {
  if (!which("pdfinfo")) return 1;
  const result = await runCommand(["pdfinfo", file], { timeoutMs: 30_000 });
  if (result.exitCode !== 0) return 1;
  for (const line of result.stdout.split("\n")) {
    if (line.toLowerCase().startsWith("pages:")) {
      const value = Number.parseInt(line.split(":", 2)[1]?.trim() ?? "", 10);
      if (Number.isFinite(value) && value > 0) return value;
    }
  }
  return 1;
}

export async function scanCorpus(
  config: AppConfig,
  db: LabDatabase,
  options: {
    maxFiles?: number;
    prune?: boolean;
  } = {},
): Promise<ScanResult> {
  const started = performance.now();
  const maxFiles = Math.min(
    Math.max(options.maxFiles ?? config.maxScanFiles, 1),
    config.maxScanFiles,
  );
  const root = path.resolve(config.tankRoot);
  const rootInfo = await stat(root).catch(() => null);
  if (!rootInfo?.isDirectory()) {
    throw new Error(`corpus root is not a directory: ${root}`);
  }

  const keep: string[] = [];
  let added = 0;
  let updated = 0;
  let skipped = 0;
  let totalPages = 0;
  let truncated = false;

  for await (const relative of walk(root, config.excludes, maxFiles)) {
    const absolute = path.join(root, relative);
    try {
      const info = await stat(absolute);
      if (!info.isFile()) {
        skipped += 1;
        continue;
      }
      if (info.size > config.maxFileBytes) {
        skipped += 1;
        continue;
      }
      const ext = path.extname(absolute).slice(1).toLowerCase();
      if (!SUPPORTED_EXTS.has(ext)) {
        skipped += 1;
        continue;
      }
      const pages = ext === "pdf" ? await pdfPageCount(absolute) : 1;
      const result = db.upsertFile({
        path: absolute,
        relPath: relative,
        ext,
        size: info.size,
        mtime: Math.floor(info.mtimeMs / 1000),
        pages,
        error: null,
      });
      if (result.inserted) added += 1;
      else updated += 1;
      totalPages += pages;
      keep.push(absolute);
    } catch {
      skipped += 1;
    }
  }

  // The walk stops at maxFiles, so pruning a partial scan would delete the
  // rest of the corpus. Only prune after a complete walk.
  const complete = keep.length < maxFiles;
  truncated = !complete;
  const removed = options.prune !== false && complete ? db.pruneFiles(keep) : 0;

  return {
    scanned: keep.length,
    added,
    updated,
    skipped,
    removed,
    pages: totalPages,
    truncated,
    durationMs: Math.round(performance.now() - started),
  };
}

export function selectPages(
  pageCount: number,
  maxPages: number,
): number[] {
  if (pageCount <= 0) return [];
  if (maxPages >= pageCount) {
    return Array.from({ length: pageCount }, (_, index) => index + 1);
  }
  if (maxPages <= 1) return [1];
  const pages = new Set<number>();
  for (let index = 0; index < maxPages; index += 1) {
    const page = 1 + Math.round((index * (pageCount - 1)) / (maxPages - 1));
    pages.add(page);
  }
  return [...pages].sort((a, b) => a - b);
}

export async function filesForRun(
  config: AppConfig,
  db: LabDatabase,
  options: { fileIds?: number[]; maxFiles?: number },
): Promise<CorpusFile[]> {
  if (options.fileIds && options.fileIds.length > 0) {
    const files: CorpusFile[] = [];
    for (const id of options.fileIds.slice(0, options.maxFiles ?? config.maxScanFiles)) {
      const file = db.getFile(id);
      if (file) files.push(file);
    }
    return files;
  }
  return db.listFiles({ limit: options.maxFiles ?? 100 }).files;
}

export async function extractPdfText(
  filePath: string,
  pageNo: number,
  timeoutMs: number,
): Promise<string> {
  if (!which("pdftotext")) return "";
  const result = await runCommand(
    [
      "pdftotext",
      "-f",
      String(pageNo),
      "-l",
      String(pageNo),
      "-layout",
      "-enc",
      "UTF-8",
      filePath,
      "-",
    ],
    { timeoutMs },
  );
  if (result.exitCode !== 0) return "";
  return result.stdout.replace(/\f/g, "").trim();
}

export function usefulPdfText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 40) return false;
  const alnum = [...trimmed].filter((char) => /[\p{L}\p{N}]/u.test(char)).length;
  if (alnum / Math.max(trimmed.length, 1) < 0.2) return false;
  const lines = trimmed.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  const unique = new Set(lines).size;
  return unique / lines.length >= 0.3;
}

const SIDECAR_SUFFIXES = [".gt.md", ".gt.txt", ".gold.md", ".gold.txt", ".ocr.md"];

function sidecarCandidates(
  root: string,
  filePath: string,
  pageNo: number,
  pageCount: number,
): string[] {
  const relative = path.relative(root, filePath);
  const directory = path.dirname(relative);
  const basename = path.basename(relative);
  const stem = basename.replace(/\.[^.]+$/, "");
  const candidates: string[] = [];
  for (const suffix of SIDECAR_SUFFIXES) {
    candidates.push(path.join(directory, `${basename}${suffix}`));
    candidates.push(path.join(directory, `${stem}${suffix}`));
    if (pageCount > 1) {
      const padded = String(pageNo).padStart(4, "0");
      candidates.push(path.join(directory, `${stem}.p${padded}${suffix}`));
      candidates.push(path.join(directory, `${stem}.page-${padded}${suffix}`));
      candidates.push(path.join(directory, `${basename}.p${padded}${suffix}`));
      candidates.push(path.join(directory, `${basename}.page-${padded}${suffix}`));
    }
  }
  if (pageCount > 1) {
    const padded = String(pageNo).padStart(4, "0");
    candidates.push(path.join(directory, ".ocr-gt", `${stem}.p${padded}.md`));
    candidates.push(path.join(directory, ".ocr-gt", `${basename}.p${padded}.md`));
  }
  candidates.push(path.join(directory, ".ocr-gt", `${basename}.md`));
  candidates.push(path.join(directory, ".ocr-gt", `${stem}.md`));
  return candidates;
}

function splitSidecar(text: string, pageNo: number, pageCount: number): string {
  if (pageCount <= 1) return text.trim();
  if (text.includes("\f")) {
    const pages = text.split("\f");
    return (pages[pageNo - 1] ?? "").trim();
  }
  const marker = /^---+\s*page\s+(\d+)\s*---+\s*$/gim;
  const matches = [...text.matchAll(marker)];
  if (matches.length > 0) {
    const index = matches.findIndex(
      (match) => Number.parseInt(match[1] ?? "", 10) === pageNo,
    );
    if (index >= 0) {
      const start = (matches[index]?.index ?? 0) + (matches[index]?.[0].length ?? 0);
      const end = matches[index + 1]?.index ?? text.length;
      return text.slice(start, end).trim();
    }
  }
  return text.trim();
}

export async function findSidecar(
  config: AppConfig,
  filePath: string,
  pageNo: number,
  pageCount: number,
): Promise<{ text: string; path: string } | null> {
  for (const relative of sidecarCandidates(config.tankRoot, filePath, pageNo, pageCount)) {
    const absolute = path.resolve(config.tankRoot, relative);
    try {
      if (!(await exists(absolute))) continue;
      const bytes = await readBounded(
        config.tankRoot,
        absolute,
        Math.min(config.maxFileBytes, 5 * 1024 * 1024),
      );
      const text = splitSidecar(new TextDecoder().decode(bytes), pageNo, pageCount);
      if (text.trim().length === 0) continue;
      return { text, path: absolute };
    } catch {
      // A sidecar outside the root or a dangling link is ignored.
    }
  }
  return null;
}

export function classifyPage(
  reference: string | null,
  options: { source: string | null; imageOnly: boolean },
): string {
  if (reference === null || reference.trim().length === 0) {
    return options.imageOnly ? "scanned" : "empty";
  }
  const text = reference;
  const tableLines = text
    .split("\n")
    .filter((line) => (line.match(/\|/g)?.length ?? 0) >= 2).length;
  const hasEquation = /\\(?:frac|sum|int|sqrt|begin\{)|\^\{?[0-9a-zA-Z]/.test(text);
  if (tableLines >= 3) return hasEquation ? "table+formula" : "table";
  if (hasEquation) return "formula";
  if (text.length > 3000) return "dense";
  if (text.length < 300) return "short";
  return options.imageOnly ? "scanned" : "text";
}

export async function materializePage(
  config: AppConfig,
  db: LabDatabase,
  file: CorpusFile,
  pageNo: number,
  dpi: number,
  referenceMode: ReferenceMode,
): Promise<PageMaterialization> {
  const imageOnly = file.ext !== "pdf";
  const cacheDirectory = path.join(config.cacheDir, String(file.id));
  await mkdir(cacheDirectory, { recursive: true });

  let imagePath: string | null = null;
  let width: number | null = null;
  let height: number | null = null;

  if (imageOnly) {
    const checked = await assertReadableFile(
      config.tankRoot,
      file.path,
      config.maxFileBytes,
    );
    imagePath = checked.path;
    const bytes = await readBounded(
      config.tankRoot,
      file.path,
      Math.min(config.maxFileBytes, 4 * 1024 * 1024),
    );
    const size = imageSize(bytes);
    width = size.width;
    height = size.height;
  } else {
    const prefix = path.join(cacheDirectory, `p${pageNo}-${dpi}`);
    const cached = `${prefix}.png`;
    if (!(await exists(cached))) {
      if (!which("pdftoppm")) {
        throw new Error("pdftoppm is not installed (poppler-utils)");
      }
      const result = await runCommand(
        [
          "pdftoppm",
          "-f",
          String(pageNo),
          "-l",
          String(pageNo),
          "-r",
          String(dpi),
          "-png",
          "-singlefile",
          file.path,
          prefix,
        ],
        { timeoutMs: config.defaultTimeoutMs },
      );
      if (result.exitCode !== 0 || !(await exists(cached))) {
        throw new Error(
          `pdftoppm failed for page ${pageNo}: ${result.stderr.slice(0, 300)}`,
        );
      }
    }
    imagePath = cached;
    const bytes = await Bun.file(cached).arrayBuffer();
    const size = imageSize(new Uint8Array(bytes));
    width = size.width;
    height = size.height;
  }

  let refText: string | null = null;
  let refSource: string | null = null;
  let refConfidence: number | null = null;
  let pdfText: string | null = null;

  if (referenceMode !== "none" && referenceMode !== "consensus") {
    const sidecar = await findSidecar(
      config,
      file.path,
      pageNo,
      Math.max(file.pages, 1),
    );
    if (!imageOnly) {
      pdfText = await extractPdfText(
        file.path,
        pageNo,
        config.defaultTimeoutMs,
      );
    }

    if (referenceMode === "sidecar" && sidecar) {
      refText = sidecar.text;
      refSource = "sidecar";
      refConfidence = 1;
    } else if (referenceMode === "pdf-text") {
      if (!imageOnly && pdfText && usefulPdfText(pdfText)) {
        refText = pdfText;
        refSource = "pdf-text-layer";
        refConfidence = 0.7;
      } else if (sidecar) {
        refText = sidecar.text;
        refSource = "sidecar";
        refConfidence = 1;
      }
    } else if (referenceMode === "auto") {
      if (sidecar) {
        refText = sidecar.text;
        refSource = "sidecar";
        refConfidence = 1;
      } else if (!imageOnly && pdfText && usefulPdfText(pdfText)) {
        refText = pdfText;
        refSource = "pdf-text-layer";
        refConfidence = 0.7;
      }
    }
  }

  if (refText !== null && config.sensitiveFilter && looksSensitive(refText)) {
    refText = null;
    refSource = "filtered-sensitive";
    refConfidence = null;
  }

  const pageClass = classifyPage(refText, {
    source: refSource,
    imageOnly,
  });

  const pageId = db.upsertPage({
    fileId: file.id,
    pageNo,
    imagePath,
    width,
    height,
    refText,
    pdfText: pdfText && usefulPdfText(pdfText) ? pdfText : null,
    refSource,
    refConfidence,
    pageClass,
  });

  return {
    pageId,
    pageNo,
    imagePath,
    width,
    height,
    refText: refText === null ? null : clampText(refText, config.maxTextChars),
    pdfText:
      pdfText !== null && usefulPdfText(pdfText)
        ? clampText(pdfText, config.maxTextChars)
        : null,
    refSource,
    refConfidence,
    pageClass,
  };
}

export function isSupportedFile(file: string): boolean {
  const ext = path.extname(file).slice(1).toLowerCase();
  return SUPPORTED_EXTS.has(ext);
}

export function pageMime(file: string): string {
  return mimeFor(file);
}

export function scanTimestamp(): string {
  return nowIso();
}
