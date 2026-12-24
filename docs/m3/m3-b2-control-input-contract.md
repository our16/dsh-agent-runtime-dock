# M3-B2.0 · Control / Input Bridge 契约审查与设计

> **状态：设计审查（M3-B2.0），未修改任何生产代码，未进入 B2.1 实现。**
> 基准：DSH **0.3.0-rc.5** 源码、`dsh-agent-runtime-dock` M3-B1.1 当前实现、OpenCode **v2.6.7** OpenAPI 契约（M3-B0 实测 `experiments/m3-b0/logs/openapi-raw.json`）与实际运行行为。
> 日期：2026-12-24。

---

## 1. 当前接口审查结果

### 1.1 DSH 0.3.0-rc.5 Agent Contract（源码实测）

| 接口 | 源码依据 | 真实语义 |
|---|---|---|
| `followup(message)` | `dsh-agent-loop/src/agent.ts:177-179` → `send(message,'next-turn',true)` | 排队到下一轮并唤醒 driver；idle 时开新 turn，running 时由 inbox 在下一轮消费 |
| `steer(message)` | `agent.ts:181-183` → `send(message,'next-step',true)` | 进入 `next-step` inbox 并唤醒；running 时由循环在下一个 step 边界读取（不是立即调用模型） |
| `inject(message)` | `agent.ts:185-187` → `send(message,'next-step',false)` | 进入 `next-step` inbox，不唤醒；供上下文注入 |
| `send(message,target,wakeup)` | `agent.ts:168-175` | 统一 splice + 可选 wake；在 aborted activity 后唤醒会被重分类为 `next-turn` |
| `cancel(cause,options)` | `agent.ts:189-199` | 清 inbox（除非 `keepInbox`）、abort 当前 `phase.abort`；`AgentCancelCause = user|parent|hook|disposed` |
| `whenIdle()` | `agent.ts:256-261` | 等待 activityDone 收敛（循环直到身份未变） |
| `dispose()` | `dsh-agent/src/index.ts:193-196` + `agent.ts:teardown` | stop → drain → unregister → scope → session close |
| `agent.status` | `dsh-agent/src/runtime-types.ts:136` | **闭联合 `'idle' \| 'running'`**，没有 `interrupted` / `awaiting_approval` / `awaiting_question` |
| `agent/assistant-stream` / `agent/error` / `agent/created` / `agent/status` | `dsh-agent/src/runtime-types.ts:291-430` | agent-scoped 事件；`agent/error` 携带 `{turn,step,error}` |
| `approval.request(req)` | `dsh-user-approval/src/index.ts` | **必须在打开的 turn 内**（`turnOpen` 投影由 `turn/start`..`turn/end` 决定），否则抛 `approval.request() outside an open turn`；`ApprovalRequest` 含 `agent`、`toolName`、`callId?`、`reason?`、`signal?`；返回 `ApprovalOutcome = allowed-once\|rejected\|cancelled\|unavailable`；自身生成 `ApprovalRequestId(randomUUID())` 并写 `approval/asked` + `approval/decided` 审计对 |
| `userQuestions.ask(req)` | `dsh-user-questions/src/index.ts` | `AskUserQuestionRequest = {agent, questions: AskUserQuestionItem[], signal?, timeoutMs?}`；`answer(agent,callId,answer): boolean` 由投影授权；答案为 `AskUserQuestionAnswer` 条目 `{id, selected, custom?}` |

**关键发现 A**：DSH `AgentStatus` 只有 `idle | running`，因此「等待审批 / 等待提问 / 已中断 / 失败」**不能**通过伪造 `agent/status` 表达；DSH-visible 状态在等待审批/提问期间必须保持 `running`（turn 未关闭），细分状态由 Canonical Event 与 Driver 内部控制状态承担。

**关键发现 B**：`src/plugin.mjs` 当前 `inject` 为 `['agents','sessions','llm','tools','systemPrompt','sessionProjections','sessionData']`，尚未注入 `approval` / `userQuestions`。B2.2/B2.3 需要显式加入这两个服务（影响范围仅限插件入口与 facade 回调）。

### 1.2 当前 M3-B1.1 实现基线

- `ExternalAgentFacade`（`src/runtime/external-agent-facade.mjs`）：`followup()` 串行化 `_activityDone` 并驱动 `_driveTurn` → `driverRuntime.send()`；`steer()`/`inject()`/`runMaintenance()`/`model.select()` 均抛 `DriverCapabilityUnsupportedError`；`cancel()` 对非 disposed 原因 fire-and-forget `driverRuntime.interrupt()`；`dispose()` 同步置 `_disposed`。
- `OpenCodeSessionRuntime`（`src/drivers/opencode/driver.mjs`）：`send()` 调 `POST /api/session/{id}/prompt` (`delivery:'steer'`)，以 `turn.completed` / `agent.error` / `exitedPromise` / 120s 超时收敛；超时或断连会补发 `POST /api/session/{id}/interrupt`（M3-B1.1 修复）；`interrupt()` 仅调 `POST /api/session/{id}/interrupt`，未做状态同步；`dispose()` 已 memoize 且保证单次清理。
- `DshEventProjection`（`event-adapter.mjs`）：`beginTurn` 写 `turn/start`+`user/message`+`step/start`；`turn.completed` 提交 `assistant/message` 并写 `step/end`+`turn/end`；`permission.asked` / `form.created` 目前只产出 canonical `tool.approval.required` / `user.question.required` 与 `plugin:agent-driver/opencode-tool` 记录，**未接 DSH 审批/提问服务**。
- 能力声明（`capabilities.mjs`）：`permissions.{approval,callIdCorrelation,policyMapping,userQuestions}=false`、`lifecycle.{interrupt,steer,followupQueue,maintenance}=false`、`tools.hostBridge='none'`；B2 后须按实际实现逐项打开，不得提前声明。

### 1.3 OpenCode v2.6.7 API 实测映射（M3-B0 OpenAPI）

| operationId | 方法/路径 | 关键字段 / 行为（实测） |
|---|---|---|
| `session.prompt` | `POST /api/session/{sid}/prompt` | `text`、`id?`（幂等键）、`delivery?: 'steer'\|'queue'`（默认 `steer`：`steer` 在下一次模型调用前送达，`queue` 等当前工作结束逐条送达）、`resume?: false`（仅入 inbox 不启动 agent）、`files?`、`metadata?`；返回 `Session.Inbox.User`（含 `id`、`delivery`） |
| `session.inbox.update` | `PATCH /api/session/{sid}/inbox/{inboxID}` | `{delivery:'steer'\|'queue'}` 可提升/降级未投递项 |
| `session.inbox.cancel` | `DELETE /api/session/{sid}/inbox/{inboxID}` | 取消未投递 inbox 项，发 `session.inbox.cancelled` |
| `session.command` | `POST /api/session/{sid}/command` | `{name, text, delivery?}`；用于 `/compact` 等命令；**不用于 steer/send 文本** |
| `session.interrupt` | `POST /api/session/{sid}/interrupt?resume=true\|false` | 返回 `{interrupted:boolean}`；`resume=true` 在中断后继续投递 pending steering 与队列控制项；发 `session.execution.interrupted`（reason `user|shutdown|superseded|inactivity`） |
| `session.active` | `GET /api/session/active` | `{data:{ses_...:{type:'running'}}}`；用于状态对账（M3-B1.1 已用于验证原生状态同步） |
| `session.permission.list` | `GET /api/session/{sid}/permission` | `Permission.Request[]`：`{id, sessionID, action, resources, save?, metadata?, source:{type:'tool',messageID,id}, message?}` |
| `session.permission.reply` | `POST /api/session/{sid}/permission/{requestID}/reply` | `{decision:'once'\|'always'\|'reject', message?}` → 204；发 `permission.replied` |
| `session.form.list` / `get` | `GET /api/session/{sid}/form` / `.../{formID}` | `Form.Info`：`{id, sessionID, title, fields[]}`；字段类型为 `string|number|integer|boolean|multiselect|external`，含 `key/title/description/options[{value,label}]` |
| `session.form.create` | `POST /api/session/{sid}/form` | `{title, fields}`；由 Host 主动创建表单（B2.3 若需 DSH→OpenCode 展示时可评估，非 Agent 提问主路径） |
| `session.form.reply` | `POST /api/session/{sid}/form/{formID}/reply` | `{answer: {[key]: string\|string[]}}` → 204；发 `form.replied` |
| `session.form.cancel` | `DELETE /api/session/{sid}/form/{formID}?message=...` | 取消表单并通知提问者；发 `form.cancelled` |
| `event.subscribe` | `GET /api/event?types=...` | 控制相关事件：`session.inbox.enqueued/delivered/cancelled/delivery.changed`、`session.execution.started/succeeded/failed/interrupted`、`permission.asked/replied`、`form.created/replied/cancelled`、`session.status`（枚举存在但 v2.6.7 运行时不发） |

**关键发现 C**：`session.prompt` 的 `delivery:'steer'` 与 DSH `steer()` 语义高度一致，但 DSH `steer()` 是「在下一个 step 边界」而 OpenCode `steer` 是「在下一次模型调用前」，两者粒度不同；Bridge 需明确记录顺序保证由 OpenCode 侧 inbox 提供，DSH 侧仅做请求映射与事件回执。

---

## 2. OpenCode API 控制映射

| DSH 操作 | OpenCode API | 幂等/关联键 | 成功判定 |
|---|---|---|---|
| `followup` / `send` | `session.prompt` (`delivery:'steer'` 或 `'queue'`) | 传 DSH 生成的 `id`（`msg_dsh_<session>_<turn>`）复用幂等键；响应 `Session.Inbox.User.id` 记入 inbox 映射 | HTTP 200 + `session.inbox.enqueued` + `session.inbox.delivered` |
| `steer` | `session.prompt` (`delivery:'steer'`, `resume:false` 若需仅入 inbox) | 同上，独立 `id` 与 `delivery='steer'` | `session.inbox.delivered` 且 `ordinal` 在当前执行内 |
| `inject` | `session.prompt` (`delivery:'queue'`, `resume:false`) | 同上，`delivery='queue'` | `session.inbox.delivered` 出现在下一工作段 |
| `interrupt` | `POST /api/session/{sid}/interrupt?resume=false` | 无请求体；以 `session.execution.interrupted` 确认 | `interrupted===true` 或 `session.execution.interrupted` 事件 |
| `cancel(user)` | `interrupt` + `session.inbox.cancel`（取消未投递项）+ 状态收敛 | inboxID 列表 | 原生 `session.active` 不含该 sid 且 DSH `turn/end` 关闭 |
| `dispose` | `interrupt`（若 active）→ `stream.stop()` → kill tree → cleanup | Runtime Context | 资源计数归零（M3-B1.1 已验证） |

---

## 3. send / steer / interrupt / cancel 语义定义

| 操作 | 允许状态 | 并发调用 | OpenCode 调用 | 成功判定 | 失败/超时/异常 | Canonical Event | DSH 最终状态 |
|---|---|---|---|---|---|---|---|
| **send (followup)** | `idle`；`running` 时由 DSH inbox 排队至 `whenIdle` 后串行执行 | 串行化（facade `_activityDone` 链）；不并发发 prompt | `prompt(delivery:'steer')` | `turn.completed(completed)` + `assistant/message` | 与 B1.1 一致：`turn/end error/aborted` + `agent/error`，超时/断连补发 `interrupt` | `turn.started`、`step.started`、`agent.message.*`、`turn.completed` | `idle` |
| **steer** | `running`（或 `awaiting_*` 时排队）；`idle` 时退化为 `send` | 允许多个 steer 按调用序排队（依赖 OpenCode inbox 顺序） | `prompt(delivery:'steer', id=唯一)` | `session.inbox.delivered` 且当前 turn 输出体现该指令 | 超时 5s 未收到 delivered → `DELETE /inbox/{id}` + `agent.error` + `turn/end error` | 建议新增 `input.steered`（携带 `inboxID`、文本、序号）；另写 `plugin:agent-driver/control` | 保持 `running` |
| **interrupt** | `running`、`awaiting_approval`、`awaiting_question` | 同一 turn 幂等；并发调用合并为一次 | `POST /interrupt?resume=false` + 取消 pending interactions | `session.execution.interrupted` 或 `interrupted===true` 且 `/api/session/active` 消失 | HTTP 失败或 3s 内未收敛 → `agent.error` + `turn/end {kind:'aborted',reason:{kind:'user'}}` + 状态兜底 `idle`（不依赖 120s） | 建议新增 `execution.interrupted`；`turn.completed(aborted)` | `idle`（DSH `agent/status: idle`） |
| **cancel(cause)** | 任意活动状态 | 幂等；多次 cancel 首因生效 | DSH 侧清队列 + 调 `interrupt`（`disposed` 原因直接走 dispose） | 当前 turn 关闭 + `/api/session/active` 不含 sid + pending interactions 全部 settled | 同 interrupt；`cause.kind==='disposed'` 时 `turn/end aborted(disposed)`，绝不写 `completed` | `execution.interrupted` + `turn.completed(aborted)` | `idle` |
| **dispose** | 任意 | 幂等且共享 Promise（B1.1 已验证） | `interrupt` → SSE stop → kill tree → cleanup | 进程/临时目录/SSE/HTTP/pending 计数归零 | 吞掉底层清理错误但不吞状态收敛 | `session.disposed` | 已注销 |

**interrupt 与 cancel 是否需要不同内部实现：需要。**
- `interrupt` 是 Runtime 级控制：只停止 OpenCode 当前执行，不承诺清理 DSH 侧排队输入与 pending interactions。
- `cancel` 是 DSH Agent 级控制：先清 DSH inbox/排队，再调用 `interrupt`，并带着 `AgentCancelCause` 决定 `turn/end.reason`（`aborted.reason = user|parent|hook|disposed`）、取消所有 pending interactions、把 facade 状态收敛到 `idle`。
- 两者共用同一个 `OpenCodeSessionRuntime._interruptOnce()` 内部原语，但入口与状态语义不同。

---

## 4. Approval / Question 生命周期与统一 Interaction Manager

### 4.1 设计原则

- **统一生命周期管理，不统一协议**：`PendingInteractionManager` 管理超时、取消、去重、Session 隔离与 dispose 清理；权限审批与 Agent 提问各自保留独立数据结构与响应接口。
- **ID 不复用**：OpenCode `Permission.ID` / `Form.ID` 仅作为 `nativeRequestId`；DSH 生成独立 `interactionId`（`randomUUID()`）；`approval.request` 自身也生成 `ApprovalRequestId` 记入审计，三者不可混用。

### 4.2 公共管理字段（最小集合）

```ts
interface PendingInteractionBase {
  readonly interactionId: string          // DSH 侧唯一 UUID
  readonly dshSessionId: string
  readonly nativeSessionId: string
  readonly nativeRequestId: string | null // Permission.ID 或 Form.ID
  readonly interactionType: 'approval' | 'question'
  readonly createdAt: number
  readonly deadline: number | null
  status: 'pending' | 'responding' | 'resolved' | 'cancelled' | 'timed_out' | 'orphaned'
  response: unknown | null
}
```

### 4.3 Approval 独立数据结构与映射

```ts
interface PendingApproval extends PendingInteractionBase {
  readonly interactionType: 'approval'
  readonly action: string                 // permission.asked.data.action，如 'shell'
  readonly resources: string[]
  readonly save?: string[]
  readonly callId?: string                // permission.asked.data.source.id（tool call id）
  readonly messageId?: string             // source.messageID
  readonly dshApprovalRequestId?: string  // approval/asked 审计 id
  readonly openCodeDecision?: 'once' | 'always' | 'reject'
}
```

映射：`ctx.approval.request({ agent, toolName: action, callId, reason: message, signal })` → `ApprovalOutcome` → `once` (`allowed-once`)、`reject` (`rejected|cancelled|unavailable`)。**永不把 DSH 结果映射为 `always`**（DSH 不提供永久授权语义，fail-closed）。同一 Session 多个 `permission.asked` 按 `nativeRequestId` 独立建项并并发提交给 DSH；响应重复时按 `interactionId` 去重（一次结算后再收到 `permission.replied` 视为确认而非二次交互）。

### 4.4 Question 独立数据结构与映射

```ts
interface PendingQuestion extends PendingInteractionBase {
  readonly interactionType: 'question'
  readonly title: string
  readonly fields: OpenCodeFormField[]     // 原始 Form.Fields，保留完整语义
  readonly dshQuestions: AskUserQuestionItem[]
  readonly dshAnswer?: AskUserQuestionAnswer
  readonly openCodeAnswer?: Record<string, string | string[]>
}
```

映射约束：OpenCode `Form.Fields` 是 JSON-schema 风格字段；DSH `AskUserQuestionItem` 仅支持 id/question/options/kind。Bridge **只转换 `string` 与 `multiselect` 且带 `options` 的字段**；遇到 `number|integer|boolean|date|external` 或无选项字段 → `DELETE /form/{formID}?message=UNSUPPORTED_FIELD` 并产出 `user.question.required` 的失败态或 `agent.error`，**不静默丢弃字段**。答案映射：DSH `{id, selected, custom?}` → OpenCode `answer[key] = custom || selected`（multiselect 为 `string[]`）。

### 4.5 Pending Interaction Manager 生命周期规则

1. **同一 Session 多个待处理请求**：按 `nativeRequestId` 分桶；`approval` 与 `question` 可并存，互不阻塞。
2. **重复响应**：`status !== 'pending' && status !== 'responding'` 时直接返回原 `response`，不再调用 OpenCode API；`permission.replied` / `form.replied` / `form.cancelled` SSE 事件只用于状态确认。
3. **超时请求再响应**：`deadline` 到期后先置 `timed_out`，调 `session.permission.reply(decision:'reject')` 或 `session.form.cancel(message:'TIMEOUT')`；迟到的 DSH 响应不得再发 OpenCode 请求。
4. **Session dispose**：Manager 先结算所有 pending（approval → `reject`，question → `form.cancel`），再关闭 turn 与 Runtime；避免 OpenCode 侧悬挂回调。
5. **Runtime 异常退出 / SSE 断连**：所有 pending 置 `orphaned`，DSH 侧 `signal.abort()` 使 `approval.request` 返回 `cancelled`、`userQuestions.ask` 抛 aborted；不无限等待。
6. **并发审批和回答**：按 `dshSessionId` + `nativeRequestId` 加锁（单请求单飞），不同请求可并发。
7. **DSH UI 与 Runtime 状态不同步**：以 SSE `permission.replied` / `form.replied` / `form.cancelled` 为最终结果来源，Manager 仅在收到确认事件或 HTTP 204 后写 `resolved`；失配时记 `driver.raw` + `plugin:agent-driver/interaction-mismatch` 并收敛为 `orphaned`。

---

## 5. Canonical Event 设计

沿用三层链路 `OpenCode Native Event → OpenCodeEventAdapter → Canonical Event → DshEventProjection`，**不把 OpenCode 原生事件直接暴露给 DSH**。

现有 Canonical Event（`src/protocol.mjs:484-512`）已覆盖：`turn.started`、`step.started`、`agent.message.delta/completed`、`tool.started/completed/failed`、`tool.approval.required/resolved`、`user.question.required/answered`、`agent.error`、`turn.completed`、`driver.raw`。

**建议 B2.1 起新增 2 个 Canonical Event 类型**（`CANONICAL_EVENT_TYPES` 为开放扩展，按契约 0.1.0 属于 minor 增补）：

| 类型 | payload | 触发 | DSH 投影 |
|---|---|---|---|
| `input.steered` | `{ inboxId, text, delivery:'steer'\|'queue', ordinal? }` | `session.prompt` 返回 + `session.inbox.delivered` | `plugin:agent-driver/control` + live canonical（不写 DSH 已知事件） |
| `execution.interrupted` | `{ reason:'user'\|'shutdown'\|'superseded'\|'inactivity', requestedBy:'driver'\|'runtime' }` | `session.execution.interrupted` | `plugin:agent-driver/control` + `turn.completed(aborted)` |

Approval / Question 的 DSH 审计事件（`approval/asked`、`approval/decided`、`user-question/*`）由 `ctx.approval.request` / `ctx.userQuestions.ask` 自身写入，Bridge **不重复写**，避免重复落盘。

---

## 6. 状态转换图

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> running: send / steer(idle退化) / prompt accepted
  running --> running: steer delivered / queue delivered
  running --> awaiting_approval: permission.asked → approval.request
  running --> awaiting_question: form.created → userQuestions.ask
  awaiting_approval --> running: approval decided → permission.reply
  awaiting_question --> running: answer → form.reply / form.cancel
  awaiting_approval --> interrupted: interrupt / cancel /超时 / reject
  awaiting_question --> interrupted: interrupt / cancel /超时 / cancel form
  running --> interrupted: interrupt / cancel / session.execution.interrupted
  running --> failed: session.execution.failed / agent.error / 超时
  awaiting_approval --> failed: Runtime 异常退出 / SSE 断连
  awaiting_question --> failed: Runtime 异常退出 / SSE 断连
  interrupted --> idle: turn/end(aborted) + 状态对账
  failed --> idle: turn/end(error) + agent/error + 状态对账
  idle --> disposed: dispose
  running --> disposed: dispose
  awaiting_approval --> disposed: dispose
  awaiting_question --> disposed: dispose
  interrupted --> disposed: dispose
  failed --> disposed: dispose
  disposed --> [*]
```

**DSH-visible 投影**：`idle → running` 在首轮 `followup` 时发出；`awaiting_approval` / `awaiting_question` / `interrupted` / `failed` 期间保持 `running`（turn 未关闭），最终在 `turn/end` 后发 `idle`。因此不存在永久 `running`：每个活动状态都有明确的超时/断连/异常收敛路径（不依赖 120s 默认超时作为唯一兜底）。

---

## 7. 并发与异常处理

- **串行化输入**：`followup` 沿用 facade `_activityDone` 链；`steer`/`inject` 通过 OpenCode inbox 顺序投递，不绕过当前 turn 边界。
- **单飞控制**：`interrupt` 与 `cancel` 共享 `_interruptOnce()` 并 memoize，避免并发重复调用与重复 `turn/end`。
- **状态对账（State Reconciliation）**：每轮结束前以 `GET /api/session/active` + 最后一条 `session.execution.*` 事件共同判定；若 DSH 已 `idle` 但原生仍 `running`，立即补发 `interrupt` 并记 `plugin:agent-driver/state-mismatch`；若原生已结束但 DSH 仍 `running`，由 `execution.succeeded/failed/interrupted` 事件强制关闭 turn。
- **SSE 断连**：置 `disconnected`，Manager 结算 pending，pending turn 立刻失败并补发 interrupt（尽力），不等待 120s；不实现自动重连（B1.1 已知限制，留待后续）。
- **Session 隔离**：`PendingInteractionManager` 按 `dshSessionId` 分桶；每 Session 独立 Runtime Context、独立 SSE 与独立审批队列。
- **幂等**：`prompt` 传 DSH 生成的 `id`；重复 `reply` 由 Manager 去重；`reply` 404 视为已结算并核对 SSE 事件。

---

## 8. 兼容性与能力边界

| 能力 | OpenCode 实测支持 | DSH Contract 支持 | 需要 Bridge 转换 | 当前 DSH UI | B2 目标 |
|---|---|---|---|---|---|
| `send` / followup | ✅ `prompt` | ✅ | 幂等 id + turn 边界 | ✅ | 已支持，补齐状态对账 |
| `steer` | ✅ `delivery:'steer'` | ✅ `steer()` | `prompt` + inbox 回执 + canonical | ⚠️ 部分（inbox） | B2.1 实现 |
| `inject` | ✅ `delivery:'queue', resume:false` | ✅ `inject()` | 同上 | ⚠️ 部分 | B2.1 实现（保守） |
| `interrupt` | ✅ `POST /interrupt` | ⚠️ 仅 `cancel()` | `_interruptOnce` + `execution.interrupted` | ✅ cancel | B2.1 实现 |
| `cancel` | ✅ interrupt + inbox.cancel | ✅ `cancel(cause)` | cause → `turn/end.reason` | ✅ | B2.1 实现 |
| `approval` | ✅ `permission.list/reply` | ✅ `ctx.approval.request` | `once/reject` 映射（禁 `always`） | ✅ | B2.2 实现 |
| `question` | ✅ `form.list/reply/cancel` | ✅ `ctx.userQuestions.ask` | 受限字段子集转换 | ✅ | B2.3 实现 |
| `hostBridge` | ✅ API 存在 | ✅ `ctx.tools.execute` | 待 B3 | ✅ | **不做（B3）** |
| 跨进程恢复 | ❌ 未实现 | ✅ `resume` | 待 M3-C | ✅ | **不做（M3-C）** |

**API 存在 ≠ 端到端能力完成**：`session.form.create` 存在不代表 Agent 主动提问已打通；`permission.reply` 存在不代表 DSH 审批 UI 已接入（需 `ctx.approval` 注入与 turn 内调用）。

---

## 9. 测试矩阵（B2.1–B2.4 验收依据）

| 类别 | 场景 | 关键断言 |
|---|---|---|
| Input | idle send、running steer 多条、steer 顺序、inject 不唤醒 | `session.inbox.delivered` 顺序、canonical `input.steered`、无跨轮串扰 |
| Interrupt | 慢模型执行中 interrupt、awaiting_approval 中 interrupt | `interrupted===true`、`/api/session/active` 清空、`turn/end aborted`、DSH idle |
| Cancel | cancel(user/parent/hook/disposed) | inbox 清空、cause 映射正确、disposed 绝不写 completed |
| Approval | allow-once、reject、超时、重复响应、多请求并发、dispose 中有 pending | `permission.reply` 与 `approval/asked`/`approval/decided` 成对、无 `always`、无二次 reply |
| Question | 单选/多选字段、用户回答、取消、超时、不支持字段 fail-closed | `form.reply`/`form.cancel` 对应、DSH 答案映射正确 |
| Interaction Manager | 同 Session pending 隔离、迟到响应、Runtime 崩溃、SSE 断连 | 全部 pending settled、无悬挂 Promise、无资源残留 |
| State Reconciliation | 原生先结束、DSH 先失败、假 idle、永久 running | 状态对账无永久 running、记录 mismatch |
| 稳定性与回归 | 双 Session 并发交互、连续 dispose、F01–F10、M1/M2/M3-A/B0/B1/B1.1 | 全绿、进程/临时目录/HTTP/pending 清零、Native 不受影响 |

---

## 10. 分阶段实施计划

| 阶段 | 范围 | 前置 | 能力声明变化 |
|---|---|---|---|
| **M3-B2.0** | 本契约审查与设计文档 | M3-B1.1 COMPLETE | 无 |
| **M3-B2.1** | `Input Bridge` + `Interrupt Bridge` + `State Reconciliation` + `_interruptOnce` + 2 个 canonical 类型 | B2.0 确认 | `lifecycle.{interrupt:true, steer:true, followupQueue:true}` |
| **M3-B2.2** | `Approval Bridge` + Pending Interaction Manager（审批部分）+ `ctx.approval` 注入 | B2.1 | `permissions.{approval:true, callIdCorrelation:true, policyMapping:true}` |
| **M3-B2.3** | `Question Bridge`（受限字段子集）+ Manager 提问部分 + `ctx.userQuestions` 注入 | B2.2 | `permissions.userQuestions:true` |
| **M3-B2.4** | 并发交互、重复响应、超时、销毁、异常断连稳定性验证 + 全量回归 | B2.3 | `compatLevel` 仍 L1（无 Host Tool Bridge，不达 L2） |

---

## 11. 风险与兼容性限制

1. **DSH 状态闭联合**：`agent/status` 无法表达 awaiting/interrupted/failed；等待期间保持 `running`，必须靠 turn 关闭保证不永久 running；DSH UI 若只看 `agent/status` 将看不到审批/提问细分态，需通过 canonical/plugin 记录投影（UI 工作不在 B2 范围）。
2. **Approval 单次授权**：OpenCode 支持 `always`，DSH 只提供 `allowed-once`；Bridge 禁止映射 `always`，用户若需永久授权需另设策略（M3-B3 权限策略映射）。
3. **Question 字段子集**：OpenCode 表单支持数字/布尔/日期/external 字段，DSH `AskUserQuestionItem` 不支持；B2.3 对不支持字段 fail-closed（取消表单），不得静默丢弃。
4. **Steer 粒度差异**：OpenCode `steer` 在「下一次模型调用前」生效，DSH `steer` 在「下一个 step 边界」生效；多轮工具循环中的精确边界由 OpenCode 决定，Bridge 不伪造 DSH step 语义。
5. **`session.idle` 不发出**：v2.6.7 运行时不发送该事件，状态收敛必须依赖 `session.execution.*` + `/api/session/active`。
6. **Host Tool Bridge 未实现**：`permission.asked` 仅覆盖 OpenCode 原生工具（如 `shell`）；`ctx.tools.execute` 桥接属 M3-B3，B2 不提前声明 `tools.hostBridge`。
7. **Console / UI 差异**：DSH 原生设置页与 Session 级 Runtime 选择仍延后；本阶段仅保证契约与服务端能力。

---

## 12. 结论

基于 DSH 0.3.0-rc.5 源码与 OpenCode v2.6.7 OpenAPI/实测，M3-B2 的控制契约具备明确可实现路径：send/steer/interrupt/cancel 语义可区分，Approval 与 Question 可共用 Pending Interaction Manager 而保留独立协议，Canonical 三层映射可延续。建议按 B2.1→B2.2→B2.3→B2.4 顺序实施；本阶段未修改生产代码。