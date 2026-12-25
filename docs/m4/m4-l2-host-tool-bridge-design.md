# M4-L2.1 · Claude Host Tool Bridge 架构审查与设计

> **状态：已完成并验收 PASS（P1–P4 实施 + P5 最终验收，2026-12-25，H01–H21 全部通过；全量 234/234；真实 `host_ping` smoke 单次调用功能 PASS）。** 能力声明已按授权更新为 `tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`tools.additionalContexts: false`，`compatLevel: 'L1'`。本文件保留为架构审查、接口契约与分阶段实施依据；最终验收见 [`m4-l2-host-tool-acceptance-report.md`](./m4-l2-host-tool-acceptance-report.md)、真实 smoke 见 [`m4-l2-host-tool-smoke-report.md`](./m4-l2-host-tool-smoke-report.md)。
> 日期：2026-12-25。审查基线：`main` @ `a1fc063`（M4-L1 已验收 PASS，4 个 L1 commit 已通过 `release/m4-l1-claude-driver` 独立推送）；P1 提交：`ce31d1e`。
> 运行基线：DSH **0.3.0-rc.5**；`@anthropic-ai/claude-agent-sdk@0.3.358`（内嵌 Claude Code `2.1.358`）；其依赖 `@modelcontextprotocol/sdk@1.32.3`、`zod@4.6.7`（已安装）。
> 范围：**只设计 L2.1（C08 Host Tool Bridge）**；L2.2 Model Binding、L2.3 Cross-process Native Session Resume、Question Bridge、Image/File、原生 hooks/MCP/plugins、steer/inject 均不在本轮范围。

## 0. 结论摘要

1. **推荐方案：每个 DSH turn 创建一个 SDK 官方 in-process MCP Server（`createSdkMcpServer`），以该 turn 开始时 `ctx.tools.getAll(facade)` 的不可变快照为工具目录，通过 `query({ options: { mcpServers: { dsh: serverConfig }, allowedTools: [...] } })` 传给 Claude；工具 handler 只调用 `ctx.tools.execute({ calls, signal, agent: facade, maxParallelToolCalls: 1 })`，再把 `ToolExecutionResult` 投影为 MCP `CallToolResult`（v1 text-only）。** 这与 L1 的“每 DSH turn 一次 `query()`”完全同构，避免 OpenCode 的 HTTP MCP / 重连 / 跨 turn 会话快照锁定复杂度。
2. **SDK 0.3.358 证据**：`createSdkMcpServer` / `SdkMcpToolDefinition` / `McpSdkServerConfigWithInstance` 均在官方类型中（`sdk.d.ts:730, 1484-1509, 6606-6613`）；`query()` 接受 `mcpServers?: Record<string, McpServerConfig>`（`sdk.d.ts:2302`），SDK 运行时对 `type: 'sdk' && instance` 的条目建立进程内 `McpServer` 连接并通过 `mcp_message` 控制请求服务 CLI（`sdk.mjs:271-272` `connectSdkMcpServer` / `handleMcpControlRequest`），不经过 HTTP/stdio 端口。
3. **关键约束（已实测）**：`createSdkMcpServer` 的 `inputSchema` **不接受原生 JSON Schema 对象**（实测抛 `inputSchema must be a Zod schema or raw shape, received an unrecognized object`；MCP SDK `server/mcp.js:915 getZodSchemaObject` 与 `zod-compat.js:79 normalizeObjectSchema` 为证）。但 SDK 0.3.358 的同包依赖 `zod@4.6.7` 提供 `z.fromJSONSchema()`；对 DSH `json-schema.ts` 支持的子集（`type/oneOf/properties/required/additionalProperties/items/enum/const` + annotations，`dsh-tools/src/json-schema.ts:267`）实测可转换并被 MCP `tools/list` 正确投影（详见 §2.3）。因此 **需要把 `zod` 从传递依赖提升为直接依赖（版本已在 lock 中，无需新增包）**；若审批不接受该依赖，备选方案是回退到 loopback HTTP MCP（§3.3）。
4. **审批边界**：`allowedTools` 精确列出本 turn 快照的 host wire names（`mcp__dsh__<raw>`），SDK 文档明确其“auto-allowed without prompting”（`sdk.d.ts:1903-1904`）；同时 `ClaudeApprovalBridge.canUseTool` 对**当前 turn 快照中精确匹配的 host wire name** 直接返回 `{ behavior: 'allow' }`，**不调用 `ApprovalService`**（防御性兜底：即使 SDK 版本变化导致 host MCP 工具仍触发 `canUseTool`，也不会双审批）。真正的唯一审批发生在 `ctx.tools.execute` 的 `tools/pre-execute → ask → ApprovalService.request`（`dsh-tools/src/pipeline.ts:568-609`）。
5. **调用身份**：`dshCallId = 'hostcall_' + randomUUID()` 由 Bridge 独立生成，作为 `ToolCallBlock.id` 传给 DSH；Claude 侧 `toolu_*` / `toolUseID`、MCP `requestId`、DSH 审批 `id` 均不互相冒充，不做 FIFO/名称配对；Host Tool 的 `callId` 关联局限在 §7/§10 明确记录。
6. **生命周期**：每个 turn 的 host tool turn 独立持有快照、MCP server instance、调度器、in-flight 记录与内部 abort controller；turn 结束/取消/dispose 时先 abort 信号并等待 DSH `ctx.tools.execute` 收敛（有界），再允许 `turn/end`；`tools/change` 不在 turn 内热切换，下一 turn 新建快照即可（安全边界刷新）。
7. **交付边界**：本文件只提交审查/设计文档并同步 M4 README 与实施计划入口；不修改 `src/`、`test/`、`package.json`，不进入实现，不 push。

---

## 1. 当前架构与代码证据

### 1.1 M4-L1 Claude Driver 现状

| 关注点 | 现状 | 代码证据 |
|---|---|---|
| 每 DSH Session 一个 runtime context | `ClaudeRuntimeContext` 持有 `dshSessionId`、`driverId`、`nativeSessionId`、`sdkClient`、`facade`、`projection`、`adapter`、`approvalBridge`、`context`（DSH loopCtx） | `dsh-agent-runtime-dock/src/drivers/claude/driver.mjs:30-105` |
| 每 DSH turn 一次 `sdk.query()` | `ClaudeSessionRuntime.send()` 创建 `AbortController`、`pendingTurn`，调用 `ctx.sdkClient.startQuery({ text, turn, abortController, sessionId/resume, canUseTool })` | `src/drivers/claude/session.mjs:209-300` |
| SDK 选项 | `cwd`、`permissionMode: 'default'`、`settingSources: []`、`includePartialMessages: true`、`abortController`、`canUseTool`、`model/effort/resume/sessionId/env/...`；**当前未传 `mcpServers`/`allowedTools`** | `src/drivers/claude/sdk-client.mjs:39-63`；`driver.mjs:145-152` |
| SDK 加载 | 懒加载官方包；`start()` 校验 `sdk.query` 后标记 started；`startQuery()` 调 `sdk.query({ prompt: singleUserPrompt(...), options })` 并保存 `record`（`query`, `options`, `abortController`, `inputAbort`, `interrupt`, `close`） | `sdk-client.mjs:11-13, 65-158` |
| 审批（L1 native tools） | `canUseTool` → `ClaudeApprovalBridge` → `PendingInteractionManager` → `ctx.approval.request({ agent: facade, toolName, callId, reason?, signal })`；仅 `allowed-once` 返回 `{ behavior:'allow', updatedInput }`，其余 deny；**当前没有 host tool 分支** | `approval-bridge.mjs:91-188`；`session.mjs:242` |
| 事件投影 | SDK `assistant.tool_use` → canonical `tool.started`（`callId='claude_'+toolUseID`, `origin:'native'`）；`user.tool_result` → `tool.completed`/`tool.failed`；未知消息 → `driver.raw`；只写 plugin records，不伪造 DSH `tool/call` | `event-adapter.mjs:184-236, 429-464` |
| 取消/超时 | turn 级 `abortController` 在 interrupt/cancel 时 `query.interrupt()` + `abortController.abort()` + `query.close()`；默认 turn 执行超时 120s；turn 关闭前 `settleAll` 结算 Claude 审批 | `session.mjs:15-18, 253-266, 302-407` |
| capabilities | `tools.hostBridge: 'none'`、`tools.nativeTools: true`、`parallelCalls: false`、`additionalContexts: false`、`permissions.callIdCorrelation: true`、`userQuestions: false`、`native.mcpServers: false`；`compatLevel: 'L1'` | `capabilities.mjs:17-89` |
| dispose | runtime.cancelForDispose → approvalBridge.dispose → sdkClient.close；driver 级 dispose 走完整 handle teardown | `driver.mjs:86-104, 271-277` |
| L1 文档承诺 | C08 Host Tool Bridge 未实现，`tools.hostBridge: 'none'`；不在 L1 暴露任何 DSH 工具，因此无绕过/双审批路径 | `docs/m4/m4-claude-driver-l1-report.md:21, 25, 72` |

### 1.2 DSH 0.3.0-rc.5 Host Tool 机制（源码证据）

> 以下 `@deepseek-ai/...` 指 DSH 0.3.0-rc.5 安装包源码（本机解析位置 `dsh-0.3.0-rc.5-asar/dsh/node_modules/@deepseek-ai/`）。

- **注册与发现**：`ToolsService`（`@deepseek-ai/dsh-tools/src/index.ts:113`）实现 `ToolRegistry`；`register(tool): disposer`（`:168`）；`get(name, scope?)`、`getAll(scope?)`（`:373-389`）；`ScopeKey` 是 Agent/对象身份；`getAll(facade)` 只返回该 scope 可见并应用 restrictions 的工具（`:305-321, 387-389`）。`tools/change` 是**全局无 scope 过滤**事件（`src/events.ts:64`）。
- **ToolDefinition**：`{ name, description, parameters: Record<string, unknown> /* JSON Schema object */, deferLoading? }`（`@deepseek-ai/dsh-llm/src/types.ts:517-531`）加 `output`、`execute(args, exec)`、`timeoutMs?`、`host?`、`isConcurrencySafe?(args)`、`present*`/`projectContent`/`finalizeContent`/`guidance`/`origin`（`dsh-tools/src/contracts.ts:57-173`）。参数 JSON Schema 是受限子集：`type/oneOf/properties/required/additionalProperties/items/enum/const` + `description/title/default/examples`，不支持 `not`/`if-then` 等（`src/json-schema.ts:267`；作者 DSL 编译入口 `src/schema.ts:450, 559`）。
- **统一执行入口**：`ctx.tools.execute(input: ToolBatchInput): Promise<ToolBatchResult>`（`dsh-tools/src/index.ts:556-576`）。`ToolBatchInput = { calls: readonly ToolCallBlock[]; signal: AbortSignal; maxParallelToolCalls?; agent?; toolStep?; log?: {turn, step} }`（`src/registry.ts:52-82`）；`ToolCallBlock = { type:'tool-call', id: ToolCallId, name, arguments: string /* raw JSON */ }`（`dsh-llm/src/types.ts:112-119`）；返回 `ToolBatchResult = { results: {callId, result: ToolExecutionResult}[], additionalContexts, concluded }`（`registry.ts:85-95`）。不传 `log` 时不写 DSH `tool/call`/`tool/result`（`registry.ts:72-81`；`batch.ts:59` 创建 `BatchSettlement`）。
- **流水线**（`dsh-tools/src/pipeline.ts`）：
  1. `prepare()` 快照参数、deep-freeze、解析可见 definition、`tools/pre-execute` waterfall（`:305-348`）；
  2. `PreToolDecision = allow | deny | cancel | ask`（`contracts.ts:481-485`）；`ask` 由 `serviceAsk()` 调 `approval.request({ agent, toolName, callId, reason?, displayReason?, signal: exec.signal })`（`pipeline.ts:568-609`）；`allowed-once` 放行，`rejected/cancelled/unavailable` 分别带 `APPROVAL_REJECTED/CANCELLED/UNAVAILABLE` 错误码；
  3. `checkGuards`（`index.ts:583-600`）→ `tools/execute` waterfall（timeout 包装等）→ `dispatchToolBody()` 调用 `tool.execute`（`pipeline.ts:378-407`）；body 必须观察/转发 `exec.signal` 并等 quiescence，DSH 不会放弃已开始 promise；
  4. `tools/post-execute` waterfall（accept/block）→ `tools/result` 观察者（冻结、失败 contained）（`pipeline.ts:535-554`）；
  5. 取消码：`TOOL_ABORTED='ABORTED'`（body 已调用）、`TOOL_ABORTED_BEFORE_DISPATCH='ABORTED_BEFORE_DISPATCH'`（`contracts.ts:370-373`）；取消优先于拒绝（`pipeline.ts:321-343`）。
- **结果形状**：`ToolExecutionSuccess = { isError:false, value: JsonValue, content: ContentBlock[], meta?, additionalContexts?, concludesTurn? }`；`ToolExecutionFailure = { isError:true, error:{ message, info?: {name, code, reason?} }, content: ContentBlock[], meta?, additionalContexts? }`（`contracts.ts:446-470`）。`ContentBlock` 含 `text/image/file/reasoning/tool-call/...`（`dsh-llm/src/types.ts:69-157`）；v1 只投影 `text`，非 text 必须显式错误（M3 契约决议）。
- **审批服务**：`ApprovalService.request(req)` 必须在打开的 DSH turn 内调用，否则抛错；写 `approval/asked {id, toolName, callId?, reason?}` 与 `approval/decided {id, outcome}`；outcome 闭集 `allowed-once | rejected | cancelled | unavailable`，`allowed-once` 是唯一 grant；`never` 策略直接 `rejected`；answerer 抛错/缺失归一为 `unavailable`；signal abort 返回 `cancelled`（`@deepseek-ai/dsh-user-approval/src/index.ts:243-262, 294-334`；`types.ts:32`）。
- **超时**：`ToolDefinition.timeoutMs` 由 `dsh-tool-call-timeout-policy` 作为 `tools/execute` wrapper 执行：到点 abort 派生 signal，等待工具收敛，然后把结果替换为 `isError:true`、`error.info.code='TOOL_TIMEOUT'`（`@deepseek-ai/dsh-tool-call-timeout-policy/src/index.ts:25, 41-47, 55-78`）。注意它位于审批之后（`prepare` 阶段先 `serviceAsk`，`dispatch` 才走 `tools/execute`），所以它不限制审批等待时间。
- **并发**：`ToolBatchInput.maxParallelToolCalls` 在某 batch 内调度；`isConcurrencySafe(args) === true` 才可并行，其余为 exclusive barrier（`contracts.ts:154`；`batch.ts:54-96, 117+`）。跨独立 `execute()` 调用的并发需要调用方自己按同一语义排队（M3 `HostToolScheduler` 已建立先例）。
- **OpenCode 参考实现**：`src/drivers/opencode/host-tool-{bridge,snapshot,scheduler,result}.mjs` 已验证“`getAll(facade)` 不可变快照 → raw DSH 名暴露 → 执行只经 `ctx.tools.execute(agent: facade)` → 独立 `dshCallId` → text-only 结果投影 → 安全边界刷新/调度/取消/清理”。其 HTTP MCP server / reconnect / generation 绑定是 OpenCode 传输限制的解，Claude L2.1 不需要照搬（见 §3.3）。

### 1.3 L2.1 要补的缺口

| 缺口 | 现状 | L2.1 需要 |
|---|---|---|
| 工具发现 | Claude 看不到 DSH Host Tool | turn 开始时 `ctx.tools.getAll(facade)` 快照 → SDK in-process MCP tools |
| 执行 | `ctx.tools.execute` 未接入 Claude | MCP handler 调 `ctx.tools.execute`，`agent: facade`，linked `signal`，不传 `log`/`toolStep` |
| 审批 | 仅 L1 native tools 走 `canUseTool`→DSH | Host Tool 不走第二层审批；只在 DSH pipeline 内审批 |
| 结果 | 无 | `ToolExecutionResult` → MCP `CallToolResult`，v1 text-only，非 text 显式错误 |
| 取消/超时 | L1 仅 SDK query 级 abort | 每个 host tool 请求的 signal 汇聚 turn abort + bridge lifetime + MCP `extra.signal`；等待 DSH quiescence 后才 `turn/end` |
| 并发/隔离 | 无 | per-turn/per-session 调度器与快照，不跨 Session 泄露 |
| 能力声明 | `hostBridge: 'none'` | 实现并测试通过后更新为真实能力（仍保持 `compatLevel: 'L1'` 直到 L2 其他门槛满足） |

---

## 2. SDK 能力及官方 API 证据

### 2.1 官方导出与类型

| API | 签名/说明 | 证据 |
|---|---|---|
| `createSdkMcpServer(options)` | 返回 `McpSdkServerConfigWithInstance`（`{ type:'sdk', name, instance, timeout? }`）；在同一进程运行自定义工具；工具调用受 MCP tool-call timeout 限制（`options.timeout` / `MCP_TOOL_TIMEOUT`，默认近于无界）；schema 无法转 JSON Schema 的工具被跳过并告警 `CLAUDE_SDK_MCP_TOOL_SCHEMA_UNCONVERTIBLE` | `sdk.d.ts:717-760, 1484-1509`；实现 `core.mjs:27`（`createSdkMcpServer` 构建 `new McpServer(...)`、`a.registerTool(...)`、返回 `{type:'sdk', name, instance}`） |
| `SdkMcpToolDefinition` | `{ name, description, inputSchema, annotations?, _meta?, handler: (args, extra) => Promise<CallToolResult> }`；类型注释“Supports both Zod 3 and Zod 4 schemas” | `sdk.d.ts:6606-6613` |
| `tool(name, description, inputSchema, handler, extras?)` | 辅助构造工具定义；`inputSchema` 类型为 `Schema extends AnyZodRawShape` | `sdk.d.ts:11939`；实现 `core.mjs:27`（仅做字段组装） |
| `query({ prompt, options })` 的 `mcpServers` | `Record<string, McpServerConfig>`；`McpSdkServerConfigWithInstance` 属于 `McpServerConfig` 联合；文档明确 “In-process servers (`createSdkMcpServer`) are not affected” by `mcpServersDelivery` | `sdk.d.ts:1484-1516, 2287-2305` |
| `allowedTools` | “List of tool names that are auto-allowed without prompting for permission. These tools will execute automatically without asking the user for approval. To restrict which tools are available, use the `tools` option instead.” | `sdk.d.ts:1903-1909` |
| `canUseTool` | “Called before each tool execution to determine if it should be allowed, denied, or prompt the user.” 返回 `PermissionResult`（allow/deny；`deny` 可带 `interrupt?`）；fail-closed | `sdk.d.ts:250-270, 2975-2990, 1911-1914` |
| `McpServerToolPolicy` | 每工具策略：`always_ask` 强制询问 host（即使 allow rule/allowedTools 覆盖）；`always_deny` 拒绝；`always_allow` 与 `org_max_permission` 在 sdk server 上被忽略；**“grant allows with allowedTools or canUseTool”** | `sdk.d.ts:1497-1501, 1601-1609` |
| `Query.setMcpServers` | 可在运行中替换/新增 MCP server（含 sdk instance），但 L2.1 每 turn 新 query，不需要 | `sdk.d.ts:3930-3962`；`sdk.mjs:270` |
| `Query.interrupt()` / `close()` | 现有 L1 使用；同进程 MCP 连接随 Query cleanup 关闭 | `sdk.d.ts:3551-3565, 3997`；`sdk.mjs:271-272` |

### 2.2 In-process MCP 的实际连接路径（0.3.358 运行时证据）

1. `query()` 构造时从 `options.mcpServers` 中拆出 `type === 'sdk' && instance` 的条目放入 `xH` Map，其余条目作为 process transport（`sdk.mjs:272` `xH=new Map; ... if(jn.type==="sdk"&&jn.instance)xH.set(Pt,jn); else E_[Pt]=jn`），随后 `new c_(..., xH, ...)`（`sdk.mjs:272`）；`Query` 构造函数对每个 sdk 条目调用 `connectSdkMcpServer(name, config)`（`sdk.mjs:271-272`）。
2. `connectSdkMcpServer` 创建内部 transport（`GF`）并调用 `config.instance.connect(transport)`；把 `{ transport, settings, connection }` 存入 `sdkMcpServers`（`sdk.mjs:271`）。`initialize` 请求携带 `sdkMcpServers: [names]` 与 `sdkMcpServerConfigs`（`sdk.mjs:272` `buildInitializeRequest` 的 `sdkMcpServers:t`）。
3. CLI 发来的 `mcp_message` 控制请求由 `handleMcpControlRequest` 转给对应 server transport（`sdk.mjs:272`）；`tools/list`、`tools/call` 均通过 JSON-RPC 在这条进程内控制通道上完成，**不监听端口、不需要 bearer token、不需要子进程**。
4. Query cleanup 时关闭所有 `sdkMcpServers` transport（`sdk.mjs:271` cleanup 循环 `transport.close()`），本进程 server instance 随 turn 丢弃。
5. `mcpServersDelivery` 默认 `'initialize'`（需要 Claude Code ≥2.1.326；内嵌 `2.1.358` 满足；若用户用旧 `pathToClaudeCodeExecutable` 会启动失败并给出明确错误）（`sdk.mjs:272, 264`；`sdk.d.ts:2303-2305`）。L1 生产路径不设置 `pathToClaudeCodeExecutable`（除非用户显式传）。

### 2.3 Schema 兼容性（实测证据与依赖决策）

**实测命令与结果**（在 `dsh-agent-runtime-dock` 的已安装依赖上执行，不涉及模型调用）：

- 直接把 JSON Schema 对象传给 `createSdkMcpServer` 的 `tools[].inputSchema`：
  - `inputSchema: { type:'object', properties:{ x:{type:'string'} } }` → **抛错**：`inputSchema must be a Zod schema or raw shape, received an unrecognized object`。
  - 根因：`createSdkMcpServer` 实现（`core.mjs:27`）将非 Zod raw shape 的值传给 `McpServer.registerTool`；MCP SDK `_createRegisteredTool` 调 `getZodSchemaObject`（`@modelcontextprotocol/sdk/dist/esm/server/mcp.js:659, 915`），既不是 raw shape 也不是 Zod instance 即抛错。
  - 空对象 `inputSchema: {}` 会被当作空 raw shape 接受（无参数工具）。
- 使用 `zod@4.6.7` 的 `z.fromJSONSchema(dshParameters)` 得到 Zod schema 实例，作为 `createSdkMcpServer` 的 `tools[].inputSchema`：
  - 工具可成功注册；用 MCP SDK `Client` + `InMemoryTransport` 连接后 `tools/list` 正常返回 JSON Schema；`callTool` 正常执行并校验参数（缺 required 返回 `isError:true` 的 MCP `-32602` 校验错误，handler 不执行）。
  - 对 DSH 支持的 schema 子集做了 roundtrip：object/nested object、`required`、`additionalProperties: true|false`、array/items、`enum`、`const`、`oneOf`（对象分支与标量分支）、`integer/number/string/boolean/null`、annotation-only `{}`、`description/title/default/examples` 均被保留；输出会规范化：增加 `$schema: "http://json-schema.org/draft-07/schema#"`、开放对象增加 `additionalProperties: {}`、`integer` 增加 JS 安全整数 `minimum/maximum`（这些语义等价或更严格但安全）。
  - `z.fromJSONSchema` 不支持 `not`、`if/then/else` 等关键字（实测抛错）；但 DSH `assertSupportedJsonSchema` 本身就不允许这些关键字（`dsh-tools/src/json-schema.ts:267`），所以正常 DSH 工具不会走到。
- 依赖事实：`zod@4.6.7` 已存在于 `dsh-agent-runtime-dock/node_modules/zod`（`package-lock.json` 中同时被 `@anthropic-ai/claude-agent-sdk` peerDependencies `"zod": "^4.0.0"` 和 `@modelcontextprotocol/sdk` 依赖拉入；SDK 自身 `package.json` peerDependencies 列出 zod）。`z.fromJSONSchema` 声明见 `node_modules/zod/v4/classic/from-json-schema.d.ts:11`（`export declare function fromJSONSchema(schema: JSONSchema | boolean, params?): ZodType`）。
- **决策**：实现阶段在 `dsh-agent-runtime-dock/package.json` 显式加入直接依赖 `"zod": "^4.6.7"`（lock 中版本已是 4.6.7，不新增包；需同步 lock root dependency 记录）。这是使用官方 in-process MCP API 的必要条件，符合“有明确证据才引入依赖”的边界；若人工审批拒绝，回退方案见 §3.3。转换失败的工具在快照构建时**显式跳过并记录 `skipped` 原因**，不注册、不暴露给模型。

### 2.4 权限/审批语义证据与“不双审批”推出

- SDK 文档明确：`allowedTools` 中的工具自动允许、不提示；`canUseTool` 在每次工具执行前被调用（除非被允许规则/模式短路）；sdk server 上的 `always_allow` 被忽略，授权通过 `allowedTools` 或 `canUseTool`（`sdk.d.ts:1903-1909, 1497-1501, 1601-1609`）。
- 因此推荐 **双保险** 且都只作用在 Claude 侧 transport/permission 层：
  1. 把当前 turn 快照中每个工具的完整 wire name `mcp__dsh__<raw>` 放入 `options.allowedTools`（仅精确名单，不用通配符；CLI 会以 `--allowedTools` 传入，`sdk.mjs:264`）。这只表示“Claude 不拦此 MCP transport 调用”，不赋予任何权限——是否执行由 DSH 决定。
  2. 如果 SDK/CLI 仍对 host MCP 工具调用 `canUseTool`（例如未来版本默认行为、或某条规则命中），`ClaudeApprovalBridge` 识别 `toolName` 是当前 turn 快照的精确 wire name 时直接返回 `{ behavior: 'allow' }`，**不创建 `PendingInteractionManager` entry、不调用 `ctx.approval.request`、不写 `approval/asked`**。其他工具（Claude 内建 Bash/Read/... 等）仍走 L1 原路径 `canUseTool → DSH ApprovalService`。
- DSH 的 `tools/pre-execute` 若返回 `ask`，在 `ctx.tools.execute` 内的 `serviceAsk()` 调 `ApprovalService.request`，生成且仅生成一对 `approval/asked` + `approval/decided`；`allowed-once` 才执行 body；`rejected/cancelled/unavailable` 都返回失败结果给 MCP/Claude。**不存在任何路径让 host tool 在 DSH 审批之外获得执行许可，也不存在第二个审批对。**
- 未知/未暴露工具：SDK 只看到当前 MCP server 注册的工具；若模型从历史消息发出旧 wire name，不会进入 handler 执行（MCP/CLI 返回 unknown tool），即使被路由到 handler 也会因不在快照而返回错误结果、不调用 `ctx.tools.execute`。

### 2.5 命名与展示规则

- SDK 对 MCP wire name 的解析：`Rh()` 按 `mcp__` 前缀后第一个 `__` 拆成 `serverName` / `toolName`（`sdk.mjs:193`）；server 名校验 `iR()` 只允许 `[A-Za-z0-9_-]+` 且禁止 `constructor/prototype/...`，插件 server 名会经 `Dne()` 把非 `[A-Za-z0-9_-]` 替换为 `_`（`sdk.mjs:193`）；`Ine(e)` 返回 `mcp__<normalizedServer>__` 前缀。
- 我们固定 `serverName = 'dsh'`（合法、无归一化歧义），wire name 为 `mcp__dsh__<rawName>`。
- MCP SDK 工具名校验允许 1-128 字符 `[A-Za-z0-9._-]`（`@modelcontextprotocol/sdk/dist/esm/shared/toolNameValidation.js`）且注册时仅告警不拒绝；但 Claude 侧工具名历史上受更紧预算约束，且 M3/OpenCode 已按 64 总长保守处理。本设计采用 **raw name `^[A-Za-z0-9_-]{1,54}$`**（`mcp__dsh__` 10 字符 + 54 = 64）。当前 DSH 工具名（`bash`、`apply_patch`、`ralph-loop`、`session_event_read` 等）全部满足。
- 跳过规则（可见的 `skipped`，不静默重命名/截断）：空名/不符合正则/长度超限 → `invalid_name`；`run_code` → `reserved_name`；`parameters` 不是 object schema 或不可 JSON 序列化 → `invalid_schema`；`z.fromJSONSchema` 或预检转换失败 → `schema_unsupported`；重复原始名/重复 wire name → 抛 `HostToolSnapshotError`（fail closed，不覆盖）。
- 快照按 raw name 排序；`tools` 列表 metadata 包含 `{ name, wireName, description, inputSchema }`（供诊断/测试），非序列化的 `zodSchema`/`definition` 保存在 runtime lookup map 中，不进入日志/快照摘要。
- MCP server 配置设置 `alwaysLoad: true`（`createSdkMcpServer` 的选项，`sdk.d.ts:743-750`），通过 `_meta['anthropic/alwaysLoad']` 确保 host 工具不被 tool search 延迟隐藏，让模型直接看到；**不设置** `timeout`（不引入比 DSH `timeoutMs` 更短的硬超时）与 per-tool permission policy（不设置 `always_ask`/`always_deny`；host 工具授权走 allowedTools + DSH pipeline）。

### 2.6 Handler 的取消与结果形状

- `SdkMcpToolDefinition.handler(args, extra)` 的 `extra` 是 MCP SDK `RequestHandlerExtra`，实测包含 `signal`、`requestId`、`sessionId`、`_meta` 等（`@modelcontextprotocol/sdk/dist/esm/shared/protocol.js:338-343` 创建 `AbortController` 并把 `signal: abortController.signal` 放入 extra）。
- MCP 协议层取消：收到 `notifications/cancelled` 时 `_oncancel()` 调用该 request 的 `abortController.abort(reason)`（`protocol.js:173-180`）；连接关闭时 `_onclose()` 会 abort 所有 in-flight request handler（`protocol.js` 中 `_requestHandlerAbortControllers` 清理段）。因此 `extra.signal` 是合法的逐请求取消来源。
- Handler 必须返回 MCP `CallToolResult`：`{ content: [{type:'text', text}], isError?: boolean }`（v1 仅 text）。异常如果抛出，MCP SDK 会把 `error.message` 包成 `isError:true` 的文本结果（`server/mcp.js` `createToolError`），但为了脱敏与确定性，Bridge 自己在 handler 内捕获所有异常并返回受控结果，不让内部堆栈直接外泄。
- L1 不依赖、也不假设“中断时 CLI 一定发送 `notifications/cancelled`”：turn abort signal 会独立传给每个 `ctx.tools.execute`，两条取消来源通过 `AbortSignal.any([turnSignal, extra.signal, lifetimeSignal])` 合并；即使 CLI 只 abort query/close 而不发 MCP cancel，DSH 执行也会被取消并收敛。

---

## 3. 推荐架构

### 3.1 总体结构与所有权

```
DSH Agent/ExternalAgentFacade (per Session)
        │
        │ ClaudeSessionRuntime.send(turn)
        ▼
ClaudeHostToolTurn (per DSH turn)
  ├─ snapshot = createClaudeHostToolSnapshot(ctx.tools.getAll(facade))
  ├─ server   = createSdkMcpServer({ name:'dsh', alwaysLoad:true, tools:[...] })
  ├─ scheduler = ClaudeHostToolScheduler(isConcurrencySafe)
  └─ handlers ──► ctx.tools.execute({ calls:[ToolCallBlock], signal, agent: facade,
                                      maxParallelToolCalls:1 })   // no log / no toolStep
                        │
                        ├─ tools/pre-execute ──► (ask) ──► ApprovalService.request
                        │                                  └─ approval/asked + approval/decided
                        ├─ guards → tools/execute(timeout wrapper) → ToolDefinition.execute
                        └─ tools/post-execute → tools/result
                                   │
                                   ▼ ToolExecutionResult
                        projectClaudeHostToolResult → CallToolResult (text-only v1)
                                   │
                                   ▼ MCP response (in-process control channel)
                       Claude Code / SDK  ◄── assistant tool_use / user tool_result / result
```

| 资源 | 所有者 | 生命周期 | 说明 |
|---|---|---|---|
| 工具可见性/scope | DSH `ctx.tools` | 持续 | `getAll(facade)` 只取本 facade 可见集合；不读全局未作用域表 |
| 工具策略/审批/guard/超时/执行 | DSH pipeline + `ApprovalService` | 每次 `execute()` | `agent: facade`；`signal` linked；无 `log`；无 `toolStep` |
| 快照/MCP server/handler/scheduler | `ClaudeHostToolTurn` | **一个 DSH turn** | turn 开始创建，turn 结束/取消/dispose 销毁 |
| 模型调用决策/loop | Claude Code SDK | 每次 `query()` | 模型看到 `mcp__dsh__<raw>` 与 Claude 内建工具并列 |
| Claude 内建工具审批 | `ClaudeApprovalBridge` → DSH `ApprovalService` | L1 既有 | 保持 L1 行为；host wire name 除外，直接 transport-level allow |

### 3.2 为什么按 turn 新建，而不是 session 长驻 server

- L1 已经是“每 DSH turn 一次 `query()`”，Claude Code 子进程与 `Query` 对象每 turn 新建；`options.mcpServers` 中的 in-process server 通过控制通道绑定到对应 `Query`。
- 若 session 长驻一个 `McpServer` instance 并跨 `query()` 复用，需要处理 `instance.connect` 多次/断开、旧 turn 残留 handler、动态 `setMcpServers`/`tools/list_changed` 等复杂状态；而 turn 开始本身就是天然安全边界（无 active turn、无 in-flight 调用）。
- 快照不可变：turn 内 `tools/change` 不改变当前 MCP 目录；下一 turn 新建 server 时从 `getAll(facade)` 重读，自动反映新增/移除/替换工具。turn 内被移除的工具若被继续调用，`ctx.tools.execute` 按当前 registry 解析失败（`UNKNOWN_TOOL`），不会执行。
- 无需订阅全局 `tools/change`、无需 debounce/reconnect/generation 机制；Node 进程内没有端口/token/连接清理负担。

### 3.3 备选方案与取舍

| 方案 | 可取之处 | 为什么不作为首选 | 适用条件 |
|---|---|---|---|
| **A. SDK in-process MCP（推荐）** | 官方 API；无网络监听/无 bearer/无端口；直接 handler 调用；每 turn 生命周期简单；真实 MCP 协议校验（MCP SDK） | 需要 `zod` 直接依赖与 `fromJSONSchema` 转换；schema 会被规范化（语义等价但非字节相同） | 默认实施路径 |
| B. Loopback HTTP MCP（复刻 OpenCode） | 原生 JSON Schema 字节级透传；不新增 zod 依赖；M3 代码可参考 | 需要每个 Runtime 一个本地 HTTP server、随机 bearer、端口管理、连接就绪等待、dispose 清理、认证与 HTTP 取消；对 Claude 每 turn 新 query 而言是额外复杂度 | 若人工否决 zod 直接依赖，或实现中发现 `fromJSONSchema` 对真实 DSH 工具 schema 有不可接受失真/失败率 |
| C. session 长驻 in-process server + `Query.setMcpServers`/动态刷新 | 少建 server | L1 每 turn 新 query；跨 query 复用 instance 与 handler 生命周期复杂；turn 内刷新会引入 stale session/旧请求问题（M3 已证明不安全刷新会切断 in-flight） | 未来 L2 若改为长驻流式 query 再评估 |
| D. 把 DSH 工具伪装成 Claude 内建工具/别名 | 无 | 无官方同等语义；会绕过 MCP 校验/名称空间；不可行/不安全 | 不采用 |

---

## 4. 完整调用时序图

### 4.1 Turn 开始：快照 → in-process MCP → query

```mermaid
sequenceDiagram
    autonumber
    participant DSH as DSH Host (ToolsService/ApprovalService)
    participant RT as ClaudeSessionRuntime
    participant HT as ClaudeHostToolTurn
    participant SDK as Claude Agent SDK (query)
    participant CLI as Claude Code 2.1.358
    participant MCP as In-process MCP server

    RT->>RT: send(): beginTurn(); 创建 turn AbortController
    RT->>HT: new ClaudeHostToolTurn({ context: loopCtx, facade, turn, turnSignal, ... })
    HT->>DSH: ctx.tools.getAll(facade)  // 同一 facade scope key
    DSH-->>HT: ToolDefinition[]  // 仅本 facade 可见
    HT->>HT: 校验名称/跳过非法与保留项；zod.fromJSONSchema(parameters)；生成不可变快照
    HT->>SDK: sdk.createSdkMcpServer({ name:'dsh', alwaysLoad:true, tools })
    SDK-->>HT: { type:'sdk', name:'dsh', instance }
    HT-->>RT: mcpServers={ dsh: config }, allowedTools=[mcp__dsh__<raw>...]
    RT->>RT: approvalBridge.bindHostToolTurn(ht)  // canUseTool 对精确 host wire name 自动 allow
    RT->>SDK: sdk.query({ prompt, options: { mcpServers, allowedTools, canUseTool, ... } })
    SDK->>CLI: spawn + initialize { sdkMcpServers:['dsh'], ... }
    CLI->>MCP: control mcp_message: initialize / tools/list
    MCP-->>CLI: tools: [{ name:'<raw>', description, inputSchema }]
    CLI-->>CLI: 向模型声明 mcp__dsh__<raw> 工具
```

### 4.2 模型调用 Host Tool（审批通过路径）

```mermaid
sequenceDiagram
    autonumber
    participant CLI as Claude Code
    participant SDK as Agent SDK Query
    participant MCP as In-process MCP server
    participant HT as ClaudeHostToolTurn
    participant DSH as ctx.tools.execute pipeline
    participant APP as ApprovalService

    CLI->>SDK: assistant tool_use { id: toolu_X, name: mcp__dsh__<raw>, input }
    SDK->>SDK: 权限判定：allowedTools 命中 → 自动允许（若仍调用 canUseTool，则 ApprovalBridge 对精确 wire name 直接 allow，不调 DSH）
    SDK->>MCP: control mcp_message (JSON-RPC tools/call { name:'<raw>', arguments })
    MCP->>MCP: zod 校验参数（失败→isError CallToolResult，不进入 handler/DSH）
    MCP->>HT: handler(args, extra)
    HT->>HT: 查快照、生成 interactionId + dshCallId='hostcall_'+uuid；合并 turn/extra/lifetime AbortSignal
    HT->>HT: scheduler.enqueue({ concurrencySafe: definition.isConcurrencySafe?.(args)===true })
    HT->>DSH: execute({ calls:[{type:'tool-call', id:dshCallId, name:raw, arguments:JSON.stringify(args)}], signal, agent:facade, maxParallelToolCalls:1 })
    DSH->>DSH: prepare(): 快照参数、解析 definition、tools/pre-execute
    DSH->>APP: serviceAsk(): approval.request({agent:facade, toolName:raw, callId:dshCallId, signal})
    APP->>APP: append approval/asked ; 等待 answerer / signal
    APP-->>DSH: outcome (allowed-once | rejected | cancelled | unavailable)
    APP->>APP: append approval/decided
    alt allowed-once
        DSH->>DSH: guards → tools/execute(timeout wrapper) → ToolDefinition.execute(args, exec)
        DSH->>DSH: tools/post-execute → tools/result
        DSH-->>HT: ToolExecutionResult
        HT->>HT: projectClaudeHostToolResult → CallToolResult(text-only, isError)
    else rejected / cancelled / unavailable
        DSH-->>HT: ToolExecutionResult(isError:true, APPROVAL_*)
        HT->>HT: project → isError CallToolResult（body 未执行）
    end
    HT-->>MCP: CallToolResult
    MCP-->>SDK: JSON-RPC result
    SDK--)CLI: user tool_result
    CLI->>SDK: 继续模型/最终 result 消息
```

### 4.3 Turn 结束：等待 quiescence 后关闭

```mermaid
sequenceDiagram
    autonumber
    participant CLI as Claude Code
    participant SDKR as SDK Query stream
    participant RT as ClaudeSessionRuntime
    participant APP as ApprovalBridge
    participant HT as ClaudeHostToolTurn
    participant DSH as DSH Session Projection

    CLI-->>SDKR: result 消息（可能在取消/中断时先到）
    SDKR->>RT: _pump 消费 result
    RT->>APP: settleAll('cancelled', {turnEnding:true})（Claude native approval）
    RT->>HT: waitForQuiescence(drainTimeoutMs)（等 DSH execute/审批/结果全部结算）
    RT->>DSH: adapter.ingest(result) → turn.completed / turn/end
    RT->>HT: finally: dispose()（abort lifetime、等待有界、标记 disposed）
    RT->>APP: clearHostToolTurn()
```

### 4.4 取消 / 中断 / dispose / 执行超时

```mermaid
sequenceDiagram
    autonumber
    participant UI as interrupt()/cancel()/dispose()/turn timeout
    participant RT as ClaudeSessionRuntime
    participant Q as SDK Query
    participant HT as ClaudeHostToolTurn
    participant DSH as ctx.tools.execute
    participant APP as ApprovalService

    UI->>RT: 标记 interrupted/cancelReason
    RT->>APP: settleAll(...)（若有 Claude native approval）
    RT->>HT: abort()（abort lifetime signal + turn abortController.abort()）
    HT-->>DSH: linked signal abort（所有 in-flight host tool 请求）
    DSH-->>APP: pending approval 的 signal abort → outcome 'cancelled'
    DSH->>DSH: body 收敛（若已开始）→ ToolExecutionResult(ABORTED/ABORTED_BEFORE_DISPATCH/APPROVAL_CANCELLED)
    DSH-->>HT: execute promise 结算
    HT-->>RT: waitForQuiescence() 完成
    RT->>Q: interrupt() / close()（既有 L1 路径）
    RT->>DSH: _closeTurn({kind:'aborted'|'error', ...}) → turn/end
```

### 4.5 工具目录变化（安全边界刷新）

```mermaid
sequenceDiagram
    autonumber
    participant DSH as DSH ToolsService
    participant RT as ClaudeSessionRuntime
    participant HT as ClaudeHostToolTurn

    DSH--xRT: tools/change（全局事件；L2.1 不订阅也不热更新）
    Note over HT: turn 内快照保持不变；已暴露工具若被 DSH 移除，执行时由 ctx.tools.execute 解析失败（UNKNOWN_TOOL）
    RT->>HT: 下一 turn send(): 新建 ClaudeHostToolTurn
    HT->>DSH: ctx.tools.getAll(facade)  // 重新读取当前 scope 工具
    DSH-->>HT: 新 ToolDefinition[] → 新快照/新 MCP server
```

---

## 5. 数据结构和接口契约

> 下列为 L2.1 实现必须遵守的模块/接口契约；文件路径为建议落点（与实施计划 §2 的 `host-tools.mjs` 对应，可拆成以下 3 个模块）。

### 5.1 模块划分（建议）

| 文件 | 责任 | 是否纯函数/依赖 |
|---|---|---|
| `src/drivers/claude/host-tool-snapshot.mjs` | 常量、名称/前缀规则、`createClaudeHostToolSnapshot(definitions, options)`、`snapshotSummary`、schema 转换（`zod.fromJSONSchema`）与跳过/fail-closed 逻辑、digest | 依赖 `zod`；不依赖 DSH Host 运行态（输入 definitions） |
| `src/drivers/claude/host-tool-result.mjs` | `projectClaudeHostToolResult(dshResult)` → `{ callToolResult, diagnostics }`；v1 text-only 映射；不泄露 `value` | 纯函数；可完全复用 M3 语义，不 import OpenCode driver |
| `src/drivers/claude/host-tool-bridge.mjs` | `ClaudeHostToolTurn`、`ClaudeHostToolScheduler`、MCP server 构造（调用注入的 `createSdkMcpServer`）、handler、调度、取消/quiescence、诊断/projection、`dispose` | 运行时模块；通过 `ctx.context.tools` 与 `sdkClient.createSdkMcpServer` 交互 |

### 5.2 常量与名称契约

```js
export const CLAUDE_HOST_TOOL_SERVER_NAME = 'dsh'
export const CLAUDE_HOST_TOOL_WIRE_PREFIX = 'mcp__dsh__'
export const CLAUDE_HOST_TOOL_RAW_NAME_PATTERN = /^[A-Za-z0-9_-]{1,54}$/
export const CLAUDE_HOST_TOOL_RESERVED_NAMES = new Set(['run_code'])
export const CLAUDE_HOST_TOOL_SKIP_REASONS = [
  'invalid_name',        // 空名 / 不符合正则 / 超长
  'reserved_name',       // run_code（PTC program 入口，不直接暴露）
  'invalid_schema',      // parameters 非 object schema 或不可 JSON 序列化
  'schema_unsupported',  // zod.fromJSONSchema / 投影预检失败
]
export const CLAUDE_HOST_TOOL_DEFAULTS = {
  maxParallelToolCalls: 1,       // 非并发安全调用始终 exclusive；safe 调用可按此上限并行
  drainTimeoutMs: 15_000,        // 取消/dispose 等待 DSH quiescence 的有界预算
  serverVersion: '1.0.0',
  alwaysLoad: true,
}
```

### 5.3 快照结构（`createClaudeHostToolSnapshot`）

输入：`definitions = ctx.tools.getAll(facade)`（必须是数组）。输出不可变快照（内部 runtime map 不序列化）：

```js
{
  version: 1,                         // 每 turn 新快照；仅在诊断/测试使用
  digest: '<sha256(canonicalJson(serializableProjection))>',
  serverName: 'dsh',
  loadedAt: 1700000000000,
  tools: [
    {
      name: 'bash',                   // raw DSH tool name
      wireName: 'mcp__dsh__bash',     // 模型可见名；唯一
      description: '...',             // String(definition.description ?? '')
      inputSchema: { ... },            // 深拷贝的 definition.parameters（JSON Schema，供诊断/测试）
      zodSchema,                       // z.fromJSONSchema(inputSchema)（runtime only，不序列化）
      definition,                      // 原 ToolDefinition 引用（仅用于 isConcurrencySafe 分类；绝不调用 execute）
    }
  ],
  skipped: [{ name: '...', reason: '...' }],
  byRawName: Map<string, tool>,       // runtime only
  byWireName: Map<string, tool>,      // runtime only
}
```

契约：
- `snapshotSummary(snapshot)` 只返回 `{ serverName, count, tools: [{ name, wireName }], skipped, digest, loadedAt }`，不包含 schema/definition/zodSchema/description 以外的敏感内容。
- 重复 raw name 或重复 wire name：抛 `ClaudeHostToolSnapshotError`（`code: 'CLAUDE_HOST_TOOL_SNAPSHOT_INVALID'`），整个 turn 构建失败（fail closed），不静默覆盖。
- `skip` 不失败整个快照；所有 skip 项在 `snapshotSummary`/诊断中可见。
- `inputSchema` 深拷贝仅接受 plain object（非数组）且 `type === 'object'`；缺失 `type` 但为空对象按 `{ type:'object', properties:{} }` 处理（与 M3 一致）；其他跳过 `invalid_schema`。
- schema 转换预检：调用 `z.fromJSONSchema(inputSchema)` 后调用 `z.toJSONSchema(zodSchema)`（或等价转换检查）捕获错误；转换抛错/`createSdkMcpServer` 注册失败都归 `schema_unsupported` 并在构建 server 前剔除，避免 SDK 进程 warning/半暴露。

### 5.4 MCP server 构造契约

```js
createClaudeHostToolServer(snapshot, { createSdkMcpServer, executeToolCall, alwaysLoad = true })
// 返回：
{
  hasTools: snapshot.tools.length > 0,
  mcpServers: { dsh: { type:'sdk', name:'dsh', instance } },  // hasTools=false 时为空对象/undefined
  allowedTools: snapshot.tools.map(t => t.wireName),
  instance, // McpServer（由 createSdkMcpServer 返回）
  close(): Promise<void>, // 有界 best-effort close
}
```

- 构造参数：
  ```js
  createSdkMcpServer({
    name: 'dsh',
    version: '1.0.0',
    alwaysLoad: true,           // 不延迟到 tool search
    // 不设置 timeout（由 DSH timeoutMs 权威）
    // 不设置 per-tool permission policy
    tools: snapshot.tools.map((tool) => ({
      name: tool.name,          // MCP tools/list 与 tools/call 用 raw name
      description: tool.description,
      inputSchema: tool.zodSchema, // Zod object schema 实例（实测 createSdkMcpServer 接受；见 §2.3）
      handler: (args, extra) => executeToolCall(tool, args, extra),
    })),
  })
  ```
- **不要**用 `tool()` 辅助函数强行按 `AnyZodRawShape` 拆 shape（会失去根级 schema 语义/容易出现 required 差异）；直接传 `SdkMcpToolDefinition` 形状（`sdk.d.ts:6606-6613`，`inputSchema` 运行时接受 Zod schema 实例，已实测）。
- `mcpServers` 仅在 `hasTools === true` 时传给 `query()`；无工具时省略 `mcpServers`/`allowedTools`，避免空 server 干扰。
- 不做 `setMcpServers` 动态刷新；per-turn 新 server。

### 5.5 `ClaudeHostToolTurn` 类契约

```js
export class ClaudeHostToolTurn {
  /**
   * @param {object} options
   * @param {object} options.context      // DSH loopCtx，必须含 tools.getAll/execute，且与 facade 同一宿主
   * @param {object} options.facade       // 该 Session 的 ExternalAgentFacade（也是 scope key）
   * @param {string} options.dshSessionId
   * @param {number} options.turn
   * @param {AbortSignal} options.turnSignal // 该 turn 的 abortController.signal
   * @param {() => Promise<object>} [options.createSdkMcpServer]
   * @param {object} [options.adapter]    // 仅用于安全 driver.raw 诊断；可为空
   * @param {number} [options.maxParallelToolCalls=1]
   * @param {number} [options.drainTimeoutMs=15000]
   * @param {() => number} [options.now]
   */
  async start(): Promise<void>
  get hasTools(): boolean
  get mcpServers(): Record<string, object> | undefined
  get allowedTools(): string[]
  get active(): boolean
  get turn(): number
  isWireName(toolName: string): boolean       // 精确匹配本 turn 快照 wireName 集合；disposed 后 false
  async waitForQuiescence(timeoutMs?: number): Promise<boolean> // true=已完全空闲；false=有界超时（记录诊断）
  abort(): void                               // abort lifetime controller（幂等）
  async dispose(): Promise<void>              // abort → waitForQuiescence(drainTimeoutMs) → close server best-effort → mark disposed
  snapshot(): object                          // 诊断用：见 5.7
}
```

内部字段/行为：
- `_lifetime = new AbortController()`；每个 call 的 `signal = AbortSignal.any([turnSignal, _lifetime.signal, extra.signal].filter(Boolean))`（Node ≥24 支持；若实现环境需兼容则手写可清理 listener 的 fuse，效果等价）。
- `_inFlight = Map<interactionId, record>`；`_scheduler` 记录 running/queued；`waitForQuiescence` 等 `_scheduler.whenIdle()` + 所有 handler promise 结算。
- `start()` 顺序：检查 `context.tools?.getAll/execute` 可用 → 读 `getAll(facade)` → 构造 snapshot → 构造 MCP server（先构建 handler 闭包，再创建 server instance 避免循环引用；`handler` 捕获 `this`/tool/snapshot）→ 标记 ready。若 `getAll` 抛错或 server 构建失败 → 抛 `claudeError('CLAUDE_HOST_TOOL_BRIDGE_FAILED', ...)`（turn 失败，不发送 prompt；见 §6）。
- `isWireName` 必须在 `active && !disposed && started` 时返回 true，且仅当 `byWireName.has(toolName)`；不依赖前缀猜测。
- `allowedTools` 返回 `snapshot.tools.map(t => t.wireName)` 的副本（有序）。
- `executeToolCall(tool, args, extra)`（handler）：
  1. 若 `disposed` → 返回 `{ content:[{type:'text', text:'[Host Tool Bridge] session/turn is disposed'}], isError:true }`（不调用 DSH）。
  2. 校验 `args` 是 plain object（MCP 校验后通常为对象；否则错误结果）。
  3. 生成 `interactionId = randomUUID()`、`dshCallId = 'hostcall_' + randomUUID()`、`mcpRequestId = extra?.requestId ?? null`；记录 sanitized started 诊断（不含 args/results）。
  4. 计算 `concurrencySafe = snapshot.byRawName.get(tool.name)?.definition?.isConcurrencySafe?.(args) === true`（异常/false → false）。
  5. `scheduler.enqueue({ concurrencySafe, run: async () => { ... } })`。
  6. `run` 内：构造 `signal = fuseSignals(...)`；`calls = [{ type:'tool-call', id: dshCallId, name: tool.name, arguments: JSON.stringify(args ?? {}) }]`；调用：
     ```js
     const batch = await context.tools.execute({
       calls,
       signal,
       agent: facade,
       maxParallelToolCalls: 1,
       // v1 明确不传 log、不传 toolStep
     })
     ```
     从 `batch.results` 按 `callId === dshCallId` 找结果（不做 index/name/FIFO 猜测）；找不到视为 Bridge 内部错误结果；`ToolBatchExecutionError` 时优先从 `error.partial?.results` 按 callId 找 partial result，否则返回通用错误结果；任何异常都捕获为 `isError:true` 文本结果（脱敏，不抛出给 MCP SDK）。
  7. `projectClaudeHostToolResult(result)` → `callToolResult`；记录 completed 诊断（含 `batch.concluded`, `additionalContexts.length`）；返回 `callToolResult`。
  8. 所有路径在 `finally` 中从 `_inFlight`/scheduler 计数清除，保证 quiescence 可判定；不自动重试。

### 5.6 `ClaudeApprovalBridge` 与 `ClaudeSdkClient` / `ClaudeSessionRuntime` 契约变更

**`ClaudeApprovalBridge`**：
- 新增 `bindHostToolTurn(hostToolTurn | undefined)` / `clearHostToolTurn()`（或 `this.hostToolTurn` 字段）。
- `canUseTool(toolName, input, options)` 在现有 disposed/openTurn 检查之后、DSH approval 调用之前：
  ```js
  if (this.hostToolTurn?.isWireName(toolName) === true) {
    return { behavior: 'allow' }
  }
  ```
  - 不修改 input（返回不带 `updatedInput` 的 allow）；不创建 entry；不写 canonical `tool.approval.resolved`；不占 `approvalIds`；`approval/asked`/`approval/decided` 只由 DSH pipeline 产生。
  - 若 turn 结束时 `hostToolTurn` 已清除，迟到的 `canUseTool` 对 host tool 不会命中，走原 fail-closed / DSH 路径。
- `settleAll()` 不改；host tool 的 DSH 审批结算由 `ctx.tools.execute` 的 signal 与 `waitForQuiescence` 保证，不放进 `PendingInteractionManager`。

**`ClaudeSdkClient`**：
- `buildClaudeQueryOptions(input)` 新增：
  - `if (input.mcpServers && typeof input.mcpServers === 'object') options.mcpServers = input.mcpServers`（只接受 plain object；每 turn 传入；无工具时不传）。
  - `if (Array.isArray(input.allowedTools)) options.allowedTools = input.allowedTools.filter(x => typeof x === 'string' && x.length > 0)`（空数组不传，保持 L1 默认）。
- `startQuery(input)` 将 `input.mcpServers`、`input.allowedTools` 显式传入 `buildClaudeQueryOptions`（覆盖 defaults；禁止把上一 turn 的 host server 留在 `this.defaults`）。
- `start()` 后保存 `this.sdk`；新增 `createSdkMcpServer(options)`（校验 `typeof this.sdk.createSdkMcpServer === 'function'`，否则抛 `CLAUDE_HOST_TOOL_BRIDGE_FAILED` / `CLAUDE_SDK_UNAVAILABLE`）；供 host turn 注入/使用。若注入的 fake SDK 缺少该方法，host bridge 启动时 fail closed（实现测试时 fake 需提供官方 `createSdkMcpServer` 或兼容实现）。
- 不改变 L1 的 `singleUserPrompt`、`permissionMode`、`settingSources: []`、`includePartialMessages`、`resume/sessionId` 逻辑。

**`ClaudeSessionRuntime` / `ClaudeRuntimeContext`**：
- 每个 turn 在 `send()` 内创建并持有 `hostToolTurn`（`ctx.hostToolTurn` + 局部变量），`finally` 清理。
- 顺序：
  1. `beginTurn` 之后、`startQuery` 之前：创建 `ClaudeHostToolTurn`（`turnSignal = abortController.signal`），`await hostToolTurn.start()`；失败按 `send` 的 catch 路径关闭 turn（error）并抛出 `CLAUDE_HOST_TOOL_BRIDGE_FAILED`。
  2. `approvalBridge.bindHostToolTurn(hostToolTurn)`；`startQuery({ ..., mcpServers: hostToolTurn.mcpServers, allowedTools: hostToolTurn.allowedTools })`。
  3. `_pump` 收到 `result` 时：先 `await approvalBridge.settleAll('cancelled', { turnEnding: true })`，再 `await hostToolTurn.waitForQuiescence(drainTimeoutMs)`，再 `adapter.ingest(result)`。
  4. interrupt/cancel/turn timeout/dispose 路径：先 `hostToolTurn.abort()`（立即 abort turn signal 与 lifetime，取消 pending tool/审批），再 `await hostToolTurn.waitForQuiescence(drainTimeoutMs)`，再 `_closeTurn`；保留既有 `approvalBridge.settleAll` 顺序。
  5. `send` 的 `finally`：`approvalBridge.clearHostToolTurn()`；`await hostToolTurn.dispose()`（幂等；有界）；清除 `ctx.hostToolTurn`；不早于 `turn/end`（如尚未关闭则按既有路径关闭）。
  6. `snapshot()` 增加 `hostTools: hostToolTurn?.snapshot() ?? null`（诊断用）。
- dispose：`cancelForDispose` 走上述 cancel 路径；`_disposeOnce` 在 `sdkClient.close()` 前等待 runtime 清理完成（既有 2.5s 有界约束需与 `drainTimeoutMs` 协调，见 §6.4）。
- `docs/m4/m4-claude-driver-l1-report.md` 的历史结论不改；L2.1 实现报告另写。

### 5.7 诊断快照与安全记录

`ClaudeHostToolTurn.snapshot()`（可放入 runtime `/inspect`，不写 Session 持久日志）：
```js
{
  active, turn, serverName: 'dsh', wirePrefix: 'mcp__dsh__',
  snapshot: { count, tools: [{ name, wireName }], skipped: [{ name, reason }], digest, loadedAt },
  scheduler: { maxParallel, running, queued, exclusiveActive, completed, rejected },
  inFlight: <count>,
  stats: { callsReceived, callsCompleted, callsErrored, unsupportedContent, aborted, failedStarts },
  interactions: { active: [...], recent: [ ...最新 20 条 ] }, // 每条仅 sanitized 字段
}
```
`driver.raw` 诊断（经 `adapter.emitCanonical('driver.raw', { nativeType, native: { runtime:'claude-code', type:nativeType, raw } })`，只在 bridge 有 adapter 时、失败/跳过/关键完成时输出，非每次敏感内容）：
- `nativeType`: `claude-host-tool.snapshot`（可选启动摘要）、`claude-host-tool.call.completed`、`claude-host-tool.call.failed`、`claude-host-tool.quiescence-timeout`、`claude-host-tool.bridge-failed`。
- 字段白名单：`interactionId`, `mcpRequestId`, `dshCallId`, `dshToolName`, `wireName`, `dshSessionId`（id 级）, `turn`, `status`, `errorCode`, `errorName`, `errorMessage`（经 `redactClaudeText` 并截断 ≤1000）, `contentKinds`, `unsupportedContent`, `durationMs`, `queueMs`, `batchConcluded`, `additionalContextsCount`。
- **禁止**写入 args、args 片段、结果文本、输出 value、schema 全文、凭证/环境变量/headers；`mcpRequestId` 仅诊断，不用于关联/路由。

### 5.8 结果投影契约（`projectClaudeHostToolResult`）

| DSH `ToolExecutionResult` | MCP `CallToolResult` |
|---|---|
| `isError:false`，`content` 全为 `{type:'text', text}` | `{ content: textBlocks, isError:false }`；不输出 `value`、`meta` |
| 含 `image`/`file`/其他非 text block（无论 `isError` 原值） | 保留 text blocks；每个非 text block 替换为显式文本 `[Host Tool result: <type> content is not supported in v1 (text-only); this block was not delivered.]`；追加 `[Host Tool Bridge v1 is text-only: N unsupported content block(s) (<types>) were not delivered.]`；`isError:true` |
| `isError:true`，`error: { message, info?: {name, code} }` | 追加 `[Host Tool error <name>/<code>] <message>`（无 name/code 时 `TOOL_ERROR`；message 缺失用 `host tool failed`）；`isError:true`；文本经脱敏 |
| 未映射/非法对象 | 返回 `{ content:[{type:'text', text:'[Host Tool Bridge] invalid DSH tool result'}], isError:true }`，不抛出到 MCP 层（内部顶层异常也转为受控错误结果） |

投影函数同时返回 `diagnostics = { sourceIsError, mappedIsError, errorCode, errorName, errorMessage(max1000), contentKinds, unsupportedContent, textBlocks }` 供快照统计与诊断白名单使用。

### 5.9 `sdkClient` 与 capabilities 的精确变更点

- `src/drivers/claude/sdk-client.mjs`：`buildClaudeQueryOptions` 增加 `mcpServers`/`allowedTools` 字段透传；`startQuery` 显式覆盖；`createSdkMcpServer` 方法。
- `src/drivers/claude/session.mjs`：turn 级创建/绑定/等待/清理 host tool（见 5.6）。
- `src/drivers/claude/approval-bridge.mjs`：host wire name guard。
- `src/drivers/claude/driver.mjs`：context 已有 `context`（loopCtx）与 `facade`；传入 host bridge 配置（`maxParallelToolCalls`、`drainTimeoutMs`）；`ClaudeRuntimeContext` 可选持有 `hostToolTurn`/tracker；不改 driver 工厂签名除非增加可选配置。
- `src/drivers/claude/capabilities.mjs`：实现并验收 L2.1 后：
  - `tools.hostBridge: 'full'`（仅当 §8 全部通过；否则 `'declared'`/`'none'`，不得虚报）；
  - `tools.parallelCalls`: 若 §8 并发测试证实安全调用并行且 exclusive 屏障生效，可置 `true`（否则保持 `false`）；
  - `tools.additionalContexts: false`（DSH `additionalContexts`/`concluded` 不注入 Claude loop；只记录诊断）；
  - `permissions.callIdCorrelation`: 保留 `true` 仅指 L1 native approval 的 `toolUseID→approval.callId`；文档注明 Host Tool 的 `dshCallId` 独立、不能与 Claude `toolu_*` 关联；
  - `compatLevel` 保持 `'L1'`（L2 还要求 `permissions.userQuestions: true` 等，不在 L2.1；`deriveCompatLevel` 仍返回 L1；manifest 合法）；
  - 更新 `test/drivers/claude-driver.test.mjs:78` 的期望（实现阶段）；`native.mcpServers` 仍 `false`（不开放用户 MCP 配置）。

---

## 6. 错误处理与取消机制

### 6.1 错误分类与映射

| 场景 | 位置 | 行为/结果 | 是否调用 DSH execute |
|---|---|---|---|
| `getAll(facade)` 抛错（registry unavailable/composition） | turn 启动 `hostToolTurn.start()` | `CLAUDE_HOST_TOOL_BRIDGE_FAILED`；不发送 prompt，turn 关闭为 error（走 send catch） | 否 |
| 重复 raw/wire name、snapshot 非法 | 快照构建 | 同上（fail closed，不覆盖、不静默改名） | 否 |
| 单工具名称非法/保留/重复跳过（非重复）/schema 不可转 | 快照构建 | 记入 `skipped`/诊断；不暴露该工具；其他工具可用 | 否 |
| `createSdkMcpServer` 构建抛错 | turn 启动 | `CLAUDE_HOST_TOOL_BRIDGE_FAILED`（不退回无工具运行） | 否 |
| MCP 参数 schema 校验失败 | MCP SDK `validateToolInput` | MCP 返回 `isError:true` 校验错误文本；handler 不调用 | 否 |
| stale/未知 raw name（不在快照） | handler | 受控 error CallToolResult；不调用 | 否 |
| DSH 业务失败（tool throw / `ToolArgsError` / guard deny / `UNKNOWN_TOOL` / `APPROVAL_*` / `TOOL_TIMEOUT`） | `ctx.tools.execute` 返回 `isError:true` | `[Host Tool error name/code] message`，MCP `isError:true`；模型可自行修正/继续 | 是（按 pipeline） |
| `ctx.tools.execute` 抛 `ToolBatchExecutionError` | execute 异常 | 尝试从 `error.partial.results` 按 `dshCallId` 找 partial；否则通用错误结果；`driver.raw` 诊断（脱敏）；不重试 | 可能已开始（按 partial 结算） |
| 非 text 结果块 | 结果投影 | 显式占位文本 + `isError:true`；记录 types；不静默丢弃 | 是 |
| MCP 请求取消 / 连接关闭 / turn abort / dispose | signal link | DSH `execute` 收敛为 `ABORTED`/`ABORTED_BEFORE_DISPATCH`/`APPROVAL_CANCELLED`；handler 返回受控结果（若连接仍在）；`waitForQuiescence` 后才关闭 turn | 已开始的 body 按 DSH 协作收敛 |
| 等待 quiescence 有界超时 | `waitForQuiescence` | 返回 false；记 `quiescence-timeout` 诊断；turn 仍按 abort/error 收尾（不能无限悬挂）；继续等待由 DSH/工具负责（已 abort 后不会再执行新调用） | 已 abort |

### 6.2 取消来源的汇聚

`fuseSignals` 合并三类 signal，任何一个 abort 都触发 DSH `ToolBatchInput.signal`：
1. **turn signal**：`ClaudeSessionRuntime` 的 `abortController.signal`——由 interrupt/cancel/turn 超时/dispose 触发（L1 已有，`session.mjs:228, 302-326, 343-407`）。
2. **bridge lifetime signal**：`ClaudeHostToolTurn._lifetime.signal`——`abort()`/`dispose()` 触发（turn 结束清理、桥错误兜底）。
3. **MCP per-request signal**：handler `extra.signal`——CLI/SDK `notifications/cancelled` 或连接关闭时由 MCP 协议层 abort（`@modelcontextprotocol/sdk/.../protocol.js:173-180, 338-343`）。

要求：
- 不依赖单一取消来源；即使 SDK/CLI 只发 `interrupt()/close()` 不发 MCP cancel，turn signal 也会取消 DSH 执行。
- DSH 不放弃已开始 body：必须等 `ctx.tools.execute` promise 结算（工具 cooperative 观察 `exec.signal`）后 handler 才结束；`ClaudeHostToolTurn.waitForQuiescence` 等待 scheduler + handler 全部结算。
- 已取消的调用不自动重试；每个 MCP `requestId`/handler 只调用一次 `ctx.tools.execute`。
- 取消原因只写入 DSH 既有错误码/状态；不伪造 `agent.error` 或 `turn.completed`；turn 原因由 session 既有路径决定（interrupted/cancelled→aborted，timeout→error）。

### 6.3 超时策略

- **DSH tool 超时权威**：`ToolDefinition.timeoutMs` 由 DSH `tools/execute` wrapper 实现，映射 `TOOL_TIMEOUT` 失败结果（`dsh-tool-call-timeout-policy/src/index.ts`）。
- **Claude MCP server 超时**：不设置 `createSdkMcpServer({ timeout })` / `McpSdkServerConfig.timeout`，也不设置 `MCP_TOOL_TIMEOUT` 环境变量；避免比 DSH 更短的硬超时。若宿主环境外部设置了 `MCP_TOOL_TIMEOUT` 导致 SDK 先取消，取消经 `extra.signal` 进入同一链路，DSH 返回 `ABORTED`；文档/诊断记录这一“先到者胜”语义。
- **审批超时**：Host Tool 审批不使用 `ClaudeApprovalBridge` 的 `PendingInteractionManager` timeout（它仅用于 Claude native `canUseTool`）；DSH `ApprovalService` 是唯一审批权威，其等待由 turn signal（interrupt/cancel/dispose/turn timeout）或 answerer 决定。turn 级默认 120s 超时会 abort turn signal，从而取消 pending DSH 审批。
- **有界收尾**：`drainTimeoutMs` 默认 15s（可配置）用于 cancel/dispose 时等待 quiescence；不与 DSH tool timeout 混用。若超时，记录诊断并按已 abort 状态收尾，不悬挂 UI/调用方。

### 6.4 与 L1 session 生命周期的精确顺序

必须修改/遵守的节点：
1. `send()`：创建 `hostToolTurn` 并 `start()` → `bindHostToolTurn` → `startQuery`；若 startQuery 抛错，finally 清理 host turn（abort+dispose+clear）。
2. `_pump` 的 `result` 分支（`session.mjs:141-148`）：`settleAll` 后、`adapter.ingest(result)` 前 `await hostToolTurn?.waitForQuiescence(drainTimeoutMs)`。
3. turn 超时回调（`:253-266`）：先 `hostToolTurn.abort()`，再结算 approval/host quiescence，再 `_closeTurn(error)`，再 `_stopActiveQuery()`（或先 abort query 再等待；保证 `turn/end` 不早于 host quiescence）。
4. `_doInterrupt`（`:343-370`）与 `_doCancel`（`:378-407`）：`markInterrupted`/`approvalBridge.settleAll` 后 `hostToolTurn.abort()`，`_stopActiveQuery()` 后（`abortController.abort()` 已触发）等待 `hostToolTurn.waitForQuiescence(CANCEL_SETTLE_TIMEOUT_MS 或 drainTimeoutMs)`，再 `_closeTurn({kind:'aborted'})`；既有 2s cancel settle 仍保留为整体上限（实现时可取 `min(drainTimeoutMs, 剩余上限)` 或统一配置，文档需记录实际值）。
5. `_closeTurnAsync`（`:182-185`）：若仍使用，同样先 settle approvals + abort/wait host tools。
6. `send` 的 `finally`（`:286-299`）：`clearHostToolTurn()` → `await hostToolTurn.dispose()`（幂等）→ 清空 `ctx.hostToolTurn`；`dispose()` 内部先 abort 再 wait 有界再 close server；必须在 `turnDone.resolve()` 前完成，确保后续 turn/其他 Session 不受影响。
7. `ClaudeRuntimeContext._disposeOnce`（`driver.mjs:86-104`）：`runtime.cancelForDispose()` 已走 host abort/wait；之后 `approvalBridge.dispose()`、`sdkClient.close()` 顺序保持。

---

## 7. 安全与权限边界

| 边界 | 契约 | 实现/证据 |
|---|---|---|
| 工具发现 | 只暴露 `ctx.tools.getAll(facade)` 对**同一 facade 对象**可见的工具；不读全局未作用域注册表；不修改 DSH 工具表 | M3 §2.4/§6；`dsh-tools/src/index.ts:373-389`；handler 不调用 `definition.execute` |
| 权限/审批唯一权威 | `ApprovalService` 是唯一审批者；host tool 的 `ask` 仅由 `ctx.tools.execute` 的 `serviceAsk` 触发；Claude 侧 `allowedTools` + `canUseTool` guard 仅为 transport-level allow，不产生审批记录、不授予 DSH 权限 | `pipeline.ts:568-609`；`approval-bridge.mjs` guard 设计；`sdk.d.ts:1903-1909, 1497-1501` |
| 禁止双审批 | host wire name 不入 `PendingInteractionManager`；`canUseTool` 对当前快照精确 wire name 直接 allow，不调 `approval.request`；`allowedTools` 精确名单避免 SDK 先弹审批 | §2.4、§5.6；测试断言恰一对 `approval/asked`+`approval/decided` |
| 执行路径 | 只能 `ctx.tools.execute({ calls, signal, agent: facade, maxParallelToolCalls: 1 })`；禁止直接 `definition.execute`/读取全局表/伪造 `toolStep` | §5.5；`dsh-tools/src/index.ts:556-576`；OpenCode M3 约束 |
| scope 隔离 | `facade` 同一对象用于 `getAll` 与 `execute.agent`；每 Session 独立 `ClaudeHostToolTurn`、快照、MCP server、scheduler；无跨 Session 共享 | 每 turn 新建；无全局单例；测试 H12/多 Session |
| 日志/脱敏 | bridge 诊断仅白名单字段；禁止 args/results/value/schema/credentials/headers/env；错误消息经 `redactClaudeText` 截断 ≤1000；快照摘要不含 schema/definition | §5.7；`errors.mjs:30-35` |
| 内容边界 v1 | MCP server 只注册快照合法工具；参数由 MCP/zod 校验；结果只投影 text；`image/file` 等非 text 显式占位并 `isError:true`，不静默丢弃；不暴露 DSH `value` | §5.8；M3 决议 |
| 工具名称/未授权 | 非法名称/保留 `run_code`/schema 不可转/重复 fail closed 或可见跳过；不自动重命名/截断；未在快照的 wire name 不执行 | §2.5、§5.3 |
| 无 callId 伪关联 | `dshCallId` 独立随机；Claude `toolu_*`/MCP `requestId`/审批 `id` 不互等、不配对；`permission.callIdCorrelation` 的 host-tool 局限明示 | §0.5；M3 B2.3.1 决议 |
| 原生隔离 | 不注册/修改全局 tools、不注册 pre/post/result hooks 或 guards、不改 `approval/policy`；Claude 内建工具仍走 L1 `canUseTool→DSH approval`；Native Driver 与 OpenCode Driver 不受影响 | `dsh-tools/src/events.ts`；仅 `getAll` 读取 + `execute` 调用 |
| 认证/配置隔离 | 继续 `settingSources: []`、`permissionMode: 'default'`；不读/写/记录凭证；host bridge 不开放用户 MCP 配置；`native.mcpServers` 保持 false | `driver.mjs:145-152`；L1 report §D |
| 能力诚实 | 只有测试通过才打开 `tools.hostBridge='full'`；`additionalContexts` 保持 false；`compatLevel` 仍 L1；不宣称跨进程 resume/Question/Image 等未实现能力 | §5.9；`protocol.mjs:315-333` |

**残余风险边界说明**：
- `allowedTools`/`canUseTool` 的 Claude 侧判断依赖 SDK 0.3.358 文档行为；即使未来行为变化，guard 也保证 host tool 不会触发 DSH 双审批；真正的执行仍受 DSH pipeline 控制。
- 模型可能看到 tool wire name 为 `mcp__dsh__<raw>`，与 Claude 内建工具（如 `Bash`）并存；两者是不同工具，不重命名、不替代；host tool 的 canonical `tool.started/completed/failed` 事件名保留 wire name（Claude native 视角），不伪造 DSH `tool/call`/`tool/result`（因不传 `log`）。
- Host Tool 的 `additionalContexts`/`concluded` 不在 Claude loop 中伪造注入；仅在诊断记录数量/标志，`tools.additionalContexts: false` 保持诚实。

---

## 8. 测试矩阵

> 全部 L2.1 自动化测试使用真实 DSH 0.3.0-rc.5 Host + 真实 `ExternalAgentFacade` + 真实 `ApprovalService` + 真实 `@modelcontextprotocol/sdk` Client/InMemoryTransport（测试 fake SDK 模拟 Claude query 消息/工具调用）；不调用真实付费模型。真实官方 SDK smoke（可选）单独列出、不冒充自动化证据。

| ID | 场景 | 关键断言 |
|---|---|---|
| H01 发现与命名 | 注册多个 DSH Host Tool（含 `ralph-loop` 等）；fake SDK 获取 `options.mcpServers.dsh` 并用 InMemory MCP Client `listTools` | 仅 `getAll(facade)` 可见工具；tools/list name 为 raw；`options.allowedTools` 为精确 `mcp__dsh__<raw>`；description/inputSchema 等价；`alwaysLoad` 生效；空快照不传 `mcpServers`/`allowedTools` |
| H02 schema 往返 | 覆盖 object/nested/required/additionalProperties/enum/const/oneOf/array/integer/annotations/空参数 | MCP 校验接受合法参数、拒绝缺失 required/类型错误且 handler/DSH 不被调用；转换失败的工具进入 `skipped` 且不注册 |
| H03 名称边界 | 非法字符/超长（>54）/空名/`run_code`/重复 raw name/参数非 object schema | 非法/保留/无 schema 可见跳过并记录原因；重复名整个快照 fail closed；不重命名/截断 |
| H04 执行成功 | fake SDK 调 `mcp__dsh__<raw>`（经真实 MCP Client）→ DSH tool body 记录参数/exec.agent/exec.signal | body 执行一次且参数正确；`ctx.tools.execute` 被调用且 `agent===facade`、`calls[0].id===dshCallId`、`arguments` 为 JSON 字符串、`maxParallelToolCalls===1`、无 `log`/`toolStep`；`tools/result` 观察者触发；MCP 返回 text `isError:false`；canonical tool 事件存在且 DSH 无 `tool/call`/`tool/result` 持久事件 |
| H05 结果投影 | text 多块；DSH failure with `error.info{name,code}`；空 content；非法 result | text 拼接正确、`isError` 正确、错误文本含 `[Host Tool error name/code]`；不泄露内部 `value/meta`；非法结果返回受控错误 |
| H06 非 text 内容 | DSH 返回 `image`/`file`/未知 block（混合 text） | 不静默丢弃；每块有显式占位文本 + 汇总文本；`isError:true`；诊断 `unsupportedContent` 准确；不泄露附件二进制/路径 |
| H07 审批 allow | DSH `pre-execute` 返回 `ask`，answerer `allowed-once` | `approval/asked`+`approval/decided` 恰一对且同 id；`decided` 在 tool result/turn/end 之前；body 仅 decided 后执行；Claude 侧 `canUseTool` 未调用（或若 fake 强制调用则 guard 不产生 DSH 审批） |
| H08 审批拒绝/取消/不可用 | `rejected`/`cancelled`/`unavailable`、`policy=never`、无 answerer | body 不执行；返回值 `isError:true` 且码/信息对应 `APPROVAL_REJECTED/CANCELLED/UNAVAILABLE`；审批对恰一对；无 second approval；turn 正常收敛 |
| H09 无双审批/guard | fake SDK 在 `allowedTools` 之外额外模拟对 host wire name 调 `canUseTool`；再模拟对 Claude 内建工具调 `canUseTool` | host wire name：guard 返回 allow 且不调用 `ApprovalService`/不写 `approval/asked`；随后 execute 内 DSH ask 只产生一套审批；内建工具仍走 L1 审批正常 |
| H10 执行中取消 | host tool body 长执行（可取消 loop）中途 `interrupt()` / `cancel()` / `dispose()` | `exec.signal.aborted===true`；body 观察到 abort 并 quiesce；`ctx.tools.execute` 返回 `ABORTED`（或 before-dispatch）；`turn/end` 不早于 quiescence；无悬挂；下一 turn 正常 |
| H11 审批中取消 | DSH 审批 pending 时中断/取消/dispose | 审批 signal abort → outcome `cancelled` → `approval/decided(cancelled)` → 工具失败结果 → 不执行 body → turn 以 aborted 收敛 |
| H12 MCP 请求取消 | InMemory MCP Client 发送请求后触发 `extra.signal` abort / 关闭连接 | `ctx.tools.execute` signal abort；等待 DSH 结算；handler 不抛出未处理异常；诊断记录 aborted |
| H13 超时 | DSH tool 声明 `timeoutMs: 50` 且 body 观察 signal；另验证无 SDK 额外 timeout | 返回 `TOOL_TIMEOUT` 失败结果映射 `isError:true`；不等待默认 120s；body quiesce；server config 无 `timeout` |
| H14 并发调度 | 同一 turn 并发调用两个 host tool：A、B 均 `isConcurrencySafe:true`；C unsafe；设置 maxParallel=2 | safe 可并行（时间/计数验证 ≤2）；unsafe 形成 exclusive 屏障；结果按各自 MCP 请求返回不串；每调用独立 `dshCallId`；不同 Session 调度独立 |
| H15 工具目录变化边界 | turn 内 register 新工具 / disposer 移除已有工具；turn 结束再发新 turn | 当前 turn tools/list 不变；被移除工具调用得到 `UNKNOWN_TOOL`/错误结果不执行；下一 turn `getAll` 重新快照，新工具可见、旧工具消失；旧历史 wire name 调用错误 |
| H16 多 Session 隔离 | 两个 Claude Session 不同 scope/tools；A 执行/审批/取消/dispose | A 看不到 B 的工具；B 看不到 A；A 取消/dispose 不影响 B；各自 MCP server/facade/scheduler 独立；无跨 session 事件 |
| H17 Native/OpenCode 隔离 | L2.1 期间同时运行 Native 工具与 Claude session；全量历史测试 | Native 工具/审批行为不变；OpenCode driver 测试不变；无全局 hook/工具表修改 |
| H18 诊断/脱敏 | 工具参数/结果/错误含 `sk-...`/Bearer/敏感字符串；触发失败/跳过 | `driver.raw`/plugin records/`snapshot()` 不含 args/results/value/凭证；错误文本已脱敏；仅白名单字段；`interactions` 上限 20 |
| H19 L1 回归 | 现有 24 Claude tests + 全量 `node --test` | L1 文本/审批/取消/dispose/manifest 全通过（仅更新 hostBridge 能力期望）；全量回归通过 |
| H20 能力/manifest | `validateDriverManifest`/`deriveCompatLevel` | `hostBridge` 更新为真实值；`compatLevel` 仍 L1（`userQuestions:false`）；`additionalContexts:false`；capabilities 校验 0 issue |
| H21 真实 SDK smoke（可选，需批准/成本） | 扩展或新建真实 SDK 实验：让模型调用一个无害 host tool（如 `host_ping`）并断言 `ctx.tools.execute` 被调用/结果返回/审批或无审批符合 | 仅在用户批准付费调用后执行；记录为独立真实证据、不用于替代自动化；未执行前文档不得声称“真实 Claude 调用 host tool 已验证” |

**fake SDK 扩展要求（实现阶段）**：`test-support/claude.mjs` 需在 call/options 上记录 `mcpServers`/`allowedTools`；提供 helper 通过真实 MCP SDK Client + InMemoryTransport 连接 `options.mcpServers.dsh.instance`（不绕 MCP 协议层），可 `listTools()`、`callTool()`、模拟并发、模拟取消/关闭连接、模拟（或不模拟）canUseTool 权限检查；提供 `createSdkMcpServer`（复用官方导出或等价）。测试必须使用真实 DSH tools service/approval service，不 mock `ctx.tools.execute` 核心语义。

---

## 9. 分阶段实施计划（批准后执行；本轮不实施）

| 阶段 | 内容 | 出口标准/测试 | 涉及文件 |
|---|---|---|---|
| **P0 审批** | 人工批准本设计文档；确认 in-process MCP + `zod` 直接依赖方案、能力值、是否运行真实付费 smoke、L1 是否 push | 明确批准记录；未批准不写代码 | 仅文档 |
| **P1 纯模块 + 依赖** | `package.json` 增加 `zod` 直接依赖（lock 版本 4.6.7 不新增包）；实现 `host-tool-snapshot.mjs`、`host-tool-result.mjs`；定义常量/跳过规则/digest/summary | 单元测试 H01-H06 的纯函数部分（可独立运行，无需 SDK 加载）；schema roundtrip 覆盖 DSH 子集；`node --test` 新增用例通过 | `package.json`、`package-lock.json`、`src/drivers/claude/host-tool-*.mjs`、`test/drivers/claude-host-tool-*.test.mjs` |
| **P2 Bridge 核心** | 实现 `host-tool-bridge.mjs`（`ClaudeHostToolTurn`、scheduler、MCP server 构造、handler、诊断/projection）；扩展 fake SDK 的 MCP client 能力与 `createSdkMcpServer` | H01-H06 集成测试（真实 DSH host + 真实 MCP Client）通过；执行只经 `ctx.tools.execute`、无 log、结果映射/脱敏正确 | 同上 + `test-support/claude.mjs` |
| **P3 生命周期/审批/取消/并发** | 接入 `sdk-client.mjs`（mcpServers/allowedTools/createSdkMcpServer）、`approval-bridge.mjs`（host guard）、`session.mjs`（turn 级创建/等待/quiescence/清理）、`driver.mjs`（配置传递）、`errors.mjs`（`CLAUDE_HOST_TOOL_BRIDGE_FAILED`） | H07-H19 全通过；审批顺序/单审批/取消/超时/并发/多 Session/Native 隔离；L1 24 测试和全量回归通过（仅更新能力期望） | `src/drivers/claude/*`、`test/*` |
| **P4 能力与文档 + 提交** | 更新 `capabilities.mjs`（`hostBridge` 真实值等）与 L1 测试期望；新增 L2.1 实现/验收报告；更新 M4 README/实施计划；按逻辑拆分 commit（不混入 L2.2/L2.3）；不 push（除非用户确认） | H20 通过；全量 `node --test` PASS；工作区干净；审查无敏感信息/日志入库；提交报告等待人工验收 | `docs/m4/*`、`capabilities.mjs`、测试 |

**实现文件建议（最小改动面）**：
- 新增：`src/drivers/claude/host-tool-snapshot.mjs`、`host-tool-result.mjs`、`host-tool-bridge.mjs`；
- 修改：`src/drivers/claude/{sdk-client,session,approval-bridge,driver,capabilities,errors,index}.mjs`（`index.mjs` 按需导出 host tool 常量/类供测试）；
- 测试：`test/drivers/claude-host-tool.test.mjs`（或按 snapshot/result/bridge/lifecycle 拆分）；`test-support/claude.mjs` 扩展；
- 文档：`docs/m4/m4-l2-host-tool-bridge-design.md`（本文件）、实施后的 L2.1 report、`docs/m4/README.md`、`docs/m4/m4-claude-driver-implementation-plan.md`；
- **不修改**：OpenCode/M3 已验收生产模块、Native Driver、DSH 包、根 README（除非 L2.1 完成后需要更新状态，另行确认）。

提交建议（P4 时）：
1. `feat(claude): add host tool snapshot and result projection`（P1）
2. `feat(claude): add per-turn in-process MCP host tool bridge`（P2）
3. `feat(claude): wire host tool bridge lifecycle and approval guard`（P3）
4. `docs(m4): L2.1 host tool bridge implementation and acceptance report`（P4）
（L1 现有 4 commits 保持不 squash；L2.1 不混入 L2.2/L2.3。）

---

## 10. 风险及未解决问题

| 编号 | 风险/问题 | 证据/影响 | 处理建议/待决 |
|---|---|---|---|
| R1 | `zod.fromJSONSchema` 转换保真度 | 实测 DSH 子集可往返；但会加 `$schema`/`additionalProperties:{}`/integer 安全范围；`not`/`if-then` 不支持（DSH 本身也不允许） | 实现时对所有真实 DSH 工具 schema 跑 roundtrip 单测；转换失败 skip + `skipped` 诊断；若发现不可接受失真，回退方案 B（loopback HTTP MCP）或人工评审特例 |
| R2 | in-process MCP 工具在真实 Claude CLI 中的权限默认行为 | SDK 文档明确 `allowedTools` 自动允许、`canUseTool` 每工具调用；但 CLI 实现不可在源码中逐行验证（内嵌二进制） | 已采用 `allowedTools` + `canUseTool` host guard 双保险；实现阶段建议（若用户批准）用真实 SDK smoke H21 验证一次；不以未运行的真实 smoke 作 PASS 声明 |
| R3 | 工具目录动态变化 | 每 turn 快照，turn 内不刷新；被移除工具调用失败；新工具下一 turn 才可见 | 接受为 v1 安全边界语义（与 M3 决议一致）；文档/测试明确；若未来需要热更新再评估长驻 query + `setMcpServers`（不纳入 L2.1） |
| R4 | 取消信号传播不完全（CLI 未发 MCP cancel） | MCP SDK 协议层支持 `extra.signal`；但 CLI 行为不能保证 | turn abort signal + lifetime signal + extra.signal 三者合并，且 `waitForQuiescence` 依赖 DSH promise 结算；H10-H12 覆盖；即使无 cancel notification 也能取消 |
| R5 | 工具名长度/字符预算假设 | 采用 raw ≤54（总长 ≤64）；MCP SDK 允许 128 且仅告警；Claude SDK 解析 `mcp__server__tool` 无显式长度检查（`sdk.mjs:193`） | 保守 64 总长兼容既有 Anthropic 工具命名习惯；H03 覆盖跳过；如后续确认 Claude 支持更长可放宽（不影响现有语义） |
| R6 | `mcpServersDelivery` 默认 `'initialize'` 需 Claude Code ≥2.1.326 | 内嵌 2.1.358 满足；用户显式 `pathToClaudeCodeExecutable` 旧版本会启动失败（SDK 有明确错误） | 保持默认 `'initialize'`；L1 生产不设置旧 executable；文档记录；如果未来支持自定义 executable，需版本检查或显式 `mcpServersDelivery:'argv'`（会暴露配置参数，不推荐） |
| R7 | `alwaysLoad` 是否被 CLI 完整支持 | 文档称 applied via `_meta['anthropic/alwaysLoad']`；bundled 2.1.358 应支持 | 真实验证工具可见性；若 CLI 忽略，模型可能仍需 ToolSearch；可接受但需在报告注明，或回退设置 `tools`/prompt 说明（需额外评审） |
| R8 | `additionalContexts`/`concluded` 不透传 | Claude loop 无可注入钩子；M3 已确立 v1 不伪造用户消息 | 记录诊断计数；`tools.additionalContexts:false`；不宣称支持；未来另行设计 |
| R9 | Host Tool callId 关联缺失 | 无法将 Claude `toolu_*` ↔ DSH `dshCallId`/审批 `id` 可靠关联；MCP requestId 仅诊断 | 不伪关联（独立生成 `dshCallId`/`interactionId`）；Host Tool 审批的 `approval/asked.callId` 是 `dshCallId`；文档/capability 注意 `callIdCorrelation` 的限定 |
| R10 | Host Tool 审批等待无独立超时 | `ApprovalService.decide` 等 answerer/signal；DSH timeoutMs 不覆盖审批阶段 | 不添加桥侧 approval timeout（避免破坏 DSH 权威）；由 turn interrupt/cancel/dispose/turn 120s 超时取消；如需审批超时应改 DSH 策略/UI 而非在 Claude Bridge 私加 |
| R11 | 新增 `zod` 直接依赖需批准 | 已是 SDK/MCP 传递依赖与 peer；包体已安装；lock 版本 4.6.7 | 批准后仅改 `package.json`/lock root 记录；不新增下载包；若否决则走方案 B |
| R12 | 每 turn in-process MCP server instance 清理/内存 | Query cleanup 关闭 transport；我们额外 `instance.close()` best-effort；fake 测试无法验证真实子进程退出后的资源 | 实现阶段在真实 SDK smoke（若批准）检查 dispose 后无残留/无未处理 rejection；`dispose` 幂等 + 有界等待；per-turn 丢弃引用 |
| R13 | 真实 Claude 模型调用 Host Tool 尚未真实验证 | L2.1 当前仅设计；fake SDK + 真实 MCP Client 测试证明协议链路，但不证明真实 Claude Code 子进程的权限/工具发现/超时行为 | 自动化测试覆盖协议与 DSH 权威；真实付费 smoke H21 作为独立可选项等待用户批准；未运行前不宣称真实调用 PASS |
| R14 | 结果内容超大/文本注入 | DSH content 直接作为 tool result 文本给 Claude；未截断；错误/诊断已脱敏 | 保持与 DSH/OpenCode 一致；不做静默截断；如需上限作为后续技术债；确保诊断不记录结果文本 |

### 已批准决策与后续待确认项（2026-12-25 更新）

1. **方案选择**：已批准 §3 方案 A（SDK in-process MCP + `zod@4.6.7` 精确直接依赖）；不采用 loopback HTTP MCP 方案 B。
2. **能力值（附条件）**：初始保持 `tools.hostBridge: 'none'`、`compatLevel: 'L1'`；H01–H21 全部通过后才允许将 `tools.hostBridge` 设为 `'full'`，`compatLevel` 仍保持 L1。并发初始内部配置 `maxParallelToolCalls = 1`；协议中 `tools.parallelCalls` 为 boolean，只有并发测试证明安全后才允许声明为 `true`。
3. **真实 SDK smoke**：已批准一次最小真实调用（无害 `host_ping`、单 Session 单 turn），用于验证真实 SDK → MCP → `ctx.tools.execute` → 结果返回、审批唯一性、结果映射、dispose 清理与日志脱敏；不得扩展为批量付费测试。
4. **L1 push**：已批准并执行；L1 四个 commit 已通过独立发布分支 `release/m4-l1-claude-driver`（`a1fc063`）推送，未混入 L2.1 文档/代码提交。
5. **实施启动**：已批准按 §9 从 P1 开始分阶段实施；P1 已完成并提交（`ce31d1e`），P2+ 按阶段授权继续，不提前进入 L2.2/L2.3。
