import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLab } from "../src/lab";
import { scanCorpus } from "../src/corpus";
import { simulatePipeline, evaluatePipelineTests } from "../src/pipelines/simulate";
import { validatePipeline } from "../src/pipelines/validate";
import type {
  PipelineGraph,
  PipelineTestRecord,
} from "../src/pipelines/types";
import type { EngineConfig } from "../src/types";

const directories: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), `ocr-lab-pipe-${prefix}-`));
  directories.push(directory);
  return directory;
}

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=",
  "base64",
);
const TEXT = "alpha beta gamma delta epsilon zeta eta theta";

function engine(id: string): EngineConfig {
  return {
    id,
    label: id,
    kind: "command",
    enabled: true,
    cpu: "native",
    description: "deterministic test engine",
    command: ["sh", "-c", `printf '%s' '${TEXT}'`],
    timeoutMs: 10_000,
  };
}

function graph(fileId: number): PipelineGraph {
  return {
    nodes: [
      {
        id: "source",
        type: "source",
        position: { x: 0, y: 0 },
        data: {
          label: "Source",
          fileIds: [fileId],
          maxFiles: 1,
          maxPagesPerFile: 1,
          dpi: 120,
          referenceMode: "auto",
        },
      },
      {
        id: "reference",
        type: "reference",
        position: { x: 200, y: 0 },
        data: { label: "Reference", referenceMode: "auto" },
      },
      {
        id: "engine",
        type: "engine",
        position: { x: 400, y: 0 },
        data: { label: "Echo", engineId: "echo-a" },
      },
      {
        id: "output",
        type: "output",
        position: { x: 600, y: 0 },
        data: { label: "Output" },
      },
    ],
    edges: [
      { id: "e1", source: "source", target: "reference" },
      { id: "e2", source: "reference", target: "engine" },
      { id: "e3", source: "engine", target: "output" },
    ],
  };
}

afterAll(async () => {
  await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("pipeline validation", () => {
  test("detects missing engines and cycles", () => {
    const config = createLab({ engines: [engine("echo-a")] } as never).config;
    const cycle: PipelineGraph = {
      nodes: [
        { id: "source", type: "source", position: { x: 0, y: 0 }, data: {} },
        { id: "engine", type: "engine", position: { x: 1, y: 0 }, data: { engineId: "echo-a" } },
        { id: "output", type: "output", position: { x: 2, y: 0 }, data: {} },
      ],
      edges: [
        { id: "a", source: "source", target: "engine" },
        { id: "b", source: "engine", target: "engine" },
        { id: "c", source: "engine", target: "output" },
      ],
    };
    const result = validatePipeline(config, cycle);
    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => error.includes("cycle") || error.includes("itself"))).toBe(true);
  });

  test("accepts the minimal graph", async () => {
    const lab = createLab({ engines: [engine("echo-a")] } as never);
    const config = lab.config;
    const result = validatePipeline(config, graph(1));
    expect(result.valid).toBe(true);
    lab.db.close();
  });
});

describe("pipeline simulation and tests", () => {
  test("runs a DAG and evaluates assertions", async () => {
    const tank = await tempDir("tank");
    const data = await tempDir("data");
    await writeFile(path.join(tank, "page.png"), PNG);
    await writeFile(path.join(tank, "page.png.gt.md"), TEXT);
    const lab = createLab({
      tankRoot: tank,
      dataDir: data,
      dbPath: path.join(data, "index.db"),
      cacheDir: path.join(data, "pages"),
      engines: [engine("echo-a")],
      excludes: [],
    } as never);
    try {
      await scanCorpus(lab.config, lab.db, { maxFiles: 10, prune: false });
      const file = lab.db.listFiles().files[0];
      expect(file).toBeDefined();
      if (!file) throw new Error("missing corpus file");
      const pipelineId = lab.db.createPipeline({
        name: "test pipeline",
        graph: graph(file.id),
      });

      const result = await simulatePipeline(
        { config: lab.config, db: lab.db, registry: lab.registry },
        pipelineId,
        graph(file.id),
        { maxFiles: 1, maxPagesPerFile: 1, dpi: 120 },
      );
      expect(result.summary.pages).toBe(1);
      expect(result.summary.finalCoverage).toBe(1);
      expect(result.summary.independentReferenceCoverage).toBe(1);
      expect(result.summary.meanQuality).toBe(1);
      expect(result.pages[0]?.final?.text).toBe(TEXT);

      const tests: PipelineTestRecord[] = [
        {
          id: 1,
          pipelineId,
          name: "smoke",
          assertions: [
            { type: "noErrors" },
            { type: "minMeanQuality", value: 0.9 },
            { type: "outputExists", value: 1 },
          ],
          createdAt: new Date().toISOString(),
        },
      ];
      const evaluated = evaluatePipelineTests(tests, result);
      expect(evaluated[0]?.passed).toBe(true);
      expect(evaluated[0]?.checks.length).toBe(3);
    } finally {
      lab.db.close();
    }
  });

  test("seeds forkable templates", () => {
    const lab = createLab({ engines: [engine("echo-a")] } as never);
    const pipelines = lab.db.listPipelines();
    expect(pipelines.length).toBeGreaterThan(0);
    const source = pipelines[0];
    if (!source) throw new Error("no seeded pipeline");
    const fork = lab.db.forkPipeline(source.id, "fork test");
    expect(fork?.parentId).toBe(source.id);
    expect(fork?.graph.nodes.length).toBe(source.graph.nodes.length);
    lab.db.close();
  });
});
