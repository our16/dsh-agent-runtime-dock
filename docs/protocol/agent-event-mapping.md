# Agent Driver 事件映射标准表

> **状态**：v1.1（2026-12-26），对齐 `dsh-agent-runtime-dock@1.4.0`、`CONTRACT_VERSION = 0.1.0` 与宿主基准 DSH `0.4.0-rc.1`（1.4 补充 inbox 投影/事件、模型选择恢复语义、OpenCode 原生 callId 与 Host Tool 限制）。
> **适用范围**：外部 Driver（Claude、OpenCode）原生事件 → Canonical Event → DSH Session 事件 / live 通知 / plugin 记录。
> **配套文件**：`docs/protocol/agent-driver-interface.md`（Driver 标准设计接口定义）。
> **实现来源**：`src/protocol.mjs`、`src/drivers/claude/event-adapter.mjs`、`src/drivers/opencode/event-adapter.mjs`、`src/runtime/external-agent-facade.mjs`、`docs/schemas/agent-events.d.ts`。

---

## 1. 分层与总规则

### 1.1 三层映射

| 层 | 输入 | 输出 | 实现 | 约束 |
|---|---|---|---|---|
| Layer 1：Native → Canonical | Claude SDK message；OpenCode SDK 事件 | 零个或多个 Canonical Event 输入（`{ type, payload, native }`） | `mapClaudeSdkMessage()`、`mapOpenCodeEvent()` | 纯函数，不修改 Host 状态；未知/不支持的原生事件保留为 `driver.raw` |
| Layer 2：Envelope | Canonical Event 输入 + 会话上下文 | 规范化 `CanonicalEventEnvelope` | `normalizeCanonicalEvent()`、`validateCanonicalEvent()` | 由 adapter 分配 `seq`、`eventId`、`timestamp`；非法事件记录到 `invalidCanonicalEvents` 并丢弃 |
| Layer 3：DSH Projection | Canonical Envelope | DSH Session 持久事件、live Agent 通知、`plugin:` 记录 | `ClaudeDshEventProjection`、`DshEventProjection`（OpenCode） | 只写 DSH 已知事件类型或 `plugin:agent-driver/*` 记录；不伪造 DSH 事件 |

### 1.2 Canonical Event 信封

| 字段 | 类型 | 规则 |
|---|---|---|
| `version` | `1` | 固定为 `1` |
| `eventId` | `string` | 全局唯一；由 `normalizeCanonicalEvent()` 生成 UUID |
| `sessionId` | `string` | 所属 DSH Session id |
| `driverId` | `string` | 当前 Link/Driver id（`claude` / `opencode`） |
| `nativeSessionId` | `string \| null` | 原生会话 id；Link 未建立完成前为 `null` |
| `turnId?` | `string` | 可选；turn 级关联 id |
| `step?` | `number` | 可选；非负安全整数 |
| `seq` | `number` | 每个 adapter 内单调递增的非负整数 |
| `timestamp` | `number` | Host 时钟，epoch ms；原生时间信息留在 `native.raw` |
| `type` | `CanonicalEventType` | 29 种规范事件之一（见第 2 节） |
| `payload` | `object` | 事件负载；必填字段由 `validateCanonicalEvent()` 校验 |
| `native?` | `DriverNativeRef` | `{ runtime, type, id?, raw? }`；`runtime` 与 `type` 必须为非空字符串 |

### 1.3 持久化与投影规则

1. **只追加 DSH 已知事件**：投影层通过 `session.append()` 写入的持久事件仅限 `turn/start`、`user/message`、`step/start`、`step/end`、`assistant/message`、`tool/call`、`tool/result`、`turn/end` 等已知类型；不得修改 DSH 的已知事件集合。
2. **live-only 不直接持久化**：`agent/assistant-stream`、`agent/status`、`agent/error` 以及流式 delta 通知是 live 通知；最终文本/推理/工具调用在 commit 时写入 `assistant/message` 与 `tool/call`。
3. **工具调用顺序约束**：DSH 格式校验要求 `tool/call` 只出现在同一 step 的 `assistant/message` 已声明的 `tool-call` block 上；因此原生 `tool.started` 先进入 pending buffer，在 assistant 响应或 step 提交时一并写出 `assistant/message`（含 `tool-call` block）与 `tool/call`。结果先到则暂存，动作激活后立即补写 `tool/result`。
4. **审批/问题由 DSH 服务负责**：`approval/asked`、`approval/decided` 只由 DSH `ApprovalService` 写入；外部 Driver 的 bridge 只发出 canonical `tool.approval.required` / `tool.approval.resolved` 或 `user.question.*`，再调用 DSH 服务。投影层不写这些审计事件。
5. **`model/selection` 由模型控制器写入**：`agent.model.select()` 通过 `facade.session.append('model/selection', ...)` 持久化，不经过事件投影；下一 turn 由 `prepareTurn()` 预检并提交 Model Binding。1.4 起恢复/重启只以最新成功提交的 Model Binding 为准，历史未提交/失败的 `model/selection` 不重放；同进程 live selection 仍可重试（见 §5.4）。
6. **未知事件永不伪造 DSH 类型**：未知/未处理的 native 消息、SSE 事件、诊断事件统一映射为 `driver.raw`，投影为 `plugin:agent-driver/*-raw` 记录，保留脱敏后的原生 raw。
7. **`plugin:` 记录只允许扩展**：Driver 扩展记录类型必须为 `plugin:${string}` 且作为 ignorable 记录写入；Dock 自身只写 `plugin:agent-driver/session-link`。
8. **失败隔离**：Layer 3 的单事件投影异常被包含，不中断事件泵；Layer 2 校验失败事件进入 `invalidCanonicalEvents`，不产生 DSH 事件。
9. **inbox 持久事件仅限已知 `agent/inbox/spliced`（1.4）**：`ExternalDurableInbox` 通过 `facade.session.append('agent/inbox/spliced', ...)` 写队列变更/claim，并增量 fold 同一事件；折叠语义与 DSH `inbox` 投影一致；`agent/inbox/inserted|claimed|discarded` 为 facade 逐消息发出的 live 事件，不持久化；详见 §2.4 / §5.4。
10. **OpenCode 原生 callId 关联（O9，1.4）**：`session.tool.*` 的 `data.id` 与 `permission.asked.source.id` 是同一原生 callId；投影到 DSH `tool/call`、`tool/result`、assistant `tool-call` 与 `approval/asked.callId`。MCP Host Tool 的 `tools/call` 不携带该 id，保持 `ocCallId:null` / `ocCallIdBinding:'unavailable'` 与独立 `dshCallId`，不得以 name/FIFO 推断；详见 §4.1。
11. **live options 不是事件**：`facade.options` 是只读实时访问器，按 `model.current()` / 当前有效 Binding 重新计算；不产生 Session 事件，不得包含 secret。

### 1.4 脱敏与大小限制

| Driver | 规则 |
|---|---|
| 通用 | 不得把模型凭证、API key、Bearer token 写入事件 payload、plugin 记录、Link、Model Binding、日志或错误消息；凭证仅在 Runtime 启动/请求时瞬时注入 |
| Claude | `sanitizeNativeRaw()` 限制递归深度 10、数组 256 项、对象 128 字段，长 base64 `data` 字段替换为 `[REDACTED_BASE64]`；文本 redact `sk-*` 与 `Bearer *`；控制/tool 记录使用 `sanitizeSecrets()` / `redact()`，JSON 上限 16000 字符 |
| OpenCode | `cloneJson()` 限制递归深度 6、数组 64 项、对象 64 字段；`redact()` 脱敏已知 secret 字符串、`sk-*`、`Bearer *`、data URL base64 与长 base64 字段，文本上限 16000 字符 |
| 媒体内容 | Claude 的 image/document block 只记录 `mediaBlockSummary()`（类型、来源类型、MIME、字节数），不把 inline base64 写入事件 |

---

## 2. Canonical 事件总表（Native → Canonical → DSH）

> 图例：`—` 表示当前 Driver 不产生该来源；`reserved` 表示 canonical 类型保留但当前外部 Driver 无发射路径。

### 2.1 会话与生命周期

| Canonical 事件 | 语义 | Claude 原生来源 | OpenCode 原生来源 | DSH 投影（durable / live） | 备注 |
|---|---|---|---|---|---|
| `session.started` | 会话新建完成 | — | — | 保留；会话生命周期由 DSH `SessionStore` 与 Link 管理 | 当前不投影 |
| `session.resumed` | 会话恢复完成 | — | — | 保留；恢复由 Dock `resume` / `createFromData` 管理 | 当前不投影 |
| `session.disposed` | 会话释放 | — | — | 保留；由 handle / facade `dispose()` 生命周期管理 | 当前不投影 |
| `session.error` | 会话级致命错误 | — | — | 保留；turn/step 失败使用 `agent.error` + `turn.completed` | 当前不投影 |
| `agent.started` | Agent 开始 | — | — | 保留；registry 发布 `agent/created` | Driver 不伪造 |
| `agent.status.changed` | `idle` / `running` 切换 | — | — | live `agent/status`；无 durable | 1.4 起由 `ExternalAgentFacade` 阶段机（`_setPhase`）直接分发；maintenance 期间公开 status 保持 `idle`；`emitStatus()` 仅为 deprecated no-op |
| `agent.idle` | Agent 空闲 | — | — | 保留；`whenIdle()` 与 facade status 管理 | 当前不投影 |
| `agent.error` | step/turn 失败 | `result` 错误（`is_error` 或非 `success` subtype），code=`CLAUDE_EXECUTION_FAILED` | `session.execution.failed` | live `agent/error`；随后 `turn.completed` 的 error reason 持久化为 `turn/end` | 不单独持久化 `agent.error` |
| `turn.started` | 开启 turn | 由 `projection.beginTurn()` 直接写 DSH 事件（`autoBoundaries` 抑制 canonical 边界） | 同 Claude；纯映射虽有 `session.execution.started`，但 `autoBoundaries` 抑制 | durable `turn/start`；lifecycle plugin 记录（canonical 模式） | 当前 turn 边界由 Driver 直接调用 `projection.beginTurn()` |
| `step.started` | 开启 step | 由 `beginTurn()` / `beforeSdkAssistantResponse()` 直接写 DSH 事件 | `session.step.started` 触发 `beforeNativeStep()` 后直接写 DSH 事件；canonical 被抑制 | durable `step/start` | 当前 step 边界由投影直接维护 |
| `step.completed` | 关闭 step | — | — | reserved；实际关闭通过 `step/end` 写于下一响应、step 结束或 turn 结束 | 无当前发射路径 |
| `turn.completed` | turn 结束 | `result` 成功/错误/被中断；以及 Driver 控制面兜底 `emitCanonical('turn.completed')` | `session.execution.succeeded` / `failed` / `interrupted`；以及控制面兜底 | durable：开放 step 先写 `step/end`，随后写 `turn/end`（`reason`）；lifecycle plugin 记录 | 结束原因持久化；每 turn 只接受一次 |
| `user.message` | 用户输入 | 由 `projection.beginTurn()` 直接追加 `user/message` | 同 Claude | durable `user/message` | canonical 类型保留；当前 Driver 直接追加 |

### 2.2 消息、推理与输入

| Canonical 事件 | 语义 | Claude 原生来源 | OpenCode 原生来源 | DSH 投影（durable / live） | 备注 |
|---|---|---|---|---|---|
| `agent.message.delta` | 文本增量 | `stream_event` → `content_block_delta` / `text_delta` | `session.text.delta` | live：`agent/assistant-stream` 的 `chunk`（`text-delta`）；无 durable | 最终文本在 commit 时进入 `assistant/message` |
| `agent.message.completed` | 文本 block 完成 | `assistant` message 的 `text` block | `session.text.ended` | 暂存 `pendingBlocks`；在响应/step/turn 结束时 commit 为 `assistant/message`（含 `stream` 快照）并发出 stream `end(committed)` | `payload.content` 必须为 `ContentBlock[]` |
| `agent.reasoning.delta` | 推理增量 | `stream_event` → `content_block_delta` / `thinking_delta` | `session.reasoning.delta` | live：`agent/assistant-stream` 的 `chunk`（`reasoning-delta`）；无 durable | 不单独持久化 delta |
| `agent.reasoning.completed` | 推理 block 完成 | `assistant` message 的 `thinking` block | `session.reasoning.ended` | 暂存为 reasoning block，commit 时写入 `assistant/message` | 与文本同一 stream 聚合 |
| `input.steered` | steer/inject 已投递 | 控制面 `emitCanonical('input.steered')`（steer 成功投递时） | `session.inbox.delivered`（仅已追踪的 steer；未追踪则 `driver.raw`） | 无 DSH known event；写 `plugin:agent-driver/control` 记录 | 需 `turnId`、`steerSeq`、`mode`、`status` 等必填字段；1.4 起 steer/inject 先经 facade 持久 inbox 排队，交付后再发 canonical `input.steered`；inbox 生命周期事件见 §2.4 |
| `execution.interrupted` | 执行被中断 | `result` 且 adapter `state.interrupted === true`；取消原因来自 `cancelReason` | `session.execution.interrupted`；Driver interrupt 兜底 `emitCanonical('execution.interrupted')` | 无 DSH known event；写 control plugin 记录；通常紧跟 `turn.completed(reason=aborted)` | OpenCode 取消原因可被 Driver 明确 `cancelReason` 覆盖 |

### 2.3 工具、审批与问题

| Canonical 事件 | 语义 | Claude 原生来源 | OpenCode 原生来源 | DSH 投影（durable / live） | 备注 |
|---|---|---|---|---|---|
| `tool.started` | 原生工具调用开始 | `assistant` message 的 `tool_use` block | `session.tool.called` | pending buffer；commit 时写 `assistant/message` 的 `tool-call` block 与 durable `tool/call`；同时写 tool plugin 记录 | `origin:'native'`；`callId` 必须非空 |
| `tool.arguments.delta` | 工具参数增量 | `stream_event` → `content_block_delta` / `input_json_delta` | — | Claude：无 durable，写 `claude-tool` + `control` plugin 记录；OpenCode 若收到则落入 raw 记录 | 仅 live 诊断 |
| `tool.completed` | 原生工具成功 | `user` message 的 `tool_result`（非错误） | `session.tool.success` | 若 call 已激活则追加 durable `tool/result`（`isError:false`）；若结果先到则缓存；写 tool plugin 记录 | 结果内容转换/截断为 `ContentBlock[]` |
| `tool.failed` | 原生工具失败 | `user` message 的 `tool_result`（`is_error:true`）；或 `system.permission_denied` | `session.tool.failed` | 若 call 已激活则追加 durable `tool/result`（`isError:true`）；若结果先到则缓存；写 tool plugin 记录 | `payload.error.message` 必须存在 |
| `tool.cancelled` | 工具取消 | — | — | reserved；turn 结束/中断时由投影对未完成激活调用补写 `tool/result(isError:true)`；若显式收到 canonical 则落 raw 记录 | 当前无独立发射路径 |
| `tool.approval.required` | 原生审批请求 | Claude `canUseTool` 由 Approval Bridge 直接请求 DSH ApprovalService；不产生该 canonical 事件 | `permission.asked` | 无 DSH known event（由 ApprovalService 写 `approval/asked`）；Claude 写 control plugin 记录；OpenCode 写 `opencode-tool` 记录 | 需 `requestId`、`origin`、`toolName`；Driver 不自行写 approval 审计 |
| `tool.approval.resolved` | 审批结果 | Approval Bridge 控制面 `emitCanonical`（outcome/decision） | `permission.replied` 映射（按 `nativeRequestId` 去重）+ Approval Bridge `emitCanonical` | 无 DSH known event（由 ApprovalService 写 `approval/decided`）；写 control plugin 记录 | `outcome` 仅允许 `allowed-once` / `rejected` / `cancelled` / `unavailable` |
| `user.question.required` | 向用户提问 | Question Bridge 控制面 `emitCanonical`（AskUserQuestion） | `form.created` | 无 DSH known event；写 control + question plugin 记录；实际提问经 `ctx.userQuestions.ask` | `requestId` 非空，`questions` 非空数组 |
| `user.question.answered` | 用户已回答 | Question Bridge 控制面 `emitCanonical` | Question Bridge 控制面 `emitCanonical` | 无 DSH known event；写 control + question plugin 记录 | 回答写回原生 Runtime（`form.reply` 等） |
| `driver.raw` | 未知/诊断原生事件 | 未知 SDK message、`system.*`、不支持的 block、Driver 诊断 | 未知 SSE 事件、Bridge 诊断、状态不一致 | durable：`plugin:agent-driver/claude-raw` / `plugin:agent-driver/opencode-raw` 记录；无 DSH known event | 保留脱敏后的 `native.raw`；任何未知事件不得伪造 DSH 类型 |

### 2.4 非 Canonical 的 Facade / 宿主生命周期事件（1.4）

Facade 层的 inbox、model 与 live options 不属于 Layer 1–3 canonical 映射；由 `ExternalAgentFacade` / `ExternalDurableInbox` 按 DSH 官方契约直接读写 Session 日志并分发 live 通知：

| 事件/接口 | 类别 | 写入方/触发 | 持久化 | 说明 |
|---|---|---|---|---|
| `agent/inbox/spliced` | DSH 已知 Session 事件 | `ExternalDurableInbox` 命令 API（append/prepend/replace/remove/splice/clear/cancel）与 claim/`restoreInterrupted` | durable | 唯一 inbox 持久事件；payload `{ target:'next-turn'|'next-step', start, removedCount?, inserted: UserMessage[], outcome?:'canceled' }`；官方 `inbox` 投影与 facade 增量 fold 保持一致；不新增事件类型 |
| `agent/inbox/inserted` | live | 每次插入逐消息 | 否 | `{ message }` |
| `agent/inbox/claimed` | live | primary claim（`runtime.send` 前）或 turn 内 steer/inject 交付后 | 否 | `{ message, turn }`；`turn` = 此前 `turn/start` 数 + 1 |
| `agent/inbox/discarded` | live | remove/replace/clear/cancel 删除 pending 消息 | 否 | `{ message }`；replace 先 discarded 旧消息再 inserted 新消息 |
| `model/selection` | DSH 已知 Session 事件 | 模型选择控制器 `select()` | durable | 只写用户意图；恢复不重放未提交/失败记录；详见 §5.4 |
| `agent/status` | live | `ExternalAgentFacade` 阶段机 | 否 | maintenance 期间保持 `idle`，不发出 running 通知 |
| `agent/error` | live | facade `_driveTurn` / next-step 交付失败（仅 turn 仍活跃时） | 否 | 错误原因由 `turn/end` 持久化 |
| `options` | 非事件 | `facade.options` 只读 Proxy | 否 | 每次读取按 `model.current()` / 当前有效 Binding 重新计算；不含 secret |

- inbox 的 `inserted/claimed/discarded` 不是 canonical 事件，不经过 adapter 的 `seq`/校验；由 facade 的 `agentEvents` 分发。
- 官方 `inbox` 投影与 facade 的 fold 必须一致；`restoreInterrupted()` 只在初始化时把 crash-orphaned claim 放回 `next-turn`，不自动开启 turn。
- facade 已实现 `wake()`（DSH 0.4 `Agent.wake()` 契约）。

---

## 3. Claude 原生事件 → Canonical 映射明细

`native.runtime = "claude"`，`native.type` 由 `messageNativeType()` 生成；`native.id` 取消息 `uuid`（若存在）。

| Claude SDK 原生输入 | 条件 | Canonical 事件 | 关键转换 |
|---|---|---|---|
| `stream_event` / `content_block_delta` / `text_delta` | — | `agent.message.delta` | `delta = event.delta.text`，携带当前 message id 与 `blockIndex` |
| `stream_event` / `content_block_delta` / `thinking_delta` | — | `agent.reasoning.delta` | `delta = event.delta.thinking` |
| `stream_event` / `content_block_delta` / `input_json_delta` | — | `tool.arguments.delta` | 关联 `streamToolBlocks` 的 native/call id |
| `stream_event`：`message_start`、`content_block_start`、`content_block_stop`、`message_delta`、`message_stop`、`ping` | — | —（无 canonical） | 仅用于适配器状态跟踪（message id、tool block 索引） |
| 其他 `stream_event` delta | — | `driver.raw` | `nativeType = "stream_event.delta.<type>"` |
| 其他 `stream_event` | — | `driver.raw` | `nativeType = "stream_event.<type>"` |
| `assistant` message 的 `text` block | 非空文本 | `agent.message.completed` | `content = [{ type:'text', text }]`；`itemId = message.uuid` 或合成 id |
| `assistant` message 的 `thinking` block | 非空文本 | `agent.reasoning.completed` | `content = [{ type:'text', text: thinking }]` |
| `assistant` message 的 `tool_use` block | — | `tool.started` | `callId = "claude_" + block.id`（无 id 时合成）；`arguments = block.input` |
| `assistant` message 的 image/document block | — | `driver.raw` | `nativeType = "assistant.block.image"` / `document`，附 media 摘要，不含 base64 |
| `assistant` message 的其他 block | — | `driver.raw` | `nativeType = "assistant.block.<type>"` |
| `user` message 的 image/document block | — | `driver.raw` | `nativeType = "user.block.<type>"`，附 media 摘要 |
| `user` message 的 `tool_result` | `is_error !== true` | `tool.completed` | 按 `tool_use_id` 关联 callId/toolName；内容转 `ContentBlock[]` |
| `user` message 的 `tool_result` | `is_error === true` | `tool.failed` | 错误文本经 redact 后写入 `error.message` |
| `user` message 非 `tool_result` 内容 | — | —（忽略） | SDK 回显/合成上下文，不当作新的 DSH 用户消息 |
| `system` / `subtype: "permission_denied"` | — | `tool.failed` | 按 `tool_use_id` 关联；错误文本 redact |
| 其他 `system` message | — | `driver.raw` | `nativeType = "system"` 或 `"system.<subtype>"` |
| `result` | adapter `interrupted === true` | `execution.interrupted` + `turn.completed(reason=aborted)` | 取消原因来自 `state.cancelReason`；`requestedBy:'driver'` |
| `result` | `is_error` 或 subtype 非 `success` | `agent.error` + `turn.completed(reason=error)` | code=`CLAUDE_EXECUTION_FAILED`，错误文本 redact |
| `result` | 成功 | `turn.completed(reason=completed)` | — |
| 其他/未知 message type | — | `driver.raw` | `nativeType = message.type` 或 `unknown` |

**Claude 控制面事件**（不来自 SDK message pump，由 `emitCanonical()` 发出）：

| 触发路径 | Canonical 事件 | 说明 |
|---|---|---|
| Steer/inject 成功投递 | `input.steered` | 带 `steerSeq`、`mode`、`priority`、`message`、`delivery` 等 |
| Approval Bridge 结算 | `tool.approval.resolved` | 带 DSH outcome、decision；`nativeRequestId` 去重 |
| Question Bridge 提问/回答 | `user.question.required` / `user.question.answered` | `native.type` 分别为 `ask_user_question.required` / `ask_user_question.answered` |
| 取消/超时/失败/状态不一致 | `driver.raw` | 如 `driver.interrupt-failed`、`driver.interaction.settled`、`driver.interaction-mismatch`、`driver.state-mismatch` 等 |
| 中断兜底 | `turn.completed` | 原生错误/中断路径最终以 `turn/end` 收口 |

---

## 4. OpenCode 原生事件 → Canonical 映射明细

`native.runtime = "opencode"`，`native.type = event.type`；有事件 id 时写入 `native.id`；`native.raw` 为克隆后的原生事件。

| OpenCode SDK 原生事件 | Canonical 事件 | 关键转换 / 说明 |
|---|---|---|
| `session.execution.started` | `turn.started` | 纯映射产生；当前 Driver `autoBoundaries:true` 抑制，turn 由 `projection.beginTurn()` 直接开启 |
| `session.step.started` | `step.started` | 纯映射产生；current Driver 在 adapter 中先触发 `projection.beforeNativeStep()`，随后抑制 canonical 边界 |
| `session.text.delta` | `agent.message.delta` | `delta = data.delta`，`itemId = data.assistantMessageID` |
| `session.text.ended` | `agent.message.completed` | `content = [{ type:'text', text: data.text }]`；`itemId` 取 `assistantMessageID` 或合成 id |
| `session.reasoning.started` | —（忽略） | 仅开始标记，无 canonical 输出 |
| `session.reasoning.delta` | `agent.reasoning.delta` | 支持 `data.ordinal` 作为 `blockIndex` |
| `session.reasoning.ended` | `agent.reasoning.completed` | `content = [{ type:'text', text: data.text }]` |
| `session.tool.called` | `tool.started` | `origin:'native'`，`callId = data.id`（O9：与 provider `tool_call.id`、`permission.asked.source.id` 为同一原生 callId），`toolName = data.name`（缺失时回退缓存名） |
| `session.tool.success` | `tool.completed` | 内容转文本/显式文件占位 `ContentBlock[]`；`data.id` 为同一原生 callId → DSH `tool/result.message.toolCallId` |
| `session.tool.failed` | `tool.failed` | 错误可为字符串或 `{ message }`；保留可选 `content`；`data.id` 为同一原生 callId → DSH `tool/result(isError:true)` |
| `session.execution.succeeded` | `turn.completed(reason=completed)` | — |
| `session.execution.failed` | `agent.error` + `turn.completed(reason=error)` | 错误对象带 message/code；`turn.completed` 错误 code 为 `UNKNOWN`（由 turn/end 持久化） |
| `session.execution.interrupted` | `execution.interrupted` + `turn.completed(reason=aborted)` | 取消原因优先使用 Driver 注入的 `cancelReason`，否则按原生 reason 映射（`shutdown`→disposed，`superseded`→parent，其余→user） |
| `session.inbox.delivered` | `input.steered`（已追踪 steer）或 `driver.raw`（未追踪） | `mode = delivery === 'steer' ? 'steer' : 'inject'`，status=`acknowledged`；此原生事件是 Driver 交付确认，不替代 facade 的持久 inbox 生命周期事件（§2.4） |
| `permission.asked` | `tool.approval.required` | `requestId = data.id`（独立 `per_*` 审批 id，仅用于回复路由），`toolName = data.action`，`origin:'native'`，`input = data.resources`；Approval Bridge 将 `source.id` 作为 DSH `callId`（原生工具 callId，O9），`source.messageID` 指向所属 assistant message |
| `permission.replied` | `tool.approval.resolved` | 按 `nativeRequestId` 去重，避免与 Approval Bridge 重复 |
| `form.created` | `user.question.required` | 将 OpenCode `Form.Fields` 映射为 DSH `AskUserQuestionItem[]`；不合法字段由 Question Bridge fail-closed cancel |
| `session.step.streamed` | —（无 canonical） | 触发 `projection.afterNativeStepStreamed()`，提交本 step 文本/tool-call |
| `session.step.ended` | —（无 canonical） | 触发 `projection.afterNativeStepEnded()`，提交并关闭 DSH step |
| `session.tool.input.started` | —（无 canonical） | 缓存 `data.name` 供后续 `session.tool.called` 使用；`data.id`、`assistantMessageID` 与后续 `called`/`permission.asked.source` 一致（O9） |
| 其他/未知 SSE 事件 | `driver.raw` | `nativeType = event.type`，保留 sanitized raw |

**OpenCode 控制面事件**（不来自 SSE pump，由 `emitCanonical()` / Bridge 发出）：

| 触发路径 | Canonical 事件 | 说明 |
|---|---|---|
| 已追踪 steer 投递 | `input.steered` | 由 `session.inbox.delivered` 映射；adapter 跟踪 `trackedSteers` |
| Approval Bridge 结算 | `tool.approval.resolved` | 带 `requestId`、`nativeRequestId`、`toolName`、`origin`、`outcome`、`decision` |
| Question Bridge 回答 | `user.question.answered` | 带 `requestId` 与原 DSH answers |
| Driver 主动中断（原生事件缺失） | `execution.interrupted` | `turnId`、`reason:'user'`、`requestedBy:'driver'`；随后 `turn.completed(aborted)` |
| 取消/中断/诊断 | `driver.raw` | `driver.state-mismatch`、`driver.host-tools-unsettled`、`driver.interrupt-failed`、`driver.interaction-mismatch`、`host-tool.permission-auto-allowed`、`question-bridge.mismatch` 等 |
| 兜底结束 turn | `turn.completed` | `closeTurn()` 或原生事件已收口时只写一次 |

### 4.1 OpenCode 原生 callId 关联与 Host Tool 限制（O9，1.4）

Spike 结论：**GO（限定范围）**，详见 [opencode-callid.md](../1.4/spikes/opencode-callid.md)。

- **原生工具/原生审批（可关联）**：mock LLM 返回的 provider `tool_calls[].id`（如 `call_*`）依次出现在 `session.tool.input.started.id`、`session.tool.called.id`、`session.tool.success/failed.id` 与 `permission.asked.source.id`；`assistantMessageID` 与 `permission.asked.source.messageID` 指向所属 assistant message。`event-adapter.mjs` 的 `callId = data.id` 与 `approval-bridge.mjs` 的 `callId: raw.source?.id` 已正确使用该值，因此：
  - DSH `tool/call.callId`、assistant message `tool-call.id`、`tool/result.message.toolCallId`（成功/拒绝失败）与 `approval/asked.callId` 全部等于同一原生 callId；`permission.asked.id`（`per_*`）仍仅作 `requestId`，不冒充 callId。
  - 拒绝/中止路径（审批 reject → `session.tool.failed`）与 `approval/decided` 使用同一 callId。
- **MCP Host Tool（不可关联，限制保留）**：OpenCode 向 MCP server 发出的 `tools/call` payload 只有 `name`、`arguments`、`_meta.progressToken`、`_meta.ai.opencode/sessionID`，没有原生 callId；JSON-RPC 自增 `id` 与之无关。`host-tool-bridge` 保持 `ocCallId: null`、`ocCallIdBinding: 'unavailable'` 与独立生成的 `dshCallId`；禁止以工具 name/FIFO/顺序配对。
- **能力声明**：`permissions.callIdCorrelation: true` 仅指上述原生范围；`deriveCompatLevel()` 据此将 OpenCode 推导为 **L2**（`tools.hostBridge:'full'`、`approval/userQuestions/policyMapping:true` 自 1.3 起已满足）。
- 未验证边界：Spike 使用 OpenAI-compatible chat 路径；Anthropic `toolu_*` 路径在 M3-B2.3.1 有同类证据但未在本 Spike 重跑；并行工具调用声明仍为 `parallelCalls:false`（id 本身每调用独立，不依赖顺序）。

---

## 5. Canonical → DSH 持久化 / live / plugin 投影明细

### 5.1 DSH Session 持久事件

| DSH Session 事件 | 写入方 | 写入时机 | 备注 |
|---|---|---|---|
| `turn/start` | `projection.beginTurn()` | 每个 turn 发送前 | 由 Driver 直接调用，不经 canonical 边界（当前自动边界） |
| `user/message` | `projection.beginTurn()` | 每个 turn 发送前 | `surfaceOp:'append'` |
| `step/start` | `projection.beginTurn()` / `beforeSdkAssistantResponse()` / `beforeNativeStep()` | turn 开始、新响应或新原生 step | — |
| `step/end` | 投影边界收敛 | 下一响应/step 结束/`turn.completed` 时 | 补写尚未出结果的激活工具结果 |
| `assistant/message` | `_commitStream()` | SDK assistant 响应完成、OpenCode `step.streamed` / step end / turn end | 含文本/推理 block、`tool-call` block 与 `stream` 累积快照；`source.provider/model` |
| `tool/call` | `_commitStream()` | 随 `assistant/message` 同步写入 | 仅针对该 assistant message 已声明的工具调用 |
| `tool/result` | `_appendToolResult()` | 原生工具结果完成或 turn 结束时补结算 | `createToolResultMessage({ callId, content, isError })` |
| `turn/end` | 投影 `turn.completed` / `endTurn()` | turn 完成、失败、中断或 dispose | `reason` 保留 `completed` / `error` / `aborted` 等 |
| `agent/inbox/spliced` | `ExternalDurableInbox`（经 `facade.session.append`） | inbox 命令（append/prepend/replace/remove/splice/clear/cancel）与 claim/`restoreInterrupted` | durable；`{ target, start, removedCount?, inserted, outcome? }`；官方 `inbox` 投影与 facade 增量 fold 都消费；不新增事件类型；见 §5.4 |
| `model/selection` | 模型选择控制器 | `agent.model.select()` | 与事件投影无关；由 `ClaudeModelSelectionController` / `OpenCodeModelSelectionController` 直接 `session.append`；1.4 恢复只认最新成功 Binding，未提交/失败记录不重放 |
| `approval/asked` / `approval/decided` | DSH `ApprovalService` | Bridge 调用 DSH 审批服务时 | Driver 不直接写；OpenCode 原生审批 `approval/asked.callId` = 原生 callId（`source.id`），见 §4.1 |

### 5.2 Live Agent 通知

| DSH 通知 | 发送方 | 触发 | 持久化 |
|---|---|---|---|
| `agent/created` / `agent/disposed` | DSH `AgentRegistry` | Agent 发布/移除（含 dispose） | 否 |
| `agent/status` | `ExternalAgentFacade` 阶段机（`_setPhase`） | status 在 `idle`/`running` 间切换；maintenance 期间保持 `idle` | 否 |
| `agent/error` | facade `_driveTurn` 捕获发送异常；或投影收到 canonical `agent.error` | turn/step 失败 | 否（错误原因在 `turn/end` 持久化） |
| `agent/assistant-stream` | 投影 `_startStream()` / `_pushDelta()` | `start` / `chunk` / `end` 帧；end 可带 `{ outcome: { kind:'committed', eventType, seq } }` | 否（最终内容在 `assistant/message`） |
| `agent/inbox/inserted` / `agent/inbox/claimed` / `agent/inbox/discarded` | `ExternalAgentFacade` / `ExternalDurableInbox` | 插入 / 消费 / 删除（含替换、clear、cancel）时逐消息发出；`inserted`/`discarded` 为 `{ message }`，`claimed` 为 `{ message, turn }` | 否（持久状态由 `agent/inbox/spliced` 折叠） |

### 5.3 Plugin 扩展记录

| Driver | Record type | 写入的 canonical 事件 / 时机 | 内容与安全 |
|---|---|---|---|
| Claude | `plugin:agent-driver/claude-lifecycle` | `turn.started`（canonical 模式）、`turn.completed` | `kind`、`turn`、`reason`、`native`；阶段收口记录 |
| Claude | `plugin:agent-driver/claude-raw` | `driver.raw` / 未知原生消息 | `{ type, id?, data: redact(native.raw) }`；base64/secret 脱敏 |
| Claude | `plugin:agent-driver/claude-tool` | `tool.arguments.delta`、`tool.started`、`tool.completed`、`tool.failed` | `canonical`、`native`、`payload` |
| Claude | `plugin:agent-driver/control` | `tool.approval.required`、`tool.approval.resolved`、`input.steered`、`execution.interrupted`、`user.question.*`，以及工具事件镜像 | 脱敏后的 control payload |
| Claude | `plugin:agent-driver/question` | `user.question.required` / `user.question.answered` | `kind` + 脱敏问题/回答 |
| OpenCode | `plugin:agent-driver/opencode-lifecycle` | `turn.started`（canonical 模式）、`turn.completed` | `kind`、`turn`、`reason`、`native` |
| OpenCode | `plugin:agent-driver/opencode-raw` | `driver.raw` / 未知原生事件 | `{ type, id?, data: redact(native.raw) }`；data URL/base64/secret 脱敏 |
| OpenCode | `plugin:agent-driver/opencode-tool` | `tool.started`、`tool.completed`、`tool.failed`、`tool.approval.required` | `canonical`、`native`、脱敏 payload |
| OpenCode | `plugin:agent-driver/control` | `tool.approval.resolved`、`input.steered`、`execution.interrupted`、`user.question.*` | `canonical`、`native`、脱敏 payload |
| OpenCode | `plugin:agent-driver/question` | `user.question.required` / `user.question.answered` | `kind` + 脱敏问题/回答 |
| Dock | `plugin:agent-driver/session-link` | 会话路由持久化 | Link 版本/Driver/Runtime/原生会话 id/指纹/绑定摘要；不含凭证值；1.4 起 OpenCode 摘要可含安全 `configFingerprint`（来自 `summarizeModelBinding`），仍不含 secret |

### 5.4 inbox 与模型选择的持久语义（1.4）

- **inbox 持久化**：`ExternalDurableInbox` 从 `session.snapshotEvents()` 增量 fold `agent/inbox/spliced`，与 DSH 0.4.0-rc.1 官方 `inboxProjectionDefinition` 等价（移植并注明来源）；维护 `queues.next-turn/next-step` 与 `claim.pending/interrupted`，必须与宿主已注册的 `inbox` 投影一致。
- **命令/claim 语义**：`clear()` 先 `next-step` 后 `next-turn`；`append/prepend/replace/remove/splice` 采用标准数组归一化（负 start、clamp、截断）；重复 id 在写入前抛 `INBOX_MESSAGE_DUPLICATE`，不写日志；非法/越界持久 splice 在 fold 抛 `invalid persisted inbox splice at session seq N`。`replace`/`splice` 先发 `agent/inbox/discarded` 再发 `agent/inbox/inserted`。
- **claim 状态机**：`step/start` 清空 `claim.pending`；`turn/end(interrupted)` 将 pending 移入 `claim.interrupted`，其它结束原因清空；`session/end-seed` 仅在 `inherited:true` 时清空 claim。facade 初始化（Session announce 后）调用 `restoreInterrupted()` 把 crash-orphaned claim 放回 `next-turn` 头部（追加 splice + inserted）。
- **跨重启/释放**：idle 时写入的 nextTurn/nextStep 在 dispose/reopen 后保留，恢复不自动开 turn（需新 wake）；facade `dispose()` 保留持久 inbox；`cancel({kind:'disposed'})` 默认清空（`keepInbox:true` 保留）。`cancel()`（非 disposed）默认先清 `next-step` 再清 `next-turn` 并 emit discarded；`keepInbox:true` 保留；idle 时仍默认清空 pending inbox（官方 0.4 语义），但不 abort、不武装后续活动。
- **模型选择恢复（O1）**：`model/selection` 只表达用户意图；恢复/重启以最新成功提交的 Model Binding 为唯一初始选择，历史未提交/失败记录不重放；同进程 live selection 保留并可重试；`current()` 不读 `request/header` 或 DSH 默认模型。`runtime.snapshot()` 的 `ignoredPendingSelection:true` 为只读诊断，不新增事件、不改写日志。
- **诊断与 UI**：`resolveForSession` 的 `credentialRefresh`（`refreshed|skipped|unavailable`）为只读返回值，不写入 Binding/Link；UI API 错误 `hint` / `details.hint` 属于 HTTP 错误响应，不进入 Session Log 或事件流。

---

## 6. 一致性与验收断言

1. **信封完整性**：所有 canonical 事件均满足 `validateCanonicalEvent()`；失败事件进入 `invalidCanonicalEvents`，带 `code:'CANONICAL_EVENT_INVALID'` 与 `validationErrors`。
2. **边界唯一**：每个 turn 只写一次 `turn/start` 与 `turn/end`；每个 open step 在关闭时写一次 `step/end`；重复 `turn.completed` 被 adapter 去重。
3. **文本/推理不丢失**：delta 仅 live 推送；`agent.message.completed` / `agent.reasoning.completed` 暂存后必须进入一次 `assistant/message`；stream `end` 携带 `committed` outcome 与事件 `seq`。
4. **工具调用合法**：`tool/call` 必须对应同 step `assistant/message` 的 `tool-call` block；每个激活工具调用最终有且仅有一个 `tool/result`（成功、失败或中断补结算）。
5. **审批/问题单一权威**：DSH `ApprovalService` / `ctx.userQuestions` 是唯一审批与提问权威；Driver 不得自行写 `approval/asked`、`approval/decided` 或伪造 DSH 状态。
6. **未知事件安全降级**：未知 native 消息/SSE 事件必须成为 `driver.raw` 与 raw plugin 记录，不得映射为已知 DSH Session 事件；记录内容必须脱敏且大小受限。
7. **凭证不落盘**：事件/plugin 记录/Link/Binding/日志/错误消息中不得出现完整 API key、Bearer token 或 secret 值；测试以固定 fake secret 检查 DB、日志、Link 与事件无泄漏。
8. **Driver 隔离**：Claude 与 OpenCode 各自维护独立 adapter/projection 实例；单会话事件不串入其他会话（OpenCode adapter 校验 `data.sessionID === nativeSessionId`）。
9. **inbox 持久与事件一致（1.4）**：唯一 inbox 持久事件为 `agent/inbox/spliced`；facade fold 结果与宿主官方 `inbox` 投影一致（`queues` 与 claim）；`inserted/claimed/discarded` 逐消息 live 发出且不持久化；重复 id、非法持久 splice 被拒绝；跨重启队列与中断 claim 正确恢复；`restoreInterrupted` 不自动开启 turn。
10. **模型选择恢复（1.4）**：仅最近成功提交 Binding 跨重启生效；未提交/失败 `model/selection` 不重放；同进程 live selection 失败后仍可重试；`ignoredPendingSelection` 只读、不写事件；`model.select` 不立即切换/请求。
11. **maintenance 与 live options（1.4）**：`runMaintenance` 期间公开 status 保持 `idle`、不发出 running `agent/status`；新唤醒输入存入 inbox 并在任务后进入 turn；`whenIdle()` 覆盖维护与其后唤醒；`facade.options` 按 `model.current()`/有效 Binding 动态计算且不含 secret。
12. **OpenCode callId 关联（O9）**：原生工具的 `tool/call.callId`、`tool/result.message.toolCallId`、assistant `tool-call.id`、`approval/asked.callId` 全部等于 provider tool_call id（拒绝/失败路径同一 id）；Host Tool 仍 `ocCallId === null`、`ocCallIdBinding === 'unavailable'`、`dshCallId` 独立，不按 name/FIFO 配对。
13. **状态/错误边界（1.4）**：maintenance/空闲阶段不因 next-step 交付失败伪造 `agent/error`；取消后提交的唤醒输入改路由 `next-turn` 并在收敛后开启 turn；`dispose()` 幂等且无未处理 rejection。
