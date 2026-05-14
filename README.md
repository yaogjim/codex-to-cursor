# codex-to-cursor

简体中文 | [English](./README.en.md)

codex-to-cursor 是一个 OpenAI-compatible Node.js 代理，用来把 Cursor 发出的 **Responses** 或 **Chat Completions** 请求，转接到只提供 **`/v1/chat/completions`** 的 Codex/Sub2API/第三方上游。

它适合在 Cursor 中复用现有 OpenAI 兼容网关，同时保留流式输出、多轮上下文、工具调用和路径级思考强度等兼容能力。

## 核心功能

- **Responses 桥接**：接收 `POST /v1/responses`，翻译为上游 `POST /v1/chat/completions`，再桥接回 Responses 形态。
- **Chat Completions 兼容转发**：接收 `POST /v1/chat/completions`，做必要兼容处理后转发到上游。
- **Cursor 友好路由**：支持 `/v1/*`、`/fast/v1/*`，以及 `/{fast|default|normal}/<reasoning_effort>/v1/*` 组合前缀。
- **常用能力适配**：支持文本、图文混合、`instructions`、`previous_response_id`、`text.format`、函数工具和自定义工具的主要场景。
- **流式与非流式输出**：支持 SSE 流式桥接和普通 JSON 响应，并对异常 SSE 片段做失败事件收敛。
- **本地模型列表**：提供鉴权的 `GET /v1/models` 与 `GET /models`，便于 Cursor 拉取可选模型。
- **生产安全与诊断**：内置 Bearer 鉴权、脱敏日志、usage 统计、私有 trace dump、上游超时取消和内存状态容量限制。

## 推荐链路架构

整体链路建议为：

1. **[Sub2API](https://github.com/Wei-Shaw/sub2api)**（推荐前置）  
   开源 AI API 网关，可把 Codex 等订阅统一成可访问的 OpenAI 兼容端点，便于拿到稳定的 **Base URL + API Key**。官方说明与部署方式见仓库 [README](https://github.com/Wei-Shaw/sub2api/blob/main/README.md)。

2. **本仓库（codex-to-cursor）**  
   监听本地或内网端口，接收 Cursor 发往 **`POST /v1/responses`**、**`POST /v1/chat/completions`**，以及可选的快速线路 **`POST /fast/v1/responses`**、**`POST /fast/v1/chat/completions`** 的请求；还可使用组合前缀 **`POST /{fast|default|normal}/<reasoning_effort>/v1/responses`** 与对应的 **`.../chat/completions`**（见下文）。对 Responses 路径会翻译成上游 **`/v1/chat/completions`** 并把结果桥接回 Responses；对 Chat Completions 路径则做兼容后转发上游。`/fast/v1/*` 与路径中第一段为 `fast` 的组合前缀会在转发到上游前强制写入 `service_tier: "priority"`。

3. **Cursor**  
   将 OpenAI 兼容 Base URL 指向本服务（见下文示例），在客户端里选用 **Responses** 或 **Chat Completions** 线路均可（视 Cursor 版本与设置项名称而定）。

```
  Cursor
    ├─ POST /v1/responses
    ├─ POST /v1/chat/completions
    ├─ POST /fast/v1/responses
    ├─ POST /fast/v1/chat/completions
    ├─ POST /default/high/v1/responses   （示例：普通线路 + 路径默认思考强度）
    └─ POST /fast/high/v1/chat/completions （示例：快速线路 + 路径默认思考强度）
           │
           ▼
  codex-to-cursor ──POST /v1/chat/completions──► Sub2API / Codex 上游
```

## 默认行为说明

- **监听端口**：`3060`（可用环境变量修改）
- **上游地址**：`OPENAI_BASE_URL` 或 `UPSTREAM_BASE_URL`（未设置时保留代码内默认示例地址，**部署请务必改成你的 Sub2API 或 Codex 网关地址**）
- **鉴权**：上述所有对外 `POST` 路径（含 `/{fast|default|normal}/<reasoning_effort>/v1/...`）都必须携带 `Authorization: Bearer <OPENAI_API_KEY>`；缺失、格式错误或与本地配置不一致时会直接返回 `401`
- **上游 User-Agent**：默认使用 `codex-tui` 样式 UA，可通过 `UPSTREAM_USER_AGENT` 覆盖
- **Wire API**：对外表现为 **responses**（健康检查 `GET /healthz` 会返回 `wire_api: "responses"`）
- **状态**：`previous_response_id` 等多轮上下文依赖进程内内存，内置 TTL、LRU 与容量上限；多实例部署时需保持单实例或使用外部状态方案（见 PM2 说明）
- **模型列表**：`GET /v1/models` 与 `GET /models` 返回本地静态模型列表，默认只包含 `DEFAULT_MODEL`，同样需要 Bearer 鉴权
- **诊断**：默认日志只记录脱敏摘要和 usage 统计；如需排查协议问题，可显式启用私有 trace dump

## 快速开始

```bash
npm install
cp .env.example .env
# 编辑 .env：填写上游 Sub2API/Codex 的地址与密钥，并在 Cursor 端配置相同的 API Key
npm run build
npm run start
```

## 最新使用说明

推荐按下面顺序配置和验证，避免把 Cursor 侧地址与上游网关地址混在一起。

### 1. 配置代理服务 `.env`

先复制示例配置：

```bash
cp .env.example .env
```

至少需要设置：

```bash
OPENAI_BASE_URL=http://你的Sub2API或Codex网关:端口
OPENAI_API_KEY=与你在Cursor里填写的同一个Bearer令牌
DEFAULT_MODEL=gpt-5.4
MODEL_LIST=gpt-5.4
```

注意：

- `OPENAI_BASE_URL` / `UPSTREAM_BASE_URL` 是**上游网关根地址**，不要带 `/v1`。
- `OPENAI_API_KEY` 同时作为本代理的访问令牌和转发给上游的 Bearer token；Cursor 里必须填写同一个值。
- `MODEL_LIST` 只控制 `GET /v1/models` 给客户端看的静态模型列表；不会新增 provider adapter，也不会改变上游实际支持的模型。

### 2. 启动服务

开发或手动运行：

```bash
npm install
npm run build
npm run start
```

长期运行建议使用 PM2 的单实例模式：

```bash
npm install
npm run build
npm run pm2:start
npm run pm2:save
```

### 3. 配置 Cursor

在 Cursor 的 OpenAI-compatible / Custom API 配置里填写：

| 场景 | Cursor Base URL |
|------|-----------------|
| 普通线路 | `http://127.0.0.1:3060/v1` |
| 快速线路 | `http://127.0.0.1:3060/fast/v1` |
| 普通线路 + 默认 high 思考强度 | `http://127.0.0.1:3060/default/high/v1` |
| 快速线路 + 默认 xhigh 思考强度 | `http://127.0.0.1:3060/fast/xhigh/v1` |

Cursor 的 API Key 填 `.env` 里的 `OPENAI_API_KEY`。如果 Cursor 版本提供 Wire API 或 API 形态选项，可选择 Responses 或 Chat Completions；本代理两条路径都会转到上游 Chat Completions。

### 4. 验证连接

健康检查不需要鉴权：

```bash
curl -s http://127.0.0.1:3060/healthz
```

模型列表需要鉴权：

```bash
curl -s http://127.0.0.1:3060/v1/models \
  -H "Authorization: Bearer $OPENAI_API_KEY"
```

Responses 线路最小测试：

```bash
curl -s http://127.0.0.1:3060/v1/responses \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-5.4","input":"hello"}'
```

Chat Completions 线路最小测试：

```bash
curl -s http://127.0.0.1:3060/v1/chat/completions \
  -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-5.4","messages":[{"role":"user","content":"hello"}]}'
```

### 5. 开启诊断（可选）

默认日志只记录脱敏请求摘要和 usage 统计，不记录 prompt、工具输出、metadata 值、图片 data URL 或 API key。排查 Cursor 兼容或流式问题时，可以临时启用私有 trace：

```bash
TRACE_DIR=./trace-dumps
TRACE_PAYLOAD_MODE=summary
```

`summary` 模式只写摘要、长度、计数和敏感头 hash；`full` 模式会保存完整 payload，可能包含提示词、代码、工具输出和上游返回内容，只建议本机短时间使用。

### 环境变量（`.env`）

| 变量 | 说明 |
|------|------|
| `PORT` | 本服务监听端口，默认 `3060` |
| `OPENAI_BASE_URL` | 上游 OpenAI 兼容根地址（与 Sub2API 文档中的服务地址一致，**不要**带路径后缀如 `/v1`） |
| `UPSTREAM_BASE_URL` | 与 `OPENAI_BASE_URL` 二选一，后者优先 |
| `OPENAI_API_KEY` | 必填；客户端访问本代理时必须携带与该值完全一致的 Bearer token，代理校验通过后会将其转发到上游 |
| `DEFAULT_MODEL` | 默认模型名称；请求未显式传入 `model` 时使用，默认 `gpt-5.4` |
| `STATE_TTL_SECONDS` | 内存中对话状态保留时间，默认 `86400` |
| `STATE_MAX_RECORDS` | 内存状态最多保留的 response 记录数，默认 `500` |
| `STATE_MAX_BYTES` | 内存状态估算总字节上限，默认 `67108864`（64MB） |
| `STATE_MAX_RECORD_BYTES` | 单条 response history 估算字节上限，默认 `4194304`（4MB） |
| `BODY_LIMIT_MB` | 单个请求体大小上限，默认 `20` |
| `UPSTREAM_HEADER_TIMEOUT_MS` | 等待上游响应头的超时时间，默认 `60000` |
| `UPSTREAM_IDLE_TIMEOUT_MS` | 流式上游相邻 chunk 最大空闲时间，默认 `120000` |
| `UPSTREAM_NON_STREAM_TIMEOUT_MS` | 非流式上游响应体读取超时时间，默认 `600000` |
| `UPSTREAM_USER_AGENT` | 转发到上游时携带的 `User-Agent`，未设置时使用内置默认值 |
| `MODEL_LIST` | `GET /v1/models` 返回的静态模型 ID 列表，逗号分隔；未设置时只返回 `DEFAULT_MODEL` |
| `LOG_LEVEL` | 日志级别，默认 `info`；请求体、上游 payload、图片 data URL 与密钥类字段只记录脱敏摘要 |
| `TRACE_DIR` | 私有 trace dump 目录；未设置时关闭。启用后目录权限为 `0700`，文件权限为 `0600` |
| `TRACE_PAYLOAD_MODE` | trace 载荷模式，`summary` 或 `full`，默认 `summary`。`full` 会写入 prompt、代码和工具输出，仅用于本机私有调试 |
| `TRACE_MAX_BYTES` | 单个 trace payload 字段最大保留字节数，默认 `1048576` |
| `TRACE_MAX_STREAM_EVENTS` | 单个流式请求最多记录的 stream 事件摘要数，默认 `100` |

## Cursor 侧配置思路

将 Cursor 的 OpenAI 兼容 **Base URL** 设为本服务地址：

- 普通线路使用带 `/v1` 的地址，例如 `http://127.0.0.1:3060/v1`
- 快速线路使用带 `/fast/v1` 的地址，例如 `http://127.0.0.1:3060/fast/v1`
- **组合前缀**（在 Base URL 中一次性选定线路与默认思考强度）：`http://127.0.0.1:3060/fast/high/v1` 或 `http://127.0.0.1:3060/default/xhigh/v1`。第一段为 `fast` 时等同快速线路（强制 `service_tier: "priority"`）；`default` 与 `normal` 等同普通线路（不强制 priority）。第二段为路径默认 `reasoning_effort`，取值为 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`。若请求体里已包含 `reasoning` / `reasoning_effort`，则以请求体为准。

并在 Cursor 的 **API Key** 中填写与服务端 `.env` 里 `OPENAI_API_KEY` **完全一致** 的值。可直接理解为：**Cursor 侧填的是本服务的接口前缀，所以要写成带对应路径前缀的地址；上游 `OPENAI_BASE_URL` / `UPSTREAM_BASE_URL` 则仍然不要带 `/v1` 或 `/fast/v1`。**

如果 Cursor 未填写 API Key、填写的不是 `Bearer` 令牌，或其值与服务端 `OPENAI_API_KEY` 不一致，本服务会直接返回 `401`，不会再使用服务端密钥代为放行。

如果你的服务部署在公网，这一改动的目的就是把 `OPENAI_API_KEY` 变成代理的共享访问令牌：只有知道并携带该 Bearer token 的客户端，才能通过本代理继续消耗上游额度。

若配置项中有 **Wire API / API 形态** 等选项，可按需选择 **Responses** 或 **Chat Completions**（含 `/v1`、`/fast/v1` 与 `/{tier}/{effort}/v1` 等形式）；本服务在 `/healthz` 中仍会报告 `wire_api: "responses"`，表示对 Responses 线路的适配能力。

若请求未显式传入 `model`，本服务默认使用 **`gpt-5.4`**；若未显式传入思考强度，则默认使用 **`xhigh`**。若使用 `/fast/v1` 前缀访问，则本服务还会在转发到上游前强制写入 **`service_tier: "priority"`**。

推荐在 Cursor 中额外增加一个**自定义模型名称**，填写为 **`gpt 5.4`**（注：此处按展示名称书写，中间不加 `-`；实际默认模型 ID 仍为 `gpt-5.4`）。

具体 UI 名称以 Cursor 版本为准；核心是：**客户端无论打上述哪条路径，最终都由本服务对接上游 Chat Completions**。

可用下面的命令确认 Cursor 能看到模型列表；`MODEL_LIST` 只影响此发现接口，不会引入 OpenAI/Anthropic provider adapter：

```bash
curl -s http://127.0.0.1:3060/v1/models \
  -H "Authorization: Bearer $OPENAI_API_KEY"
```

### 诊断与故障排查

运行时会输出一条结构化 usage 日志，包含 route、wire API、HTTP 状态、耗时、token、cache/reasoning token、流式 chunk/byte 计数等字段。日志不会记录 prompt、messages、tool output、metadata 值、图片 data URL 或 API key。

若需要保留单次请求的转换链路，可设置：

```bash
TRACE_DIR=./trace-dumps
TRACE_PAYLOAD_MODE=summary
```

`summary` 模式只写摘要、长度、计数和敏感头 hash；`full` 模式会保存完整请求/响应 payload，可能包含用户提示词、代码、工具输出和上游内容，建议只在本机临时启用，排查完成后删除 trace 目录。

常见问题：

| 现象 | 排查方向 |
|------|----------|
| `401 missing_api_key` 或 `401 invalid_api_key` | Cursor API Key 必须与服务端 `OPENAI_API_KEY` 完全一致，并以 Bearer 形式发送 |
| `404 route_not_supported` | Cursor Base URL 要带 `/v1`、`/fast/v1` 或 `/{tier}/{effort}/v1`，不要把上游地址直接填进 Cursor |
| `504 upstream_timeout` | 上游响应头、非流式 body 或流式 chunk 超过超时配置；检查网关可用性并调大对应 `UPSTREAM_*_TIMEOUT_MS` |
| 流式返回 `response.failed` | 上游 SSE 出现非 JSON、错误事件、截断帧或长时间空闲；开启 `TRACE_DIR` 后查看失败事件摘要 |
| Cursor 看不到自定义模型 | 检查 `GET /v1/models` 是否 200，`MODEL_LIST` 是否包含期望模型 ID，以及 Cursor Base URL 是否指向本代理 |
| Cursor 仍走官方模型 | 确认 Cursor 的自定义 OpenAI-compatible provider 已启用，Base URL 指向本服务而不是官方地址 |

本项目保持 OpenAI-compatible HTTP 代理路线，不内置公网 tunnel，不接管系统代理/CA 证书，也不实现 Cursor 私有 MITM/gRPC 协议。

### 图片 MCP

若你在 Cursor 中为图片理解额外接入了图片 MCP（例如项目内的 `project-image-vision`），请特别注意：

- **可读取的图片来源**：仅限**本地路径的图片文件**（例如仓库里的截图、设计稿、示意图等）。
- **行为约束**：图片内容应通过图片 MCP 读取与理解，不应绕过 MCP 直接读图。
- **配置位置**：图片 MCP 的环境变量配置在 `.cursor/mcp.json`。

![图片 MCP 配置](./img/3.png)

#### 图片 MCP 环境变量（`.cursor/mcp.json`）

| 变量 | 说明 |
|------|------|
| `WORKSPACE_ROOT` | 工作区根目录，供图片 MCP 解析并限制可访问的项目内文件路径；通常填写 `${workspaceFolder}` |
| `OPENAI_BASE_URL` | 图片 MCP 调用的模型服务根地址 |
| `OPENAI_API_KEY` | 图片 MCP 调用的模型服务 API Key |
| `OPENAI_MODEL` | 图片 MCP 使用的模型名称 |
| `OPENAI_PROMPT` | 图片 MCP 发给模型的默认提示词 |
| `MAX_IMAGE_BYTES` | 图片 MCP 允许读取的单个图片最大字节数，默认 `10485760`（10MB） |

若以上变量缺失、填写错误，或图片 MCP 服务未正常启动，则图片读取流程会失败；即使配置正确，也仍然**只支持项目内真实图片文件**，不支持直接粘贴到对话框中的图片。图片路径会通过 `realpath` 校验，符号链接跳出 `WORKSPACE_ROOT`、超过大小上限、扩展名与文件头不匹配或 MIME 不受支持都会被拒绝。

### 配置截图

下图分别对应 Cursor 官方站点中的使用记录页面，以及 Cursor IDE 中接入本服务后的实际使用界面，可作为配置位置与接入效果的参考。

**图 1：Cursor 站点记录**

![Cursor 站点记录](./img/1.png)

**图 2：Cursor IDE 使用**

![Cursor IDE 使用](./img/2.png)

## 暴露的 HTTP 接口

- `GET /healthz` — 健康检查，只返回服务健康与 wire API 信息，不暴露上游地址
- `GET /v1/models` / `GET /models` — 返回本地静态模型列表，需要与 POST 路径相同的 Bearer 鉴权
- `POST /v1/responses` — 将 Responses 请求翻译为上游 Chat Completions 并返回 Responses 形态结果（含流式子集）
- `POST /v1/chat/completions` — 对部分 Chat Completions 请求做兼容处理后转发上游（便于调试或混合客户端）
- `POST /fast/v1/responses` — 与 `/v1/responses` 相同，但会在转发前强制设置 `service_tier: "priority"`
- `POST /fast/v1/chat/completions` — 与 `/v1/chat/completions` 相同，但会在转发前强制设置 `service_tier: "priority"`
- `POST /{fast|default|normal}/<reasoning_effort>/v1/responses` — 行为同 `/v1` 或 `/fast/v1`（由第一段决定），并以路径中的 `<reasoning_effort>` 作为未在请求体中指定时的默认思考强度
- `POST /{fast|default|normal}/<reasoning_effort>/v1/chat/completions` — 同上，针对 Chat Completions 入站

其它路径会返回 `404` 说明。

## 使用 PM2 常驻（单实例）

`previous_response_id` 等状态在内存中维护，因此示例配置使用 **fork 模式、单进程**，避免多实例导致上下文不一致。单进程内存状态带 TTL、LRU 与容量上限；如果需要多实例或长期共享上下文，应改用外部状态存储。

```bash
npm install
cp .env.example .env
npm run build
npm run pm2:start
npm run pm2:save
```

在目标机器上首次设置开机自启：

```bash
npx pm2 startup
```

按终端提示执行其生成的命令（通常需 `sudo`）。之后进程列表有变更时继续使用 `npm run pm2:save`。

代码或环境变更后：

```bash
npm run build
npm run pm2:restart
npm run pm2:save
```

常用命令：`npm run pm2:status`、`npm run pm2:logs`、`npm run pm2:stop`、`npm run pm2:delete`。

## 能力范围

**已支持（子集）**

- 文本输入
- 图文混合的用户消息
- `instructions`
- 通过进程内存储重放实现的 `previous_response_id`
- `text.format` 中的 `json_object` 与 `json_schema`
- 函数工具与自定义工具
- 非流式与流式 SSE 的部分场景

**不支持**

- Responses 内置工具，例如 `web_search`、`file_search`、`computer_use`、`code_interpreter`、`mcp`
- `conversation`、`prompt`、`include`、`background`、`max_tool_calls` 等
- 音频/文件等多模态（非本文本/图片子集）

## ngrok 配合使用说明

本项目不内置公网 tunnel，也不会自动启动 ngrok。若 Cursor 所在环境无法直接访问你的本机或内网地址，可以手动用 ngrok 将本服务暴露为 HTTPS 地址。

### 1. 启动本服务

先确保本服务在本机运行，例如默认监听 `3060`：

```bash
npm install
npm run build
npm run start
```

本地确认：

```bash
curl -s http://127.0.0.1:3060/healthz
```

### 2. 配置 ngrok

安装 ngrok 后，先把账号 authtoken 写入本机配置：

```bash
ngrok config add-authtoken <你的_ngrok_authtoken>
```

启动临时公网 HTTPS 地址：

```bash
ngrok http 3060
```

如果你有固定 ngrok 域名或自定义域名，可以使用 `--url`：

```bash
ngrok http --url your-domain.ngrok.app 3060
```

ngrok 启动后会显示类似 `https://xxxx.ngrok-free.app` 的公网地址。

### 3. 在 Cursor 中填写 Base URL

假设 ngrok 公网地址为：

```text
https://xxxx.ngrok-free.app
```

则 Cursor 侧按需要填写：

| 场景 | Cursor Base URL |
|------|-----------------|
| 普通线路 | `https://xxxx.ngrok-free.app/v1` |
| 快速线路 | `https://xxxx.ngrok-free.app/fast/v1` |
| 普通线路 + 默认 high 思考强度 | `https://xxxx.ngrok-free.app/default/high/v1` |
| 快速线路 + 默认 xhigh 思考强度 | `https://xxxx.ngrok-free.app/fast/xhigh/v1` |

Cursor 的 API Key 仍然填写服务端 `.env` 里的 `OPENAI_API_KEY`。

### 4. 验证 ngrok 链路

在另一台机器或直接通过公网地址验证：

```bash
curl -s https://xxxx.ngrok-free.app/v1/models \
  -H "Authorization: Bearer $OPENAI_API_KEY"
```

如果返回 `401`，说明 Cursor/API Key 与服务端 `.env` 不一致；如果返回 `404`，优先检查 Cursor Base URL 是否漏了 `/v1`、`/fast/v1` 或组合前缀。

### 5. 安全注意

- 通过 ngrok 暴露后，任何知道公网地址的人都能访问本代理入口；必须使用足够强的 `OPENAI_API_KEY`。
- 不要把 `TRACE_PAYLOAD_MODE=full` 和公网暴露长期同时开启；full trace 可能保存提示词、代码和工具输出。
- ngrok 只负责转发公网 HTTPS 流量到本地服务；本项目仍然只做 OpenAI-compatible HTTP 代理，不接管系统代理、CA 证书或 Cursor 私有 gRPC 协议。

## 变更记录

### Unreleased（当前分支）

- 新增 `GET /v1/models` 与 `GET /models`，按 `MODEL_LIST` 返回静态模型列表，并复用 Bearer 鉴权。
- 新增结构化 usage 日志，记录 route、wire API、HTTP 状态、耗时、token、cache/reasoning token、流式 chunk/byte 计数等摘要。
- 新增私有 trace dump：`TRACE_DIR`、`TRACE_PAYLOAD_MODE`、`TRACE_MAX_BYTES`、`TRACE_MAX_STREAM_EVENTS`；默认 summary 模式不写 prompt/API key。
- 加固生产安全：默认 `LOG_LEVEL=info`，请求体和上游 payload 只记录脱敏摘要；健康检查不再暴露上游地址。
- 增加上游响应头、非流式响应体和流式空闲超时；客户端断开时取消上游请求。
- 为内存状态存储增加 TTL、LRU、最大记录数、总字节数和单记录字节数限制。
- 增强流式 SSE 解析，非 JSON、错误事件、截断帧和空闲超时会返回 `response.failed` 并结束流。
- 加固图片 MCP：限制真实路径必须位于 `WORKSPACE_ROOT` 内，拒绝跳出工作区的符号链接，增加文件大小和真实 MIME 检查。
- README 增加最新使用说明、Cursor 配置验证、故障排查、ngrok 配合使用说明和 trace 安全说明。

## 免责声明

使用第三方网关或中转可能涉及各服务商的用户协议与合规要求，请自行评估风险；本仓库仅提供技术桥接实现，不对上游服务可用性或账号状态负责。

## 许可

本项目采用 **GNU Affero General Public License v3.0**（**AGPL-3.0**）授权，完整条文见仓库根目录 [`LICENSE`](./LICENSE)。概要说明见 [GNU AGPL-3.0 官方页面](https://www.gnu.org/licenses/agpl-3.0.html)。
