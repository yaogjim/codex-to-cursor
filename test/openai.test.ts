import assert from "node:assert/strict";
import test from "node:test";
import { ProxyError } from "../src/errors";
import { OpenAiUpstreamClient } from "../src/openai";
import { ChatCompletionRequest } from "../src/types";

const CHAT_REQUEST: ChatCompletionRequest = {
  model: "gpt-5.4",
  messages: [{ role: "user", content: "hello" }],
};

test("OpenAiUpstreamClient aborts when response headers exceed timeout", async () => {
  const fetchImpl: typeof fetch = async (_input, init) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  };
  const client = new OpenAiUpstreamClient({
    baseUrl: "http://upstream.test",
    userAgent: "test-agent",
    fetchImpl,
    headerTimeoutMs: 5,
  });

  await assert.rejects(
    () => client.createChatCompletion(CHAT_REQUEST, "Bearer test-key"),
    (error) =>
      error instanceof ProxyError &&
      error.statusCode === 504 &&
      error.code === "upstream_timeout",
  );
});

test("OpenAiUpstreamClient respects external abort signals", async () => {
  const controller = new AbortController();
  const fetchImpl: typeof fetch = async (_input, init) => {
    setTimeout(() => controller.abort(), 5);
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  };
  const client = new OpenAiUpstreamClient({
    baseUrl: "http://upstream.test",
    userAgent: "test-agent",
    fetchImpl,
    headerTimeoutMs: 60_000,
  });

  await assert.rejects(
    () =>
      client.createChatCompletion(CHAT_REQUEST, "Bearer test-key", {
        signal: controller.signal,
      }),
    (error) =>
      error instanceof ProxyError &&
      error.statusCode === 499 &&
      error.code === "client_closed_request",
  );
});
