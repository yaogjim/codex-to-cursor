import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ReasoningEffort } from "./types";

export interface AppConfig {
  port: number;
  openAiBaseUrl: string;
  openAiApiKey: string;
  defaultModel: string;
  defaultReasoningEffort: ReasoningEffort;
  stateTtlSeconds: number;
  stateMaxRecords: number;
  stateMaxBytes: number;
  stateMaxRecordBytes: number;
  bodyLimitBytes: number;
  upstreamHeaderTimeoutMs: number;
  upstreamIdleTimeoutMs: number;
  upstreamNonStreamTimeoutMs: number;
  upstreamUserAgent: string;
  modelList: string[];
  traceDir?: string;
  tracePayloadMode: "summary" | "full";
  traceMaxBytes: number;
  traceMaxStreamEvents: number;
  logLevel: string;
}

export const DEFAULT_UPSTREAM_USER_AGENT =
  "codex-tui/0.115.0 (Ubuntu 24.4.0; x86_64) vscode/2.7.0-pre.96.patch.0 (codex-tui; 0.115.0)";
export const DEFAULT_MODEL = "gpt-5.4";
export const DEFAULT_REASONING_EFFORT = "xhigh" as const;
export const DEFAULT_STATE_MAX_RECORDS = 500;
export const DEFAULT_STATE_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_STATE_MAX_RECORD_BYTES = 4 * 1024 * 1024;
export const DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS = 60_000;
export const DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_UPSTREAM_NON_STREAM_TIMEOUT_MS = 600_000;
export const DEFAULT_TRACE_MAX_BYTES = 1024 * 1024;
export const DEFAULT_TRACE_MAX_STREAM_EVENTS = 100;

const LOG_LEVELS = new Set(["trace", "debug", "info", "warn", "error", "fatal", "silent"]);

export function loadEnvFile(envPath: string = ".env", env: NodeJS.ProcessEnv = process.env): void {
  const path = resolve(envPath);
  if (!existsSync(path)) {
    return;
  }

  const contents = readFileSync(path, "utf8");
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }

    const separator = line.indexOf("=");
    if (separator <= 0) {
      continue;
    }

    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"")) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (env[key] === undefined) {
      env[key] = value;
    }
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const openAiApiKey = env.OPENAI_API_KEY?.trim();
  if (!openAiApiKey) {
    throw new Error("OPENAI_API_KEY must be configured and non-empty");
  }
  const defaultModel = env.DEFAULT_MODEL ?? DEFAULT_MODEL;

  return {
    port: parseIntegerEnv(env, "PORT", 3060, { min: 1, max: 65535 }),
    openAiBaseUrl:
      env.OPENAI_BASE_URL ?? env.UPSTREAM_BASE_URL ?? "http://127.0.0.1:3030",
    openAiApiKey,
    defaultModel,
    defaultReasoningEffort: DEFAULT_REASONING_EFFORT,
    stateTtlSeconds: parseIntegerEnv(env, "STATE_TTL_SECONDS", 86400, { min: 1 }),
    stateMaxRecords: parseIntegerEnv(env, "STATE_MAX_RECORDS", DEFAULT_STATE_MAX_RECORDS, { min: 1 }),
    stateMaxBytes: parseIntegerEnv(env, "STATE_MAX_BYTES", DEFAULT_STATE_MAX_BYTES, { min: 1 }),
    stateMaxRecordBytes: parseIntegerEnv(env, "STATE_MAX_RECORD_BYTES", DEFAULT_STATE_MAX_RECORD_BYTES, {
      min: 1,
    }),
    bodyLimitBytes: parseIntegerEnv(env, "BODY_LIMIT_MB", 20, { min: 1 }) * 1024 * 1024,
    upstreamHeaderTimeoutMs: parseIntegerEnv(
      env,
      "UPSTREAM_HEADER_TIMEOUT_MS",
      DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS,
      { min: 1 },
    ),
    upstreamIdleTimeoutMs: parseIntegerEnv(
      env,
      "UPSTREAM_IDLE_TIMEOUT_MS",
      DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS,
      { min: 1 },
    ),
    upstreamNonStreamTimeoutMs: parseIntegerEnv(
      env,
      "UPSTREAM_NON_STREAM_TIMEOUT_MS",
      DEFAULT_UPSTREAM_NON_STREAM_TIMEOUT_MS,
      { min: 1 },
    ),
    upstreamUserAgent: env.UPSTREAM_USER_AGENT ?? DEFAULT_UPSTREAM_USER_AGENT,
    modelList: parseModelList(env.MODEL_LIST, defaultModel),
    traceDir: parseOptionalString(env.TRACE_DIR),
    tracePayloadMode: parseTracePayloadMode(env.TRACE_PAYLOAD_MODE),
    traceMaxBytes: parseIntegerEnv(env, "TRACE_MAX_BYTES", DEFAULT_TRACE_MAX_BYTES, { min: 1 }),
    traceMaxStreamEvents: parseIntegerEnv(env, "TRACE_MAX_STREAM_EVENTS", DEFAULT_TRACE_MAX_STREAM_EVENTS, {
      min: 1,
    }),
    logLevel: parseLogLevel(env.LOG_LEVEL),
  };
}

function parseIntegerEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  defaultValue: number,
  bounds: { min?: number; max?: number } = {},
): number {
  const raw = env[name];
  const text = raw === undefined ? String(defaultValue) : raw.trim();
  if (!/^-?\d+$/.test(text)) {
    throw new Error(`${name} must be an integer`);
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${name} must be an integer`);
  }
  if (bounds.min !== undefined && parsed < bounds.min) {
    if (bounds.max !== undefined) {
      throw new Error(`${name} must be an integer between ${bounds.min} and ${bounds.max}`);
    }
    throw new Error(`${name} must be an integer greater than or equal to ${bounds.min}`);
  }
  if (bounds.max !== undefined && parsed > bounds.max) {
    if (bounds.min !== undefined) {
      throw new Error(`${name} must be an integer between ${bounds.min} and ${bounds.max}`);
    }
    throw new Error(`${name} must be an integer less than or equal to ${bounds.max}`);
  }
  return parsed;
}

function parseLogLevel(value: string | undefined): string {
  const level = (value ?? "info").trim().toLowerCase();
  if (!LOG_LEVELS.has(level)) {
    throw new Error(`LOG_LEVEL must be one of: ${[...LOG_LEVELS].join(", ")}`);
  }
  return level;
}

function parseModelList(value: string | undefined, defaultModel: string): string[] {
  const rawModels = value === undefined ? [defaultModel] : value.split(",");
  const models = rawModels.map((model) => model.trim()).filter((model) => model !== "");
  return [...new Set(models.length ? models : [defaultModel])];
}

function parseOptionalString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parseTracePayloadMode(value: string | undefined): "summary" | "full" {
  const mode = (value ?? "summary").trim().toLowerCase();
  if (mode === "summary" || mode === "full") {
    return mode;
  }
  throw new Error("TRACE_PAYLOAD_MODE must be either summary or full");
}
