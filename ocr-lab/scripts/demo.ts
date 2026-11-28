/**
 * One-command demo: make the synthetic corpus, scan it, run Tesseract with the
 * independent references, and print the leaderboard. No model server needed.
 */
import { stat } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const corpus = path.join(root, "demo-corpus");
const data = path.join(root, "data-demo");

if (!(await stat(corpus).catch(() => null))?.isDirectory()) {
  console.log("Generating demo-corpus (requires Ghostscript and Poppler)…");
  const build = Bun.spawn({
    cmd: ["bash", path.join(root, "scripts", "make-demo.sh")],
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await build.exited;
  if (code !== 0) process.exit(code);
}

process.env.OCR_LAB_TANK = corpus;
process.env.OCR_LAB_DATA = data;
process.env.OCR_LAB_DB = path.join(data, "ocr-lab.db");
process.env.OCR_LAB_CACHE = path.join(data, "pages");
process.env.OCR_LAB_TESSERACT_LANGS ??= "eng";
process.env.OCR_LAB_TESSERACT ??= "1";
process.env.OCR_LAB_SENSITIVE_FILTER = "0";
process.env.OCR_LAB_OCRIA_NANO = "0";
process.env.OCR_LAB_OCRIA = "0";
process.env.OCR_LAB_MINICPM = "0";
process.env.OCR_LAB_JEV = "0";

const { createLab } = await import("../src/lab");
const { scanCorpus } = await import("../src/corpus");
const { normalizeRunRequest } = await import("../src/bench/plan");
const { aggregateRun } = await import("../src/bench/aggregate");

const lab = createLab();
try {
  const scan = await scanCorpus(lab.config, lab.db, { maxFiles: 20, prune: false });
  console.log(`Scanned ${scan.scanned} files (${scan.pages} pages) in ${scan.durationMs} ms`);

  const config = normalizeRunRequest(lab.config, {
    name: "demo baseline",
    engineIds: ["tesseract"],
    strategies: ["consensus", "digital-first"],
    referenceMode: "auto",
    maxFiles: 10,
    maxPagesPerFile: 2,
    dpi: 150,
    concurrency: 1,
  });
  const runId = lab.db.createRun({ name: config.name, config });
  lab.runs.start(runId);
  await lab.runs.wait(runId);
  const rows = lab.db.listResults(runId, { limit: 100 });
  const result = aggregateRun(rows, runId);
  console.log(`Run #${runId}: ${lab.db.getRun(runId)?.status}`);
  for (const row of result.aggregates) {
    console.log(
      `${row.engine.padEnd(24)} pages=${row.pages} refs=${row.pagesWithIndependentReference}` +
        ` charAcc=${row.meanCharAccuracy === null ? "—" : (row.meanCharAccuracy * 100).toFixed(1) + "%"}` +
        ` p50=${row.p50LatencyMs === null ? "—" : Math.round(row.p50LatencyMs) + "ms"}`,
    );
  }
  console.log("\nOpen the dashboard with:\n  bun run src/index.ts\n  http://127.0.0.1:8790/app/");
} finally {
  lab.db.close();
}
