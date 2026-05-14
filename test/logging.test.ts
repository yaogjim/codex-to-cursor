import assert from "node:assert/strict";
import test from "node:test";
import {
  sanitizeLogValue,
  summarizeChatCompletionRequest,
  summarizeInboundRequestBody,
} from "../src/logging";

test("summarizeInboundRequestBody omits prompt text, metadata values, and image data URLs", () => {
  const summary = summarizeInboundRequestBody({
    model: "gpt-5.4",
    input: [
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "SECRET_PROMPT" },
          { type: "input_image", image_url: "data:image/png;base64,SECRET_IMAGE_BYTES" },
        ],
      },
    ],
    metadata: {
      customer: "SECRET_METADATA",
    },
    tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
    store: true,
    stream: true,
  });

  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes("SECRET_PROMPT"), false);
  assert.equal(serialized.includes("SECRET_IMAGE_BYTES"), false);
  assert.equal(serialized.includes("SECRET_METADATA"), false);
  assert.equal(summary.model, "gpt-5.4");
  assert.equal(summary.inputMessageCount, 1);
  assert.equal(summary.toolCount, 1);
  assert.deepEqual(summary.metadataKeys, ["customer"]);
  assert.equal(summary.hasImageDataUrl, true);
});

test("summarizeChatCompletionRequest omits translated message content and metadata values", () => {
  const summary = summarizeChatCompletionRequest({
    model: "gpt-5.4",
    messages: [
      { role: "developer", content: "SECRET_INSTRUCTIONS" },
      {
        role: "user",
        content: [
          { type: "text", text: "SECRET_USER_TEXT" },
          { type: "image_url", image_url: { url: "data:image/jpeg;base64,SECRET_IMAGE" } },
        ],
      },
    ],
    metadata: {
      trace: "SECRET_TRACE",
    },
    tools: [{ type: "function", function: { name: "lookup" } }],
    stream: true,
    reasoning_effort: "xhigh",
  });

  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes("SECRET_INSTRUCTIONS"), false);
  assert.equal(serialized.includes("SECRET_USER_TEXT"), false);
  assert.equal(serialized.includes("SECRET_IMAGE"), false);
  assert.equal(serialized.includes("SECRET_TRACE"), false);
  assert.equal(summary.messageCount, 2);
  assert.equal(summary.toolCount, 1);
  assert.deepEqual(summary.metadataKeys, ["trace"]);
  assert.equal(summary.hasImageDataUrl, true);
});

test("sanitizeLogValue redacts authorization and truncates long text", () => {
  const sanitized = sanitizeLogValue({
    authorization: "Bearer SECRET_KEY",
    nested: {
      url: "data:image/png;base64,SECRET_IMAGE_BYTES",
      text: "x".repeat(900),
    },
  });
  const serialized = JSON.stringify(sanitized);

  assert.equal(serialized.includes("SECRET_KEY"), false);
  assert.equal(serialized.includes("SECRET_IMAGE_BYTES"), false);
  assert.ok(serialized.length < 900);
});
