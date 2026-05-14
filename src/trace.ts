import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ChatCompletionRequest } from "./types";
import {
  summarizeChatCompletionRequest,
  summarizeChatCompletionResponse,
  summarizeInboundRequestBody,
} from "./logging";

export type TracePayloadMode = "summary" | "full";

export interface TraceWriterOptions {
  dir?: string;
  payloadMode: TracePayloadMode;
  maxBytes: number;
  maxStreamEvents: number;
}

export interface TraceStartOptions {
  requestId: string;
  method: string;
  url: string;
  headers: Record<string, unknown>;
}

export interface TraceStreamChunk {
  direction: "upstream" | "client";
  bytes: number;
  event?: string;
  data?: unknown;
}

interface TraceData {
  schema_version: 1;
  created_at: string;
  request: Record<string, unknown>;
  transform: Record<string, unknown>;
  upstream: Record<string, unknown>;
  cursor_response: Record<string, unknown>;
  stream: {
    chunks: TraceStreamChunk[];
    truncated: boolean;
    omitted: number;
  };
  completion: Record<string, unknown>;
}

export class TraceWriter {
  private sequence = 0;

  readonly sessionDir: string;

  private constructor(
    private readonly options: Required<TraceWriterOptions>,
    baseDir: string,
  ) {
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    chmodSync(baseDir, 0o700);
    this.sessionDir = join(baseDir, `${timestampForPath()}-pid${process.pid}`);
    mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
    chmodSync(this.sessionDir, 0o700);
  }

  static create(options: TraceWriterOptions): TraceWriter | undefined {
    if (!options.dir) {
      return undefined;
    }
    return new TraceWriter(
      {
        dir: options.dir,
        payloadMode: options.payloadMode,
        maxBytes: options.maxBytes,
        maxStreamEvents: options.maxStreamEvents,
      },
      resolve(options.dir),
    );
  }

  start(options: TraceStartOptions): TraceRequest {
    this.sequence += 1;
    const path = join(
      this.sessionDir,
      `request-${String(this.sequence).padStart(6, "0")}-${sanitizePathPart(options.requestId)}.json`,
    );
    return new TraceRequest(path, this.options, {
      schema_version: 1,
      created_at: new Date().toISOString(),
      request: {
        id: options.requestId,
        method: options.method,
        url: options.url,
        headers: sanitizeHeaders(options.headers),
      },
      transform: {},
      upstream: {},
      cursor_response: {},
      stream: {
        chunks: [],
        truncated: false,
        omitted: 0,
      },
      completion: {},
    });
  }
}

export class TraceRequest {
  private readonly started = Date.now();
  private finished = false;

  constructor(
    readonly path: string,
    private readonly options: Required<TraceWriterOptions>,
    private readonly data: TraceData,
  ) {}

  recordInboundBody(body: unknown): void {
    this.data.request.body = this.payload(body, () => summarizeInboundRequestBody(body));
  }

  recordNormalized(summary: Record<string, unknown>): void {
    this.data.transform.normalized = summary;
  }

  recordUpstreamRequest(request: ChatCompletionRequest | Record<string, unknown>): void {
    this.data.upstream.request = {
      body: this.payload(request, () => summarizeChatCompletionRequest(request)),
    };
  }

  recordUpstreamResponse(status: number, contentType: string, body: unknown): void {
    this.data.upstream.response = {
      status,
      contentType,
      body: this.payload(body, () => summarizeChatCompletionResponse(body)),
    };
  }

  recordCursorResponse(status: number, body: unknown): void {
    this.data.cursor_response = {
      status,
      body: this.payload(body, () => summarizeChatCompletionResponse(body)),
    };
  }

  recordUsage(usage: unknown): void {
    this.data.upstream.usage = usage;
  }

  recordStreamChunk(chunk: TraceStreamChunk): void {
    if (this.data.stream.chunks.length >= this.options.maxStreamEvents) {
      this.data.stream.truncated = true;
      this.data.stream.omitted += 1;
      return;
    }
    this.data.stream.chunks.push(this.payload(chunk, () => ({
      direction: chunk.direction,
      bytes: chunk.bytes,
      event: chunk.event,
      hasData: chunk.data !== undefined,
    })) as TraceStreamChunk);
  }

  finish(status: string, extra: Record<string, unknown> = {}): void {
    if (this.finished) {
      return;
    }
    this.data.completion = {
      status,
      elapsedMs: Date.now() - this.started,
      finishedAt: new Date().toISOString(),
      ...extra,
    };
    writeJsonPrivate(this.path, this.data);
    this.finished = true;
  }

  private payload(value: unknown, summarize: () => unknown): unknown {
    if (this.options.payloadMode === "summary") {
      return summarize();
    }
    return boundedPayload(value, this.options.maxBytes);
  }
}

function boundedPayload(value: unknown, maxBytes: number): unknown {
  const json = JSON.stringify(value);
  const bytes = Buffer.byteLength(json);
  if (bytes <= maxBytes) {
    return value;
  }
  return {
    truncated: true,
    bytes,
    jsonPrefix: Buffer.from(json).subarray(0, maxBytes).toString("utf8"),
  };
}

function sanitizeHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "authorization") {
      sanitized[name] =
        typeof value === "string" && value.trim() !== ""
          ? { present: true, sha256: sha256(value) }
          : { present: false };
      continue;
    }
    sanitized[name] = value;
  }
  return sanitized;
}

function writeJsonPrivate(path: string, value: unknown): void {
  const tmpPath = `${path}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, path);
  chmodSync(path, 0o600);
}

function timestampForPath(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function sanitizePathPart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "request";
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
