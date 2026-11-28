import type { OcrMetrics } from "../types";
import { clamp, mean, round } from "../util";

/**
 * OCR quality metrics.
 *
 * CER/WER are computed after a conservative normalization. Markdown syntax is
 * removed so that a model returning `## Heading` and one returning `Heading`
 * are not punished for formatting. Tables are scored separately with a cell
 * F1 proxy; this is not TEDS and the dashboard labels it accordingly.
 */

export interface NormalizeOptions {
  markdown?: boolean;
  lowercase?: boolean;
  keepLineBreaks?: boolean;
}

export function normalizeText(
  input: string,
  options: NormalizeOptions = {},
): string {
  const markdown = options.markdown ?? true;
  const keepLineBreaks = options.keepLineBreaks ?? true;
  let text = (input ?? "")
    .normalize("NFKC")
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200b-\u200d\ufeff]/g, "");

  if (markdown) {
    text = stripMarkdown(text);
  }

  text = text
    .replace(/[\u00a0\u2007\u202f]/g, " ")
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/\t/g, " ")
    .replace(/[ ]{2,}/g, " ");

  if (options.lowercase) text = text.toLocaleLowerCase();

  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const joined = keepLineBreaks ? lines.join("\n") : lines.join(" ");
  return joined.trim();
}

export function stripMarkdown(input: string): string {
  return input
    .replace(/^\s*```.*$/gm, "")
    .replace(/^\s*~~~.*$/gm, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+[.)]\s+/gm, "")
    .replace(/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/gm, "")
    .replace(/^\s*([-*_])\1{2,}\s*$/gm, "")
    .replace(/`{1,3}([^`]+)`{1,3}/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/\[\^[^\]]+\]/g, "")
    .replace(/\\\[(.*?)\\\]/gs, "$1")
    .replace(/\\\((.*?)\\\)/gs, "$1")
    .replace(/\$\$(.*?)\$\$/gs, "$1")
    .replace(/\$(.*?)\$/g, "$1");
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1;
  }
  let endA = a.length;
  let endB = b.length;
  while (
    endA > start &&
    endB > start &&
    a[endA - 1] === b[endB - 1]
  ) {
    endA -= 1;
    endB -= 1;
  }

  const left = Array.from(a.slice(start, endA));
  const right = Array.from(b.slice(start, endB));
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  if (left.length * right.length > 80_000_000) {
    // Refuse to burn minutes on a pathological page. The result is marked by
    // the caller through a truncated CER rather than silently hanging a run.
    return Math.max(left.length, right.length);
  }

  let previous = new Uint32Array(right.length + 1);
  let current = new Uint32Array(right.length + 1);
  for (let j = 0; j <= right.length; j += 1) previous[j] = j;

  for (let i = 1; i <= left.length; i += 1) {
    current[0] = i;
    const leftCode = left[i - 1]?.codePointAt(0) ?? 0;
    for (let j = 1; j <= right.length; j += 1) {
      const cost = leftCode === (right[j - 1]?.codePointAt(0) ?? 0) ? 0 : 1;
      const deletion = (previous[j] ?? 0) + 1;
      const insertion = (current[j - 1] ?? 0) + 1;
      const substitution = (previous[j - 1] ?? 0) + cost;
      current[j] = Math.min(deletion, insertion, substitution);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[right.length] ?? 0;
}

export function words(text: string): string[] {
  const normalized = normalizeText(text, { markdown: true, keepLineBreaks: false });
  return normalized.length === 0 ? [] : normalized.split(/\s+/).filter(Boolean);
}

function lineF1(reference: string, hypothesis: string): number | null {
  const refLines = normalizeText(reference)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const hypLines = normalizeText(hypothesis)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (refLines.length === 0) return null;

  const counts = new Map<string, number>();
  for (const line of refLines) counts.set(line, (counts.get(line) ?? 0) + 1);
  let overlap = 0;
  for (const line of hypLines) {
    const count = counts.get(line) ?? 0;
    if (count > 0) {
      overlap += 1;
      counts.set(line, count - 1);
    }
  }
  if (hypLines.length === 0) return 0;
  const precision = overlap / hypLines.length;
  const recall = overlap / refLines.length;
  if (precision + recall === 0) return 0;
  return (2 * precision * recall) / (precision + recall);
}

interface TableScore {
  cellF1: number | null;
  rowF1: number | null;
}

function tableScore(reference: string, hypothesis: string): TableScore {
  const ref = tableRows(reference);
  const hyp = tableRows(hypothesis);
  if (ref.length === 0) return { cellF1: null, rowF1: null };
  const cellF1 = multisetF1(
    ref.flatMap((row) => row.cells),
    hyp.flatMap((row) => row.cells),
  );
  const rowF1 = multisetF1(
    ref.map((row) => row.cells.join(" | ")),
    hyp.map((row) => row.cells.join(" | ")),
  );
  return { cellF1, rowF1 };
}

function tableRows(text: string): Array<{ cells: string[] }> {
  const rows: Array<{ cells: string[] }> = [];
  const lines = text.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.includes("|")) continue;
    if (/^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(trimmed)) {
      continue;
    }
    const cells = trimmed
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => normalizeText(cell, { keepLineBreaks: false }))
      .filter((cell) => cell.length > 0);
    if (cells.length >= 2) rows.push({ cells });
  }
  return rows;
}

function multisetF1(reference: string[], hypothesis: string[]): number {
  if (reference.length === 0) return 0;
  if (hypothesis.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const item of reference) counts.set(item, (counts.get(item) ?? 0) + 1);
  let overlap = 0;
  for (const item of hypothesis) {
    const count = counts.get(item) ?? 0;
    if (count > 0) {
      overlap += 1;
      counts.set(item, count - 1);
    }
  }
  const precision = overlap / hypothesis.length;
  const recall = overlap / reference.length;
  if (precision + recall === 0) return 0;
  return (2 * precision * recall) / (precision + recall);
}

export function repetitionRatio(text: string): number {
  const tokens = words(text).slice(0, 20_000);
  if (tokens.length < 12) return 0;
  const trigrams = new Map<string, number>();
  for (let i = 0; i + 2 < tokens.length; i += 1) {
    const key = `${tokens[i]} ${tokens[i + 1]} ${tokens[i + 2]}`;
    trigrams.set(key, (trigrams.get(key) ?? 0) + 1);
  }
  const total = Math.max(1, tokens.length - 2);
  const unique = trigrams.size;
  return clamp(1 - unique / total);
}

export interface MetricInput {
  text: string;
  reference: string | null;
  referenceSource: string | null;
  latencyMs: number;
  costPerHour?: number;
  chars?: number;
}

export function computeMetrics(input: MetricInput): OcrMetrics {
  const normalizedHyp = normalizeText(input.text);
  const chars = normalizedHyp.length;
  const wordList = words(input.text);
  const lines = normalizedHyp.length === 0 ? 0 : normalizedHyp.split("\n").filter(Boolean).length;
  const latencyMs = Math.max(0, input.latencyMs);
  const costUsd = ((input.costPerHour ?? 0) * latencyMs) / 3_600_000;

  let cer: number | null = null;
  let wer: number | null = null;
  let charAccuracy: number | null = null;
  let wordAccuracy: number | null = null;
  let exact: boolean | null = null;
  let lineF1Score: number | null = null;
  let tableCellF1: number | null = null;
  let tableRowF1: number | null = null;
  let lengthRatio: number | null = null;
  let referenceChars: number | null = null;

  if (input.reference !== null) {
    const normalizedRef = normalizeText(input.reference);
    referenceChars = normalizedRef.length;
    const refWords = words(input.reference);
    const distance = levenshtein(normalizedRef, normalizedHyp);
    const wordDistance = levenshtein(refWords.join(" "), wordList.join(" "));
    cer = normalizedRef.length === 0 ? (chars === 0 ? 0 : 1) : distance / normalizedRef.length;
    wer = refWords.length === 0 ? (wordList.length === 0 ? 0 : 1) : wordDistance / refWords.length;
    charAccuracy = clamp(1 - cer);
    wordAccuracy = clamp(1 - wer);
    exact = normalizedRef === normalizedHyp;
    lineF1Score = lineF1(input.reference, input.text);
    const tables = tableScore(input.reference, input.text);
    tableCellF1 = tables.cellF1;
    tableRowF1 = tables.rowF1;
    lengthRatio =
      normalizedRef.length === 0
        ? null
        : normalizedHyp.length / normalizedRef.length;
  }

  const qualityScore =
    charAccuracy === null
      ? null
      : clamp(
          0.7 * charAccuracy +
            0.3 * (lineF1Score === null ? charAccuracy : lineF1Score),
        );

  return {
    referenceSource: input.reference === null ? null : input.referenceSource,
    referenceChars,
    chars: input.chars ?? input.text.length,
    words: wordList.length,
    lines,
    cer: cer === null ? null : round(cer, 6),
    wer: wer === null ? null : round(wer, 6),
    charAccuracy: charAccuracy === null ? null : round(charAccuracy, 6),
    wordAccuracy: wordAccuracy === null ? null : round(wordAccuracy, 6),
    exact,
    lineF1: lineF1Score === null ? null : round(lineF1Score, 6),
    tableCellF1: tableCellF1 === null ? null : round(tableCellF1, 6),
    tableRowF1: tableRowF1 === null ? null : round(tableRowF1, 6),
    lengthRatio: lengthRatio === null ? null : round(lengthRatio, 4),
    repetition: round(repetitionRatio(input.text), 6),
    empty: normalizedHyp.length === 0,
    latencyMs: round(latencyMs, 2),
    charsPerSecond: latencyMs <= 0 ? 0 : round(chars / (latencyMs / 1000), 3),
    pagesPerMinute: latencyMs <= 0 ? 0 : round(60_000 / latencyMs, 4),
    costUsd: round(costUsd, 8),
    qualityScore: qualityScore === null ? null : round(qualityScore, 6),
  };
}

/**
 * Symmetric agreement between two OCR outputs, in [0, 1]. Used only when no
 * reference exists; it must never be presented as accuracy.
 */
export function agreement(a: string, b: string): number {
  const left = normalizeText(a);
  const right = normalizeText(b);
  if (left.length === 0 && right.length === 0) return 1;
  if (left.length === 0 || right.length === 0) return 0;
  const forward = levenshtein(left, right) / Math.max(left.length, right.length);
  return clamp(1 - forward);
}

export function consensusReference(
  candidates: Array<{ engine: string; text: string }>,
  minimumEngines = 3,
): {
  engine: string;
  text: string;
  support: number;
  agreement: number;
  supportEngineIds: string[];
} | null {
  const usable = candidates.filter((candidate) => candidate.text.trim().length > 0);
  if (usable.length < minimumEngines) return null;

  const similarities = new Map<string, number[]>();
  for (const candidate of usable) similarities.set(candidate.engine, []);
  for (let i = 0; i < usable.length; i += 1) {
    for (let j = i + 1; j < usable.length; j += 1) {
      const left = usable[i];
      const right = usable[j];
      if (!left || !right) continue;
      const score = agreement(left.text, right.text);
      similarities.get(left.engine)?.push(score);
      similarities.get(right.engine)?.push(score);
    }
  }

  let best: (typeof usable)[number] | null = null;
  let bestSupport = -1;
  for (const candidate of usable) {
    const values = similarities.get(candidate.engine) ?? [];
    const support = mean(values) ?? 0;
    if (support > bestSupport) {
      best = candidate;
      bestSupport = support;
    }
  }
  if (!best) return null;
  return {
    engine: best.engine,
    text: best.text,
    support: round(bestSupport, 6),
    agreement: round(bestSupport, 6),
    supportEngineIds: usable.map((candidate) => candidate.engine),
  };
}
