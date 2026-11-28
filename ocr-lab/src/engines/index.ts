import { readFile, stat } from "node:fs/promises";
import type { AppConfig } from "../config";
import type {
  EngineAvailability,
  EngineConfig,
  PublicEngine,
} from "../types";
import { clamp, nowIso, runCommand, which } from "../util";
import { mimeFor } from "../security";

export interface OcrInput {
  imagePath: string;
  mime?: string;
  pageNo: number;
  filePath: string;
  prompt?: string;
}

export interface OcrOutput {
  text: string;
  confidence?: number;
  meta?: Record<string, unknown>;
}

export interface RunContext {
  config: AppConfig;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface OcrEngine {
  readonly config: EngineConfig;
  available(): Promise<EngineAvailability>;
  run(input: OcrInput, context: RunContext): Promise<OcrOutput>;
}

const MAX_IMAGE_BYTES = 40 * 1024 * 1024;

const OCR_PROMPT = `Transcribe this document page into clean GitHub-flavored Markdown.

Rules:
- Preserve the reading order and the document structure.
- Use headings, lists, blockquotes and pipe tables where they exist.
- Render formulas as LaTeX.
- Keep footnote and reference markers in place.
- Do not summarize, translate, explain or add commentary.
- Output only the page content.`;

export const JEV_PROMPT = `You are an OCR quality judge. You see a document page and the OCR text produced for it.
Return ONLY a JSON object with this shape:
{"score": 0.0, "issues": [{"kind": "text|table|formula|layout|missing|extra", "detail": "short reason"}]}

The score is the fraction of the page that is faithfully represented:
- 1.0: complete, faithful, correctly ordered, no invented content.
- 0.8: minor errors that a reader can correct.

- 0.5: a substantial region or table is wrong or missing.
- 0.2: most of the page is wrong or missing.
- 0.0: empty, unrelated, or fabricated.
Be strict about numbers, table cells, formulas and reading order.`;

function asDataUrl(bytes: Uint8Array, mime: string): string {
  return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
}

async function imageDataUrl(
  file: string,
): Promise<{ url: string; mime: string; bytes: number }> {
  const info = await stat(file);
  if (!info.isFile()) throw new Error(`not a file: ${file}`);
  if (info.size > MAX_IMAGE_BYTES) {
    throw new Error(`image is ${info.size} bytes; limit is ${MAX_IMAGE_BYTES}`);
  }
  const bytes = new Uint8Array(await readFile(file));
  const mime = mimeFor(file);
  return { url: asDataUrl(bytes, mime), mime, bytes: bytes.byteLength };
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

class TesseractEngine implements OcrEngine {
  constructor(readonly config: EngineConfig) {}

  async available(): Promise<EngineAvailability> {
    if (!which("tesseract")) {
      return {
        id: this.config.id,
        available: false,
        detail: "tesseract is not installed in this container",
        checkedAt: nowIso(),
      };
    }
    const version = await runCommand(["tesseract", "--version"], {
      timeoutMs: 10_000,
    });
    const line = version.stdout.split("\n")[0] ?? "tesseract";
    const langs = await runCommand(["tesseract", "--list-langs"], {
      timeoutMs: 10_000,
    });
    const availableLangs = new Set(
      langs.stdout
        .split("\n")
        .map((item) => item.trim())
        .filter((item) => item && !item.startsWith("List of")),
    );
    const requested = (this.config.langs ?? "eng").split("+").filter(Boolean);
    const missing = requested.filter((lang) => !availableLangs.has(lang));
    return {
      id: this.config.id,
      available: version.exitCode === 0,
      version: line.replace(/^tesseract\s*/i, ""),
      detail:
        missing.length === 0
          ? `language packs: ${requested.join("+")}`
          : `missing language packs: ${missing.join(", ")}; install them or set OCR_LAB_TESSERACT_LANGS`,
      checkedAt: nowIso(),
    };
  }

  async run(input: OcrInput, context: RunContext): Promise<OcrOutput> {
    const langs = this.config.langs ?? context.config.tesseractLangs;
    const result = await runCommand(
      [
        "tesseract",
        input.imagePath,
        "stdout",
        "-l",
        langs,
        "--psm",
        "3",
      ],
      {
        timeoutMs: this.config.timeoutMs ?? context.timeoutMs,
        maxBytes: context.config.maxTextChars * 4,
      },
    );
    if (result.exitCode !== 0) {
      throw new Error(
        `tesseract exited ${result.exitCode}: ${result.stderr.slice(0, 300)}`,
      );
    }
    return {
      text: result.stdout,
      meta: {
        version: "tesseract",
        langs,
        stderr: result.stderr.slice(0, 500) || undefined,
      },
    };
  }
}

interface ChatResponse {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }>;
    };
  }>;
  usage?: Record<string, unknown>;
  error?: { message?: string };
}

export class OpenAIEngine implements OcrEngine {
  constructor(readonly config: EngineConfig) {}

  private base(): string {
    return (this.config.baseUrl ?? "http://127.0.0.1:11434/v1").replace(
      /\/+$/,
      "",
    );
  }

  async available(): Promise<EngineAvailability> {
    try {
      const response = await fetchWithTimeout(
        `${this.base()}/models`,
        { headers: this.headers() },
        3000,
      );
      if (!response.ok) {
        // llama.cpp and some minimal servers do not implement /models but do
        // implement /v1/chat/completions. A 404 is reachability, not failure.
        if (response.status === 404) {
          return {
            id: this.config.id,
            available: true,
            version: this.config.model,
            detail: `endpoint reachable; /models is not implemented (assuming ${this.config.model ?? "the configured model"})`,
            checkedAt: nowIso(),
          };
        }
        return {
          id: this.config.id,
          available: false,
          detail: `endpoint ${this.base()} returned HTTP ${response.status}`,
          checkedAt: nowIso(),
        };
      }
      const payload = (await response.json()) as {
        data?: Array<{ id?: string }>;
      };
      const models = (payload.data ?? [])
        .map((item) => item.id)
        .filter((id): id is string => typeof id === "string");
      const listed = models.includes(this.config.model ?? "");
      return {
        id: this.config.id,
        available: true,
        version: this.config.model,
        detail: listed
          ? `model ${this.config.model} is loaded`
          : `endpoint reachable; ${this.config.model ?? "model"} not in /models (it may still be loadable)`,
        checkedAt: nowIso(),
      };
    } catch (error) {
      return {
        id: this.config.id,
        available: false,
        detail: `cannot reach ${this.base()}: ${error instanceof Error ? error.message : String(error)}`,
        checkedAt: nowIso(),
      };
    }
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.config.apiKey) headers.Authorization = `Bearer ${this.config.apiKey}`;
    return headers;
  }

  async complete(
    input: OcrInput,
    textPrompt: string,
    context: RunContext,
  ): Promise<{ text: string; payload: ChatResponse }> {
    const image = await imageDataUrl(input.imagePath);
    const body = {
      model: this.config.model,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: textPrompt },
            { type: "image_url", image_url: { url: image.url } },
          ],
        },
      ],
      temperature: 0,
      max_tokens: this.config.maxTokens ?? 8192,
      stream: false,
    };
    const response = await fetchWithTimeout(
      `${this.base()}/chat/completions`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
      },
      this.config.timeoutMs ?? context.timeoutMs,
    );
    const raw = await response.text();
    let payload: ChatResponse;
    try {
      payload = JSON.parse(raw) as ChatResponse;
    } catch {
      throw new Error(
        `non-JSON response from ${this.config.id} (HTTP ${response.status}): ${raw.slice(0, 300)}`,
      );
    }
    if (!response.ok) {
      throw new Error(
        `${this.config.id} HTTP ${response.status}: ${payload.error?.message ?? raw.slice(0, 300)}`,
      );
    }
    const content = payload.choices?.[0]?.message?.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part) => (typeof part.text === "string" ? part.text : ""))
              .join("")
          : "";
    return { text, payload };
  }

  async run(input: OcrInput, context: RunContext): Promise<OcrOutput> {
    const prompt =
      input.prompt ?? this.config.prompt ?? OCR_PROMPT;
    const result = await this.complete(input, prompt, context);
    return {
      text: result.text,
      meta: {
        model: this.config.model,
        usage: result.payload.usage ?? null,
      },
    };
  }
}

class BridgeEngine implements OcrEngine {
  constructor(readonly config: EngineConfig) {}

  private base(): string {
    return (this.config.baseUrl ?? "http://127.0.0.1:8081").replace(/\/+$/, "");
  }

  async available(): Promise<EngineAvailability> {
    try {
      const response = await fetchWithTimeout(`${this.base()}/health`, {}, 3000);
      if (!response.ok) {
        return {
          id: this.config.id,
          available: false,
          detail: `bridge returned HTTP ${response.status}`,
          checkedAt: nowIso(),
        };
      }
      const payload = (await response.json()) as {
        model?: string;
        device?: string;
        detail?: string;
      };
      return {
        id: this.config.id,
        available: true,
        version: payload.model,
        detail:
          payload.detail ??
          `bridge reachable (${payload.device ?? "cpu"}); model ${this.config.model ?? "unknown"}`,
        checkedAt: nowIso(),
      };
    } catch (error) {
      return {
        id: this.config.id,
        available: false,
        detail: `cannot reach ${this.base()}: ${error instanceof Error ? error.message : String(error)}`,
        checkedAt: nowIso(),
      };
    }
  }

  async run(input: OcrInput, context: RunContext): Promise<OcrOutput> {
    const image = await imageDataUrl(input.imagePath);
    const response = await fetchWithTimeout(
      `${this.base()}/ocr`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          image_base64: image.url.split(",", 2)[1] ?? "",
          mime: image.mime,
          prompt:
            input.prompt ?? this.config.prompt ?? OCR_PROMPT,
          max_tokens: this.config.maxTokens ?? 4096,
          model: this.config.model,
        }),
      },
      this.config.timeoutMs ?? context.timeoutMs,
    );
    const raw = await response.text();
    if (!response.ok) {
      throw new Error(
        `${this.config.id} bridge HTTP ${response.status}: ${raw.slice(0, 300)}`,
      );
    }
    let payload: { text?: string; meta?: Record<string, unknown> };
    try {
      payload = JSON.parse(raw) as typeof payload;
    } catch {
      return { text: raw, meta: { bridge: true } };
    }
    return {
      text: payload.text ?? "",
      meta: { ...payload.meta, bridge: true, model: this.config.model },
    };
  }
}

class CommandEngine implements OcrEngine {
  constructor(readonly config: EngineConfig) {}

  async available(): Promise<EngineAvailability> {
    const binary = this.config.command?.[0];
    if (!binary) {
      return {
        id: this.config.id,
        available: false,
        detail: "command adapter has no command",
        checkedAt: nowIso(),
      };
    }
    const resolved = which(binary);
    return {
      id: this.config.id,
      available: resolved !== null,
      version: resolved ?? undefined,
      detail: resolved
        ? `command: ${this.config.command?.join(" ")}`
        : `binary not found: ${binary}`,
      checkedAt: nowIso(),
    };
  }

  async run(input: OcrInput, context: RunContext): Promise<OcrOutput> {
    const template = this.config.command ?? [];
    const argv = template.map((part) =>
      part
        .replaceAll("{image}", input.imagePath)
        .replaceAll("{prompt}", input.prompt ?? this.config.prompt ?? OCR_PROMPT)
        .replaceAll("{mime}", input.mime ?? mimeFor(input.imagePath)),
    );
    const result = await runCommand(argv, {
      timeoutMs: this.config.timeoutMs ?? context.timeoutMs,
      maxBytes: context.config.maxTextChars * 4,
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `${this.config.id} exited ${result.exitCode}: ${result.stderr.slice(0, 300)}`,
      );
    }
    return {
      text: result.stdout,
      meta: { command: argv.map((item) => (item === input.imagePath ? "{image}" : item)) },
    };
  }
}

class UnavailableEngine implements OcrEngine {
  constructor(readonly config: EngineConfig) {}

  async available(): Promise<EngineAvailability> {
    return {
      id: this.config.id,
      available: false,
      detail: this.config.reason ?? this.config.notes ?? "not available",
      checkedAt: nowIso(),
    };
  }

  async run(): Promise<OcrOutput> {
    throw new Error(this.config.reason ?? "engine is unavailable");
  }
}

export function createEngine(config: EngineConfig): OcrEngine {
  switch (config.kind) {
    case "tesseract":
      return new TesseractEngine(config);
    case "openai":
      return new OpenAIEngine(config);
    case "bridge":
      return new BridgeEngine(config);
    case "command":
      return new CommandEngine(config);
    case "unavailable":
      return new UnavailableEngine(config);
    default:
      return new UnavailableEngine(config);
  }
}

export class EngineRegistry {
  private readonly engines = new Map<string, OcrEngine>();
  private readonly availabilityCache = new Map<
    string,
    { at: number; value: EngineAvailability }
  >();

  constructor(config: AppConfig) {
    for (const engine of config.engines) {
      this.engines.set(engine.id, createEngine(engine));
    }
  }

  get(id: string): OcrEngine | undefined {
    return this.engines.get(id);
  }

  all(): OcrEngine[] {
    return [...this.engines.values()];
  }

  async availability(id: string, refresh = false): Promise<EngineAvailability> {
    const engine = this.engines.get(id);
    if (!engine) {
      return {
        id,
        available: false,
        detail: "unknown engine",
        checkedAt: nowIso(),
      };
    }
    const cached = this.availabilityCache.get(id);
    if (!refresh && cached && Date.now() - cached.at < 30_000) {
      return cached.value;
    }
    const value = await engine.available();
    this.availabilityCache.set(id, { at: Date.now(), value });
    return value;
  }

  async publicEngines(refresh = false): Promise<PublicEngine[]> {
    return await Promise.all(
      this.all().map(async (engine) => ({
        ...engine.config,
        availability: await this.availability(engine.config.id, refresh),
      })),
    );
  }
}

export interface ScoreResult {
  score: number | null;
  payload: Record<string, unknown>;
  error: string | null;
}

export class JevScorer {
  constructor(
    readonly engine: OpenAIEngine,
    readonly id: string,
  ) {}

  async available(): Promise<EngineAvailability> {
    return this.engine.available();
  }

  async score(
    input: OcrInput,
    targetText: string,
    context: RunContext,
  ): Promise<ScoreResult> {
    const prompt = `${JEV_PROMPT}\n\nOCR TEXT TO JUDGE:\n<<<\n${clampTextForPrompt(targetText, 24_000)}\n>>>`;
    try {
      const result = await this.engine.complete(input, prompt, context);
      const parsed = parseJev(result.text);
      return {
        score: parsed.score,
        payload: { ...parsed, raw: result.text.slice(0, 2000) },
        error: parsed.score === null ? "could not parse a score" : null,
      };
    } catch (error) {
      return {
        score: null,
        payload: {},
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

function clampTextForPrompt(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[truncated]`;
}

export function parseJev(raw: string): {
  score: number | null;
  issues: Array<{ kind?: string; detail?: string }>;
  parse: "json" | "regex" | "none";
} {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1)) as {
        score?: unknown;
        issues?: unknown;
      };
      const score =
        typeof parsed.score === "number"
          ? clamp(parsed.score, 0, 1)
          : typeof parsed.score === "string"
            ? clamp(Number.parseFloat(parsed.score), 0, 1)
            : null;
      const issues = Array.isArray(parsed.issues)
        ? parsed.issues.filter(
            (item): item is { kind?: string; detail?: string } =>
              typeof item === "object" && item !== null,
          )
        : [];
      if (score !== null && Number.isFinite(score)) {
        return { score, issues, parse: "json" };
      }
    } catch {
      // Fall through to the regex.
    }
  }
  const match = raw.match(/(?:score|quality)\s*[:=]\s*(0(?:\.\d+)?|1(?:\.0+)?)/i);
  if (match?.[1]) {
    return {
      score: clamp(Number.parseFloat(match[1]), 0, 1),
      issues: [],
      parse: "regex",
    };
  }
  return { score: null, issues: [], parse: "none" };
}

export function isScorer(config: EngineConfig): boolean {
  return config.scorer === true;
}

export { OCR_PROMPT };
