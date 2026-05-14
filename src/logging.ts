import { ChatCompletionRequest } from "./types";

const MAX_LOG_STRING_LENGTH = 256;
const REDACTED = "[redacted]";

interface RequestSummary {
  kind: "responses" | "chat_completions" | "unknown";
  model?: string;
  stream?: boolean;
  store?: boolean;
  reasoningEffort?: unknown;
  inputMessageCount?: number;
  messageCount?: number;
  toolCount?: number;
  metadataKeys?: string[];
  hasImageDataUrl: boolean;
  approximateBytes: number;
}

export function summarizeInboundRequestBody(value: unknown): RequestSummary {
  const record = isRecord(value) ? value : {};
  const hasMessages = Array.isArray(record.messages);
  const hasInput = "input" in record;

  return {
    kind: hasMessages ? "chat_completions" : hasInput ? "responses" : "unknown",
    model: stringValue(record.model),
    stream: booleanValue(record.stream),
    store: booleanValue(record.store),
    reasoningEffort: isRecord(record.reasoning) ? record.reasoning.effort : record.reasoning_effort,
    inputMessageCount: countResponsesInputMessages(record.input),
    messageCount: Array.isArray(record.messages) ? record.messages.length : undefined,
    toolCount: Array.isArray(record.tools) ? record.tools.length : undefined,
    metadataKeys: metadataKeys(record.metadata),
    hasImageDataUrl: containsImageDataUrl(value),
    approximateBytes: approximateBytes(value),
  };
}

export function summarizeChatCompletionRequest(request: ChatCompletionRequest | Record<string, unknown>): RequestSummary {
  const record = request as Record<string, unknown>;
  return {
    kind: "chat_completions",
    model: stringValue(record.model),
    stream: booleanValue(record.stream),
    store: booleanValue(record.store),
    reasoningEffort: record.reasoning_effort,
    messageCount: Array.isArray(record.messages) ? record.messages.length : undefined,
    toolCount: Array.isArray(record.tools) ? record.tools.length : undefined,
    metadataKeys: metadataKeys(record.metadata),
    hasImageDataUrl: containsImageDataUrl(record),
    approximateBytes: approximateBytes(record),
  };
}

export function summarizeChatCompletionResponse(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    return {
      kind: typeof value,
    };
  }
  const usage = isRecord(value.usage) ? value.usage : {};
  return {
    id: stringValue(value.id),
    model: stringValue(value.model),
    object: stringValue(value.object),
    choiceCount: Array.isArray(value.choices) ? value.choices.length : undefined,
    promptTokens: typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : undefined,
    completionTokens: typeof usage.completion_tokens === "number" ? usage.completion_tokens : undefined,
    totalTokens: typeof usage.total_tokens === "number" ? usage.total_tokens : undefined,
    approximateBytes: approximateBytes(value),
  };
}

export function sanitizeLogValue(value: unknown, depth: number = 0): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    if (isImageDataUrl(value)) {
      return `[image data url redacted; length=${value.length}]`;
    }
    return truncateForLog(value);
  }
  if (typeof value !== "object") {
    return value;
  }
  if (depth >= 4) {
    return "[max depth reached]";
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogValue(item, depth + 1));
  }
  const output: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveLogKey(key)) {
      output[key] = REDACTED;
      continue;
    }
    output[key] = sanitizeLogValue(nested, depth + 1);
  }
  return output;
}

export function truncateForLog(value: string, maxLength: number = MAX_LOG_STRING_LENGTH): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, maxLength)}...[truncated ${value.length - maxLength} chars]`;
}

function countResponsesInputMessages(input: unknown): number | undefined {
  if (typeof input === "string") {
    return 1;
  }
  if (!Array.isArray(input)) {
    return undefined;
  }
  return input.filter((item) => isRecord(item) && item.type === "message").length;
}

function metadataKeys(value: unknown): string[] | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return Object.keys(value).sort();
}

function containsImageDataUrl(value: unknown): boolean {
  if (typeof value === "string") {
    return isImageDataUrl(value);
  }
  if (!value || typeof value !== "object") {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsImageDataUrl(item));
  }
  return Object.values(value as Record<string, unknown>).some((item) => containsImageDataUrl(item));
}

function isImageDataUrl(value: string): boolean {
  return /^data:image\/[a-z0-9.+-]+;base64,/i.test(value);
}

function approximateBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return 0;
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function isSensitiveLogKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return (
    normalized === "authorization" ||
    normalized === "api_key" ||
    normalized === "apikey" ||
    normalized.endsWith("_api_key") ||
    normalized.includes("token") ||
    normalized.includes("secret") ||
    normalized.includes("password")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
