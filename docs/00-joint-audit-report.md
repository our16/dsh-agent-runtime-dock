# 00 · 联合审计报告：dsh-loop-dock × relay-dsh-plugin-claude

> **文档状态**：设计 / 审计结论，不代表任何功能已经实现。
> **版本基准**：本机实测 DeepSeek Harness Desktop **0.3.0-rc.5**（以下所有 0.3 API 均来自解包的 `@deepseek-ai/*` 源码）。
> **版本冲突说明**：用户旧文本中的 “0.2.0-rc.5” 与本机实测冲突；除非另行指定，本文一律以 **0.3.0-rc.5** 为准。`F:\github\deepseek-harness`（0.2.0-rc.1）仅作历史参考，不作依据。
> **审计纪律**：本报告只读源码，不修改两个仓库的生产代码，不安装依赖。文中每条结论都区分「已实现 / 部分实现 / 尚未实现 / 设计」并附源码依据。

---

## 1. 结论摘要

1. **两个插件都还不能在 0.3.0-rc.5 上直接作为“多 Agent Runtime 平台”运行**：
   - `dsh-loop-dock`（v0.1.0）在 0.3 下存在**确定性装载/运行断点**（vendored loop 导入不存在的导出、`sessionPersistence.inspect()` 已不存在、`list()` 返回结构变化、`AgentFactory` 新增 `createFromData` 未实现/未校验）。它“接管唯一 AgentFactory”的定位是对的，但实现基于 0.1.0-rc.6。
   - `relay-dsh-plugin-claude`（v0.2.5-rc.1）在 0.1.x 上成熟，但当前形态是 **L0 模型适配层**：通过 `LlmAdapter` 注册 `relay-claude` provider + 拦截 `llm/stream`，借用官方 AgentLoop 运行，不是完整的 Agent Driver 替换。它在 0.3 下有多个明确断点（`tools.execute` 旧签名、`sessionPersistence.list()` 结构、`~/.dsh/.agent-presets` 旧预设机制、事件类型运行时注册等）。
2. **0.3 的唯一 AgentFactory 槽位与官方 AgentLoop 的私有内部控制流**是“新插件开发”的核心技术约束：
   - `ctx.agents.setFactory(factory)` 只允许注册一次（已注册再注册直接抛错）。
   - 官方 `AgentLoop` 在 `Service.init` 里自动 `setFactory(this.factory)`；`ReactLoopAgent` 未被包导出。
   - 因此“在官方 AgentLoop 之外再接管工厂、同时保留官方 loop 作为 native driver”需要**捕获/代理官方工厂**或**自带完整 native driver 实现**，两者都尚未实验验证（列入 M0/M1 验证项）。
3. **架构方向**（与既定三项原则一致）：
   - Loop Dock（或新插件中的 Dock 层） = 唯一 AgentFactory、Driver 注册/选择/生命周期/路由层；
   - Driver = 外部 Agent Runtime（Claude Code / OpenCode / Pi）或 DSH Native Driver 的执行适配层；
   - 三个必须先解决的契约问题（Session 所有权、Host Tool Bridge、统一事件语义）已在 `01-agent-driver-contract.md` 中给出可执行定义；
   - 兼容等级从 **L1 起算**：L1 Driver Protocol Compatible → L2 Host Capability Compatible → **L3 Native Runtime Compatible**；**L0 为模型适配层，不计入 Driver 兼容等级**。relay 现状 = L0。
4. **重要新发现**：0.3.0-rc.5 官方（且已安装在本机 desktop profile）提供了 `@deepseek-ai/dsh-subagent-claude-code`，以官方 `SubagentProvider` 形式提供**一次性、无人值守的 Claude Code 子 Agent**。它证明了 0.3 的 `dsh-subagent` 扩展点可用，但它**不是**独立 Session 的 Agent Driver（`persistSession:false`、不复用原生会话、不接管对话），不能替代 Claude Driver，只适合作为“委托型子任务”能力补充。

---

## 2. 审计范围、基准与方法

### 2.1 审计对象

| 对象 | 位置 | 版本 | 说明 |
|---|---|---|---|
| `dsh-loop-dock` | `D:\project\dsh-agent-loop\dsh-loop-dock` | 0.1.0 | 多 loop / driver dock，旧版 0.1.0-rc.6 体系 |
| `relay-dsh-plugin-claude` | `D:\project\dsh-agent-loop\relay-dsh-plugin-claude` | 0.2.5-rc.1 | Claude Code 接入 DSH 的成熟实践 |
| DSH 0.3.0-rc.5（权威） | `C:\Users\<USER>\AppData\Local\Temp\opencode\dsh-0.3.0-rc.5-asar\dsh\node_modules\@deepseek-ai\` | 0.3.0-rc.5 | 本机 Desktop 解包后的全部 `@deepseek-ai/*` 源码 |
| `@deepseek-ai/dsh-subagent-claude-code` | `C:\Users\<USER>\.dsh\profiles\desktop\node_modules\@deepseek-ai\dsh-subagent-claude-code` | 0.3.0-rc.5 | 本机已安装的官方 Claude Code 子 Agent provider |
| F:\github\deepseek-harness | 旧版 0.2.0-rc.1 | 0.2.0-rc.1 | 仅历史参考，不作结论依据 |

### 2.2 方法

- 只读源码（`read` / `Select-String`），不安装依赖、不运行两个仓库测试。
- 对 0.3 的契约以源码中的类型声明、实现与注释为准，尤其关注 `dsh-agent`、`dsh-agent-loop`、`dsh-tools`、`dsh-session*`、`dsh-user-approval`、`dsh-user-questions`、`dsh-subagent`、`dsh-cordis-host-runner/src/api-catalog.ts`。
- 本机 Node 位于 `C:\Users\<USER>\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe`（v24.22.3），仅在“新插件 M0 原型”自测中使用。

### 2.3 与前期报告的差异

- 前期《两个 DSH 插件适配 0.3.0-rc.5 分析报告》已确认：relay 迁移面较小、dock 在 0.3 下确定性无法运行。本次联合审计进一步确认了 relay 的**额外断点**（会话导入路径、预设安装、`tools.execute`、自定义事件注册），以及 relay 在架构上属于 **L0**、不满足“单 Loop 控制”的 L2/L3 要求。
- 兼容等级命名：早期报告中的 “Native Compatible” 统一更名为 **L3 Native Runtime Compatible**。

---

## 3. 现状架构与目标架构

### 3.1 现状（两个插件各自为战）

```
┌──────────────────────── DSH Host 0.3.0-rc.5 ─────────────────────────┐
│  ctx.llm  ctx.tools  ctx.sessions  ctx.sessionPersistence  ctx.approval│
│  ctx.agents (唯一 AgentFactory 槽位)   ctx.agentPresets ...            │
└───────────────▲────────────────────────────────────▲─────────────────┘
                │ setFactory(dock) 仅 createAgent/resume │ registerAdapter(relay-claude)
                │ (缺 createFromData，0.3 断点集中)       │ + on('llm/stream') 拦截
┌───────────────┴───────────────┐        ┌───────────────┴──────────────────────┐
│ dsh-loop-dock 0.1.0           │        │ relay-dsh-plugin-claude 0.2.5-rc.1    │
│  - LoopDock / LoopRegistry    │        │  - ClaudeDshAdapter extends LlmAdapter │
│  - 唯一 setFactory 直接接管    │        │  - 仍依附官方 agent-loop + relay-claude│
│  - vendored 0.1 headless loop │        │    preset                             │
│  - selection 绑定写进          │        │  - ClaudeSessionRuntime (原生会话)     │
│    agent-preset/selected 的    │        │  - canUseTool → DSH approval          │
│    data.agentLoopDock         │        │  - Claude 内部工具只写 activity 事件    │
│  - loop 级策略复用单一 driver   │        │  - 0.1 的 MCP 工具桥 / 会话导入 / 预设  │
└───────────────────────────────┘        └───────────────────────────────────────┘
```

**现状问题**：

1. 两者能力模型不兼容：dock 是“工厂接管者”，relay 是“官方 loop 上的模型/工具拦截器”，无法直接拼装。
2. dock 的 driver 契约过窄（仅 `createAgent/resume`），缺 `createFromData` 与 `manifest/capabilities`，无法表达 OpenCode / Pi / Claude 的能力差异，也无法做 L1/L2/L3 验收。
3. relay 借用官方 loop，却在 `LlmAdapter.stream()` 内部驱动 Claude SDK 的完整 tool loop，形成**双环风险**（DSH loop 认为自己在做一次模型调用，Claude 内部又跑一套工具环）；同时 Claude 原生工具事件不进入 DSH 的 `tool/call` + `tool/result` 规范事件，只写自定义 `relay-claude/activity`。
4. 自定义事件通过运行时 `KNOWN_SESSION_EVENT_TYPES.add('relay-claude/activity')` 写入，违反 0.3 的 `ignorable` 插件记录设计（0.3 明确注释“event-name registration was rejected”）。

### 3.2 目标架构（统一 Runtime Orchestration Platform）

```
┌───────────────────────────── DSH Host 0.3.0-rc.5 ─────────────────────────────┐
│  Session Store / Projections / AgentRegistry / Approval / UserQuestions /      │
│  ToolsService / SystemPrompt / LLM / Workspace / Title / WebServer / UI Client │
│                                                                                │
│  唯一 AgentFactory 槽：ctx.agents.setFactory(DockFactory)                       │
└───────────────────────────────▲────────────────────────────────────────────────┘
                                │ createAgent / resume / createFromData
┌───────────────────────────────┴────────────────────────────────────────────────┐
│  Agent Runtime Dock（Loop Dock 的 0.3 后继；新插件或升级后的 dock）               │
│  ┌─────────────┐ ┌──────────────┐ ┌────────────────┐ ┌───────────────────────┐ │
│  │ DriverRegistry│ │ Selection/   │ │ Agent Scaffold │ │ Host Tool Bridge      │ │
│  │ 能力/等级校验  │ │ Binding 持久化│ │ (DSH Agent 面) │ │ ctx.tools.execute     │ │
│  └─────────────┘ └──────────────┘ └────────────────┘ └───────────────────────┘ │
│  ┌──────────────────────────────────────────────────────────────────────────┐  │
│  │ Canonical Event Bus（envelope: sessionId/driverId/nativeSessionId/eventId │  │
│  │ /timestamp/nativeRef）+ Session Link Store（plugin: 可忽略记录 + 索引）     │  │
│  └──────────────────────────────────────────────────────────────────────────┘  │
└───────┬──────────────────────────────┬───────────────────────────────┬─────────┘
        │ Driver Contract (L1/L2/L3)   │                               │
┌───────▼────────────┐   ┌─────────────▼──────────┐   ┌────────────────▼─────────┐
│ Native Driver       │   │ Claude Code Driver     │   │ OpenCode / Pi Driver     │
│ (官方 AgentLoop     │   │ (从 relay 抽取：SDK    │   │ (各自原生 session/server │
│  factory 代理或自带) │   │  query/canUseTool/     │   │  事件与权限适配)          │
│                     │   │  原生会话恢复/导入)     │   │                          │
└─────────────────────┘   └────────────────────────┘   └──────────────────────────┘
        │                          │                              │
        ▼                          ▼                              ▼
   DSH 原生执行流            Claude Code 原生 Runtime        OpenCode / Pi 原生 Runtime
```

**目标职责边界**：

| 层 | 拥有 | 不拥有 |
|---|---|---|
| DSH Host | Session 外层身份、Header、事件日志顺序、投影、UI、Workspace 归属、标题、审批/提问 UI、工具注册与执行管线、模型选择投影 | 外部 Runtime 内部执行循环 |
| Dock / 新插件 | 唯一 AgentFactory；Driver 注册/选择/路由/生命周期；把 Driver 会话桥接成合法的 DSH `Agent`；统一事件规范化与持久化；Host Tool Bridge；权限策略合成 | Driver 的业务实现；外部 Runtime 内部状态 |
| Driver | 一个外部（或 native）Runtime 的接入实现：创建/恢复/发送/中断/释放、原生会话链接、原生事件到 canonical 事件的映射、模型/权限配置透传 | 核心 Factory 管理、DSH Session 持久化、跨 Driver 选择 |
| 原生 Runtime（Claude/OpenCode/Pi） | 原生会话存储、原生 transcript、原生工具循环、原生配置/插件/hooks | DSH 外层身份与展示 |

> 关键红线：同一个 Session 的任何时刻只能有一个 Loop 控制者。外部 Driver Session 中，官方 `ctx.llm.stream` 不得被调用；Native Driver Session 中，外部 Runtime 不得被调用。该不变量纳入 L1 自动化测试。

---

## 4. 模块依赖（现状 → 目标）

### 4.1 现状依赖问题

| 现状依赖 | 问题 | 目标 |
|---|---|---|
| `dsh-loop-dock` → `vendor/dsh-agent-loop-headless`（0.1 副本） | 副本与 0.3 官方 loop 偏离；导入 0.3 不存在的导出 | 不再 vendored 0.1 代码；Native Driver 走“官方 factory 代理”或 0.3 同版本适配 |
| `dsh-loop-dock` → `agent-preset/selected.data.agentLoopDock` | 复用官方 preset 事件的非标准字段 | 专用 `plugin:` 可忽略记录或投影 |
| `relay-dsh-plugin-claude` → 官方 loop + `relay-claude` preset | 用官方 loop 驱动 Claude SDK，双环 | Driver 接管 Session 执行；不在 `llm/stream` 里隐藏完整 Agent |
| `relay` plugin-sdk 内部 `CapabilityRegistry` | 与 DSH 的 Cordis 服务/插件机制并行的一套小体系 | 保留为内部组织方式可以，但对外契约统一到 Driver Contract，不新增第二套插件运行时 |
| 两个仓库互不依赖 | 正确 | 保持：新 Dock 不依赖 Claude 插件内部代码；Claude Driver 只依赖 `agent-driver-contract`（类型/辅助） |

### 4.2 目标包依赖

```
@deepseek-ai/dsh-* (0.3.0-rc.5, peer)
        ▲
        │
dsh-agent-runtime-dock（新插件 / Dock 层）
  ├─ agent-driver-contract（纯类型/校验/事件常量，可独立发布或内嵌）
  ├─ driver-dsh-native（官方 AgentLoop factory 代理）
  ├─ driver-claude（后续：从 relay 抽取，依赖 @anthropic-ai/claude-agent-sdk）
  ├─ driver-opencode（后续）
  └─ driver-pi（后续）
```

- Dock 不 import 任意具体 Driver；Driver 通过 `ctx.agentRuntimeDock.registerDriver(driver)` 注册，并在自身插件 `inject` 中声明 `agentRuntimeDock`。
- Claude Driver 不 import Dock 内部；通过 Host Bridge 接口（`ctx.agentRuntimeDock.hostFor?` 或注入的 `DriverHost`）拿到工具、审批、会话、事件能力。
- 保留“不把 Claude 业务代码搬进 Dock、也不让 Dock 反向依赖 Claude 插件”的边界。

---

## 5. 能力矩阵

图例：✅ 已实现；🟡 部分实现；❌ 尚未实现；🧭 设计目标；⚠️ 0.3 下有断点。

### 5.1 现状能力对比

| 能力 | dsh-loop-dock 0.1.0 | relay-dsh-plugin-claude 0.2.5-rc.1 | DSH 0.3 官方能力 | 目标归属 |
|---|---|---|---|---|
| 接管唯一 AgentFactory | ✅ `ctx.agents.setFactory(dock)`（`src/index.mjs:94`），但只校验 `createAgent/resume`（`src/hub.mjs:90-99`）⚠️ 缺 `createFromData` | ❌ 不接管，依附官方 loop | ✅ 官方 `AgentLoop` 自动注册 | Dock |
| 多 loop / 多 driver 注册与选择 | ✅ LoopRegistry / 选择器 / 绑定 | ❌ 单 Claude provider | 预设选择 `agent-presets` | Dock |
| 每 Session 独立选 Driver | 🟡 有 `presetLoops/sessionLoops` 与 `agent-preset/selected` 绑定；但绑定写法在 0.3 不合规 ⚠️ | ❌ preset 维度固定 `relay-claude` | 🟡 `agent-preset` 选的是预设组合，不是 driver | Dock |
| 持久化恢复（resume） | 🟡 `_inspectPersisted` 调 `sessionPersistence.inspect()`（`hub.mjs:349`）0.3 无此方法 ⚠️；`list()` 判 `header?.id`（`hub.mjs:377-387`）⚠️ | 🟡 自建 `ClaudeLinkStore` DSH→Claude 映射 + `sessionPersistence.list()` 用 `header.id`（`dsh-import-target.js:73`）⚠️；`meta.createdAt` 0.3 已排除（`dsh-import-target.js:36`）⚠️ | ✅ `SessionPersistence.create/open/flush/stat/list`，`list()` 返回 `SessionPersistenceSnapshot[]` | Dock + Driver |
| 原生 Session 关联/恢复 | ❌（无外部 runtime） | ✅ DSH sessionId ↔ Claude sessionId；`links` Map + JSON 文件（`claude-adapter.js:134-170`，`claude-link-store.js`）；resume 失败保留原 binding | 🟡 无外部 runtime 概念 | Driver（Dock 持久化 Link） |
| 原生会话导入（Claude → DSH） | ❌ | ✅ SDK `listSessions/getSessionInfo/getSessionMessages` + seed 重建（`sdk-client.mjs:42-67`，`dsh-import-target.js:80+`）⚠️ 0.3 导入路径多处断点 | ✅ seed / `createFromData` / fork 能力齐全 | Driver + Dock |
| 流式消息/思考投影 | 🟡 vendored loop 的 LLM 流 | ✅ Claude SDK stream_event + assistant/user 消息归一化（`sdk-client.mjs:411-494`） | ✅ `StreamChunk` / `assistant/message` / `assistant/attempt` | Driver 映射 → Dock 落事件 |
| 外部 Runtime 内部工具事件 | ❌ | 🟡 仅 `item/started` / `item/completed` → `relay-claude/activity` 自定义事件（`claude-adapter.js:399-449`）；不进 `tool/call`+`tool/result` | ✅ `tools.execute` 在带 `log` 时写规范 `tool/call`+`tool/result`（`dsh-tools/src/batch.ts`） | Driver 产出 canonical 事件；Host 工具由 Bridge 落规范事件 |
| 把 DSH 工具暴露给外部 Runtime | ❌ | ✅ Claude SDK 进程内 MCP server “dsh” + `mcp__dsh__*`（`sdk-client.mjs:357-380`）；但 `executeDshTool` 调旧 `ctx.tools.execute({callId,name,arguments,agent,signal})`（`claude-adapter.js:249-269`）⚠️ | ✅ 批量 `execute(ToolBatchInput): Promise<ToolBatchResult>`（`dsh-tools/src/registry.ts:52-85`，`src/index.ts:556-580`） | Host Tool Bridge |
| 审批（approval） | ❌（loop 自带工具审批透传） | ✅ `canUseTool` → runtime request → `ctx.approval.request({agent,toolName,reason,signal})`（`claude-tools.js:11-24`）⚠️ 未传 `callId`；CLI 后端降级为 `--permission-mode` | ✅ `ApprovalService.request` 必须在打开的 turn 内；支持 `callId`；结果 `allowed-once/rejected/cancelled/unavailable`（`dsh-user-approval/src/index.ts:57,129-144,239-254`） | Host（Dock 合成策略、Driver 转发请求） |
| 用户提问（userQuestions） | ❌ | ✅ `tool/requestUserInput` → `ctx.userQuestions.ask`（`claude-tools.js:25+`） | ✅ `UserQuestionService.ask`（`dsh-user-questions/src/index.ts:361`） | Host |
| 权限策略推导 | ❌ | ✅ 从 `sandbox/mode`、`approval/policy`、`permission/preset` 推导 Claude `sandbox`/`approvalPolicy`（`claude-adapter.js:604-613`） | ✅ 三类事件均为 0.3 已知事件 | Dock 合成 → Driver 透传/桥接 |
| 多模态输入 | ❌ | ✅ SDK 后端支持 png/jpeg/gif/webp 图片；CLI 后端拒绝图片与 DSH 工具（`cli-client.mjs:47-60`） | ✅ `UserMessage` content blocks、attachments 服务 | Driver + Host |
| 模型列表/选择 | 🟡 PingAdapter/配置 | ✅ 静态 sonnet/opus/haiku + `installModelSelection` 客户端选择自动切换（`model-selection.mjs`） | ✅ 模型选择投影 `model/selection` | Dock/Host 选择；Driver 提供目录 |
| 自定义事件合规性 | 🟡 写 `agent-preset/selected` 的附加字段 | ⚠️ 运行时 `KNOWN_SESSION_EVENT_TYPES.add('relay-claude/activity')` 写非 `ignorable` 事件 | ⚠️ 0.3 改为 `plugin:${string}` + `ignorable:true`（`appendPluginRecord`，`dsh-session-store`） | Dock/Dock 投影 |
| 预设（preset）接入 | 🟡 依赖旧 `presetLoops` 映射 | ⚠️ `installManagedPreset` 写 `~/.dsh/.agent-presets/relay-claude` | ✅ `ctx.agentPresets.register()` / `@deepseek-ai/dsh-agent-preset` 行（`dsh-agent-preset/src/index.ts:11-28`） | Dock（预设声明） |
| Web 客户端 | ⚠️ `dsh.client.inject` 含 0.3 已不存在的 `@deepseek-ai/dsh-client-runtime` | 🟡 自定义 activity 视图、会话导入 UI、模型选择；client 依赖 0.1 接口，需核对 | ✅ 新 client 模块体系（`dsh-client-modules`、`dsh-package-manifest`） | 后续 UI 里程碑 |
| Subagent / 委托 | ❌ | ❌（未发现 `parentSession/delegationDepth/SubagentTask` 支持） | ✅ `dsh-subagent`（spawn/fork in-process）+ 官方 `dsh-subagent-claude-code` | Dock 后续 |
| 双环隔离 | ❌（loop 即唯一环） | ❌ 官方 loop 外再套 Claude SDK tool loop | ✅ 0.3 提供 `AgentFactory` + `agent/created` 等完整契约 | Dock 强制不变量 |

### 5.2 关键源码依据（摘要）

- **dock**
  - `src/index.mjs:25` inject 仅 `['agents','sessions','llm','tools','systemPrompt']`；0.3 `AgentLoop` 还 inject `sessionProjections`、`sessionData`（`dsh-agent-loop/src/index.ts:181-184`）。
  - `src/index.mjs:94` `ctx.effect(() => ctx.agents.setFactory(dock), ...)`。
  - `src/hub.mjs:90-99` `assertDriver` 仅校验 `createAgent`、`resume`。
  - `src/hub.mjs:345-363` `_inspectPersisted` → `persistence.inspect(sessionId)`；0.3 `SessionPersistence` 只有 `create/open/flush/stat/list`（`dsh-session-persistence/src/index.ts:180-233`）。
  - `src/hub.mjs:377-387` `_hasPersistedSession` → `persistence.list()` 后 `header?.id === sessionId`；0.3 `list()` 返回 `SessionPersistenceSnapshot[]`，id 在 `snapshot.header.id`。
  - `src/selection.mjs:20-21,90-96,198-234` 绑定事件与 resume 校验；`src/config.mjs:110-141` 配置规范。
  - `vendor/dsh-agent-loop-headless/index.js:18-24`：从 `@deepseek-ai/dsh-session` 导入 `SessionPreparation`（0.3 中该导出在 `@deepseek-ai/dsh-session-store`），从 `@deepseek-ai/dsh-tools` 导入 `TOOL_RUNTIME_SCHEDULER`（0.3 已无此导出）。
- **relay**
  - `dsh-plugin.js` `createDshClaudePlugin`：`ctx.llm.registerAdapter([CLAUDE_PROVIDER], adapter)`；`llm/stream` 拦截仅对 `adapter.servesAgent(agent)`；监听 `agent/created`、`agent-preset/selected`、`agent/disposed`；`installClaudeSessionEventType()` 改 `KNOWN_SESSION_EVENT_TYPES`。
  - `claude-adapter.js:8-10` `CLAUDE_PRESET/CLAUDE_PROVIDER/CLAUDE_ACTIVITY_EVENT`；`:77-86` 仅当 `effectivePreset(session) === 'relay-claude'` 才服务；`:249-269` 旧 `tools.execute` 签名；`:280` `runtime.sendMessage(...)`；`:399-449` 仅写 activity 事件；`:604-613` 权限推导。
  - `sdk-client.mjs:151-183` Claude SDK `query()` 选项（`resume/sessionId`、`canUseTool`、`mcpServers`、`hooks`、`thinking`）；`:185-209` `canUseTool` → runtime request；`:357-380` 进程内 MCP 工具桥；`:411-494` SDK 消息归一化；`:572-577` permissionMode 映射。
  - `cli-client.mjs:47-60` CLI 后端拒绝图片与 `dshTools`；`plugin.mjs:63-72` backend `auto` 为 SDK 主 + CLI 回退。
  - `host-plugin.js:28` `installManagedPreset`；`preset.js:5-20` 写 `~/.dsh/.agent-presets/<id>`。
  - `dsh-import-target.js:28-39` create/resume 传 `meta.createdAt`；`:70-77` `loadPersistedIds()` 用 `list().map(header => header.id)`。
  - `package.json`：version `0.2.5-rc.1`；peerDependencies 仅覆盖 0.1.x 分支（不含 0.3）。
- **0.3 官方**
  - `dsh-agent/src/index.ts:67-178` 创建/恢复/从数据 Options；`:193-196` `AgentHandle`；`:204-250` `AgentFactory`（三方法）；`:290` `AgentRegistry extends Service`；`:421-430` `setFactory` 已注册抛错。
  - `dsh-agent/src/runtime-types.ts:190-273` `Agent` 运行时面（`options/session/model/inbox/status/ctx/cancel/whenIdle/runMaintenance/send/followup/steer/inject`）；`:276-337` 生命周期/收件箱事件；`:351` `agent/pre-step`；`:374` `agent/request`。
  - `dsh-agent-loop/src/index.ts:181-223` 类/注入/init 自动 `setFactory`；`:233-430` `initializeAgent`；`:478-620` `createAgent/createFromData/resume/resumeWith`（均为私有/内部路径）。
  - `dsh-tools/src/registry.ts:52-85` `ToolBatchInput/ToolCallResult/ToolBatchResult`；`dsh-tools/src/index.ts:556-580` `execute()`；`dsh-tools/src/batch.ts` `executeToolBatch` 与 `BatchSettlement` 在 `input.log` 存在时写 `tool/call`/`tool/result`。
  - `dsh-session-persistence/src/index.ts:51+` `SessionPersistenceSnapshot`；`:180-233` 抽象方法。
  - `dsh-session-store/src/index.ts:115+` 插件记录校验；导出 `appendPluginRecord`、`pluginRecordOf`；0.3 `dsh-session` 注释明确“event-name registration was rejected”。
  - `dsh-user-approval/src/index.ts:57` outcomes；`:129-144` `ApprovalRequest`（含可选 `callId`、`signal`）；`:239-254` 必须在打开的 turn 内。
  - `dsh-user-questions/src/index.ts:361` `ask`。
  - `dsh-llm/src/index.ts:186+` `LlmAdapter`；`:383+` `registerAdapter`；`types.ts:496-509` `StreamChunk`。
  - `dsh-subagent/src/types.ts:294+` `SubagentProvider`。
  - `dsh-subagent-claude-code/src/run.ts:236+`、`:318-362`：`query` 以 `persistSession:false`、禁用用户提问、`permissionMode` 等运行；`README.md`：一次性、无人值守、原生会话不延续。

---

## 6. 0.3.0-rc.5 兼容性断点清单与方案

> 状态列：A = 确定性断点（0.3 下无法工作/装载）；B = 行为/契约变化需适配；C = 设计上不再合规（可运行但违反 0.3 扩展规范）。

| # | 组件 | 断点 | 依据 | 级别 | 方案 |
|---|---|---|---|---|---|
| 1 | dock | vendored `dsh-agent-loop-headless` 从 `@deepseek-ai/dsh-session` 导入 `SessionPreparation`，0.3 该导出在 `dsh-session-store` | `vendor/dsh-agent-loop-headless/index.js:21`；`dsh-session-store/lib/index.js` 导出；`dsh-session` 无此导出 | A | 废弃 0.1 vendored 副本；Native Driver 改为代理官方 factory 或按 0.3 源码重做适配 |
| 2 | dock | 导入 `TOOL_RUNTIME_SCHEDULER`，0.3 `dsh-tools` 已无此导出 | `vendor/.../index.js:24`；`dsh-tools/lib/index.js` 导出清单 | A | 同上；改用 `tools.execute` 管线 |
| 3 | dock | `sessionPersistence.inspect()` 已不存在 | `src/hub.mjs:349`；`dsh-session-persistence/src/index.ts:180-233` | A | 改用 `stat(id)` 或 `list()` + `snapshot.header`；恢复逻辑改为 `ctx.agents.resume` 语义 |
| 4 | dock | `persistence.list()` 元素为 `SessionPersistenceSnapshot`，不是 header | `src/hub.mjs:377-387`；`dsh-session-persistence/src/index.ts:51,233` | A | 改为 `snapshot.header.id`（建议同时校验 `formatStatus`） |
| 5 | dock | `AgentFactory` 必须有 `createFromData`；dock 只实现/校验 `createAgent/resume` | `dsh-agent/src/index.ts:204-250`；`src/hub.mjs:90-99`；`src/registry.mjs` driver 校验 | A | Dock 工厂与 Driver 契约都加入 `createFromData(ownerCtx, data, options)`；缺失即 `InvalidDriverError` |
| 6 | dock | 将 `agentLoopDock` 写进 `agent-preset/selected` 的 data | `src/selection.mjs:20-21,90-96`；0.3 事件 data 为 `{agentPreset: string}`（`dsh-agent-preset-registry/src/session.ts:36`） | B/C | 改用独立 `plugin:` 可忽略记录（或专用投影），绑定解析不再依赖 preset 事件扩展字段 |
| 7 | dock | `dsh.client.inject` 含 `@deepseek-ai/dsh-client-runtime`（0.3 包清单无此包） | `dsh-loop-dock/package.json`；0.3 `@deepseek-ai/*` 包列表 | B | 按 0.3 client 模块体系重写 client 入口 |
| 8 | dock | peerDependencies 为 `^0.1.0-rc.6` 系列 | `dsh-loop-dock/package.json` | B | 新插件锁定 `0.3.0-rc.5`（或兼容范围） |
| 9 | dock | `ctx.effect(() => ctx.agents.setFactory(dock))` 与 0.3 官方 `agent-loop` 的自动 `setFactory` 冲突（bundle patch 已 `disabled: true` 可规避） | `src/index.mjs:94`；`dsh-agent-loop/src/index.ts:218-222`；`dsh-loop-dock/cordis.patch.yml` | B | 新插件继续在 bundle patch 中禁用 `agent-loop` 行，并自建 Native Driver 代理 |
| 10 | relay | `ctx.tools.execute({callId,name,arguments,agent,signal})` 旧签名 | `claude-adapter.js:249-269`；`dsh-tools/src/registry.ts:52-85` | A | 改为 `execute({ calls:[{type:'tool-call', id, name, arguments}], signal, agent, log })`，读取 `ToolBatchResult.results` |
| 11 | relay | `sessionPersistence.list()` 用 `header.id` | `dsh-import-target.js:73` | A | 改为 `snapshot.header.id` |
| 12 | relay | `ctx.agents.create({ meta: { createdAt } })`，0.3 明确 `createdAt` 不由工厂调用者设置 | `dsh-import-target.js:36`；`dsh-agent/src/index.ts:70-77` | B | 去掉 `meta.createdAt`；导入时间戳改为 seed 事件时间或 header 规范字段（以 0.3 持久化能力为准） |
| 13 | relay | `installManagedPreset` 写 `~/.dsh/.agent-presets/relay-claude` | `host-plugin.js:28`；`preset.js:5-20`；0.3 `dsh-agent-preset/src/index.ts:11-28` | A | 通过 `ctx.agentPresets.register(definition)` 或声明式 `@deepseek-ai/dsh-agent-preset` 行注册预设 |
| 14 | relay | 运行时改 `KNOWN_SESSION_EVENT_TYPES` 写 `relay-claude/activity` | `dsh-plugin.js` `installClaudeSessionEventType()`；`dsh-session/lib/index.js` 注释；`dsh-session-store/src/index.ts:115+` | C | 改用 `plugin:` + `ignorable:true` 插件记录 + `sessionProjections` 投影，或仅保留 live 投影不落盘 |
| 15 | relay | peerDependencies 不含 0.3；`main` 指向构建产物 `lib/host-plugin.js`，clone 未构建 | `package.json` | B | 0.3 分支更新 peer 范围、重建产物；迁移期以新 Driver 包承载 |
| 16 | relay | CLI 回退后端不支持图片与 DSH 工具，权限退化为 `--permission-mode` | `cli-client.mjs:47-60,234-239`；`plugin.mjs:63-72` | B | 新 Driver 明确能力声明：SDK 后端 L2/L3；CLI 后端最高 L1（无 Host Tool Bridge） |
| 17 | relay | `agent-preset/selected` 监听签名 `(sessionId, preset)` | `dsh-plugin.js`；0.3 `dsh-agent-preset-registry/src/index.ts:78` 同签名 | ✅ 兼容 | 保留，但新架构中不再靠它选择执行后端 |

---

## 7. 三个必须先解决的架构问题

### 7.1 Session 所有权

**结论**：

- **DSH 拥有外层身份与记录**：`sessionId`（`SessionId`）、`SessionHeader`（`cwd`、`createdAt`、`parentSession`、`isSeeded`、`origin`、`delegationDepth`、`agentPreset` 等）、事件日志顺序/seq、surface、投影（`modelSelection`、`inbox`、自定义投影）、Workspace 归属、标题、UI 会话列表。
- **外部 Runtime 拥有原生执行会话**：原生 session id、原生 transcript、原生工具执行与配置；DSH 不复制其执行权，只持有**关联指针**与规范化索引。
- **关联必须双向可查但单向存储**：持久化 `DriverSessionLink`：
  ```
  { dshSessionId, driverId, runtimeKind, nativeSessionId, nativeCwd,
    resumeToken?, nativeFormatVersion?, configFingerprint,
    importState?, createdAt, lastUsedAt, extra? }
  ```
  存入 0.3 合规的 `plugin:` 可忽略记录（如 `plugin:agent-driver/session-link`）并在 Dock 内存中建 `nativeSessionId → dshSessionId` 索引；不能只存在插件私有 JSON 文件里（relay 现在的 `~/.relay/claude-dsh-links.json` 可迁移导入）。
- **恢复语义**：
  - `resume()`：Dock 从 DSH 持久化加载并修复 Session 日志 → 读出 `DriverSessionLink` → 交给同一 `driverId` 的 `resume()`；Driver 用原生 id 恢复原生会话；若原生恢复失败，**保留原 binding**并返回结构化错误（沿用 relay 现有良好实践）。
  - `createFromData(data, {mode:'create'|'restore'})`：Driver 必须支持；`restore` 用于导入/恢复已持有的 SessionData（如 Claude 历史导入）；`create` 用于以 seed 创建。
  - **禁止静默换 Driver**：已绑定 Driver 的 Session 只能由同一 Driver 恢复；空会话（blank）才允许切换（与 0.3 `agent-presets` 的 blank-session-only 规则一致）；显式迁移作为独立工具，不在 MVP。
  - **Fork/Subagent**：外部 Runtime 的原生 fork 能力由 Driver 声明；若原生不支持 fork，Dock 以 DSH seed 方式创建子 Session 但必须标注 `nativeFork: 'unsupported'`，不得伪装为原生 fork。
- **生命周期所有权**：DSH `AgentHandle.dispose()` 是能力凭证；Dock 负责 `cancel → whenIdle → scope dispose → data.close → detach registries` 的顺序（对齐官方 `AgentLoop` teardown 语义）；Driver 的 `releaseSession` 只能由 Dock 在 teardown 中调用。

### 7.2 工具调用统一经 DSH Host Tool Bridge

**结论**：

- **零直接执行**：外部 Runtime 不得直接调用 DSH 工具实现；Dock 在每个 Turn 准备 `HostToolDescriptor[]` 快照（来自 `ctx.tools.getAll(agentScope)` / `ctx.tools.get`），以 Runtime 支持的形态暴露（Claude：进程内 MCP server `dsh` + `mcp__dsh__*`；OpenCode/Pi：待核实其自定义工具/HTTP/MCP 入口）。
- **回调统一入口**：
  ```
  bridge.execute({ callId, name, arguments, signal, turn, step })
    → 校验 name 在快照内（或按策略刷新）
    → ctx.tools.execute({
         calls: [{ type:'tool-call', id: callId, name, arguments }],
         signal, agent, log: { turn, step }
       })
    → 返回 ToolBatchResult.results[0].result（content/value/isError + additionalContexts）
  ```
  - `ToolBatchInput` 需 `agent` + `log` 才会写规范 `tool/call` + `tool/result`（0.3 `dsh-tools/src/batch.ts`）；因此外部 Driver 的 Turn 必须由 Dock 的 Agent Scaffold 打开 `turn/start`、`step/start` 并在结束写 `turn/end`，否则工具事件与审批审计会落在 turn 外。
  - 批量并行：Bridge 可接受同批多次调用或一个批量请求；每个结果按模型顺序回传；`additionalContexts` 合并进下一轮上下文；`concluded` 映射为 Runtime 的 turn 终止提示。
  - 工具结果投影：`ToolExecutionResult`（`isError/content/value/error`）转成各 Runtime 的工具结果格式（Claude `{content:[...], isError}`）；保留 `content` 中的图片/附件（relay 已有 `claude-image-output.js` 可复用）。
- **外部 Runtime 原生工具**（如 Claude 的 Bash/Read/Edit）：
  - 一律以 canonical `tool.started/completed/failed` 事件（`origin:'native'`）进入事件总线与投影；**不得**伪造为 DSH `tool/call`（DSH 的 `tool/call` 语义是 Host 工具管线写入的）。若需要 UI 展示，使用 Dock 的 `plugin:agent-driver/activity` 记录 + 投影（承接 relay `ClaudeActivityView` 的显示能力）。
  - 原生工具是否执行必须遵循权限策略（见 7.3/01 文档）；在 L2 起要求所有需要审批的原生工具都经 `ctx.approval.request`。
  - 名称冲突：Host 工具命名空间化；同一 turn 内快照不可被外部改写。
- **取消**：`AbortSignal` 贯穿 Bridge → `tools.execute`；工具被取消返回规范 aborted 结果；Runtime 侧 interrupt 要同步中断正在等待的 Bridge 调用。
- **安全**：默认仅暴露 agent scope 内可见工具；不把 `tools.getAll()` 无 scope 的全集泄露给非授权驱动；Bridge 调用日志记为 `plugin:agent-driver/tool-bridge` 仅作诊断，不替代规范 `tool/call`。

### 7.3 统一事件语义

**结论**：

- 统一事件信封（`CanonicalEventEnvelope`）：
  ```ts
  {
    version: 1,
    eventId: string,          // 稳定唯一 id（UUID/ULID）
    sessionId: SessionId,     // DSH 外层
    driverId: string,
    nativeSessionId: string | null,
    turnId?: string,          // DSH turn 序号或驱动 turn 标识
    step?: number,
    seq: number,              // 每 session 单调递增（由 Dock 分配）
    timestamp: number,        // epoch ms
    type: CanonicalEventType,
    payload: ...,
    native?: { runtime: string, type: string, id?: string, raw?: unknown } // 原始事件引用
  }
  ```
- 语义事件集合（v1 草案）：
  - 生命周期：`session.started/resumed/disposed/error`、`agent.started`、`agent.status.changed`、`agent.idle`、`agent.error`；
  - 轮次：`turn.started`、`step.started`、`turn.completed`（reason 映射 `TurnEndReason`：completed/aborted/blocked/error/max-tokens/interrupted/forked）、`step.completed`；
  - 消息：`user.message`、`agent.message.delta`、`agent.message.completed`、`agent.reasoning.delta`、`agent.reasoning.completed`；
  - 工具：`tool.started`、`tool.arguments.delta`、`tool.completed`、`tool.failed`、`tool.cancelled`、`tool.approval.required`、`tool.approval.resolved`（payload 含 `origin:'host'|'native'`、`callId`、`toolName`）；
  - 提问：`user.question.required`、`user.question.answered`；
  - 透传：`driver.raw`（未知原生事件的保底容器，始终带 `native.raw`）。
- **落盘策略（与 0.3 对齐）**：
  - 进入 DSH 规范 surface / 事件日志的只有 0.3 已知事件：`request/header`、`turn/start|end`、`step/start|end`、`user/message`、`assistant/message`、`assistant/attempt`、`tool/call` + `tool/result`（由 Host 工具管线写）等。
  - 流式 delta（`agent.message.delta`、`agent.reasoning.delta`）默认**不落盘**，作为 live 事件/投影流通知 UI，完成后写规范 `assistant/message`；避免与 `assistant/attempt` 的内嵌流重复。
  - 外部 Runtime 特有、无法映射到已知事件的信息（原生工具活动、链接、导入状态）：写 `appendPluginRecord(session, 'plugin:agent-driver/...', data)`（类型必须以 `plugin:` 开头、带 `ignorable:true`，不进入 surface，fork/resume 保留）；UI 通过 `ctx.sessionProjections.register` 注册投影读取。注意：0.3 源码注释把 `appendPluginRecord` 标注为实验性用途，实施前需与 0.3 owner 确认发布插件可用路径；在确认前，优先使用已知事件 + live 投影，不写非 `ignorable` 自定义事件。
  - 禁止运行时修改 `KNOWN_SESSION_EVENT_TYPES`。
- **映射责任**：Driver 只产出 canonical 事件；Dock 的 Agent Scaffold 负责把 canonical 事件翻译为 DSH 已知事件/插件记录/投影，并强制 seq 单调、去重（同一 `eventId`/原生 id 重复只处理一次）、顺序（message delta 必须在一个 block 内）。

---

## 8. 兼容等级与 L1/L2/L3 自动化验收标准

### 8.1 等级定义

| 等级 | 名称 | 含义 | 与下一级关系 |
|---|---|---|---|
| **L0** | Model Adapter（模型适配层，**不计入 Driver 兼容等级**） | 以 `LlmAdapter` / `llm/stream` 接入，官方 AgentLoop 不变。能跑但 Loop 控制权仍在 DSH 的 LLM 调用内，不能保证单环、无 Host Tool Bridge 语义、无原生 Session 所有权。relay 现状 = L0 | 需要重构为 Driver 才能进入 L1 |
| **L1** | **Driver Protocol Compatible**（驱动协议兼容） | 实现统一 Driver 契约（manifest/capabilities + createAgent/resume/createFromData + 生命周期），由 Dock 注册/选择；DSH 拥有外层 Session；Driver 拥有原生执行会话并保留原生关联；canonical 事件可观测、可持久化恢复；中断/释放/路由可验证 | L1 是进入 L2/L3 的**前置条件**；L1 允许工具/审批仅做基本声明 |
| **L2** | **Host Capability Compatible**（宿主能力兼容） | 在 L1 之上：Host Tool Bridge 全量走 `ctx.tools.execute`（`agent`+`log`，规范 `tool/call`+`tool/result`）；审批统一 `ctx.approval.request`（打开 turn、带 `callId`、映射 outcome）；`userQuestions`、模型选择、附件/图片、标题、Workspace 归属、预设、导入等宿主能力可用；权限策略由三类 session 事件合成 | **L1 ⊂ L2 ⊂ L3**；L2 不要求原生能力零回退 |
| **L3** | **Native Runtime Compatible**（原生运行时完整兼容；早期报告称 Native Compatible） | 在 L2 之上：原生 Runtime 的所有关键能力（原生配置/插件/hooks/MCP/原生工具/原生权限模式/多模态/原生会话发现与恢复/导入/fork 或明确的不可 fork 声明/长会话续跑/敏感信息脱敏等）在 DSH 中无回退；原有关键测试（如 relay 的 23 个测试文件）在 0.3 新 Driver 上通过；跨进程重启后仍可恢复同一原生会话；单环不变量可被自动化证明；原生事件在 UI 可读（投影/视图） | L3 是最高等级：**L3 必须同时满足 L1 与 L2 的全部验收门禁**，不是替代关系 |

### 8.2 自动化验收标准（建议由 `agent-driver-conformance` 测试套件执行）

#### L1 门禁（任何 Driver 宣称 L1 必须全过）

| 编号 | 验收项 | 自动化方法 | 通过条件 |
|---|---|---|---|
| L1-01 | 契约与清单校验 | 加载 driver，`validateDriver` / `registry.register` | manifest 合法、版本兼容；缺 `createAgent`/`resume`/`createFromData` 任一即拒绝 |
| L1-02 | 创建与发布顺序 | 用 fake host 断言事件顺序 | `session/created` → setup（含 commit）→ `agents.enter` → `agent/created` → resolve；setup 失败回滚且 `agent/disposed`/`session/disposed` 成对 |
| L1-03 | 恢复不回退 | 创建→dispose→`resume()`（同 driver） | 原 DSH 日志/surface 完整；同一 `nativeSessionId` 被继续使用；Driver 恢复失败时原 link 不变且抛结构化错误 |
| L1-04 | `createFromData` | 用已持久化 SessionData 以 `create`/`restore` 两模式调用 | mode 语义正确；数据关闭责任正确；不丢失 seed |
| L1-05 | 路由与选择 | 注册两 driver，按 session 选择；对已绑定 session 用另一 driver resume | 空会话可切换；非空/已绑定会话被拒（专用错误码）；未知/缺失 driver 错误可读 |
| L1-06 | 单环不变量 | 对 fake runtime 驱动的一轮对话 spy `ctx.llm.stream`；对 native driver spy 外部运行时 | 外部 driver 会话中 `llm.stream` 调用数 = 0；native driver 会话中外部运行时调用数 = 0；任何时刻无并发双 driver |
| L1-07 | Canonical 事件 | golden fixtures：每个 runtime 的原生事件样本 → envelope | 必填字段齐全（sessionId/driverId/nativeSessionId/eventId/timestamp/nativeRef/type/payload）；seq 单调无重复；未知事件进 `driver.raw` 且保留 raw |
| L1-08 | 事件可持久化与重读 | 写一轮后重开 Session（新进程/新 Dock 实例） | 规范事件可重建；无非法自定义事件；自定义记录以 `plugin:` + `ignorable` 写入 |
| L1-09 | 中断/取消/释放 | cancel(`user`/`parent`/`disposed`) | 原生 interrupt 被调用；`whenIdle()` 收敛；dispose 后无监听器/句柄/timer 泄漏（weak refs/句柄计数） |
| L1-10 | Link 持久化 | 进程重启模拟（新实例读持久化） | `DriverSessionLink` 从持久化恢复；原生→DSH 反向索引可查；无重复 link |
| L1-11 | 无副作用约束 | 代码/依赖审计 + 测试 spy | Driver 不直接操作 `ctx.agents.setFactory`、不直接改 `KNOWN_SESSION_EVENT_TYPES`、不绕过 Dock 调 `session.append` 未知事件 |

#### L2 门禁（在 L1 全过基础上）

| 编号 | 验收项 | 自动化方法 | 通过条件 |
|---|---|---|---|
| L2-01 | Host 工具发现与作用域 | 注册 scoped 工具 + agent 级工具，driver 请求工具列表 | 快照与 `ctx.tools.getAll(agentScope)` 一致；不可见工具不出现在快照，调用被拒 |
| L2-02 | Host 工具桥执行 | Runtime 调用 `dsh__echo` | 仅一次 `ctx.tools.execute({calls,…agent,log:{turn,step}})`；Session 日志出现同 `callId` 的 `tool/call` + `tool/result`；结果按模型顺序返回 |
| L2-03 | 批量/并行/取消 | 并发工具调用 + abort | 每个调用有结果；取消产生 aborted/cancelled 结果而不是挂起；`ToolBatchExecutionError.partial` 被正确传播 |
| L2-04 | 上下文与终止 | 工具返回 `additionalContexts` / `concludesTurn` | 下一轮上下文包含附加消息；`concluded` 正确终止 turn |
| L2-05 | 审批闭环 | Runtime 请求审批（带 toolName/callId） | 在打开的 turn 内调用 `ctx.approval.request`（带 `callId`、`signal`）；`allowed-once` 才放行，其余拒绝；取消返回 `cancelled`；日志出现 `approval/asked` + `approval/decided` |
| L2-06 | 审批策略合成 | 写入 `permission/preset` / `sandbox/mode` / `approval/policy` 组合 | 合成的 `{approvalPolicy,sandbox}` 符合表；`never`/只读 fail-closed；切换后新 turn 生效 |
| L2-07 | 用户提问 | Runtime `AskUserQuestion` 类请求 | 调 `ctx.userQuestions.ask`，返回答案映射正确；取消处理正确 |
| L2-08 | 模型选择与请求头 | `agent.model.select` / 选择变化 | 下一轮请求头记录正确 provider/model/effort；Driver 收到对应配置；不绕过 `model/selection` |
| L2-09 | 多模态与附件 | 发送 png/jpeg/gif/webp 图片 | 能力声明为真的 Driver 收到正确图片块；不支持的 Driver 明确报错而不是丢图 |
| L2-10 | 标题/Workspace/预设/导入 | 会话标题生成、workspace attach、preset 注册、Claude 会话 scan/import | 导入生成 DSH Session（seed/title/attach/projection cache）；重复导入不重复建；import 后 resume 正常 |
| L2-11 | 原生工具事件可见 | Runtime 执行一个原生工具（如 Claude Bash） | 产生 canonical `tool.started/tool.completed`（`origin:'native'`）；不伪造 DSH `tool/call`；UI 投影可读（通过投影快照断言） |
| L2-12 | 权限双入口禁止 | 观察审批来源 | 同一工具决定不同时弹原生确认与 DSH 审批；DSH 为唯一审批来源（或明确声明策略下完全禁用原生交互） |

#### L3 门禁（在 L1+L2 全过基础上）

| 编号 | 验收项 | 自动化方法 | 通过条件 |
|---|---|---|---|
| L3-01 | 原生能力清单零回退 | 对照各 Runtime 的「参考能力矩阵」（见 01 文档）逐项映射到测试 | 声明为支持的每一项都有自动化用例通过；不支持项必须在 manifest 中显式 `false` 且提供原因 |
| L3-02 | 原生会话跨进程续跑 | 真实 Runtime（或高保真录播 fixture）：创建→发送→退出进程→新进程恢复→继续发送 | 使用同一 `nativeSessionId`；原生 transcript 连续；DSH surface 无丢失/重复；会话仍属于原 Driver |
| L3-03 | 原生外部会话导入 | 用 Runtime 原生 CLI 创建会话后由 DSH scan/import | 可发现、可导入、可继续；标题/工作目录/消息结构正确；导入不修改损坏原生会话 |
| L3-04 | 原有关键测试回归 | 将 relay 的 23 个测试文件（约 3870 行）适配 0.3 接口后运行 | 所有既有功能用例通过（可按能力重新归类，但禁止删减断言来“通过”） |
| L3-05 | 敏感数据与安全 | 用含假密钥的环境变量与工具输出 | 工具输出/事件中的敏感值被脱敏（沿用 relay `sdk-client.mjs:252-317` 的 redaction 逻辑并覆盖事件投影） |
| L3-06 | 原生工具与配置 | Claude 本地插件、settingSources、systemPrompt preset、MCP server、模型/effort、权限模式 | 行为与原生一致；配置变更进入下一个 turn；不在 DSH 侧二次实现等效功能 |
| L3-07 | 并发与故障隔离 | 多 Driver 多 Session 并发；单个 Runtime 崩溃/退出 | 其他 Session 不受影响；崩溃 Session 进入可读错误态且可恢复/可重试；无全局锁死 |
| L3-08 | 单环与资源审计 | 长会话 200+ turns、重复 create/dispose | `ctx.llm.stream`（外部 Driver）始终为 0；进程/句柄/监听器计数回到基线；内存无单调增长 |
| L3-09 | 原生子能力（按 Runtime） | 如 Claude subagent/hooks/plugins；OpenCode agents；Pi 工具/扩展 | 与原生行为对照通过；不支持的子能力在 manifest/文档中明确降级行为 |

### 8.3 等级与清单的对应

- `manifest.compatLevel` 只是**声明**；Dock 以 `manifest.capabilities` + 一致性测试报告为准，可拒绝“声明高于能力”的注册（例如 `tools.hostBridge === 'full'` 才可声明 L2）。
- 一致性测试结果建议作为发布门禁产物（`conformance-report.json`），记录运行时版本、契约版本、通过的门禁项。

---

## 9. 官方 Agent API 对照表（0.3.0-rc.5）

| 官方 API / 契约 | 0.3.0-rc.5 依据 | dsh-loop-dock 现状 | relay 现状 | 目标契约处理 |
|---|---|---|---|---|
| `AgentRegistry.setFactory(factory)` 单槽、已注册抛错 | `dsh-agent/src/index.ts:421-430` | 调用（`src/index.mjs:94`），bundle patch 禁用官方 `agent-loop` | 未调用（借官方 loop） | 新 Dock 作为唯一调用者；Native Driver 代理官方 factory |
| `AgentFactory.createAgent(ownerCtx, options)` | `dsh-agent/src/index.ts:204-250` | 实现委托 provider | 不使用 | 必须实现；Dock 适配 |
| `AgentFactory.resume(ownerCtx, options)` | 同上 | 实现，但内部用已移除的 `persistence.inspect` | 不使用（自己的恢复逻辑） | 必须实现；基于 0.3 `stat/open` 语义 |
| `AgentFactory.createFromData(ownerCtx, data, {mode})` | 同上；`CreateAgentFromDataOptions` 162-178 | **未实现/未校验**（`hub.mjs:90-99`） | 未使用 | **L1 必须实现**；导入/fork/恢复的基础 |
| `CreateAgentOptions`：`sessionId/meta/seed/parentSource/agentOptions/signal/setup` | `dsh-agent/src/index.ts:67-133` | 旧 options 透传 | 用 `seed`、`meta.cwd/agentPreset/createdAt`（createdAt 已不允许） | Dock 构造合法 options；Driver 只收 Driver 级参数 |
| `Agent` 运行时面：`options/session/model/inbox/status/ctx/cancel/whenIdle/runMaintenance/send/followup/steer/inject` | `dsh-agent/src/runtime-types.ts:190-273` | 由 vendored loop 实现 | 由官方 loop 实现 | 由 Dock 的 Agent Scaffold 实现，Driver 驱动其状态与事件 |
| 生命周期事件：`agent/created`、`agent/disposed`、`agent/status`、`agent/inbox/*` | `runtime-types.ts:276-337` | vendored loop 发出 | 监听 `agent/created/disposed` | Dock 统一发出；Driver 不能直接 emit |
| 扩展事件：`agent/pre-step`、`agent/request` | `runtime-types.ts:351,374` | 通过 setup 用 `agent/request` 重定路由（routeFollowSetup） | 不用 | 仅 Native Driver（官方 loop）使用；外部 Driver 会话不得触发 |
| `SessionPersistence.create/open/flush/stat/list` | `dsh-session-persistence/src/index.ts:180-233` | 用 `inspect()`（不存在）与 `list()` header 形状 | 用 `list()` header 形状 | Dock 适配 0.3 快照结构 |
| `SessionPersistenceSnapshot.header.id` | 同上 `:51` | 断点 | 断点（`dsh-import-target.js:73`） | 统一读取 `.header` |
| `ToolsService.execute(ToolBatchInput): Promise<ToolBatchResult>` | `dsh-tools/src/registry.ts:52-85`；`src/index.ts:556-580` | vendored loop 用旧调度器 | 旧签名执行单工具 | Host Tool Bridge 统一批量接口 |
| `ToolBatchInput {calls,signal,agent,toolStep?,log?}` / `ToolBatchResult {results,additionalContexts,concluded}` | 同上 | 不支持 | 不支持 | 驱动 canonical ⇄ DSH 工具结果映射 |
| `tool/call` + `tool/result` 规范事件（仅 `tools.execute` 带 `log` 写入） | `dsh-tools/src/batch.ts` `BatchSettlement` | 由 vendored loop 写 | Claude 原生工具不写 | Host 工具由 Bridge 触发管线写入；原生工具只走 canonical/投影 |
| `ApprovalService.request({agent,toolName,callId?,reason?,signal?})`，必须在打开 turn 内 | `dsh-user-approval/src/index.ts:129-144,239-254` | 无 | 调用但未传 `callId` | Dock 在 Scaffold 打开 turn 后调用；Driver 传 callId |
| `ApprovalOutcome = 'allowed-once' \| 'rejected' \| 'cancelled' \| 'unavailable'` | `dsh-user-approval/src/types.ts:32`；`index.ts:57` | 无 | 仅 `allowed-once` 放行 | 完整映射四态 |
| `UserQuestionService.ask(request)` | `dsh-user-questions/src/index.ts:361` | 无 | 已用 | 保留并适配 |
| 已知事件：`approval/asked|decided|policy`、`sandbox/mode`、`permission/preset`、`agent-preset/selected`、`model/selection`、`agent/inbox/spliced` | `dsh-user-approval`、`dsh-sandbox-policy`、`dsh-permission-presets`、`dsh-agent-preset-registry`、`dsh-agent` | 写 `agent-preset/selected` 附加字段 | 读三类策略事件；不扩展官方事件 data |
| 插件记录：`appendPluginRecord(session, 'plugin:...', data)`（`ignorable:true`，不进 surface） | `dsh-session-store/src/index.ts:115+`；`dsh-session` 注释 | 不使用 | 运行时注册非 `ignorable` 自定义事件 | Dock 统一写入 `plugin:agent-driver/*`；UI 通过投影读取 |
| Agent 预设注册：`ctx.agentPresets.register(definition)` / `@deepseek-ai/dsh-agent-preset` 行 | `dsh-agent-preset/src/index.ts:11-28`；`agent-preset-registry/src/index.ts:123` | `presetLoops` 映射 | 写 `~/.dsh/.agent-presets` | 新插件用 0.3 注册 API |
| `LlmAdapter` / `registerAdapter` / `llm/stream` | `dsh-llm/src/index.ts:186+,383+` | Ping/Fake 测试用 | 核心接入方式 | 仅 Native Driver / 测试 adapter 使用；外部 Driver 禁用 |
| `SubagentProvider` / `SubagentCapabilities` | `dsh-subagent/src/types.ts:294+` | ❌ | ❌ | 后续：外部 Runtime 可作为 subagent provider 补充（官方 `dsh-subagent-claude-code` 先例） |
| `SERVICE_API` / `EVENT_API` / `TYPE_API` 机器可读目录 | `dsh-cordis-host-runner/src/api-catalog.ts` | 未使用 | 未使用 | 作为契约快照测试来源（防止 0.3.x 小版本漂移） |

---

## 10. 官方 0.3 已内置的 Claude Code 能力（新发现）与影响

- **现状（已实现，本机 profile 已安装）**：`@deepseek-ai/dsh-subagent-claude-code@0.3.0-rc.5` 是一个 **SubagentProvider**（`name = 'subagent-claude-code'`，provider 名默认 `claude-code`，工具名 `subagent_claude_code`）。`cordis.patch.yml` 插入 `subagent-claude-code` 与 `tool-subagent-claude-code` 两行；`dsh-subagent-claude-code/src/run.ts` 用官方 Agent SDK `query()`，`persistSession:false`、继承原生 Claude 设置但禁用持久化与用户提问、把 CLI 置于共享子进程 owner 下、平台固定 runtime、不回落宿主 `claude` 可执行文件；能力声明 `NO_START_CAPABILITIES`（不支持 `start` 生命周期续跑）。
- **定位**：一次性、无人值守的**委托子 Agent**：每次接收一段自包含文本任务，返回最终答案或安全失败诊断；reasoning/tool traffic/stderr/usage/workspace diff 不进入父 Session。
- **与目标 Claude Driver 的关系**：
  - 不能替代 Claude Driver：它不是独立 Session 的 AgentFactory 实现，不保留/恢复原生会话，不接管 DSH 对话流、审批 UI、活动视图、会话导入。
  - 可作为 Dock 的“原生子 Agent 路径”或降级策略：当用户只需要把任务委托给 Claude Code 时，启用官方 provider 即可；当需要“以 Claude Code 作为会话一等公民”时，仍需要独立 Driver（L1→L3）。
  - 对架构的启示：0.3 的 `SubagentProvider` 是官方支持的扩展点，后续 OpenCode/Pi 也可考虑“Driver（主会话）+ SubagentProvider（委托）”双形态，但两者必须有清晰的产品边界，且都不能触发 DSH 与外部 Runtime 同时控制同一 Loop。

---

## 11. 风险、未验证项与结论

### 11.1 未验证项（必须通过实验/测试确认，不得在设计文档中当作已实现）

1. **官方 AgentLoop factory 捕获/代理**是否可行：在禁用 `agent-loop` 行的组合里，用 `ctx.extend({ agents: facade })`（或 Cordis `isolate`）构造官方 `AgentLoop` 实例并捕获其 `factory`，再把 `enter/announce/register/...` 代理到宿主 `AgentRegistry`。涉及 Cordis service 追踪与 `FactoryOwnership(ctx.fiber)` 行为，未实测。
2. `AgentLoop` 内部方法均为 `private`（TS 私有，运行时可见）且 `ReactLoopAgent` 未导出；任何“复制/重写 native driver”的路线都有 0.3.x 升级漂移风险。
3. `appendPluginRecord` 在 0.3 源码注释中限定 `packages/experimental/` 使用；发布插件能否合法调用需与 0.3 owner 确认（或改用其他合规投影方案）。
4. `sessionPersistence.inspect` 的替代是否足够覆盖 dock 原 `_inspectPersisted` 的语义（`stat` 返回 `SessionPersistenceSnapshot | undefined`，恢复失败关闭错误）。
5. OpenCode / Pi 的原生会话、事件、权限、自定义工具/模型接口在 0.3 侧的具体接入方式尚未核对源码（本报告只给出 Driver 适配方案与待验证清单，见 01 文档）。
6. relay 的客户端（`src/client/*`）与 0.3 客户端模块 API 的兼容性（`conversationEvents`、slots、session import provider 等）未逐项核对。
7. 新插件在真实 DSH Desktop 0.3.0-rc.5 中的装载、Profile bundle 安装、客户端入口注册方式未实测。

### 11.2 结论

- **短期**：不追求“一步到位替换官方 loop”。先落统一 Driver Contract（类型 + 校验 + canonical 事件 + Link 持久化规范），再用 **Native Driver（官方 loop 代理或等价方案）** + **Claude Driver（从 relay 抽取）** 打通 L1/L2，最后以 L3 门禁验收 Claude。
- **中期**：在同一 Dock 上增加 OpenCode Driver、Pi Driver；每 Session 独立选择 Driver；保留官方 `agent-preset` 作为“预设/组合”而非执行后端选择器。
- **长期**：外部 Runtime 既可作为主 Driver，也可按需作为 `SubagentProvider`（官方 Claude Code 子 Agent 已验证该路径可行）。

后续契约细节见 `01-agent-driver-contract.md`，迁移与分阶段计划见 `02-migration-and-roadmap.md`。

---

## 12. M1 验证结果更新（2026-12-24）

> 第 11.1 节的未验证项为审计当时状态；以下为 M1 实测后的更新，详细证据见 `03`–`07`。

- 第 11.1 节第 1 项（**方案 C 捕获/代理**）：**已验证可行**（仅限 0.3.0-rc.5）。`experiments/m1-a/run.mjs` 7/7 场景、140/140 断言通过；真实 Profile/CLI 通过（`experiments/m1-d/` 26/26）。
- 第 11.1 节第 2 项（内部私有实现漂移风险）：**风险成立且已量化**。`experiments/m1-compat/check.mjs` 对 0.2.0-rc.1 源码树报告 6 项不兼容；方案 C 被定性为“带版本门禁的条件长期方案”，每次 DSH 升级必须重跑金丝雀 + L1 + 独立 Profile。
- 第 11.1 节第 3 项（`appendPluginRecord` 合规性）：**运行时实测可用**（0.3.0-rc.5 真实宿主写入 link 并在新进程读取）。源码注释仍限定 DSH 仓库内 `packages/experimental/`；合规风险保留在 `04` §6 与 `07`，未视为永久解决。
- 第 11.1 节第 4 项（`stat`/`open` 替代 `inspect`）：M1 `SessionLinkStore` 使用 `stat` + `open(...,'read')` + `handle.read()` + `close()`，在真实宿主已验证。
- 第 11.1 节第 7 项（真实 Profile 装载）：headless 类独立 Profile 已实测；Desktop UI/Web 客户端与 `dsh plugin add` 安装流程尚未验证。
- 仍未验证：第 5 项（OpenCode/Pi 接入接口）、第 6 项（relay 客户端 0.3 迁移）、外部子进程 Runtime 崩溃隔离、L2/L3 门禁。
- 八项 M1 交付与最终结论见 `03-m1-implementation-report.md`、`04-factory-capture-mechanism.md`、`05-m1-profile-verification.md`、`06-m0-m1-interface-changes.md`、`07-plan-c-conclusion-and-m2-plan.md`。
