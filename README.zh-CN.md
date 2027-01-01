# dsh-agent-runtime-dock

中文 | [English](./README.md)

[GitHub 仓库](https://github.com/our16/dsh-agent-runtime-dock) · [npm 包](https://www.npmjs.com/package/dsh-agent-runtime-dock) · [MIT 许可证](./LICENSE)

> **DeepSeek Harness (DSH) 0.4.x 外部 Agent Driver 基础设施**：标准 `StandardAgentDriver` 基础接口、通用的 `ExternalAgentFacade`、OpenCode Driver（官方嵌入式 `@opencode/sdk` 2.6.7），以及 Claude Driver（官方 Claude Agent SDK）。两个外部 Driver 当前兼容等级均为 **L2**（`tools.hostBridge: 'full'`、`tools.parallelCalls: false`）；当前能力、限制与验证结果见 [2.0.2 验收报告](./docs/2.0.2/acceptance-report.md)。

## 项目简介

DSH 0.4 只有**一个 `ctx.agents.setFactory()` 槽位**，且官方 `AgentLoop` 会在启动时自动注册。本项目通过 **Factory Capture** 接管该槽位，按 Session 将输入路由到唯一 Driver，从而实现：

- **Native Driver**：代理捕获到的官方 factory，完整保留 DSH 原生 Loop 行为（默认，不受影响）。
- **外部 Driver**：让外部 Runtime 拥有自己的**原生 Agent Loop**、原生会话、工具与模型请求：OpenCode 2.6.7 运行在官方嵌入式 `@opencode/sdk` 宿主中；Claude Code 2.1.358 通过官方 Claude Agent SDK（每 DSH turn 一次 `query()`）运行。`ClaudeDriver` 与 `OpenCodeDriver` 共同继承标准 `StandardAgentDriver` 基础接口。DSH 保留外层 Session 身份、持久化事件日志与 UI 投影。
- **一个 Session 只有一个 Loop**：外部会话不调用官方 DSH AgentLoop，杜绝第二次模型请求。
- **OpenCode 的模型由 DSH 统一提供**：模型/Provider/Endpoint 由 `Model Resolver` → `Session Model Binding` → 版本门控的 `Model Adapter` 解析，并通过内存中的瞬时配置内容传入嵌入式 OpenCode SDK 宿主；凭证不进入 argv、临时配置文件、日志或 Link。Claude Driver 自 M4-L2.2 起支持 DSH 模型绑定（2026-12-26 验收通过）：凭证按需经 DSH `resolveSecret` 解析，仅注入每 turn 的 SDK 子进程环境。
- **每个 DSH Session 一个私有 Runtime**：每个 OpenCode 会话运行一个私有嵌入式 `@opencode/sdk` 宿主，拥有独立临时配置/数据/DB/缓存目录与 SDK 事件订阅，不创建子进程、本地端口、Server 密码或 HTTP/SSE 连接；Claude Driver 每个 DSH Session 一个 Claude runtime context，每 turn 新建一次 SDK `query()`。

## 架构图

![架构图](./docs/architecture.svg)

**一轮 OpenCode 外部会话执行流程**：`agent.followup()` → `DriverSessionRuntime.send()` → 嵌入式 SDK `sessions.prompt()` → OpenCode 运行原生 Loop → SDK `events.subscribe()`（`session.text.delta`、`session.tool.*`、`session.execution.succeeded`）→ `OpenCodeEventAdapter`（Native → Canonical → DSH Projection）→ 写入 `turn/start`、`user/message`、`step/start`、`assistant/message`（含 `surfaceOp` 与 stream）、`step/end`、`turn/end` 及可忽略的 `plugin:agent-driver/opencode-*` 记录 → `agent/status` 回到 `idle`。

**一轮 Claude 外部会话执行流程**：`agent.followup()` → `ClaudeSessionRuntime.send()` → 每 turn 创建 `ClaudeHostToolTurn` 读取 `ctx.tools.getAll(facade)` 不可变快照 → 官方 SDK `query({ prompt, options: { mcpServers, allowedTools, canUseTool } })`（streaming input）→ Claude Code 原生 Loop / stream / assistant / tool / result 消息 → `ClaudeEventAdapter`（SDK message → Canonical → DSH Projection）→ `turn/start`、`user/message`、`step/start`、`assistant/message`、工具活动记录、`step/end`、`turn/end`。M4-L2.1 Host Tool Bridge 通过 SDK in-process MCP server 暴露 DSH 工具（`mcp__dsh__<raw>`）；每次 `tools/call` 都只经 `ctx.tools.execute({ calls, signal, agent: facade, maxParallelToolCalls: 1 })` 执行，DSH `ApprovalService` 为唯一审批权威（`canUseTool` guard 仅对当前快照精确 host wire name 做 transport-level allow，避免双审批）；结果按 v1 text-only 映射；turn 结束/取消/超时/dispose 均先 abort + waitForQuiescence + 关闭 MCP server 再 `turn/end`。能力声明：`tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`tools.additionalContexts: false`、`compatLevel: 'L1'`。

1.2 架构 RFC（Session Runtime Migration）：[`docs/09-1.2-session-runtime-migration-rfc.md`](./docs/09-1.2-session-runtime-migration-rfc.md)。

完整设计见 [`docs/01-agent-driver-contract.md`](./docs/01-agent-driver-contract.md)、[`docs/m2/architecture.md`](./docs/m2/architecture.md)、M3 验收报告 [`docs/m3/m3-acceptance-report.md`](./docs/m3/m3-acceptance-report.md)、M4 L1 报告 [`docs/m4/m4-claude-driver-l1-report.md`](./docs/m4/m4-claude-driver-l1-report.md)、M4-L2.1 设计 [`docs/m4/m4-l2-host-tool-bridge-design.md`](./docs/m4/m4-l2-host-tool-bridge-design.md)、真实 smoke 报告 [`docs/m4/m4-l2-host-tool-smoke-report.md`](./docs/m4/m4-l2-host-tool-smoke-report.md) 与最终验收报告 [`docs/m4/m4-l2-host-tool-acceptance-report.md`](./docs/m4/m4-l2-host-tool-acceptance-report.md)。

## 仓库结构

| 路径 | 说明 |
|---|---|
| [`dsh-agent-runtime-dock/`](./dsh-agent-runtime-dock/README.md) | Cordis 插件包（`src/`、`test/`、`test-support/`、`ui/`、`experiments/`） |
| [`docs/`](./docs/01-agent-driver-contract.md) | Agent Driver 契约、架构设计与 M1/M2/M3/M4 实机验证报告 |
| [`docs/m3/README.md`](./docs/m3/README.md) | M3 进度索引（M3-A → M3-B2.3.4 → 最小可靠验收 → M4 交接） |
| [`docs/m4/README.md`](./docs/m4/README.md) | M4 Claude Driver L1/L2.1 报告、真实 smoke/验收证据、能力声明与 M4-L2 下一步 |
| [`docs/architecture.svg`](./docs/architecture.svg) | 紧凑矢量架构图 |
| [`LICENSE`](./LICENSE) | MIT 开源协议 |

## 参考项目（两个）

本项目的设计审计与模块迁移基于以下**两个既有仓库**，二者均保持独立、未做改动，是本仓库明确指引的参考项目：

| 参考项目 | 版本 | 参考内容 |
|---|---|---|
| [`dsh-loop-dock`](https://github.com/our16/dsh-loop-dock) | 0.1.0 | 原多 Loop / Driver Dock，确立「Dock 独占 `ctx.agents.setFactory()`」架构。参考其模块划分、Factory Capture、Session Link 与唯一工厂路由模型；**不复用**其 DSH 0.1 时代 vendored loop。 |
| [`relay-dsh-plugin-claude`](https://github.com/our16/relay-dsh-plugin-claude) | 0.2.5-rc.1 | 成熟的 Claude Code 接入 DSH 实践（L0 `LlmAdapter` + 官方 loop）。参考其原生会话生命周期、事件归一化、审批/提问桥接，作为 M4 Claude Driver 的能力来源；**不沿用**其 `llm/stream` 双环拦截。 |

详见 [`docs/00-joint-audit-report.md`](./docs/00-joint-audit-report.md)（两项目联合审计）与 [`docs/02-migration-and-roadmap.md`](./docs/02-migration-and-roadmap.md)（模块迁移表）。

## 当前进度

- **2.1.1 — 设置页 native 内置子代理徽标（2027-01-01）**：`dsh`（native）驱动卡片显示非交互「内置子代理」徽标，明确官方内置 `spawn` / `fork` 子代理始终可用、不可取消；插件注册的 Core（claude/opencode）保留「允许作为子代理」开关。验证见 [CHANGELOG](./docs/CHANGELOG.md)。
- **2.1.0 — Subagent 自选 Core Loop（2027-01-01）**：父会话（Native / Claude / OpenCode）可以通过 `subagent_core` 选择工具把子任务委托给其他已注册 Core（Claude Code / OpenCode）；官方 `ctx.subagents` 负责 activation 生命周期、容量与完成通知，插件只提供 `CoreSubagentProvider` 适配与场景说明。父 Core 白名单、运行时「允许作为子代理」开关与启动期 boot factory 竞态修复随版本发布。ACP Core 适配代码为实验性（草案设计，仅在显式配置 `acp.cores` 时启用），不在本版本支持范围。验证见 [2.1 验证报告](./docs/2.1/subagent-core-selection-validation.md)。
- **2.0.5 — 插件图标发布（2026-12-29）**：新增 256×256 SVG 插件图标（`dsh-agent-runtime-dock/icon.svg`）——中心为 DSH 蓝色大鲸鱼领队，外围是 Claude / OpenCode / Pi / 未来 Core 小鲸鱼漩涡队列，每条小鲸鱼带紧凑品牌徽标；`package.json` 暴露 `icon` / `./icon` 并将 `icon.svg` 纳入发布文件。更新规则见 [图标更新指南](./docs/icon-update-guide.md)。
- **2.0.2 — 运行时版本放宽 + 驱动安装状态小点（2026-12-29）**：Claude Code / OpenCode 运行时版本不再按版本号强校验（DSH 宿主范围门禁保持）；OpenCode 接受任意可调用的 SDK/CLI 版本；设置页驱动卡片根据 CLI 发现结果显示绿/灰安装状态点。验证见 [2.0.2 验收报告](./docs/2.0.2/acceptance-report.md)。
- **2.0.1 — 生命周期、安全、OpenCode 懒启动与 Claude baseURL 修复（2026-12-28）**：补齐失败资源回收、将空白会话 rebind 下沉到 Dock 并修复回滚；收紧控制台/UI API 安全；OpenCode 空白会话切换改为首条消息懒启动并刷新 Link；Claude 接受任意合法 http(s) baseURL，归一化尾部 `/v1`/`/v1/messages` 并请求 `<base>/v1/messages`；未安装外部 CLI 时 OpenCode 回退随包 `@opencode/sdk` 2.6.7。验证见 [2.0.1 验收报告](./docs/2.0.1/acceptance-report.md)。
- **2.0.0 — DSH 0.4.0-rc.1 适配（2026-12-27）**：宿主支持范围改为 `>=0.4.0-rc.1 <0.5.0-0`，不再兼容 DSH 0.3（宿主范围不兼容变更）。Factory Capture / `Dock.start` / Native `factory.start` 适配 0.4 的 `AgentFactory.start` 与 `ctx.agents.resume`；`ExternalAgentFacade` 实现 `Agent.wake()`；AskUserQuestion 通过 `ctx.get('userQuestions')` 访问服务并使用 0.4 的 `wait.callId` 提问卡片；连续 priority-now steer 不再把中间 `error_during_execution` 误报为 `CLAUDE_EXECUTION_FAILED`；排队/steer 消息在 Facade next-step claim 后写入 `user/message`，聊天记录正常显示。验证见 [2.0.0 验收报告](./docs/2.0.0/acceptance-report.md) 与 [0.4 适配报告](./docs/0.4/adaptation-report.md)。
- **1.5.2 — Claude 续跑/流式修复 + OpenCode 切换提速（2026-12-27）**：Claude 恢复会话排空后台任务（`task-notification` result）或 steer 后仍有排队提示（`queued_turn_count > 0` 的中间 result）时不再提前关闭 turn/query，排队提示不会丢失；同一 API 响应（相同 `message.id`）的逐 block 流式 `assistant` 事件合并为一个 step / `assistant/message`，全部工具调用一起声明，不再产生虚假工具失败。OpenCode 最近检测结果 5 分钟内可复用（配置或可执行文件变化即失效），空白会话 rebind 不再阻塞等待 Host Tool MCP 握手（首个 `send()` 前等待就绪），客户端首次 `/state` 轮询后台预热检测；启动 GC 仅扫描 `dsh-runtime-launch-*` 目录。验证见 [1.5.2 验收报告](./docs/1.5.2/acceptance-report.md)。
- **1.5.1 — 无整页重载切换 + OpenCode 预热（2026-12-26）**：用特征检测的 DSH 客户端 projection store 保留方案替代 1.5.0 的整页重载；仅对本插件空白会话 rebind 触发的 Session 移除保留旧 store，重建后既有模型选择器 projection face 原地更新，切换驱动不再出现 “Loading plugins…” 全屏 loading（客户端内部结构不同时仍回退整页重载）。插件启动后约 800 ms 在后台预热 `@opencode/sdk` 动态导入：隔离实测首次 `native → opencode` **2885 ms → 602 ms**，热切换 **246–290 ms**；`loadOpenCodeSdk()` 失败可重试。测试与发布状态见 [1.5.1 验收报告](./docs/1.5.1/acceptance-report.md)。
- **1.5.0 — 驱动选择修复（2026-12-26）**：Claude Code 现在可直接使用 `opencode-go/*` 模型——Claude 适配器按 OpenCode 官方文档改走 OpenCode Go 的 Anthropic Messages 网关（DSH provider/model/凭证与 Binding 不变，仅 Claude 启动视图映射；自定义非 Go endpoint 仍 fail-closed）；空白会话切换驱动成功（或失败回滚并重建 Session）后客户端自动重载一次，重建 DSH 的 projection store，模型选择器不再卡在旧模型（失败提示跨重载保留）；驱动/core 选择器新增内联品牌图标——`dsh` 为 DeepSeek 蓝色鲸鱼、Claude 星芒、OpenCode mark——覆盖 chip、菜单与 Settings。测试与发布状态见 [1.5.0 验收报告](./docs/1.5/acceptance-report.md)。
- **1.4.0 — 加固版本（2026-12-26）**：恢复语义收紧为只认最近一次成功提交的 Model Binding（历史未提交/失败选择不再重放；同进程重试保留）；Binding-first 恢复在 DSH 默认配置不可用/变化时仍可用，且仅在 `secretRef` 变化时刷新凭证引用；共享模型切换事务（`model-switch.mjs`）；完整官方 `Agent` 表面（持久 inbox、`runMaintenance`、`cancel({keepInbox})`、只读实时 `options`、`lifecycle.maintenance: true`）；OpenCode 多模型宿主复用（O5）、`reasoningEffort` → variant `low/high/max`（O6）、原生 `callIdCorrelation` → **L2**（MCP Host Tool 的 `ocCallId` 仍不可用，O9）；显式 Binding 刷新 API（O7）；启动所有权标记 GC（O8）；新会话选择修复 pi-ai per-model endpoint + 可见可操作错误提示（O11）。测试数字与发布状态见 [1.4.0 验收报告](./docs/1.4/acceptance-report.md)。
- **M1**：Factory Capture + Native Driver + 唯一 AgentFactory 路由（独立 Profile 140/140 断言）。
- **M2**：Runtime Management API、CLI 发现、DSH Model Resolver / Adapters / Binding、Runtime Launcher、独立控制台（73+ 自动化测试）。
- **M3-A**：OpenCode CLI v2.6.7 实机验证（59/59；真实 DeepSeek + 本地 mock + 清理）。
- **M3-B0**：OpenCode Runtime 接口选型 Spike（38/38；确定 `opencode serve` v2 API + SSE 为主，ACP 备选，嵌入式 SDK 延后）。
- **M3-B1**：`ExternalAgentFacade` + `OpenCode Driver`（L1；每个 DSH Session 一个私有 `opencode serve`）— 自动化测试 79/79、真实 DSH CLI Profile 端到端 12/12。
- **M3-B1.1**：稳定性验证 **COMPLETE** — 真实 DeepSeek 20 轮、并发/隔离、F01–F10 故障注入、资源与安全检查、全量回归；修复 3 个真实问题。
- **M3-B2.0 / M3-B2.1**：控制/输入契约审查 + `send` / `steer` / `inject` / `interrupt` / `cancel` / 状态对账 — 86/86 自动化测试、10/10 真实 DSH CLI Profile 集成。
- **M3-B2.2**：Approval Bridge 契约审查与实现（DSH `ApprovalService` 为唯一审批权威，OpenCode `permission.asked`/`replied`，超时/取消/销毁生命周期）— 97/97 自动化测试、11 项审批测试、12/12 真实 DSH CLI Profile 集成；`compatLevel` 保持 L1。
- **M3-B2.3.1–B2.3.4**：Host Tool Bridge 协议 Spike → 契约修订 → Discovery → Execution/Result → Lifecycle；每 Runtime 独立 loopback MCP + bearer token、facade 快照、自动 `dsh_` 前缀、安全边界 reconnect、`ctx.tools.execute` 流水线、唯一 DSH 审批、text-only 显式错误、safe/unsafe 调度、双通道取消/超时/quiescence 与 dispose。
- **M3 最小可靠验收 — PASS（2026-12-25）**：自动化 **149/149**、真实 DSH CLI Profile **19/19**、P0/P1 未解决 **0**；`compatLevel` L1。验收：[`docs/m3/m3-acceptance-report.md`](./docs/m3/m3-acceptance-report.md)；五项完整能力/后置技术债：[`docs/m3/m3-technical-debt.md`](./docs/m3/m3-technical-debt.md)。
- **M4 Claude Driver L1 — PASS（2026-12-25）**：官方 `@anthropic-ai/claude-agent-sdk@0.3.358` 精确锁定（`runtimeMode: 'sdk'`，内嵌 Claude Code 2.1.358）；已实现注册/路由、create/dispose + 同进程 reattach、单轮流式文本 + Canonical/DSH 投影、错误、interrupt/cancel/超时、`canUseTool` → DSH `ApprovalService` 单审批权威、多 Session 隔离，以及**真实官方 SDK smoke PASS**（不使用 fake）。Claude 自动化 24/24；L1 时全量 **173/173**。延后并如实声明：C08 Host Tool Bridge（`tools.hostBridge: 'none'`）、C09 manager 模型绑定、C10 跨进程恢复、`steer`/`inject`、Question/Image/File。报告：[`docs/m4/m4-claude-driver-l1-report.md`](./docs/m4/m4-claude-driver-l1-report.md)。
- **M4-L2.1 Host Tool Bridge — PASS（2026-12-25）**：每 turn 不可变 DSH 工具快照 → 官方 `createSdkMcpServer` in-process MCP → 快照绑定 handler/scheduler → `ctx.tools.execute`（无 log/toolStep，默认 `maxParallelToolCalls: 1`）→ text-only 结果投影；host wire name guard 防双审批且 DSH `ApprovalService` 仍为唯一审批权威；取消/超时/dispose 先 drain quiescence 并关闭 MCP server，再 `turn/end`。H01–H21 全部通过；L2.1 专项 **61/61**；全量 **234/234**。P4 真实官方 SDK `host_ping` smoke（单次付费调用，真实模型 `deepseek-v4-flash`，Claude Code 2.1.358）：host 工具调用并执行 1 次，结果 `HOST_PING_OK:M4-L2.1-SMOKE`，审批事件 0，`canUseTool` 未触发，turn completed，Bridge/Session 清理完成。能力声明：`tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`tools.additionalContexts: false`、`compatLevel: 'L1'`。报告：[`docs/m4/m4-l2-host-tool-smoke-report.md`](./docs/m4/m4-l2-host-tool-smoke-report.md)、[`docs/m4/m4-l2-host-tool-acceptance-report.md`](./docs/m4/m4-l2-host-tool-acceptance-report.md)。

- **M4-L2.2 Model Binding — PASS，已验收（2026-12-26）**：Session create 时绑定 DSH 模型（`version:1` 快照）、`modelId → SDK options.model`、每 turn 按需解析凭证并注入 SDK 子进程 env 且脱敏、配置不可用/不兼容时 fail-closed、按 Session 选择模型并在下一 turn 生效、reasoningEffort 映射（`low/medium/high/xhigh/max`，`off → thinking.disabled`）。能力声明：`models.selection: true`、`models.effort: true`、`models.dynamicDirectory: false`、`compatLevel: 'L1'`；全量 **257/257**。报告：[`docs/m4/m4-l2-model-binding-acceptance-report.md`](./docs/m4/m4-l2-model-binding-acceptance-report.md)。
- **M4-L2.3 Cross-process Native Session Resume — 已实现，待人工验收**：校验持久化 SessionLink 与 `model-binding`，经 `loopCtx.sessionData.open` 恢复，`resolveModelForSession({ mode:'resume' })` 保留绑定，恢复后首个 turn 使用 SDK `resume: nativeSessionId`，失败显式 `DRIVER_RESUME_FAILED`；真实 OS 进程重启仍为 UNVERIFIED。报告：[`docs/m4/m4-l2-cross-process-resume-report.md`](./docs/m4/m4-l2-cross-process-resume-report.md)。

**2.0.2 文档**：[验收报告](./docs/2.0.2/acceptance-report.md)、[2.0.1 报告](./docs/2.0.1/acceptance-report.md)、[2.0.0 报告](./docs/2.0.0/acceptance-report.md)、[0.4 适配报告](./docs/0.4/adaptation-report.md)、[0.4 修复计划](./docs/0.4/follow-up-plan.md)、[1.5.2 报告](./docs/1.5.2/acceptance-report.md)、[1.5.1 报告](./docs/1.5.1/acceptance-report.md)、[1.5.0 报告](./docs/1.5/acceptance-report.md)、[1.4 设计](./docs/11-1.4-optimization-design.md)、[1.4 执行计划](./docs/1.4/execution-plan.md)。下方历史里程碑条目保留为版本记录；当前能力与限制以 2.0.2 验收报告与包 README 为准。路线图：[`docs/m2/m3-roadmap.md`](./docs/m2/m3-roadmap.md)。

## 环境要求

- Node.js >= 24（已用 DSH 自带 Node v24.22.3 验证）
- DeepSeek Harness 0.4.0-rc.1（peer 宿主）
- OpenCode 2.6.7（随包 `@opencode/sdk` 嵌入式运行；外部 `opencode` CLI 为可选，仅用于已安装时的版本探测。不安装任何外部 CLI 时 Native/Claude/OpenCode 均可使用，OpenCode 以随包 SDK 2.6.7 作为版本兜底）
- `@anthropic-ai/claude-agent-sdk@0.3.358`（Claude Driver 的官方 SDK 依赖；使用本机 Claude Code 认证）
- `@opencode/sdk@2.6.7`（OpenCode Driver 的官方嵌入式 SDK 依赖）

## 运行测试

```powershell
$node = (Get-Command node).Source   # 或使用 DSH 自带 node.exe
Set-Location dsh-agent-runtime-dock
& $node --test
```

`experiments/` 下所有实验均使用独立临时 `DSH_HOME` Profile 与本地 mock LLM endpoint，不触碰生产 Profile，不持久化任何凭证。

## 开源协议

MIT — 见 [LICENSE](./LICENSE)。
