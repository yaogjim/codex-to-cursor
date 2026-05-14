import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MODEL, loadConfig } from "../src/config";

const REQUIRED_ENV = {
  OPENAI_API_KEY: "test-key",
};

test("loadConfig uses production-safe defaults for logging, timeouts, and state limits", () => {
  const config = loadConfig(REQUIRED_ENV as NodeJS.ProcessEnv);

  assert.equal(config.logLevel, "info");
  assert.equal(config.upstreamHeaderTimeoutMs, 60_000);
  assert.equal(config.upstreamIdleTimeoutMs, 120_000);
  assert.equal(config.upstreamNonStreamTimeoutMs, 600_000);
  assert.equal(config.stateMaxRecords, 500);
  assert.equal(config.stateMaxBytes, 64 * 1024 * 1024);
  assert.equal(config.stateMaxRecordBytes, 4 * 1024 * 1024);
  assert.deepEqual(config.modelList, [DEFAULT_MODEL]);
  assert.equal(config.traceDir, undefined);
  assert.equal(config.tracePayloadMode, "summary");
  assert.equal(config.traceMaxBytes, 1024 * 1024);
  assert.equal(config.traceMaxStreamEvents, 100);
});

test("loadConfig parses MODEL_LIST with deduplication", () => {
  const config = loadConfig({
    ...REQUIRED_ENV,
    DEFAULT_MODEL: "gpt-5.4",
    MODEL_LIST: "gpt-5.4, deepseek-v4-pro, gpt-5.4, qwen3-coder",
  } as NodeJS.ProcessEnv);

  assert.deepEqual(config.modelList, ["gpt-5.4", "deepseek-v4-pro", "qwen3-coder"]);
});

test("loadConfig rejects invalid numeric environment variables with variable names", () => {
  assert.throws(
    () => loadConfig({ ...REQUIRED_ENV, PORT: "not-a-number" } as NodeJS.ProcessEnv),
    /PORT must be an integer/,
  );
  assert.throws(
    () => loadConfig({ ...REQUIRED_ENV, PORT: "70000" } as NodeJS.ProcessEnv),
    /PORT must be an integer between 1 and 65535/,
  );
  assert.throws(
    () => loadConfig({ ...REQUIRED_ENV, STATE_TTL_SECONDS: "0" } as NodeJS.ProcessEnv),
    /STATE_TTL_SECONDS must be an integer greater than or equal to 1/,
  );
  assert.throws(
    () => loadConfig({ ...REQUIRED_ENV, BODY_LIMIT_MB: "-1" } as NodeJS.ProcessEnv),
    /BODY_LIMIT_MB must be an integer greater than or equal to 1/,
  );
  assert.throws(
    () => loadConfig({ ...REQUIRED_ENV, UPSTREAM_IDLE_TIMEOUT_MS: "NaN" } as NodeJS.ProcessEnv),
    /UPSTREAM_IDLE_TIMEOUT_MS must be an integer/,
  );
  assert.throws(
    () => loadConfig({ ...REQUIRED_ENV, TRACE_MAX_BYTES: "0" } as NodeJS.ProcessEnv),
    /TRACE_MAX_BYTES must be an integer greater than or equal to 1/,
  );
  assert.throws(
    () => loadConfig({ ...REQUIRED_ENV, TRACE_MAX_STREAM_EVENTS: "-1" } as NodeJS.ProcessEnv),
    /TRACE_MAX_STREAM_EVENTS must be an integer greater than or equal to 1/,
  );
});

test("loadConfig rejects unsupported log levels", () => {
  assert.throws(
    () => loadConfig({ ...REQUIRED_ENV, LOG_LEVEL: "verbose" } as NodeJS.ProcessEnv),
    /LOG_LEVEL must be one of/,
  );
});

test("loadConfig rejects unsupported trace payload modes", () => {
  assert.throws(
    () => loadConfig({ ...REQUIRED_ENV, TRACE_PAYLOAD_MODE: "unsafe" } as NodeJS.ProcessEnv),
    /TRACE_PAYLOAD_MODE must be either summary or full/,
  );
});
