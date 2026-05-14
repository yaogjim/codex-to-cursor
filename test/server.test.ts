import assert from "node:assert/strict";
import test from "node:test";
import { AppConfig, DEFAULT_UPSTREAM_USER_AGENT, loadConfig } from "../src/config";
import { buildApp } from "../src/server";
import { MemoryResponseStateStore } from "../src/store";

function getHeaderValue(headers: HeadersInit | undefined, key: string): string | undefined {
  if (!headers) {
    return undefined;
  }
  if (headers instanceof Headers) {
    return headers.get(key) ?? undefined;
  }
  if (Array.isArray(headers)) {
    const match = headers.find(([name]) => name.toLowerCase() === key.toLowerCase());
    return match?.[1];
  }
  const headerRecord = headers as Record<string, string>;
  for (const [name, value] of Object.entries(headerRecord)) {
    if (name.toLowerCase() === key.toLowerCase()) {
      return value;
    }
  }
  return undefined;
}

function createConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3060,
    openAiBaseUrl: "http://127.0.0.1:3030",
    openAiApiKey: "test-key",
    defaultModel: "gpt-5.4",
    defaultReasoningEffort: "xhigh",
    stateTtlSeconds: 86400,
    stateMaxRecords: 500,
    stateMaxBytes: 64 * 1024 * 1024,
    stateMaxRecordBytes: 4 * 1024 * 1024,
    bodyLimitBytes: 20 * 1024 * 1024,
    upstreamHeaderTimeoutMs: 60_000,
    upstreamIdleTimeoutMs: 120_000,
    upstreamNonStreamTimeoutMs: 600_000,
    upstreamUserAgent: DEFAULT_UPSTREAM_USER_AGENT,
    modelList: ["gpt-5.4"],
    traceDir: undefined,
    tracePayloadMode: "summary",
    traceMaxBytes: 1024 * 1024,
    traceMaxStreamEvents: 100,
    logLevel: "silent",
    ...overrides,
  };
}

function buildTestApp(fetchImpl: typeof fetch, configOverrides: Partial<AppConfig> = {}) {
  return buildApp({
    config: createConfig(configOverrides),
    store: new MemoryResponseStateStore(),
    fetchImpl,
  });
}

function withAuthorization(apiKey: string = "test-key") {
  return {
    authorization: `Bearer ${apiKey}`,
  };
}

test("loadConfig requires OPENAI_API_KEY", () => {
  assert.throws(
    () => loadConfig({ PORT: "3060" } as NodeJS.ProcessEnv),
    /OPENAI_API_KEY must be configured and non-empty/,
  );
});

test("healthz does not expose upstream base url", async () => {
  const app = buildTestApp(async () => new Response("{}"));

  const response = await app.inject({
    method: "GET",
    url: "/healthz",
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    ok: true,
    wire_api: "responses",
  });

  await app.close();
});

test("models endpoint requires authorization", async () => {
  const app = buildTestApp(async () => new Response("{}"));

  const response = await app.inject({
    method: "GET",
    url: "/v1/models",
  });

  assert.equal(response.statusCode, 401);
  assert.equal(response.json().error.code, "missing_api_key");

  await app.close();
});

test("models endpoint returns configured model list", async () => {
  const app = buildTestApp(async () => new Response("{}"), {
    modelList: ["gpt-5.4", "deepseek-v4-pro"],
  });

  const response = await app.inject({
    method: "GET",
    url: "/v1/models",
    headers: withAuthorization(),
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    object: "list",
    data: [
      {
        id: "gpt-5.4",
        object: "model",
        created: 0,
        owned_by: "codex-to-cursor",
      },
      {
        id: "deepseek-v4-pro",
        object: "model",
        created: 0,
        owned_by: "codex-to-cursor",
      },
    ],
  });

  await app.close();
});

test("root models endpoint mirrors /v1/models", async () => {
  const app = buildTestApp(async () => new Response("{}"), {
    modelList: ["gpt-5.4", "qwen3-coder"],
  });

  const response = await app.inject({
    method: "GET",
    url: "/models",
    headers: withAuthorization(),
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(
    response.json().data.map((model: { id: string }) => model.id),
    ["gpt-5.4", "qwen3-coder"],
  );

  await app.close();
});

test("non-streaming responses return upstream timeout when response body stalls", { timeout: 500 }, async () => {
  const fetchImpl: typeof fetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      start() {
        // Intentionally never enqueue or close.
      },
    });
    return new Response(stream, {
      headers: {
        "content-type": "application/json",
      },
    });
  };
  const app = buildTestApp(fetchImpl, {
    upstreamNonStreamTimeoutMs: 10,
  });

  const response = await app.inject({
    method: "POST",
    url: "/v1/responses",
    headers: withAuthorization(),
    payload: {
      input: "hello",
    },
  });

  assert.equal(response.statusCode, 504);
  assert.equal(response.json().error.code, "upstream_timeout");

  await app.close();
});

test("applies default model and xhigh reasoning for /v1/responses with valid authorization", async () => {
  const upstreamBodies: unknown[] = [];
  const upstreamHeaders: Array<HeadersInit | undefined> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    upstreamBodies.push(JSON.parse(String(init?.body ?? "{}")));
    upstreamHeaders.push(init?.headers);
    return new Response(
      JSON.stringify({
        id: "chatcmpl_defaults",
        object: "chat.completion",
        created: 1,
        model: "gpt-5.4",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: "ok",
            },
          },
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        },
      }),
      {
        headers: {
          "content-type": "application/json",
        },
      },
    );
  };

  const app = buildTestApp(fetchImpl);

  const response = await app.inject({
    method: "POST",
    url: "/v1/responses",
    headers: withAuthorization(),
    payload: {
      input: "hello",
    },
  });

  assert.equal(response.statusCode, 200);
  const upstream = upstreamBodies[0] as {
    model?: string;
    reasoning_effort?: string;
    service_tier?: string;
  };
  assert.equal(upstream.model, "gpt-5.4");
  assert.equal(upstream.reasoning_effort, "xhigh");
  assert.equal(upstream.service_tier, undefined);
  assert.equal(getHeaderValue(upstreamHeaders[0], "authorization"), "Bearer test-key");

  await app.close();
});

test("applies default model and xhigh reasoning for native /v1/chat/completions with valid authorization", async () => {
  const upstreamBodies: unknown[] = [];
  const upstreamHeaders: Array<HeadersInit | undefined> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    upstreamBodies.push(JSON.parse(String(init?.body ?? "{}")));
    upstreamHeaders.push(init?.headers);
    return new Response(
      JSON.stringify({
        id: "chatcmpl_native_defaults",
        object: "chat.completion",
        created: 1,
        model: "gpt-5.4",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: "ok",
            },
          },
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        },
      }),
      {
        headers: {
          "content-type": "application/json",
        },
      },
    );
  };

  const app = buildTestApp(fetchImpl);

  const response = await app.inject({
    method: "POST",
    url: "/v1/chat/completions",
    headers: withAuthorization(),
    payload: {
      messages: [
        {
          role: "user",
          content: "hello",
        },
      ],
    },
  });

  assert.equal(response.statusCode, 200);
  const upstream = upstreamBodies[0] as {
    model?: string;
    reasoning_effort?: string;
    service_tier?: string;
  };
  assert.equal(upstream.model, "gpt-5.4");
  assert.equal(upstream.reasoning_effort, "xhigh");
  assert.equal(upstream.service_tier, undefined);
  assert.equal(getHeaderValue(upstreamHeaders[0], "authorization"), "Bearer test-key");

  await app.close();
});

test("applies default model, xhigh reasoning, and priority tier for /fast/v1/responses", async () => {
  const upstreamBodies: unknown[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    upstreamBodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(
      JSON.stringify({
        id: "chatcmpl_fast_defaults",
        object: "chat.completion",
        created: 1,
        model: "gpt-5.4",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: "ok",
            },
          },
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        },
      }),
      {
        headers: {
          "content-type": "application/json",
        },
      },
    );
  };

  const app = buildTestApp(fetchImpl);

  const response = await app.inject({
    method: "POST",
    url: "/fast/v1/responses",
    headers: withAuthorization(),
    payload: {
      input: "hello",
    },
  });

  assert.equal(response.statusCode, 200);
  const upstream = upstreamBodies[0] as {
    model?: string;
    reasoning_effort?: string;
    service_tier?: string;
  };
  assert.equal(upstream.model, "gpt-5.4");
  assert.equal(upstream.reasoning_effort, "xhigh");
  assert.equal(upstream.service_tier, "priority");

  await app.close();
});

test("applies path default reasoning high without priority for /default/high/v1/responses", async () => {
  const upstreamBodies: unknown[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    upstreamBodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(
      JSON.stringify({
        id: "chatcmpl_tier_effort_default",
        object: "chat.completion",
        created: 1,
        model: "gpt-5.4",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: "ok",
            },
          },
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        },
      }),
      {
        headers: {
          "content-type": "application/json",
        },
      },
    );
  };

  const app = buildTestApp(fetchImpl);

  const response = await app.inject({
    method: "POST",
    url: "/default/high/v1/responses",
    headers: withAuthorization(),
    payload: {
      input: "hello",
    },
  });

  assert.equal(response.statusCode, 200);
  const upstream = upstreamBodies[0] as {
    model?: string;
    reasoning_effort?: string;
    service_tier?: string;
  };
  assert.equal(upstream.reasoning_effort, "high");
  assert.equal(upstream.service_tier, undefined);

  await app.close();
});

test("applies path reasoning medium and priority for /fast/medium/v1/responses", async () => {
  const upstreamBodies: unknown[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    upstreamBodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(
      JSON.stringify({
        id: "chatcmpl_tier_effort_fast",
        object: "chat.completion",
        created: 1,
        model: "gpt-5.4",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: "ok",
            },
          },
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        },
      }),
      {
        headers: {
          "content-type": "application/json",
        },
      },
    );
  };

  const app = buildTestApp(fetchImpl);

  const response = await app.inject({
    method: "POST",
    url: "/fast/medium/v1/responses",
    headers: withAuthorization(),
    payload: {
      input: "hello",
    },
  });

  assert.equal(response.statusCode, 200);
  const upstream = upstreamBodies[0] as {
    reasoning_effort?: string;
    service_tier?: string;
  };
  assert.equal(upstream.reasoning_effort, "medium");
  assert.equal(upstream.service_tier, "priority");

  await app.close();
});

test("rejects invalid reasoning effort in /:tier/:effort/v1/responses path", async () => {
  let upstreamCallCount = 0;
  const fetchImpl: typeof fetch = async () => {
    upstreamCallCount += 1;
    return new Response("{}", { headers: { "content-type": "application/json" } });
  };

  const app = buildTestApp(fetchImpl);

  const response = await app.inject({
    method: "POST",
    url: "/fast/not_a_level/v1/responses",
    headers: withAuthorization(),
    payload: {
      input: "hello",
    },
  });

  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error.code, "invalid_request");
  assert.equal(response.json().error.param, "routeEffort");
  assert.equal(upstreamCallCount, 0);

  await app.close();
});

test("applies path default reasoning for /normal/low/v1/chat/completions (normal alias)", async () => {
  const upstreamBodies: unknown[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    upstreamBodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(
      JSON.stringify({
        id: "chatcmpl_normal_alias",
        object: "chat.completion",
        created: 1,
        model: "gpt-5.4",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: "ok",
            },
          },
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        },
      }),
      {
        headers: {
          "content-type": "application/json",
        },
      },
    );
  };

  const app = buildTestApp(fetchImpl);

  const response = await app.inject({
    method: "POST",
    url: "/normal/low/v1/chat/completions",
    headers: withAuthorization(),
    payload: {
      messages: [{ role: "user", content: "hello" }],
    },
  });

  assert.equal(response.statusCode, 200);
  const upstream = upstreamBodies[0] as {
    reasoning_effort?: string;
    service_tier?: string;
  };
  assert.equal(upstream.reasoning_effort, "low");
  assert.equal(upstream.service_tier, undefined);

  await app.close();
});

test("forces priority tier for native /fast/v1/chat/completions", async () => {
  const upstreamBodies: unknown[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    upstreamBodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(
      JSON.stringify({
        id: "chatcmpl_fast_native",
        object: "chat.completion",
        created: 1,
        model: "gpt-5.4",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: "ok",
            },
          },
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        },
      }),
      {
        headers: {
          "content-type": "application/json",
        },
      },
    );
  };

  const app = buildTestApp(fetchImpl);

  const response = await app.inject({
    method: "POST",
    url: "/fast/v1/chat/completions",
    headers: withAuthorization(),
    payload: {
      messages: [
        {
          role: "user",
          content: "hello",
        },
      ],
      service_tier: "flex",
    },
  });

  assert.equal(response.statusCode, 200);
  const upstream = upstreamBodies[0] as {
    model?: string;
    reasoning_effort?: string;
    service_tier?: string;
  };
  assert.equal(upstream.model, "gpt-5.4");
  assert.equal(upstream.reasoning_effort, "xhigh");
  assert.equal(upstream.service_tier, "priority");

  await app.close();
});

test("rejects /v1/responses without authorization and does not call upstream", async () => {
  let upstreamCallCount = 0;
  const fetchImpl: typeof fetch = async () => {
    upstreamCallCount += 1;
    return new Response("{}", {
      headers: {
        "content-type": "application/json",
      },
    });
  };

  const app = buildTestApp(fetchImpl);

  const response = await app.inject({
    method: "POST",
    url: "/v1/responses",
    payload: {
      input: "hello",
    },
  });

  assert.equal(response.statusCode, 401);
  assert.equal(response.json().error.code, "missing_api_key");
  assert.equal(upstreamCallCount, 0);

  await app.close();
});

test("rejects /v1/responses when authorization token does not match configured API key", async () => {
  let upstreamCallCount = 0;
  const fetchImpl: typeof fetch = async () => {
    upstreamCallCount += 1;
    return new Response("{}", {
      headers: {
        "content-type": "application/json",
      },
    });
  };

  const app = buildTestApp(fetchImpl);

  const response = await app.inject({
    method: "POST",
    url: "/v1/responses",
    headers: withAuthorization("wrong-key"),
    payload: {
      input: "hello",
    },
  });

  assert.equal(response.statusCode, 401);
  assert.equal(response.json().error.code, "invalid_api_key");
  assert.equal(upstreamCallCount, 0);

  await app.close();
});

test("rejects /v1/chat/completions without authorization and does not call upstream", async () => {
  let upstreamCallCount = 0;
  const fetchImpl: typeof fetch = async () => {
    upstreamCallCount += 1;
    return new Response("{}", {
      headers: {
        "content-type": "application/json",
      },
    });
  };

  const app = buildTestApp(fetchImpl);

  const response = await app.inject({
    method: "POST",
    url: "/v1/chat/completions",
    payload: {
      messages: [
        {
          role: "user",
          content: "hello",
        },
      ],
    },
  });

  assert.equal(response.statusCode, 401);
  assert.equal(response.json().error.code, "missing_api_key");
  assert.equal(upstreamCallCount, 0);

  await app.close();
});

test("replays previous_response_id history without inheriting old instructions", async () => {
  const upstreamBodies: unknown[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    upstreamBodies.push(JSON.parse(String(init?.body ?? "{}")));
    const requestIndex = upstreamBodies.length;
    return new Response(
      JSON.stringify({
        id: `chatcmpl_${requestIndex}`,
        object: "chat.completion",
        created: requestIndex,
        model: "gpt-4.1",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: requestIndex === 1 ? "first answer" : "second answer",
            },
          },
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        },
      }),
      {
        headers: {
          "content-type": "application/json",
        },
      },
    );
  };

  const app = buildTestApp(fetchImpl);

  const first = await app.inject({
    method: "POST",
    url: "/v1/responses",
    headers: withAuthorization(),
    payload: {
      model: "gpt-4.1",
      instructions: "old instructions",
      input: "hello",
    },
  });

  assert.equal(first.statusCode, 200);
  const firstBody = first.json();
  assert.ok(firstBody.id);

  const second = await app.inject({
    method: "POST",
    url: "/v1/responses",
    headers: withAuthorization(),
    payload: {
      model: "gpt-4.1",
      previous_response_id: firstBody.id,
      instructions: "new instructions",
      input: "follow up",
    },
  });

  assert.equal(second.statusCode, 200);
  assert.equal(upstreamBodies.length, 2);

  const secondUpstream = upstreamBodies[1] as {
    messages: Array<{ role: string; content?: string }>;
  };
  assert.equal(secondUpstream.messages[0]?.role, "developer");
  assert.equal(secondUpstream.messages[0]?.content, "new instructions");
  assert.equal(
    secondUpstream.messages.some(
      (message) => message.role === "developer" && message.content === "old instructions",
    ),
    false,
  );
  assert.equal(
    secondUpstream.messages.some((message) => message.role === "assistant" && message.content === "first answer"),
    true,
  );

  await app.close();
});

test("translates responses-style input on /v1/chat/completions into upstream messages", async () => {
  const upstreamBodies: unknown[] = [];
  const upstreamHeaders: Array<HeadersInit | undefined> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    upstreamBodies.push(JSON.parse(String(init?.body ?? "{}")));
    upstreamHeaders.push(init?.headers);
    return new Response(
      JSON.stringify({
        id: "chatcmpl_compat",
        object: "chat.completion",
        created: 1,
        model: "gpt-5.4",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: "ok",
            },
          },
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        },
      }),
      {
        headers: {
          "content-type": "application/json",
        },
      },
    );
  };

  const app = buildTestApp(fetchImpl);

  const response = await app.inject({
    method: "POST",
    url: "/v1/chat/completions",
    headers: withAuthorization(),
    payload: {
      model: "gpt-5.4",
      user: "abc",
      input: [
        {
          role: "system",
          content: "You are helpful.",
        },
        {
          role: "user",
          content: "Say ok.",
        },
      ],
      stream: false,
      reasoning: {
        effort: "medium",
      },
      include: ["reasoning.encrypted_content"],
    },
  });

  assert.equal(response.statusCode, 200);
  const upstream = upstreamBodies[0] as {
    messages: Array<{ role: string; content: string }>;
    user?: string;
    service_tier?: string;
  };
  assert.equal(Array.isArray(upstream.messages), true);
  assert.equal(upstream.messages[0]?.role, "system");
  assert.equal(upstream.messages[1]?.role, "user");
  assert.equal(upstream.user, "abc");
  assert.equal(upstream.service_tier, undefined);
  assert.equal("input" in upstream, false);
  assert.equal(getHeaderValue(upstreamHeaders[0], "authorization"), "Bearer test-key");
  assert.equal(getHeaderValue(upstreamHeaders[0], "user-agent"), DEFAULT_UPSTREAM_USER_AGENT);

  await app.close();
});

test("forces priority tier for responses-style input on /fast/v1/chat/completions", async () => {
  const upstreamBodies: unknown[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    upstreamBodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(
      JSON.stringify({
        id: "chatcmpl_fast_compat",
        object: "chat.completion",
        created: 1,
        model: "gpt-5.4",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: "ok",
            },
          },
        ],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          total_tokens: 15,
        },
      }),
      {
        headers: {
          "content-type": "application/json",
        },
      },
    );
  };

  const app = buildTestApp(fetchImpl);

  const response = await app.inject({
    method: "POST",
    url: "/fast/v1/chat/completions",
    headers: withAuthorization(),
    payload: {
      user: "abc",
      input: [
        {
          role: "system",
          content: "You are helpful.",
        },
        {
          role: "user",
          content: "Say ok.",
        },
      ],
      service_tier: "flex",
    },
  });

  assert.equal(response.statusCode, 200);
  const upstream = upstreamBodies[0] as {
    model?: string;
    reasoning_effort?: string;
    messages: Array<{ role: string; content: string }>;
    user?: string;
    service_tier?: string;
  };
  assert.equal(upstream.model, "gpt-5.4");
  assert.equal(upstream.reasoning_effort, "xhigh");
  assert.equal(upstream.messages[0]?.role, "system");
  assert.equal(upstream.messages[1]?.role, "user");
  assert.equal(upstream.user, "abc");
  assert.equal(upstream.service_tier, "priority");
  assert.equal("input" in upstream, false);

  await app.close();
});

test("returns 404 guidance including fast routes", async () => {
  const app = buildTestApp(async () => new Response("{}"));

  const response = await app.inject({
    method: "GET",
    url: "/missing",
  });

  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error.code, "route_not_supported");
  assert.match(response.json().error.message, /POST \/fast\/v1\/responses/);
  assert.match(response.json().error.message, /POST \/fast\/v1\/chat\/completions/);
  assert.match(response.json().error.message, /reasoning_effort/);

  await app.close();
});
