import { mkdirSync } from "node:fs";
import type { AppConfig } from "./config";
import { loadConfig } from "./config";
import { LabDatabase } from "./db";
import { EngineRegistry } from "./engines";
import { RunManager } from "./bench/runner";

export interface Lab {
  config: AppConfig;
  db: LabDatabase;
  registry: EngineRegistry;
  runs: RunManager;
  startedAt: number;
}

export function createLab(overrides: Partial<AppConfig> = {}): Lab {
  const config = loadConfig(overrides);
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(config.cacheDir, { recursive: true });
  const db = new LabDatabase(config.dbPath);
  const registry = new EngineRegistry(config);
  const runs = new RunManager(config, db, registry);
  runs.recoverInterrupted();
  return {
    config,
    db,
    registry,
    runs,
    startedAt: Date.now(),
  };
}
