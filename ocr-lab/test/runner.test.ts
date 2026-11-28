import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLab } from "../src/lab";
import { scanCorpus } from "../src/corpus";
import { normalizeRunRequest } from "../src/bench/plan";
import { aggregateRun } from "../src/bench/aggregate";
import type { EngineConfig } from "../src/types";

const directories: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), `ocr-lab-${prefix}-`));
  directories.push(directory);
  return directory;
}

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=",
  "base64",
);

afterAll(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
});

const TEXT = "alpha beta gamma delta epsilon zeta eta theta";

function engine(id: string, output: string): EngineConfig {
  return {
    id,
    label: id,
    kind: "command",
    enabled: true,
    cpu: "native",
    description: "deterministic test engine",
    command: ["sh", "-c", `printf '%s' '${output}'`],
    timeoutMs: 10_000,
  };
}

describe("end-to-end run", () => {
  test("scans, benchmarks, scores and combines without writing to the corpus", async () => {
    const tank = await tempDir("tank");
    const data = await tempDir("data");
    await writeFile(path.join(tank, "page.png"), PNG);
    await writeFile(path.join(tank, "page.png.gt.md"), TEXT);

    const lab = createLab({
      tankRoot: tank,
      dataDir: data,
      dbPath: path.join(data, "index.db"),
      cacheDir: path.join(data, "pages"),
      engines: [engine("echo-a", TEXT), engine("echo-b", TEXT)],
      defaultReferenceMode: "auto",
      excludes: [],
    });
    try {
      const scan = await scanCorpus(lab.config, lab.db, { maxFiles: 10, prune: false });
      expect(scan.scanned).toBe(1);
      expect(scan.pages).toBe(1);
      const file = lab.db.listFiles().files[0];
      expect(file).toBeDefined();
      if (!file) throw new Error("missing file");

      const config = normalizeRunRequest(lab.config, {
        name: "test run",
        engineIds: ["echo-a", "echo-b"],
        strategies: ["consensus", "best-jev"],
        referenceMode: "auto",
        fileIds: [file.id],
        maxFiles: 1,
        maxPagesPerFile: 1,
        dpi: 150,
        concurrency: 1,
      });
      const runId = lab.db.createRun({ name: config.name, config });
      lab.runs.start(runId);
      await lab.runs.wait(runId);

      const run = lab.db.getRun(runId);
      expect(run?.status).toBe("done");
      const rows = lab.db.listResults(runId, { limit: 100 });
      expect(rows.map((row) => row.engine).sort()).toEqual([
        "combo:best-jev",
        "combo:consensus",
        "echo-a",
        "echo-b",
      ]);
      const single = rows.find((row) => row.engine === "echo-a");
      expect(single?.metrics).not.toBeNull();
      expect(single?.text).toBe(TEXT);
      const parsed = single?.metrics ? JSON.parse(single.metrics) : null;
      expect(parsed.cer).toBe(0);
      expect(parsed.referenceSource).toBe("sidecar");

      const aggregate = aggregateRun(rows, runId);
      const echo = aggregate.aggregates.find((row) => row.engine === "echo-a");
      expect(echo?.meanQuality).toBe(1);
      expect(echo?.pagesWithIndependentReference).toBe(1);

      const best = rows.find((row) => row.engine === "combo:best-jev");
      expect(best?.error).toContain("scorer");

      // The cache is under data, and the corpus is untouched.
      expect((await readdir(tank)).sort()).toEqual(["page.png", "page.png.gt.md"]);
      expect((await readdir(path.join(data, "pages"))).length).toBe(1);
    } finally {
      lab.db.close();
    }
  });
});
