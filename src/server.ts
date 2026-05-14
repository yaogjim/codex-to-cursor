import Fastify, { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AppConfig } from "./config";
import { errorPayload, ProxyError } from "./errors";
import {
  summarizeChatCompletionRequest,
  summarizeChatCompletionResponse,
  summarizeInboundRequestBody,
} from "./logging";
import { isProxyError, normalizeResponsesRequest } from "./normalize";
import { OpenAiUpstreamClient } from "./openai";
import { bridgeChatCompletionStream } from "./stream";
import { TraceRequest, TraceWriter } from "./trace";
import { ChatCompletionRequest, ReasoningEffort, ResponseStateStore, ServiceTier } from "./types";
import { buildChatCompletionRequest, buildStoredRecord, translateChatCompletionResponse } from "./translate";
import {
  SseUsageCollector,
  extractChatCompletionUsage,
  extractResponseUsage,
  logUsage,
} from "./usage";

export interface BuildAppOptions {
  config: AppConfig;
  store: ResponseStateStore;
  fetchImpl?: typeof fetch;
}

interface RuntimeBuildAppOptions extends BuildAppOptions {
  traceWriter?: TraceWriter;
}

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    logger: {
      level: options.config.logLevel,
    },
    bodyLimit: options.config.bodyLimitBytes,
  });

  app.addHook("onRequest", async (request) => {
    request.log.info(
      {
        requestId: request.id,
        method: request.method,
        url: request.url,
        host: request.headers.host,
        userAgent: request.headers["user-agent"],
        contentType: request.headers["content-type"],
        contentLength: request.headers["content-length"],
        accept: request.headers.accept,
        hasAuthorizationHeader: Boolean(request.headers.authorization),
      },
      "incoming request",
    );
  });

  app.addHook("onResponse", async (request, reply) => {
    request.log.info(
      {
        requestId: request.id,
        method: request.method,
        url: request.url,
        statusCode: reply.statusCode,
        responseContentType: reply.getHeader("content-type"),
      },
      "completed request",
    );
  });

  const upstream = new OpenAiUpstreamClient({
    baseUrl: options.config.openAiBaseUrl,
    userAgent: options.config.upstreamUserAgent,
    headerTimeoutMs: options.config.upstreamHeaderTimeoutMs,
    fetchImpl: options.fetchImpl,
    logger: app.log,
  });
  const traceWriter = createTraceWriter(options.config, app.log);

  app.get("/healthz", async () => ({
    ok: true,
    wire_api: "responses",
  }));

  const runtimeOptions: RuntimeBuildAppOptions = {
    ...options,
    traceWriter,
  };

  registerModelsRoutes(app, runtimeOptions);

  registerChatCompletionsRoute(app, runtimeOptions, upstream, "/v1");
  registerChatCompletionsRoute(app, runtimeOptions, upstream, "/fast/v1", "priority");
  registerTierEffortChatCompletionsRoutes(app, runtimeOptions, upstream);

  registerResponsesRoute(app, runtimeOptions, upstream, "/v1");
  registerResponsesRoute(app, runtimeOptions, upstream, "/fast/v1", "priority");
  registerTierEffortResponsesRoutes(app, runtimeOptions, upstream);

  app.setNotFoundHandler((request, reply) => {
    request.log.warn(
      {
        method: request.method,
        url: request.url,
      },
      "request hit unsupported route",
    );
    return reply.code(404).send({
      error: {
        message:
          "unsupported route. this proxy exposes GET /healthz, GET /v1/models, GET /models, POST /v1/responses, POST /v1/chat/completions, POST /fast/v1/responses, POST /fast/v1/chat/completions, POST /{fast|default|normal}/<reasoning_effort>/v1/responses, and POST /{fast|default|normal}/<reasoning_effort>/v1/chat/completions.",
        type: "invalid_request_error",
        param: null,
        code: "route_not_supported",
      },
    });
  });

  app.setErrorHandler((error, _request, reply) => {
    if (isProxyError(error)) {
      reply.code(error.statusCode).send(errorPayload(error));
      return;
    }
    const message = error instanceof Error ? error.message : "unexpected proxy error";
    reply.code(500).send(
      errorPayload(
        new ProxyError(500, message, {
          type: "server_error",
          code: "proxy_internal_error",
        }),
      ),
    );
  });

  return app;
}

const REASONING_EFFORTS = new Set<ReasoningEffort>(["none", "minimal", "low", "medium", "high", "xhigh"]);

function registerModelsRoutes(app: FastifyInstance, options: RuntimeBuildAppOptions): void {
  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    requireValidatedAuthorization(request.headers.authorization, options.config.openAiApiKey);
    return reply.code(200).send({
      object: "list",
      data: options.config.modelList.map((id) => ({
        id,
        object: "model",
        created: 0,
        owned_by: "codex-to-cursor",
      })),
    });
  };

  app.get("/models", handler);
  app.get("/v1/models", handler);
}

function createTraceWriter(config: AppConfig, logger: FastifyBaseLogger): TraceWriter | undefined {
  if (!config.traceDir) {
    return undefined;
  }
  try {
    const writer = TraceWriter.create({
      dir: config.traceDir,
      payloadMode: config.tracePayloadMode,
      maxBytes: config.traceMaxBytes,
      maxStreamEvents: config.traceMaxStreamEvents,
    });
    if (config.tracePayloadMode === "full") {
      logger.warn(
        {
          traceDir: writer?.sessionDir,
          tracePayloadMode: config.tracePayloadMode,
        },
        "trace full payload mode enabled; prompts, code, and tool outputs may be written to disk",
      );
    } else {
      logger.info(
        {
          traceDir: writer?.sessionDir,
          tracePayloadMode: config.tracePayloadMode,
        },
        "trace summary mode enabled",
      );
    }
    return writer;
  } catch (error) {
    logger.warn({ err: error, traceDir: config.traceDir }, "failed to initialize trace writer; tracing disabled");
    return undefined;
  }
}

function startTrace(options: RuntimeBuildAppOptions, request: FastifyRequest): TraceRequest | undefined {
  try {
    return options.traceWriter?.start({
      requestId: request.id,
      method: request.method,
      url: request.url,
      headers: request.headers as Record<string, unknown>,
    });
  } catch (error) {
    request.log.warn({ err: error }, "failed to start request trace");
    return undefined;
  }
}

function finishTrace(
  request: FastifyRequest,
  trace: TraceRequest | undefined,
  status: string,
  extra: Record<string, unknown> = {},
): void {
  if (!trace) {
    return;
  }
  try {
    trace.finish(status, extra);
  } catch (error) {
    request.log.warn({ err: error }, "failed to write request trace");
  }
}

function parseRouteTierAndEffort(
  routeTier: string,
  routeEffort: string,
): { forceServiceTier?: ServiceTier; reasoningEffort: ReasoningEffort } {
  const tier = routeTier.trim().toLowerCase();
  const effortKey = routeEffort.trim().toLowerCase();

  let forceServiceTier: ServiceTier | undefined;
  if (tier === "fast") {
    forceServiceTier = "priority";
  } else if (tier === "default" || tier === "normal") {
    forceServiceTier = undefined;
  } else {
    throw new ProxyError(
      400,
      `invalid route tier '${routeTier}'; first path segment must be 'fast', 'default', or 'normal'`,
      {
        code: "invalid_request",
        param: "routeTier",
      },
    );
  }

  if (!REASONING_EFFORTS.has(effortKey as ReasoningEffort)) {
    throw new ProxyError(
      400,
      `invalid reasoning effort '${routeEffort}' in path; must be one of: none, minimal, low, medium, high, xhigh`,
      {
        code: "invalid_request",
        param: "routeEffort",
      },
    );
  }

  return { forceServiceTier, reasoningEffort: effortKey as ReasoningEffort };
}

function registerTierEffortChatCompletionsRoutes(
  app: FastifyInstance,
  options: RuntimeBuildAppOptions,
  upstream: OpenAiUpstreamClient,
): void {
  app.post("/:routeTier/:routeEffort/v1/chat/completions", async (request, reply) => {
    const params = request.params as { routeTier: string; routeEffort: string };
    const { forceServiceTier, reasoningEffort } = parseRouteTierAndEffort(params.routeTier, params.routeEffort);
    return handleChatCompletions(
      request,
      reply,
      options,
      upstream,
      `/${params.routeTier}/${params.routeEffort}/v1`,
      forceServiceTier,
      reasoningEffort,
    );
  });
}

function registerTierEffortResponsesRoutes(
  app: FastifyInstance,
  options: RuntimeBuildAppOptions,
  upstream: OpenAiUpstreamClient,
): void {
  app.post("/:routeTier/:routeEffort/v1/responses", async (request, reply) => {
    const params = request.params as { routeTier: string; routeEffort: string };
    const { forceServiceTier, reasoningEffort } = parseRouteTierAndEffort(params.routeTier, params.routeEffort);
    return handleResponses(
      request,
      reply,
      options,
      upstream,
      `/${params.routeTier}/${params.routeEffort}/v1`,
      forceServiceTier,
      reasoningEffort,
    );
  });
}

function registerChatCompletionsRoute(
  app: FastifyInstance,
  options: RuntimeBuildAppOptions,
  upstream: OpenAiUpstreamClient,
  prefix: "/v1" | "/fast/v1",
  forceServiceTier?: ServiceTier,
): void {
  app.post(`${prefix}/chat/completions`, async (request, reply) => {
    return handleChatCompletions(request, reply, options, upstream, prefix, forceServiceTier, undefined);
  });
}

function handleChatCompletions(
  request: FastifyRequest,
  reply: FastifyReply,
  options: RuntimeBuildAppOptions,
  upstream: OpenAiUpstreamClient,
  routeLabel: string,
  forceServiceTier: ServiceTier | undefined,
  routeDefaultReasoning: ReasoningEffort | undefined,
): Promise<FastifyReply> {
  const started = Date.now();
  const trace = startTrace(options, request);
  trace?.recordInboundBody(request.body);
  return (async () => {
    try {
      if (!isRecord(request.body)) {
        throw new ProxyError(400, "request body must be a JSON object", {
          code: "invalid_request",
          param: "$",
        });
      }

      const authorization = requireValidatedAuthorization(
        request.headers.authorization,
        options.config.openAiApiKey,
      );
      const abort = createRequestAbortController(request, reply);

      request.log.info(
        {
          requestBody: summarizeInboundRequestBody(request.body),
          hasAuthorizationHeader: true,
          forceServiceTier: forceServiceTier ?? null,
          routeDefaultReasoning: routeDefaultReasoning ?? null,
        },
        `received ${routeLabel}/chat/completions passthrough request`,
      );

      const translatedRequest = buildChatCompletionsCompatibleRequest(
        request.body,
        options.store,
        options.config,
        request.log,
        routeDefaultReasoning,
      );
      const upstreamRequest = applyForcedServiceTier(translatedRequest.chatRequest, forceServiceTier);
      trace?.recordUpstreamRequest(upstreamRequest);
      const upstreamResponse = await upstream.createChatCompletion(upstreamRequest, authorization, {
        signal: abort.signal,
      });

      if (!upstreamResponse.ok) {
        request.log.warn(
          {
            upstreamStatus: upstreamResponse.status,
          },
          "upstream returned non-success status for chat completions passthrough",
        );
        return relayUpstreamError(request, reply, upstreamResponse, options.config.upstreamNonStreamTimeoutMs, abort, {
          routeLabel,
          wireApi: "chat_completions",
          started,
          trace,
        });
      }

      if ((request.body as { stream?: boolean }).stream === true) {
        request.log.info("starting chat completions passthrough stream");
        return relayStreamingSuccess(request, reply, upstreamResponse, options.config.upstreamIdleTimeoutMs, abort, {
          routeLabel,
          wireApi: "chat_completions",
          started,
          trace,
        });
      }

      if (translatedRequest.storeRecord) {
        const chatResponse = JSON.parse(
          await readResponseTextWithTimeout(upstreamResponse.clone(), options.config.upstreamNonStreamTimeoutMs, abort),
        );
        const translated = translateChatCompletionResponse(
          translatedRequest.normalizedRequest!,
          chatResponse,
          translatedRequest.historyMessages ?? [],
        );
        storeResponseRecord(
          request,
          options,
          buildStoredRecord(
            translated.response.id,
            options.config.stateTtlSeconds,
            translated.historyMessages,
            true,
          ),
        );
      }

      return relayJsonOrTextSuccess(request, reply, upstreamResponse, options.config.upstreamNonStreamTimeoutMs, abort, {
        routeLabel,
        wireApi: "chat_completions",
        started,
        trace,
      });
    } catch (error) {
      if (isProxyError(error)) {
        request.log.warn(
          {
            err: error,
            statusCode: error.statusCode,
            code: error.code,
            param: error.param,
          },
          "chat completions passthrough failed with handled proxy error",
        );
        finishTrace(request, trace, "failed", {
          httpStatus: error.statusCode,
          code: error.code,
          param: error.param,
        });
        return reply.code(error.statusCode).send(errorPayload(error));
      }
      request.log.error({ err: error }, "unhandled chat completions passthrough error");
      finishTrace(request, trace, "failed", {
        httpStatus: 500,
        code: "proxy_internal_error",
      });
      return reply.code(500).send(
        errorPayload(
          new ProxyError(500, "unexpected proxy error", {
            type: "server_error",
            code: "proxy_internal_error",
          }),
        ),
      );
    }
  })();
}

function registerResponsesRoute(
  app: FastifyInstance,
  options: RuntimeBuildAppOptions,
  upstream: OpenAiUpstreamClient,
  prefix: "/v1" | "/fast/v1",
  forceServiceTier?: ServiceTier,
): void {
  app.post(`${prefix}/responses`, async (request, reply) => {
    return handleResponses(request, reply, options, upstream, prefix, forceServiceTier, undefined);
  });
}

function handleResponses(
  request: FastifyRequest,
  reply: FastifyReply,
  options: RuntimeBuildAppOptions,
  upstream: OpenAiUpstreamClient,
  routeLabel: string,
  forceServiceTier: ServiceTier | undefined,
  routeDefaultReasoning: ReasoningEffort | undefined,
): Promise<FastifyReply> {
  const started = Date.now();
  const trace = startTrace(options, request);
  trace?.recordInboundBody(request.body);
  return (async () => {
    try {
      options.store.gc();
      const authorization = requireValidatedAuthorization(
        request.headers.authorization,
        options.config.openAiApiKey,
      );
      const abort = createRequestAbortController(request, reply);
      const defaultReasoning = routeDefaultReasoning ?? options.config.defaultReasoningEffort;
      request.log.info(
        {
          requestBody: summarizeInboundRequestBody(request.body),
          hasAuthorizationHeader: true,
          forceServiceTier: forceServiceTier ?? null,
          routeDefaultReasoning: routeDefaultReasoning ?? null,
        },
        `received ${routeLabel}/responses request`,
      );

      const normalized = normalizeResponsesRequest(request.body, {
        model: options.config.defaultModel,
        reasoningEffort: defaultReasoning,
      });
      trace?.recordNormalized({
        model: normalized.model,
        stream: normalized.stream,
        previousResponseId: normalized.previousResponseId,
        hasInstructions: Boolean(normalized.instructions),
        inputMessageCount: normalized.inputMessages.length,
        toolCount: normalized.tools.length,
        store: normalized.store,
        maxOutputTokens: normalized.maxOutputTokens,
        reasoningEffort: normalized.reasoningEffort,
        forceServiceTier: forceServiceTier ?? null,
      });
      request.log.debug(
        {
          normalized: {
            model: normalized.model,
            stream: normalized.stream,
            previousResponseId: normalized.previousResponseId,
            hasInstructions: Boolean(normalized.instructions),
            instructionsLength: normalized.instructions?.length ?? 0,
            toolCount: normalized.tools.length,
            toolChoice: normalized.toolChoice,
            inputMessageCount: normalized.inputMessages.length,
            store: normalized.store,
            maxOutputTokens: normalized.maxOutputTokens,
            textFormat: normalized.textFormat,
            verbosity: normalized.verbosity,
            reasoningEffort: normalized.reasoningEffort,
            forceServiceTier: forceServiceTier ?? null,
          },
        },
        "normalized responses request",
      );
      const historyMessages = resolveHistoryMessages(normalized.previousResponseId, options.store);
      request.log.debug(
        {
          previousResponseId: normalized.previousResponseId,
          historyMessageCount: historyMessages.length,
        },
        "resolved replay history",
      );
      const chatRequest = applyForcedServiceTier(
        buildChatCompletionRequest(normalized, historyMessages),
        forceServiceTier,
      );
      trace?.recordUpstreamRequest(chatRequest);
      request.log.debug(
        {
          translatedChatRequest: summarizeChatCompletionRequest(chatRequest),
        },
        "translated request to chat completions payload",
      );
      const upstreamResponse = await upstream.createChatCompletion(chatRequest, authorization, {
        signal: abort.signal,
      });

      if (!upstreamResponse.ok) {
        request.log.warn(
          {
            upstreamStatus: upstreamResponse.status,
          },
          "upstream returned non-success status",
        );
        return relayUpstreamError(request, reply, upstreamResponse, options.config.upstreamNonStreamTimeoutMs, abort, {
          routeLabel,
          wireApi: "responses",
          started,
          trace,
        });
      }

      if (normalized.stream) {
        request.log.info("starting streaming bridge");
        reply.hijack();
        reply.raw.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-wire-api": "responses",
        });

        const result = await bridgeChatCompletionStream({
          upstream: upstreamResponse,
          writer: {
            write(chunk: string): void {
              reply.raw.write(chunk);
            },
            end(): void {
              reply.raw.end();
            },
          },
          normalized,
          historyMessages,
          idleTimeoutMs: options.config.upstreamIdleTimeoutMs,
          abortSignal: abort.signal,
          onUpstreamChunk(chunk): void {
            trace?.recordStreamChunk({
              direction: "upstream",
              bytes: chunk.bytes,
            });
          },
        });

        if (normalized.store && !result.failed) {
          storeResponseRecord(
            request,
            options,
            buildStoredRecord(result.response.id, options.config.stateTtlSeconds, result.historyMessages, true),
          );
        }

        request.log.info(
          {
            responseId: result.response.id,
            outputCount: result.response.output.length,
            totalTokens: result.response.usage.total_tokens,
          },
          "completed streaming bridge",
        );
        const usage = extractResponseUsage(result.response);
        trace?.recordCursorResponse(200, result.response);
        trace?.recordUsage(usage);
        logUsage(request.log, {
          route: routeLabel,
          wireApi: "responses",
          stream: true,
          model: result.response.model,
          statusCode: 200,
          upstreamStatus: upstreamResponse.status,
          elapsedMs: Date.now() - started,
          responseId: result.response.id,
          outputCount: result.response.output.length,
          usage,
        });
        finishTrace(request, trace, result.failed ? "failed" : "completed", {
          httpStatus: 200,
          upstreamStatus: upstreamResponse.status,
          responseId: result.response.id,
        });

        return reply;
      }

      const upstreamText = await readResponseTextWithTimeout(
        upstreamResponse,
        options.config.upstreamNonStreamTimeoutMs,
        abort,
      );
      const chatResponse = JSON.parse(upstreamText);
      trace?.recordUpstreamResponse(
        upstreamResponse.status,
        upstreamResponse.headers.get("content-type") ?? "application/json",
        chatResponse,
      );
      request.log.debug(
        {
          chatResponse: summarizeChatCompletionResponse(chatResponse),
        },
        "received upstream non-streaming response body",
      );
      const result = translateChatCompletionResponse(normalized, chatResponse, historyMessages);

      if (normalized.store) {
        storeResponseRecord(
          request,
          options,
          buildStoredRecord(result.response.id, options.config.stateTtlSeconds, result.historyMessages, true),
        );
      }

      request.log.info(
        {
          responseId: result.response.id,
          outputCount: result.response.output.length,
          totalTokens: result.response.usage.total_tokens,
        },
        "sending translated responses payload",
      );
      const usage = extractResponseUsage(result.response);
      trace?.recordCursorResponse(200, result.response);
      trace?.recordUsage(usage);
      logUsage(request.log, {
        route: routeLabel,
        wireApi: "responses",
        stream: false,
        model: result.response.model,
        statusCode: 200,
        upstreamStatus: upstreamResponse.status,
        elapsedMs: Date.now() - started,
        responseId: result.response.id,
        outputCount: result.response.output.length,
        usage,
        byteCount: Buffer.byteLength(upstreamText),
      });
      finishTrace(request, trace, "completed", {
        httpStatus: 200,
        upstreamStatus: upstreamResponse.status,
        responseId: result.response.id,
      });

      return reply.code(200).send(result.response);
    } catch (error) {
      if (isProxyError(error)) {
        request.log.warn(
          {
            err: error,
            statusCode: error.statusCode,
            code: error.code,
            param: error.param,
          },
          "request failed with handled proxy error",
        );
        finishTrace(request, trace, "failed", {
          httpStatus: error.statusCode,
          code: error.code,
          param: error.param,
        });
        return reply.code(error.statusCode).send(errorPayload(error));
      }
      request.log.error({ err: error }, "unhandled proxy error");
      finishTrace(request, trace, "failed", {
        httpStatus: 500,
        code: "proxy_internal_error",
      });
      return reply.code(500).send(
        errorPayload(
          new ProxyError(500, "unexpected proxy error", {
            type: "server_error",
            code: "proxy_internal_error",
          }),
        ),
      );
    }
  })();
}

function applyForcedServiceTier(
  request: ChatCompletionRequest,
  forceServiceTier?: ServiceTier,
): ChatCompletionRequest {
  if (!forceServiceTier) {
    return request;
  }
  return {
    ...request,
    service_tier: forceServiceTier,
  };
}

function storeResponseRecord(
  request: FastifyRequest,
  options: RuntimeBuildAppOptions,
  record: ReturnType<typeof buildStoredRecord>,
): void {
  if (!options.store.set(record)) {
    request.log.warn(
      {
        responseId: record.id,
        historyMessageCount: record.messages.length,
      },
      "skipped storing response history due to state store capacity",
    );
  }
}

function requireValidatedAuthorization(
  authorizationHeader: string | undefined,
  expectedApiKey: string,
): string {
  if (typeof authorizationHeader !== "string" || authorizationHeader.trim() === "") {
    throw new ProxyError(401, "missing Authorization header", {
      type: "authentication_error",
      code: "missing_api_key",
      param: "Authorization",
    });
  }

  const match = authorizationHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw new ProxyError(401, "Authorization header must use Bearer token", {
      type: "authentication_error",
      code: "invalid_api_key",
      param: "Authorization",
    });
  }

  const inboundToken = match[1]?.trim();
  if (!inboundToken || inboundToken !== expectedApiKey) {
    throw new ProxyError(401, "invalid API key", {
      type: "authentication_error",
      code: "invalid_api_key",
      param: "Authorization",
    });
  }

  return `Bearer ${expectedApiKey}`;
}

function resolveHistoryMessages(previousResponseId: string | null, store: ResponseStateStore) {
  if (!previousResponseId) {
    return [];
  }
  const record = store.get(previousResponseId);
  if (!record) {
    throw new ProxyError(404, `previous_response_id '${previousResponseId}' was not found`, {
      code: "response_not_found",
      param: "previous_response_id",
    });
  }
  return record.messages;
}

async function relayUpstreamError(
  request: FastifyRequest,
  reply: FastifyReply,
  upstreamResponse: Response,
  timeoutMs: number,
  abort: RequestAbortController,
  telemetry?: RelayTelemetry,
) {
  const contentType = upstreamResponse.headers.get("content-type") ?? "application/json";
  const text = await readResponseTextWithTimeout(upstreamResponse, timeoutMs, abort);
  let parsedBody: unknown = undefined;
  try {
    parsedBody = JSON.parse(text);
  } catch {
    parsedBody = text;
  }
  telemetry?.trace?.recordUpstreamResponse(upstreamResponse.status, contentType, parsedBody);
  logUsage(request.log, {
    route: telemetry?.routeLabel ?? "unknown",
    wireApi: telemetry?.wireApi ?? "chat_completions",
    stream: false,
    statusCode: upstreamResponse.status,
    upstreamStatus: upstreamResponse.status,
    elapsedMs: telemetry ? Date.now() - telemetry.started : 0,
    byteCount: Buffer.byteLength(text),
  });
  finishTrace(request, telemetry?.trace, "upstream_error", {
    httpStatus: upstreamResponse.status,
    upstreamStatus: upstreamResponse.status,
  });
  reply.code(upstreamResponse.status);
  reply.header("content-type", contentType);
  request.log.warn(
    {
      upstreamStatus: upstreamResponse.status,
      upstreamContentType: contentType,
      upstreamBodyBytes: Buffer.byteLength(text),
    },
    "relaying upstream error response",
  );

  if (isRecord(parsedBody)) {
    return reply.send(parsedBody);
  }
  {
    return reply.send({
      error: {
        message: text || "upstream request failed",
        type: "invalid_request_error",
        param: null,
        code: "upstream_error",
      },
    });
  }
}

async function relayJsonOrTextSuccess(
  request: FastifyRequest,
  reply: FastifyReply,
  upstreamResponse: Response,
  timeoutMs: number,
  abort: RequestAbortController,
  telemetry?: RelayTelemetry,
) {
  const contentType = upstreamResponse.headers.get("content-type") ?? "application/json";
  const text = await readResponseTextWithTimeout(upstreamResponse, timeoutMs, abort);
  reply.code(upstreamResponse.status);
  reply.header("content-type", contentType);

  try {
    const payload = JSON.parse(text);
    const usage = extractChatCompletionUsage(payload);
    telemetry?.trace?.recordUpstreamResponse(upstreamResponse.status, contentType, payload);
    telemetry?.trace?.recordUsage(usage);
    logUsage(request.log, {
      route: telemetry?.routeLabel ?? "unknown",
      wireApi: telemetry?.wireApi ?? "chat_completions",
      stream: false,
      model: typeof payload.model === "string" ? payload.model : undefined,
      statusCode: upstreamResponse.status,
      upstreamStatus: upstreamResponse.status,
      elapsedMs: telemetry ? Date.now() - telemetry.started : 0,
      byteCount: Buffer.byteLength(text),
      usage,
    });
    finishTrace(request, telemetry?.trace, "completed", {
      httpStatus: upstreamResponse.status,
      upstreamStatus: upstreamResponse.status,
    });
    return reply.send(payload);
  } catch {
    telemetry?.trace?.recordUpstreamResponse(upstreamResponse.status, contentType, text);
    logUsage(request.log, {
      route: telemetry?.routeLabel ?? "unknown",
      wireApi: telemetry?.wireApi ?? "chat_completions",
      stream: false,
      statusCode: upstreamResponse.status,
      upstreamStatus: upstreamResponse.status,
      elapsedMs: telemetry ? Date.now() - telemetry.started : 0,
      byteCount: Buffer.byteLength(text),
      usageParseErrorCount: 1,
    });
    finishTrace(request, telemetry?.trace, "completed", {
      httpStatus: upstreamResponse.status,
      upstreamStatus: upstreamResponse.status,
    });
    return reply.send(text);
  }
}

async function relayStreamingSuccess(
  request: FastifyRequest,
  reply: FastifyReply,
  upstreamResponse: Response,
  idleTimeoutMs: number,
  abort: RequestAbortController,
  telemetry?: RelayTelemetry,
) {
  reply.hijack();
  reply.raw.writeHead(upstreamResponse.status, {
    "content-type": upstreamResponse.headers.get("content-type") ?? "text/event-stream; charset=utf-8",
    "cache-control": upstreamResponse.headers.get("cache-control") ?? "no-cache, no-transform",
    connection: upstreamResponse.headers.get("connection") ?? "keep-alive",
  });

  const body = upstreamResponse.body;
  if (!body) {
    reply.raw.end();
    return reply;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const usageCollector = new SseUsageCollector();
  try {
    while (true) {
      const { value, done } = await readReaderWithIdleTimeout(reader, idleTimeoutMs, abort.signal);
      if (done) {
        break;
      }
      if (value) {
        const chunk = Buffer.from(value);
        usageCollector.addBytes(chunk.byteLength);
        usageCollector.ingestText(decoder.decode(value, { stream: true }));
        telemetry?.trace?.recordStreamChunk({
          direction: "upstream",
          bytes: chunk.byteLength,
        });
        reply.raw.write(chunk);
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    abort.cleanup();
  }

  reply.raw.end();
  logUsage(request.log, {
    route: telemetry?.routeLabel ?? "unknown",
    wireApi: telemetry?.wireApi ?? "chat_completions",
    stream: true,
    statusCode: upstreamResponse.status,
    upstreamStatus: upstreamResponse.status,
    elapsedMs: telemetry ? Date.now() - telemetry.started : 0,
    byteCount: usageCollector.byteCount,
    chunkCount: usageCollector.chunkCount,
    usage: usageCollector.usage,
    usageParseErrorCount: usageCollector.parseErrorCount,
  });
  telemetry?.trace?.recordUsage(usageCollector.usage);
  finishTrace(request, telemetry?.trace, "completed", {
    httpStatus: upstreamResponse.status,
    upstreamStatus: upstreamResponse.status,
  });
  return reply;
}

interface RelayTelemetry {
  routeLabel: string;
  wireApi: "responses" | "chat_completions";
  started: number;
  trace?: TraceRequest;
}

interface RequestAbortController {
  signal: AbortSignal;
  cleanup(): void;
  abortForTimeout(): void;
}

function createRequestAbortController(
  request: FastifyRequest,
  reply: FastifyReply,
): RequestAbortController {
  const controller = new AbortController();
  const abortFromClient = () => {
    if (!controller.signal.aborted) {
      controller.abort(new Error("client closed request"));
    }
  };
  request.raw.once("aborted", abortFromClient);
  reply.raw.once("close", abortFromClient);
  return {
    signal: controller.signal,
    cleanup() {
      request.raw.off("aborted", abortFromClient);
      reply.raw.off("close", abortFromClient);
    },
    abortForTimeout() {
      if (!controller.signal.aborted) {
        controller.abort(new Error("upstream response timeout"));
      }
    },
  };
}

async function readResponseTextWithTimeout(
  response: Response,
  timeoutMs: number,
  abort: RequestAbortController,
): Promise<string> {
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      abort.abortForTimeout();
      response.body?.cancel().catch(() => undefined);
      reject(
        new ProxyError(504, "upstream response timed out while reading body", {
          type: "server_error",
          code: "upstream_timeout",
        }),
      );
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([response.text(), timeout]);
  } catch (error) {
    if (timedOut) {
      throw error;
    }
    if (abort.signal.aborted) {
      throw new ProxyError(499, "client closed request before upstream completed", {
        type: "server_error",
        code: "client_closed_request",
      });
    }
    throw error;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    abort.cleanup();
  }
}

function readReaderWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    return Promise.reject(
      new ProxyError(499, "client closed request before upstream stream completed", {
        type: "server_error",
        code: "client_closed_request",
      }),
    );
  }

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(
        new ProxyError(499, "client closed request before upstream stream completed", {
          type: "server_error",
          code: "client_closed_request",
        }),
      );
    };
    const timer = setTimeout(() => {
      cleanup();
      reader.cancel().catch(() => undefined);
      reject(
        new ProxyError(504, "upstream stream timed out while waiting for data", {
          type: "server_error",
          code: "upstream_timeout",
        }),
      );
    }, idleTimeoutMs);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        cleanup();
        resolve(result);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface CompatibleChatRequestResult {
  chatRequest: ChatCompletionRequest;
  storeRecord: boolean;
  normalizedRequest?: ReturnType<typeof normalizeResponsesRequest>;
  historyMessages?: ReturnType<typeof resolveHistoryMessages>;
}

function buildChatCompletionsCompatibleRequest(
  body: Record<string, unknown>,
  store: ResponseStateStore,
  config: AppConfig,
  logger: FastifyBaseLogger,
  routeDefaultReasoning?: ReasoningEffort,
): CompatibleChatRequestResult {
  const defaultReasoning = routeDefaultReasoning ?? config.defaultReasoningEffort;
  if (Array.isArray(body.messages)) {
    logger.debug("detected native chat completions payload");
    return {
      chatRequest: applyChatCompletionDefaults(body as unknown as ChatCompletionRequest, config, defaultReasoning),
      storeRecord: false,
    };
  }

  if ("input" in body) {
    const compatibleResponsesRequest = pickCompatibleResponsesFields(body);
    const normalized = normalizeResponsesRequest(compatibleResponsesRequest, {
      model: config.defaultModel,
      reasoningEffort: defaultReasoning,
    });
    const historyMessages = resolveHistoryMessages(normalized.previousResponseId, store);
    const chatRequest = buildChatCompletionRequest(normalized, historyMessages);
    if (typeof body.user === "string") {
      chatRequest.user = body.user;
    }
    if (isRecord(body.stream_options) && typeof body.stream_options.include_usage === "boolean") {
      chatRequest.stream_options = {
        include_usage: body.stream_options.include_usage,
      };
    }
    logger.debug(
      {
        compatibleResponsesRequest: summarizeInboundRequestBody(compatibleResponsesRequest),
        translatedChatRequest: summarizeChatCompletionRequest(chatRequest),
      },
      "translated responses-style chat/completions request",
    );
    return {
      chatRequest,
      storeRecord: normalized.store && !normalized.stream,
      normalizedRequest: normalized,
      historyMessages,
    };
  }

  throw new ProxyError(
    400,
    "chat completions request must include messages, or use a responses-style input payload",
    {
      code: "invalid_request",
      param: "messages",
    },
  );
}

function applyChatCompletionDefaults(
  request: ChatCompletionRequest,
  config: AppConfig,
  defaultReasoningEffort?: ReasoningEffort,
): ChatCompletionRequest {
  const reasoningDefault = defaultReasoningEffort ?? config.defaultReasoningEffort;
  return {
    ...request,
    model:
      typeof request.model === "string" && request.model.trim() !== ""
        ? request.model
        : config.defaultModel,
    reasoning_effort: request.reasoning_effort ?? reasoningDefault,
  };
}

function pickCompatibleResponsesFields(body: Record<string, unknown>): Record<string, unknown> {
  const compatible: Record<string, unknown> = {};
  const allowedFields = [
    "model",
    "input",
    "instructions",
    "previous_response_id",
    "stream",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
    "temperature",
    "top_p",
    "presence_penalty",
    "frequency_penalty",
    "max_output_tokens",
    "text",
    "reasoning",
    "metadata",
    "store",
    "safety_identifier",
  ];
  for (const field of allowedFields) {
    if (field in body) {
      compatible[field] = body[field];
    }
  }
  return compatible;
}
