# Agent Driver 标准设计接口定义

> **状态**：v1.4（2026-12-27），对齐 `dsh-agent-runtime-dock` 的 DSH `0.4.0-rc.1` 适配（宿主 `AgentFactory.start`、`Agent.wake()`、`enter/announce`、恢复入口统一为 `resume`；内部 Driver 契约 v0.1 不变）。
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
| `createFromData(ownerCtx, data, options, context)` | Dock `createFromData()`，宿主 0.4 仅经 `kind:'data'` 传 create；restore 走 `resume` | 已打开的 `SessionData`、`options.mode`（宿主路径固定 `create`；Driver 内部测试可保留 `restore`）、`context.link` | `handle`；restore 时恢复同一原生会话，create 时按 data header 新建 | 失败 MUST 释放/关闭 `data`（或交由 Dock 防御性关闭），不得留下 `SessionAlreadyOwnedError` 或孤立 Session；若 live reattach 返回既有 handle，必须关闭多余的 `data` 句柄 |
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
| `permissions` | `approval`、`callIdCorrelation`、`policyMapping`、`userQuestions` | 布尔值；`callIdCorrelation` 表示**原生**工具调用/原生审批的 callId 关联能力，不可用必须为 `false`；不包含 MCP Host Tool 的 `dshCallId ↔ 原生 callId` 关联（OpenCode 1.4 声明 `true` 仅指原生范围，Host Tool 保持 `ocCallId:null` / `ocCallIdBinding:'unavailable'`） |
| `input` | `text`、`images`、`attachments`、`mediaTypes?` | `text` 必须为 `true`；`mediaTypes` 为非空字符串数组 |
| `models` | `selection`、`dynamicDirectory`、`effort?` | `selection` 表示会话级模型切换；`effort` 仅在映射已验证并测试后可为 `true`（1.4：Claude 全量映射；1.5.2：OpenCode 按模型 `metadata.reasoningEfforts` 声明值 → variant，缺省回退已实测 `low/high/max`，其余值 fail-closed） |
| `lifecycle` | `interrupt`、`steer`、`inject?`、`followupQueue`、`maintenance`、`cancelOnDispose` | 布尔值；未实现能力必须为 `false` 或省略；1.4 起 Claude/OpenCode 均声明 `maintenance: true`（facade 实现 `runMaintenance` 并通过 T-F3） |
| `native` | `configSources`、`plugins`、`hooks`、`mcpServers`、`redaction`、`uiActivityProjection`、`profile?` | 尽可能如实声明，不得把部分扩展声明为完整原生支持；`profile` 可选，目前支持 `'acp'`，声明 Runtime-native L3 能力面 |
| `interaction?`（可选） | `steerModes?: 'none' \| 'current-turn' \| 'cross-turn'`、`questionModes?: 'none' \| 'blocking' \| 'timed'` | 未声明按不支持处理 |
| `transcript?`（可选） | `alignment?: 'partial' \| 'aligned'`、`independentRebuild?: boolean` | 会话记录可重建性声明 |
| `extension?`（可选） | `hostToolBridge?`、`hooks?`、`mcpServers?`、`plugins?`（`'none' \| 'partial' \| 'full'`） | 扩展能力声明 |

校验规则：

- 未知能力组或未知字段 MUST 报错（`validateCapabilities` 返回 issue，Driver 注册被拒）；
- `events.canonical: true` 与 `input.text: true` 是任何 Driver 的最低要求；
- 能力声明必须与实现一致：未实现的能力不得声明 `true`；需要验证映射的参数在验证前必须声明 `false` 并 fail-closed。
- 能力诚实补充：OpenCode `permissions.callIdCorrelation: true` 仅覆盖原生工具/原生审批（`data.id` / `permission.asked.source.id`），不提升 MCP Host Tool 的 `ocCallId` 关联；`models.effort: true` 覆盖已实测的 `low/high/max`（1.5.2 起扩展至模型 `metadata.reasoningEfforts` 声明的 effort，如 `medium`）；`lifecycle.maintenance: true` 由共享 facade 托管。

### 4.3 兼容等级推导

`deriveCompatLevel(capabilities)`：

- **L1 Driver Protocol Compatible**：`events.canonical === true` 且 `session.create === true`、`session.resume === true`、`session.createFromData === true`；
- **L2 Host Capability Compatible**：满足 L1，且 `tools.hostBridge === 'full'`、`permissions.approval === true`、`permissions.callIdCorrelation === true`、`permissions.userQuestions === true`；
- **L3 Native Runtime Compatible**：满足 L2，且 `native` 全部必填标志为 `true`（若声明 `native.profile: 'acp'`，则按 ACP native profile 要求 `configSources`、`mcpServers`、`redaction`、`uiActivityProjection` 为 `true`；`plugins`/`hooks` 在 ACP 中没有标准对应，保持 `false` 且不计入 L3 前置），并通过 L3 一致性套件验证（静态推导仅为上限，不替代 L3 套件认证）；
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

| 成员 | 标准语义（1.4 已确认） |
|---|---|
| `id` | MUST 等于 `session.id`；当前 `ExternalAgentFacade.id = session.id` |
| `session` | MUST 来自官方 `SessionStore`；DSH Session Log 是唯一事实权威 |
| `options` | 稳定身份的**只读实时 Proxy**，每次读取重新计算；只暴露 `provider`、`model`、`reasoningEffort`、`maxTokens`（存在才可枚举），不含 secret。`provider/model/reasoningEffort` 优先取 `model.current()`，否则回退创建时 `agentOptions`；选中选择省略 effort 时不回退旧值。`maxTokens` 优先当前有效 Binding 的 `parameters.maxTokens`（Claude `ctx.modelConfig` / OpenCode `ctx.modelBinding`），否则创建时选项；模型切换提交后随 Binding 更新。历史会话不读 DSH 当前默认模型 |
| `model.current()` | **1.4 优先级**：当前进程显式 `model.select` 的 live selection → 最近一次成功提交的 Model Binding 推导的初始选择 → `undefined`（仅 legacy/fake 无 Binding 路径可回退创建时 `agentOptions`）。恢复/重启不读取历史未提交/失败 `model/selection`，不跟随 DSH 默认模型变化；读取不产生持久事件 |
| `model.select(selection)` | 校验形状（非空 `provider`/`model`，可选非空 `reasoningEffort`）；持久追加 `model/selection` 完整替换旧选择；省略 `reasoningEffort` 表示使用适配器默认值，不继承旧值；**no-op 边界**：同进程与 live selection 相同，或尚未 live select 且与初始 Binding 相同 → no-op；否则追加新事件（新进程再次选择与日志中残留的未提交值相同的值也会形成新的显式意图）；**不立即切换 Runtime、不发起模型请求、不修改 Model Binding**；兼容性/凭证校验在下一 turn 的 `prepareTurn`；写入失败抛 `*_MODEL_BINDING_FAILED`（`MODEL_SELECTION_RECORD_FAILED`），live selection 不变且可重试；非法选择 `MODEL_SELECTION_INVALID` |
| `inbox` | 完整官方 `Inbox`：`nextTurn/nextStep` 只读 frozen 快照，由 `agent/inbox/spliced` 折叠而来（与宿主官方 `inbox` 投影一致）；`clear/append/prepend/replace/remove/splice`；`clear` 先 `next-step` 后 `next-turn`；重复 id 拒绝（`INBOX_MESSAGE_DUPLICATE`）；非法持久 splice 在 fold 抛错；跨重启保留队列与中断 claim。详见 §5.4 与事件映射文档 |
| `status` | 仅 `'idle'` ⇄ `'running'`；由 facade 阶段机推导，每次切换发出 `agent/status`；maintenance 期间公开 status 保持 `'idle'`；dispose 后不得再切换 |
| `ctx` | 官方 `createScope()` 创建的 Agent 作用域上下文；Dispose 时释放注册资源 |
| `send(message, target, wakeup)` | 合法矩阵：`target ∈ {next-turn,next-step}` × `wakeup ∈ boolean`；`followup` = `next-turn` + wake，`steer` = `next-step` + wake，`inject` = `next-step` 且不唤醒，`next-turn + false` 仅入队不唤醒；非法 target/非 boolean wakeup 抛 `DriverCapabilityUnsupportedError`；无 id 的 legacy 消息浅拷贝并合成 `msg_ext_<uuid>` |
| `followup(message)` | 一项一条普通 turn；idle 时开启新 turn，running 时 `next-turn` FIFO 排队，turn 完成后按序消费 |
| `steer(message)` | running 时经 `runtime.steer` 在最近 step 边界消费；idle 时作为 primary 经 `runtime.send` 开启 turn；外部 Runtime 无 `runtime.steer` 时抛 `DriverCapabilityUnsupportedError`（`details.capability='lifecycle.steer'`），不静默改写 |
| `inject(message)` | running 时经 `runtime.inject` 在下一 step 边界消费；idle 时留在 `next-step` 等待后续 wake，不自行开 turn；无 `runtime.inject` 时显式抛错（`lifecycle.inject`） |
| `cancel(cause, options)` | 已 dispose 后直接返回；`cause.kind==='disposed'` 走 dispose；默认（`keepInbox!==true`）先清 `next-step` 再清 `next-turn` 并 emit discarded，`keepInbox:true` 保留；**idle 时仍默认清空 pending inbox（官方 0.4 语义），但不 abort、不武装后续活动**；活跃时第一个 cause 生效，abort 当前 turn/maintenance（running 调 `runtime.cancel` fire-and-forget；maintenance 只 abort signal）；队列写入失败仍中止活动并同步抛错；不武装后续任务 |
| `whenIdle()` | 循环等待当前活动稳定，覆盖 turn、消费中队列、maintenance 及其后因 wake 开启的新 turn；从不 reject，不代表某条消息成功结算 |
| `runMaintenance(task)` | 仅 phase 真正 idle 且未 disposed 时同步认领；running/maintenance/disposed 同步抛 `AgentBusyError`（`code='AGENT_BUSY'`）；任务收到 `AbortSignal`，`cancel()` 对当前维护生效一次（不武装后续），dispose 以 disposed cause abort；期间公开 `status` 保持 `'idle'`；新唤醒输入留在 inbox 并 latch，任务后若有 pending 则进入 turn；`whenIdle()` 跟踪维护与后续唤醒工作；任务结果/拒绝原样保留 |
| `dispose()` | 幂等；置 disposed、abort 活动/维护、`runtime.dispose()`、等待 `whenIdle()`、清理内存状态；scope/`SessionData` 由 teardown 释放；facade `dispose()` 保留持久 inbox（`cancel({kind:'disposed'})` 默认清空，`keepInbox:true` 保留）；`agent/disposed` 由 registry 发出 |

### 5.3 必需事件

| 事件 | 发布方 | 说明 |
|---|---|---|
| `agent/created` / `agent/disposed` | `AgentRegistry` | 发布与移除时发出；Driver 不直接伪造 |
| `agent/status` | `ExternalAgentFacade` / 投影 | `{ status: 'idle' \| 'running' }` |
| `agent/error` | facade / 投影 | `{ turn, step, error }`，用于 step/turn 失败 |
| `agent/assistant-stream` | 投影 | `start` / `chunk` / `end` 帧；最终 committed 帧带事件 `seq` |
| `agent/inbox/inserted` / `claimed` / `discarded` | `ExternalAgentFacade` / `ExternalDurableInbox` | 逐消息 live 事件：`inserted` 为插入、`discarded` 为删除/替换/clear/cancel、`claimed` 为消费（`{ message, turn }`）；不持久化 |
| `agent/inbox/spliced` | `ExternalDurableInbox`（经 `facade.session.append`） | durable；inbox 命令层与 claim 的唯一持久事件，官方 `inbox` 投影与 facade 增量 fold 共同消费；payload `{ target:'next-turn'|'next-step', start, removedCount?, inserted: UserMessage[], outcome?:'canceled' }` |
| `model/selection` | 模型选择控制器 | 通过 `session.append('model/selection', payload)` 持久化；不经过事件投影；恢复时仅作意图参考，未提交/失败记录被忽略 |

仅官方 AgentLoop 驱动的拦截事件（如 `agent/pre-step`、`agent/request-finish`、`agent/turn-stopping`）不在外部 Driver 的标准执行路径上；如需支持，必须单独定义等价 Runtime 钩子，不得假装已触发。

### 5.4 inbox 与模型选择的持久语义（1.4）

**inbox（O3）**：

- `ExternalDurableInbox` 从 `session.snapshotEvents()` 增量 fold `agent/inbox/spliced`；折叠逻辑与 DSH 0.4.0-rc.1 `@deepseek-ai/dsh-agent-loop/src/inbox.ts` 的 `inboxProjectionDefinition` 等价（移植并注明来源），维护 `queues.next-turn/next-step` 与 `claim.pending/interrupted`；与宿主已注册的官方 `inbox` 投影结果一致。只写已知 `agent/inbox/spliced`，不新增持久事件类型。
- 命令层语义：`clear()` 先清 `next-step` 再清 `next-turn`；`append/prepend/replace/remove/splice` 按标准数组语义归一化（负 start、clamp、截断）；重复 id 在写入前抛 `INBOX_MESSAGE_DUPLICATE`；持久日志中的非法/越界 splice 在 fold 时抛错（`invalid persisted inbox splice at session seq N`）。
- 事件语义：插入逐消息 `agent/inbox/inserted`；删除/替换/clear/cancel 逐消息 `agent/inbox/discarded`；消费 `agent/inbox/claimed`（`{ message, turn }`）。`replace`/`splice` 先 discarded 旧消息再 inserted 新消息。claim 发生在 `runtime.send` 之前，`turn` = 此前 `turn/start` 数 + 1（不重复写 `turn/start`）；turn 内成功交付的 steer/inject 随后 claim。
- claim 状态：`step/start` 清除 `claim.pending`；`turn/end(interrupted)` 将 `claim.pending` 移入 `claim.interrupted`，其它结束原因清空；`session/end-seed` 仅在 `inherited:true` 时清空 claim。facade 在 Session announce 后调用 `restoreInterrupted()` 将 crash-orphaned claim 放回 `next-turn` 头部（追加 splice + inserted）。
- 跨重启：idle 时写入的队列在 dispose/reopen 后保留；恢复本身不自动开 turn，需新的 wake 触发；`dispose()` 保留持久 inbox，`cancel({kind:'disposed'})` 默认清空（`keepInbox:true` 保留）。
- 输入路由/取消：`followup` = next-turn + wake；`steer` = next-step + wake；`inject` = next-step 且不唤醒；`next-turn + false` 仅入队；非法 target/wakeup 抛 `DriverCapabilityUnsupportedError`；running 时 `steer`/`inject` 分别经 `runtime.steer`/`runtime.inject` 按序在最近 step 边界交付（等待 `runtime.snapshot().activeTurnId === turn`，Claude 还要求 `queryActive !== false`，最多 10s）；idle 的 `inject` 留在 `next-step` 直到后续 wake。cancel/keepInbox/idle 语义见 §5.2 表与 `docs/10-standard-agent-driver-interface.md` §2.5。

**模型选择（O1）**：

- 控制器初始选择只来自最新成功提交的 Model Binding；本进程 `select()` 后以内存 live selection 为准（失败可重试）；恢复/重启不读历史 `model/selection`，不跟随 DSH 默认模型变化，也不读 `request/header`。
- `model.select()` 只追加 `model/selection`；no-op 边界：同进程与 live/初始 Binding 相同；新进程再次选择与历史未提交记录相同的值（不同于 Binding）会追加新事件；与 Binding 相同则 no-op。
- 只读诊断 `ignoredPendingSelection` 在 `runtime.snapshot()` 中暴露（仅当未 live select 且日志最新 `model/selection` 与初始 Binding 不一致），不新增事件、不改写日志；`model/selection` 不参与事件投影。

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
7. **共享事务（MUST，1.4）**：配置解析、兼容性、凭证解析与 Binding 提交 MUST 委托 `src/management/model-switch.mjs`（`previewModelSwitch` → `resolveModelSwitchCredential` → Runtime 准备 → `commitModelSwitch`）；Driver 失败以稳定 `*_MODEL_BINDING_FAILED` 包装并保留 `details.causeCode = MODEL_*`。显式刷新（O7）时若 Binding 已提交，Driver 只准备并 swap，不得二次写 Binding。
8. **恢复语义（MUST，1.4）**：`prepareTurn` 的 `effectiveSelection` 来自 `facade.model.current()`（本进程 live selection 或最新成功 Binding）；恢复时忽略历史未提交/失败选择；历史会话不因 DSH 默认模型变化/不可解析而切换或失败。

### 6.3 取消、输入与清理

- `cancel(cause, options)`：Driver MUST 中止活跃模型请求/工具执行，结算 pending 输入/交互，并关闭该 turn（`turn.completed` / `turn/end`）；取消原因按 `AgentCancelCause`（`user`/`parent`/`disposed`/`hook`）映射。
- `steer(input)` / `inject(input)`：仅在当前 turn 活跃且能力声明支持时消费；不支持的 Driver 必须抛出 `DriverCapabilityUnsupportedError`，不得静默降级为 `followup`。
- `dispose()`：MUST 幂等；释放顺序一般为：取消/停止活跃工作 → 结算审批/问题/工具（带超时上限）→ 停止事件流/关闭 SDK 宿主/子进程/MCP → 清理临时目录 → 关闭 `SessionData`/scope → 从 active/detached 映射移除。
- 所有失败路径 MUST 释放本次已创建的新资源；清理失败以 best-effort 处理，且不得吞掉或替换主错误。

---

## 7. 模型选择与 Turn Preflight / 切换事务

### 7.1 有效选择优先级（1.4 已确认）

```text
1. 当前进程显式 model.select 的 live selection
2. 最近一次成功提交的 Model Binding 推导的初始选择（initialSelection）
3. undefined（仅无模型控制器的 legacy/fake 路径回退创建时 agentOptions）
```

- 历史会话恢复/重启只认最近一次成功提交的 Model Binding；DSH 当前默认模型变化或当前默认配置不可解析**不会**改变历史会话的下一 turn 选择。
- 新会话创建时把 DSH 当时解析到的模型冻结为首个 Binding；之后只由显式 `model.select()` 或 `manager.refreshSessionModelBinding()` 改变。
- 日志中残留的未提交/失败 `model/selection` 在跨进程恢复时被忽略，不在恢复时重试；同进程 live selection 在切换失败后仍保留并可在下一 turn 重试。
- 显式 `model/selection` 固定会话选择，不被部署默认模型变化覆盖；Model Binding 是目标 Runtime 的运行快照与历史恢复依据，切换提交前不得改写有效 Binding。
- 显式配置刷新（O7）通过 `manager.refreshSessionModelBinding` 显式提交同模型的新 endpoint/参数/`secretRef` 快照；默认恢复不自动刷新。

### 7.2 `model.select` 与 `model.current`（1.4）

- `select(selection)` 同步校验 `provider`、`model`（非空字符串）与可选 `reasoningEffort`（非空字符串）；形状非法抛出 Driver 对应的 `*_MODEL_BINDING_FAILED`，`details.causeCode = 'MODEL_SELECTION_INVALID'`，不改内存状态；
- 只持久追加 `model/selection`，不立即变更 Runtime、不发起模型请求、不修改 Binding；写入 Session 失败抛 `*_MODEL_BINDING_FAILED`（`MODEL_SELECTION_RECORD_FAILED`），保留原始 cause 并脱敏，live selection 不变且可重试；
- **no-op 边界**：同进程内与当前 live selection 相同，或尚未 live select 且与初始 Binding 选择相同 → no-op；否则追加新的 `model/selection`（新进程再次选择与日志中残留未提交记录相同的值也会形成新的显式意图）；
- 控制器初始化选择来自版本化 Binding 模型快照（`initial*ModelSelection(binding)`）；本进程未 select 前 `current()` 只返回它；select 后 `current()` 返回内存 live selection；恢复时不读历史 `model/selection`；
- 只读诊断 `ignoredPendingSelection`：本进程未 live select 且日志最新 `model/selection` 与初始 Binding 不同时为 `true`，由 `runtime.snapshot()` 暴露；不改写日志、不新增事件；
- O7 刷新：Driver 内部 `adoptBindingSelection(selection)` 可在无不同 pending live selection 时把最新已提交 Binding 采纳为新基线（非公开 Agent API）；
- **实现状态**：`ClaudeModelSelectionController` / `OpenCodeModelSelectionController` 已按上述语义实现并通过 `model-selection-controller` 与两 Driver 恢复测试；不再有“默认模型跟随”实现项。

### 7.3 Turn 切换事务（MUST，1.4 共享协调器）

配置解析、兼容性、凭证解析与 Binding 提交统一委托 `src/management/model-switch.mjs`（`previewModelSwitch`、`resolveModelSwitchCredential`、`commitModelSwitch`、`summarizeModelBinding` / `modelConfigFingerprint`）；Claude/OpenCode 的创建预检与切换均按下列顺序执行：

1. **捕获**：turn 开始前捕获一次有效选择（`facade.model.current()`）；同一 turn 后续变化留到下一 turn。
2. **preview**：`previewModelSwitch` 调 `ModelResolver.resolveCurrent(selection)` 得到目标模型配置（`providerId`、`modelId`、参数、`credentials.secretRef`、endpoint、metadata 等），调 `ModelAdapter.checkCompatibility(runtimeId, config, { runtimeVersion })`（`compatible === true`；OpenCode 还要求 `adapterVerified`），确认 `secretRef` 存在；**不写 Binding、不改 Runtime、不解析 secret 值**。失败为稳定 `MODEL_*`：`MODEL_SELECTION_INVALID` / `MODEL_CONFIG_UNAVAILABLE` / `MODEL_INCOMPATIBLE` / `MODEL_ADAPTER_UNVERIFIED` / `MODEL_SECRET_UNAVAILABLE`。
3. **凭证**：`resolveModelSwitchCredential` 按需瞬时 `resolveSecret`，仅用于本次 Runtime 准备；缺失/不可解析/空值 fail-closed（`MODEL_SECRET_UNAVAILABLE`），错误不包含 secret 值。
4. **Driver 准备目标 Runtime/Launch**：
   - **Claude**：构造每 turn SDK launch（目标 model、effort、瞬时环境变量）；不写盘、不改旧 Binding。
   - **OpenCode**：按目标配置生成内存 SDK config 并解析原生 `{ providerID, id, variant? }`（`reasoningEffort` → variant，O6）。满足 O5 复用条件（同 providerKey、同 endpoint、同 `secretRef`、同 provider package，且目标 model/variant 已在当前 host 预置目录）时直接在当前宿主 `sessions.switchModel`，不新建宿主、不复制 SQLite；否则走安全重建路径（克隆当前 live SQLite 到新隔离 dataDir → 新嵌入式 `@opencode/sdk` 宿主 → 校验原生会话 → `sessions.switchModel` → 启动事件流并重建 Host Tool Bridge）。准备失败释放本次新资源。
5. **提交**：全部准备成功后 `commitModelSwitch` 写版本化 Binding（切换为 `bindingMode:'switched'`；创建为 `mode:'create'`）；随后 swap Runtime 上下文（client/stream/spec/dataDir/modelBinding/secrets/bridges/projection）、更新 Link `extra.modelBinding` 安全摘要（OpenCode 含 `configFingerprint`）、清理旧 Host/临时目录；之后才允许发送本 turn 请求。O7 显式刷新已提前提交 Binding，Driver 仅准备并 swap，不二次提交；复用路径提交失败时 best-effort 用旧 native model 回滚原生会话模型，旧 Binding/旧 host 保持不变。
6. **失败回滚（fail-closed）**：任一步失败 → 释放本次创建的新宿主/事件流/桥/临时目录 → 旧 Binding、旧 Link、旧 Runtime/Host 保持不变 → Driver 抛 `CLAUDE_MODEL_BINDING_FAILED` / `OPENCODE_MODEL_BINDING_FAILED`（`details.causeCode` 保留共享 `MODEL_*`）→ 不发送错误模型请求。
7. **O7 显式刷新**：`manager.refreshSessionModelBinding({ sessionId, runtimeId, driverId, selection? })` 要求 provider/model 与 Binding 一致（不同 → `MODEL_SWITCH_FORBIDDEN`），`preview` + 凭证解析成功后写 `bindingMode:'switched'` + `refreshReason:'explicit-config-refresh'`（保留 `createdAt`）；Claude 下一次 `createModelLaunch()` 采纳新指纹；OpenCode `prepareTurn()` 检测配置指纹/`secretRef` 变化并以该已提交 Binding 走 `_switchModel`——满足 O5 复用条件时在当前宿主切换/仅更新 Binding 与 Link 摘要，否则重建宿主且不二次提交；默认恢复不自动刷新。当前无 UI/HTTP 入口。

### 7.4 错误码与失败语义

| Driver | 失败阶段 | 稳定 code | 行为 |
|---|---|---|---|
| Claude | 模型选择/解析/兼容性/凭证/绑定失败 | `CLAUDE_MODEL_BINDING_FAILED` | 不更新 Binding，不启动 `query()`；旧 launch 状态保持 |
| OpenCode | 模型选择/解析/兼容性/凭证/宿主准备/绑定失败 | `OPENCODE_MODEL_BINDING_FAILED` | 清理新宿主/流/桥/spec；旧 Host/Binding 不变；不发送 prompt |
| 通用 | 能力不支持 | `DRIVER_CAPABILITY_UNSUPPORTED` / `*_CAPABILITY_UNSUPPORTED` | fail-closed，不静默降级 |
| 通用 | 资源/生命周期 | `CLAUDE_DISPOSED` / `OPENCODE_DISPOSED` / `*_START_FAILED` / `*_RESUME_FAILED` / `*_EXECUTION_FAILED` | 释放资源并报告；保留 cause |

共享协调器稳定错误码（Driver 包装前）：`MODEL_SELECTION_INVALID`、`MODEL_CONFIG_UNAVAILABLE`、`MODEL_INCOMPATIBLE`、`MODEL_ADAPTER_UNVERIFIED`、`MODEL_SECRET_UNAVAILABLE`、`MODEL_BINDING_MISSING`、`MODEL_SWITCH_FORBIDDEN`、`MODEL_BINDING_COMMIT_FAILED`；`ModelBindingService` 另有 `MODEL_BINDING_PERSIST_FAILED`。Driver 对外保持 `CLAUDE_MODEL_BINDING_FAILED` / `OPENCODE_MODEL_BINDING_FAILED`，`details.causeCode` 保留共享码，`cause` 保留原始错误（脱敏）。

`reasoningEffort` 只有在 Model Adapter 已验证映射时才能接受；未验证前能力必须声明为 `false` 并显式拒绝，不得丢弃 effort 或静默使用默认值。1.4 起 OpenCode `low/high/max` → `model.variants[id]`（`openai-compatible` 用 `settings.reasoningEffort`，`anthropic-compatible` 用 `settings.effort`）已实测并开放（`capabilities.models.effort: true`）；1.5.2 起按模型 `metadata.reasoningEfforts` 声明的 effort 生成 variants（排除 `off`；无 metadata 时回退 `low/high/max`），未声明值在 adapter 预检以 `CHECK_REASONING_EFFORT` fail-closed。Claude 映射不变（`off → thinking.disabled`，`low/medium/high/xhigh/max`）。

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
| T3 | `model.select/current` | select 只追加 `model/selection` 不触发请求；同进程与 live/初始 Binding 相同为 no-op；非法输入拒绝；`current()` = 本进程 live selection → 最新成功 Binding；恢复时忽略历史未提交/失败 selection；`options` 为只读实时 Proxy（当前选择 + Binding `maxTokens`） |
| T4 | 下一 turn 切换 | select 后当前 turn 不受影响；下一 turn `prepareTurn` 捕获新选择；成功路径 Binding 为 `switched` 且 mock 模型请求使用新路由 |
| T5 | 失败 fail-closed | 不兼容/无凭证/无效配置：不写 Binding、旧 Runtime/Binding 保持不变、不发错误模型请求、错误可观测；Driver 保留 `details.causeCode = MODEL_*` |
| T6 | 恢复语义（1.4 替代“默认模型跟随”） | 仅最近一次成功提交 Binding 跨重启生效；未提交/失败选择不重试；同进程失败后仍可重试；DSH 默认配置不可用/已切换为其它模型时，历史会话仍按 Binding 恢复；无 Binding 的旧会话才首次解析当前配置 |
| T7 | inbox 与取消 | 命令 API、重复 id/越界拒绝、与官方 inbox 投影一致、跨重启队列恢复；inserted/claimed/discarded 事件；followup/steer/inject/send 矩阵；cancel 默认清空且 keepInbox 保留；idle cancel 不清活动/不武装；whenIdle 收敛 |
| T8 | maintenance | 仅 idle 可同步认领；忙时同步抛 `AGENT_BUSY`；cancel 中止一次且不武装后续；dispose 中止；期间 status 保持 idle；whenIdle 跟踪；结果/拒绝原样返回 |
| T9 | 生命周期清理 | create/resume/createFromData 失败关闭 SessionData；dispose 后无子进程/临时目录/活动 handle 泄漏；GC 只清理带标记、过期且 owner 已退出的目录；受控清理仅在 DSH Session 不存在且无 live handle 时生效 |
| T10 | 路由边界 | 空白会话 rebind 允许；非空白跨 Driver 锁定/fail-closed；模型切换不改变 Driver；跨 Driver Model Binding 拒绝 |
| T11 | 新会话选择与失败提示（O11） | pi-ai per-model endpoint 可解析时 OpenCode 可选并完成 mock turn（含 reasoningEffort）；Claude 不兼容 OpenAI 协议时 fail-closed 且回滚 native 仍可发送；UI API `error.hint` / `details.hint` + 客户端可见可关闭 tip，不泄露 secret |
| T12 | 显式刷新 / OpenCode L2（O7/O9） | 同模型新 endpoint/参数经显式 refresh 下一 turn 生效，模型不同拒绝，失败不改 Binding，默认恢复冻结；OpenCode 原生工具/审批 callId 一致、`callIdCorrelation:true` 推导 L2；Host Tool 保持 `ocCallId:null` / `ocCallIdBinding:'unavailable'` |

---

## 11. 当前实现状态（`dsh-agent-runtime-dock@1.5.2`，2026-12-27）

### 11.1 已实现并验证

| 能力/接口 | 状态 | 证据/说明 |
|---|---|---|
| 标准基类 `StandardAgentDriver` / `StandardDriverRuntime` | 已实现 | `src/drivers/standard-driver.mjs`；manifest 校验与四方法 SPI 强制检查 |
| Claude/OpenCode 继承标准基类 | 已实现 | `ClaudeDriver`、`OpenCodeDriver` 继承 `StandardAgentDriver`；会话 Runtime 继承 `StandardDriverRuntime` |
| 官方 Agent 公开表面（O3） | 已实现 | `ExternalAgentFacade` + `ExternalDurableInbox`：`model`、只读实时 `options`、持久 `inbox`、`status`/`ctx`、事件、send/followup/steer/inject、`cancel`/`whenIdle`/`runMaintenance`、`dispose`、`wake()`；测试 `test/drivers/external-agent-facade*.test.mjs` |
| inbox / maintenance / live options | 已实现 | durable inbox 与宿主官方 `inbox` 投影一致、跨重启保留、`restoreInterrupted`；`AgentBusyError` / `AGENT_BUSY`；只读实时 `options` Proxy；Claude/OpenCode `lifecycle.maintenance: true` |
| 恢复语义与 Binding-first（O1/O2） | 已实现 | `ClaudeModelSelectionController` / `OpenCodeModelSelectionController`：`current()` = 本进程 live selection → 最新成功 Binding，恢复忽略历史未提交/失败选择；`ModelBindingService.resolveForSession` best-effort 当前配置、仅同模型身份 + `secretRef` 变化时刷新凭证引用、返回 `credentialRefresh`；`ignoredPendingSelection` 诊断；测试 `model-selection-controller.test.mjs`、`claude-model-recovery.test.mjs`、`opencode-model-recovery.test.mjs` |
| 共享模型切换事务（O4） | 已实现 | `src/management/model-switch.mjs`：`previewModelSwitch` / `resolveModelSwitchCredential` / `commitModelSwitch` / `summarizeModelBinding`；Claude/OpenCode 创建预检与切换统一委托；失败保留 `details.causeCode = MODEL_*`；测试 `test/management/model-switch.test.mjs` 与两 Driver 失败注入 |
| Claude 显式模型切换 | 已实现 | `ClaudeModelSelectionController` + `createModelLaunch()` + 共享协调器；fake SDK 测试覆盖下一 turn 生效/fail-closed/活动 turn 延后/多会话隔离/reattach |
| Claude `reasoningEffort` | 已实现 | 模型适配器有效映射（`off → thinking.disabled`，`low/medium/high/xhigh/max`）；`capabilities.models.effort: true` |
| OpenCode 嵌入式 SDK 宿主 | 已实现 | `@opencode/sdk@2.6.7` in-process；`OpenCodeSdkClient` / `OpenCodeSdkEventStream`；无独立 server 子进程/HTTP/SSE socket |
| OpenCode 显式模型切换 | 已实现 | `OpenCodeModelSelectionController` + `prepareTurn()` + `_switchModel()`：共享 preview/credential → 宿主准备（复用或重建）→ 提交 Binding → swap context/清理旧 host；mock LLM 覆盖下一 turn 生效/fail-closed/延后/隔离/dispose+restore；`capabilities.models.selection: true` |
| OpenCode `reasoningEffort`（O6） | 已实现 | 模型 `metadata.reasoningEfforts` 声明的 effort（缺省回退 `low/high/max`）→ `model.variants[id]`（`openai-compatible` 用 `settings.reasoningEffort`，`anthropic-compatible` 用 `settings.effort`）；create/switch/restore 均生效；非法值 `CHECK_REASONING_EFFORT` fail-closed；`capabilities.models.effort: true`；测试 `opencode-model-recovery.test.mjs`（O6）、`opencode-piai-e2e.test.mjs`（O11 `@medium`） |
| OpenCode 多模型复用（O5） | 已实现 | 创建宿主时 best-effort 从 DSH `llm.listModels(providerId)` 预置同路由模型目录（1.5s/64 上限）；同 provider/endpoint/`secretRef`/协议、secret 指纹、目标 model、variant allowlist、limit 均匹配时在当前宿主 `switchModel` → 提交 Binding → 更新投影/Link（不新建宿主/不复制 SQLite），否则安全重建；复用提交失败 best-effort 回滚原生模型。测试 `test/drivers/opencode-model-reuse.test.mjs`；`runtime.snapshot().hostCatalog` 提供非敏感目录摘要；见 `docs/1.4/spikes/opencode-multi-model.md`、`docs/1.4/acceptance-report.md` |
| OpenCode `callIdCorrelation` / L2（O9） | 已实现 | 原生工具/审批：`data.id` / `permission.asked.source.id` 与 DSH `tool/call.callId`、`tool/result.message.toolCallId`、assistant `tool-call.id`、`approval/asked.callId` 一致；Host Tool 保持 `ocCallId:null` / `ocCallIdBinding:'unavailable'` 与独立 `dshCallId`；`permissions.callIdCorrelation: true`、`compatLevel: L2`（由 `deriveCompatLevel` 推导） |
| 显式 Binding 刷新（O7） | 已实现（仅管理 API） | `manager.refreshSessionModelBinding`：同 provider/model 才允许，`bindingMode:'switched'` + `refreshReason:'explicit-config-refresh'`；Claude 下一 turn 采纳新配置；OpenCode 配置指纹变化时按 O5 复用或在需要时重建宿主；无 UI/HTTP 入口；默认恢复冻结 |
| 临时/状态目录 GC（O8） | 已实现 | `src/management/state-gc.mjs`：所有权标记（pid/createdAt/sessionIdDigest）+ TTL + owner 存活；启动 GC 清理 stale temp、`*.tmp-<pid>`、未被引用空 state 目录；受控 `cleanupSessionState`（DSH Session 不存在且无 live handle 才删，防路径穿越/符号链接，EBUSY 重试）；`plugin.mjs` 启动接线；测试 `test/management/state-gc.test.mjs` |
| 新会话选择与失败提示（O11） | 已实现 | `RuntimeModelResolver` 的 pi-ai per-model endpoint/protocol 解析（best-effort；`dsh-packages.mjs` helper）；OpenCode adapter 支持 `opencode-go` 与协议选择；UI API 生成中文 `hint`（`error.hint` / `details.hint`），客户端 Settings 与 Session chip 显示可见可关闭 `role=alert` tip；测试 `opencode-piai-e2e.test.mjs`、`model.test.mjs`、`ui-api.test.mjs`、`console-ui.test.mjs` |
| 诊断字段 | 已实现 | `runtime.snapshot()` 的 `ignoredPendingSelection` 与 OpenCode `hostCatalog`（providerId/providerKey/endpoint/secretRef/protocol/package/catalogModelIds/variantIds/models 的 modelId/variantIds/limit；不含 secret 值/指纹）；`resolveForSession` 的 `credentialRefresh`；Link `extra.modelBinding` / OpenCode snapshot 的安全 `configFingerprint`（`summarizeModelBinding`）；UI API 错误 `hint` / `details.hint` |
| 模型切换 mock 验证 | 已实现 | Claude 使用 fake SDK 的 `query()` 记录 `options.model`；OpenCode 使用真实嵌入式 SDK + 本地 mock LLM 记录 `requests[].model`/`reasoning_effort`，不发出真实 Provider 请求 |
| 嵌入式 OpenCode 恢复/重启 | 已实现 | `detach/resume`、`createFromData` restore、`dispose` 后 `dock.resume` 复用同一 native session；切换后的模型/variant 随 Binding 保留 |

### 11.2 尚未完成 / 已知限制

1. **非空白会话跨 Driver handoff**：未定义，保持 fail-closed。
2. **真实 Provider smoke**：无显式临时凭据，标记 **BLOCKED**，不伪造 PASS；O5/O6/O9 的请求体/事件证据来自本地 mock LLM / 本地 MCP，真实上游是否接受对应字段未做付费验证。
3. **O7 显式刷新**：仅 `manager.refreshSessionModelBinding` 管理 API，当前无 UI/HTTP 入口；默认创建/恢复不自动刷新。
4. **O5 多模型复用**：仅限同 provider/endpoint/凭证/package（协议）、secret 指纹与 limit 一致且目标 model/variant 已预置在当前宿主目录；跨 provider/未预置模型/协议或凭证变化仍重建宿主。目录依赖 DSH `llm.listModels`（1.5s/64 上限；不可用/超时则仅当前模型并回退重建）；多会话并发切换未额外压测。
5. **O6 effort**：OpenCode 开放模型 `metadata.reasoningEfforts` 声明的 effort（如 `low/medium/high`；无 metadata 回退已实测的 `low/high/max`）；`off` 或缺省目录之外的值 fail-closed；`medium` 已由本地 mock LLM 验证请求体，真实上游接受度未付费验证。
6. **OpenCode Host Tool callId**：MCP `tools/call` 无原生 callId，`dshCallId ↔ ocCallId` 仍不可关联（`ocCallId:null` / `ocCallIdBinding:'unavailable'`）；`callIdCorrelation:true` 仅限原生工具/原生审批。
7. **`wake()`**：按 DSH 0.4 `Agent.wake()` 契约实现（空队列/已 disposed no-op；维护或 aborted 活动 latch；空闲有 pending 时启动 driver）。
8. **O8 GC**：启动 GC 不会自动删除历史生产残留目录；受控 `cleanupSessionState` 尚未接入 DSH 会话删除事件（当前作为导出 API 显式使用）；`node:test` 下默认关闭启动 GC，需隔离 `gc.tempRoot` 显式启用；空 state 目录仅在不被 DSH Session/live handle 引用时删除。
9. **兼容等级**：Claude L2、OpenCode L2；未做 L3 认证（需 native 全量能力与 L3 一致性套件）。
10. **facade inbox 恢复语义**：steer/inject 的投递模式是进程内元数据；重启后恢复的 parked next-step 中，带客户端 `rpcId` 的用户 steer 会被取消（durable discarded，不唤醒、不注入后续 turn），其它系统/显式 inject 项在非自身 primary 的 turn 中仍按 inject 交付；同一进程内新的唤醒 turn 会先丢弃之前残留的 steer-mode next-step，防止旧任务在后续 turn 自动复活；next-step 就绪判断依赖 `runtime.snapshot()`：提供 `activeTurnId` 时须等于当前 turn（同时提供 `queryActive` 时须非 `false`），未提供这两个字段的 fake 视为就绪；最多等待 10s。

### 11.3 当前能力矩阵（1.5.2）

| 能力 | Claude | OpenCode |
|---|---|---|
| `manifest.compatLevel` | `L2` | `L2`（原生 `permissions.callIdCorrelation: true`；由 `deriveCompatLevel` 推导） |
| `session.create/resume/createFromData` | `true/true/true` | `true/true/true` |
| `events.persistedPluginRecords` / `nativeToolActivity` | `true/true` | `true/true` |
| `tools.hostBridge` / `nativeTools` / `parallelCalls` | `full/true/false` | `full/true/false` |
| `permissions.approval` / `callIdCorrelation` / `policyMapping` / `userQuestions` | `true/true/true/true` | `true/true/true/true`（callId 仅原生工具/审批；Host Tool `ocCallId:null`） |
| `models.selection` / `dynamicDirectory` / `effort` | `true/false/true` | `true/false/true`（effort 按模型声明值 → variant，缺省回退 `low/high/max`） |
| `lifecycle.steer` / `inject` / `maintenance` / `cancelOnDispose` | `true/true/true/true` | `true/true/true/true` |
| `interaction.steerModes` / `questionModes` | `current-turn` / `blocking` | `current-turn` / `blocking` |
| `transcript.alignment` / `independentRebuild` | `aligned/true` | `aligned/true` |
| `extension.hostToolBridge` / `hooks` / `mcpServers` / `plugins` | `full/partial/partial/partial` | `full/none/none/none` |
| `native.uiActivityProjection` | `true` | `true` |

### 11.4 1.5.x 增量

- Claude 模型适配器将 `opencode-go` 官方网关端点（`opencode.ai/inference/go/*`）映射到 OpenCode Go 的 Anthropic Messages 网关（`https://opencode.ai/inference/go/anthropic`），模型/参数/凭证引用与 Binding 快照仍来自 DSH；网关 env 使用 `ANTHROPIC_AUTH_TOKEN` 与 Go 模型别名。自定义非 Go endpoint 与其他 provider 仍 `CHECK_ENDPOINT` fail-closed（`test/drivers/claude-opencode-go-e2e.test.mjs`、`test/management/model.test.mjs`）。
- 1.5.1 起驱动切换不再整页重载：客户端仅在插件 rebind 触发的 Session 移除时保留 per-session projection store（特征检测 DSH 客户端 `sessions.manager.projectionStores` / `handleSessionRemoved`；0.4 改为 `discardRemovedProjections`，需实机回归），重建后既有 projection face 原地更新；内部结构不符时回退到整页重载 + `sessionStorage` 错误提示恢复。host 回滚错误保留 `details.sessionRecreated`（`test/client-icons.test.mjs`）。
- 1.5.1 起插件启动后约 800 ms 后台预热 `@opencode/sdk` 动态导入（仅模块；`node:test` 默认关闭，`openCode.prewarm` / `openCode.prewarmDelayMs` 可配置）；`loadOpenCodeSdk()` 失败可重试。隔离实测首次 `native → opencode` 2885 ms → 602 ms，热切换 246–290 ms。
- core 选择器图标：dsh=DeepSeek 蓝鲸 `#4D6BFE`、claude=`#D97757`、opencode=`currentColor`；`client.js` 内联，无运行时网络。
- 1.5.2：Claude 非终止 result（`task-notification`、成功且 `queued_turn_count > 0`）不关闭 turn/query，保留为 `driver.raw`；同一 `message.id` 的流式 `assistant` 事件归并为一个 step/消息（`test/drivers/claude-nonterminal-results.test.mjs`、`claude-tool-display.test.mjs`）。OpenCode 最近检测 5 分钟复用（配置/可执行文件变化失效）、空白会话 rebind 延迟 Host Tool Bridge 启动并在首个 `send()` 等待、客户端首次 `/state` 后台预热检测、启动 GC 仅扫描 `dsh-runtime-launch-*`（`test/management/runtime-detection-cache.test.mjs`、`test/drivers/opencode-piai-e2e.test.mjs`、`test/management/state-gc.test.mjs`）。

---

## 12. 变更与同步规则

1. **契约版本**：`CONTRACT_VERSION` 遵循 SemVer；新增向后兼容字段/能力为 minor，破坏性变更为 major；`manifest.contractVersion` 必须包含宿主当前契约范围。
2. **能力诚实**：新增能力必须同步实现、测试与能力矩阵；未实现前保持 `false` 或省略可选字段。
3. **事件同步**：事件类型、payload 必填字段、投影规则或 plugin 记录变化时，必须同步更新 `docs/protocol/agent-event-mapping.md`、`src/protocol.mjs` 与对应 adapter 测试。
4. **接口同步**：SPI、Facade 表面或模型事务变化时，必须同步更新本文件、`docs/10-standard-agent-driver-interface.md` 与 `docs/schemas/agent-driver.d.ts`（如类型有变化）。
5. **实现参考**：
   - `src/drivers/standard-driver.mjs`
   - `src/dock.mjs`、`src/link.mjs`、`src/protocol.mjs`
   - `src/runtime/external-agent-facade.mjs`、`src/runtime/durable-inbox.mjs`
   - `src/drivers/claude/{driver,session,model-selection,model-binding,event-adapter,capabilities}.mjs`
   - `src/drivers/opencode/{driver,model-selection,sdk-client,event-adapter,capabilities}.mjs`
   - `src/management/model-binding.mjs`、`model-switch.mjs`、`model-resolver.mjs`、`model-adapters.mjs`、`state-gc.mjs`
   - `src/dsh-packages.mjs`、`src/plugin.mjs`
   - `docs/1.4/acceptance-report.md`、`docs/1.4/spikes/*.md`
