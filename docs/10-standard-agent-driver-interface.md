# 10 — 标准 Agent Driver 接口定义

> **状态**：v1.2（2026-12-27），在 1.2 设计基线之上同步 `dsh-agent-runtime-dock` 的 0.4 适配（宿主 `AgentFactory.start`、`Agent.wake()`、`enter/announce`、恢复入口统一为 `resume`）。
> **宿主基准**：仓库版本门禁内的 `@deepseek-ai/dsh-agent@0.4.0-rc.1` / `@deepseek-ai/dsh-agent-loop@0.4.0-rc.1`（0.3 不再兼容）。
> **唯一标准**：DSH 官方 `Agent`、`AgentFactory`、`Model`、`Inbox`、`AgentOptions` 与 `agent/*` 事件契约；不新增第二套 Driver 专用 Agent 表面。

---

## 1. 目标与边界

### 1.1 核心原则

1. **Dock 持有唯一 `AgentFactory`**
   - 只有 `src/plugin.mjs` 调用 `ctx.agents.setFactory(dock)`。
   - `dock.mjs`、Driver 与 `ExternalAgentFacade` 均不得再次调用 `setFactory()`。
   - `ctx.agents.create()` / `resume()` / `createFromData()` 全部经 Dock 路由到 Native、Claude 或 OpenCode。

2. **Native / Claude / OpenCode 对外呈现同一个官方 `Agent`**
   - Driver 不再维护自己的公开 Agent 形状；Claude / OpenCode 使用共享 `ExternalAgentFacade` 实现官方 `Agent` 契约。
   - Native 直接复用捕获的官方 AgentLoop Factory 产出的真实 `Agent`。

3. **`enter()` + `announce()` 是发布原语（0.4 已移除 `register()`）**
   - DSH 0.4 的 `AgentRegistry` 不再提供 `register(agent)`；官方原语是 `enter(agent)` + `announce(agent, source, signal)`。
   - Dock 的 Factory 路径与外部 Agent 发布都使用 `agents.enter()` + `agents.announce(agent, source, signal)`，并保留 `setup`/commit 失败回滚与 owner `dispose()` 语义。

4. **Driver Runtime 只是执行适配器**
   - 外部 Driver 不直接实现公开 `agent.model` / `agent.inbox` / `agent.status` 语义；这些由 `ExternalAgentFacade` 统一实现。
   - Driver 只接收 facade 在标准生命周期中传递的输入、捕获后的模型选择、取消信号和清理请求。

### 1.2 分层职责

| 层 | 职责 | 不负责 |
|---|---|---|
| DSH Host | `SessionStore`、Session 日志与投影、`AgentRegistry`、工具/审批/问题服务、UI/客户端 | 外部 Runtime 内部执行与协议 |
| Dock | 单一 `AgentFactory`、Driver 路由、Link 持久化、rebind 限制、live handle 跟踪、资源所有权 | Driver 私有协议和模型请求 |
| `ExternalAgentFacade` | 官方 `Agent` 完整表面、`model`、`inbox`、`status`、`ctx`、事件分发、`cancel`/`whenIdle`/`runMaintenance`、发布顺序与回滚 | 具体 Runtime 的推理/工具循环 |
| Driver Runtime Adapter | `prepareTurn`、`send`、`steer`、`inject`、`cancel`、可选 `runMaintenance`、`snapshot`、`dispose`；原生日志到 DSH 事件的投影 | 选择模型/读取凭证、直接写 Session Link、直接操作 Host Factory |
| Model Management | `ModelResolver`、Model Adapter、`ModelBindingService`、preview/commit 模型切换 | 决定 Runtime 内部执行细节 |

### 1.3 宿主版本说明

- 当前基准 `0.4.0-rc.1`：`AgentFactory` 使用 `start(ownerCtx, request)`（`request.kind: 'create' | 'resume' | 'data'`）；`Agent` 表面包含 `wake()`；`AgentRegistry` 使用 `enter/announce`（无 `register`）；持久化恢复统一走 `ctx.agents.resume({ resumeSessionId })`。
- `Dock.start()` 是唯一的宿主 Factory 入口适配层；`ExternalAgentFacade` 实现 `wake()` 并通过 `_wake()` 复用现有 delivery/latch 状态机；内部 Driver 契约保持 `createAgent` / `resume` / `createFromData` 不变。

---

## 2. 官方 `Agent` 标准表面（Required）

**术语约定**：本仓库所有“Driver”均指 `AgentDriver` 工厂对象；它创建/恢复后返回的 `handle.agent` 必须是完整官方 `Agent`。

```ts
interface Agent {
  readonly id: SessionId
  readonly options: AgentOptions
  readonly session: Session
  readonly model: Model
  readonly inbox: Inbox
  readonly status: 'idle' | 'running'
  readonly ctx: Context

  cancel(cause: AgentCancelCause, options?: { keepInbox?: boolean }): void
  whenIdle(): Promise<void>
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
  send(message: UserMessage, target: 'next-turn' | 'next-step', wakeup: boolean): void
  followup(message: UserMessage): void
  steer(message: UserMessage): void
  inject(message: UserMessage): void
  wake(): void
}
```

### 2.1 身份与选项

- `id === session.id`；`session` 必须来自官方 `SessionStore`，DSH Session Log 是会话事实的唯一权威来源。
- `options` 是稳定身份的**只读实时访问器**（只读 Proxy；每次属性读取按当前状态重新计算），只暴露 `provider`、`model`、`reasoningEffort`、`maxTokens`（存在时才可枚举），不得暴露凭证值或 secret 引用。
  - `provider` / `model` / `reasoningEffort`：优先取 `facade.model.current()` 的完整选择；`current()` 为 `undefined` 时回退创建时 `agentOptions`。选中选择省略 `reasoningEffort` 时表示适配器默认值，不回退旧 effort；`model.select()` 后立即反映（同进程 live selection）。
  - `maxTokens`：优先取当前有效 Binding 参数（Claude `ctx.modelConfig` / OpenCode `ctx.modelBinding` 的 `parameters.maxTokens`），否则回退创建时 `agentOptions.maxTokens`；模型切换提交后随 Binding 更新，无需重启 Agent。
  - 历史会话不读取 DSH 当前默认模型，也不随默认模型变化；新会话在创建时把 DSH 当时模型冻结为首个 Binding。`options` 不是 create 时快照，但也不是“跟随 DSH 默认模型”的入口。
- 模型路由不得由 Driver 私有字段覆盖；外部 Driver 的公开路由只能来自共享模型控制器与 Binding。

### 2.2 `model` — 持久模型选择与恢复语义（1.4）

1.4 取消“无显式选择时跟随 DSH 默认模型变化”。外部 Driver 的 `model.current()` 由共享模型控制器实现（`ClaudeModelSelectionController` / `OpenCodeModelSelectionController`），优先级固定为：

```text
当前进程显式 model.select 的 live selection
  > 最近一次成功提交的 Model Binding 推导的初始选择
  > undefined（仅 legacy/fake 无 Binding 路径可回退创建时 agentOptions）
```

- 控制器构造时以最新已提交 Binding 的模型快照生成 `initialSelection`（`initial*ModelSelection(binding)`）；本进程未显式 `select` 前，`current()` 只返回它。
- 恢复/重启时**不读取历史 `model/selection` 作为默认值**：日志中残留的未提交或失败选择（与 Binding 不同）会被忽略，不会在下一 turn 重试；旧版本中成功提交的选择与 Binding 一致，恢复后仍返回同一模型。
- 同一进程内 `select()` 成功追加后，live selection 保存在控制器内存，`current()` 立即返回它；next turn 预检失败也不清除 live selection，因此同一进程下一 turn 仍可重试；进程重启后回到 Binding 语义。
- 读取不产生持久事件，不改变已准备好的步骤；不读取 `request/header` 或 DSH live 默认模型。
- `model.select(selection)`：
  - 校验选择形状（非空 `provider` / `model`，可选非空 `reasoningEffort`）；非法输入抛 Driver 对应 `*_MODEL_BINDING_FAILED`（`details.causeCode = 'MODEL_SELECTION_INVALID'`），不改变内存状态。
  - 只持久追加 `model/selection`（完整替换旧选择；省略 `reasoningEffort` 表示适配器默认值，不继承旧 effort，也不在此时查询默认值）；写入失败抛 `*_MODEL_BINDING_FAILED`（`MODEL_SELECTION_RECORD_FAILED`），保留原始 cause 并脱敏，live selection 保持不变且可重试。
  - **no-op 边界**：同进程内与当前 live selection 相同，或尚未 live select 且与初始 Binding 选择相同 → no-op；其余（包括新进程再次选择与日志中残留未提交记录相同的值）都追加新的 `model/selection`，形成新的显式意图并在下一 turn 正常预检。
  - 不立即切换 Runtime，不发起模型请求，不修改 Model Binding；可用性、兼容性、凭证校验发生在下一 turn 的 Driver preflight。
- 诊断：`runtime.snapshot()` 可暴露只读 `ignoredPendingSelection: true`（仅当本进程未 live select 且日志中最新 `model/selection` 与初始 Binding 不一致时）；不新增持久事件、不改写日志。
- O7 显式刷新触发的 Binding 更新由 Driver 内部通过 `adoptBindingSelection(selection)` 采纳为新基线（非公开 Agent API）；若仍有与旧 Binding 不同的 pending live selection，则保留 pending 选择并在下一 turn 走显式切换。

### 2.3 模型切换、Binding-first 恢复与显式刷新（标准时序）

**有效选择优先级（下一 turn）**：

```text
当前进程显式 model.select 的 live selection
  > 最近一次成功提交的 Model Binding（initialSelection）
  > 创建时 agentOptions 回退（仅无模型控制器的 legacy/fake 路径）
```

- 无显式 `model/selection` 的历史会话，DSH 当前默认模型改变或当前默认配置不可解析时，下一 turn **不跟随**，继续使用 Binding 的模型快照。
- 新会话在创建时以 DSH 当时解析到的模型为首个 Binding（`bindingMode:'created'`），之后同样冻结；模型切换只来自显式 `model.select()` 或管理显式刷新。
- 显式 `model/selection` 固定会话选择，不被部署默认模型变化覆盖；切换失败不写 Binding、不改变有效选择。
- Model Binding 是目标 Runtime 的**运行快照**，也是历史会话恢复的唯一模型事实来源；模型切换在提交前不得改写有效 Binding。

**Binding-first 恢复（`ModelBindingService.resolveForSession({ mode:'resume' })`，O2）：**

1. 断言 `runtimeId` / `driverId` 与已有 Binding 一致，否则 `MODEL_SWITCH_FORBIDDEN`；无 Binding 的旧会话保持首次恢复解析当前 DSH 配置并创建 Binding 的路径。
2. 以 `existing.model` 为基准；`resolver.resolveCurrent()` 仅 best-effort：失败不阻断恢复（`allowSwitch:false` 时捕获并跳过）。
3. 只有当当前配置与 Binding **模型身份一致**（`sameModelIdentity`：providerId/modelId/endpoint/`source.configId`）且当前 `secretRef` 非空且不同，才刷新 `credentials.secretRef`；模型、endpoint、参数保持 Binding 快照。
4. 用 Binding 模型 + `credentialStatus(secretRef)`（当前配置 secretRef 相同且带 `configured` 时可复用）做适配器兼容性检查；不兼容 → `MODEL_INCOMPATIBLE`；凭证未配置/无法解析 → `MODEL_SECRET_UNAVAILABLE`，均 fail-closed，不启动 Agent。
5. 返回值附非敏感诊断 `credentialRefresh: 'refreshed' | 'skipped' | 'unavailable'`（以及 `credentialRefreshed`、`switched` 等），只读诊断不写入 Binding/Link。
6. 写回 Binding 仅当刷新了凭证引用或 `updatedAt` 变化；默认恢复**不**自动刷新 endpoint/参数/配置版本。

**显式配置刷新（O7，仅管理 API）：**

- 入口：`manager.refreshSessionModelBinding({ sessionId, runtimeId, driverId, selection? })`；默认沿用 Binding 的 provider/model，不传时自动推导 selection；**当前无 UI/HTTP 入口**，默认创建/恢复流程不会调用。
- 规则：`runtimeId`/`driverId` 必须一致；要求 provider/model 身份不变，模型不同 → `MODEL_SWITCH_FORBIDDEN` 并提示使用显式模型切换；`previewModelSwitch` + `resolveModelSwitchCredential` 全部通过后才写 Binding；生成 `bindingMode:'switched'`、`refreshReason:'explicit-config-refresh'` 的新快照（保留原 `createdAt`），可更新 endpoint、`source.configId/revision`、参数、`secretRef` 引用；失败不写 Binding。
- 生效：Claude 每 turn 的 `createModelLaunch()` 比较最新已提交 Binding 与运行中配置（配置指纹 + `secretRef`），无不同 pending selection 时采纳新 Binding 并用于该 turn launch；OpenCode `prepareTurn()` 检测最新已提交 Binding 的配置指纹/`secretRef` 变化后，以该 Binding 为目标走 `_switchModel`：满足 O5 复用条件时在当前宿主切换/仅更新 Binding 与 Link 摘要（例如仅 revision 变化，不重建宿主），否则重建宿主持有该已提交 Binding（不再二次提交），随后 swap context。均不自动发生，需显式 refresh。

**Turn Preflight / Switch Transaction（必须在任何模型请求之前完成，O4）：**

共享协调器 `src/management/model-switch.mjs` 统一提供 `previewModelSwitch`、`resolveModelSwitchCredential`、`commitModelSwitch`、`summarizeModelBinding`、`modelConfigFingerprint`；两个 Driver 的创建预检与 turn 切换都走同一顺序：

1. 捕获：turn 开始前捕获一次 `facade.model.current()`；同一 turn 准备期间的后续选择变化留到下一 turn。
2. `preview`：经 `ModelResolver.resolveCurrent(selection)` 解析目标配置，经 Model Adapter 检查兼容性（`compatible === true`；必要时校验 `adapterVerified`），确认 `credentials.secretRef` 存在；不写 Binding、不改 Runtime、不解析 secret 值。失败为稳定 `MODEL_*`（`MODEL_SELECTION_INVALID` / `MODEL_CONFIG_UNAVAILABLE` / `MODEL_INCOMPATIBLE` / `MODEL_ADAPTER_UNVERIFIED` / `MODEL_SECRET_UNAVAILABLE` 等）。
3. 凭证：`resolveModelSwitchCredential` 按需瞬时解析 secret，仅用于本次 Runtime 准备；错误不包含 secret 值。
4. Driver 准备目标 Runtime/Launch：
   - Claude：构造每 turn 的 SDK `query()` launch（目标 model/effort、瞬时环境变量）；不写盘、不改旧 Binding。
   - OpenCode：按目标配置生成内存 SDK config；满足 O5 复用条件（同 providerId/providerKey、同 endpoint、同 `secretRef`、同协议/package，secret 指纹一致，目标 model 在 host 预置目录且 variant 在该模型 allowlist 中，`contextWindow`/`maxTokens` limit 与预置一致）时可直接在当前宿主上 `switchModel`（无需重建 host/SQLite 复制）；host 预置目录在创建宿主时 best-effort 通过 DSH `llm.listModels(providerId)` 解析同路由模型得到（1.5s 超时 / 最多 64 个候选；失败则目录仅当前模型，自动回退重建）。否则走安全重建路径（克隆当前 live SQLite 到新隔离 dataDir → 新嵌入式 SDK host → 校验原生会话 → `switchModel` → 启动事件流并重建 Host Tool Bridge）。迁移前任何失败都释放本次新资源；复用提交失败时 best-effort 用旧 native model 回滚原生会话模型，旧 Binding/host 保持可用。
5. 提交：准备成功后 `commitModelSwitch` 写版本化 Binding（切换为 `bindingMode:'switched'`；创建为 `mode:'create'`）；Driver 在提交点之后才 swap live context / 更新 Link 摘要与投影，然后才允许发送本 turn 请求。OpenCode 复用路径提交失败时 best-effort 用旧 native model 回滚原生会话模型，旧 Binding/旧 host 保持不变。
6. 失败 fail-closed：任一步失败 → 释放本次新资源 → 旧 Binding、旧 Link、旧 Runtime/Host 保持不变 → Driver 抛 `CLAUDE_MODEL_BINDING_FAILED` / `OPENCODE_MODEL_BINDING_FAILED`（`details.causeCode` 保留共享 `MODEL_*`）→ 不向错误模型发请求。
7. `reasoningEffort` 由 Model Adapter 声明支持与映射；未验证映射前必须显式声明不支持并拒绝，不得静默降级或丢弃（1.4 起 OpenCode 以 variant 映射支持；1.5.2 起按模型 `metadata.reasoningEfforts` 声明的 effort 开放（排除 `off`），无 metadata 时回退已实测的 `low/high/max`，其它值 fail-closed，见 §6）。

### 2.4 `inbox` — 官方持久待处理输入

外部 Agent 同样实现完整 `Inbox` 契约；1.4 起 `ExternalAgentFacade` 通过 `ExternalDurableInbox` 落地，不再以 unsupported 占位：

```ts
interface Inbox {
  readonly nextTurn: readonly UserMessage[]
  readonly nextStep: readonly UserMessage[]
  clear(): void
  append(target: InboxTarget, message: UserMessage): void
  prepend(target: InboxTarget, message: UserMessage): void
  replace(messageId: MessageId, newMessage: UserMessage): boolean
  remove(messageId: MessageId): boolean
  splice(target: InboxTarget, start: number, deleteCount: number, inserted: UserMessage[]): UserMessage[]
}
```

- **状态来源**：`ExternalDurableInbox` 从 `session.snapshotEvents()` 增量 fold 已提交的 `agent/inbox/spliced` 事件（移植 DSH 0.4.0-rc.1 `@deepseek-ai/dsh-agent-loop/src/inbox.ts` 的 `inboxProjectionDefinition` / `ReactLoopInbox` 折叠与命令语义，并注明来源）。折叠结果与宿主已注册的官方 `inbox` 投影一致（`queues.next-turn/next-step` 与 `claim.pending/interrupted`）；只写已知 `agent/inbox/spliced`，不新增持久事件类型，也不依赖私有 projection handle。事件形状：`{ target:'next-turn'|'next-step', start, removedCount?, inserted: UserMessage[], outcome?:'canceled' }`。
- `nextTurn` / `nextStep` 为 frozen 只读快照；`clear` / `append` / `prepend` / `replace` / `remove` / `splice` 全部可用。`clear()` 先清 `next-step` 再清 `next-turn`；`replace` / `remove` 返回消息此前是否 pending。
- 命令层 `splice` 采用标准 JS `Array.prototype.splice` 归一化（负 start、越界 clamp、非整数截断）；重复 id 在任何写入前抛 `INBOX_MESSAGE_DUPLICATE`；持久日志中非法/越界 splice 在 fold 时抛错（`invalid persisted inbox splice at session seq N`），不破坏宿主投影。
- **事件**：每次插入逐消息 emit `agent/inbox/inserted`；删除/替换/clear/cancel 逐消息 emit `agent/inbox/discarded`；消费时 emit `agent/inbox/claimed`（`{ message, turn }`）；`replace` / `splice` 先 discarded 旧消息再 inserted 新消息。claim 发生在 `runtime.send` 之前，`turn` 等于此前 `turn/start` 数 + 1（不重复写 `turn/start`）；turn 内成功交付的 steer/inject 随后 claim。
- **中断恢复**：turn 被中断后未开启 step 的 claim 在 `turn/end(interrupted)` 记为 `claim.interrupted`；facade 初始化（Session announce 后）调用 `restoreInterrupted()` 把 crash-orphaned claim 放回 `next-turn` 头部（追加 splice + inserted）。空闲时写入的队列在 dispose/reopen 后保留；恢复本身不自动开 turn，需新的 wake 触发。
- `send(message, target, wakeup)` 合法矩阵：`target ∈ {'next-turn','next-step'}` × `wakeup ∈ {true,false}`，即 `followup` = next-turn + wake、`steer` = next-step + wake、`inject` = next-step + no wake、`next-turn + false` 仅入队不唤醒；非法 target 或非 boolean wakeup 抛 `DriverCapabilityUnsupportedError`。字符串或无 id 的 legacy `UserMessage` 会浅拷贝并合成 `msg_ext_<uuid>`，不修改调用方对象。
  - `followup`：idle 时开启 turn；running 时在 `next-turn` 排队，turn 完成后 FIFO 一条一条开启普通 turn。
  - `steer`：running 时调用 `runtime.steer` 并在最近 step 边界消费；idle 时作为 primary 经 `runtime.send` 开启 turn。
  - `inject`：running 时调用 `runtime.inject`；idle 时留在 `next-step` 等待后续 wake；非唤醒 next-step 不会自行开启 turn。
  - next-step 交付前等待 `runtime.snapshot()` 就绪：若提供 `activeTurnId` 则须等于当前 turn（若同时提供 `queryActive` 亦须非 `false`）；两者都未提供的 fake 视为就绪；最多等待 10s。若投递失败恰逢 turn 结束/取消，不伪造 `agent/error`，消息留在 inbox（唤醒型 steer 在活动收敛后开启下一 turn，非唤醒 inject 等待后续 wake）。
  - 取消后提交的唤醒输入会改路由到 `next-turn` 并 latch，待被中止活动收敛后开启新 turn。
- Runtime 无 `runtime.steer` / `runtime.inject` 时，所请求的步骤级语义必须抛 `DriverCapabilityUnsupportedError`（`details.capability = 'lifecycle.steer' | 'lifecycle.inject'`），不得静默改写为 followup。
- `followup` / `steer` / `inject` / `send` 返回 `void`；等待整体空闲使用 `whenIdle()`。
- 已知限制：steer/inject 的投递模式是进程内元数据；重启后恢复的 parked next-step 项在非自身 primary 的 turn 中默认按 inject 交付（若成为唤醒 primary 则经 `send` 开启 turn）。

### 2.5 `cancel` 与 `whenIdle`

- `cancel(cause, options)`：
  - 已 dispose 后直接返回；`cause.kind === 'disposed'` 走 dispose 路径。
  - 默认（`keepInbox !== true`）按官方顺序清空 `next-step` 再清空 `next-turn` 并逐消息 emit discarded；`keepInbox: true` 保留两队列且不发 discarded。
  - **idle 时**：仍按官方 0.4 语义默认清空 pending inbox（`keepInbox: true` 可保留），但绝不 abort 活动、不武装后续取消；所谓“无活跃活动为 no-op”仅指不中止/不开启未来活动。
  - **活跃时**：第一个 cause 对当前活动生效；中止当前 turn 或 between-turn maintenance；running 时调用 `runtime.cancel(normalized, opts)`（fire-and-forget，异常被包含）；maintenance 只 abort 维护 signal、不调用 `runtime.cancel`；`keepInbox: false` 同时清除该活动的 `wakeRequested` latch。
  - 队列写入失败仍必须中止已接纳的活动，并把队列错误同步抛给调用方（`finally` 中 abort）。
  - 不武装后续任务：新 maintenance/turn 使用全新未 abort 的 signal。
- `whenIdle()`：循环等待当前 `_activityDone` 直至稳定，覆盖 turn、消费中的队列输入、maintenance 及其后因 wake 开启的新 turn；从不 reject，不代表某条特定消息成功结算。
- `dispose()` 幂等：置 disposed、abort 活动/维护、调用 `runtime.dispose()`、等待 `whenIdle()`、清理内存 delivery/mode 状态；scope / `SessionData` 仍由 `createExternalAgentHandle` 的 teardown 释放。facade `dispose()` 保留持久 inbox；`cancel({kind:'disposed'})` 默认清空（`keepInbox:true` 保留）。

### 2.6 `runMaintenance`

- 仅在 phase 真正 `idle` 且未 disposed 时**同步**认领；turn 运行中、已有 maintenance 或 disposed 时同步抛 `AgentBusyError`（`name='AgentBusyError'`，`code='AGENT_BUSY'`，message `agent "<id>" already has active work`）。
- 任务收到 `AbortSignal`，由 `cancel()`（规范化 cause）或 dispose（`{kind:'disposed'}`）中止；`cancel()` 对当前维护生效一次，不武装后续任务。
- 执行期间公开 `status` 保持 `'idle'`；新的唤醒输入留在 inbox 并 latch，任务结束后若存在 pending 则开启 turn；`whenIdle()` 同时跟踪维护任务与其后释放的唤醒工作；任务 fulfillment/rejection（含同步 throw → reject）原样保留。
- `cancel()` 在 maintenance 期间不调用 `runtime.cancel`；释放后不得遗留未跟踪的任务或活动。

### 2.7 `status`、`ctx` 与事件

- `status` 由 facade 阶段机推导，只在 `idle` ⇄ `running` 间变化；每次切换发出 `agent/status`。maintenance 期间公开 status 保持 `idle`（即使 `whenIdle()` 尚未 resolve）。`emitStatus()` 仅为旧 runtime fake 保留的 deprecated no-op，runtime 不能绕过阶段机改状态。
- `ctx` 为 Agent 作用域上下文，由官方 `createScope` 创建；`setup(agentCtx, agent)` 只做组合，setup/commit 失败或 owner dispose 必须回滚并清理。
- `wake()`：0.4 宿主契约成员；facade 已实现（空队列/已 disposed 为 no-op，维护或 aborted 活动上 latch，空闲且有 pending 时启动 driver）。
- 必需事件：
  - `agent/created` / `agent/disposed`：由 registry 发布与移除时发出，Driver 不直接伪造；
  - `agent/status`：状态切换；
  - `agent/error`：step/turn 失败（带 `agent`、`turn`、`step`、`error`）；
  - `agent/assistant-stream`：流式输出（`start` / `chunk` / `end` 帧）；
  - `agent/inbox/inserted|claimed|discarded`：inbox 变更（由 facade/`ExternalDurableInbox` 逐消息发出，live-only）。
- 仅官方 AgentLoop 驱动的拦截事件（如 `agent/pre-step`、`agent/request-finish`、`agent/turn-stopping`）不在外部 Driver 的标准执行路径上；如未来需要，须单独定义可由 Runtime Adapter 实现的等价钩子，不得假装已触发。

---

## 3. Driver Runtime Adapter SPI

公开 `Agent` 之下，Driver 只需实现执行适配器：

```ts
interface DriverRuntimeAdapter {
  /** 每个 turn 开始前调用；完成模型验证/切换预览与 Runtime 准备，失败必须无副作用。 */
  prepareTurn(context: {
    turn: number
    effectiveSelection: Readonly<ModelSelection> | undefined
    signal: AbortSignal
  }): Promise<TurnLaunch>

  /** 使用 prepareTurn 返回的 launch 执行该 turn；事件投影进 DSH Session。 */
  send(input: DriverTurnInput, launch: TurnLaunch): Promise<void>

  steer?(input: DriverTurnInput): Promise<void>
  inject?(input: DriverTurnInput): Promise<void>
  cancel?(cause: AgentCancelCause, options?: { keepInbox?: boolean }): Promise<void>
  runMaintenance?<T>(task: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T>
  snapshot?(): DriverSessionSnapshot
  dispose(): Promise<void>
}
```

约束：

- `prepareTurn` 是模型切换的唯一入口，由 facade 在 turn 启动时调用一次；同一 turn 的重试复用同一 launch 选择。
- `prepareTurn` 成功返回后，如果后续 commit 或 send 启动失败，Driver 与 facade 必须回滚本次临时资源，并保持旧 Binding。
- Driver 内部不得读取/选择模型凭证；凭证只允许在准备 launch 时通过 Model Resolver 瞬时解析并注入子进程/Runtime，不进入 argv、文件、Link、Binding 快照、日志或错误消息。
- `cancel` 与 `dispose` 幂等；所有失败路径释放 SessionData、子进程、HTTP server、MCP server 与临时目录。
- 非空白会话跨 Driver 切换仍未定义 handoff 语义，继续 fail-closed；模型切换不改变 Driver。

---

## 4. 模型管理改造点（1.4 已实现）

| 组件 | 1.4 已实现行为 |
|---|---|
| `ModelBindingService` | 创建时绑定 DSH 当前模型为首个 Binding；**Binding-first resume**（以已有 Binding 为兼容性/凭证基线，当前配置解析 best-effort、失败不阻断；仅同模型身份 + `secretRef` 变化时刷新凭证引用；返回只读 `credentialRefresh` 诊断）；`previewSwitch` / commit 由共享协调器驱动；`switchModel` 显式切换（`allowSwitch:true`）；默认恢复不自动刷新 endpoint/参数 |
| 共享模型切换协调器（`src/management/model-switch.mjs`） | `previewModelSwitch`（解析 + 兼容性 + secretRef 存在性，无写入）、`resolveModelSwitchCredential`（瞬时凭证）、`commitModelSwitch`（版本化 Binding 提交）、`summarizeModelBinding` / `modelConfigFingerprint`（安全摘要 / 配置指纹）；Driver 失败保留共享 `MODEL_*` 于 `details.causeCode` |
| 共享模型控制器（`ClaudeModelSelectionController` / `OpenCodeModelSelectionController`） | 复用官方 `model/selection` 与 `model.current/select` 语义；初始选择来自最新成功 Binding；同进程 live selection 可重试，跨进程忽略未提交/失败选择；`ignoredPendingSelection` 只读诊断；Driver 内部 `adoptBindingSelection` 用于 O7 刷新 |
| Claude Driver | 逐 turn SDK launch；创建预检与切换经共享 preview → credential → buildClaudeTurnLaunch → commit；O7 显式刷新在下一次 launch 采纳新配置；`reasoningEffort: true` |
| OpenCode Driver | 嵌入式 SDK host；创建/切换经共享 preview/credential → 宿主准备 → commit → swap；O5 同 provider 复用可用时在当前宿主 `switchModel`（不重建/不复制 SQLite），否则安全重建并克隆 SQLite；O6 variant 映射（DSH 声明 effort 或默认 `low/high/max`）；O7 配置指纹变化触发 O5 复用或重建；`callIdCorrelation: true`（仅原生工具/审批） |
| `ExternalAgentFacade` | 完整实现 `model`、`inbox`、`runMaintenance`、live `options`、`cancel/whenIdle`、状态/错误事件；`wake()` 按 0.4 契约实现 |

---

## 5. 一致性验收矩阵

Native、Claude、OpenCode 使用同一组契约测试（无法真实运行的 Runtime 用 fake SDK/Driver 测契约；真实 Runtime 测试按环境 skip，不能伪装 PASS）：

| 编号 | 场景 | 断言 |
|---|---|---|
| T1 | Agent 表面完整性 | 所有官方字段/方法存在；`id === session.id`；`status` 转换正确；`dispose()` 幂等并从 registry 移除 |
| T2 | 事件与 scope | `agent/created`、`agent/status`、`agent/error`、`agent/assistant-stream`、inbox 事件；`ctx` 注册随 dispose 撤销；失败发布完整回滚 |
| T3 | `model.select/current` | select 只追加 `model/selection` 不触发请求；同进程与 live/初始 Binding 相同为 no-op；非法输入拒绝；`current()` = 本进程 live selection → 最新成功 Binding；恢复时忽略历史未提交/失败 selection；`options` 为只读实时 Proxy，反映当前选择与 Binding `maxTokens` |
| T4 | 下一 turn 切换 | select 后当前 turn 不受影响；下一 turn prepareTurn 捕获新选择；成功路径 Binding 为 `switched` 且模型请求使用新路由 |
| T5 | 失败 fail-closed | 不兼容/无凭证/无效配置：不写 Binding、旧 Runtime/Binding 保持不变、不发错误模型请求、错误可观测；Driver 失败保留 `causeCode` |
| T6 | 恢复语义（1.4 替代“默认模型跟随”） | 仅最近一次成功提交 Binding 跨重启生效；未提交/失败选择不重试；同进程失败后仍可重试；DSH 默认配置不可用或已切换为其它模型时，历史会话仍按 Binding 恢复；无 Binding 的旧会话才首次解析当前配置 |
| T7 | inbox 与取消 | 命令 API、重复 id/越界拒绝、与官方 inbox 投影一致、跨重启队列恢复；inserted/claimed/discarded 事件；followup/steer/inject/send 矩阵；cancel 默认清空且 keepInbox 保留；idle cancel 不中止活动；whenIdle 收敛 |
| T8 | maintenance | 仅 idle 可同步认领；忙时同步抛 `AGENT_BUSY`；cancel 中止一次且不武装后续；dispose 中止；期间 status 保持 idle；whenIdle 跟踪；结果/拒绝原样返回 |
| T9 | 生命周期清理 | create/resume/createFromData 失败关闭 SessionData；dispose 后无子进程/临时目录/活跃 handle 泄漏；GC 只清理带标记、过期且 owner 已退出的目录；受控清理仅在 DSH Session 不存在且无 live handle 时生效 |
| T10 | 路由边界 | 空白会话 rebind 允许；非空白跨 Driver 锁定/fail-closed；模型切换不改变 Driver；跨 Driver Model Binding 拒绝 |
| T11 | 新会话选择与失败提示（O11） | pi-ai per-model endpoint 可解析时 OpenCode 可选并完成 mock turn（含 reasoningEffort）；Claude 不兼容 OpenAI 协议时 fail-closed 且回滚 native 仍可发送；UI API `error.hint` / `details.hint` + 客户端可见可关闭 tip，不泄露 secret |
| T12 | 显式刷新 / OpenCode L2（O7/O9） | 同模型新 endpoint/参数经显式 refresh 下一 turn 生效，模型不同拒绝，失败不改 Binding，默认恢复冻结；OpenCode 原生工具/审批 callId 一致、`callIdCorrelation:true` 推导 L2；Host Tool 保持 `ocCallId:null` / `ocCallIdBinding:'unavailable'` |

---

## 6. OpenCode 2.6.7 模型切换 / effort / 复用 / callId 实测结论（2026-12-26，1.3 + 1.4）

以下通过隔离临时目录、真实嵌入式 `@opencode/sdk@2.6.7`（宿主内 in-process）与本地 mock LLM / 本地 stdio MCP 验证，不使用生产 profile/会话数据：

1. **SDK 原生支持运行中会话级模型切换**
   - `sessions.switchModel(sessionID, { providerID, id, variant? })`（对应 HTTP v2 `POST /api/session/{sessionID}/model`）写入会话模型并持久化到 SQLite `session.model`。
   - 同一宿主实例中先以 `model-a` 发送 prompt，再切换到 `model-b`，下一 prompt 的 mock LLM 实际收到目标 `model`，历史上下文保留，无需重启宿主。
2. **SDK/Server 不校验模型存在性与 variant**
   - 不存在的 provider/model 或未声明的 variant 可能在 switch 时被接受，直到 prompt 才失败（`provider.no-route`）；DSH 必须在 preflight 完成模型解析、适配器兼容性、凭证与 variant allowlist 校验，不能把写入成功当作有效切换。
3. **配置/凭证约束**
   - 隔离配置只包含模型条目与一个凭证来源（内存 config 的 `settings.apiKey`；`DSH_RUNTIME_MODEL_KEY` 仅作环境变量名），不落盘、不入 argv/Link/Binding/日志。
   - 同 provider/endpoint/凭证/package 下可预置多模型并在单宿主内切换而无需重建（见第 6 点）；跨 provider、endpoint、凭证、package 或目标不在目录时仍需重建宿主。
4. **SDK 与 HTTP client 能力**
   - `@opencode/sdk@2.6.7`（嵌入式宿主）、`@opencode/client@2.6.7` 与旧 `@opencode-ai/sdk@1.19.6` 的 `./v2` 导出均生成同一套客户端操作，包含 `session.switchModel`。
   - 1.2 起使用嵌入式 `@opencode/sdk@2.6.7` 宿主（无子进程、无本地端口/HTTP SSE socket）；其依赖树体积与原生模块兼容性已单独验证。
5. **`reasoningEffort` → `variant` 映射（O6，Spike GO 有条件，已实现）**
   - OpenCode 2.6.7 模型配置支持显式 `variants: [{ id, headers?, body?, settings? }]`；DSH `reasoningEffort` 映射到 `model.variants[id]`，由 `model: { providerID, id, variant }` 在 create / `switchModel` / restore 时传递。
   - `openai-compatible` → `settings.reasoningEffort`（请求体 `reasoning_effort`）；`anthropic-compatible` → `settings.effort`（请求体 `output_config.effort`）。映射机制与 `low/high/max` 已实测；1.5.2 起 adapter 按模型 `metadata.reasoningEfforts`（由 DSH Model Resolver 从 `source.resolveModelInfo` 的 `reasoning.efforts` 映射）声明值生成 variants（排除 `off`；例如 `opencode-go/deepseek-v4.1-flash` 的 `low/medium/high`），无 metadata 时回退 `low/high/max`；未声明值在预检返回 `CHECK_REASONING_EFFORT` fail-closed。
   - 注意：`switchModel` 不带 variant 会把会话 variant 重置为 `default`，因此恢复时若原生模型已一致则跳过 `switchModel`（保留 variant），否则必须带 variant 调用；不支持值由 adapter/Driver 预检拒绝，不依赖 OpenCode 的 prompt-time 报错。`capabilities.models.effort` 已置 `true`。
6. **多模型复用（O5，Spike GO，已实现）**
   - Spike 证据：同一宿主（`hostCreations=1`、`sqliteCopies=0`）预置 model-a/model-b，`sessions.switchModel` 后 mock LLM 收到目标 model 与 variant，历史保留；相对每次重建宿主 + 复制 dataDir，流程总耗时中位数约 303ms vs 735ms（5 次 warm-up 后中位数，非 CI 阈值）。
   - 实现：创建宿主时 best-effort 从 DSH `llm.listModels(providerId)` 解析同 provider/endpoint/`secretRef`/协议的模型目录（1.5s/64 个上限；解析失败则仅当前模型）并写入内存 SDK config；切换时 provider/endpoint/`secretRef`/协议、secret 指纹、目标 model、variant allowlist、limit 全部匹配 → 当前宿主 `switchModel` → 提交 Binding → 更新投影/Link，不新建宿主、不建临时目录、不复制 SQLite；任一条件不满足或目标未预置 → 继续走安全重建/克隆路径，重建后的宿主同样建立目录。复用提交失败时 best-effort 用旧 native model 回滚，旧 Binding/host 保持可用。`runtime.snapshot().hostCatalog` 暴露非敏感摘要；Link 仅保留既有安全 `modelBinding` 摘要。
   - 测试：`test/drivers/opencode-model-reuse.test.mjs`（同 provider 复用/历史保留、未预置回退且重建后可复用、跨 provider/endpoint/secretRef 回退、提交失败回滚）；详见 `docs/1.4/spikes/opencode-multi-model.md` 与 `docs/1.4/acceptance-report.md`。
7. **`callIdCorrelation`（O9，Spike GO 限定范围，已实现）**
   - 原生工具/原生审批：`session.tool.called/success/failed` 的 `data.id`、`session.tool.input.started` 的 `id` 与 `permission.asked.source.id` 是同一原生 callId；DSH `tool/call.callId`、`tool/result.message.toolCallId`、assistant `tool-call.id`、`approval/asked.callId` 均等于它。`requestId` 仍为独立 `per_*` 审批 id，`permission.asked.source.messageID` 指向所属 assistant message。
   - Host Tool（MCP）：`tools/call` 只带 raw 工具名、arguments、`_meta.progressToken`、`_meta.ai.opencode/sessionID`，没有原生 callId；因此 `host-tool-bridge` 继续记录 `ocCallId: null`、`ocCallIdBinding: 'unavailable'` 与独立 `dshCallId`，禁止按 name/FIFO 配对。`permissions.callIdCorrelation: true` 仅声明原生范围；`deriveCompatLevel` 据此推导 OpenCode 为 **L2**。

---

## 7. 实施顺序（1.2 基线，已全部完成）

1. 固化本文契约与共享契约测试骨架（本文件）。
2. 改造 `ExternalAgentFacade`：标准 `model`、`inbox`、`runMaintenance`、live `options`、状态/错误事件。
3. 改造 `ModelBindingService` 与共享模型控制器：preview/commit 与 Binding-first 恢复（1.4 已取消“默认模型跟随”，见 §2.3）。
4. 接入 Claude Driver（复用已有 SDK launch，迁移到统一 `prepareTurn`）。
5. 接入 OpenCode Driver：2.6.7 `switchModel`、配置重建路径、`modelController` 与 capability 更新。
6. 运行三 Driver 一致性与回归测试；按 SemVer 评估版本号并更新 `docs/CHANGELOG.md`。

---

## 8. 已落地状态与剩余边界（1.5.2，2026-12-27）

### 8.1 1.4.0 增量（已实现并验证）

- **O1 恢复语义收紧**：Claude/OpenCode `model.current()` 只认本进程 live selection 或最近成功 Binding；跨进程恢复忽略未提交/失败的历史 `model/selection`，不在恢复时重试；同进程失败仍可重试。测试：`test/drivers/model-selection-controller.test.mjs`、`claude-model-recovery.test.mjs`、`opencode-model-recovery.test.mjs`。
- **O2 Binding-first 恢复**：`ModelBindingService.resolveForSession` 以已有 Binding 为基准，当前 DSH 默认配置不可解析/变化不阻断；仅同模型身份 + 新 `secretRef` 时刷新凭证引用；`credentialRefresh` 诊断；兼容性/凭证仍 fail-closed。
- **O3 Facade 官方契约**：持久 inbox（`src/runtime/durable-inbox.mjs`）、输入路由/取消/`keepInbox`、`runMaintenance`（`AgentBusyError` / `AGENT_BUSY`）、只读实时 `options`；Claude/OpenCode `lifecycle.maintenance: true`。
- **O4 统一模型切换协调器**：`src/management/model-switch.mjs`；Claude/OpenCode 创建预检与切换共用 preview/credential/commit/summary，失败保留 `MODEL_*` 于 `details.causeCode`。
- **O5 OpenCode 多模型复用**（已实现，测试 `test/drivers/opencode-model-reuse.test.mjs`）：创建宿主时 best-effort 从 DSH `llm.listModels(providerId)` 预置同路由模型目录（1.5s/64 上限，失败仅当前模型）；同 provider/endpoint/`secretRef`/协议、secret 指纹、目录 model、variant allowlist 与 limit 全部匹配时在当前宿主内 `switchModel` 并提交 Binding，不新建宿主/不复制 SQLite；否则走重建回退。复用提交失败 best-effort 回滚原生模型。`runtime.snapshot().hostCatalog` 提供非敏感目录摘要。细节见 §6.6 / `docs/1.4/spikes/opencode-multi-model.md` / `docs/1.4/acceptance-report.md`。
- **O6 OpenCode `reasoningEffort`**：按模型 metadata 声明的 effort（无 metadata 回退 `low/high/max`）→ variant，create/switch/restore 均生效，非法值 fail-closed；`capabilities.models.effort: true`。
- **O7 显式 Binding 刷新**：`manager.refreshSessionModelBinding(...)`（仅管理 API，无 UI/HTTP 入口）；同 provider/model 才允许，写 `refreshReason:'explicit-config-refresh'`；Claude 下一 turn 采纳；OpenCode 配置指纹变化时按 O5 复用或在需要时重建宿主；默认恢复冻结。
- **O8 状态目录 GC**：所有权标记（插件名/pid/createdAt/sessionIdDigest，不含原始 id/secret）+ TTL 1h + owner 存活；启动时清理 stale temp 目录、`*.tmp-<pid>` 与未被引用空 state 目录；受控 `cleanupSessionState`（DSH Session 不存在且无 live handle 才删，防路径穿越/符号链接，Windows EBUSY 重试）；`management.gc` 配置（`node:test` 默认关闭，隔离 `gc.tempRoot` 可显式启用）。不自动删除历史生产残留目录。
- **O9 OpenCode `callIdCorrelation`**：原生工具/审批 callId 关联；`permissions.callIdCorrelation: true`、`deriveCompatLevel` → L2；Host Tool 的 `ocCallId:null` / `ocCallIdBinding:'unavailable'` 保留。
- **O11 新会话选择驱动修复**：`RuntimeModelResolver` 在既有来源无 endpoint 时从已安装 `@earendil-works/pi-ai` catalog 解析 per-model `baseUrl`/`api`（best-effort，注入式测试）；OpenCode adapter 支持 `opencode-go` 与协议选择；OpenCode `reasoningEffort` 不再阻塞同模型；UI API 生成可操作中文 `hint`（`error.hint` 与 `details.hint`），客户端在 Settings 与 Session chip 显示可见、可关闭的 `role=alert` tip（不是仅 title）。
- **诊断字段**：`runtime.snapshot()` 的 `ignoredPendingSelection` 与 OpenCode `hostCatalog` 非敏感摘要（providerId/providerKey/endpoint/secretRef/protocol/package/catalogModelIds/variantIds/models 的 modelId/variantIds/limit；不含 secret 值或指纹）；`resolveForSession` 的 `credentialRefresh`；`summarizeOpenCodeModelBinding` 在 Link `extra.modelBinding` / snapshot 中包含安全 `configFingerprint`；UI API 错误 `hint` / `details.hint`。均不带 secret。

### 8.2 1.2 / 1.3 基线（保留）

- `StandardAgentDriver` / `StandardDriverRuntime` 基础接口（`src/drivers/standard-driver.mjs`），统一 manifest 校验与 Driver SPI；`ClaudeDriver` / `OpenCodeDriver` 继承基类，会话 Runtime 提供 `prepareTurn()` 钩子；
- OpenCode Driver 使用嵌入式 `@opencode/sdk@2.6.7` 宿主：无独立 server 子进程/HTTP listener/SSE socket；`OpenCodeSdkClient` / `OpenCodeSdkEventStream` 适配审批、问题、Host Tool MCP Bridge 与事件投影；Link 记录 `runtimeMode:'sdk'`、`sdkVersion:'2.6.7'`；
- Claude/OpenCode 显式 `model.select` 下一 turn 切换（1.3 基线；1.4 更新恢复语义并接入共享事务）；`capabilities.models.selection: true`。

### 8.3 仍待后续 / 已知限制

- 非空白会话跨 Driver handoff：未定义，保持 fail-closed。
- 真实 Provider smoke（Claude/OpenCode 真实 API 调用）：无显式临时凭据，标记 **BLOCKED**，不伪造 PASS；O5/O6/O9 的请求体/事件证据来自本地 mock LLM / 本地 MCP。
- O7 显式刷新无 UI/HTTP 入口，仅 `manager.refreshSessionModelBinding` API。
- O5 复用仅限同 provider/endpoint/凭证/package（协议）且目标 model/variant 已在预置目录、limit 一致；跨 provider、未预置模型、协议/凭证变化仍重建宿主。目录依赖 DSH `llm.listModels`（超时/不可用/上限时自动回退重建）；多会话并发切换未额外压测。
- O6 effort：映射机制与 `low/high/max` 已实测；1.5.2 起按 DSH 模型 `metadata.reasoningEfforts` 声明的值开放（`opencode-go/deepseek-v4.1-flash@medium` 由本地 mock LLM 验证请求体 `reasoning_effort`）；真实上游 Provider 是否接受对应字段未做付费验证。
- OpenCode Host Tool 的 `dshCallId ↔ ocCallId` 仍不可关联（`ocCallId:null` / `ocCallIdBinding:'unavailable'`）；`callIdCorrelation:true` 仅指原生工具/原生审批。
- `wake()` 已实现（0.4 契约）；持久化恢复统一 `resume`，`createFromData` 仅 create。
- O8 启动 GC 不会自动删除历史生产遗留目录；受控 `cleanupSessionState` 尚未接入 DSH 会话删除事件（当前作为导出 API 由调用方显式使用）；空 state 目录清理需未被 DSH Session/live handle 引用。
- 兼容等级：Claude L2、OpenCode L2（均未做 L3 认证）。

### 8.4 1.5.x 增量（已实现并验证）

- **Claude ↔ OpenCode Go 路由**：`claudeModelAdapter` 在 `checkCompatibility` / `buildLaunchConfig` / `buildSdkConfig` 内将 `opencode-go` 官方端点（`opencode.ai/inference/go/*`）映射为 OpenCode Go 的 Anthropic Messages 网关 `https://opencode.ai/inference/go/anthropic`（OpenCode 官方 Claude Code 文档：Console 为 Go 模型转译）；DSH provider/model/参数/凭证引用与 Binding 快照保持原样；网关 env 使用 `ANTHROPIC_AUTH_TOKEN` 与模型别名（`ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`）。非 `opencode.ai/inference/go/*` 的自定义 endpoint 与其他 provider 仍 `CHECK_ENDPOINT` fail-closed。测试：`test/management/model.test.mjs`、`test/drivers/claude-opencode-go-e2e.test.mjs`。
- **驱动切换后的 DSH 客户端模型投影（1.5.1 更新）**：DSH 客户端在 Session 被移除时删除 per-session projection store，`ModelDirectory` 持有旧 `modelSelection` face。1.5.1 起客户端在 `session-driver` POST 前标记 Session，仅对本插件 rebind 触发的 `SessionManager.handleSessionRemoved` 保留该 store（特征检测 `sessions.manager.projectionStores` / `handleSessionRemoved`；其他移除不变），重建后的 baseline/control frames 写回同一 store，既有 projection face 原地更新，**不再整页重载**。内部结构不符时回退到 1.5.0 的 guarded reload + `sessionStorage` 提示恢复；host 回滚错误保留 `details.sessionRecreated`。测试 `test/client-icons.test.mjs`、`test/drivers/opencode-piai-e2e.test.mjs`。
- **OpenCode SDK 预热（1.5.1）**：`plugin.mjs` 启动后默认延迟 800 ms 在后台调用 `loadOpenCodeSdk()`（仅模块导入，不创建 host/DB/临时目录；`node:test` 默认关闭，`openCode.prewarm` / `openCode.prewarmDelayMs` 可配置）；`loadOpenCodeSdk()` 导入失败后重置缓存可重试。隔离实测首次 `native → opencode` 2885 ms → 602 ms，热切换 246–290 ms。
- **core 选择器图标**：`client.js` 内联 Simple Icons 品牌 mark（dsh=DeepSeek `#4D6BFE`、claude=`#D97757`、opencode=`currentColor`），用于 chip、菜单、默认驱动选择器与 Settings 卡片；无运行时网络/新依赖。
- **Claude 非终止结果与流式多 block 归并（1.5.2）**：恢复会话排空后台任务产生的 `task-notification` result、以及 steer 后 `queued_turn_count > 0` 的中间成功 result 不再结束 DSH turn / 关闭 query（保留为 `driver.raw` 诊断），排队提示不会丢失；同一 API 响应（相同 `message.id`）的逐 block 流式 `assistant` 事件归并为一个 step / `assistant/message`，全部工具调用一起声明，避免虚假工具失败。测试 `test/drivers/claude-nonterminal-results.test.mjs`、`claude-tool-display.test.mjs`。
- **OpenCode 检测复用、延迟握手与客户端预热（1.5.2）**：完整检测结果在配置与可执行文件 mtime/size 未变时 5 分钟内复用；空白会话 rebind 后台启动 Host Tool Bridge，首个 `send()` 前等待就绪；客户端首个 `/state` 轮询后后台预热一次 OpenCode 检测；启动 GC 仅扫描 `dsh-runtime-launch-*`。测试 `test/management/runtime-detection-cache.test.mjs`、`test/drivers/opencode-piai-e2e.test.mjs`、`test/management/state-gc.test.mjs`。
- 版本 `1.5.2`；全量 **441/441 pass**。详见 `docs/1.5.2/acceptance-report.md`（1.5.1/1.5.0 记录见 `docs/1.5.1/`、`docs/1.5/`）。
