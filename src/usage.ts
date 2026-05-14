import type { FastifyBaseLogger } from "fastify";

export interface UsageSummary {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  cacheHitRate?: number;
}

export interface UsageLogFields {
  route: string;
  wireApi: "responses" | "chat_completions";
  stream: boolean;
  model?: string;
  statusCode?: number;
  upstreamStatus?: number;
  elapsedMs: number;
  responseId?: string;
  outputCount?: number;
  byteCount?: number;
  chunkCount?: number;
  usage?: UsageSummary;
  usageParseErrorCount?: number;
}

export function extractChatCompletionUsage(payload: unknown): UsageSummary {
  const record = isRecord(payload) ? payload : {};
  return extractUsage(record.usage);
}

export function extractResponseUsage(payload: unknown): UsageSummary {
  const record = isRecord(payload) ? payload : {};
  const usage = isRecord(record.usage) ? record.usage : {};
  const promptTokens = numberValue(usage.input_tokens);
  const completionTokens = numberValue(usage.output_tokens);
  const totalTokens = numberValue(usage.total_tokens);
  const inputDetails = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : {};
  const outputDetails = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : {};
  const rawCachedTokens = numberValue(inputDetails.cached_tokens);
  const cachedTokens = rawCachedTokens ?? 0;
  const reasoningTokens = numberValue(outputDetails.reasoning_tokens) ?? 0;

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens,
    reasoningTokens,
    cacheHitRate: rawCachedTokens === undefined ? undefined : cacheHitRate(cachedTokens, promptTokens),
  };
}

export class SseUsageCollector {
  private buffer = "";

  usage: UsageSummary | undefined;
  parseErrorCount = 0;
  chunkCount = 0;
  byteCount = 0;

  ingestText(text: string): void {
    this.buffer += text;
    const events = extractSseEvents(this.buffer);
    this.buffer = events.remainder;
    for (const event of events.events) {
      this.chunkCount += 1;
      if (event === "[DONE]" || event === "") {
        continue;
      }
      try {
        const parsed = JSON.parse(event);
        const usage = extractChatCompletionUsage(parsed);
        if (hasUsageValues(usage)) {
          this.usage = usage;
        }
      } catch {
        this.parseErrorCount += 1;
      }
    }
  }

  addBytes(bytes: number): void {
    this.byteCount += bytes;
  }
}

export function logUsage(logger: FastifyBaseLogger, fields: UsageLogFields): void {
  logger.info(
    {
      usage: {
        route: fields.route,
        wireApi: fields.wireApi,
        stream: fields.stream,
        model: fields.model,
        statusCode: fields.statusCode,
        upstreamStatus: fields.upstreamStatus,
        elapsedMs: fields.elapsedMs,
        responseId: fields.responseId,
        outputCount: fields.outputCount,
        byteCount: fields.byteCount,
        chunkCount: fields.chunkCount,
        promptTokens: fields.usage?.promptTokens,
        completionTokens: fields.usage?.completionTokens,
        totalTokens: fields.usage?.totalTokens,
        cachedTokens: fields.usage?.cachedTokens,
        reasoningTokens: fields.usage?.reasoningTokens,
        cacheHitRate: fields.usage?.cacheHitRate,
        usageParseErrorCount: fields.usageParseErrorCount,
      },
    },
    "request usage summary",
  );
}

function extractUsage(value: unknown): UsageSummary {
  const usage = isRecord(value) ? value : {};
  const promptTokens = numberValue(usage.prompt_tokens);
  const completionTokens = numberValue(usage.completion_tokens);
  const totalTokens = numberValue(usage.total_tokens);
  const promptDetails = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
  const completionDetails = isRecord(usage.completion_tokens_details) ? usage.completion_tokens_details : {};
  const deepSeekCacheHitTokens = numberValue(usage.prompt_cache_hit_tokens);
  const deepSeekCacheMissTokens = numberValue(usage.prompt_cache_miss_tokens);
  const standardCachedTokens = numberValue(promptDetails.cached_tokens);
  const cachedTokens = deepSeekCacheHitTokens ?? standardCachedTokens ?? 0;

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens,
    reasoningTokens: numberValue(completionDetails.reasoning_tokens) ?? 0,
    cacheHitRate:
      deepSeekCacheHitTokens !== undefined || deepSeekCacheMissTokens !== undefined
        ? cacheHitRate(deepSeekCacheHitTokens ?? 0, (deepSeekCacheHitTokens ?? 0) + (deepSeekCacheMissTokens ?? 0))
        : standardCachedTokens === undefined
          ? undefined
          : cacheHitRate(cachedTokens, promptTokens),
  };
}

function extractSseEvents(buffer: string): { events: string[]; remainder: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const parts = normalized.split("\n\n");
  const remainder = parts.pop() ?? "";
  const events = parts
    .map((part) =>
      part
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trimStart())
        .join("\n"),
    )
    .filter((event) => event !== "");
  return { events, remainder };
}

function hasUsageValues(usage: UsageSummary): boolean {
  return (
    usage.promptTokens !== undefined ||
    usage.completionTokens !== undefined ||
    usage.totalTokens !== undefined
  );
}

function cacheHitRate(cachedTokens: number | undefined, denominator: number | undefined): number | undefined {
  if (cachedTokens === undefined || denominator === undefined || denominator <= 0) {
    return undefined;
  }
  return cachedTokens / denominator;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
