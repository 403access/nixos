import { describe, expect, test } from "bun:test";
import {
  agreement,
  computeMetrics,
  consensusReference,
  levenshtein,
  normalizeText,
  repetitionRatio,
} from "../src/bench/metrics";
import { parseJev } from "../src/engines";

describe("text normalization", () => {
  test("removes markdown without destroying words", () => {
    const text = "# Invoice\n\n| Item | Price |\n| --- | --- |\n| Hosting | 12.00 |\n";
    expect(normalizeText(text)).toBe("Invoice\n| Item | Price |\n| Hosting | 12.00 |");
  });

  test("normalizes unicode and whitespace", () => {
    expect(normalizeText("  Café\u00a0\u2014  test  ")).toBe("Café - test");
  });
});

describe("edit distance and quality", () => {
  test("levenshtein handles substitutions", () => {
    expect(levenshtein("kitten", "sitting")).toBe(3);
    expect(levenshtein("", "abc")).toBe(3);
    expect(levenshtein("abc", "abc")).toBe(0);
  });

  test("exact output scores perfectly", () => {
    const reference = "The quick brown fox jumps over the lazy dog.";
    const metrics = computeMetrics({
      text: reference,
      reference,
      referenceSource: "sidecar",
      latencyMs: 1000,
    });
    expect(metrics.cer).toBe(0);
    expect(metrics.wer).toBe(0);
    expect(metrics.exact).toBe(true);
    expect(metrics.charAccuracy).toBe(1);
    expect(metrics.qualityScore).toBe(1);
    expect(metrics.pagesPerMinute).toBe(60);
    expect(metrics.charsPerSecond).toBeGreaterThan(0);
  });

  test("errors reduce CER and WER", () => {
    const reference = "Invoice total is 1,240.00 EUR";
    const metrics = computeMetrics({
      text: "Invoice total is 1,420.00 EUR",
      reference,
      referenceSource: "pdf-text-layer",
      latencyMs: 250,
    });
    expect(metrics.cer).toBeGreaterThan(0);
    expect(metrics.wer).toBeGreaterThan(0);
    expect(metrics.charAccuracy).toBeLessThan(1);
    expect(metrics.lengthRatio).toBe(1);
  });

  test("table cell F1 is reported separately", () => {
    const reference = "| Item | Price |\n| --- | --- |\n| A | 1 |\n| B | 2 |";
    const metrics = computeMetrics({
      text: "| Item | Price |\n| --- | --- |\n| A | 1 |\n| B | 9 |",
      reference,
      referenceSource: "sidecar",
      latencyMs: 100,
    });
    expect(metrics.tableCellF1).not.toBeNull();
    expect(metrics.tableCellF1).toBeLessThan(1);
    expect(metrics.tableCellF1).toBeGreaterThan(0.5);
  });

  test("repetition catches a loop", () => {
    const loop = Array.from({ length: 80 }, () => "the same phrase repeats").join(" ");
    expect(repetitionRatio(loop)).toBeGreaterThan(0.5);
  });
});

describe("agreement and consensus", () => {
  test("agreement is symmetric and bounded", () => {
    expect(agreement("hello world", "hello world")).toBe(1);
    expect(agreement("hello world", "goodbye world")).toBeLessThan(1);
  });

  test("consensus picks the medoid and requires three engines", () => {
    const result = consensusReference(
      [
        { engine: "a", text: "Invoice total 100 EUR due today" },
        { engine: "b", text: "Invoice total 100 EUR due today" },
        { engine: "c", text: "Invoice total 900 EUR due today" },
      ],
      3,
    );
    expect(result).not.toBeNull();
    expect(result?.engine ?? "").toMatch(/^(a|b)$/);
    expect(consensusReference([{ engine: "a", text: "x" }], 3)).toBeNull();
  });
});

describe("Jev parsing", () => {
  test("parses JSON with surrounding prose", () => {
    expect(parseJev('Sure: {"score": 0.82, "issues": [{"kind":"table"}]}').score).toBe(0.82);
  });

  test("falls back to a score regex", () => {
    expect(parseJev("quality: 0.67").score).toBe(0.67);
  });

  test("returns null when nothing is parseable", () => {
    expect(parseJev("no score here").score).toBeNull();
  });
});
