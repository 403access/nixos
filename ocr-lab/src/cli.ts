#!/usr/bin/env bun
import { stat } from "node:fs/promises";
import { createLab } from "./lab";
import { normalizeRunRequest } from "./bench/plan";
import { aggregateLeaderboard, aggregateRun } from "./bench/aggregate";
import { scanCorpus } from "./corpus";
import { startServer } from "./server";
import type { CreateRunRequest, StrategyId } from "./types";
import { nowIso, runCommand, which } from "./util";

function arg(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1] ?? fallback;
  const prefixed = process.argv.find((item) => item.startsWith(`--${name}=`));
  return prefixed ? prefixed.slice(name.length + 3) : fallback;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function list(value: string | undefined): string[] {
  return value
    ? value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
}

function pretty(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? "help";
  if (command === "serve") {
    startServer();
    return;
  }

  const lab = createLab();
  if (command === "doctor") {
    await doctor(lab);
  } else if (command === "scan") {
    const result = await scanCorpus(lab.config, lab.db, {
      maxFiles: Number.parseInt(arg("max-files", "500") ?? "500", 10),
      prune: flag("prune"),
    });
    pretty(result);
  } else if (command === "engines") {
    pretty({ engines: await lab.registry.publicEngines(flag("refresh")) });
  } else if (command === "stats") {
    pretty(lab.db.stats());
  } else if (command === "runs") {
    pretty({ runs: lab.db.listRuns(Number.parseInt(arg("limit", "20") ?? "20", 10)) });
  } else if (command === "leaderboard") {
    pretty({ leaderboard: aggregateLeaderboard(lab.db.listAllResultSummary()) });
  } else if (command === "run") {
    const request: CreateRunRequest = {
      name: arg("name"),
      engineIds: list(arg("engines")),
      strategies: list(arg("strategies")) as StrategyId[],
      referenceMode: (arg("reference") as CreateRunRequest["referenceMode"]) ?? "auto",
      fileIds: list(arg("files")).map((id) => Number.parseInt(id, 10)),
      maxFiles: Number.parseInt(arg("max-files", "20") ?? "20", 10),
      maxPagesPerFile: Number.parseInt(arg("pages", "4") ?? "4", 10),
      dpi: Number.parseInt(arg("dpi", "180") ?? "180", 10),
      concurrency: Number.parseInt(arg("concurrency", "1") ?? "1", 10),
      scorerId: arg("scorer") ?? null,
    };
    const config = normalizeRunRequest(lab.config, request);
    const id = lab.db.createRun({ name: config.name, config });
    lab.runs.start(id);
    if (!flag("no-wait")) await lab.runs.wait(id);
    const run = lab.db.getRun(id);
    const rows = lab.db.listRunSummary(id);
    pretty({ run, ...aggregateRun(rows, id) });
  } else if (command === "export") {
    const id = Number.parseInt(arg("run", "0") ?? "0", 10);
    const run = lab.db.getRun(id);
    if (!run) throw new Error(`no run ${id}`);
    const results = lab.db.listResults(id, { limit: 50_000 });
    const payload = {
      exportedAt: nowIso(),
      run,
      leaderboard: aggregateRun(results, id),
      files: lab.db.countRunFiles(id),
      pagesWithReference: lab.db.countRunReferences(id),
      results,
    };
    const file = arg("out");
    if (file) {
      await Bun.write(file, JSON.stringify(payload, null, 2));
      console.log(`wrote ${file}`);
    } else {
      pretty(payload);
    }
  } else {
    console.log(`OCR Lab

Usage:
  bun run src/cli.ts serve
  bun run src/cli.ts scan [--max-files 500]
  bun run src/cli.ts engines [--refresh]
  bun run src/cli.ts run [--engines tesseract,...] [--files 1,2]
                        [--max-files 20] [--pages 4] [--dpi 180]
                        [--strategies best-jev,consensus,cascade,digital-first,oracle]
                        [--reference auto|sidecar|pdf-text|consensus|none]
                        [--scorer minicpm-jev] [--concurrency 1] [--no-wait]
  bun run src/cli.ts leaderboard
  bun run src/cli.ts export --run 1 [--out run.json]
  bun run src/cli.ts doctor
  bun run src/cli.ts stats
  bun run src/cli.ts runs
`);
  }
  lab.db.close();
}

async function doctor(lab: ReturnType<typeof createLab>): Promise<void> {
  const tank = await stat(lab.config.tankRoot).catch(() => null);
  const checks = [
    {
      name: "corpus root",
      ok: tank?.isDirectory() === true,
      detail: tank?.isDirectory()
        ? `${lab.config.tankRoot} is readable`
        : `${lab.config.tankRoot} is not a directory; set OCR_LAB_TANK`,
    },
    {
      name: "tesseract",
      ok: which("tesseract") !== null,
      detail: which("tesseract") ?? "install tesseract-ocr",
    },
    {
      name: "poppler",
      ok: which("pdftoppm") !== null && which("pdftotext") !== null && which("pdfinfo") !== null,
      detail: [which("pdftoppm"), which("pdftotext"), which("pdfinfo")].filter(Boolean).join(", ") || "install poppler-utils",
    },
    {
      name: "data directory",
      ok: true,
      detail: lab.config.dataDir,
    },
    {
      name: "read-only policy",
      ok: true,
      detail:
        "the lab never writes to the corpus; Docker should mount it :ro and the scanner rejects symlinks and traversal",
    },
    {
      name: "CPU-only policy",
      ok: true,
      detail:
        "engines are local subprocesses or loopback HTTP servers; non-local URLs are rejected unless OCR_LAB_ALLOW_REMOTE=1",
    },
  ];
  const tesseract = which("tesseract");
  if (tesseract) {
    const version = await runCommand(["tesseract", "--version"], { timeoutMs: 10_000 });
    checks.find((check) => check.name === "tesseract")!.detail =
      version.stdout.split("\n")[0] ?? tesseract;
  }
  pretty({
    checks,
    engines: await lab.registry.publicEngines(true),
    stats: lab.db.stats(),
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
