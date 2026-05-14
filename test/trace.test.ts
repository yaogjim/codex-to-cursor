import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_UPSTREAM_USER_AGENT } from "../src/config";
import { buildApp } from "../src/server";
import { MemoryResponseStateStore } from "../src/store";
import { TraceWriter } from "../src/trace";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "codex-to-cursor-trace-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("TraceWriter.create returns undefined when trace dir is not configured", () => {
  assert.equal(
    TraceWriter.create({
      dir: undefined,
      payloadMode: "summary",
      maxBytes: 1024,
      maxStreamEvents: 10,
    }),
    undefined,
  );
});

test("summary trace writes private files without prompt or authorization", () => {
  withTempDir((dir) => {
    const writer = TraceWriter.create({
      dir,
      payloadMode: "summary",
      maxBytes: 4096,
      maxStreamEvents: 10,
    });
    assert.ok(writer);

    const trace = writer.start({
      requestId: "req-1",
      method: "POST",
      url: "/v1/responses",
      headers: {
        authorization: "Bearer secret-key",
      },
    });
    trace.recordInboundBody({
      model: "gpt-5.4",
      input: "do not leak this prompt",
      metadata: {
        trace: "do not leak metadata",
      },
    });
    trace.recordUpstreamRequest({
      model: "gpt-5.4",
      messages: [
        {
          role: "user",
          content: "do not leak upstream prompt",
        },
      ],
    });
    trace.finish("completed", {
      httpStatus: 200,
    });

    const stat = statSync(trace.path);
    assert.equal(stat.mode & 0o777, 0o600);
    assert.equal(statSync(writer.sessionDir).mode & 0o777, 0o700);

    const contents = readFileSync(trace.path, "utf8");
    assert.doesNotMatch(contents, /secret-key/);
    assert.doesNotMatch(contents, /do not leak this prompt/);
    assert.doesNotMatch(contents, /do not leak metadata/);
    assert.doesNotMatch(contents, /do not leak upstream prompt/);
    const payload = JSON.parse(contents);
    assert.equal(payload.request.headers.authorization.present, true);
    assert.equal(typeof payload.request.headers.authorization.sha256, "string");
    assert.deepEqual(payload.request.body.metadataKeys, ["trace"]);
    assert.equal(payload.upstream.request.body.messageCount, 1);
  });
});

test("full trace mode writes truncated payloads", () => {
  withTempDir((dir) => {
    const writer = TraceWriter.create({
      dir,
      payloadMode: "full",
      maxBytes: 80,
      maxStreamEvents: 10,
    });
    assert.ok(writer);

    const trace = writer.start({
      requestId: "req-2",
      method: "POST",
      url: "/v1/chat/completions",
      headers: {},
    });
    trace.recordInboundBody({
      messages: [
        {
          role: "user",
          content: "x".repeat(200),
        },
      ],
    });
    trace.finish("completed", {
      httpStatus: 200,
    });

    const payload = JSON.parse(readFileSync(trace.path, "utf8"));
    assert.equal(payload.request.body.truncated, true);
    assert.equal(payload.request.body.bytes > 80, true);
  });
});

test("trace stream chunks are capped", () => {
  withTempDir((dir) => {
    const writer = TraceWriter.create({
      dir,
      payloadMode: "summary",
      maxBytes: 4096,
      maxStreamEvents: 2,
    });
    assert.ok(writer);

    const trace = writer.start({
      requestId: "req-3",
      method: "POST",
      url: "/v1/chat/completions",
      headers: {},
    });
    trace.recordStreamChunk({ direction: "upstream", bytes: 1 });
    trace.recordStreamChunk({ direction: "upstream", bytes: 2 });
    trace.recordStreamChunk({ direction: "upstream", bytes: 3 });
    trace.finish("completed", {
      httpStatus: 200,
    });

    const payload = JSON.parse(readFileSync(trace.path, "utf8"));
    assert.equal(payload.stream.chunks.length, 2);
    assert.equal(payload.stream.truncated, true);
  });
});

test("server writes summary trace for responses requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codex-to-cursor-trace-"));
  const app = buildApp({
    config: {
      port: 3060,
      openAiBaseUrl: "http://127.0.0.1:3030",
      openAiApiKey: "test-key",
      defaultModel: "gpt-5.4",
      defaultReasoningEffort: "xhigh",
      stateTtlSeconds: 86400,
      stateMaxRecords: 500,
      stateMaxBytes: 64 * 1024 * 1024,
      stateMaxRecordBytes: 4 * 1024 * 1024,
      bodyLimitBytes: 20 * 1024 * 1024,
      upstreamHeaderTimeoutMs: 60_000,
      upstreamIdleTimeoutMs: 120_000,
      upstreamNonStreamTimeoutMs: 600_000,
      upstreamUserAgent: DEFAULT_UPSTREAM_USER_AGENT,
      modelList: ["gpt-5.4"],
      traceDir: dir,
      tracePayloadMode: "summary",
      traceMaxBytes: 1024 * 1024,
      traceMaxStreamEvents: 100,
      logLevel: "silent",
    },
    store: new MemoryResponseStateStore(),
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl_trace",
          object: "chat.completion",
          created: 1,
          model: "gpt-5.4",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: "ok",
              },
            },
          ],
          usage: {
            prompt_tokens: 3,
            completion_tokens: 1,
            total_tokens: 4,
          },
        }),
        {
          headers: {
            "content-type": "application/json",
          },
        },
      ),
  });

  try {
    const response = await app.inject({
      method: "POST",
      url: "/v1/responses",
      headers: {
        authorization: "Bearer test-key",
      },
      payload: {
        input: "do not write this prompt in summary trace",
      },
    });

    assert.equal(response.statusCode, 200);
    const sessionDir = join(dir, readdirSync(dir)[0]!);
    const tracePath = join(sessionDir, readdirSync(sessionDir).find((name) => name.endsWith(".json"))!);
    const contents = readFileSync(tracePath, "utf8");
    assert.doesNotMatch(contents, /do not write this prompt/);
    const payload = JSON.parse(contents);
    assert.equal(payload.completion.status, "completed");
    assert.equal(payload.upstream.usage.totalTokens, 4);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
