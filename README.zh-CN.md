# dsh-agent-runtime-dock

中文 | [English](./README.md)

> **DeepSeek Harness (DSH) 0.3.x 外部 Agent Driver 基础设施**：隔离的 Runtime 启动与管理、通用的 `ExternalAgentFacade`、OpenCode Driver（v2 Server API），以及 Claude Driver（官方 Claude Agent SDK；L1 已验收，M4-L2.1 Host Tool Bridge P1 已完成、P2 待接线）。

## 项目简介

DSH 0.3 只有**一个 `ctx.agents.setFactory()` 槽位**，且官方 `AgentLoop` 会在启动时自动注册。本项目通过 **Factory Capture** 接管该槽位，按 Session 将输入路由到唯一 Driver，从而实现：

- **Native Driver**：代理捕获到的官方 factory，完整保留 DSH 原生 Loop 行为（默认，不受影响）。
- **外部 Driver**：让外部 Runtime 拥有自己的**原生 Agent Loop**、原生会话、工具与模型请求：OpenCode 2.6.7 通过 `opencode serve` 运行原生 Loop；Claude Code 2.1.358 通过官方 Claude Agent SDK（每 DSH turn 一次 `query()`）运行。DSH 保留外层 Session 身份、持久化事件日志与 UI 投影。
- **一个 Session 只有一个 Loop**：外部会话不调用官方 DSH AgentLoop，杜绝第二次模型请求。
- **OpenCode 的模型由 DSH 统一提供**：模型/Provider/Endpoint 由 `Model Resolver` → `Session Model Binding` → 版本门控的 `Model Adapter` 解析，仅注入隔离子进程环境；凭证不进入 argv、配置文件、日志或 Link。Claude Driver L1 当前使用本机 Claude Code 官方认证；Claude 的 DSH 模型绑定属于 M4-L2.2（尚未实现）。
- **每个 DSH Session 一个私有 Runtime**：`opencode serve` 绑定 loopback 随机端口，拥有独立临时配置/数据/DB/缓存和 SSE 事件流，Server 密码仅存于内存；Claude Driver 每个 DSH Session 一个 Claude runtime context，每 turn 新建一次 SDK `query()`。

## 架构图

![架构图](./docs/architecture.svg)

**一轮 OpenCode 外部会话执行流程**：`agent.followup()` → `DriverSessionRuntime.send()` → `POST /api/session/{id}/prompt` → OpenCode 运行原生 Loop → `GET /api/event` SSE（`session.text.delta`、`session.tool.*`、`session.execution.succeeded`）→ `OpenCodeEventAdapter`（Native → Canonical → DSH Projection）→ 写入 `turn/start`、`user/message`、`step/start`、`assistant/message`（含 `surfaceOp` 与 stream）、`step/end`、`turn/end` 及可忽略的 `plugin:agent-driver/opencode-*` 记录 → `agent/status` 回到 `idle`。

**一轮 Claude 外部会话执行流程**：`agent.followup()` → `ClaudeSessionRuntime.send()` → 每 DSH turn 一次官方 SDK `query({ prompt, options })`（streaming input）→ Claude Code 原生 Loop / stream / assistant / tool / result 消息 → `ClaudeEventAdapter`（SDK message → Canonical → DSH Projection）→ `turn/start`、`user/message`、`step/start`、`assistant/message`、工具活动记录、`step/end`、`turn/end`；Claude 原生工具审批经 `canUseTool` → DSH `ApprovalService`。M4-L2.1 Host Tool Bridge 已完成 P1 纯模块（每 turn DSH 工具快照 + text-only 结果投影）；in-process MCP 接入 `query()` 与 DSH `ctx.tools.execute` 属于 P2+，当前未启用（`capabilities.tools.hostBridge: 'none'`）。

完整设计见 [`docs/01-agent-driver-contract.md`](./docs/01-agent-driver-contract.md)、[`docs/m2/architecture.md`](./docs/m2/architecture.md)、M3 验收报告 [`docs/m3/m3-acceptance-report.md`](./docs/m3/m3-acceptance-report.md)、M4 L1 报告 [`docs/m4/m4-claude-driver-l1-report.md`](./docs/m4/m4-claude-driver-l1-report.md) 与 M4-L2.1 设计 [`docs/m4/m4-l2-host-tool-bridge-design.md`](./docs/m4/m4-l2-host-tool-bridge-design.md)。

## 仓库结构

| 路径 | 说明 |
|---|---|
| [`dsh-agent-runtime-dock/`](./dsh-agent-runtime-dock/README.md) | Cordis 插件包（`src/`、`test/`、`test-support/`、`ui/`、`experiments/`） |
| [`docs/`](./docs/01-agent-driver-contract.md) | Agent Driver 契约、架构设计与 M1/M2/M3/M4 实机验证报告 |
| [`docs/m3/README.md`](./docs/m3/README.md) | M3 进度索引（M3-A → M3-B2.3.4 → 最小可靠验收 → M4 交接） |
| [`docs/m4/README.md`](./docs/m4/README.md) | M4 Claude Driver L1 报告、L2.1 Host Tool Bridge 设计/P1 状态、能力声明与下一步 |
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
- **M4-L2.1 Host Tool Bridge — 方案已批准、P1 已完成（2026-12-25）**：设计见 [`docs/m4/m4-l2-host-tool-bridge-design.md`](./docs/m4/m4-l2-host-tool-bridge-design.md)（SDK in-process MCP + 精确锁定 `zod@4.6.7` 直接依赖）；P1 新增不可变 DSH 工具快照投影与 text-only 结果投影（新增 12 测试；全量 **185/185**）。`tools.hostBridge` 仍为 `'none'`，`compatLevel` 仍为 L1；MCP server 接线/生命周期/集成测试为 P2+ 待办。

**下一步：M4-L2.1 P2** — in-process MCP server 构造、host tool handler/scheduler 与集成测试（入口 [`docs/m4/README.md`](./docs/m4/README.md)；设计 [`docs/m4/m4-l2-host-tool-bridge-design.md`](./docs/m4/m4-l2-host-tool-bridge-design.md)；计划 [`docs/m4/m4-claude-driver-implementation-plan.md`](./docs/m4/m4-claude-driver-implementation-plan.md)）。随后 M4-L2.2 模型绑定与 M4-L2.3 跨进程恢复仍保持独立里程碑。路线图：[`docs/m2/m3-roadmap.md`](./docs/m2/m3-roadmap.md)。

## 环境要求

- Node.js >= 24（已用 DSH 自带 Node v24.22.3 验证）
- DeepSeek Harness 0.3.0-rc.5（peer 宿主）
- OpenCode 2.6.7（OpenCode Driver；版本门禁，其他版本 fail-closed）
- `@anthropic-ai/claude-agent-sdk@0.3.358`（Claude Driver 的官方 SDK 依赖；使用本机 Claude Code 认证）

## 运行测试

```powershell
$node = (Get-Command node).Source   # 或使用 DSH 自带 node.exe
Set-Location dsh-agent-runtime-dock
& $node --test
```

`experiments/` 下所有实验均使用独立临时 `DSH_HOME` Profile 与本地 mock LLM endpoint，不触碰生产 Profile，不持久化任何凭证。

## 开源协议

MIT — 见 [LICENSE](./LICENSE)。