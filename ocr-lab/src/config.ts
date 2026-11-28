import { readFileSync } from "node:fs";
import path from "node:path";
import type { EngineConfig, ReferenceMode } from "./types";

const PROJECT_ROOT = path.resolve(import.meta.dir, "..");

function env(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? undefined : value.trim();
}

function bool(name: string, fallback: boolean): boolean {
  const value = env(name);
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function int(name: string, fallback: number): number {
  const value = env(name);
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function float(name: string, fallback: number): number {
  const value = env(name);
  if (value === undefined) return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function defaultDataDir(): string {
  return env("OCR_LAB_DATA") ?? path.join(PROJECT_ROOT, "data");
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

const LOCAL_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "host.docker.internal",
]);

export function assertLocalUrl(value: string, allowRemote = false): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`invalid URL: ${value}`);
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(`only http(s) engine URLs are supported: ${value}`);
  }
  if (allowRemote) return;
  if (LOCAL_HOSTS.has(url.hostname)) return;
  // Docker Compose service names are single-label DNS names on a local,
  // project-scoped network (for example `ollama` or `ocria-nano`). Treat them
  // as local, but never treat a dotted public hostname as local.
  if (!url.hostname.includes(".")) return;
  throw new Error(
    `refusing non-local engine URL ${value}; use a loopback address, a Docker service name, or set OCR_LAB_ALLOW_REMOTE=1 only if you understand the data flow`,
  );
}

export const DEFAULT_EXCLUDES = [
  "Credentials",
  "credentials",
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  "keychains",
  "Keychain",
  "Passwords",
  "passwords",
  "Wallets",
  "wallets",
  "id_rsa",
  "id_ed25519",
  ".env",
  ".netrc",
  ".pgpass",
  "Zugänge",
  "Zugang",
  "Passwort",
  "Passwörter",
  "Kennwort",
  "Mine",
  "hashnest",
  "hashnest.txt",
  "card.txt",
];

export interface AppConfig {
  projectRoot: string;
  host: string;
  port: number;
  token: string | null;
  allowRemote: boolean;
  trustedProxy: boolean;
  tankRoot: string;
  dataDir: string;
  dbPath: string;
  cacheDir: string;
  maxFileBytes: number;
  maxScanFiles: number;
  maxTextChars: number;
  defaultDpi: number;
  defaultConcurrency: number;
  defaultMaxPagesPerFile: number;
  defaultReferenceMode: ReferenceMode;
  defaultTimeoutMs: number;
  tesseractLangs: string;
  excludes: string[];
  sensitiveFilter: boolean;
  consensusMinEngines: number;
  consensusThreshold: number;
  cascadeThreshold: number;
  engines: EngineConfig[];
  docsDir: string;
  siteDir: string;
  webDir: string;
}

function baseEngines(): EngineConfig[] {
  const ollama = normalizeBaseUrl(
    env("OCR_LAB_OLLAMA_URL") ?? "http://127.0.0.1:11434",
  );
  const nano = normalizeBaseUrl(
    env("OCR_LAB_OCRIA_NANO_URL") ?? "http://127.0.0.1:8081",
  );

  return [
    {
      id: "tesseract",
      label: "Tesseract 5",
      kind: "tesseract",
      enabled: bool("OCR_LAB_TESSERACT", true),
      cpu: "native",
      description:
        "The current tank-index baseline. Fast, tiny, fully offline and already installed in the container.",
      langs: env("OCR_LAB_TESSERACT_LANGS") ?? "eng+deu",
      costPerHour: 0,
      timeoutMs: int("OCR_LAB_TESSERACT_TIMEOUT_MS", 120_000),
    },
    {
      id: "ocria-nano-1",
      label: "OCRia-nano-1 (8.1M)",
      kind: "bridge",
      enabled: bool("OCR_LAB_OCRIA_NANO", false),
      cpu: "native",
      description:
        "8.1M-parameter open-weight OCR model. CPU-first by design; the lab talks to the bundled Python bridge over loopback.",
      notes:
        "Models weight availability and the HF remote-code API can change. The bridge loads the model from a local HF cache; pin a revision in OCR_LAB_OCRIA_NANO_MODEL.",
      baseUrl: nano,
      model: env("OCR_LAB_OCRIA_NANO_MODEL") ?? "llamaindex/OCRia-nano-1",
      prompt: env("OCR_LAB_OCRIA_NANO_PROMPT"),
      maxTokens: int("OCR_LAB_OCRIA_NANO_MAX_TOKENS", 4096),
      timeoutMs: int("OCR_LAB_OCRIA_NANO_TIMEOUT_MS", 300_000),
      costPerHour: 0,
    },
    {
      id: "ocria-1",
      label: "OCRia-1 (4B)",
      kind: "openai",
      enabled: bool("OCR_LAB_OCRIA", false),
      cpu: "experimental",
      description:
        "Flagship 4B document model. CPU inference is possible through Ollama/llama.cpp but is a batch job, not interactive.",
      notes:
        "Needs a quantized GGUF and roughly 6-10 GB of free RAM. Expect tens of seconds to minutes per page on CPU. Enabled only when a local model is present.",
      baseUrl: `${ollama}/v1`,
      model: env("OCR_LAB_OCRIA_MODEL") ?? "ocria-1",
      maxTokens: int("OCR_LAB_OCRIA_MAX_TOKENS", 8192),
      timeoutMs: int("OCR_LAB_OCRIA_TIMEOUT_MS", 900_000),
      costPerHour: 0,
    },
    {
      id: "minicpm-ocr-1",
      label: "MiniCPM-OCR 1.0 (1.3B)",
      kind: "openai",
      enabled: bool("OCR_LAB_MINICPM", false),
      cpu: "small",
      description:
        "1.3B document parser for text, tables, formulas, charts and seals. GGUF/llama.cpp and Ollama make CPU execution practical.",
      notes:
        "The full SDK uses a separate PP-DocLayoutV3 stage. The lab sends whole pages with a Markdown prompt so results are comparable with the other engines.",
      baseUrl: `${ollama}/v1`,
      model: env("OCR_LAB_MINICPM_MODEL") ?? "minicpm-ocr:latest",
      maxTokens: int("OCR_LAB_MINICPM_MAX_TOKENS", 8192),
      timeoutMs: int("OCR_LAB_MINICPM_TIMEOUT_MS", 900_000),
      costPerHour: 0,
    },
    {
      id: "minicpm-jev",
      label: "MiniCPM-OCR Jev (2B scorer)",
      kind: "openai",
      enabled: bool("OCR_LAB_JEV", false),
      cpu: "small",
      description:
        "Scores an OCR result from 0 to 1 against the page image. It grades other engines; it is not a parser.",
      notes:
        "Used by the best-jev and cascade strategies. Thresholds are deliberately not hard-coded; calibrate them on your own pages.",
      baseUrl: `${ollama}/v1`,
      model: env("OCR_LAB_JEV_MODEL") ?? "minicpm-ocr-jev:latest",
      maxTokens: int("OCR_LAB_JEV_MAX_TOKENS", 512),
      timeoutMs: int("OCR_LAB_JEV_TIMEOUT_MS", 300_000),
      costPerHour: 0,
      scorer: true,
    },
    {
      id: "unlimited-ocr-2",
      label: "Unlimited-OCR 2 (skipped)",
      kind: "unavailable",
      enabled: false,
      cpu: "not-feasible",
      description:
        "Baidu's unlimited-horizon parser. The published serving path is CUDA + SGLang with custom sparse-attention kernels.",
      notes:
        "No supported CPU backend exists in the upstream release. It is documented as out of scope rather than silently benchmarked against a different implementation.",
      reason:
        "Upstream requires NVIDIA CUDA and the customized SGLang wheel; no CPU inference path is published.",
      costPerHour: 0,
    },
  ];
}

function mergeEngineConfigs(base: EngineConfig[], overlay: unknown): EngineConfig[] {
  if (!Array.isArray(overlay)) return base;
  const byId = new Map(base.map((engine) => [engine.id, engine]));
  for (const item of overlay) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Partial<EngineConfig>;
    if (typeof candidate.id !== "string" || candidate.id.length === 0) continue;
    const current = byId.get(candidate.id);
    if (!current) {
      if (candidate.label && candidate.kind) {
        byId.set(candidate.id, candidate as EngineConfig);
      }
      continue;
    }
    byId.set(candidate.id, { ...current, ...candidate, id: current.id });
  }
  return [...byId.values()];
}

function loadEngineOverlay(): unknown {
  const file = env("OCR_LAB_CONFIG");
  if (!file) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      engines?: unknown;
    };
    return parsed.engines;
  } catch (error) {
    throw new Error(`cannot read OCR_LAB_CONFIG=${file}: ${String(error)}`);
  }
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const dataDir = overrides.dataDir ?? defaultDataDir();
  const allowRemote =
    overrides.allowRemote ?? bool("OCR_LAB_ALLOW_REMOTE", false);
  const host = overrides.host ?? env("OCR_LAB_HOST") ?? "127.0.0.1";
  const tokenFile = env("OCR_LAB_TOKEN_FILE");
  const fileToken = tokenFile
    ? readFileSync(tokenFile, "utf8").trim() || null
    : null;
  const token = overrides.token ?? env("OCR_LAB_TOKEN") ?? fileToken ?? null;
  const trustedProxy =
    overrides.trustedProxy ?? bool("OCR_LAB_TRUST_PROXY", false);
  const loopbackHost = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(
    host,
  );

  if (!loopbackHost && !token && !trustedProxy) {
    throw new Error(
      "a non-loopback OCR_LAB_HOST requires OCR_LAB_TOKEN or OCR_LAB_TRUST_PROXY=1 (Docker internal network behind a loopback proxy)",
    );
  }

  const engines =
    overrides.engines ?? mergeEngineConfigs(baseEngines(), loadEngineOverlay());
  for (const engine of engines) {
    if (
      engine.baseUrl &&
      ["openai", "bridge"].includes(engine.kind)
    ) {
      assertLocalUrl(engine.baseUrl, allowRemote);
    }
  }

  return {
    projectRoot: PROJECT_ROOT,
    host,
    port: overrides.port ?? int("OCR_LAB_PORT", 8790),
    token,
    allowRemote,
    trustedProxy,
    tankRoot:
      overrides.tankRoot ?? env("OCR_LAB_TANK") ?? "/mnt/tank",
    dataDir,
    dbPath:
      overrides.dbPath ?? env("OCR_LAB_DB") ?? path.join(dataDir, "ocr-lab.db"),
    cacheDir:
      overrides.cacheDir ?? env("OCR_LAB_CACHE") ?? path.join(dataDir, "pages"),
    maxFileBytes:
      overrides.maxFileBytes ?? int("OCR_LAB_MAX_FILE_MB", 100) * 1024 * 1024,
    maxScanFiles: overrides.maxScanFiles ?? int("OCR_LAB_MAX_SCAN_FILES", 5000),
    maxTextChars: overrides.maxTextChars ?? int("OCR_LAB_MAX_TEXT_CHARS", 200_000),
    defaultDpi: overrides.defaultDpi ?? int("OCR_LAB_DPI", 180),
    defaultConcurrency:
      overrides.defaultConcurrency ?? int("OCR_LAB_CONCURRENCY", 1),
    defaultMaxPagesPerFile:
      overrides.defaultMaxPagesPerFile ??
      int("OCR_LAB_MAX_PAGES_PER_FILE", 8),
    defaultReferenceMode:
      overrides.defaultReferenceMode ??
      (env("OCR_LAB_REFERENCE_MODE") as ReferenceMode | undefined) ??
      "auto",
    defaultTimeoutMs:
      overrides.defaultTimeoutMs ?? int("OCR_LAB_TIMEOUT_MS", 900_000),
    tesseractLangs:
      overrides.tesseractLangs ?? env("OCR_LAB_TESSERACT_LANGS") ?? "eng+deu",
    excludes:
      overrides.excludes ??
      (env("OCR_LAB_EXCLUDE_NAMES")
        ? env("OCR_LAB_EXCLUDE_NAMES")!.split(",").map((v) => v.trim())
        : DEFAULT_EXCLUDES),
    sensitiveFilter:
      overrides.sensitiveFilter ?? bool("OCR_LAB_SENSITIVE_FILTER", true),
    consensusMinEngines:
      overrides.consensusMinEngines ??
      int("OCR_LAB_CONSENSUS_MIN_ENGINES", 3),
    consensusThreshold:
      overrides.consensusThreshold ??
      float("OCR_LAB_CONSENSUS_THRESHOLD", 0.55),
    cascadeThreshold:
      overrides.cascadeThreshold ?? float("OCR_LAB_CASCADE_THRESHOLD", 0.8),
    engines,
    docsDir: path.join(PROJECT_ROOT, "docs-site", "build"),
    siteDir: path.join(PROJECT_ROOT, "site"),
    webDir: path.join(PROJECT_ROOT, "web", "dist"),
  };
}

export function enabledEngines(config: AppConfig): EngineConfig[] {
  return config.engines.filter((engine) => engine.enabled && engine.kind !== "unavailable");
}

export function engineById(
  config: AppConfig,
  id: string,
): EngineConfig | undefined {
  return config.engines.find((engine) => engine.id === id);
}
