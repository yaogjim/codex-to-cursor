import { FastifyBaseLogger } from "fastify";
import { ProxyError } from "./errors";
import { ChatCompletionRequest } from "./types";

export interface UpstreamClientOptions {
  baseUrl: string;
  userAgent: string;
  fetchImpl?: typeof fetch;
  logger?: FastifyBaseLogger;
}

export class OpenAiUpstreamClient {
  private readonly baseUrl: string;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;
  private readonly logger?: FastifyBaseLogger;

  constructor(options: UpstreamClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.userAgent = options.userAgent;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.logger = options.logger;
  }

  async createChatCompletion(request: ChatCompletionRequest, authorization: string): Promise<Response> {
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
        request: request,
      },
      "forwarding translated chat completion request upstream",
    );
    try {
      return await this.fetchImpl(`${this.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization,
          "content-type": "application/json",
          "user-agent": this.userAgent,
        },
        body: JSON.stringify(request),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "upstream request failed";
      throw new ProxyError(502, `upstream request failed: ${message}`, {
        type: "server_error",
        code: "upstream_connection_error",
      });
    }
  }
}
