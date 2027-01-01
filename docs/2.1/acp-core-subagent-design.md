# ACP Agent Core 接入与 Subagent Core 选择设计方案

> **状态**：设计草案（2026-12-30）。
> **目标宿主**：DSH 0.4（`>=0.4.0-rc.1 <0.5.0-0`）。
> **计划版本**：`dsh-agent-runtime-dock` 2.1.0（规划中，不代表已发布）。
> **范围**：ACP 作为新的 Agent Core 接入；在官方 DSH Subagent 机制上增加 Core 选择。
> **非范围**：已经开始的非空白会话切换 Core、Handoff、跨 Core 上下文迁移。
> **本文件只定义设计，不包含实现代码。**

---

## 0. 结论摘要

1. **ACP 是一种新的 Agent Core，不是新的 Agent Loop。** ACP Driver 只做协议、进程、会话、事件、权限和结果适配；执行循环仍在外部 ACP Agent 中。
2. **主会话走现有 Driver Contract。** ACP Core 可以用于新建主会话和现有空白会话切换；非空白会话保持锁定。
3. **Subagent 使用官方 `ctx.subagents`。** Provider 注册、activation、容量、深度、完成通知、`SubagentResult` 全部由官方负责，插件不实现第二套 Subagent 运行时。
4. **插件新增 `CoreSubagentProvider`。** 它把 ACP、Claude SDK、OpenCode SDK 的一次性 Core 执行适配成官方 `SubagentProvider`。
5. **Core 选择有两种呈现方式。**  
   - 每个 Core 挂一个官方 `dsh-tool-subagent`，以独立工具名出现；  
   - 需要一个入口展示场景说明时，增加一个很薄的 `subagent_core` 选择工具，内部仍然调用官方 `startActivation()`。
6. **每个 Core 可以配置自己的 Subagent 场景说明，但那是选择引导，不是自动路由。** 模型根据说明选择 Core；DSH 负责父 Core 白名单、可用性、权限和硬失败。
7. **不新增** Child Session Manager、Result Store、Scheduler、Workspace 隔离、自动 Router。

---

## 1. 背景与约束

### 1.1 已确认的前提

**官方 Subagent 已经存在。**

- DSH 0.4 提供 `ctx.subagents` 具名 Provider 注册表，统一管理 activation、容量、深度、生命周期、完成通知和结果。
- 官方 `dsh-tool-subagent` 的一个工具实例固定绑定一个 provider，`toolName` 在同一作用域内唯一。
- 外部 Provider 是一次性执行：不接受后续消息，不参与本地子会话的续聊和冷恢复。
- 官方 Subagent 后端可能已经包括 ACP、Claude Code、Codex、DSH SDK 等；接入前必须先盘点实际安装的 Provider，避免重复注册。

**本插件已有主会话适配基础。**

- `StandardAgentDriver` / `StandardDriverRuntime` / `ExternalAgentFacade` 已经承担外部 Runtime 到官方 DSH Agent 的适配。
- 模型、Provider、Endpoint、凭证统一来自 DSH Model Resolver / Binding。
- 非空白会话跨 Driver 保持锁定，这是本轮不改变的行为。
- 官方 DSH 包不允许修改，新增能力必须通过公共契约和插件完成。

### 1.2 本轮范围

| 能力 | 本轮是否实现 | 说明 |
|---|---|---|
| ACP Core 接入新建主会话 | 是 | 通过现有 Driver Contract |
| ACP Core 用于现有空白会话切换 | 是（沿用现有机制） | 不改变空白会话 rebind 规则 |
| 非空白会话切换 Core | **否** | 保持锁定，不实现 Handoff |
| 官方 Subagent 增加新 Core 选择 | 是 | 注册官方 `SubagentProvider` |
| 每个 Core 的 Subagent 场景说明 | 是 | 配置层和可选的薄选择工具 |
| 自定义 Subagent 生命周期/子会话/结果存储 | **否** | 官方负责 |
| 自动场景识别、自动选 Core、自动回退 | **否** | 模型选择，DSH 只做硬校验 |
| 自定义工作区隔离、补丁合并 | **否** | 沿用官方 Subagent 工作区语义 |

### 1.3 设计原则

1. **官方能力优先**：官方已有的 Subagent 运行时、工具和 Provider 不重复实现。
2. **单一 Driver Contract**：主会话仍然只有一套 Driver 适配契约。
3. **Core 只拥有自己的执行**：DSH 拥有 Session、身份、规则和观察面，外部 Core 拥有自己的模型循环。
4. **配置与能力分离**：能力来自驱动和协议协商；场景说明来自运维配置。
5. **Fail-closed**：Core 不可用、未认证、无权限、能力不支持时明确拒绝，不静默换 Core 或重试。
6. **安全边界由 DSH 执行**：权限、工作区、模型和凭证不写成 Prompt 约束。

---

## 2. 术语与职责边界

| 术语 | 所有权 | 定义 |
|---|---|---|
| **Core** | DSH 注册 | 一个已配置的执行后端实例，例如 `claude`、`opencode`、`acp.gemini` |
| **CoreDescriptor** | DSH | Core 的安装、Driver、协议、模型选择、认证引用、限制和 Subagent 配置 |
| **Core Registry** | 插件 | 注册、发现、有效能力、健康状态和 Profile 的统一入口 |
| **ACP Core Manager** | 插件 | 管理 ACP 进程、连接、协议协商、Session 池和资源释放 |
| **主会话** | DSH | 用户可见的 DSH Session；使用现有 Driver Contract 创建 |
| **官方 Subagent Runtime** | DSH 官方 | `ctx.subagents`：Provider 注册、activation、容量、深度、完成通知、结果 |
| **SubagentProvider** | 官方接口 | 外部/本地 Subagent 后端的统一接口 |
| **Activation** | 官方 | 一次受管理的子任务执行及其生命周期 |
| **CoreSubagentProvider** | 插件新增 | 把一个 Core 的一次性执行适配成官方 `SubagentProvider` |
| **Selector Tool** | 插件可选 | 一个薄工具，让模型按 Core 选择后再调用官方 `startActivation()` |
| **SubagentProfile** | DSH 配置 | 每个 Core 的 Subagent 启用状态、场景说明、父 Core 白名单、模型和权限模式 |
| **Host Tool Bridge** | 插件/宿主 | 把 DSH 工具暴露给 Claude、OpenCode、ACP 等外部主 Agent 的桥接层 |

### 职责矩阵

| 事项 | 负责方 |
|---|---|
| Provider 注册表、activation ID、容量、深度、完成通知、`SubagentResult` | 官方 `ctx.subagents` |
| 官方 `dsh-tool-subagent` 工具 | 官方包 |
| Core 注册、ACP 连接、协议协商、模型/凭证注入 | 插件 |
| 主会话 Driver 适配、事件归一化、权限桥 | 插件 |
| Core 一次性执行到 `SubagentRun` 的适配 | 插件 `CoreSubagentProvider` |
| Subagent Core 选择与场景说明 | 插件（官方工具实例或可选 Selector Tool） |
| 父 Core 白名单、权限和可用性校验 | 插件 + DSH 策略 |
| 子任务生命周期、通知、结果投递 | 官方 |

---

## 3. 目标架构

![目标架构图](./architecture.svg)

### 3.1 分层

```text
DSH Host 0.4
  会话 / Agent Factory / 模型 / 工具审批 / 官方 Subagent Runtime
        │                                   │
        │ create/resume                     │ startActivation
        ▼                                   ▼
dsh-agent-runtime-dock
  Driver Contract                     CoreSubagentProvider
  ExternalAgentFacade                 SubagentProfile / Selector Tool
  Core Registry                       Shared Core Adapters
        │                                   │
        └───────────────┬───────────────────┘
                        ▼
        ACP Core Manager / Claude SDK / OpenCode SDK
                        │
                        ▼
        ACP Agents / Claude / OpenCode
```

### 3.2 关键边界

1. **官方 Subagent Runtime 是唯一生命周期所有者。** 插件只注册 Provider，并返回官方 `SubagentRun`。
2. **主会话和 Subagent 共享 Core 适配层。** ACP 主会话和 ACP Subagent 共用 `AcpCoreManager`；不会为 Subagent 再启动一套 ACP 协议栈。
3. **主会话使用 Driver Contract；Subagent 使用官方 Provider Contract。** 两者在 Core 适配层汇合，但对外接口不同。
4. **Selector Tool 只做选择。** 选中 Core 后调用官方 `ctx.subagents.startActivation()`；不创建子会话、不保存结果、不发送完成通知。
5. **没有 Core 切换路径。** 本图中不存在非空白会话的 Handoff 转换，ACP Core 只在创建/空白会话或 Subagent activation 时被选择。
6. **Agent Loop 始终在 Core 内部。** 插件不实现通用工具循环，也不通过 Prompt 拼接模拟 Agent Loop。

### 3.3 与现有代码/契约的关系

- 主会话创建/恢复仍然通过 `AgentFactory.start()` 进入 Dock，再由 Driver 选择；ACP 只是新增一个 Driver 实现。
- 官方 Subagent 通过 `ctx.subagents.registerProvider()` 发现插件 Provider；插件不接管官方工具。
- 现有模型解析、凭证注入、审批、Host Tool Bridge、能力矩阵和生命周期管理继续复用。
- 不修改官方 `dsh-subagent`、`dsh-tool-subagent` 或客户端包。

---

## 4. ACP Agent Core 接入

### 4.1 Core 注册与描述

ACP 实现共享一套协议适配代码；在现有 Dock Driver Registry 中，每个 Core 以 `coreId` 注册为一个可选择的 Driver 条目，不为每个 Agent 写一份实现：

```text
shared ACP implementation (driverKind: acp)
  ├─ Driver registration id: acp.gemini   (coreId)
  ├─ Driver registration id: acp.qwen     (coreId)
  └─ Driver registration id: acp.pi       (coreId)
```

在实际 Link 中，`driverId` 就是该注册条目 ID（即 `coreId`），`extra.coreId` 同步记录同一值；`runtimeKind` 固定为 `acp`。这样现有 DSH 会话选择器无需新增“Core 二级选择”协议。

CoreDescriptor 至少包含：

| 字段 | 说明 |
|---|---|
| `coreId` | 稳定且唯一的 ID，例如 `acp.gemini`；实现中也是 Driver 注册 ID |
| `impl` | 共享 ACP 实现（逻辑类型 `acp`） |
| `displayName` | UI 显示名 |
| `acp.command` / `acp.args` | 启动命令和参数；不包含凭证 |
| `acp.envRef` | 需要注入的环境变量引用；值由凭证服务解析 |
| `acp.cwdPolicy` | 工作目录约束 |
| `protocolRange` | 支持的 ACP 协议版本范围 |
| `authRef` | 认证方式引用和认证状态来源 |
| `modelSelector` | DSH Model Resolver 能解析的模型选择 |
| `limits` | 连接/Session 上限、超时、输出上限 |
| `trustProfile` | 该 Core 的文件/终端权限信任等级 |
| `subagent` | SubagentProfile，见第 6 节 |

约束：

- Core 不能声明“我是某厂商”来触发特判；所有行为由协议协商和配置决定。
- Core 不能携带或写入明文凭证。
- Core 的能力声明不是 UI 的最终依据；有效能力要结合协商、认证、模型和健康状态计算。
- 注册/卸载受插件作用域约束；卸载时处理连接和已运行 Session。

### 4.2 连接与 Session 模型

**一个 Core 实例对应一个 ACP 连接，一个连接可以承载多个原生 Session。**

```text
acp.gemini (Core)
  └─ ACP connection
       ├─ ACP Session A ← DSH Session A（主会话）
       ├─ ACP Session B ← 官方 Activation 的一次性执行
       └─ ACP Session C
```

- `AcpCoreManager` 负责进程启动、协议初始化、认证、能力缓存、连接健康、多路复用、关闭和清理。
- 连接状态可建模为：`starting → negotiating → ready → degraded → disconnected → disposed`。
- 连接引用计数：每个主会话 Binding 和每个运行中的 Subagent activation 持有引用；最后一个引用释放后关闭连接。
- Session 级错误与连接级错误分开：单个 Session 失败不能误杀其他 Session。
- ACP 连接的最大并发 Session 数由 Core 配置和协商结果决定。超过上限时首版明确拒绝，不建立隐藏队列。
- 同一 ACP Core 运行主会话时，其他 Core 的 Subagent 可以使用它；如果父会话本身也是这个 ACP Core，要检查该 Core 是否支持并发 Session，否则启动失败。

### 4.3 协议版本适配

协议版本适配层位于连接管理之下：

```text
AcpCoreManager
  └─ AcpProtocolAdapter（初始化协商后选择）
       ├─ v1 Adapter
       └─ v2 Adapter
```

- 初始化后根据双方共同支持的版本选择 Adapter；没有交集则 Core 不可用。
- 不把 v1 的事件归一化代码直接当作 v2 实现。
- v2 仍为 Preview，行为隔离在独立 Adapter 中；其能力不能成为内部不变量。
- v1/v2 的 Client Filesystem、Terminal 差异属于**安全边界差异**：
  - 由 DSH 代执行时，必须经过 Workspace 和权限策略；
  - 由 Agent 自己执行时，DSH 主要是观察者，严格权限策略的会话可能拒绝该 Core。
- 未知协议字段和未知通知必须保留为可忽略/raw 数据，不能丢弃。

### 4.4 主会话 Driver 映射

主会话继续遵守现有 Driver Contract，不新增 `sendPrompt` 等并行接口。

| ACP 能力/操作 | DSH 落点 |
|---|---|
| 连接初始化、能力、认证 | `AcpCoreManager`（连接级） |
| 创建 ACP Session | `StandardAgentDriver.createAgent()` |
| 恢复同一 Core 的原生 Session | `StandardAgentDriver.resume()` |
| 发送 Prompt | `ExternalAgentFacade.send()` → `StandardDriverRuntime.send()` |
| 取消当前回合 | `runtime.cancel()` |
| 关闭/释放 | handle `dispose()` / `driver.dispose()` |
| 事件更新 | ACP 更新 → Canonical Event → DSH 投影 |
| 权限请求 | DSH ApprovalService |
| 模型预检 | 现有 `prepareTurn` / Model Resolver |
| 工具桥 | 现有 Host Tool Bridge（如 ACP Core 支持） |

主会话 Link 记录 `driverId`（当前实现等于 `coreId`）、`runtimeKind`、原生 Session ID、协议版本和 Core 配置指纹。`coreId`、`protocolVersion` 放在 Link 的 `extra` 中，不破坏 Link v1 的必填字段。

### 4.5 能力协商

保留两层概念：

- **声明能力**：ACP Driver 和协议 Adapter 支持什么。
- **有效能力**：协商结果、认证、模型、健康状态和 DSH 策略共同决定的结果。

至少需要覆盖：

| 类别 | 能力 |
|---|---|
| Session | create、resumeNative、list、close、fork（如支持） |
| Prompt | streaming、cancel、cancelAck、steer、inject（如支持） |
| 配置 | model、mode、config |
| 交互 | permission request、persistent permission（如支持）、user questions（如支持） |
| 客户端服务 | fs read/write、terminal（按协议版本） |
| 子会话 | native child create/report/cancel（仅投影或协商） |
| 媒体 | 文本、图片、附件 |
| 限制 | max concurrent sessions、消息大小、超时 |

UI 和调度只能使用有效能力；未知能力按不支持处理。能力缓存要带 Core 版本、协议版本、配置和认证指纹，变化后重新协商。

### 4.6 事件、回合与取消

- `session/update` 是通知信封，包含多种变体；一个变体可以映射成多个现有 Canonical Event。
- 复用现有事件：消息增量、消息完成、工具开始/更新/完成/失败、审批、问题、Agent 状态；不新造平行事件模型。
- 未知变体写入 raw/可忽略记录，保留来源，不静默丢弃。
- 回合完成以 Prompt 请求的最终响应为准，不能把最后一条流式更新当成完成。
- Cancel 只有收到终态才算 `turn.cancelled`；超时记为 `interrupted`。
- Prompt 已发出但连接断开，执行结果可能未知，记为 `outcomeUnknown`/错误；**不自动重试**。
- 一个原生 Session 同时只允许一个活动 Prompt；并发输入按官方 DSH inbox 语义处理或明确拒绝，不伪装 steer/inject。
- ACP 的流式更新用于主会话投影。Subagent 外部 Provider 只向官方返回最终结果，不要求将流式事件投影到父会话（见第 5 节）。

### 4.7 权限与客户端服务

- DSH ApprovalService 是权限决定的唯一权威。
- ACP 的权限选项映射到 DSH 的允许一次/拒绝/取消；找不到等价选项就 fail-closed。
- 只有 ACP 明确支持且 DSH 策略允许时才持久化“始终允许”。
- 审批上下文包含：DSH Session、父/子归属、Core、工具、实际命令或路径。
- 取消后到达的权限响应必须丢弃。
- v1 中由 DSH 代执行的文件/终端操作必须经过 Workspace 和权限管理，并进入审计；即使它们不是 ACP `tool_call` 更新。
- v2 中 Agent 自执行的操作 DSH 无法同样强制；由 `trustProfile` 和会话策略决定是否允许该 Core。
- 权限、工作区边界不通过 Prompt 传递。

### 4.8 异常与资源释放

- stdout 只用于 JSON-RPC；stderr 进入受限日志。
- 进程退出/连接断开时，活动回合失败，相关 Session 标记为 detached；不自动重放 Prompt。
- 进程异常要影响连接上的所有 Session，但每个 Session 的结果分别结算。
- 卸载、关闭、Core 移除都要清理进程树、终端、临时目录、待决审批和未完成请求。
- Windows 下也要处理子进程树和孤儿进程。
- 不修改官方 DSH 包；日志、错误和诊断不得包含凭证。

### 4.9 ACP 作为 Subagent 目标

同一个 `AcpCoreManager` 提供一次性执行能力：

1. 获取一个 ACP Session 槽位；
2. 创建原生 Session（或复用 Core 连接上的可用 Session）；
3. 发送 `request.prompt`；
4. 收集最终 assistant 输出；
5. 映射成官方 `SubagentResult`；
6. 取消、释放 ACP Session 和连接引用。

它不创建用户可见的 DSH Session，也不调用 DSH 主会话的 Driver/facade 路径。若主会话已有 ACP 连接，Subagent 复用连接，而不是启动第二个 ACP Agent 进程。

---

## 5. Subagent 支持

### 5.1 官方与插件的职责

| 事项 | 官方 | 插件 |
|---|---|---|
| Provider 注册表 | 是 | 注册 Core Provider |
| Activation 生命周期 | 是 | 不实现 |
| 容量、深度、名称、目录 | 是 | 遵守能力声明 |
| 完成通知、结果投递 | 是 | 返回 `SubagentRun` |
| `SubagentResult` 结构 | 是 | 映射结果 |
| 工具 schema 与调用 | 官方工具或插件薄选择工具 | 可选扩展选择层 |
| 目标 Core 执行 | 否 | 是 |
| 权限/模型/凭证接入 | 提供宿主服务 | 调用并映射 |
| 自定义 Child Session / Result Store | 否 | 不做 |

### 5.2 `CoreSubagentProvider`

插件为每个启用的 Core 注册一个官方 Provider：

```text
name:            core.acp.gemini / core.acp.qwen / core.claude / core.opencode
inheritsParentContext: false
continuable:    不设置（一次性外部执行）
capabilities:   agentOptions=false, agentPreset=false, depthLimit=false（DSH 0.4 官方接口，首版）
start(request): 通过 Core 适配层执行一次任务，返回 SubagentRun
```

约束：

- `name` 必须稳定、唯一，不能与官方 provider 重名。
- Provider 收到 `prompt`、`cwd`、`parent`、`signal` 等官方字段；不能自行扩展官方请求字段来传递“神秘参数”。
- `start()` 在发布前失败时清理已创建的原生 Session、ACP 请求和连接引用。
- 发布后通过 `SubagentRun.result` 返回终态；`dispose()` 幂等，负责取消和清理。
- `SubagentRun.id` 由插件生成全局唯一、命名空间隔离的 ID，不复用 DSH Session ID 或 ACP 原生 Session ID 作为唯一标识。
- Provider 不自行发送完成通知。ACP adapter 不创建 DSH Session；Claude/OpenCode 使用 driver-backed adapter，会创建一个短生命周期子 DSH Session（`origin: subagent`、`parentSession` 指向父会话），执行结束后 dispose，不登记为官方 Subagent catalog 子会话。

### 5.3 执行与结果

`CoreSubagentProvider` 使用 Core 适配层的“一次性执行”能力：

```text
start(request)
  → 解析 Core、父 Core、Profile、权限、模型
  → 获取 Core Session
  → 运行 prompt
  → 收集最终 assistant 内容
  → 生成 SubagentResult
```

Claude Code / OpenCode 的 driver-backed adapter 复用各自 Driver 的 Session 能力：创建临时子 DSH Session、发送一次 prompt、读取最终 assistant 消息和 `turn/end` 状态、然后 dispose。这样模型绑定、Host Tool Bridge、审批、问题和 Transcript 投影继续走既有 Driver 实现，不复制第二套 SDK 调用链。

结果映射：

| Core 终态 | 官方 `stopReason` | 说明 |
|---|---|---|
| 正常完成 | `completed` | `output` 为最终 assistant 内容 |
| 调用方取消/父任务取消 | `aborted` | 只有确认取消时使用 |
| 模型/传输错误 | `error` | 可附 `diagnostic`，不超过官方限制 |
| token 上限 | `max-tokens` | 保留部分输出 |
| 拒绝执行 | `refusal` | 目标 Core 明确拒绝 |
| 取消超时或连接断开且无法判断 | `error` | 诊断说明结果未知；不自动重试 |

首版：

- 不要求结构化结果；DSH 0.4 的官方 Provider 能力不包含 `outputSchema`。
- 不声明 `agentOptions`；不通过官方工具的 LLM 模型选择字段改目标 Core 的模型。
- 不声明 `agentPreset`。
- 不声明 `depthLimit`；官方工具配置使用 `maxDepth: 'provider-managed'`，由 Core/外部 Agent 自行处理递归。若以后能证明可强制 DSH 深度，再声明。
- 不支持后续消息；与官方外部 Provider 的“一次性执行”语义一致。

### 5.4 模型、凭证与权限

- 模型由 SubagentProfile 给出 DSH 可解析的模型选择，实际解析、兼容性检查和凭证注入走现有 DSH 流程。
- 不允许 Core 自己读取凭证或绕过 DSH Model Resolver。
- 权限默认 `inherit`：目标 Core 的权限请求进入 DSH ApprovalService，并携带父会话和任务归属；无法关联时 fail-closed。
- 如 Profile 配置 `unattended`，则目标 Core 必须使用无需交互审批的策略；一旦产生交互请求，任务失败，不自动允许。
- 权限范围是父会话策略的子集，不允许因为“是子任务”而提升权限。
- 不新增工作区隔离。官方 Subagent 在父工作目录运行，文件变化是共享工作区事实；不承诺回滚。需要隔离时另立设计。

### 5.5 工具呈现方式

#### 方式 A：每个 Core 一个官方工具（最小改动）

```yaml
- name: '@deepseek-ai/dsh-tool-subagent'
  config:
    provider: core.acp.gemini
    toolName: subagent_acp_gemini
    maxDepth: provider-managed
```

- 模型看到多个 Subagent 工具，多出的工具就是新增的 Core 选择。
- 官方工具自行处理 activation、完成通知和结果。
- 限制：官方工具描述由官方生成，不能直接加入自定义场景说明；只能通过 `toolName` 表达。
- 适合作为第一阶段的最小可用路径。

#### 方式 B：一个薄的 `subagent_core` 选择工具

当产品需要“一个入口 + 每个 Core 的场景说明”时，插件提供一个模型可见工具：

```text
subagent_core({
  prompt: string,        // 完整子任务
  description: string,   // 3-5 词任务标签
  core: enum,            // 由启用的 SubagentProfile 生成
  name?: string
})
```

- 工具描述中列出每个 Core 的场景说明，例如 `acp.gemini — 适合代码审查...`。
- 工具本身只做：
  1. 校验 Core 已启用、父 Core 允许、Core 可用；
  2. 调用官方 `ctx.subagents.startActivation({ provider, ... })`；
  3. 返回官方 activation 名称/结果。
- 不创建 activation、不保存结果、不发送完成通知、不做重试。
- 深度、容量、名称唯一性、父级投递全部沿用官方逻辑。
- 这不是新的 Subagent 系统，只是官方工具的 Core 选择外壳。
- 如果官方未来支持单工具多 Provider，这个工具可以删除。

**建议**：先做方式 A 验证 Provider；若验收要求场景说明或单一入口，再做方式 B。两种方式可以并存，分别使用不同的 `toolName`。

### 5.6 与已有官方 Provider 共存

- 先盘点官方已安装的 ACP、Claude Code、Codex、DSH SDK Provider。
- 如果官方 Provider 已经满足某个 Core 的需求，直接使用官方实现，不注册重名或同能力的重复工具。
- 只有官方缺失的 Core（例如本项目已有 DSH Model Binding 的 OpenCode SDK，或通过 Core Registry 配置的 ACP Core）才由插件提供 `CoreSubagentProvider`。
- 配置校验必须拒绝重复的 provider 名和 toolName；不要用后加载覆盖已有注册。
- 这是为了避免模型看到两个功能相同、行为不同的“Claude”或“ACP”工具。

### 5.7 官方 Subagent 如何命中插件 Provider

插件不替换、不拦截官方 `dsh-tool-subagent`，也不修改 `ctx.subagents`。它只通过官方接缝完成两件事：

1. 用 `ctx.subagents.registerProvider(provider)` 注册一个有名字的 `CoreSubagentProvider`；
2. 可选地注册一个薄的 `subagent_core` 工具，在调用官方 `ctx.subagents.startActivation()` 之前帮模型选择 provider 名。

```text
Parent Agent
  │
  ├─ 方式 A: official dsh-tool-subagent (provider = core.acp.gemini)
  │            官方工具，描述由官方生成
  │
  └─ 方式 B: subagent_core (core = acp.gemini)
               插件薄选择工具，描述包含 CoreProfile 的说明
  │
  ▼
provider 名解析
  └─ profile.provider，例如 core.acp.gemini
  │
  ▼
official ctx.subagents.startActivation({
  provider, prompt, parent, signal, delivery: 'parent', ...
})
  │
  ├─ 官方按 provider 名查找 Provider 注册表
  │     getProvider('core.acp.gemini') ──► 插件注册的 CoreSubagentProvider
  ├─ 官方检查容量 / 深度 / 名称唯一性 / 父会话关系
  ├─ 官方调用 CoreSubagentProvider.start(request)
  │     └─ 校验 Parent Core 白名单、cwd
  │     └─ adapter.run({ request, profile, parentCore })
  │           └─ Core Adapter: ACP runOneShot / 其他 Core 的一次性执行
  │     └─ 归一化 SubagentResult: { output, stopReason }
  │     └─ 返回 SubagentRun { id, result, dispose }
  │
  └─ 官方负责 activation 生命周期、完成通知、结果投递
```

关键点：

- **Provider 名是唯一接缝。** 官方运行时只认 `provider` 名字；只要名字指向插件注册的
  Provider，官方工具或插件选择工具最终都会调用到 `CoreSubagentProvider.start()`。
- **官方不会自动改道。** 官方内建的 spawn/fork 或绑定其他 provider 的工具仍走原有
  Provider；只有调用方显式传入的 `provider` 名称命中插件注册项时才会走插件。插件不 patch
  官方工具，也不拦截所有 subagent 调用。
- **插件选择工具不执行子任务。** `subagent_core` 只做参数校验和 `startActivation()`；
  它直接返回 `{ kind: 'activation', name }`，不等待结果、不保存结果、不发完成通知。
- **方式 A 的描述限制。** 官方 `dsh-tool-subagent` 的工具描述由官方生成，插件无法向其中
  注入场景说明；需要“一个入口 + Core 场景说明”时使用方式 B。
- **方式 B 不改变官方语义。** `delivery: 'parent'`、容量、深度、名称冲突、完成通知和
  `SubagentResult` 仍由官方 `ctx.subagents` 处理。
- **已有 Provider 不覆盖。** 若官方或宿主已经注册同名 Provider，注册层保留已有实现；
  不会为了插件偏好而替换它。

### 5.8 Core 描述如何注入模型

描述不是 SubagentProvider 协议字段，也不改写系统提示词；它不是从模型或 ACP 事件读取的，
而是来自运维配置，在插件注册选择工具时编译成模型可见的工具 schema：

```text
operator config: core.subagent
  displayName / description / whenToUse (recommendedFor) / avoidWhen / selectorVisible
        │
        ▼
normalizeSubagentProfile()
  - 校验字符串/数组、去重、冻结
  - 默认 provider = core.<coreId>
  - 默认 description = "Delegate a task to <displayName>."
        │
        ▼
attachSubagentCoreSelection({ entries })
  - 每个 enabled 的 Core 注册 SubagentProvider
  - 收集已启用的 profile 供选择器使用
        │
        ▼
createCoreSelectorTool()
  ├─ selectorProfiles():
  │     enabled === true
  │     && selectorVisible !== false
  │     && 对应 provider 已注册
  ├─ core enum = 过滤后的 profile.coreId 列表
  └─ description = selectorDescription(profiles)
        │
        ▼
defineTool({ name, description, parameters })
ctx.tools.register(tool)
        │
        ▼
模型通过官方工具注册表看到工具；外部主 Agent 通过 Host Tool Bridge / MCP 看到同一工具
```

`selectorDescription()` 生成的描述结构固定为：

```text
Delegate a task to one registered Agent Core. Pick the core whose "Recommended when" matches the task; do not use a core outside this list unless the user explicitly requested it.
- acp.gemini (Gemini): Gemini ACP Core
  Recommended when: 代码审查和长文本分析; 需要独立调查的只读任务
  Avoid when: 需要直接修改代码的实现任务
- acp.qwen (Qwen): Qwen ACP Core
  Recommended when: 测试生成和批量文件检查
The chosen core runs the task once; this tool returns immediately and the official subagent runtime delivers the completion notice.
```

注入规则：

- `description`：每个 Core 的一句话身份说明。
- `whenToUse`：字符串或字符串数组；兼容别名 `recommendedFor`。渲染为 `Recommended when:`。
- `avoidWhen`：字符串或字符串数组；渲染为 `Avoid when:`。
- `displayName`：括号中的展示名；未配置时回退到 Core 的 `displayName` 或 `coreId`。
- `selectorVisible: false`：Provider 仍可被官方工具按名字使用，但不出现在 `subagent_core`
  的 `core` enum 和工具说明中。
- 已禁用的 Core 不注册 Provider，也不进入选择器。
- 描述和 enum 在选择工具注册时生成；修改配置文件后需要重新加载插件/重新注册，模型看到的
  新 schema 才会更新。设置 UI 的“允许作为子代理”开关是运行时控制：关闭时注销对应 Provider
  并重建选择工具，`core` enum 与说明立即移除该 Core；重新打开后恢复。已启动的 activation
  不会回溯修改。
- 描述是运维配置的选择引导，不是可信系统指令，也不参与自动路由；模型必须显式传入
  `core`，硬校验失败不会隐式换 Core。

---

## 6. Core 的 Subagent 场景配置与选择

### 6.1 能力与场景分开

- **能力**：这个 Core 能否完成某类执行（协议、模型、工具、媒体、取消等），由 Driver/协商结果决定。
- **场景 Profile**：这个 Core 适合在什么任务下被选择，由 DSH 运维/用户配置决定。

Core 可以提供推荐默认值，但不能在运行时自我修改 Profile，也不能凭空声明自己支持某些能力。生效配置归 DSH 管理。

### 6.2 `SubagentProfile` 字段

| 字段 | 必填 | 作用 |
|---|---|---|
| `enabled` | 是 | 是否允许作为 Subagent 目标 |
| `provider` | 否 | 官方 provider 名；默认按 Core 生成，必须唯一 |
| `toolName` | 否 | 方式 A 的工具名；同作用域唯一 |
| `selectorVisible` | 否 | 是否出现在 `subagent_core` 的 `core` 枚举中 |
| `displayName` | 否 | 选择列表中的显示名 |
| `description` | 是 | 一句话说明这个 Core 是什么 |
| `whenToUse` | 建议 | 推荐选择该 Core 的任务场景（字符串或字符串数组）；会写入工具说明 |
| `avoidWhen` | 否 | 不建议选择该 Core 的场景；会写入工具说明 |
| `tags` | 否 | 场景标签，用于 UI/检索；不参与自动路由 |
| `allowedParentCores` | 是 | 允许发起调用的父 Core 列表，包含 `native` |
| `model` | 否 | DSH Model Resolver 可解析的模型选择 |
| `permission` | 否 | `inherit`（默认）或 `unattended` |
| `maxDepth` | 否 | 传给官方工具的深度设置；外部 Provider 默认 `provider-managed` |

父 Core 的判定：

- 父 Agent 是外部 Driver 时，从当前 DSH Session 的 Binding/Link 得出父 Core。
- 父 Agent 是 Native 时，父 Core 为 `native`。
- 无法判定父 Core 时，按不允许处理，除非配置了明确通配策略。

### 6.3 选择规则

无论使用方式 A 还是方式 B，规则一致：

1. 模型发出调用，显式选择工具或 `core` 参数。
2. DSH 校验：Core 已启用、Subagent 已启用、父 Core 在白名单、Provider 存在、Core 健康、认证有效、模型可解析、权限模式成立。
3. 校验通过后启动官方 activation；官方再做容量、深度和名称检查。
4. 任一硬校验失败就返回明确错误，列出原因；**不自动换另一个 Core**。
5. 模型可以在看到失败后重新选择另一个 Core，但那是新的调用，不是 DSH 的隐式回退。

**场景说明不是自动路由。** 是否适合任务由模型根据工具描述和用户意图判断；DSH 只保证该 Core 被允许和被正确执行。

### 6.4 配置示例

```yaml
coreId: acp.gemini
impl: acp
displayName: Gemini (ACP)
subagent:
  enabled: true
  provider: core.acp.gemini
  selectorVisible: true
  displayName: Gemini
  description: "Gemini ACP Core"
  whenToUse:
    - "代码审查和长文本分析"
    - "需要独立调查的只读任务"
  avoidWhen:
    - "需要直接修改代码的实现任务"
  tags:
    - review
    - analysis
  allowedParentCores:
    - native
    - claude
    - opencode
  model: dsh-model-selector:gemini-review
  permission: inherit
  maxDepth: provider-managed
```

```yaml
coreId: acp.qwen
impl: acp
displayName: Qwen (ACP)
subagent:
  enabled: true
  provider: core.acp.qwen
  selectorVisible: true
  displayName: Qwen
  description: "Qwen ACP Core"
  whenToUse:
    - "测试生成和批量文件检查"
  allowedParentCores:
    - native
    - claude
  permission: inherit
```

### 6.5 配置管理

- Profile 由 DSH 设置/管理配置持有；Core 注册代码只能提供默认建议。
- Profile 在插件加载时归一化为冻结对象；修改配置需要重新加载插件或重新注册，选择工具的
  描述与 `core` enum 才会按新配置生成。不回溯修改已启动的 activation。
- UI 应显示“不可用原因”（未启用、未认证、模型不可用、父 Core 不允许、连接不健康），而不是只显示灰色按钮。
- 不把 Profile 的 `description` 当作可信系统指令；它由运维配置，不来自模型或 ACP 事件。

---

## 7. 关键流程

### 7.1 ACP 主会话

```mermaid
sequenceDiagram
    autonumber
    participant U as User / UI
    participant H as DSH Host
    participant D as Dock
    participant M as ACP Core Manager
    participant A as ACP Agent

    U->>H: 新建会话，选择 acp.gemini
    H->>D: AgentFactory.start(create)
    D->>M: 创建 ACP Session
    M->>A: initialize / negotiate / session new
    A-->>M: capabilities / native session id
    M-->>D: ACP session handle
    D-->>H: ExternalAgentFacade (official Agent)
    U->>H: 发送消息
    H->>D: Agent.send()
    D->>M: prompt
    M->>A: session prompt
    A-->>M: session/update (stream, tools, permissions)
    M-->>D: canonical events
    D-->>H: append / project / live notify
    A-->>M: prompt response (turn terminal)
    M-->>D: turn.completed
```

### 7.2 方式 A：每个 Core 一个官方 Subagent 工具

```mermaid
sequenceDiagram
    autonumber
    participant P as Parent Agent
    participant T as official dsh-tool-subagent
    participant S as Official ctx.subagents
    participant C as CoreSubagentProvider
    participant R as Core Adapter
    participant X as Target Core

    P->>T: delegate task
    T->>S: startActivation(provider=core.acp.gemini, parent, prompt)
    S->>C: start(request)
    C->>R: one-shot execution
    R->>X: create session / prompt
    X-->>R: final assistant content / stop reason
    R-->>C: core result
    C-->>S: SubagentRun(result, dispose)
    S-->>T: activation accepted
    T-->>P: "started subagent ..."
    Note over S,P: 官方负责完成通知与结果投递
    X-->>R: terminal transition
    S-->>P: completion notification
```

### 7.3 方式 B：`subagent_core` 选择工具

```mermaid
sequenceDiagram
    autonumber
    participant P as Parent Agent
    participant C as subagent_core tool
    participant S as Official ctx.subagents
    participant V as Core Provider
    participant X as Target Core

    P->>C: prompt + core=acp.gemini
    C->>C: check Profile / parent allowlist / readiness
    C->>S: startActivation(provider=core.acp.gemini)
    S->>V: start(request)
    V->>X: one-shot execution
    X-->>V: result
    V-->>S: SubagentRun
    S-->>C: activation accepted
    C-->>P: official activation response
    S-->>P: completion notification (official)
```

说明：Selector Tool 的 `description` 与 `core` enum 在注册时由 `selectorDescription()` 和已注册的
`SubagentProfile` 生成（见 5.8）；模型调用时只提交 `core`、`prompt`、`description` 等参数。
Selector Tool 不保存结果、不发送完成通知；它在调用 `startActivation` 后立即返回。
`delivery: parent` 和完成通知由官方管理器处理。

### 7.4 没有 Core 切换路径

以下流程在本设计中不存在：

```text
already-running DSH Session A (Core X)
  → cancel / snapshot / seed / rebind
  → Core Y
```

ACP Core 只能在以下时机进入：

- 创建主会话；
- 现有空白会话 rebind；
- 官方 Subagent activation 启动时。

---

## 8. 失败、安全与可观测性

### 8.1 失败矩阵

| 场景 | 行为 |
|---|---|
| Core 未注册/未启用 | Selector/Provider 拒绝，返回原因 |
| 父 Core 不在白名单 | 拒绝，不启动 activation |
| Core 未认证、模型不可解析 | 拒绝，不修改任何状态 |
| ACP 协议无共同版本 | Core 不可用；不猜测协议 |
| ACP 连接无可用的 Session 槽位 | 明确拒绝；首版不隐藏排队 |
| Prompt 已发出后连接断开 | 结果以错误/未知返回；不自动重试 |
| 取消在终态前超时 | 标记中断/未知；不报告 completed/aborted |
| 权限服务不可用 | fail-closed，不自动允许 |
| 输出 schema 不支持 | Provider 不声明能力；官方工具在调用前拒绝 |
| 重复 Provider 名或工具名 | 配置校验失败，不覆盖已有注册 |
| 官方已有相同 Provider | 优先使用官方，不注册重复实现 |
| 插件卸载时有运行中的 Subagent | 交给官方清理语义；Provider 的 `dispose` 幂等取消并释放资源 |
| ACP 原生子会话出现 | 属于外部 Agent 内部执行，不作为 DSH Subagent 管理 |

### 8.2 安全不变量

1. DSH 是权限、工作区、模型和凭证的唯一权威；外部 Core 不能通过 Prompt 改变这些规则。
2. 凭证不进入 CoreDescriptor、ACP 消息、Link、诊断文本或日志。
3. 子任务的权限是父会话策略的子集；不能因为“子任务”自动提权。
4. 任何超出父 Core 白名单、Core Profile 或会话信任等级的调用都必须拒绝。
5. ACP v1/v2 的客户端文件/终端能力必须按实际协议版本分别处理；不能拿 v1 的中介能力假设 v2 也有。
6. 未知 ACP 更新、未知扩展字段保留但不执行；不把未知字段当作权限或路由指令。
7. 不把场景说明配置给 Core 自写；生效 Profile 由 DSH 管理员/用户配置。
8. 不允许 DSH 在结果未知时自动重试，避免重复副作用。

### 8.3 可观测性

插件需要记录（脱敏后）：

- 选择的 Core、Provider 名、父 Core、官方 activation ID；
- ACP 协议版本、连接/Core 版本、模型解析结果摘要；
- Core 拒绝或不可用的原因；
- ACP 进程退出、连接断开、取消和结果未知；
- 权限请求归属和结果（不记录敏感参数）。

不新建用户可见的 Subagent 对话记录；官方 activation/completion 语义仍是主记录。插件诊断数据不能混入 DSH 对话消息。

---

## 9. 实施阶段与验收

### Phase 0：盘点和验证

在写实现前确认：

1. 官方已安装的 SubagentProvider 列表，以及是否已有 ACP/Claude Code Provider；避免重复。
2. 官方 `dsh-tool-subagent` 和后续的 Core 选择工具，能否通过现有 Host Tool Bridge 暴露给 Claude、OpenCode、ACP 等外部主 Agent。
3. 第一个目标 ACP Agent 的真实协议版本、能力、会话并发、取消语义、权限、Client FS/Terminal、模型/模式选择。
4. 现有 Claude/OpenCode Driver 是否能提供不复用用户可见 DSH Session 的一次性 Core 执行路径；如果不能，确定最小的 Core 执行抽象，不能复制 Agent Loop。
5. Provider 发起的权限请求能否关联到 DSH 父会话并进入审批；不能关联时的 fail-closed 路径。
6. 官方 Provider 的结果/取消/完成通知在父 Agent 为外部 Driver 时的实际行为。

### Phase 1：ACP 主会话接入

- CoreDescriptor/Core Registry 扩展；
- ACP Core Manager（进程、连接、协商、Session）；
- ACP Driver/Runtime 接入现有 Driver Contract；
- 事件归一化、权限、取消、进程异常；
- 不做 Subagent，不做非空白会话切换。

### Phase 2：CoreSubagentProvider

- 为 ACP Core 实现官方 `SubagentProvider`；
- 复用 ACP Core Manager 的一次性执行；
- 注册官方 Provider，用方式 A 的官方工具跑通；
- 结果/取消/错误映射；
- 避免与官方已有 Provider 重复。

### Phase 3：场景 Profile 与选择入口

- SubagentProfile 配置和校验；
- 方式 A 的 toolName 生成与官方工具配置；
- 若需要，实现薄 `subagent_core` 选择工具；
- 父 Core 白名单、场景说明、可用性展示；
- 仍不做自动路由和自动回退。

### Phase 4：硬化与验收

- 权限/取消/连接断开/父会话结束/插件卸载；
- 官方 completion 通知与结果投递回归；
- 多 Session 并发与容量拒绝；
- 文档和兼容性检查。

### 验收清单

- [ ] ACP 主会话可以通过新会话创建并完成一次 Prompt，不触发第二套 DeepSeek/DSH 模型请求。
- [ ] 非空白会话无法切换 Core，行为与当前锁定规则一致。
- [ ] 官方 Subagent 的 activation、容量、深度、完成通知和 `SubagentResult` 未被替换或绕过。
- [ ] 模型可以通过官方 Subagent 工具选择一个 ACP Core。
- [ ] 每个 Core 的场景说明可配置，且只作为选择说明，不构成自动路由。
- [ ] 父 Core 白名单、禁用、未认证、不可用 Core 都会在启动前明确拒绝。
- [ ] 取消/连接断开/权限不可用的结果不会伪装成成功，也不会自动重试。
- [ ] 没有新增 DSH Child Session、Result Store、Scheduler 或 Workspace 隔离实现。
- [ ] 官方已有 Provider 不会被重复注册。
- [ ] 凭证不出现在配置记录、ACP 消息、Link、诊断或日志中。

---

## 10. 待验证事项

以下问题在实现前由 Phase 0 或 Spike 确认；本设计不把它们当作既成事实：

- 官方 0.4 实际安装并启用的 SubagentProvider 清单，以及官方 ACP Provider 的覆盖范围。
- 外部主 Agent 是否能看到并调用官方/选择器 Subagent 工具。
- ACP Agent 是否支持多个并发 Session，以及同 Core 主会话 + Subagent 并发的行为。
- ACP v2 Preview 的真实能力、权限和 Child Session 行为。
- CoreSubagentProvider 在父 Agent 为外部 Driver 时的权限归属和审批路径。
- 现有 Claude/OpenCode Driver 能否抽出一致的“一次性 Core 执行”而不引入第二个 Agent Loop。
- 官方完成通知在父 Provider/父 Agent 生命周期边界上的实际交付语义。

---

## 11. 决策记录

| 编号 | 决策 |
|---|---|
| D1 | ACP Core 只在新会话、空白会话 rebind 和 Subagent activation 中被选择；不做已有会话切换 Core。 |
| D2 | 主会话继续遵守现有 Driver Contract，ACP 不新增并行的 `sendPrompt` 顶层契约。 |
| D3 | Subagent 生命周期归官方 `ctx.subagents`；插件只实现 `SubagentProvider` 和可选选择工具。 |
| D4 | Core Subagent 是一次性外部执行，不声明 continuable，不创建 DSH 子会话。 |
| D5 | 每个 Core 的场景配置是模型选择说明 + 父 Core 白名单 + 运行前硬校验，不是自动路由。 |
| D6 | 优先复用官方已有 Provider；插件只补缺失的 Core 实现，禁止重复注册。 |
| D7 | 不新增 Result Store、Scheduler、Workspace 隔离、Child Session Manager。 |
| D8 | ACP v1/v2 使用独立 Adapter；协议能力和安全边界以协商结果为准。 |
| D9 | 模型和凭证始终通过 DSH Model Resolver / Credential 流程；Core 不能自行读取。 |
| D10 | 失败、取消、结果未知一律显式；不静默降级、不自动回退、不自动重发 Prompt。 |

---

## 12. 本轮实现状态（L3 ACP profile）

本轮把 ACP Core 从 L1 接入提升到 L3 能力目标。L3 采用第 12.2 节的 ACP native profile：ACP 没有 Claude 的 plugins/hooks 标准，因此这两个字段保持 `false` 并在 profile 中标为不适用，不用虚假的 `true` 换等级。

### 12.1 已实现

- **L1：ACP Driver 协议兼容**
  - 每个 ACP Core 以 `coreId` 注册为可选择的 Driver 条目，共享 ACP 实现；`Link.driverId` 当前等于 `coreId`。
  - NDJSON JSON-RPC over stdio、初始化/认证/能力协商、单连接多 Session、容量、native session 创建/恢复/关闭、进程异常清理。
  - Prompt、文本/思考流、工具调用、权限、取消、轮次完成、Canonical Event 与 DSH 投影。
  - 跨进程 restore/resume 保留 Link 与原生 Session，turn 编号连续。
- **L2：Host capability compatible**
  - **Host Tool Bridge**：复用 DSH Host Tool MCP Server，把 DSH 工具以 MCP Server 注入 ACP `session/new`/`session/resume`（Agent 支持 HTTP 时走 HTTP，否则走 ACP 必需的 stdio proxy）；工具调用经过 `ctx.tools.execute({ agent: facade })` 和 DSH 审批/策略。
  - **UserQuestions**：ACP `elicitation/create`（form 模式）映射到 DSH `ctx.userQuestions`，回答回写为 elicitation accept content。
  - **Model selection / effort**：`AcpModelSelectionController` 记录 DSH `model/selection`；下一 turn 通过 `session/set_model` 应用，reasoning effort 通过配置的 `session/set_config_option`（`effortConfigId`，默认 `reasoning_effort`）应用。支持 Core `models.mapping` 或 ACP Agent 公布的 modelId/name。
  - **Config options**：Core `configOptions` 在 Session 创建/恢复后通过 `session/set_config_option` 应用。
  - **Input**：文本、图片、文件附件；图片/文件通过 DSH attachment service 读取，文件映射为 ACP embedded resource（文本或 blob）。
  - **Approval/call correlation**：ACP `session/request_permission` → DSH ApprovalService，选择 allow_once/reject_once，不自动选择 allow_always。
  - **followupQueue/maintenance**：使用共享 ExternalAgentFacade 的 inbox/maintenance 表面。
  - **Steer / Inject**：活动 DSH turn 内排队，在 ACP 当前 prompt 完成后以新的 step 继续发送并保持同一 DSH turn。
  - **ACP v1 Client FS / Terminal**：广告 `fs/read_text_file`、`fs/write_text_file`、`terminal/*`；所有读写与命令均经过 DSH ApprovalService，终端进程归属 Session 并在 dispose 时清理。
  - **Extension hooks / plugins（partial）**：Core `hooks` 与 `plugins[].hooks` 可观察 adapter 生命周期（beforeTurn/afterTurn），`plugins[].mcpServers` 合并进 ACP Session MCP Server；不替代 DSH 权限/工作区/提问权威。
- **L3：ACP native runtime compatible**
  - `native.mcpServers`：Core `mcpServers` + DSH Host Tool MCP Server 注入 ACP Session。
  - `native.configSources`：Core config options 与 ACP session config option 应用路径。
  - `native.redaction`：ACP 事件、工具输出和 raw/control 记录在进入 DSH 投影前按配置的敏感 env 值和通用令牌模式脱敏。
  - `native.uiActivityProjection`：Canonical Event → DSH Transcript/Activity 投影。
  - `native.profile: 'acp'`；`deriveCompatLevel()` 对 ACP profile 返回 L3。
  - `manifest.compatLevel: 'L3'`。

### 12.2 ACP native L3 profile

为避免把 Claude 专有的 `plugins` / `hooks` 能力伪装成 ACP 标准能力，协议能力模型增加了 Runtime-native profile：

```text
L3 = L1 + L2 + 该 Runtime 适用的 native 项全部 true
```

ACP profile 要求：`configSources`、`mcpServers`、`redaction`、`uiActivityProjection`。

`native.hooks` 与 `native.plugins` 在 ACP manifest 中保持 `false`，ACP profile 不把它们计为 L3 前置条件；它们属于 ACP 协议没有标准对应项，而不是被忽略的实现缺口。

### 12.3 ACP 能力对齐与协议边界

Claude Code SDK 能力矩阵已对齐：ACP 在 session/events/tools/permissions/input/models/lifecycle/interaction/transcript/extension 上与 Claude Driver 一致或更强；`native.configSources`、`native.mcpServers`、`native.redaction` 由 ACP 适配层提供。下列内容是 ACP 版本/产品边界，不是 Claude SDK 能力缺口。

- **ACP v2 Adapter** 尚未实现；当前传输与能力协商实现 v1，配置不匹配版本会在初始化阶段 fail-closed。
- **ACP 原生 Child Session** 目前不投影为 DSH Subagent；Routed Subagent 使用官方 `ctx.subagents` 与独立 Child activation。
- **Plan/Mode/Command/Usage 等更新** 作为 `driver.raw` 保留，不伪造 DSH 语义。
- **官方每 Core 一个 `dsh-tool-subagent` 实例（方式 A）** 未自动挂载；Provider 已注册，默认挂载方式 B 的 `subagent_core`。
- **Claude/OpenCode Core 的 SubagentProvider** 已由插件注册，使用 driver-backed adapter（短生命周期子 DSH Session）；官方同名 Provider 仍优先，不被覆盖。
- **子任务工作区** 沿用官方 Subagent 的共享工作区，不提供隔离/补丁合并。
- **场景选择** 仍由模型显式选择 Core，没有自动路由/回退。

### 12.4 配置入口

```yaml
subagentCoreSelection:
  enabled: true          # 全局开关；false 时不注册 Core SubagentProvider 与选择工具
  toolName: subagent_core
acp:
  cores:
    - id: acp.gemini
      displayName: Gemini (ACP)
      command: gemini
      args: ["--experimental-acp"]
      protocolVersion: 1
      maxSessions: 4
      configOptions:
        flavor: default
      models:
        mapping:
          dsh-provider/fast: agent-model-fast
      mcpServers: []
      subagent:
        enabled: true
        provider: core.acp.gemini
        description: "Gemini ACP Core"
        whenToUse:
          - "代码审查和长文本分析"
        avoidWhen:
          - "直接修改代码"
        allowedParentCores: [native, claude, opencode]
        permission: inherit
claude:
  driverId: claude
  subagent:
    enabled: true
    provider: core.claude
    description: "Claude Code (Agent SDK)"
    whenToUse:
      - "需要 Claude Code 工具链的实现任务"
    avoidWhen:
      - "只做轻量文本改写"
    allowedParentCores: [native, acp.gemini, opencode]
openCode:
  driverId: opencode
  subagent:
    enabled: true
    provider: core.opencode
    description: "OpenCode (Embedded SDK)"
    whenToUse:
      - "需要 OpenCode 嵌入式 SDK 的实现任务"
    avoidWhen:
      - "只需要单次只读分析"
    allowedParentCores: [native, acp.gemini, claude]
```

### 12.5 测试覆盖

- ACP JSON-RPC/进程/权限/取消/崩溃/容量/native resume：`test/drivers/acp-core.test.mjs`
- ACP 更新到 canonical 映射、输入附件、模型映射、stdio MCP proxy：`test/drivers/acp-updates.test.mjs`、`test/drivers/acp-input.test.mjs`、`test/drivers/acp-mcp-proxy.test.mjs`
- 真实 DSH 0.4 主机上的 ACP 主会话、工具投影、Host Tool Bridge、UserQuestions、模型/config、脱敏、取消、resume：`test/drivers/acp-driver.test.mjs`
- Provider/Profile/Selector 与真实 DSH Provider 注册接缝：`test/subagent/core-subagent.test.mjs`、`test/subagent/plugin-subagent-registration.test.mjs`
- 通用 subagent 选择器 + 非 ACP fake adapter + 真实官方 `ctx.subagents` / 工具注册：`test/subagent/real-dsh-generic.test.mjs`
- 真实官方 `ctx.subagents` activation + 真实工具注册 + ACP provider：`test/subagent/real-dsh-subagent.test.mjs`
- 真实 Claude Code 父 Core / 子代理目标：`test/subagent/real-dsh-claude-parent.test.mjs`、`test/subagent/real-dsh-claude-target.test.mjs`
- 真实 OpenCode 父 Core / 子代理目标（mock LLM + OpenCode 2.6.7）：`test/subagent/real-dsh-opencode-parent.test.mjs`、`test/subagent/real-dsh-opencode-target.test.mjs`
- 可选真实 Pi E2E（Need `DSH_LIVE_PI_E2E=1` + Pi/pi-acp）：`test/subagent/live-pi-e2e.test.mjs`
- ACP L3 能力 Profile 与 L3 推导：`test/drivers/acp-core.test.mjs`

### 12.6 Subagent 自选 Core 能力抽离

`subagent 自选 core` 已从 ACP 中抽离为独立、可测试的通用层：

| 模块 | 职责 |
|---|---|
| `src/subagent/profile.mjs` | 通用 `SubagentProfile` 归一化、profile 目录、重复 Core/Provider 校验 |
| `src/subagent/errors.mjs` | 通用 `SUBAGENT_NOT_ALLOWED` / `SUBAGENT_ADAPTER_INVALID` 错误 |
| `src/subagent/selector.mjs` | `subagent_core` 选择工具、profile 过滤、父 Core 白名单、显式 Core 校验 |
| `src/subagent/registration.mjs` | 从 Core 条目注册官方 SubagentProvider + 单个选择工具，处理禁用/已有 Provider/失败隔离 |
| `src/subagent/provider.mjs` | 通用的一次性 `CoreSubagentProvider`，只依赖注入的 `adapter.run()` |
| `src/drivers/acp/subagent-adapter.mjs` | ACP 专属的一次性执行适配（prompt 转换、审批、模型映射、`runOneShot`） |
| `src/subagent/driver-adapter.mjs` | Claude/OpenCode 等 Standard Driver 的一次性适配：通过现有 Driver 创建临时子 Session、执行一次并回收 |

新增 Core 时只需提供一个 `adapter.run({ request, profile, parentCore })`，无需再实现 Subagent 选择、Provider 注册、父 Core 校验或官方 selection 工具。

通用能力的验证范围与结果见 `docs/2.1/subagent-core-selection-validation.md`；该报告明确不包含
ACP 实现，ACP 仅作为独立 adapter 回归。

### 12.7 Dock 设置 UI

- 每个支持子代理的驱动卡片增加“允许作为子代理”开关，默认打开；开关状态持久化在
  `ui-config.json` 的 `subagentEnabled`（按 driverId 映射），插件启动时按该状态注册或跳过
  Provider。
- 运行时切换由 `attachSubagentCoreSelection()` 返回的控制器完成：关闭时注销该 Core 的
  官方 Provider 并重建 `subagent_core` 工具，重新打开时恢复；不修改配置文件。
- 设置页不再展示“会话驱动选择”列表；状态改为默认每 2 秒自动刷新，不再需要手动刷新按钮。



### 12.8 启动期 auto-resume 竞态

DSH 的 `session-auto-resume` 可能在插件捕获官方 AgentLoop 期间调用 `ctx.agents.resume()`。
如果此时宿主工厂槽仍为空，会得到 `no agent factory registered (load an agent-loop plugin)`。

修复方式：公开入口 `src/index.mjs` 在动态导入 DSH 依赖插件前，先通过
`src/boot-factory.mjs` 同步安装一个 boot factory。它只做一件事：等待 `dockReady`，
然后把 `start(ownerCtx, request)` 转发给初始化完成的 Dock。插件成功初始化后 resolve
`dockReady` 并设置 `dock.factoryAttached = true`；初始化失败时 reject，插件 fiber 回滚并
清除工厂槽。这样 auto-resume 在启动窗口内会等待，而不是立即失败。
