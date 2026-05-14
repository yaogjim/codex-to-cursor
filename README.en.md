# codex-to-cursor

[简体中文](./README.md) | English

codex-to-cursor is an OpenAI-compatible Node.js proxy that lets Cursor send **Responses** or **Chat Completions** requests to a Codex/Sub2API/third-party upstream that only exposes **`/v1/chat/completions`**.

It is useful when you want to reuse an existing OpenAI-compatible gateway in Cursor while keeping compatibility for streaming output, multi-turn context, tool calls, and path-level reasoning effort defaults.

## Core Features

- **Responses bridge**: accepts `POST /v1/responses`, translates it to upstream `POST /v1/chat/completions`, and maps the result back to the Responses shape.
- **Chat Completions passthrough compatibility**: accepts `POST /v1/chat/completions`, applies compatibility handling, and forwards the request upstream.
- **Cursor-friendly routes**: supports `/v1/*`, `/fast/v1/*`, and `/{fast|default|normal}/<reasoning_effort>/v1/*` route prefixes.
- **Common capability adapters**: supports the main text, mixed image/text, `instructions`, `previous_response_id`, `text.format`, function tool, and custom tool scenarios.
- **Streaming and non-streaming output**: supports SSE streaming bridge and regular JSON responses, with failed-event convergence for malformed SSE fragments.
- **Local model list**: exposes authenticated `GET /v1/models` and `GET /models` for Cursor model discovery.
- **Production safety and diagnostics**: includes Bearer authentication, redacted logs, usage metrics, private trace dumps, upstream timeout/cancellation, and bounded in-memory state.

## Recommended Chain Architecture

The recommended request chain is:

1. **[Sub2API](https://github.com/Wei-Shaw/sub2api)** (recommended as the front gateway)  
   An open-source AI API gateway that can expose Codex-style subscriptions as OpenAI-compatible endpoints, making it easier to get a stable **Base URL + API Key**. See the official repository [README](https://github.com/Wei-Shaw/sub2api/blob/main/README.md) for setup details.

2. **This repository (codex-to-cursor)**  
   Runs on a local or internal network port and accepts Cursor requests to **`POST /v1/responses`**, **`POST /v1/chat/completions`**, and the optional fast routes **`POST /fast/v1/responses`** and **`POST /fast/v1/chat/completions`**. It also supports combined route prefixes such as **`POST /{fast|default|normal}/<reasoning_effort>/v1/responses`** and the matching **`.../chat/completions`** routes. Responses requests are translated to upstream **`/v1/chat/completions`** and bridged back to the Responses shape; Chat Completions requests are compatibility-processed and forwarded upstream. `/fast/v1/*` and combined prefixes whose first segment is `fast` force `service_tier: "priority"` before forwarding upstream.

3. **Cursor**  
   Point Cursor's OpenAI-compatible Base URL to this service. Depending on your Cursor version and setting names, you can use either the **Responses** or **Chat Completions** path.

```text
  Cursor
    |- POST /v1/responses
    |- POST /v1/chat/completions
    |- POST /fast/v1/responses
    |- POST /fast/v1/chat/completions
    |- POST /default/high/v1/responses    (example: normal tier + path default reasoning effort)
    `- POST /fast/high/v1/chat/completions (example: fast tier + path default reasoning effort)
           |
           v
  codex-to-cursor --POST /v1/chat/completions--> Sub2API / Codex upstream
```

## Default Behavior

- **Listen port**: `3060` by default, configurable with environment variables.
- **Upstream address**: `OPENAI_BASE_URL` or `UPSTREAM_BASE_URL`. If unset, the code keeps a default example value. **For deployment, set this to your Sub2API or Codex gateway address.**
- **Authentication**: all public `POST` routes listed above, including `/{fast|default|normal}/<reasoning_effort>/v1/...`, require `Authorization: Bearer <OPENAI_API_KEY>`. Missing, malformed, or mismatched credentials return `401`.
- **Upstream User-Agent**: uses a built-in `codex-tui`-style user agent by default; override with `UPSTREAM_USER_AGENT`.
- **Wire API**: exposed as **responses**. `GET /healthz` returns `wire_api: "responses"`.
- **State**: multi-turn context such as `previous_response_id` is stored in process memory, with TTL, LRU, and capacity limits. For multi-instance deployments, keep a single instance or use an external state store. See the PM2 section.
- **Model list**: `GET /v1/models` and `GET /models` return a local static model list, defaulting to `DEFAULT_MODEL`; both require the same Bearer authentication.
- **Diagnostics**: default logs only record redacted summaries and usage metrics. Enable private trace dumps explicitly when debugging protocol issues.

## Quick Start

```bash
npm install
cp .env.example .env
# Edit .env: set the upstream Sub2API/Codex address and key, and configure the same API key in Cursor.
npm run build
npm run start
```

## Latest Usage Guide

Use the sequence below to configure and verify the proxy. This helps avoid mixing up the Cursor-side address and the upstream gateway address.

### 1. Configure the proxy `.env`

Copy the example configuration:

```bash
cp .env.example .env
```

At minimum, set:

```bash
OPENAI_BASE_URL=http://your-sub2api-or-codex-gateway:port
OPENAI_API_KEY=same-bearer-token-as-cursor
DEFAULT_MODEL=gpt-5.4
MODEL_LIST=gpt-5.4
```

Notes:

- `OPENAI_BASE_URL` / `UPSTREAM_BASE_URL` is the **upstream gateway root URL**. Do not append `/v1`.
- `OPENAI_API_KEY` is both the access token for this proxy and the Bearer token forwarded upstream. Cursor must use the same value.
- `MODEL_LIST` only controls the static model list returned by `GET /v1/models`; it does not add provider adapters or change what the upstream actually supports.

### 2. Start the service

For development or manual use:

```bash
npm install
npm run build
npm run start
```

For long-running deployments, use PM2 in single-instance mode:

```bash
npm install
npm run build
npm run pm2:start
npm run pm2:save
```

### 3. Configure Cursor

In Cursor's OpenAI-compatible / Custom API configuration, use:

| Scenario | Cursor Base URL |
|----------|-----------------|
| Normal route | `http://127.0.0.1:3060/v1` |
| Fast route | `http://127.0.0.1:3060/fast/v1` |
| Normal route + default `high` reasoning effort | `http://127.0.0.1:3060/default/high/v1` |
| Fast route + default `xhigh` reasoning effort | `http://127.0.0.1:3060/fast/xhigh/v1` |

Set Cursor's API Key to the `OPENAI_API_KEY` value in `.env`. If your Cursor version exposes a Wire API or API shape option, choose either Responses or Chat Completions; this proxy maps both routes to upstream Chat Completions.

### 4. Verify the connection

Health check does not require authentication:

```bash
curl -s http://127.0.0.1:3060/healthz
```

Model list requires authentication:

```bash
curl -s http://127.0.0.1:3060/v1/models \
  -H "Authorization: Bearer $OPENAI_API_KEY"
```

Minimal Responses route test:

```bash
curl -s http://127.0.0.1:3060/v1/responses \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-5.4","input":"hello"}'
```

Minimal Chat Completions route test:

```bash
curl -s http://127.0.0.1:3060/v1/chat/completions \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-5.4","messages":[{"role":"user","content":"hello"}]}'
```

### 5. Enable diagnostics (optional)

By default, logs only include redacted request summaries and usage metrics. They do not log prompts, tool outputs, metadata values, image data URLs, or API keys. When debugging Cursor compatibility or streaming issues, temporarily enable private traces:

```bash
TRACE_DIR=./trace-dumps
TRACE_PAYLOAD_MODE=summary
```

`summary` mode only writes summaries, lengths, counts, and sensitive header hashes. `full` mode stores complete payloads and may include prompts, code, tool outputs, and upstream responses. Use it only for short local debugging sessions.

### Environment Variables (`.env`)

| Variable | Description |
|----------|-------------|
| `PORT` | Service listen port. Default: `3060` |
| `OPENAI_BASE_URL` | Upstream OpenAI-compatible root URL. It should match the service address from Sub2API docs and **must not** include path suffixes such as `/v1` |
| `UPSTREAM_BASE_URL` | Alternative to `OPENAI_BASE_URL`; `OPENAI_BASE_URL` takes precedence |
| `OPENAI_API_KEY` | Required. Clients must send the exact same Bearer token when accessing this proxy; after validation, the proxy forwards it upstream |
| `DEFAULT_MODEL` | Default model name used when the request does not specify `model`. Default: `gpt-5.4` |
| `STATE_TTL_SECONDS` | In-memory conversation state retention time. Default: `86400` |
| `STATE_MAX_RECORDS` | Maximum number of response records kept in memory. Default: `500` |
| `STATE_MAX_BYTES` | Estimated total in-memory state byte limit. Default: `67108864` (64MB) |
| `STATE_MAX_RECORD_BYTES` | Estimated byte limit for one response history record. Default: `4194304` (4MB) |
| `BODY_LIMIT_MB` | Request body size limit. Default: `20` |
| `UPSTREAM_HEADER_TIMEOUT_MS` | Timeout while waiting for upstream response headers. Default: `60000` |
| `UPSTREAM_IDLE_TIMEOUT_MS` | Maximum idle time between streaming upstream chunks. Default: `120000` |
| `UPSTREAM_NON_STREAM_TIMEOUT_MS` | Timeout while reading a non-streaming upstream response body. Default: `600000` |
| `UPSTREAM_USER_AGENT` | `User-Agent` sent upstream. Uses the built-in default when unset |
| `MODEL_LIST` | Static model IDs returned by `GET /v1/models`, comma-separated. When unset, only `DEFAULT_MODEL` is returned |
| `LOG_LEVEL` | Log level. Default: `info`. Request bodies, upstream payloads, image data URLs, and key-like fields are logged only as redacted summaries |
| `TRACE_DIR` | Private trace dump directory. Disabled when unset. When enabled, directory permissions are `0700` and file permissions are `0600` |
| `TRACE_PAYLOAD_MODE` | Trace payload mode: `summary` or `full`. Default: `summary`. `full` writes prompts, code, and tool outputs; use only for private local debugging |
| `TRACE_MAX_BYTES` | Maximum retained bytes for one trace payload field. Default: `1048576` |
| `TRACE_MAX_STREAM_EVENTS` | Maximum number of stream event summaries recorded for one streaming request. Default: `100` |

## Cursor Configuration Notes

Set Cursor's OpenAI-compatible **Base URL** to this service:

- Normal route: use an address ending in `/v1`, for example `http://127.0.0.1:3060/v1`.
- Fast route: use an address ending in `/fast/v1`, for example `http://127.0.0.1:3060/fast/v1`.
- **Combined prefix** for selecting tier and default reasoning effort in the Base URL: `http://127.0.0.1:3060/fast/high/v1` or `http://127.0.0.1:3060/default/xhigh/v1`. When the first segment is `fast`, the route behaves like the fast route and forces `service_tier: "priority"`. `default` and `normal` behave like the normal route and do not force priority. The second segment becomes the path default `reasoning_effort`, with allowed values `none`, `minimal`, `low`, `medium`, `high`, and `xhigh`. If the request body already includes `reasoning` / `reasoning_effort`, the request body wins.

Set Cursor's **API Key** to the exact same value as `OPENAI_API_KEY` in the server `.env`. In short: **Cursor gets this proxy's URL with the appropriate route prefix; upstream `OPENAI_BASE_URL` / `UPSTREAM_BASE_URL` still must not include `/v1` or `/fast/v1`.**

If Cursor does not send an API key, sends a non-Bearer token, or sends a value that does not match the server-side `OPENAI_API_KEY`, this service returns `401` and does not use the server key to bypass authentication.

If this service is deployed publicly, `OPENAI_API_KEY` acts as the shared access token for the proxy. Only clients that know and send this Bearer token can consume upstream quota through this proxy.

If your Cursor settings include options such as **Wire API** or **API shape**, choose **Responses** or **Chat Completions** as needed, including the `/v1`, `/fast/v1`, and `/{tier}/{effort}/v1` variants. `GET /healthz` still reports `wire_api: "responses"` to indicate Responses-route compatibility.

When a request does not specify `model`, this service defaults to **`gpt-5.4`**. When no reasoning effort is specified, it defaults to **`xhigh`**. When using the `/fast/v1` prefix, the proxy also forces **`service_tier: "priority"`** before forwarding upstream.

It is recommended to add an extra **custom model name** in Cursor and set it to **`gpt 5.4`** (display name with a space and no hyphen; the actual default model ID remains `gpt-5.4`).

Cursor UI labels vary by version. The core rule is: **no matter which supported route the client uses, this service ultimately talks to upstream Chat Completions**.

Use the command below to confirm Cursor can see the model list. `MODEL_LIST` only affects this discovery endpoint; it does not introduce an OpenAI/Anthropic provider adapter.

```bash
curl -s http://127.0.0.1:3060/v1/models \
  -H "Authorization: Bearer $OPENAI_API_KEY"
```

### Diagnostics and Troubleshooting

At runtime, the service emits one structured usage log containing fields such as route, wire API, HTTP status, latency, tokens, cached/reasoning tokens, and streaming chunk/byte counts. Logs do not contain prompts, messages, tool outputs, metadata values, image data URLs, or API keys.

To preserve the transformation path for individual requests, set:

```bash
TRACE_DIR=./trace-dumps
TRACE_PAYLOAD_MODE=summary
```

`summary` mode writes only summaries, lengths, counts, and sensitive header hashes. `full` mode stores complete request/response payloads and may include user prompts, code, tool outputs, and upstream content. Enable it only temporarily on a private machine, and remove the trace directory after debugging.

Common issues:

| Symptom | What to check |
|---------|---------------|
| `401 missing_api_key` or `401 invalid_api_key` | Cursor's API Key must exactly match the server-side `OPENAI_API_KEY` and be sent as a Bearer token |
| `404 route_not_supported` | Cursor Base URL must include `/v1`, `/fast/v1`, or `/{tier}/{effort}/v1`; do not put the upstream URL directly into Cursor |
| `504 upstream_timeout` | Upstream response headers, non-streaming body, or streaming chunks exceeded the timeout configuration; check gateway health and tune the corresponding `UPSTREAM_*_TIMEOUT_MS` value |
| Streaming returns `response.failed` | Upstream SSE contained non-JSON data, error events, truncated frames, or long idle gaps; enable `TRACE_DIR` and inspect the failed event summary |
| Cursor cannot see custom models | Check whether `GET /v1/models` returns 200, whether `MODEL_LIST` includes the expected model ID, and whether Cursor Base URL points to this proxy |
| Cursor still uses official models | Confirm the custom OpenAI-compatible provider is enabled in Cursor and the Base URL points to this service rather than the official endpoint |

This project stays on the OpenAI-compatible HTTP proxy path. It does not include a public tunnel, does not take over system proxy/CA certificates, and does not implement Cursor's private MITM/gRPC protocol.

### Image MCP

If you additionally connect an image-understanding MCP in Cursor, such as the project-local `project-image-vision`, note the following:

- **Readable image sources**: only local image files are supported, such as screenshots, design files, or diagrams inside the repository.
- **Behavior constraint**: image content should be read and understood through the image MCP, not by bypassing the MCP and reading images directly.
- **Configuration location**: image MCP environment variables are configured in `.cursor/mcp.json`.

![Image MCP configuration](./img/3.png)

#### Image MCP Environment Variables (`.cursor/mcp.json`)

| Variable | Description |
|----------|-------------|
| `WORKSPACE_ROOT` | Workspace root used by the image MCP to resolve and restrict accessible project files; usually `${workspaceFolder}` |
| `OPENAI_BASE_URL` | Model service root URL used by the image MCP |
| `OPENAI_API_KEY` | API key used by the image MCP |
| `OPENAI_MODEL` | Model name used by the image MCP |
| `OPENAI_PROMPT` | Default prompt sent by the image MCP |
| `MAX_IMAGE_BYTES` | Maximum bytes allowed for one image file. Default: `10485760` (10MB) |

If these variables are missing or incorrect, or if the image MCP service fails to start, image reading will fail. Even when configured correctly, only real image files inside the project are supported; images pasted directly into the chat box are not supported. Image paths are checked with `realpath`; symlinks escaping `WORKSPACE_ROOT`, oversized files, extension/header mismatches, and unsupported MIME types are rejected.

### Configuration Screenshots

The screenshots below show Cursor's official website usage page and a Cursor IDE session connected to this service. They can be used as references for where to configure the integration and what a successful connection looks like.

**Figure 1: Cursor website usage page**

![Cursor website usage](./img/1.png)

**Figure 2: Cursor IDE usage**

![Cursor IDE usage](./img/2.png)

## Exposed HTTP Endpoints

- `GET /healthz` - Health check. Returns service health and wire API information only; it does not expose the upstream address.
- `GET /v1/models` / `GET /models` - Returns the local static model list. Requires the same Bearer authentication as POST routes.
- `POST /v1/responses` - Translates Responses requests to upstream Chat Completions and returns Responses-shaped results, including a streaming subset.
- `POST /v1/chat/completions` - Applies compatibility handling to some Chat Completions requests and forwards them upstream. Useful for debugging or mixed clients.
- `POST /fast/v1/responses` - Same as `/v1/responses`, but forces `service_tier: "priority"` before forwarding.
- `POST /fast/v1/chat/completions` - Same as `/v1/chat/completions`, but forces `service_tier: "priority"` before forwarding.
- `POST /{fast|default|normal}/<reasoning_effort>/v1/responses` - Same behavior as `/v1` or `/fast/v1`, depending on the first segment, and uses `<reasoning_effort>` as the default reasoning effort when the request body does not specify one.
- `POST /{fast|default|normal}/<reasoning_effort>/v1/chat/completions` - Same as above for inbound Chat Completions requests.

Other paths return a `404` explanation.

## Run With PM2 (Single Instance)

State such as `previous_response_id` is maintained in memory, so the example configuration uses **fork mode with one process** to avoid inconsistent context across multiple instances. Single-process memory state has TTL, LRU, and capacity limits. If you need multiple instances or long-term shared context, use an external state store.

```bash
npm install
cp .env.example .env
npm run build
npm run pm2:start
npm run pm2:save
```

First-time boot startup setup on the target machine:

```bash
npx pm2 startup
```

Run the command generated by PM2 in the terminal output. It usually requires `sudo`. After process list changes, run `npm run pm2:save` again.

After code or environment changes:

```bash
npm run build
npm run pm2:restart
npm run pm2:save
```

Common commands: `npm run pm2:status`, `npm run pm2:logs`, `npm run pm2:stop`, `npm run pm2:delete`.

## Capability Scope

**Supported (subset)**

- Text input
- Mixed image/text user messages
- `instructions`
- `previous_response_id` replay through in-memory state
- `json_object` and `json_schema` in `text.format`
- Function tools and custom tools
- Some non-streaming and streaming SSE scenarios

**Not supported**

- Built-in Responses tools such as `web_search`, `file_search`, `computer_use`, `code_interpreter`, and `mcp`
- `conversation`, `prompt`, `include`, `background`, `max_tool_calls`, and similar fields
- Audio/file multimodality beyond the supported text/image subset

## ngrok Usage Guide

This project does not include a public tunnel and does not start ngrok automatically. If Cursor cannot directly access your local machine or internal network address, you can manually expose this service as an HTTPS URL through ngrok.

### 1. Start this service

First make sure this service is running locally, for example on the default port `3060`:

```bash
npm install
npm run build
npm run start
```

Verify locally:

```bash
curl -s http://127.0.0.1:3060/healthz
```

### 2. Configure ngrok

After installing ngrok, write your account authtoken to the local configuration:

```bash
ngrok config add-authtoken <your_ngrok_authtoken>
```

Start a temporary public HTTPS address:

```bash
ngrok http 3060
```

If you have a stable ngrok domain or custom domain, use `--url`:

```bash
ngrok http --url your-domain.ngrok.app 3060
```

ngrok will show a public address similar to `https://xxxx.ngrok-free.app`.

### 3. Configure Cursor Base URL

Assume the ngrok public address is:

```text
https://xxxx.ngrok-free.app
```

Use the matching Cursor Base URL:

| Scenario | Cursor Base URL |
|----------|-----------------|
| Normal route | `https://xxxx.ngrok-free.app/v1` |
| Fast route | `https://xxxx.ngrok-free.app/fast/v1` |
| Normal route + default `high` reasoning effort | `https://xxxx.ngrok-free.app/default/high/v1` |
| Fast route + default `xhigh` reasoning effort | `https://xxxx.ngrok-free.app/fast/xhigh/v1` |

Cursor's API Key should still be the `OPENAI_API_KEY` value from the server `.env`.

### 4. Verify the ngrok path

Verify from another machine or directly through the public URL:

```bash
curl -s https://xxxx.ngrok-free.app/v1/models \
  -H "Authorization: Bearer $OPENAI_API_KEY"
```

If it returns `401`, Cursor/API Key does not match the server `.env`. If it returns `404`, first check whether the Cursor Base URL is missing `/v1`, `/fast/v1`, or a combined prefix.

### 5. Security Notes

- Once exposed through ngrok, anyone who knows the public URL can reach the proxy entrypoint. Use a strong `OPENAI_API_KEY`.
- Do not keep `TRACE_PAYLOAD_MODE=full` enabled while the service is publicly exposed. Full traces may save prompts, code, and tool outputs.
- ngrok only forwards public HTTPS traffic to the local service. This project remains an OpenAI-compatible HTTP proxy and does not take over system proxy settings, CA certificates, or Cursor's private gRPC protocol.

## Changelog

### Unreleased (current branch)

- Added `GET /v1/models` and `GET /models`, returning a static model list from `MODEL_LIST` with the same Bearer authentication.
- Added structured usage logs with route, wire API, HTTP status, latency, token counts, cached/reasoning tokens, and streaming chunk/byte summaries.
- Added private trace dumps: `TRACE_DIR`, `TRACE_PAYLOAD_MODE`, `TRACE_MAX_BYTES`, and `TRACE_MAX_STREAM_EVENTS`; default `summary` mode does not write prompts or API keys.
- Hardened production safety: default `LOG_LEVEL=info`, request bodies and upstream payloads are logged only as redacted summaries, and health checks no longer expose upstream addresses.
- Added upstream response-header timeout, non-streaming body timeout, streaming idle timeout, and client-disconnect cancellation.
- Added TTL, LRU, max record count, total byte limit, and per-record byte limit for in-memory state.
- Improved streaming SSE parsing so non-JSON data, error events, truncated frames, and idle timeouts return `response.failed` and close the stream.
- Hardened image MCP: real paths must stay under `WORKSPACE_ROOT`, symlinks escaping the workspace are rejected, and file size plus real MIME checks were added.
- Updated README usage, Cursor configuration verification, troubleshooting, ngrok usage, and trace safety documentation.

## Disclaimer

Using third-party gateways or relay services may involve service-provider terms and compliance requirements. Evaluate the risks yourself. This repository only provides a technical bridge and does not guarantee upstream service availability or account status.

## License

This project is licensed under the **GNU Affero General Public License v3.0** (**AGPL-3.0**). See [`LICENSE`](./LICENSE) for the full text, and the [official GNU AGPL-3.0 page](https://www.gnu.org/licenses/agpl-3.0.html) for a summary.
