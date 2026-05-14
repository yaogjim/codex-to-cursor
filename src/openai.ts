import { FastifyBaseLogger } from "fastify";
import { ProxyError } from "./errors";
import { summarizeChatCompletionRequest } from "./logging";
import { ChatCompletionRequest } from "./types";

export interface UpstreamClientOptions {
  baseUrl: string;
  userAgent: string;
  headerTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  logger?: FastifyBaseLogger;
}

export interface CreateChatCompletionOptions {
  signal?: AbortSignal;
}

export class OpenAiUpstreamClient {
  private readonly baseUrl: string;
  private readonly userAgent: string;
  private readonly headerTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly logger?: FastifyBaseLogger;

  constructor(options: UpstreamClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.userAgent = options.userAgent;
    this.headerTimeoutMs = options.headerTimeoutMs ?? 60_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.logger = options.logger;
  }

  async createChatCompletion(
    request: ChatCompletionRequest,
    authorization: string,
    options: CreateChatCompletionOptions = {},
  ): Promise<Response> {
    if (authorization.trim() === "") {
      throw new ProxyError(500, "validated upstream authorization was empty", {
        type: "server_error",
        code: "proxy_internal_error",
        param: "Authorization",
      });
    }

    this.logger?.debug(
      {
        upstreamUrl: `${this.baseUrl}/v1/chat/completions`,
        hasAuthorization: true,
        request: summarizeChatCompletionRequest(request),
      },
      "forwarding translated chat completion request upstream",
    );

    const timeout = createTimeoutSignal(this.headerTimeoutMs, options.signal);
    try {
      return await this.fetchImpl(`${this.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization,
          "content-type": "application/json",
          "user-agent": this.userAgent,
        },
        body: JSON.stringify(request),
        signal: timeout.signal,
      });
    } catch (error) {
      if (timeout.timedOut) {
        throw new ProxyError(504, "upstream request timed out before response headers", {
          type: "server_error",
          code: "upstream_timeout",
        });
      }
      if (options.signal?.aborted || timeout.signal.aborted) {
        throw new ProxyError(499, "client closed request before upstream completed", {
          type: "server_error",
          code: "client_closed_request",
        });
      }
      const message = error instanceof Error ? error.message : "upstream request failed";
      throw new ProxyError(502, `upstream request failed: ${message}`, {
        type: "server_error",
        code: "upstream_connection_error",
      });
    } finally {
      timeout.clear();
    }
  }
}

function createTimeoutSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; timedOut: boolean; clear: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const abortFromExternal = () => {
    if (!controller.signal.aborted) {
      controller.abort(externalSignal?.reason ?? new Error("external abort"));
    }
  };
  if (externalSignal?.aborted) {
    abortFromExternal();
  } else {
    externalSignal?.addEventListener("abort", abortFromExternal, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("upstream header timeout"));
  }, timeoutMs);
  timer.unref?.();

  return {
    signal: controller.signal,
    get timedOut() {
      return timedOut;
    },
    clear() {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", abortFromExternal);
    },
  };
}
