import assert from "node:assert/strict";
import test from "node:test";
import {
  SseUsageCollector,
  extractChatCompletionUsage,
  extractResponseUsage,
} from "../src/usage";

test("extractChatCompletionUsage reads standard and reasoning token details", () => {
  const usage = extractChatCompletionUsage({
    model: "gpt-5.4",
    usage: {
      prompt_tokens: 10,
      completion_tokens: 7,
      total_tokens: 17,
      prompt_tokens_details: {
        cached_tokens: 3,
      },
      completion_tokens_details: {
        reasoning_tokens: 4,
      },
    },
  });

  assert.deepEqual(usage, {
    promptTokens: 10,
    completionTokens: 7,
    totalTokens: 17,
    cachedTokens: 3,
    reasoningTokens: 4,
    cacheHitRate: 0.3,
  });
});

test("extractChatCompletionUsage reads DeepSeek cache hit and miss counters", () => {
  const usage = extractChatCompletionUsage({
    usage: {
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_cache_hit_tokens: 80,
      prompt_cache_miss_tokens: 20,
    },
  });

  assert.equal(usage.cachedTokens, 80);
  assert.equal(usage.cacheHitRate, 0.8);
});

test("extractResponseUsage reads Responses token shape", () => {
  const usage = extractResponseUsage({
    usage: {
      input_tokens: 10,
      output_tokens: 6,
      total_tokens: 16,
      input_tokens_details: {
        cached_tokens: 2,
      },
      output_tokens_details: {
        reasoning_tokens: 3,
      },
    },
  });

  assert.deepEqual(usage, {
    promptTokens: 10,
    completionTokens: 6,
    totalTokens: 16,
    cachedTokens: 2,
    reasoningTokens: 3,
    cacheHitRate: 0.2,
  });
});

test("SseUsageCollector captures usage and tolerates malformed data", () => {
  const collector = new SseUsageCollector();

  collector.ingestText('data: {"choices":[]}\n\n');
  collector.ingestText("data: not-json\n\n");
  collector.ingestText(
    'data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}\n\n',
  );
  collector.ingestText("data: [DONE]\n\n");

  assert.equal(collector.chunkCount, 4);
  assert.equal(collector.parseErrorCount, 1);
  assert.deepEqual(collector.usage, {
    promptTokens: 4,
    completionTokens: 2,
    totalTokens: 6,
    cachedTokens: 0,
    reasoningTokens: 0,
    cacheHitRate: undefined,
  });
});
