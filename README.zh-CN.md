# dsh-agent-runtime-dock

中文 | [English](./README.md)

> **DeepSeek Harness (DSH) 0.3.x 外部 Agent Driver 基础设施**：以 DSH 为唯一模型配置来源，提供隔离的 Runtime 启动与管理，以及通用的 `ExternalAgentFacade` + OpenCode Driver（v2 Server API）。

## 项目简介

DSH 0.3 只有**一个 `ctx.agents.setFactory()` 槽位**，且官方 `AgentLoop` 会在启动时自动注册。本项目通过 **Factory Capture** 接管该槽位，按 Session 将输入路由到唯一 Driver，从而实现：

- **Native Driver**：代理捕获到的官方 factory，完整保留 DSH 原生 Loop 行为（默认，不受影响）。
- **外部 Driver**：让外部 Runtime（当前为 OpenCode 2.6.7）拥有自己的**原生 Agent Loop**、原生会话、工具与模型请求；DSH 保留外层 Session 身份、持久化事件日志、模型配置、凭证与 UI 投影。
- **一个 Session 只有一个 Loop**：外部会话不调用官方 DSH AgentLoop，杜绝第二次模型请求。
- **DSH 是唯一模型来源**：模型/Provider/Endpoint 由 `Model Resolver` → `Session Model Binding` → 版本门控的 `Model Adapter` 解析，仅注入隔离子进程环境；凭证不进入 argv、配置文件、日志或 Link。
- **每个 DSH Session 一个私有 Runtime**：`opencode serve` 绑定 loopback 随机端口，拥有独立临时配置/数据/DB/缓存和 SSE 事件流，Server 密码仅存于内存。

## 架构图

```mermaid
flowchart TB
  subgraph Host["DSH Host 0.3.x"]
    UI["Session Store / 投影 / UI"]
    Agents["ctx.agents（唯一 AgentFactory 槽位）"]
    Model["DSH 模型配置 + 凭证"]
  end

  subgraph Dock["dsh-agent-runtime-dock（Cordis 插件）"]
    Capture["Factory Capture（隔离 AgentLoop）"]
    Core["AgentRuntimeDock<br/>路由 / 绑定 / DriverSessionLink"]
    Native["Native Driver<br/>（官方 loop 代理）"]
    Facade["ExternalAgentFacade<br/>（DSH Agent 契约）"]
    subgraph Mgmt["Runtime Management"]
      Resolver["Model Resolver + Binding + Adapter"]
      Launcher["Runtime Launcher<br/>（隔离 env / 临时目录）"]
    end
    Driver["OpenCode Driver<br/>API client / SSE / Event Adapter"]
  end

  subgraph Runtime["私有 OpenCode 2.6.7（每 DSH Session 一个）"]
    Serve["opencode serve（127.0.0.1:随机端口）"]
    Loop["OpenCode 原生 Agent Loop<br/>模型 / 原生工具 / 原生会话"]
  end

  Agents -->|setFactory| Core
  Capture --> Native
  Core -->|默认 Driver| Native
  Core -->|Session 显式绑定| Facade
  Model --> Resolver --> Launcher -->|启动 serve| Serve
  Facade --> Driver
  Driver <-->|HTTP API + SSE /api/event| Serve
  Serve --> Loop
  Driver -->|canonical + DSH 已知事件 / plugin: 记录| Facade
  Facade -->|turn/step、assistant/message、status| UI
```

**一轮外部会话执行流程**：`agent.followup()` → `DriverSessionRuntime.send()` → `POST /api/session/{id}/prompt` → OpenCode 运行原生 Loop → `GET /api/event` SSE（`session.text.delta`、`session.tool.*`、`session.execution.succeeded`）→ `OpenCodeEventAdapter`（Native → Canonical → DSH Projection）→ 写入 `turn/start`、`user/message`、`step/start`、`assistant/message`（含 `surfaceOp` 与 stream）、`step/end`、`turn/end` 及可忽略的 `plugin:agent-driver/opencode-*` 记录 → `agent/status` 回到 `idle`。

完整设计见 [`docs/01-agent-driver-contract.md`](./docs/01-agent-driver-contract.md)、[`docs/m2/architecture.md`](./docs/m2/architecture.md) 与 M3-B1 报告 [`docs/m3/m3-b1-external-agent-facade-opencode-driver.md`](./docs/m3/m3-b1-external-agent-facade-opencode-driver.md)。

## 仓库结构

| 路径 | 说明 |
|---|---|
| [`dsh-agent-runtime-dock/`](./dsh-agent-runtime-dock/README.md) | Cordis 插件包（`src/`、`test/`、`test-support/`、`ui/`、`experiments/`） |
| [`docs/`](./docs/01-agent-driver-contract.md) | Agent Driver 契约、架构设计与 M1/M2/M3 实机验证报告 |
| [`docs/m3/README.md`](./docs/m3/README.md) | M3 进度索引（M3-A → M3-B1） |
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

最新实现报告：[`docs/m3/m3-b1-external-agent-facade-opencode-driver.md`](./docs/m3/m3-b1-external-agent-facade-opencode-driver.md)；后续路线：[`docs/m2/m3-roadmap.md`](./docs/m2/m3-roadmap.md)。

## 环境要求

- Node.js >= 24（已用 DSH 自带 Node v24.22.3 验证）
- DeepSeek Harness 0.3.0-rc.5（peer 宿主）
- OpenCode 2.6.7（OpenCode Driver；版本门禁，其他版本 fail-closed）

## 运行测试

```powershell
$node = (Get-Command node).Source   # 或使用 DSH 自带 node.exe
Set-Location dsh-agent-runtime-dock
& $node --test
```

`experiments/` 下所有实验均使用独立临时 `DSH_HOME` Profile 与本地 mock LLM endpoint，不触碰生产 Profile，不持久化任何凭证。

## 开源协议

MIT — 见 [LICENSE](./LICENSE)。