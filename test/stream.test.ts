import assert from "node:assert/strict";
import test from "node:test";
import { normalizeResponsesRequest } from "../src/normalize";
import { collectSseEvents, bridgeChatCompletionStream } from "../src/stream";

function createStreamResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
    },
  });
}

function createHangingStreamResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      // Intentionally leave the stream open.
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
    },
  });
}

test("bridges text streaming events into responses sse", async () => {
  const normalized = normalizeResponsesRequest({
    model: "gpt-4.1",
    input: "hello",
    stream: true,
  });
  let serialized = "";
  const upstreamChunkBytes: number[] = [];

  const result = await bridgeChatCompletionStream({
    upstream: createStreamResponse([
      'data: {"id":"chatcmpl_1","object":"chat.completion.chunk","created":1,"model":"gpt-4.1","choices":[{"index":0,"delta":{"role":"assistant","content":"Hel"}}]}\n\n',
      'data: {"id":"chatcmpl_1","object":"chat.completion.chunk","created":1,"model":"gpt-4.1","choices":[{"index":0,"delta":{"content":"lo"}}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
      "data: [DONE]\n\n",
    ]),
    writer: {
      write(chunk: string) {
        serialized += chunk;
      },
      end() {},
    },
    normalized,
    historyMessages: [],
    responseId: "resp_stream",
    onUpstreamChunk(chunk) {
      upstreamChunkBytes.push(chunk.bytes);
    },
  });

  const events = collectSseEvents(serialized);
  assert.equal(events[0]?.event, "response.created");
  assert.ok(events.some((event) => event.event === "response.output_text.delta"));
  assert.equal(events.at(-1)?.data, "[DONE]");
  assert.equal(result.response.id, "resp_stream");
  assert.equal(result.response.output[0]?.type, "message");
  assert.equal(upstreamChunkBytes.length, 3);
  assert.ok(upstreamChunkBytes.every((bytes) => bytes > 0));
});

test("bridges function tool call deltas", async () => {
  const normalized = normalizeResponsesRequest({
    model: "gpt-4.1",
    input: "hello",
    stream: true,
  });
  let serialized = "";

  const result = await bridgeChatCompletionStream({
    upstream: createStreamResponse([
      'data: {"id":"chatcmpl_1","object":"chat.completion.chunk","created":1,"model":"gpt-4.1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"lookup_weather","arguments":"{\\"city\\":"}}]}}]}\n\n',
      'data: {"id":"chatcmpl_1","object":"chat.completion.chunk","created":1,"model":"gpt-4.1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"Paris\\"}"}}]}}]}\n\n',
      "data: [DONE]\n\n",
    ]),
    writer: {
      write(chunk: string) {
        serialized += chunk;
      },
      end() {},
    },
    normalized,
    historyMessages: [],
  });

  const events = collectSseEvents(serialized);
  assert.ok(events.some((event) => event.event === "response.function_call_arguments.delta"));
  assert.equal(result.response.output[0]?.type, "function_call");
});

test("stream bridge emits response.failed when upstream stream goes idle", { timeout: 500 }, async () => {
  const normalized = normalizeResponsesRequest({
    model: "gpt-4.1",
    input: "hello",
    stream: true,
  });
  let serialized = "";

  const result = await bridgeChatCompletionStream({
    upstream: createHangingStreamResponse([
      'data: {"id":"chatcmpl_1","object":"chat.completion.chunk","created":1,"model":"gpt-4.1","choices":[{"index":0,"delta":{"role":"assistant","content":"Hel"}}]}\n\n',
    ]),
    writer: {
      write(chunk: string) {
        serialized += chunk;
      },
      end() {},
    },
    normalized,
    historyMessages: [],
    idleTimeoutMs: 10,
  });

  const events = collectSseEvents(serialized);
  assert.equal(result.failed, true);
  assert.ok(events.some((event) => event.event === "response.failed"));
  assert.equal(events.at(-1)?.data, "[DONE]");
});

test("stream bridge emits response.failed for non-json SSE data", async () => {
  const normalized = normalizeResponsesRequest({
    model: "gpt-4.1",
    input: "hello",
    stream: true,
  });
  let serialized = "";

  const result = await bridgeChatCompletionStream({
    upstream: createStreamResponse(["data: upstream gateway text\n\n"]),
    writer: {
      write(chunk: string) {
        serialized += chunk;
      },
      end() {},
    },
    normalized,
    historyMessages: [],
  });

  const events = collectSseEvents(serialized);
  assert.equal(result.failed, true);
  assert.ok(events.some((event) => event.event === "response.failed"));
  assert.equal(events.at(-1)?.data, "[DONE]");
});

test("stream bridge propagates upstream SSE error events as response.failed", async () => {
  const normalized = normalizeResponsesRequest({
    model: "gpt-4.1",
    input: "hello",
    stream: true,
  });
  let serialized = "";

  const result = await bridgeChatCompletionStream({
    upstream: createStreamResponse([
      'event: error\ndata: {"error":{"message":"bad upstream","code":"rate_limited"}}\n\n',
    ]),
    writer: {
      write(chunk: string) {
        serialized += chunk;
      },
      end() {},
    },
    normalized,
    historyMessages: [],
  });

  const events = collectSseEvents(serialized);
  const failed = events.find((event) => event.event === "response.failed");
  assert.equal(result.failed, true);
  assert.ok(failed);
  assert.match(failed?.data ?? "", /bad upstream/);
  assert.equal(events.at(-1)?.data, "[DONE]");
});

test("stream bridge emits response.failed for truncated trailing SSE frames", async () => {
  const normalized = normalizeResponsesRequest({
    model: "gpt-4.1",
    input: "hello",
    stream: true,
  });
  let serialized = "";

  const result = await bridgeChatCompletionStream({
    upstream: createStreamResponse(['data: {"id":"chatcmpl_1"']),
    writer: {
      write(chunk: string) {
        serialized += chunk;
      },
      end() {},
    },
    normalized,
    historyMessages: [],
  });

  const events = collectSseEvents(serialized);
  assert.equal(result.failed, true);
  assert.ok(events.some((event) => event.event === "response.failed"));
  assert.equal(events.at(-1)?.data, "[DONE]");
});
