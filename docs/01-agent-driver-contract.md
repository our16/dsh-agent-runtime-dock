# 01 · 统一 Agent Driver Contract 与协议设计

> **状态**：设计规范（v0.1 草案），目标宿主 **DSH 0.4.0-rc.1**（0.3 不再兼容）。
> **配套类型**：`docs/schemas/agent-driver.d.ts`、`docs/schemas/agent-events.d.ts`（纯设计类型，非生产代码）。
> **级别说明**：L1 Driver Protocol Compatible → L2 Host Capability Compatible → L3 Native Runtime Compatible，且 **L1 ⊂ L2 ⊂ L3**；L0（模型适配层）不是 Driver 兼容等级。验收标准见 `00-joint-audit-report.md` §8。

---

## 1. 设计原则与非目标

### 1.1 原则

1. **Dock 是唯一工厂与调度者**：`ctx.agents.setFactory()` 的持有者只能是 Dock 层（旧 `dsh-loop-dock` 或其 0.3 后继/新插件）；Driver 不碰单槽。
2. **一个 Session 一个 Loop 控制者**：外部 Driver 会话中，官方 `ctx.llm.stream` / AgentLoop 不驱动该会话；Native Driver 会话中，不调用任何外部 Runtime。
3. **DSH 拥有外层身份与观察面，Runtime 拥有原生执行会话**：外层 SessionId、日志顺序、投影、UI 由 DSH 所有；原生会话 id/transcript/执行循环由 Runtime 所有；两者通过持久化 Link 关联并保留原始信息。
4. **不重复造轮子**：宿主已有能力一律复用（工具管线、审批、提问、附件、标题、模型选择、Workspace、预设、持久化、投影）；Driver 只做适配。
5. **不为统一牺牲能力**：relay 已验证的 Claude 能力（原生会话恢复、会话导入、本地插件、MCP 工具桥、脱敏、模型选择、活动视图）必须可迁移并在 L3 中回归通过。
6. **显式能力声明与可验证等级**：`manifest.capabilities` 是唯一事实来源；Dock 可拒绝“声明高于实现”的注册。
7. **向后兼容优先**：未知原生事件一律可无损保留（`native.raw` / `driver.raw`）；外部扩展只写 `plugin:` + `ignorable:true` 记录。

### 1.2 非目标（MVP 范围外）

- 热迁移正在运行的 Session 从 Driver A 到 Driver B。
- 在 Driver 内部重新实现 DSH 的工具审批/提问 UI。
- 让外部 Runtime 通过 subprocess 终端输出冒充 Agent Core（禁止项）。
- 直接修改 0.3 官方包或 `KNOWN_SESSION_EVENT_TYPES`。

---

## 2. 角色与所有权

| 角色 | 责任 | 不负责 |
|---|---|---|
| **DSH Host** | Session store、投影、AgentRegistry、Tool 管线、Approval/UserQuestions、LLM、SystemPrompt、Workspace、Title、Remote/Client | 外部 Runtime 内部执行 |
| **Dock（新插件核心）** | DriverRegistry、Driver 选择/绑定、唯一 AgentFactory、Agent Scaffold（DSH `Agent` 面）、Canonical Event Bus → DSH 事件/投影、Host Tool Bridge、权限策略合成、生命周期 | 某个 Runtime 的具体协议 |
| **Driver** | `createAgent/resume/createFromData` 的 Driver 侧实现；原生会话生命周期；原生事件 → canonical 事件；配置/权限/模型透传；能力声明 | 直接 `ctx.agents.setFactory`、直接写未知 Session 事件、直接执行 Host 工具 |
| **Native Runtime**（Claude Code / OpenCode / Pi） | 原生会话存储、原生 LLM 循环、原生工具、原生配置/插件/hooks、原生权限模式 | DSH 外层元数据 |
| **Host Tool Bridge（Dock 内）** | 工具快照、Runtime 回调 → `ctx.tools.execute`、结果投影回 Runtime、取消传播 | 工具实现本身 |

### 2.1 0.3 落点选择（必须实验验证）

| 方案 | 描述 | 优点 | 缺点 / 风险 | 结论 |
|---|---|---|---|---|
| A. 官方 loop + `LlmAdapter`（relay 现状） | 不接管工厂，拦截 `llm/stream` | 迁移最小、官方 loop 全权负责工具/审批 | 属于 L0；外部 SDK 内部循环与 DSH loop 形成双环；无法满足 L2/L3；原生 Session 所有权不成立 | 仅作过渡/降级（L0），不作为目标 |
| B. 禁用官方 `agent-loop` 行 + 新 Dock 自带 native Driver 实现 | 复制/重写 0.3 loop 能力 | 完全掌控 | 工作量大、追踪官方 0.3.x 升级痛苦；`ReactLoopAgent` 未导出 | 不推荐作为首选 |
| C. 禁用官方 `agent-loop` 行 + **捕获/代理官方 AgentLoop factory** | Dock 用 facade context 构造官方 `AgentLoop`，截获其 `factory` 供 Native Driver 使用，并处理其 `agents.enter/announce` 等调用到宿主 registry | 复用官方 native loop、行为一致、升级只需跟版本 | 依赖 Cordis 服务解析与私有方法运行时行为，**未验证**；需防双重 `setFactory`/服务泄漏 | **推荐先做 M0/M1 spike 验证** |
| D. 保留官方 `agent-loop` 行 + 不改工厂 | 只做 L0 插件 | 零侵入 | 无法实现每 Session 多 Driver 的完整工厂路由 | 仅降级方案 |

> 新插件 M0 先交付纯协议/注册表；M1 的第一件事是验证方案 C（若失败，回退方案 B，并把 Native Driver 范围限定为“仅 DSH 兼容子集”或采用 D）。详见 `02-migration-and-roadmap.md`。

---

## 3. 统一 Driver 接口

完整类型定义见 `docs/schemas/agent-driver.d.ts`。要点：

```ts
export interface AgentDriver {
  readonly manifest: DriverManifest;
  /** 可选：Dock 装载时握手/初始化（列表模型、探测 Runtime 版本）。 */
  initialize?(host: DriverHost): Promise<void>;
  createAgent(ownerCtx: Context, options: DriverCreateOptions): Promise<DriverAgentHandle>;
  resume(ownerCtx: Context, options: DriverResumeOptions): Promise<DriverAgentHandle>;
  createFromData(ownerCtx: Context, data: SessionData, options: DriverCreateFromDataOptions): Promise<DriverAgentHandle>;
  dispose(): Promise<void>;
}
```

### 3.1 DriverManifest

```ts
export interface DriverManifest {
  readonly id: string;                 // /^[a-z0-9][a-z0-9._-]*$/，全局唯一
  readonly displayName: string;
  readonly version: string;            // driver 包版本（semver）
  readonly contractVersion: string;    // 兼容的 contract 范围，如 "^0.1.0"
  readonly runtime?: { readonly kind: string; readonly minVersion?: string; readonly testedVersions?: readonly string[] };
  readonly compatLevel: 'L1' | 'L2' | 'L3'; // 声明值；Dock 按 capabilities 校验
  readonly capabilities: DriverCapabilities;
  readonly permissions?: readonly DriverHostPermission[]; // 如 'session.append','session.pluginRecord','tools.execute','approval.request','web.register','attachments.read'
}
```

### 3.2 DriverCapabilities（能力声明）

| 分组 | 字段 | 说明 |
|---|---|---|
| session | `create`、`resume`、`createFromData`、`importNative`、`forkNative: 'native'\|'seed'\|'unsupported'`、`listNative`、`deleteNative` | `createFromData` 对 L1 必须为 `true` |
| events | `canonical: true`、`persistedPluginRecords: boolean`、`nativeToolActivity: boolean` | 事件能力 |
| tools | `hostBridge: 'none'\|'declared'\|'full'`、`nativeTools: boolean`、`parallelCalls: boolean`、`additionalContexts: boolean` | `full` 是 L2 必要条件 |
| permissions | `approval: boolean`、`callIdCorrelation: boolean`、`policyMapping: boolean`、`userQuestions: boolean` | `approval` + `callIdCorrelation` 是 L2 必要条件 |
| input | `text`、`images: boolean`、`attachments: boolean`、`mediaTypes?: string[]` | 不支持时必须显式 `false`，遇不支持的输入应报错而非静默丢弃 |
| models | `selection: boolean`、`dynamicDirectory: boolean`、`effort?: boolean` | 模型/推理强度 |
| lifecycle | `interrupt: boolean`、`steer: boolean`、`followupQueue: boolean`、`maintenance: boolean`、`cancelOnDispose: boolean` | |
| native | `configSources: boolean`、`plugins: boolean`、`hooks: boolean`、`mcpServers: boolean`、`redaction: boolean`、`uiActivityProjection: boolean` | L3 原生能力声明 |

**等级推导（Dock 侧校验）**：

```
L1 := capabilities.session.{create,resume,createFromData} && events.canonical
L2 := L1 && tools.hostBridge === 'full' && permissions.approval && permissions.callIdCorrelation && permissions.userQuestions
L3 := L2 && native.*（按 Runtime 的参考清单要求） && 通过 L3 一致性用例
```

Driver 声明的 `compatLevel` 高于推导值时，Dock 在注册阶段告警或拒绝（配置可切换）。

### 3.3 Driver 入参与出参

- `DriverCreateOptions`（Dock 构造，Driver 只消费 Driver 相关字段）：
  ```ts
  {
    sessionId: SessionId;               // DSH 外层身份
    cwd: string;
    agentPreset?: string;
    driverConfig: unknown;              // 来自 Dock 配置/预设的 driver 专属配置
    signal?: AbortSignal;
    meta?: { parentSession?: SessionId; isSeeded?: boolean; origin?: SessionOrigin; delegationDepth?: number };
  }
  ```
- `DriverResumeOptions`：`{ sessionId, link: DriverSessionLink, agentPreset?, driverConfig, signal? }`。`link` 由 Dock 从持久化读取并校验 `driverId` 一致；不一致直接拒绝（`DRIVER_SWITCH_FORBIDDEN`）。
- `DriverCreateFromDataOptions`：`{ mode: 'create' | 'restore', agentPreset?, driverConfig?, signal? }`。
- `DriverAgentHandle`：
  ```ts
  {
    agent: Agent;                        // Dock Scaffold 生成的 DSH Agent（或 Driver 实现同一接口）
    link: DriverSessionLink;             // 由 Dock 持久化
    dispose(): Promise<void>;
    runtime: DriverSessionRuntime;       // Driver 暴露的会话控制面
  }
  ```
- `DriverSessionRuntime`（Driver 必须实现）：
  ```ts
  interface DriverSessionRuntime {
    send(input: DriverTurnInput): Promise<void>;       // 新 turn；Driver 内部驱动原生 Runtime
    steer?(input: DriverTurnInput): Promise<void>;     // 中途引导（不支持则 scaffold 排队为 next-turn）
    interrupt(reason: DriverInterruptReason): Promise<void>;
    resolvePermission?(requestId: string, decision: DriverPermissionDecision): Promise<void>;
    resolveQuestion?(requestId: string, answer: DriverQuestionAnswer): Promise<void>;
    snapshot?(): Promise<DriverSessionSnapshot>;       // 诊断/恢复索引
    dispose(): Promise<void>;
  }
  ```
  生命周期：Dock 的 Agent Scaffold 负责 `turn/start`、`step/start`、持久化 `user/message`、最终 `assistant/message`、`turn/end`、`agent/status`、`agent/inbox/spliced`；Driver 通过事件回调产出 canonical 事件（文本增量、工具活动、权限请求）。**Driver 不直接 `session.append` 除通过 Dock API 之外的任何事件。**

### 3.4 事件回调 API（Dock → Driver 注入）

Driver 在 `initialize(host)` 或会话创建时拿到：

```ts
interface DriverSessionBridge {
  readonly sessionId: SessionId;
  readonly link: DriverSessionLink;
  emit(event: DriverEventInput): void;              // canonical 事件（Dock 分配 eventId/seq/timestamp 如缺省）
  requestPermission(req: DriverPermissionRequest): Promise<DriverPermissionDecision>; // 内部会走 ctx.approval.request
  askUser(req: DriverQuestionRequest): Promise<DriverQuestionAnswer>;
  getHostTools(): HostToolDescriptor[];             // 当前 agent scope 的 Host 工具快照
  executeHostTool(call: HostToolCall): Promise<HostToolResult>;
  getPolicy(): EffectivePermissionPolicy;           // { approvalPolicy, sandbox, preset? }
  getModelSelection(): ModelSelection | null;
  appendPluginRecord?(type: `plugin:${string}`, data: unknown): void;
  log(level: DriverLogLevel, message: string, meta?: Record<string, unknown>): void;
}
```

> `appendPluginRecord` 在桥接层是可选能力：Dock 根据 0.3 合规性确认结果决定是否提供；Driver 必须能在其缺失时工作（降级为不持久化自定义活动，仅 live 投影）。

---

## 4. Session 模型与 Link 协议

### 4.1 身份层次

| 层 | 字段 | 所有者 | 说明 |
|---|---|---|---|
| DSH 外层身份 | `SessionId`、`SessionHeader`（cwd、createdAt、parentSession、isSeeded、origin、delegationDepth、agentPreset） | DSH Session Store | UI、Workspace、标题、投影、事件索引用它 |
| Driver 绑定 | `driverId`、`driverVersion`、`bindingMode: 'created' \| 'resumed' \| 'imported'` | Dock | 决定 resume 只能回到哪个 Driver |
| 原生会话 | `runtimeKind`、`nativeSessionId`、`nativeCwd`、`nativeFormatVersion`、`resumeToken` | Runtime | 原样保存，不重写、不推测 |
| 关联元数据 | `configFingerprint`、`createdAt`、`lastUsedAt`、`importState`、`nativeForkOf?`、`extra` | Dock（持久化） | 支持诊断、导入、迁移 |

### 4.2 `DriverSessionLink` 持久化

```ts
interface DriverSessionLink {
  readonly version: 1;
  readonly dshSessionId: SessionId;
  readonly driverId: string;
  readonly runtimeKind: string;              // 'claude-code' | 'opencode' | 'pi' | 'dsh-native' | ...
  readonly nativeSessionId: string | null;   // 原生执行会话 id（native driver 可为 dshSessionId 或 null）
  readonly nativeCwd?: string;
  readonly nativeFormatVersion?: string;
  readonly resumeToken?: string;             // 若 Runtime 需要（不应含明文凭据）
  readonly bindingMode: 'created' | 'resumed' | 'imported';
  readonly configFingerprint: string;        // 影响恢复的配置摘要（model/cwd/settingSources 等）
  readonly importState?: 'reserved' | 'session-created' | 'hydrated' | 'attached' | 'committed';
  readonly nativeForkOf?: string;
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly extra?: Record<string, unknown>;  // 仅 JSON-safe，Runtime 原始关联信息
}
```

**持久化位置**：

1. **首选**：DSH Session 日志中的 `plugin:agent-driver/session-link` 可忽略记录（`appendPluginRecord`，若合规确认允许），随 Session fork/resume 保留；每次 link 变化写新记录（append-only），读取时取最后一条。
2. **索引/缓存**：Dock 可维护 `~/.dsh/agent-runtime-dock/links.json`（原子写、`0o600`）作为 DSH→原生 的加速索引，但**不是唯一事实来源**；缺失时可由 Session 日志重建。可一次性导入 relay 现有 `~/.relay/claude-dsh-links.json`（`{version:1,sessions:{...}}`，见 `claude-link-store.js`）。
3. 原生 id 找不到对应 DSH Session 时视为孤儿索引，不主动删除原生会话。

### 4.3 恢复矩阵

| 场景 | 行为 |
|---|---|
| 新建（`createAgent`） | Dock 生成/接收 `SessionId` → Driver 创建原生会话（或延迟到首条消息创建）→ 写 Link（可能在首条消息后补全 `nativeSessionId`）→ `session.started` |
| 恢复（`resume`） | 读取并修复 DSH 日志 → 取 Link → 校验 `driverId` 一致 → Driver 用 `nativeSessionId` 恢复原生会话 → 失败则保留原 Link 并向调用者抛 `DRIVER_RESUME_FAILED`（含原生错误信息） |
| 原生恢复缺失（如原生会话被删） | 不自动新建原生会话；返回结构化错误；由用户显式选择“以 DSH 记录继续（会丢失原生上下文）”或取消 |
| `createFromData(create)` | 以 SessionData 的 seed 创建新会话；`nativeSessionId` 为空或由 Driver 新建 |
| `createFromData(restore)` | **0.4 宿主入口已移除**：宿主恢复走 `ctx.agents.resume({ resumeSessionId })`；Dock/Driver 内部仍可保留 createFromData 的 restore 能力供同进程恢复/测试使用，Native Driver 对直接 restore fail-closed |
| 导入（import） | scan → 构建 projection/seed → 创建 DSH Session（`createFromData` 或 `agents.create({seed})`）→ 写 Link（`bindingMode:'imported'`，`importState` 推进）→ attach workspace → 写标题/投影缓存 → 可立即继续或 resume |
| Fork | 原生支持则 `forkNative:'native'`（记录 `nativeForkOf`）；否则 `seed`（DSH 继承前缀，Driver 新建原生会话并声明 `nativeForkOf` 不适用）；不支持则拒绝 fork 并提示 |
| 切换 Driver | 仅限 blank（无 turn）DSH Session；已运行/已绑定会话拒绝（`DRIVER_SWITCH_FORBIDDEN`） |

### 4.4 导入协议（沿用 relay 的阶段模型，适配 0.3）

relay 的 `IMPORT_STATES = ['reserved','session-created','hydrated','attached','committed']`（`claude-adapter.js:11`）是良好基础，抽象为通用导入状态机：

```
scan(runtime sessions) → reserve(link + dshSessionId) → create DSH Session(seed)
  → hydrate(title, projection cache, workspace attach) → commit(importState='committed')
  → 失败可按状态回滚（保留原生会话不变；释放未提交的 DSH 侧资源）
```

0.3 适配注意：`ctx.agents.create({seed, agentOptions, meta:{cwd, agentPreset}})` 不允许 `meta.createdAt`；导入时间应通过 seed 事件/`request/header` 或 0.3 允许的持久化路径表达；`sessionPersistence.list()` 元素为 snapshot，需读 `snapshot.header.id`。

---

## 5. 统一事件语义

### 5.1 信封

```ts
interface CanonicalEventEnvelope<T extends CanonicalEventType = CanonicalEventType> {
  readonly version: 1;
  readonly eventId: string;               // Dock 分配（UUID/ULID），全局唯一
  readonly sessionId: SessionId;          // DSH 外层 SessionId
  readonly driverId: string;
  readonly nativeSessionId: string | null;
  readonly turnId?: string;               // 外层 turn 标识（如 "t-3" 或 DSH turn 序号字符串）
  readonly step?: number;
  readonly seq: number;                   // 每 session 单调递增，Dock 分配
  readonly timestamp: number;             // epoch ms（Dock 缺省填 now）
  readonly type: T;
  readonly payload: CanonicalEventPayloadMap[T];
  readonly native?: {                     // 原始事件引用（可追溯到 Runtime）
    readonly runtime: string;
    readonly type: string;
    readonly id?: string;
    readonly raw?: unknown;               // 保留原始载荷（大小上限可配置；大对象存引用/截断标记）
  };
}
```

**不变量**：

- `eventId` 唯一；`seq` 单调递增（跨重启从持久化尾部继续）。
- `sessionId` 必须等于 Agent 的 DSH Session；`driverId` 必须等于 Link 的 driver；`nativeSessionId` 与 Link 一致（link 尚未建立时可先为 null，建立后回填事件字段不追溯改写历史事件）。
- `timestamp` 为宿主时钟，原生事件时间保存于 `native.raw`/`payload.nativeTime`。
- 同一原生事件被重复投递时，Dock 按 `(driverId, native.type, native.id)` 或 `eventId` 去重。

### 5.2 语义事件集合（v1）

| 类别 | 事件 | 关键 payload | 落盘 |
|---|---|---|---|
| session | `session.started` / `session.resumed` / `session.disposed` / `session.error` | `cwd?`、`link`、`reason?`、`error?` | 对应 DSH `session/created`、恢复标记、日志关闭；不额外落盘 |
| agent | `agent.started`、`agent.status.changed`、`agent.idle`、`agent.error` | `status`、`error?` | live；`agent/created`、`agent/status`、`agent/disposed` 由 Dock 发出 |
| turn | `turn.started`、`step.started`、`turn.completed`、`step.completed` | `turn`、`step`、`reason?: TurnEndReason` | 映射 DSH `turn/start|end`、`step/start|end` |
| message | `user.message`、`agent.message.delta`、`agent.message.completed`、`agent.reasoning.delta`、`agent.reasoning.completed` | `content`、`delta`、`itemId`、`messageId?` | `user/message`、`assistant/message`；delta 仅 live（或 `assistant/attempt` 内嵌流，二选一避免重复） |
| tool | `tool.started`、`tool.arguments.delta`、`tool.completed`、`tool.failed`、`tool.cancelled` | `origin:'host'\|'native'`、`callId`、`toolName`、`arguments?`、`result?`、`error?` | Host 工具：由 `ctx.tools.execute(log)` 写 `tool/call`+`tool/result`；原生工具：canonical + 插件记录/投影 |
| approval | `tool.approval.required`、`tool.approval.resolved` | `requestId`、`callId?`、`toolName`、`origin`、`outcome?` | `approval/asked`、`approval/decided` 由 `ctx.approval.request` 写；canonical 同步 live |
| question | `user.question.required`、`user.question.answered` | `requestId`、`questions`、`answers?` | 由 `ctx.userQuestions` 审计；canonical live |
| passthrough | `driver.raw` | `nativeType`、`native` | 不落盘（或仅诊断记录）；保证未知事件不丢失 |

### 5.3 与 DSH 已知事件的映射

| Canonical | DSH 落盘 / 通知 | 备注 |
|---|---|---|
| `session.started` | `SessionStore` 发布 + `agent/created` | Dock 负责进入/公告顺序 |
| `turn.started` | `session.append('turn/start', {turn})` | 外部 Driver 的 turn 由 Scaffold 打开；审批要求 turn 打开 |
| `user.message` | `session.append('user/message', freezeMessage(...))` | 入收件箱时写 `agent/inbox/spliced`（Dock 实现 `Inbox`） |
| `agent.message.completed` | `session.append('assistant/message', ...)`（带 `surfaceOp` 规则按 0.3 要求） | `assistant/message` 的字段（id/role/content/source/model 等）以 0.3 `dsh-llm`/session 类型为准；实现以官方 loop 为参考 |
| `agent.reasoning.*` | 内嵌于 `assistant/message` 内容块或 `assistant/attempt` 流 | 与 DSH 现有投影兼容 |
| `turn.completed` | `session.append('turn/end', {turn, reason})` | `reason` 用 0.3 `TurnEndReason`（completed/aborted/blocked/error/max-tokens/interrupted/forked） |
| Host `tool.started/completed` | **不直接写**，由 `ctx.tools.execute({agent, log:{turn,step}})` 的 `BatchSettlement` 写 `tool/call` + `tool/result` | 避免重复/绕过管线 |
| native `tool.*` | 不写 `tool/call`；写 `plugin:agent-driver/tool-activity`（若可用）或仅 live 投影 | UI 展示用投影（参考 relay `ClaudeActivityView`） |
| 原生 activity/导入扩展 | `plugin:agent-driver/*` + `ignorable:true`；`sessionProjections.register` 读取 | 不修改 `KNOWN_SESSION_EVENT_TYPES` |
| `driver.raw` | 不落盘；调试计数器/日志 | 保留 `native.raw` 以便排障 |

### 5.4 原始 runtime 事件映射示例（Claude Code，来自 relay 现状）

| relay 现状（Claude SDK 归一化） | 新 canonical 事件 | 备注 |
|---|---|---|
| `stream_event: content_block_delta(text_delta)` → `item/agentMessage/delta` | `agent.message.delta` | `itemId` 保留；完成后 `agent.message.completed` |
| `thinking_delta` → `item/reasoning/summaryTextDelta` | `agent.reasoning.delta` | |
| `assistant.content.tool_use` → `item/started {type:'toolUse'}` | `tool.started`（`origin:'native'` 或 `'host'` 视工具名判定） | Host 工具（`mcp__dsh__*`）实际由 Bridge 结果为准；原生工具带原生 name |
| `user.content.tool_result` → `item/completed {type:'toolUse',status}` | `tool.completed` / `tool.failed` | 图片等结构化输出保留（relay 的 `structuredImagesFrom` 逻辑可复用） |
| `permission_denied` → `item/completed status:'failed'` | `tool.failed` + `tool.approval.resolved(outcome:'rejected')` | |
| `turn/completed` activity | `turn.completed` + DSH `turn/end` | `status` → `TurnEndReason`：completed→completed；failed→error（`LlmFailure` 结构）；inProgress 不产生 |
| `canUseTool` → runtime request `tool/requestApproval` | `tool.approval.required` → `ctx.approval.request` → `tool.approval.resolved` | 需补 `callId`（Claude SDK 的 `options.toolUseID` 可作为 callId 线索） |
| `requestUserInput` | `user.question.required/answered` | 走 `ctx.userQuestions.ask` |
| `relay-claude/activity`（旧自定义持久化） | 拆分为 canonical + 投影/`plugin:agent-driver/activity` | 0.3 合规化 |

> 说明：relay 的 `ClaudeDshAdapter.stream()` 在 0.3 中不应继续作为主路径；其中 `normalizeSdkMessage`、`projectActivity`、`structuredImagesFrom`、`redactStructuredOutput` 等纯逻辑可在新 Claude Driver 中复用（见 02 文档模块迁移表）。

---

## 6. 工具协议：Host Tool Bridge

### 6.1 暴露给 Runtime 的描述符

```ts
interface HostToolDescriptor {
  name: string;                 // 宿主工具名（原始名或命名空间化别名，见下）
  qualifiedName: string;        // Runtime 侧名称：如 Claude mcp__dsh__<name>、OpenCode dsh_<name>
  description: string;
  parameters: JsonSchema;       // 0.3 ToolDefinition 的模型参数 JSON Schema
  output?: JsonSchema;          // 可选：来自 ToolDefinition.output 的规范输出 schema
  annotations?: { readOnly?: boolean; parallelSafe?: boolean };
}
```

- 快照来源：`ctx.tools.getAll(scope)`（scope = 当前 Agent 的 scope key；0.3 `tools.getAll(scope?: ScopeKey)`），拒绝使用无 scope 全集。
- 快照时机：会话开始、每个 Driver turn 开始前、收到 `tools/change`/preset 变更通知时；快照不可变并带 revision；Bridge 执行时若 call 的 `name` 不在快照中则按当前 `ctx.tools.get(name, scope)` 复核，仍无则返回 `UNKNOWN_TOOL` 错误结果（对齐 0.3 `UNKNOWN_TOOL` 语义）。
- 命名空间：Host 工具统一加前缀避免与 Runtime 原生工具冲突（Claude 用 MCP server `dsh`，0.3 relay 已验证 `mcp__dsh__*` 可行）。

### 6.2 执行协议

```ts
interface HostToolCall {
  callId: ToolCallId;           // Runtime 提供；Claude: toolUseID / extra.toolUseID
  name: string;                 // 已映射为宿主工具名
  arguments: unknown;           // 结构化参数（Claude AJV/zod 对象；宿主要求 JSON 字符串时序列化）
  signal: AbortSignal;
  turn: number;
  step: number;
}

interface HostToolResult {
  callId: ToolCallId;
  isError: boolean;
  content: ContentBlock[];      // 映射到 Runtime 结果格式（text/image 等）
  structured?: JsonValue;       // 可选规范输出（ToolExecutionSuccess.value）
  additionalContexts?: UserMessage[];
  concluded?: boolean;
}
```

执行步骤（Dock 内唯一实现）：

1. 校验 call 与快照；构造 `ToolCallBlock`：`{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }`（0.3 `ToolCallBlock.arguments` 是原始 JSON 字符串，`dsh-llm/src/types.ts:112-119`）。
2. 调 `ctx.tools.execute({ calls: [callBlock], signal, agent, log: { turn, step } })`（`dsh-tools/src/registry.ts:52-85`）。如需同批并发，可合并 `calls` 并保证 `ToolBatchResult.results` 按模型顺序匹配。
3. 读取 `ToolBatchResult`：`results[i].result` 为 `ToolExecutionSuccess`（`isError:false, value, content, additionalContexts?, concludesTurn?`）或失败（`isError:true, content, error`）。规范化成 `HostToolResult` 返回 Runtime。
4. 捕获 `ToolBatchExecutionError`（失败批次只提交 partial results），把 partial 与错误一并返回/抛出，不悬挂回调。
5. `signal` 中止：透传给工具；工具结果以规范 aborted 内容返回；Runtime 侧中断正在等待的 Bridge 调用。
6. 不重复写 `tool/call`/`tool/result`：`BatchSettlement` 在 `input.log` 存在时已写入；若因故未写（如 `log` 缺失则禁止发起）。

### 6.3 原生工具与事件

- Runtime 自己执行的原生工具（Claude `Bash/Read/Edit/Glob/Grep/...`、OpenCode 内置工具、Pi 工具）：
  - `origin:'native'`；`tool.started/completed/failed` 走 canonical；`callId` 使用 Runtime 原生 tool_use id。
  - 不写 `tool/call`/`tool/result`（语义上不是 Host 工具管线调用）。
  - 需要审批时（策略要求）Driver 必须回调 `bridge.requestPermission()`（见 §7），不得仅依赖 Runtime 自己的交互式提示；如果 Runtime 的权限模式是 `bypass`/`never`，Dock 应拒绝把该策略下发到需要审批的原生工具（fail-closed）。
- `Glob/Grep` 之类在 relay 中通过 `allowedTools` 放行的原生工具：新 Driver 需按能力声明记录“原生只读工具”；它们仍产生 native 事件，`ctx.tools` 里的同名 Host 工具（若有）走 `mcp__dsh__*` 别名，不混淆。

---

## 7. 权限、审批与用户提问协议

### 7.1 策略合成（Dock）

读取 Session 的 0.3 已知事件（最新值优先）：

| 事件 | 来源包 | 取值 |
|---|---|---|
| `permission/preset` | `dsh-permission-presets` | 预置名（映射到 sandbox+approval 组合） |
| `sandbox/mode` | `dsh-sandbox-policy` | `SANDBOX_MODES`（如 `read-only`、`workspace-write` 等，具体集合以 0.3 常量为准） |
| `approval/policy` | `dsh-user-approval` | `'ask' \| 'never'` |

合成结果 `EffectivePermissionPolicy`：`{ approvalPolicy, sandbox, preset? }`，并通过 `bridge.getPolicy()` 提供给 Driver。Driver 必须将其映射到 Runtime 原生设置：

| 合成 | Claude（SDK `permissionMode`，参考 `sdkPermissionMode`） | 说明 |
|---|---|---|
| `approvalPolicy:'never'` | `'dontAsk'`（CLI 回退为 `--permission-mode plan`） | 不弹交互确认；未授权工具直接拒绝/按原生语义 |
| `sandbox:'read-only'` | `'plan'` 或原生只读等价 | 只读限制 |
| 其他/默认 | `'default'`（SDK） | 需要审批时由 `canUseTool` 回流到 DSH |

OpenCode / Pi 的等价设置（如 OpenCode 的 permission 配置/`permission.asked` 事件、Pi 的 tool approval/sandbox 配置）需在对应 Driver 落地时逐一核对版本 API，并在 `manifest.capabilities.permissions.policyMapping` 中声明可用性。

### 7.2 审批协议

```ts
interface DriverPermissionRequest {
  callId?: ToolCallId;      // 能关联到已展示的 tool call 时必须传
  toolName: string;
  origin: 'host' | 'native';
  reason?: string;
  input?: unknown;          // 仅用于展示/审计（避免重复记录大参数）
  signal?: AbortSignal;
  requestId?: string;       // Runtime 内部 id，用于 resolve
}
```

Dock 处理：

1. **必须处于打开的 turn**：`ctx.approval.request` 在 turn 外调用会抛错（`dsh-user-approval/src/index.ts:239-254`：`approval.request() outside an open turn`）。Scaffold 在收到 Runtime 的权限请求时确保当前 turn 已 `turn/start`（若尚未开启，先开启 turn 边界并由事件驱动，不允许“裸审批”）。
2. 调用 `ctx.approval.request({ agent, toolName, ...(callId ? { callId } : {}), ...(reason ? { reason } : {}), signal })`（0.3 `ApprovalRequest` 支持可选 `callId`、`reason`、`signal`，`dsh-user-approval/src/index.ts:129-144`）。
3. 返回 `ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`（`src/types.ts:32`）。仅 `allowed-once` 映射为允许；其余全部拒绝。Driver 侧 `DriverPermissionDecision = { action: 'allow-once' | 'deny'; message?; updatedInput? }`。
4. 若用户修改了输入（Claude `canUseTool` 支持 `updatedInput`）：Host 工具已按原始参数进入 `tools.execute` 的路径必须在审批**之前**完成（Host 工具审批由 0.3 工具管线的 `pre:tool` `ask` 决策触发，Dock 不重复审批）；因此 Bridge 侧只对 Runtime 原生工具做 `approval.request`，或对需要展示给用户确认的桥接调用提前审批。具体顺序：
   - **Host 工具**：`tools.execute` 管线内部的审批策略（`PreToolDecision` `ask` → `ApprovalService`）负责，Bridge 不再二次询问；`sdk-client.mjs` 中桥接工具不要设置 `canUseTool` 要求二次确认（Claude 的 MCP 工具权限由 `mcp__dsh__*` 的 allowedTools/permission 策略处理；未授权时 Bridge 返回拒绝结果）。
   - **原生工具**：Runtime 回调 `requestPermission` → Dock → `ApprovalService.request`（带 callId/toolName/reason）→ outcome 映射回 Runtime。
5. 审计：`approval/asked`、`approval/decided` 由 ApprovalService 写入；canonical 事件 `tool.approval.required/resolved` 同步 live 投影，便于 UI 关联。
6. 取消/超时：`signal` 中止 → outcome `cancelled` → Driver 拒绝/取消原生工具。

### 7.3 用户提问

- Driver 的 `askUser` → Dock → `ctx.userQuestions.ask({ agent, questions, signal? })`（0.3 `dsh-user-questions/src/index.ts:361`）。问题/答案结构需适配 0.3 `AskUserQuestionRequest/Answer`（Claude 侧可沿用 relay `normalizeQuestions` 的思路）。
- 与审批相同：需要打开 turn 时由 Scaffold 保证；取消映射为 `ASK_ABORTED`/拒绝响应；记录 canonical `user.question.*` 事件。

---

## 8. 生命周期与状态机

### 8.1 创建序列（Dock Scaffold 负责）

```
agents.create(options)
  → Dock 选 Driver（显式 session 路由 > binding/持久化 > 配置默认）
  → sessionHeader 校验（meta: cwd/parentSession/isSeeded/origin/delegationDepth/agentPreset；不含 createdAt）
  → 构造 SessionData / Session（0.3 SessionData open/create 语义；可复用官方 AgentLoop 的做法）
  → 发布 Session（session/created）
  → 构造 agentCtx（scope）+ 运行 setup；setup 可返回 commit；在发布前提交
  → Driver.createAgent(ownerCtx, {sessionId, cwd, agentPreset, driverConfig, signal})
      → Driver 建立原生会话/链接（可延迟到首条消息）；返回 runtime
  → 写 Link（plugin record）
  → agents.enter / announce（发出 agent/created）
  → 释放排队输入
  → resolve AgentHandle
```

失败回滚：setup 抛错/commit 抛错/Driver 创建失败 → 关闭原生资源（如已建）→ 清理 scope → 清理未发布 SessionData（保存已提交日志的规则沿用 0.3：已提交事件保留）→ 不公告 `agent/created`，成对处理已开始的 `session/created`。

### 8.2 Turn 序列

```
user 输入（agent.followup / send / steer）
  → Inbox 落盘（agent/inbox/spliced）并发射 agent/status running
  → Scaffold: turn/start {turn}
  → Driver.send({...messages, modelSelection, hostTools, policy})
      ├─ agent.message.delta / agent.reasoning.delta (live canonical → UI)
      ├─ Host tool: bridge.execute → ctx.tools.execute({agent, log:{turn, step}}) → tool/call+tool/result
      │   （若需审批，0.3 工具管线内部触发 ApprovalService；turn 已打开）
      ├─ Native tool: 权限请求 → ApprovalService（带 callId）；canonical tool.* 事件
      ├─ agent.message.completed → assistant/message
      └─ step 边界：step/start|end（按事件与工具调用驱动）
  → turn.completed(reason) → turn/end {turn, reason}
  → agent/status idle
```

- `message.delta` 与 `assistant/message`：完成后必须能由完成的规范事件重建消息（UI 不依赖 delta 持久化）。
- 步骤/多工具调用：Driver 必须报告工具调用所属 turn/step；Scaffold 按 tools 管线事件与 canonical 事件维护 step 序号；无工具的消息往返可为一个 step。
- `cancelled`：`agent.cancel(cause, {keepInbox})` → Driver.interrupt(reason) → 等待原生停止 → `turn/end {reason:{kind:'aborted', reason: cause}}` → `whenIdle` 收敛。
- `runMaintenance`（如 compaction/标题等）：Driver 若声明 `maintenance:true`，Dock 在 idle 状态通过官方语义运行；否则 Dock 拒绝并返回不支持错误（不得在外部 Runtime 活跃时插入维护动作）。

### 8.3 释放序列（对齐官方 teardown 顺序）

```
handle.dispose()
  → agent.cancel({kind:'disposed'})（若活跃）
  → 等待 Driver/Scaffold 的 whenIdle()
  → Driver.dispose() / runtime.dispose()（中断原生会话、取消待决请求、释放句柄）
  → agents 注销（发出 agent/disposed）
  → 释放 scope（agentCtx 的 effect 链）
  → SessionData.close() / session 从 store 移除
  → 清理 Link 的内存索引（持久化 Link 保留，供 resume）
```

- Driver 的 `dispose()` 不得删除原生会话（由用户显式删除会话时才可，且需 Driver 声明 `deleteNative:true`）。
- 崩溃隔离：单个 Runtime 断开/崩溃 → 该会话 `session.error` + `agent/status idle`；其他 Driver/Session 不受影响；可重试恢复（Driver.resume）。

### 8.4 错误模型

统一错误码（Dock/Dock 暴露给调用者与 UI）：

| 错误码 | 含义 |
|---|---|
| `DRIVER_UNKNOWN` / `DRIVER_MISSING` | 未注册/未找到 Driver |
| `DRIVER_INVALID` | manifest/接口/等级声明不一致 |
| `DRIVER_SWITCH_FORBIDDEN` | 已绑定会话尝试换 Driver |
| `DRIVER_LINK_MISSING` | 恢复时找不到 Link |
| `DRIVER_LINK_MISMATCH` | Link 的 driver/runtime 与当前选择不符 |
| `DRIVER_RESUME_FAILED` | 原生会话恢复失败（保留原 Link） |
| `DRIVER_CREATE_FAILED` | 创建失败（已回滚） |
| `DRIVER_TURN_FAILED` | 一轮执行失败（映射 `TurnEndReason.error` 的 `LlmFailure` 结构） |
| `DRIVER_INTERRUPT_FAILED` | 中断请求失败 |
| `DRIVER_CAPABILITY_UNSUPPORTED` | 调用了未声明能力（如图片输入、fork、维护任务） |
| `HOST_TOOL_UNKNOWN` / `HOST_TOOL_DENIED` / `HOST_TOOL_FAILED` | Bridge 错误 |
| `APPROVAL_OUTSIDE_TURN` | 审批请求时无打开的 turn（内部不变量违例，应视为 bug） |

---

## 9. 三套 Driver 方案

> 通用要求：三套 Driver 都必须满足 §3–§8 的契约；下列差异只说明各自的原生对接方式、映射与待验证点。凡写“需核实/待实测”的，都是尚未依据源码或实机确认的内容。

### 9.1 Claude Code Driver（从 `relay-dsh-plugin-claude` 抽取）

**定位**：第一个 L1→L3 Driver；`runtimeKind: 'claude-code'`。后端优先级：Claude Agent SDK（完整 L2/L3）；CLI 后端（`claude -p --output-format stream-json`）作为降级，能力声明较低（无图片、无 Host 工具桥、approval 仅 `--permission-mode`）。

**原生接口（relay 已验证，需按 0.3 SDK 版本复核）**：

| 能力 | relay 源码依据 | 新 Driver 处理 |
|---|---|---|
| 启动/会话 | `sdk-client.mjs:32-36` 动态 import `@anthropic-ai/claude-agent-sdk`，校验 `query()`；`createSession/resumeSession`（`:69-85`）；`sendMessage`（`:87-103`） | Driver 会话状态持有 `sessionId/created/cwd/config`；`resume` 使用 `{resume: id}`，新建用 `{sessionId: id}` |
| 模型/配置 | `queryOptions`（`:151-183`）：`model`、`effort`、`thinking:{type:'adaptive',display:'summarized'}`、`permissionMode`、`settingSources` 默认 `['user','project','local']`、`systemPrompt:{type:'preset',preset:'claude_code'}`、`plugins`、`pathToClaudeCodeExecutable` | 全部透传；`settingSources`/`systemPrompt`/`plugins` 是 L3 能力项 |
| 权限 | `canUseTool` → `requestPermission`（`:185-209`）→ canonical/old request → `ctx.approval.request`（`claude-tools.js:11-24`） | 传 `callId`（`options.toolUseID`）、`reason`、`signal`；映射 `updatedInput`；SDK `permissionMode` 由 Dock 合成策略映射（`:572-577`） |
| 用户提问 | `AskUserQuestion` → `tool/requestUserInput` → `ctx.userQuestions.ask` | 保留，适配 0.3 类型 |
| 消息/事件 | `consumeQuery`（`:211-234`）+ `normalizeSdkMessage`（`:411-494`）；`stream_event` 文本/思考 delta；assistant `tool_use` → item started；user `tool_result` → item completed（含图片提取 `structuredImagesFrom` 与 `redactStructuredImages`） | 产出 canonical 事件；原生工具走 `origin:'native'`；Host 工具结果以 `mcp__dsh__*` 路径为准 |
| Host 工具桥 | `dshMcpOptions`（`:357-380`）：`sdk.tool(...)` + `createSdkMcpServer({name:'dsh', alwaysLoad:true})` + `allowedTools: ['mcp__dsh__*']`；`dshToolResult`（`:399-409`）；`jsonSchemaShape`（`:382-397`） | 回调改为 Dock Bridge；`execute({name,arguments,callId,extra.signal})` 适配 `ToolBatchInput` |
| 原生会话发现/导入 | `listSessions/getSessionInfo/getSessionMessages`（`:42-67`）；`dsh-import-target.js` 的 projection/seed 构建（`:80+`） | 适配 0.3：`meta.createdAt` 移除、`list()` snapshot、seed 字段校验 |
| 安全/脱敏 | `sensitiveEnvironmentRedactions`（`:252-273`）+ `PostToolUse` hook 的 `sensitiveOutputHooks`（`:275-317`） | 保留；同时覆盖 canonical 事件/投影输出 |
| 图片输出 | `claude-image-output.js`（relay 已有） | 保留并映射到 attachments/内容块 |
| 会话链接 | `ClaudeLinkStore`（`claude-link-store.js`）；`ClaudeDshAdapter` `links` Map + `persistLink`（`claude-adapter.js:134-170`） | 迁移为 `DriverSessionLink`；一次性导入旧 JSON |
| 本地插件 | `normalizeClaudePlugins` + `plugins` 选项（`sdk-client.mjs:152,176`）；`claude-plugin-config.mjs` | L3 能力项 |

**待验证/待适配**：

- `@anthropic-ai/claude-agent-sdk@^0.3.241` 在 0.3 DSH 自带的 Node 24 下可加载；`query()` 选项字段（`resume`/`sessionId`/`canUseTool`/`permissionMode`/`thinking`/`plugins`/`hooks`）以实际安装版 SDK 类型为准。
- `permissionMode` 与 `thinking`/`effort` 等字段在不同 SDK 版本可能变化，Driver manifest 应记录 tested versions。
- 原生工具结果/状态与 DSH `assistant/message` 内容块结构对齐（tool_use/tool_result 是否进入 DSH surface 取决于语义：原生工具走投影，不进 `tool/call`）。
- CLI 后端：明确能力降级（L1 上限）；`--resume`/`--session-id` 会话续跑可用，但权限/工具桥不完整。

**Claude Driver 等级预估**：SDK 后端 L1（MVP 先打通）→ L2（Host Bridge/审批）→ L3（导入/插件/模型选择/活动投影/脱敏回归）。CLI 后端：L1。

### 9.2 OpenCode Driver

**定位**：`runtimeKind: 'opencode'`；外部 OpenCode 运行时拥有会话与工具循环；Dock 负责外层身份、事件、工具桥、审批。

**建议架构（待实机核实版本接口）**：

| 契约面 | 方案 | 待核实 |
|---|---|---|
| 启动与会话 | 通过 OpenCode 的本地 Server（如 `opencode serve`，HTTP + OpenAPI）或官方 SDK 客户端创建/恢复会话；DSH SessionId 与 OpenCode session id 写入 Link | OpenCode 版本、Server 端口/令牌/工作目录参数、SDK 包名与 API |
| 消息与事件 | 订阅 OpenCode 事件流（SSE/事件总线）：session 状态、message part 增量（text/reasoning/tool）、tool 状态变更 → canonical 事件 | 事件名与 payload 结构、增量是否可重放、事件中的 session/message id |
| Turn 控制 | 发送用户消息触发一轮；中断会话（abort）映射 `interrupt`；provider/model 选择透传 | 模型/agent 选择字段、abort 语义、并发限制 |
| 工具桥 | 把 Dock 的 Host 工具以 OpenCode 自定义工具/MCP 形式暴露（如本地 MCP server 指向 Dock 的桥接端点，或 OpenCode 自定义 tool 插件回调） | OpenCode 支持的自定义工具机制（MCP/插件/HTTP）、工具结果格式 |
| 原生工具事件 | OpenCode 内置工具（bash/read/edit/glob/grep 等）产生 `origin:'native'` canonical 事件；不写 DSH `tool/call` | tool part 的字段与状态机 |
| 权限/审批 | 订阅 OpenCode 权限请求事件（如 `permission.asked` 类）→ Dock `ctx.approval.request`（带 callId= 原生 tool call id）→ 回复权限决定；把 Dock 策略映射为 OpenCode 的 permission 配置（允许/询问/拒绝） | 事件名、回复端点/SDK 方法、权限粒度（按工具/路径/命令） |
| 用户提问 | OpenCode 若有 question/input 请求通道，映射 `ctx.userQuestions.ask`；无则声明 `userQuestions:false`（L2 未达） | 是否存在对应机制 |
| 会话恢复/导入 | 用 OpenCode 原生 session 存储/列表 API 做 `listNative/importNative/resume`；投影到 DSH seed（L2/L3 项） | session 存储位置/格式、是否有 list/export API |
| 模型选择 | OpenCode provider/model 目录映射到 DSH 模型目录（`modelDirectory`）；选择变更时下发到 OpenCode | provider/model id 列表与切换 API |
| 活动投影/客户端 | 以 canonical 事件 + Dock 投影渲染，不依赖 OpenCode TUI；活动视图可复用 Dock 的统一 activity 视图 | — |

**风险**：OpenCode 是快速演进项目，Server/SDK API 版本差异大；Driver 需固定并声明 tested versions，能力探测失败时降级（例如无权限通道 → 最高 L1，且默认 fail-closed 拒绝需要审批的请求）。**未基于本机源码核实**，M3 阶段先做 spike。

### 9.3 Pi Driver

**定位**：`runtimeKind: 'pi'`。

**现状澄清**：DSH 0.4 中的 `@deepseek-ai/dsh-llm-pi-ai` 是 **LLM provider 适配器**（把 Pi/pi-ai 模型接入 `ctx.llm`），不是 Pi Agent Runtime 接入。Pi 作为 Agent Runtime 的接入需走独立 Driver（会话、工具、权限、事件）。

| 契约面 | 方案（待实测） | 待核实 |
|---|---|---|
| 启动/会话 | 若 Pi coding agent 提供持久化会话目录与“resume/continue session”参数（或 SDK/JSON 事件模式），Driver 以对应方式创建/恢复原生会话并写 Link | Pi 版本与命令行/服务接口；会话存储格式与位置；是否有结构化事件流（而非纯文本终端输出） |
| 事件映射 | 将 Pi 的结构化事件（消息 delta/工具调用/结果/结束原因）映射 canonical；**禁止**仅把终端文本输出包装成 Agent 事件（红线） | 是否有 JSON 模式/SDK/扩展 API |
| 工具桥 | 若 Pi 支持 MCP 或自定义工具扩展，接入 Dock Host Tool Bridge；否则声明 `hostBridge:'none'`（最高 L1） | Pi 工具扩展机制 |
| 权限 | 若 Pi 有工具审批/确认通道，映射 `ctx.approval.request`；否则声明 `approval:false` 并采用只读/沙箱策略或需要用户显式授权模式 | Pi 权限配置与交互协议 |
| 模型选择 | Pi 模型配置/模型切换参数透传；DSH 侧目录通过 Driver 声明 | Pi 模型配置接口 |
| 原生会话恢复/导入 | 若 Pi 会话可枚举/读取，做 `listNative/importNative`（L3）；否则仅 `resume` 现有会话 | Pi 会话列表/历史格式 |
| 降级 | 接口不足时 Pi Driver 只能声明 L1（甚至仅实验性）；manifest 与 UI 必须如实显示等级与限制 | — |

**风险**：Pi 的 Agent Runtime 对外协议不确定；如果 Pi 只能以交互终端形式使用，则不应强行做成 Driver，而应：
- 生成结构化事件不足 → 不宣称 L2/L3；
- 或通过 Pi 的扩展/SDK（若存在）再评估；
- 现有 `dsh-llm-pi-ai` 已满足“用 Pi 生态模型”的需求，无需重复实现。

### 9.4 三套 Driver 汇总对比

| 维度 | Claude Code Driver | OpenCode Driver | Pi Driver |
|---|---|---|---|
| 来源 | 从 relay 抽取（成熟度最高） | 新建（需 spike） | 新建（协议不确定） |
| 原生会话恢复 | ✅（SDK `resume`/`--resume`） | 待核实 | 待核实 |
| 原生会话导入 | ✅（relay 已有，适配 0.3） | 待核实 | 待核实（可能受限） |
| Host 工具桥 | ✅（进程内 MCP，relay 已验证） | 预计 MCP/插件（待核实） | 待核实 |
| 审批/提问 | ✅（canUseTool/userQuestions 已有） | 待核实 | 待核实 |
| 多模态 | SDK 支持图片；CLI 不支持 | 待核实 | 待核实 |
| 预计首个等级 | L1 → L2 → L3（SDK）；L1（CLI） | L1 → L2（视权限/工具通道） | L1（视结构化事件能力） |
| 首个里程碑 | M2（Claude Driver MVP，L1） | M3（spike + L1） | M4（spike + L1 评估） |

---

## 10. 契约版本与演进

- `CONTRACT_VERSION = '0.1.0'`（与 DSH `0.4.0-rc.1` 对齐设计；Driver 契约本身未变，由 Dock 适配宿主 `AgentFactory.start`）。Driver `manifest.contractVersion` 用 semver range 声明；Dock 不满足时拒绝注册并给出明确错误。
- **兼容承诺**：
  - 新增可选字段/事件 → minor；删除/改语义 → major。
  - Dock 对未知 `DriverEventInput` 事件类型：保留为 `driver.raw` 并记 warn，不崩溃。
  - `manifest.capabilities` 新增键需有默认 `false` 语义。
- **契约快照测试**：从 0.3 `dsh-cordis-host-runner/src/api-catalog.ts` 的 `SERVICE_API`/`EVENT_API`/`TYPE_API`（138 个 service key 等）生成快照，在 CI 中与目标 DSH 版本逐项比对；DSH 小版本升级先跑快照 diff + L1/L2/L3 门禁。
- **禁止事项清单**（lint/测试可检查）：
  1. Driver 调用 `ctx.agents.setFactory`；
  2. Driver 修改 `KNOWN_SESSION_EVENT_TYPES` 或直接 `session.append` 非已知事件；
  3. 外部 Driver 会话触发 `ctx.llm.stream` / 官方 AgentLoop；
  4. 绕过 `ctx.tools.execute` 直接执行 Host 工具；
  5. 在打开的 turn 之外调用 `ctx.approval.request`；
  6. 把子进程终端文本输出当作 canonical Agent 事件来源；
  7. 未声明的能力被调用时静默成功。

---

## 11. M1 实现落地注记（2026-12-24）

本节记录 M1 实际落地与本设计文档的对应关系及偏差，详细见 `03`–`07`：

- **已落地**：`DriverSessionLink` 结构与 `plugin:agent-driver/session-link` 记录（`src/link.mjs`/`link-store.mjs`）；Dock 唯一 factory 与路由/选择/绑定（`src/dock.mjs`、`plugin.mjs`）；Native Driver（`src/native-driver.mjs`）使用本契约的 handle/runtime 面，但**不额外合成 canonical 信封**，直接以官方 AgentLoop 的 DSH 原生事件为事实来源；`manifest.capabilities` 镜像官方但 `compatLevel` 保持 `L1`。
- **Driver 方法实际签名**：`createAgent(ownerCtx, options)`、`resume(ownerCtx, options, context?)`、`createFromData(ownerCtx, data, options, context?)`，`context = { driverId, link? }`；handle 需包含 `agent`、`runtime`、`dispose()`，可带 `link`。
- **Link 写入时序偏差**：Native 路径在官方 factory 完成 setup/enter/announce 并返回 handle 后追加 link（仍早于 Dock 向调用方 resolve），未在 `agent/created` 之前；外部 Scaffold 落地时应按 §8.1 理想顺序实现。
- **`appendPluginRecord` 合规**：0.3.0-rc.5 运行时允许外部插件调用并已验证；0.4.0-rc.1 源码仍导出同一 helper，需在升级后的真实 Profile 复验；DSH 仓库内注释限定 `packages/experimental/`，长期使用需持续关注升级策略。
- **§8.1 创建序列中的外部 Scaffold**：M1 **未实现**；Native 路径委托官方 `AgentLoop.initializeAgent` 的既有顺序。M2.0 先实现并验证外部 Scaffold，再接入 Claude Driver。
- **§6/§7 的 Host Tool Bridge、审批、提问、策略合成**：M1 仅对 Native 走官方原链路；对**外部 Driver** 的桥接实现属于 M2，不在 M1 宣称范围内。
- **`driver.initialize`**：M1 校验允许但尚未调用；Driver 插件可通过 `ctx.agentRuntimeDock.registerDriver(driver)` 注册。
