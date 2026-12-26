# 10 — 标准 Agent Driver 接口定义

> **状态**：设计基线（v0.1），作为 1.2 标准接口先行改造的实现依据。
> **宿主基准**：仓库版本门禁内的 `@deepseek-ai/dsh-agent@0.3.0-rc.5` / `@deepseek-ai/dsh-agent-loop@0.3.0-rc.5`。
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

3. **`ctx.agents.register()` 不用于替换 Factory**
   - 官方 `register(agent)` 只做 `enter(agent)` + `announce(agent, 'startup')`，不创建 Session、不执行 `setup`、不接管 `SessionData`、不负责 runtime 停止/关闭和回滚。
   - Dock 的 Factory 路径使用官方高级原语 `agents.enter()` + `agents.announce(agent, source, signal)` 发布外部 Agent，并保留 `setup`/commit 失败回滚与 owner `dispose()` 语义。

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

- 当前基准 `0.3.0-rc.5` 的 `Agent` 表面没有 `wake()`；上游 master 文档已出现 `wake()` 与新的 `AgentFactory.start(ownerCtx, request)` 形态。
- 本定义以 rc.5 实际可验证契约为准。`wake()` 作为前向兼容方法：宿主存在该语义时由 facade 提供；不得假设仅 master 才有的 API 在当前宿主可用。Host Factory 签名差异由 Dock 入口适配层处理，不扩散到各 Driver。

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
  // wake(): void  // 仅宿主版本提供时对齐
}
```

### 2.1 身份与选项

- `id === session.id`；`session` 必须来自官方 `SessionStore`，DSH Session Log 是会话事实的唯一权威来源。
- `options` 是**实时访问器**对象，提供 `provider`、`model`、`reasoningEffort`、`maxTokens` 的当前路由回退值；在 Session 尚未记录 `model/selection` 或请求选择时生效。
- 模型路由不得由 Driver 私有字段覆盖；外部会话的 `options` 必须能反映 DSH 当前默认模型/会话路由，而不是 create 时冻结的快照。

### 2.2 `model` — 持久模型选择

沿用官方 `AgentModel` / `modelSelection` 投影语义：

- `model.current()` 返回下一步可用的完整独立选择：
  1. 最新已记录的待生效 `model/selection`；
  2. 最近记录的请求选择（若存在 `request/header` 折叠结果）；
  3. 实时 `agent.options` 的 `provider` + `model` 回退。
  - 没有任何来源同时给出 `provider` 与 `model` 时返回 `undefined`。
  - 读取不产生持久事件，不改变已准备好的步骤。
- `model.select(selection)`：
  - 校验选择形状（非空 `provider` / `model`，可选非空 `reasoningEffort`）；
  - 只持久追加 `model/selection`；完整替换选择；省略 `reasoningEffort` 表示使用适配器默认值，不继承旧 effort，也不在此时查询默认值；
  - 与已记录选择完全相同时为 no-op；
  - 不立即切换 Runtime，不发起模型请求，不修改 Model Binding；
  - 可用性、兼容性、凭证校验发生在下一 turn 的 Driver preflight。
- 对外部 Driver，`model.current()` 不得只是构造时的 `_modelSelection` 快照；必须由共享模型控制器按官方优先级读取 Session 投影与 live options。

### 2.3 模型切换与默认模型跟随（标准时序）

统一优先级（外部 Driver 的下一 turn 有效选择）：

```text
显式 model/selection
  > DSH 当前 live 默认模型 / agentOptions 路由
    > 持久化 Model Binding 快照回退（仅当以上来源都无法给出完整路由）
```

- 无显式 `model/selection` 的会话，DSH 当前默认模型改变后，下一 turn 必须跟随新默认模型。
- 显式 `model/selection` 固定会话选择，不被部署默认模型变化覆盖。
- Model Binding 是目标 Runtime 的**运行快照/回退**，不是用户模型选择来源；模型切换在提交前不得改写有效 Binding。

**Turn Preflight / Switch Transaction（必须在任何模型请求之前完成）：**

1. 在 turn 开始前捕获一次完整的有效选择（`model.current()` 与默认模型/回退解析结果）；同一 turn 准备期间后续选择变化留到下一 turn。
2. `preview`：经 `ModelResolver` 解析配置，经 Model Adapter 检查兼容性，确认凭证引用可解析且已配置；不写 Binding、不改 Runtime。
3. Driver 准备目标 Runtime/Launch：
   - Claude：为本次 SDK `query()` 构造新的 model/effort/env launch（瞬时环境变量，不落盘）；
   - OpenCode：确认目标 model/provider 在 Runtime 配置目录中可用；可原地切换同一 Runtime 已配置模型时调用其 session 切换 API，否则在启动请求前重建 Runtime 配置/进程。
4. 提交：只有准备成功后，才更新 live Runtime、写入 `bindingMode: 'switched'` 的 Model Binding 快照，并同步 Link 摘要/投影；随后才允许发送该 turn 的模型请求。
5. 失败 fail-closed：释放本次已准备的临时资源，保持旧 Binding / Link / Runtime 不变，向 DSH 报告错误，不向错误模型发请求。
6. `reasoningEffort` 由 Model Adapter 声明支持与映射；未验证映射前必须显式声明不支持并拒绝，不得静默降级或丢弃。

### 2.4 `inbox` — 官方持久待处理输入

外部 Agent 也必须实现完整 `Inbox` 契约，不再以 unsupported 占位：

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

- 通过 Session 持久 `agent/inbox/spliced` 事件与官方 `inbox` 投影维护 `nextTurn` / `nextStep`；拒绝重复 id、非法/越界 splice。
- 逐消息发出 `agent/inbox/inserted`、`agent/inbox/claimed`、`agent/inbox/discarded`。
- `send(message, target, wakeup)` 路由到 inbox 边界：
  - 唤醒输入到达 idle Agent 时打开一个新的 turn 边界；
  - `followup(message)` = `next-turn` + wake；一项一条普通 turn；
  - `steer(message)` = `next-step` + wake；运行中在最近 step 边界消费，idle 时开启 turn；
  - `inject(message)` = `next-step` 上下文且不唤醒；运行中在下个 step 边界消费，idle 时保持 pending 直到后续唤醒。
- 外部 Runtime 无法在步骤粒度区分输入时，必须在 manifest/capability 中如实声明，并通过显式错误拒绝不支持的语义，不能静默丢弃或改写为其他投递方式。
- `followup` / `steer` / `inject` / `send` 返回 `void`；等待整体空闲使用 `whenIdle()`。

### 2.5 `cancel` 与 `whenIdle`

- `cancel(cause, options)`：
  - 无活跃活动时为 no-op，且不武装后续取消；
  - 默认清除 `nextStep` 再清除 `nextTurn` 的待处理输入；`keepInbox: true` 保留 inbox；
  - 中止当前 turn 或 between-turn maintenance；
  - 第一个 cause 对当前活动生效；
  - 队列写入失败仍必须中止活动并把错误传给调用方。
- `whenIdle()` 在当前整个 Agent 活动（含替换工作和维护任务）全部停稳后 resolve，不代表某条特定消息结算。
- `dispose()` 幂等；必须停止并排空 Driver、取消/释放子进程、关闭 SessionData 与 scope，再从 registry 移除（`agent/disposed` 由 registry 发出）。

### 2.6 `runMaintenance`

- 必须实现标准语义：只在真正 idle 阶段同步认领；turn 正在驱动或已有 maintenance 时同步抛错；
- 任务收到由 `cancel()` 中止的 `AbortSignal`；
- 任务执行期间公开 status 保持 `idle`，新的唤醒输入留在 inbox 直到任务结束；
- `whenIdle()` 同时跟踪维护任务与其后释放的唤醒工作；任务 fulfillment/rejection 原样保留；
- 释放后不得遗留未跟踪的任务或活动。

### 2.7 `status`、`ctx` 与事件

- `status` 只在 `idle` ⇄ `running` 间切换，每次切换发出 `agent/status`。
- `ctx` 为 Agent 作用域上下文，由官方 `createScope` 创建；`setup(agentCtx, agent)` 只做组合，setup/commit 失败或 owner dispose 必须回滚并清理。
- 必需事件：
  - `agent/created` / `agent/disposed`：由 registry 发布与移除时发出，Driver 不直接伪造；
  - `agent/status`：状态切换；
  - `agent/error`：step/turn 失败（带 `agent`、`turn`、`step`、`error`）；
  - `agent/assistant-stream`：流式输出（`start` / `chunk` / `end` 帧）；
  - `agent/inbox/inserted|claimed|discarded`：inbox 变更。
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

## 4. 模型管理改造点

| 组件 | 目标行为 |
|---|---|
| `ModelBindingService` | 提供 `previewSwitch()`（解析、兼容性、凭证、draft binding，无写入）与 commit 流程；resume 保留兼容快照作为回退，默认模型跟随按第 2.3 节优先级处理 |
| 共享模型控制器 | 对外部 Driver 复用官方 `model/selection` 记录与投影语义；`current()` 读记录选择 → live options/默认模型 → binding 回退；取代仅读取 snapshot 的 `_modelSelection` |
| Claude Driver | 继续使用逐 turn SDK launch；把现有 `createModelLaunch()` 纳入统一 `prepareTurn` / preview-commit，default 模型变化也可触发切换 |
| OpenCode Driver | 实现 `modelController` 与 `prepareTurn`；同 Runtime 可用时调用 session model switch，否则安全重建 Runtime；同步更新 `capabilities.models` 真实能力 |
| `ExternalAgentFacade` | 完整实现 `model`、`inbox`、`runMaintenance`、`wake`(宿主支持时)、标准 `options` 实时访问器、状态/错误事件；移除 unsupported 占位 |

---

## 5. 一致性验收矩阵

Native、Claude、OpenCode 使用同一组契约测试（无法真实运行的 Runtime 用 fake SDK/Driver 测契约；真实 Runtime 测试按环境 skip，不能伪装 PASS）：

| 编号 | 场景 | 断言 |
|---|---|---|
| T1 | Agent 表面完整性 | 所有官方字段/方法存在；`id === session.id`；`status` 转换正确；`dispose()` 幂等并从 registry 移除 |
| T2 | 事件与 scope | `agent/created`、`agent/status`、`agent/error`、`agent/assistant-stream`、inbox 事件；`ctx` 注册随 dispose 撤销；失败发布完整回滚 |
| T3 | `model.select/current` | select 只追加 `model/selection` 不触发请求；相同选择 no-op；非法输入拒绝；current 按官方优先级返回；`options` 为实时访问器 |
| T4 | 下一 turn 切换 | select 后当前 turn 不受影响；下一 turn prepareTurn 捕获新选择；成功路径 Binding 更新为 `switched` 且模型请求使用新路由 |
| T5 | 失败 fail-closed | 不兼容/无凭证/无效配置：不写 Binding、旧 Runtime/Binding 保持不变、不发错误模型请求、错误可观测 |
| T6 | 默认模型跟随 | 无 selection 时 DSH 默认模型改变 → 下一 turn 跟随；有显式 selection 时不跟随；binding 回退正确 |
| T7 | inbox 与取消 | followup/steer/inject/send 语义、队列事件、`cancel` 默认清空与 `keepInbox`、`whenIdle` 收敛 |
| T8 | maintenance | idle 才可调用；忙时同步抛错；可被 cancel 中止；`whenIdle` 跟踪；期间 status 保持 idle |
| T9 | 生命周期清理 | create/resume/createFromData 失败关闭 SessionData；dispose 后无子进程/临时目录/活跃 handle 泄漏 |
| T10 | 路由边界 | 空白会话 rebind 允许；非空白跨 Driver 锁定/fail-closed；模型切换不改变 Driver；Model Binding 跨 Driver 切换拒绝 |

---

## 6. OpenCode 2.6.7 模型切换实测结论（2026-12-26）

以下通过隔离临时目录、真实 `opencode` v2.6.7 server 与本地 mock LLM 验证，不使用生产 profile/会话数据：

1. **Server API 原生支持运行中会话级模型切换**
   - `POST /api/session/{sessionID}/model`
   - Body：`{ "model": { "providerID": "...", "id": "...", "variant": "..."? } }`
   - 成功返回 `204`；`GET /api/session/{sessionID}` 返回持久化 `model: { providerID, id, variant }`。
   - 同一 server 实例中先以 `model-a` 发送 prompt，再调用该接口切到 `model-b`，下一 prompt 的 mock LLM 实际收到 `model-b`，无需重启 server。
2. **Server 不校验模型存在性**
   - 传入不存在的 `providerID` / `modelID` 仍返回 `204` 并写入 session。
   - 因此 DSH 侧必须在 preflight 中完成模型解析、适配器兼容性与凭证校验；不能把 OpenCode 的 204 当作有效切换。
3. **配置/凭证约束**
   - 当前生成的隔离配置只包含绑定模型与一个凭证环境变量 `DSH_RUNTIME_MODEL_KEY`。
   - 同 provider/同凭证下的不同 model 可在同一 server 内切换（模型需在生成配置的可用目录中）。
   - 跨 provider、endpoint 或凭证通常需要重建 `opencode serve` 配置/进程，或预先配置多 provider（会扩大子进程凭证暴露面，需单独授权与安全评估）。
4. **SDK 与 HTTP client 能力**
   - `@opencode/sdk@2.6.7`（嵌入式宿主）、`@opencode/client@2.6.7`（HTTP client）与旧 `@opencode-ai/sdk@1.19.6` 的 `./v2` 导出均生成同一套客户端操作，包含 `session.switchModel`。
   - 无论使用 `opencode serve` + HTTP/SSE、`@opencode/client`，还是嵌入式 `@opencode/sdk`，session 模型切换能力来自同一 API 契约；切换 transport 不改变 provider 配置/凭证约束。
   - 嵌入式 `@opencode/sdk@2.6.7` 会引入 `@opencode/core`、`@opencode/server`、`effect` 及多项原生模块依赖，体积和 Node 兼容性需单独 Spike 与用户授权，不是动态模型切换的前置条件。
5. **`reasoningEffort` 映射**
   - `Model.Ref` 有 `variant` 字段，可作为 OpenCode 侧 effort 映射候选；具体取值、provider 支持度与实际请求参数映射尚未验证，验证前 `capabilities.models.effort` 保持 `false`（fail-closed），不得静默丢弃 effort。

---

## 7. 实施顺序

1. 固化本文契约与共享契约测试骨架（本文件）。
2. 改造 `ExternalAgentFacade`：标准 `model`、`inbox`、`runMaintenance`、live `options`、状态/错误事件。
3. 改造 `ModelBindingService` 与共享模型控制器：preview/commit、默认模型跟随、binding fallback。
4. 接入 Claude Driver（复用已有 SDK launch，迁移到统一 `prepareTurn`）。
5. 接入 OpenCode Driver：2.6.7 `switchModel`、配置重建路径、`modelController` 与 capability 更新。
6. 运行三 Driver 一致性与回归测试；按 SemVer 评估版本号并更新 `docs/CHANGELOG.md`。

---

## 8. 1.2.0 已落地状态

- **已实现**：
  - `StandardAgentDriver` 与 `StandardDriverRuntime` 基础接口（`src/drivers/standard-driver.mjs`），统一 manifest 校验与 Driver SPI；
  - `ClaudeDriver` / `OpenCodeDriver` 继承 `StandardAgentDriver`，`ClaudeSessionRuntime` / OpenCode 会话运行时继承 `StandardDriverRuntime`，并提供 `prepareTurn()` 钩子；
  - OpenCode Driver 切换为嵌入式 `@opencode/sdk@2.6.7` 实现：无子进程、无 HTTP listener、无 SSE socket；`OpenCodeSdkClient` / `OpenCodeSdkEventStream` 适配现有审批、问题、Host Tool MCP Bridge 与事件投影；Link 增加 `runtimeMode:'sdk'`、`sdkVersion:'2.6.7'`；
  - 新增标准 Driver 契约测试与 OpenCode SDK 适配回归测试。
- **已补充验证（后续改动）**：
  - OpenCode `modelController` 与显式 `model.select` 下一 turn 切换已实现：通过隔离 SDK 宿主重建、SQLite 状态克隆与 `session.switchModel` 生效，`capabilities.models.selection: true`；
  - 失败切换在绑定提交前完成校验并清理新宿主，旧 Host / Binding 保持不变；
  - `reasoningEffort` 在 OpenCode 侧仍 fail-closed（`capabilities.models.effort: false`）。
- **仍待后续实现**：
  - `ExternalAgentFacade` 的完整官方 `inbox`/`runMaintenance`/live `options` 表面；
  - `ModelBindingService` preview/commit 与共享模型控制器（默认模型跟随）；
  - `reasoningEffort` 到 OpenCode `variant` 的隔离 Spike 与映射验证。
