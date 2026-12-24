# M3-B0 · OpenCode Runtime 接口选型与控制能力 Spike

> **结论：38/38 检查通过。** OpenCode **v2.6.7** 的 `opencode serve` v2 API 已完整覆盖 DSH 长期运行 Agent Loop 所需的 Session、结构化事件、流式增量、原生工具与权限审批、中断、Steer、外部工具（MCP）、提问表单、跨重启恢复与独立销毁能力。**推荐主接入方式为 `opencode serve` v2 HTTP API + SSE `/api/event`；ACP 作为备选；`@opencode/sdk` 不作为第一版接入方式；CLI `run --format json` 仅保留为 M3-A 兼容后备。** Runtime 启动粒度建议 **方案 A：每个 DSH Session 一个 OpenCode Runtime（私有 `serve` 进程）**。
> 日期：2026-12-24；环境：Windows / DSH 自带 Node v24.22.3 / DSH 0.3.0-rc.5 / OpenCode v2.6.7；证据：`dsh-agent-runtime-dock/experiments/m3-b0/logs/m3b0-report.{txt,json}`、`openapi-raw.json`、`openapi-operations.json`。

---

## 1. 接口选型：SDK / Server API / ACP 的实际关系

### 1.1 先澄清一个关键前提

官方 v2 文档（`https://opencode.ai/docs/build/sdk.md`、`/build/client.md`、`/build/api`）与本机 v2.6.7 实测共同确认：

| 名称 | 实际定位 | 与 Server API 的关系 | 是否适合 DSH 第一版 Driver |
|---|---|---|---|
| **`opencode serve` v2 API** | 长生命周期 HTTP 服务 + Web UI；暴露 OpenAPI 3.1（**214 个 operation**）与 `GET /api/event` SSE | **唯一协议事实来源** | **推荐（主方案）** |
| **`@opencode/client`** | 由同一 OpenAPI 契约生成的类型安全 JS/TS HTTP 客户端 | 只是 Server API 的客户端封装，无独立协议 | 可选（若引入 npm 依赖）；Driver 用原生 `fetch` 即可直连同一契约 |
| **`@opencode/sdk`** | 嵌入式宿主：`OpenCode.create()` 在同一进程内组装 Server 路由，不开 HTTP listener | 复用同一服务端路由与事件契约，但**进程内运行** | **不推荐第一版**：需要把 OpenCode 嵌入 DSH 进程（Bun/Effect 生态），与 M3-A 已验证的「独立 Runtime 子进程 + 版本门禁 + 崩溃隔离」边界冲突 |
| **`opencode acp`** | ACP v1 JSON-RPC over stdin/stdout；内部自动启动私有 server，不开放网络端口 | 独立标准化协议层，底层仍使用私有 OpenCode server | **备选**：能力覆盖较好，但中断/取消方法名与官方文档有差异，且路径/配置隔离依赖私有 server |
| **`opencode run --format json`** | 单次 CLI 执行 + NDJSON 事件 | 非长生命周期控制面 | **兼容后备**（M3-A 成果保留，不作长期 Driver 主协议） |

因此 **SDK 与 Server API 不是两套独立协议**：v2 中 SDK 是「进程式 Server API」，`@opencode/client` 是「网络式 Server API 客户端」，ACP 是「标准化代理协议」。DSH 的 `External Agent Facade` 才是统一边界，不强制所有 Driver 走 ACP。

### 1.2 选型结论与理由

1. **主方案选 Server API**：本机实测 214 个 operation、约 100 种结构事件，覆盖能力清单全部必选项；HTTPS/本地 Basic 认证、SSE 事件流、请求/响应均为结构化 JSON，不解析终端文本；支持私有进程 + 端口绑定 `127.0.0.1` + 独立 DB/配置/缓存/状态目录。
2. **ACP 作备选**：`initialize` 返回 `agentCapabilities.loadSession=true`、`sessionCapabilities.{load,resume,fork,list,close,delete}`、`mcpCapabilities.http=true`、`promptCapabilities.image=true`、`_meta.steering.supported=true`；`session/new` 返回当前 DSH 模型 `dsh-deepseek-official/deepseek-flash`；`session/prompt` 输出 `agent_message_chunk`；`session/load` 可重放历史。但 v2.6.7 中 `session/cancel` 返回 `-32601 Method not found`，必须用 `$/cancel_request` (`params:{requestId}`) 才能取消；ACP 的提问/权限依赖客户端实现 `elicitation.form` 与权限回调，且无独立 HTTP 端口，调试与多会话控制不如 Server API 直接。
3. **SDK 不选**：`OpenCode.create()` 会在 DSH 进程内托管 OpenCode 路由与 fibers，破坏 M3-A 已建立的「版本门控 + 子进程隔离 + 崩溃不影响 DSH + 临时目录清理」边界；且需要把 Bun/Effect 生态依赖引入 DSH Node 宿主。待 DSH 与 OpenCode 的进程模型明确后再评估。

---

## 2. 能力验证矩阵（全部基于 v2.6.7 实机）

| 能力 | 结论 | 实测证据（接口 / 事件 / 检查） |
|---|---|---|
| 创建原生 Session | **通过** | `POST /api/session` → `ses_...`；`session.created`；检查 `s2.session-created` |
| 指定已有 Session 恢复 | **通过** | Server 进程重启后复用同一 `tempDir`（持久化 DB），`GET /api/session/{id}` 200、历史消息保留、继续 `prompt` 返回 `M3B0_LIVE_OK`；检查 `s6.session-resume-after-server-restart`；ACP `session/load` 亦通过 |
| 持续订阅结构化事件 | **通过** | `GET /api/event` SSE，`data: {"id","type","data","location"}` + `: heartbeat`，首事件 `server.connected`；`s2.structured-events` 观测 12+ 种事件 |
| 流式文本增量 | **通过** | `session.text.delta` 3 条拼接为 `M3B0_LIVE_OK`；`session.text.started/ended`；`/api/session/{id}/message` 可重建完整文本；检查 `s2.streaming-text-deltas`/`s2.message-history` |
| 工具调用事件 | **通过** | `session.tool.input.started/ended`、`session.tool.called`、`session.tool.progress`、`session.tool.success`、`session.tool.failed`（schema）；实测 `shell` 工具执行 `echo M3B0_TOOL_RAN` 并返回 `M3B0_TOOL_RAN`；检查 `s3.tool-call-events` |
| 中断当前执行 | **通过** | `POST /api/session/{id}/interrupt` → `{"interrupted":true}` + `session.execution.interrupted` (`reason:'user'`)，`/api/session/active` 清空；检查 `s4.*`；ACP `$/cancel_request` → `stopReason:'cancelled'` |
| 向运行中 Agent 追加输入 | **通过** | `POST /api/session/{id}/prompt` + `delivery:'steer'`（另有 `queue`），`session.inbox.delivered` 计入 2 次，并在后续 mock 模型上下文中看到 steer 文本；检查 `s5.*` |
| 注册外部工具 | **通过** | `PUT /api/experimental/mcp/dsh` 注册本地 MCP HTTP 服务，`GET /api/mcp` 可见；模型调用 `dsh_ping` 后本地 MCP 收到 `tools/call` 并返回 `M3B0_HOST_TOOL_OK`；另有 `POST /api/experimental/client-mcp/token` 返回 WebSocket 接入 ticket（60s 有效）；检查 `s7.*` |
| 权限审批 | **通过** | `PATCH /api/session/{id}` 下发 `Permission.Ruleset` → `permission.asked` SSE + `GET /api/permission/request` + `GET /api/session/{id}/permission`；`POST /api/session/{id}/permission/{requestID}/reply` (`decision:'once'|'always'|'reject'`) → `permission.replied` → 工具执行；检查 `s3.permission-*` |
| 用户提问 | **通过（API 通道）** | `POST /api/session/{id}/form`、`GET /api/form`、`POST /api/session/{id}/form/{formID}/reply`、`form.created/form.replied` 事件；检查 `s8.*`。ACP 侧支持 `elicitation.form` 客户端能力声明。**仍需 M3-B3 确认模型主动触发 question 工具时的端到端映射** |
| Runtime 独立销毁 | **通过** | 停止私有 `serve` 进程后临时目录完全删除、无残留 `opencode.exe`；检查 `s10.*`、ACP `s11.acp-exit-cleans-tempdir` |
| 独立 DB / 配置 / 缓存 | **通过** | 继续使用 M2 `openCodeModelAdapter`：`OPENCODE_CONFIG`、`OPENCODE_CONFIG_CONTENT`、`OPENCODE_CONFIG_DIR`、`OPENCODE_DB`、`XDG_CONFIG/DATA/CACHE/STATE_HOME` 全部落在 Launcher 临时目录，`OPENCODE_DISABLE_MODELS_FETCH=1`、`OPENCODE_DISABLE_AUTOUPDATE=1`；密钥仅 `DSH_RUNTIME_MODEL_KEY` env，`/api/info` 与 `server.connected` 确认连接的是私有 server；检查 `s1.*` |
| 多 Session 并发隔离 | **通过（同 Server）** | 同一 Server 并行执行两个 Session：事件 `data.sessionID` 零错投、文本与消息历史零交叉；`PATCH /api/session/{id}/permissions` 与 `POST /api/session/{id}/model` 为 Session 级；检查 `s9.*`。**注意：provider/model 配置与凭证是 Location/全局级，见 §3** |

补充能力：`GET /api/experimental/session/{id}/log?after=<seq>&follow=true` 可读取可重放的事件日志（`log.synced` 带 `seq`），用于 SSE 断线补偿与 canonical 事件去重；检查 `s2.durable-event-replay`。

---

## 3. Runtime 启动粒度决策（方案 A / B / C）

| 方案 | 实测观察 | 结论 |
|---|---|---|
| **A：每 DSH Session 一个私有 OpenCode Runtime** | 每个进程独立 `OPENCODE_CONFIG*` / `OPENCODE_DB` / `XDG_*` / 临时目录；模型 endpoint、凭证、权限策略天然隔离；销毁一个进程不影响其他 Session | **推荐第一版默认**。生命周期与 DSH Session 基本一致，最符合 M3-A 的工程约束「Session 级 Runtime 绑定不自动覆盖」 |
| **B：每 DSH Profile 一个 Runtime** | 单 Server 内多 Session 并发事件不串扰（s9 全部通过）；`permissions`、`model` 存在 Session 级 API；但 `GET /api/config` 的 provider/model/baseURL 与 `OPENCODE_CONFIG_CONTENT` 是 **Location/进程级**，同一 Server 内不同 DSH Session 无法各自使用不同 DSH 模型配置或凭证 | **可作为后续优化**，但仅适用于同一 Profile 内共享同一模型配置的 Session；必须验证工具权限与 MCP 配置的 Session 级覆盖边界 |
| **C：全局共享 Server** | 与 B 相同，但跨 Profile/跨用户共享配置、凭证与生命周期，耦合更高 | **不采用** |

**决策：M3-B1/B2 先实现方案 A。** 每个 DSH Session 启动一个 `opencode serve --hostname 127.0.0.1 --port <ephemeral>` 私有进程（由 M2 Adapter 生成隔离 env），Link 记录 `nativeSessionId` + 进程/端口关联；跨进程恢复时在同一隔离目录重启私有 Server 并 `GET /api/session/{nativeSessionId}`。实测数据已证明 A 的实现复杂度低于在 B 上做配置与凭证隔离。

---

## 4. Driver 实现可直接使用的协议速查（v2.6.7）

1. **启动与认证**：`opencode serve --hostname 127.0.0.1 --port <freePort>`；stdout 输出 `server password <43字符随机串>`；客户端使用 HTTP Basic `Authorization: Basic base64('opencode:' + password)`（由 `OPENCODE_PASSWORD` 驱动的官方 `opencode api` 亦使用此头）。无认证请求返回 401 `UnauthorizedError`。密码只留在 Driver 内存，不落盘/不进日志。
2. **会话生命周期**：`POST /api/session` (`{title, agent?, model?, permissions?, metadata?, location?}`) → `POST /api/session/{sid}/prompt` (`{text, delivery:'steer'|'queue', resume?:false, files?}`) → `POST /api/session/{sid}/interrupt` → `GET /api/session/{sid}/message` / `GET /api/experimental/session/{sid}/log`。
3. **事件流**：`GET /api/event?types=...` SSE；每条 `data:` 为 `{id, type, data, location?, created?}`；驱动 Driver 核心映射的主要事件：`session.created`、`session.inbox.enqueued/delivered`、`session.execution.started/succeeded/failed/interrupted`、`session.step.started/ended/failed`、`session.text.started/delta/ended`、`session.reasoning.*`、`session.tool.input.*`、`session.tool.called/success/failed/progress`、`permission.asked/replied`、`form.created/replied/cancelled`、`session.model.selected`。
4. **注意**：OpenAPI 事件枚举列有 `session.idle`，但 v2.6.7 运行时**不发出**该事件；应以 `session.execution.succeeded` / `session.execution.interrupted` 加 `/api/session/active` 判断完成。
5. **权限规则顺序**：`Permission.Ruleset` 为 `{action, resource, effect:'allow'|'deny'|'ask'}` 数组，**后匹配规则覆盖先匹配规则**（实测 `[{action:'*',resource:'*',effect:'allow'},{action:'shell',resource:'*',effect:'ask'}]` 才会触发 `permission.asked`；反序不会）。v2.6.7 内置 shell 工具名为 `shell`（不是 `bash`），`permission.asked.data.action` 为 `shell`，`resources` 为命令字符串，`source` 含 `messageID` 与原生 `id`（可作为 `callId` 关联键）。
6. **外部工具（Host Tool Bridge）**：两条已验证通道——(a) `PUT /api/experimental/mcp/{server}` 注册本地 HTTP MCP server（Streamable HTTP，`initialize`/`tools/list`/`tools/call`）；(b) `POST /api/experimental/client-mcp/token?name=dsh`（header `x-opencode-ticket: 1`）→ ticket，再 `GET /api/experimental/client-mcp?name=dsh&ticket=...` 由 DSH 侧反向接入。建议 M3-B3 优先评估 (b) 以避免额外 HTTP 端口与进程。
7. **ACP 差异（v2.6.7）**：`session/cancel` 未实现（`-32601`）；取消运行中 prompt 必须发 `$/cancel_request` JSON-RPC 通知，`params:{requestId:<prompt id>}`；`session/load` 会重放历史，`session/resume`/`session/fork` 不重放；`opencode acp` 需要 `stdin:'pipe'`（与 CLI `run` 的 `stdin:'ignore'` 相反）。
8. **其他实测注意**：`GET /api/model` 在 `OPENCODE_DISABLE_MODELS_FETCH=1` 下返回空数组，但模型实际可用且 `POST /api/session/{id}/model` 返回 204；`session.prompt` 的 `delivery` 默认为 `steer`，显式传 `queue` 可排队到当前工作结束后；`session.execution.interrupted` 的 `reason` 可能为 `user|shutdown|superseded|inactivity`。

---

## 5. 验证数字与日志

| 验证 | 结果 | 路径 |
|---|---|---|
| M3-B0 Spike 实机检查 | **PASS 38/38** | `experiments/m3-b0/logs/m3b0-report.{txt,json}`、`run-stdout.txt` |
| OpenAPI 契约快照 | 214 operations / 589 KB | `experiments/m3-b0/logs/openapi-raw.json`、`openapi-operations.json` |
| 完整自动化测试（M1/M2/M3-A 回归） | **73 pass / 0 fail** | `experiments/logs/m3b0-full-tests.log` |
| M1/M2 独立 Profile 回归 | **M1-A 140/140、M2 真实环境 14/14、M2 独立 Profile 17/17、M1-D 26/26** | `experiments/logs/run-m3b0-*.txt` |

实验代码：`experiments/m3-b0/harness.mjs`（mock LLM、MCP bridge、isolated server、ACP 探针）与 `experiments/m3-b0/run.mjs`。所有测试使用假凭证 `sk-m3b0-...`，未触碰生产 `~/.dsh/profiles/desktop`，未使用真实 API Key，报告/日志无密钥。

## 6. 仍未验证 / 下一步（M3-B1 起）

1. **模型配置 Handoff 在 Server 模式下的真实 DeepSeek 冒烟**：本 Spike 用本地 Anthropic-compatible mock 验证 DSH 模型/endpoint/凭证透传；M3-B1 应以 M3-A 相同方式做一次真实 DeepSeek Server 请求（不落盘凭证）。
2. **Host Tool Bridge 端到端**：client-mcp WebSocket 通道 vs 本地 HTTP MCP 的选型、工具快照/revision、`ctx.tools.execute` 结果规格化与取消传播尚未与 DSH 宿主对接。
3. **模型主动提问**：OpenCode `question` 工具 → `form.created` / `elicitation/create` → `ctx.userQuestions.ask` 的完整映射需 M3-B3 验证。
4. **跨 Session/跨 Profile 的模型与凭证隔离**：方案 A 天然隔离；若未来启用方案 B，需解决 Location 级 provider/model 配置共享问题。
5. **Driver 本体**：External Agent Facade、canonical 事件落盘/投影、`DriverSessionLink`、中断/审批/提问桥接、崩溃隔离与版本门禁（`testedVersions:['2.6.7']`）按 M3-B1→B3 实现。
6. **`@opencode/sdk` 嵌入模式**：未做实机安装，仅依据官方文档与架构边界判定不用于第一版。

参考官方文档：[SDK overview](https://opencode.ai/docs/build/sdk.md) · [Client](https://opencode.ai/docs/build/client.md) · [ACP](https://opencode.ai/docs/cli/acp.md)