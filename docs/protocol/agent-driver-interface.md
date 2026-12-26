# Agent Driver 标准设计接口定义

> **状态**：标准设计基线 v1.0，对齐 `dsh-agent-runtime-dock@1.3.0`、`CONTRACT_VERSION = 0.1.0` 与宿主基准 DSH `0.3.0-rc.5`。
> **适用范围**：所有接入 DSH（DeepSeek Harness）的外部 Runtime Driver（当前为 Claude、OpenCode；Native 由 Dock 路由到官方 AgentLoop Factory）。
> **配套文件**：`docs/protocol/agent-event-mapping.md`（事件映射标准表）。
> **相关来源**：`docs/10-standard-agent-driver-interface.md`、`docs/schemas/agent-driver.d.ts`、`docs/schemas/agent-events.d.ts`、`src/drivers/standard-driver.mjs`、`src/runtime/external-agent-facade.mjs`、`src/protocol.mjs`。
> **规范用语**：`MUST`（必须）/ `SHOULD`（应当）/ `MAY`（可以）；除非特别说明，均为标准契约要求。

---

## 1. 范围与设计原则

### 1.1 目标

外部 Runtime（Claude Agent SDK、OpenCode 嵌入式 SDK 等）通过统一 Driver 接口接入 DSH，对 Host、UI 与客户端呈现为**同一个官方 DSH `Agent`**：

- 会话创建、恢复、从持久化数据恢复、释放全部经 Dock 的单一 `AgentFactory` 路由；
- DSH 持有会话事实（Session Log、投影、工具/审批/问题服务），Driver 拥有原生执行会话；
- 外部 Driver 不触发第二套模型请求，不自行选择模型或读取凭证；
- 模型、Provider、Endpoint、凭证统一来自 DSH Model Resolver / Model Adapter / Session Model Binding。

### 1.2 硬性边界

1. **单一 Factory（MUST）**：全仓库只有 `src/plugin.mjs` 调用 `ctx.agents.setFactory(dock)`；`dock.mjs`、Driver、`ExternalAgentFacade` 不得再次调用 `setFactory()` 或持有宿主 `ctx.agents`。
2. **公开 Agent 唯一表面（MUST）**：外部 Driver 不维护第二套公开 Agent 形状；`handle.agent` 必须是共享 `ExternalAgentFacade` 产出的官方 `Agent` 契约实现。
3. **Dock 负责路由与 Link（MUST）**：Driver 不自行选择 Driver、不直接写 Session Link；最新 `plugin:agent-driver/session-link` 记录是唯一路由与恢复依据。
4. **模型与凭证单一来源（MUST）**：模型选择必须经 Model Resolver / Adapter / Binding；Driver 与 `queryOptions` 不得写死或覆盖 `model` / `effort` / `thinking` / `ANTHROPIC_*` 等保留配置；凭证只能瞬时注入子进程环境或内存配置，不得进入 argv、临时文件、Link、Binding、日志或错误消息。
5. **Fail-closed（MUST）**：Host 版本不识别/超范围、模型不兼容、凭证不可用、Driver 版本未验证、能力不支持时必须显式报错并拒绝启动/请求，不得静默降级或丢弃参数。
6. **资源所有权（MUST）**：谁打开 `SessionData` / 子进程 / SDK 宿主 / MCP server / 临时目录，谁负责在所有失败路径关闭；`dispose()` 幂等；清理失败不得掩盖原始异常。
7. **会话切换限制（MUST）**：只有尚未开始 turn 的空白会话允许在 Dock 层切换 Driver；非空白/冷历史会话保持锁定。模型切换不改变 Driver；模型切换失败不改变旧 Binding / Runtime。
8. **不修改官方 DSH 包（MUST）**：通过公共契约与插件适配实现，不修改解包目录、生产 profile 依赖或参考项目。

---

## 2. 架构分层与职责

| 层 | 职责 | 不负责 |
|---|---|---|
| DSH Host | `SessionStore`、Session 日志/投影、`AgentRegistry`、工具/审批/问题服务、UI/客户端 | 外部 Runtime 内部执行协议 |
| Dock（`AgentRuntimeDock`） | 单一 `AgentFactory`、Driver 注册与路由、Link 持久化、rebind 限制、live handle 跟踪、资源所有权 | Driver 私有协议、模型请求 |
| `ExternalAgentFacade` | 官方 `Agent` 表面（`id/session/options/model/inbox/status/ctx`），`cancel/whenIdle/runMaintenance/send/followup/steer/inject`，事件分发，scope/发布/回滚 | 具体 Runtime 的推理/工具循环 |
| `StandardAgentDriver` | 标准 Driver SPI（manifest + create/resume/createFromData/dispose）、manifest 校验、内部 implementation 委托 | 直接操作 Host Factory、直接写 Link |
| `StandardDriverRuntime` | 单会话执行适配器：`prepareTurn`、`send`、`steer`、`inject`、`cancel`、可选 `runMaintenance`、`snapshot`、`dispose`、原生事件投影 | 选择模型/读取凭证、公开 Agent 表面、Host 路由 |
| Model Management | `ModelResolver`、Model Adapter、`ModelBindingService`、preview/commit 模型切换 | Runtime 内部执行细节 |

**标准发布顺序**：`createExternalAgentHandle()` 打开/准备 `SessionData` → `SessionPreparation` → facade + scope → `SessionStore.enter/announce` → `setup()`（可选）→ `AgentRegistry.enter/announce` → 返回 `{ agent, runtime, link, dispose }`；任何失败路径回滚并释放全部资源。

---

## 3. 标准 Driver SPI

### 3.1 工厂对象接口

```ts
interface AgentDriver {
  readonly manifest: DriverManifest
  readonly driverId?: string
  readonly runtimeId?: string
  readonly isStandardAgentDriver: true

  /** 可选初始化；当前标准 Driver 不需要。 */
  initialize?(host: DriverHost): Promise<void>

  createAgent(ownerCtx: Context, options: DriverCreateOptions): Promise<DriverAgentHandle>
  resume(ownerCtx: Context, options: DriverResumeOptions, context?: DriverResumeContext): Promise<DriverAgentHandle>
  createFromData(
    ownerCtx: Context,
    data: SessionData,
    options: DriverCreateFromDataOptions,
    context?: DriverResumeContext,
  ): Promise<DriverAgentHandle>
  dispose(): Promise<void>

  /** 可选诊断快照，不属于稳定契约。 */
  inspect?(): DriverInspectSnapshot
}

interface DriverResumeContext {
  readonly driverId: string
  readonly link?: DriverSessionLink
}

interface DriverAgentHandle {
  readonly agent: Agent          // 官方 DSH Agent（外部 Driver 由 ExternalAgentFacade 实现）
  readonly runtime: StandardDriverRuntime
  readonly link: DriverSessionLink
  dispose(): Promise<void>
}

interface DriverCreateOptions {
  readonly sessionId: SessionId
  readonly meta?: { cwd?: string; agentPreset?: string; parentSession?: SessionId; isSeeded?: boolean; origin?: SessionOrigin; delegationDepth?: number }
  readonly agentOptions?: { provider?: string; model?: string; reasoningEffort?: string; maxTokens?: number }
  readonly signal?: AbortSignal
  readonly setup?: (agentCtx: Context, agent: Agent) => Promise<{ commit?(): void } | void>
}

interface DriverResumeOptions extends DriverCreateOptions {
  readonly resumeSessionId: SessionId
  readonly meta?: { cwd?: string }
}

interface DriverCreateFromDataOptions {
  readonly mode: 'create' | 'restore'
  readonly agentOptions?: { provider?: string; model?: string; reasoningEffort?: string }
  readonly signal?: AbortSignal
  readonly setup?: (agentCtx: Context, agent: Agent) => Promise<{ commit?(): void } | void>
}
```

### 3.2 标准基类 `StandardAgentDriver`

`src/drivers/standard-driver.mjs` 提供所有外部 Driver 的公共基类：

```ts
class StandardAgentDriver implements AgentDriver {
  constructor(options: {
    manifest: DriverManifest
    driverId?: string
    runtimeId?: string
    implementation: {
      createAgent(ownerCtx, options): Promise<DriverAgentHandle>
      resume(ownerCtx, options, context?): Promise<DriverAgentHandle>
      createFromData(ownerCtx, data, options, context?): Promise<DriverAgentHandle>
      dispose(): Promise<void>
      inspect?(): DriverInspectSnapshot
    }
    loopCtx?: Context
    manager?: RuntimeManager
  })
  readonly manifest: DriverManifest
  readonly driverId: string
  readonly runtimeId: string
  readonly isStandardAgentDriver: true
  createAgent(ownerCtx, options): Promise<DriverAgentHandle>
  resume(ownerCtx, options, context?): Promise<DriverAgentHandle>
  createFromData(ownerCtx, data, options, context?): Promise<DriverAgentHandle>
  dispose(): Promise<void>
  inspect(): DriverInspectSnapshot
}
```

约束：

- 构造时 MUST 通过 `validateDriverManifest(manifest)`；失败抛出 `DriverInvalidError`（code `DRIVER_INVALID`，附 `details.issues`）；
- `implementation` MUST 提供 `createAgent`、`resume`、`createFromData`、`dispose` 四个方法（`STANDARD_DRIVER_METHODS`），缺失抛出 `TypeError`；
- `isStandardAgentDriver` 恒为 `true`；`isStandardAgentDriver(value)` 用于识别基类或其标记；
- `ClaudeDriver`、`OpenCodeDriver` MUST 继承 `StandardAgentDriver`，通过 `build*Driver()` 返回的 `implementation` 委托具体逻辑；
- 仅允许在基类或子类提供 Host 服务之外的可选诊断方法（例如 OpenCode 的 `detachSession()`，不属于标准契约）。

### 3.3 方法语义

| 方法 | 调用方 / 时机 | 输入 | 返回 | 失败与清理要求 |
|---|---|---|---|---|
| `createAgent(ownerCtx, options)` | Dock `create()`；Driver 已由 sessionDrivers/default 选定 | `sessionId`、`meta`、`agentOptions`、`signal`、可选 `setup` | `handle`（`agent`/`runtime`/`link`/`dispose`） | 失败 MUST 关闭已打开 `SessionData`、原生会话/SDK 宿主/临时目录；不得写入 Link；错误保留原始 `cause` 与稳定 code |
| `resume(ownerCtx, options, context)` | Dock `resume()`；`context.link` 为 Dock 读取并验证过的历史 Link | `resumeSessionId`、`link`、`signal`、`agentOptions`、可选 `setup` | `handle`；同进程 live/attach 可复用现有 facade；否则从持久状态恢复 | Link 缺失/不匹配（`driverId`/`runtimeKind`/`sessionId`）MUST 抛出 `DRIVER_LINK_MISMATCH` / `DRIVER_RESUME_FAILED`；失败关闭新打开的 `SessionData` 与原生资源；不得破坏已持久 Link/Binding |
| `createFromData(ownerCtx, data, options, context)` | Dock `createFromData()`，用于空白会话 rebind / restore | 已打开的 `SessionData`、`options.mode`（`create` 或 `restore`）、`context.link` | `handle`；restore 时恢复同一原生会话，create 时按 data header 新建 | 失败 MUST 释放/关闭 `data`（或交由 Dock 防御性关闭），不得留下 `SessionAlreadyOwnedError` 或孤立 Session；若 live reattach 返回既有 handle，必须关闭多余的 `data` 句柄 |
| `dispose()` | 插件卸载 / Dock 释放 | — | `Promise<void>` | MUST 幂等；停止并释放全部 active/detached 会话、SDK 宿主、子进程、MCP、临时目录；单个会话清理失败不得阻断其他会话释放 |
| `inspect()` | 测试/诊断 | — | `{ activeSessions, driverId, runtimeId, sessions?, detachedSessions? }` | 非稳定契约；不得包含 secret |

### 3.4 Dock 侧校验与 Link

- Dock 在 Driver 返回后 MUST 调用 `validateHandle()`：`handle.agent`、`handle.runtime`、`handle.dispose()` 必须存在；校验失败时调用 `handle.dispose()`（若存在）并关闭 `SessionData`。
- Dock 负责构建并持久化 `plugin:agent-driver/session-link` 记录：

```ts
interface DriverSessionLink {
  readonly version: 1
  readonly dshSessionId: SessionId
  readonly driverId: string
  readonly runtimeKind: string
  readonly nativeSessionId: string | null
  readonly nativeCwd?: string
  readonly nativeFormatVersion?: string
  readonly resumeToken?: string
  readonly bindingMode: 'created' | 'resumed' | 'imported'
  readonly configFingerprint: string          // sha256:...
  readonly importState?: 'reserved' | 'session-created' | 'hydrated' | 'attached' | 'committed'
  readonly nativeForkOf?: string
  readonly createdAt: number
  readonly lastUsedAt: number
  readonly extra?: Record<string, unknown>     // 如模型摘要、runtimeMode、sdkVersion、隔离目录等
}
```

- `driverLink` 由 Driver 提供运行时字段（`runtimeKind`、`nativeSessionId` 等）；Driver 不得写入任何凭证值，只允许安全摘要（`providerId`、`modelId`、`reasoningEffort`、`revision`、`secretRef` 引用名）。
- Link 变更 MUST 在提交点之后才持久化；回滚路径不得写入错误选择，不得破坏历史 persisted Link / Model Binding。
- 空白会话（尚无 turn）允许 Dock rebind；rebind 失败必须回滚为仍可发送的 live Agent。非空白/冷历史会话跨 Driver 锁定并 fail-closed。

---

## 4. Manifest 与能力声明

### 4.1 `DriverManifest`

| 字段 | 类型 | 必填 | 规则 |
|---|---|---|---|
| `id` | `string` | 是 | 匹配 `/^[a-z0-9][a-z0-9._-]*$/`，全局唯一 |
| `displayName` | `string` | 是 | 非空展示名 |
| `version` | `string` | 是 | 合法 SemVer（Driver 包版本） |
| `contractVersion` | `string` | 是 | 合法 SemVer range，且必须包含宿主 `CONTRACT_VERSION`（`0.1.0`），否则 `CONTRACT_VERSION_UNSUPPORTED` |
| `runtime` | `object` | 否 | `{ kind: string, minVersion?: SemVer, testedVersions?: string[] }` |
| `compatLevel` | `'L1' \| 'L2' \| 'L3'` | 是 | 不得高于能力推导等级（默认 `reject`） |
| `capabilities` | `DriverCapabilities` | 是 | 必须通过 `validateCapabilities()` |
| `permissions` | `string[]` | 否 | 仅允许契约定义的 Host 权限枚举，不允许重复 |

### 4.2 `DriverCapabilities` 能力分组

| 分组 | 字段 | 取值 / 说明 |
|---|---|---|
| `session` | `create`、`resume`、`createFromData`、`importNative`、`forkNative`、`listNative`、`deleteNative` | 布尔值；`forkNative` 为 `'native' \| 'seed' \| 'unsupported'` |
| `events` | `canonical`、`persistedPluginRecords`、`nativeToolActivity` | `canonical` 必须为 `true`；其余如实声明 |
| `tools` | `hostBridge`、`nativeTools`、`parallelCalls`、`additionalContexts` | `hostBridge` 为 `'none' \| 'declared' \| 'full'` |
| `permissions` | `approval`、`callIdCorrelation`、`policyMapping`、`userQuestions` | 布尔值；`callIdCorrelation` 表示原生 callId 关联能力，不可用必须为 `false` |
| `input` | `text`、`images`、`attachments`、`mediaTypes?` | `text` 必须为 `true`；`mediaTypes` 为非空字符串数组 |
| `models` | `selection`、`dynamicDirectory`、`effort?` | `selection` 表示会话级模型切换；`effort` 仅在映射已验证时可为 `true` |
| `lifecycle` | `interrupt`、`steer`、`inject?`、`followupQueue`、`maintenance`、`cancelOnDispose` | 布尔值；未实现能力必须为 `false` 或省略 |
| `native` | `configSources`、`plugins`、`hooks`、`mcpServers`、`redaction`、`uiActivityProjection` | 尽可能如实声明，不得把部分扩展声明为完整原生支持 |
| `interaction?`（可选） | `steerModes?: 'none' \| 'current-turn' \| 'cross-turn'`、`questionModes?: 'none' \| 'blocking' \| 'timed'` | 未声明按不支持处理 |
| `transcript?`（可选） | `alignment?: 'partial' \| 'aligned'`、`independentRebuild?: boolean` | 会话记录可重建性声明 |
| `extension?`（可选） | `hostToolBridge?`、`hooks?`、`mcpServers?`、`plugins?`（`'none' \| 'partial' \| 'full'`） | 扩展能力声明 |

校验规则：

- 未知能力组或未知字段 MUST 报错（`validateCapabilities` 返回 issue，Driver 注册被拒）；
- `events.canonical: true` 与 `input.text: true` 是任何 Driver 的最低要求；
- 能力声明必须与实现一致：未实现的能力不得声明 `true`；需要验证映射的参数（例如 OpenCode `reasoningEffort`）在验证前必须声明 `false` 并 fail-closed。

### 4.3 兼容等级推导

`deriveCompatLevel(capabilities)`：

- **L1 Driver Protocol Compatible**：`events.canonical === true` 且 `session.create === true`、`session.resume === true`、`session.createFromData === true`；
- **L2 Host Capability Compatible**：满足 L1，且 `tools.hostBridge === 'full'`、`permissions.approval === true`、`permissions.callIdCorrelation === true`、`permissions.userQuestions === true`；
- **L3 Native Runtime Compatible**：满足 L2，且 `native` 全部必填标志为 `true`，并通过 L3 一致性套件验证（静态推导仅为上限，不替代 L3 套件认证）；
- 不满足 L1 为 **L0**（模型适配器，不属于 Driver 等级）。

`validateDriver(driver)`：

- 校验 `manifest` 与 `createAgent/resume/createFromData/dispose` 方法；
- 若 `manifest.compatLevel` 高于 `deriveCompatLevel`，默认抛出 `CompatLevelMismatchError`（可配置 `levelMismatchPolicy: 'warn'` 仅产生警告，用于诊断）。

```ts
// Manifest 示例（Claude）
{
  id: 'claude',
  displayName: 'Claude Code (Agent SDK)',
  version: '0.1.0',
  contractVersion: '^0.1.0',
  compatLevel: 'L2',
  runtime: { kind: 'claude-code', minVersion: '2.1.0', testedVersions: ['2.1.358'] },
  capabilities: { /* session/events/tools/permissions/input/models/lifecycle/native/... */ },
  permissions: [
    'session.read', 'session.appendKnown', 'session.pluginRecord',
    'approval.request', 'tools.list', 'tools.execute',
    'userQuestions.ask', 'attachments.read', 'models.read',
  ],
}
```

---

## 5. 官方 `Agent` 标准表面

外部 Driver 返回的 `handle.agent` MUST 实现官方 DSH `Agent` 表面；由共享 `ExternalAgentFacade` 统一提供，Driver Fine-grained Runtime 不直接实现这些公开字段/方法。

### 5.1 接口形状（目标标准）

```ts
interface Agent {
  readonly id: SessionId
  readonly options: AgentOptions
  readonly session: Session
  readonly model: AgentModel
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
  // wake(): void  // 仅当宿主版本提供时对齐
}

interface AgentModel {
  current(): ModelSelection | undefined
  select(selection: ModelSelection): void
}

interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

interface Inbox {
  readonly nextTurn: readonly UserMessage[]
  readonly nextStep: readonly UserMessage[]
  clear(): void
  append(target: InboxTarget, message: UserMessage): void
  prepend(target: InboxTarget, message: UserMessage): void
  replace(messageId: MessageId, newMessage: UserMessage): boolean
  remove(messageId: MessageId): boolean
  splice(target: InboxTarget, start: number, deleteCount: number, inserted: readonly UserMessage[]): readonly UserMessage[]
}
```

### 5.2 字段与方法语义

| 成员 | 标准语义 |
|---|---|
| `id` | MUST 等于 `session.id`；当前 `ExternalAgentFacade.id = session.id` |
| `session` | MUST 来自官方 `SessionStore`；DSH Session Log 是唯一事实权威 |
| `options` | **实时访问器**：提供 `provider`、`model`、`reasoningEffort`、`maxTokens` 的当前回退值；Session 尚未记录 `model/selection` 或请求选择时生效。不得只是 create 时冻结快照 |
| `model.current()` | 按优先级返回下一步独立选择：最新可用的待生效 `model/selection` → 最近请求选择（若有折叠结果）→ 实时 `agent.options` 路由；无完整 `provider`+`model` 时返回 `undefined`；读取不产生持久事件 |
| `model.select(selection)` | 校验形状（非空 `provider`/`model`，可选非空 `reasoningEffort`）；持久追加 `model/selection` 完整替换旧选择；省略 `reasoningEffort` 表示使用适配器默认值，不继承旧值；完全相同的选择为 no-op；**不立即切换 Runtime、不发起模型请求、不修改 Model Binding**；兼容性/凭证校验在下一 turn 的 `prepareTurn` |
| `status` | 仅 `'idle'` ⇄ `'running'`；每次切换发出 `agent/status`；dispose 后不得再切换 |
| `ctx` | 官方 `createScope()` 创建的 Agent 作用域上下文；Dispose 时释放注册资源 |
| `send(message, target, wakeup)` | 按 `target` 与 `wakeup` 路由到 inbox/执行边界；`followup` = `next-turn` + wake，`steer` = `next-step` + wake，`inject` = `next-step` 且不唤醒 |
| `followup(message)` | 一项一条普通 turn；idle 时开启新 turn，running 时排队 |
| `steer(message)` | running 时在最近 step 边界消费；idle 时开启 turn；外部 Runtime 无法步骤级区分时，必须按能力声明明确拒绝而非静默改写 |
| `inject(message)` | 运行中在下一 step 边界消费；idle 时保持 pending 直到后续唤醒 |
| `cancel(cause, options)` | 无活跃活动时为 no-op；默认清除 `nextStep` 再清除 `nextTurn` 的待处理输入；`keepInbox:true` 保留 inbox；中止当前 turn 或 between-turn maintenance；第一个 cause 对当前活动生效；队列写入失败仍必须中止活动并把错误传给调用方 |
| `whenIdle()` | 当前整个 Agent 活动（含替换工作和维护任务）全部停稳后 resolve；不代表某条特定消息结算 |
| `runMaintenance(task)` | 只在真正 idle 阶段同步认领；turn 运行中或已有 maintenance 时同步抛错；任务收到由 `cancel()` 中止的 `AbortSignal`；期间公开 `status` 保持 `idle`，新的唤醒输入留在 inbox 直到任务结束；`whenIdle()` 跟踪维护任务及其后释放的唤醒工作；任务结果原样保留 |
| `dispose()` | 幂等；停止并排空 Runtime、取消/释放子进程/SDK 宿主/MCP、关闭 `SessionData` 与 scope，再从 registry 移除；`agent/disposed` 由 registry 发出 |

### 5.3 必需事件

| 事件 | 发布方 | 说明 |
|---|---|---|
| `agent/created` / `agent/disposed` | `AgentRegistry` | 发布与移除时发出；Driver 不直接伪造 |
| `agent/status` | `ExternalAgentFacade` / 投影 | `{ status: 'idle' \| 'running' }` |
| `agent/error` | facade / 投影 | `{ turn, step, error }`，用于 step/turn 失败 |
| `agent/assistant-stream` | 投影 | `start` / `chunk` / `end` 帧；最终 committed 帧带事件 `seq` |
| `agent/inbox/inserted` / `claimed` / `discarded` | 目标 facade/inbox 实现 | 逐消息发出；当前外部 facade 的 DSH inbox 持久语义尚未实现（见第 11 节） |
| `model/selection` | 模型选择控制器 | 通过 `session.append('model/selection', payload)` 持久化；不经过事件投影 |

仅官方 AgentLoop 驱动的拦截事件（如 `agent/pre-step`、`agent/request-finish`、`agent/turn-stopping`）不在外部 Driver 的标准执行路径上；如需支持，必须单独定义等价 Runtime 钩子，不得假装已触发。

---

## 6. Driver Runtime SPI（`StandardDriverRuntime`）

### 6.1 接口形状

```ts
interface StandardDriverRuntime {
  /** 每 turn 模型请求前调用一次；完成模型校验与 Runtime 准备，失败必须无副作用。 */
  prepareTurn(context?: TurnPreflightContext): Promise<TurnLaunch | undefined>

  /** 使用 prepareTurn 准备好的状态执行该 turn；事件投影进 DSH Session。 */
  send(input: DriverTurnInput): Promise<void>

  /** 运行中追加输入；不支持的语义必须显式拒绝。 */
  steer?(input: DriverTurnInput): Promise<void>
  inject?(input: DriverTurnInput): Promise<void>

  cancel?(cause: AgentCancelCause, options?: { keepInbox?: boolean }): Promise<unknown>

  /** 可选的历史/维护适配；未实现时 facade 应 fail-closed。 */
  runMaintenance?<T>(task: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T>

  snapshot?(): DriverSessionSnapshot
  dispose(): Promise<void>
}

interface TurnPreflightContext {
  readonly turn: number
  readonly signal: AbortSignal
  readonly effectiveSelection?: ModelSelection
}

interface TurnLaunch {
  readonly modelBinding?: ModelBindingSnapshot
  readonly effectiveSelection?: ModelSelection
  /** Claude：每 turn 的 SDK launch；OpenCode：切换后的 host/binding 状态。 */
  readonly [key: string]: unknown
}

interface DriverTurnInput {
  readonly message: UserMessage
  readonly text?: string
  readonly blocks: readonly ContentBlock[]
}

interface DriverSessionSnapshot {
  readonly driverId: string
  readonly runtimeId?: string
  readonly dshSessionId?: string
  readonly nativeSessionId?: string | null
  readonly activeTurnId?: string | null
  readonly modelBinding?: ModelBindingSummary | null
  readonly [key: string]: unknown
}
```

`StandardDriverRuntime` 基类默认实现：

- `prepareTurn()` 返回 `undefined`；
- `send()`、`steer()`、`inject()` 抛出 `DriverCapabilityUnsupportedError`（code `DRIVER_CAPABILITY_UNSUPPORTED`）；
- `cancel()` 返回 `{ cancelled: true }`；`dispose()` 空实现；
- `snapshot()` 返回 `{ driverId, runtimeId, sessionId }`；
- 子类 MUST 以 `super({ driverId, runtimeId, sessionId: dshSessionId })` 初始化。

### 6.2 `prepareTurn` 约束

1. **调用时机（MUST）**：在每 turn 的模型请求之前、任何 prompt/query 发出之前调用一次；当前 Claude/OpenCode 实现由 `runtime.send()` 在打开 turn 后、触发 SDK 前内部调用 `this.prepareTurn({ turn, signal, effectiveSelection: ctx.facade?.model?.current?.() })`，后续可将调用点保持在 facade/Runtime 契约内。
2. **选择捕获（MUST）**：`effectiveSelection` 在 turn 开始前捕获一次；turn 准备/执行期间新的 `model.select()` 只影响后续 turn。
3. **失败无副作用（MUST）**：预检、兼容性、凭证或 Runtime 准备失败时，旧 Binding、旧 Link 摘要、旧 Runtime/Host 必须保持不变，且不得发出该 turn 的模型请求。
4. **提交顺序（MUST）**：先完成全部预检与目标 Runtime 准备，再提交 Model Binding，随后同步 Link 摘要/事件投影/快照，最后才发送请求。
5. **凭证边界（MUST）**：凭证只允许在此阶段通过 Model Resolver 瞬时解析，注入子进程环境或内存配置；不得写入文件、argv、Link、Binding、日志或错误消息。
6. **单 Driver 归属（MUST）**：模型切换不改变 Driver；`driverId`/`runtimeKind` 不匹配时拒绝切换。

### 6.3 取消、输入与清理

- `cancel(cause, options)`：Driver MUST 中止活跃模型请求/工具执行，结算 pending 输入/交互，并关闭该 turn（`turn.completed` / `turn/end`）；取消原因按 `AgentCancelCause`（`user`/`parent`/`disposed`/`hook`）映射。
- `steer(input)` / `inject(input)`：仅在当前 turn 活跃且能力声明支持时消费；不支持的 Driver 必须抛出 `DriverCapabilityUnsupportedError`，不得静默降级为 `followup`。
- `dispose()`：MUST 幂等；释放顺序一般为：取消/停止活跃工作 → 结算审批/问题/工具（带超时上限）→ 停止事件流/关闭 SDK 宿主/子进程/MCP → 清理临时目录 → 关闭 `SessionData`/scope → 从 active/detached 映射移除。
- 所有失败路径 MUST 释放本次已创建的新资源；清理失败以 best-effort 处理，且不得吞掉或替换主错误。

---

## 7. 模型选择与 Turn Preflight / 切换事务

### 7.1 有效选择优先级（目标标准）

```text
1. 显式 DSH Session 级 model/selection（最新记录）
2. DSH 当前 live 默认模型 / agentOptions 路由
3. 持久化 Model Binding 快照（仅当以上来源都无法给出完整路由时的回退）
```

- 无显式 `model/selection` 的会话，DSH 当前默认模型变化后，下一 turn 必须跟随新默认模型；
- 显式 `model/selection` 固定会话选择，不被部署默认模型变化覆盖；
- Model Binding 是目标 Runtime 的运行快照/回退，不是用户选择来源；切换提交前不得改写有效 Binding。

### 7.2 `model.select` 与 `model.current`

- `select(selection)` 同步校验 `provider`、`model`（非空字符串）与可选 `reasoningEffort`（非空字符串）；形状非法抛出 Driver 对应的 `*_MODEL_BINDING_FAILED`，`details.causeCode = 'MODEL_SELECTION_INVALID'`；
- 只持久追加 `model/selection`，不立即变更 Runtime、不发起模型请求、不修改 Binding；
- 与最新已记录选择完全相同时为 no-op；写入 Session 失败抛 `*_MODEL_BINDING_FAILED`（`MODEL_SELECTION_RECORD_FAILED`），保留原始 cause 并脱敏；
- 控制器初始化选择来自版本化 Binding 模型快照（`initial*ModelSelection(binding)`）；`current()` 优先返回最新 `model/selection`，否则返回初始快照选择；
- **当前实现差距**：现有 `ClaudeModelSelectionController` / `OpenCodeModelSelectionController.current()` 读取“已记录选择 ?? 初始 Binding 选择”，尚未动态读取 live `options` / DSH 默认模型变化；默认模型跟随属于后续实施项（见第 11 节）。

### 7.3 Turn 切换事务（MUST）

1. **捕获**：turn 开始前捕获一次有效选择（`facade.model.current()`）；同一 turn 后续变化留到下一 turn。
2. **解析（preview）**：`ModelResolver.resolveCurrent(selection)` 得到目标模型配置（`providerId`、`modelId`、参数、`credentials.secretRef` 等）。
3. **兼容性**：`ModelAdapter.checkCompatibility(runtimeId, targetConfig, { runtimeVersion })` 必须通过（`compatible === true` 且 `adapterVerified !== false`）；否则拒绝。
4. **凭证**：`ModelResolver.resolveSecret(secretRef)` 解析且非空；否则拒绝；只用于本次 Runtime 准备。
5. **Driver 准备目标 Runtime/Launch**：
   - **Claude**：构造每 turn SDK launch（目标 model、effort、瞬时环境变量）；不写盘、不改旧 Binding。
   - **OpenCode**：按目标配置生成新的内存 SDK config，在新隔离 dataDir 克隆当前 SQLite 状态，创建新的嵌入式 `@opencode/sdk` 宿主，校验原生会话存在并调用 `sessions.switchModel(nativeSessionId, { providerID, id })`；启动新事件流并重建 Host Tool Bridge。
6. **提交**：全部准备成功后调用 Model Binding 切换（`bindingMode: 'switched'`），随后 swap Runtime 上下文（client/stream/spec/dataDir/modelBinding/secrets/bridges/projection）、更新 Link `extra.modelBinding` 安全摘要、清理旧 Host/临时目录；之后才允许发送本 turn 请求。
7. **失败回滚（fail-closed）**：任一步失败 → 释放本次创建的新宿主/事件流/桥/临时目录 → 旧 Binding、旧 Link、旧 Runtime/Host 保持不变 → 抛出带稳定 code 与 `cause`/`details` 的错误 → 不发送错误模型请求。

### 7.4 错误码与失败语义

| Driver | 失败阶段 | 稳定 code | 行为 |
|---|---|---|---|
| Claude | 模型选择/解析/兼容性/凭证/绑定失败 | `CLAUDE_MODEL_BINDING_FAILED` | 不更新 Binding，不启动 `query()`；旧 launch 状态保持 |
| OpenCode | 模型选择/解析/兼容性/凭证/宿主准备/绑定失败 | `OPENCODE_MODEL_BINDING_FAILED` | 清理新宿主/流/桥/spec；旧 Host/Binding 不变；不发送 prompt |
| 通用 | 能力不支持 | `DRIVER_CAPABILITY_UNSUPPORTED` / `*_CAPABILITY_UNSUPPORTED` | fail-closed，不静默降级 |
| 通用 | 资源/生命周期 | `CLAUDE_DISPOSED` / `OPENCODE_DISPOSED` / `*_START_FAILED` / `*_RESUME_FAILED` / `*_EXECUTION_FAILED` | 释放资源并报告；保留 cause |

`reasoningEffort` 只有在 Model Adapter 已验证映射时才能接受；未验证前能力必须声明为 `false` 并显式拒绝（例如 OpenCode `capabilities.models.effort = false`），不得丢弃 effort 或静默使用默认值。

---

## 8. 事件标准

Driver 原生事件到 DSH 的映射、信封字段、持久化/live-only/plugin 记录规则与脱敏约束见标准文件：

- `docs/protocol/agent-event-mapping.md`

Driver 实现必须满足：

- 原生事件 → Canonical Event → DSH 投影三层分离；未知事件统一 `driver.raw`，不得伪造 DSH 已知事件；
- 只通过投影写 DSH 已知 Session 事件；工具调用遵守 `assistant/message`（含 `tool-call` block）→ `tool/call` → `tool/result` 顺序；
- DSH Session Log 是事实权威；非敏感 plugin 记录只能以 `plugin:${string}` ignorable 记录形式写入；
- `model/selection` 由模型控制器直接追加；`approval/asked`、`approval/decided` 只由 DSH `ApprovalService` 写入；
- Driver 不得把凭证/secret 写入事件、plugin 记录、Link 或错误。

---

## 9. 安全、资源与权限边界

1. **Host 权限枚举**：Driver manifest `permissions` 只能声明：`session.read`、`session.appendKnown`、`session.pluginRecord`、`tools.list`、`tools.execute`、`approval.request`、`userQuestions.ask`、`attachments.read`、`models.read`、`web.register`、`workspace.attach`、`sessionTitle.write`。
2. **审批唯一权威**：DSH `ApprovalService` 是唯一审批权威；Driver 只映射 callbacks/事件并回复原生 Runtime；不得自动授予 `always`，不得自行写审批审计事件。
3. **问题唯一权威**：用户问题经 `ctx.userQuestions` / shared question bridge；不支持的问题形态必须 fail-closed（取消并记录诊断），不得静默丢弃。
4. **Host Tool Bridge**：Host Tool 只能经 DSH 工具管线（`ctx.tools.execute` 等）执行；原生 Runtime 下的桥接（Claude SDK 进程内 MCP、OpenCode MCP Bridge）只作为传输适配，不绕过 DSH 审批/策略。
5. **凭证隔离**：OpenCode 嵌入式 SDK 通过内存 config 的 provider `settings.apiKey` 注入临时凭证，配置内容不落盘；Link 仅记录 `runtimeMode:'sdk'`、`sdkVersion`、隔离目录路径与安全模型摘要；测试必须验证 DB/日志/Link 不含 secret。Claude 凭证由官方 SDK/Claude Code 拥有，Driver 不读取/存储/记录。
6. **SessionData 所有权**：`createAgent`/`createFromData` 等入口由驱动/ facade 统一管理打开、交接与关闭；失败路径必须关闭写句柄，避免 `SessionAlreadyOwnedError`。
7. **错误脱敏**：错误消息不得包含完整 token/API key；保留稳定 `code`、`details` 与原始 `cause`（必要时脱敏后包装）；清理错误不得覆盖主错误。

---

## 10. 一致性验收矩阵

Native、Claude、OpenCode 使用同一组契约测试；无法真实运行的 Runtime 用 fake SDK / mock LLM / fake Driver 测契约，真实 Runtime 测试按环境 skip（不得伪装 PASS）：

| 编号 | 场景 | 验收断言 |
|---|---|---|
| T1 | Agent 表面完整性 | 官方字段/方法存在；`id === session.id`；`status` 转换正确；`dispose()` 幂等并从 registry 移除 |
| T2 | 事件与 scope | `agent/created`、`agent/status`、`agent/error`、`agent/assistant-stream`、inbox 事件；`ctx` 注册随 dispose 撤销；失败发布完整回滚 |
| T3 | `model.select/current` | select 只追加 `model/selection` 不触发请求；相同选择 no-op；非法输入拒绝；current 按优先级返回；`options` 为实时访问器 |
| T4 | 下一 turn 切换 | select 后当前 turn 不受影响；下一 turn `prepareTurn` 捕获新选择；成功路径 Binding 为 `switched` 且 mock 模型请求使用新路由 |
| T5 | 失败 fail-closed | 不兼容/无凭证/无效配置：不写 Binding、旧 Runtime/Binding 保持不变、不发错误模型请求、错误可观测 |
| T6 | 默认模型跟随 | 无 selection 时 DSH 默认模型改变 → 下一 turn 跟随；有显式 selection 时不跟随；binding 回退正确 |
| T7 | inbox 与取消 | followup/steer/inject/send 语义、队列事件、`cancel` 默认清空与 `keepInbox`、`whenIdle` 收敛 |
| T8 | maintenance | 仅 idle 可调用；忙时同步抛错；可被 cancel 中止；`whenIdle` 跟踪；期间 status 保持 idle |
| T9 | 生命周期清理 | create/resume/createFromData 失败关闭 SessionData；dispose 后无子进程/临时目录/活动 handle 泄漏 |
| T10 | 路由边界 | 空白会话 rebind 允许；非空白跨 Driver 锁定/fail-closed；模型切换不改变 Driver；跨 Driver Model Binding 拒绝 |

---

## 11. 当前实现状态（`dsh-agent-runtime-dock@1.3.0`）

### 11.1 已实现并验证

| 能力/接口 | 状态 | 证据/说明 |
|---|---|---|
| 标准基类 `StandardAgentDriver` / `StandardDriverRuntime` | 已实现 | `src/drivers/standard-driver.mjs`；manifest 校验与四方法 SPI 强制检查 |
| Claude/OpenCode 继承标准基类 | 已实现 | `ClaudeDriver`、`OpenCodeDriver` 继承 `StandardAgentDriver`；会话 Runtime 继承 `StandardDriverRuntime` |
| 官方 Agent 公开表面 | 已部分实现 | `ExternalAgentFacade` 提供 `model`、`status`、`ctx`、事件、send/followup/steer/inject/cancel/whenIdle/dispose；inbox/maintenance/live options 见 11.2 |
| Claude 显式模型切换 | 已实现 | `ClaudeModelSelectionController` + `createModelLaunch()` + `switchClaudeModelBinding()`；fake SDK 测试覆盖下一 turn 生效/fail-closed/活动 turn 延后/多会话隔离/reattach |
| Claude `reasoningEffort` | 已实现 | 模型适配器有效映射；`capabilities.models.effort: true` |
| OpenCode 嵌入式 SDK 宿主 | 已实现 | `@opencode/sdk@2.6.7` in-process；`OpenCodeSdkClient` / `OpenCodeSdkEventStream`；无独立 server 子进程/HTTP/SSE socket |
| OpenCode 显式模型切换 | 已实现 | `OpenCodeModelSelectionController` + `prepareTurn()` + `_switchModel()`：隔离 dataDir 克隆 SQLite → 新 SDK host → `sessions.switchModel` → 提交 Binding → swap context/dispose 旧 host；mock LLM 测试覆盖下一 turn 生效/fail-closed/延后/隔离/dispose+restore；`capabilities.models.selection: true` |
| OpenCode `reasoningEffort` | **未实现，fail-closed** | `capabilities.models.effort: false`；不兼容 effort 在 preflight 被拒绝，不发送请求 |
| 模型切换 mock 验证 | 已实现 | Claude 使用 fake SDK 的 `query()` 记录 `options.model`；OpenCode 使用真实嵌入式 SDK + 本地 Anthropic-compatible mock LLM 记录 `requests[].model`，不发出真实 Provider 请求 |
| 嵌入式 OpenCode 恢复/重启 | 已实现 | `detach/resume`、`createFromData` restore、`dispose` 后 `dock.resume` 复用同一 native session；切换后的模型随 Binding 保留 |

### 11.2 尚未完成 / 后续实施项

1. **`ExternalAgentFacade` 完整官方表面**：
   - `inbox` 目前是 unsupported 占位（`nextTurn/nextStep` 未接入 DSH `agent/inbox/spliced` 投影及 `agent/inbox/*` 事件）；`send/followup/steer/inject` 当前经 facade 活动链与 runtime 输入工作；
   - `runMaintenance()` 当前抛出 `DRIVER_CAPABILITY_UNSUPPORTED`；
   - `agent.options` 当前为创建时快照对象，尚未实现实时默认模型访问器；
   - `wake()` 仅在宿主版本支持时对齐。
2. **默认模型跟随**：无显式 `model/selection` 时跟随 DSH 当前默认模型变化，以及共享模型控制器从 live options / 默认模型解析（当前 `current()` 为已记录选择 ?? 初始 Binding 选择）。
3. **`ModelBindingService` preview/commit 公共接口**：当前显式切换通过 `switchClaudeModelBinding()` / `runtime._switchModel()` 与 `manager.switchSessionModel()` 完成；独立 `previewSwitch()` 接口与完整默认模型跟随尚未统一。
4. **OpenCode `reasoningEffort` → `variant` 映射**：需隔离 Spike 验证取值、provider 支持与请求落点；验证前保持 `false` 并拒绝。
5. **非空白会话跨 Driver handoff**：未定义，保持 fail-closed。
6. **真实 Provider smoke**：S1/S2 需要显式临时凭据；无凭据标记 BLOCKED，不伪造 PASS。

### 11.3 当前能力矩阵（1.3.0）

| 能力 | Claude | OpenCode |
|---|---|---|
| `manifest.compatLevel` | `L2` | `L1`（`permissions.callIdCorrelation: false`） |
| `session.create/resume/createFromData` | `true/true/true` | `true/true/true` |
| `events.persistedPluginRecords` / `nativeToolActivity` | `true/true` | `true/true` |
| `tools.hostBridge` / `nativeTools` / `parallelCalls` | `full/true/false` | `full/true/false` |
| `permissions.approval` / `callIdCorrelation` / `policyMapping` / `userQuestions` | `true/true/true/true` | `true/false/true/true` |
| `models.selection` / `dynamicDirectory` / `effort` | `true/false/true` | `true/false/false` |
| `lifecycle.steer` / `inject` / `maintenance` / `cancelOnDispose` | `true/true/false/true` | `true/true/false/true` |
| `interaction.steerModes` / `questionModes` | `current-turn` / `blocking` | `current-turn` / `blocking` |
| `transcript.alignment` / `independentRebuild` | `aligned/true` | `aligned/true` |
| `extension.hostToolBridge` / `hooks` / `mcpServers` / `plugins` | `full/partial/partial/partial` | `full/none/none/none` |
| `native.uiActivityProjection` | `true` | `true` |

---

## 12. 变更与同步规则

1. **契约版本**：`CONTRACT_VERSION` 遵循 SemVer；新增向后兼容字段/能力为 minor，破坏性变更为 major；`manifest.contractVersion` 必须包含宿主当前契约范围。
2. **能力诚实**：新增能力必须同步实现、测试与能力矩阵；未实现前保持 `false` 或省略可选字段。
3. **事件同步**：事件类型、payload 必填字段、投影规则或 plugin 记录变化时，必须同步更新 `docs/protocol/agent-event-mapping.md`、`src/protocol.mjs` 与对应 adapter 测试。
4. **接口同步**：SPI、Facade 表面或模型事务变化时，必须同步更新本文件、`docs/10-standard-agent-driver-interface.md` 与 `docs/schemas/agent-driver.d.ts`（如类型有变化）。
5. **实现参考**：
   - `src/drivers/standard-driver.mjs`
   - `src/dock.mjs`、`src/link.mjs`、`src/protocol.mjs`
   - `src/runtime/external-agent-facade.mjs`
   - `src/drivers/claude/{driver,session,model-selection,model-binding,event-adapter,capabilities}.mjs`
   - `src/drivers/opencode/{driver,model-selection,sdk-client,event-adapter,capabilities}.mjs`
   - `src/management/model-binding.mjs`、`model-resolver.mjs`、`model-adapters.mjs`
