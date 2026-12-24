# dsh-agent-runtime-dock（M1 + M2 + M3-B1 基础设施）

[中文](./README.md) | [English](./README.en.md) | [仓库根 README](../README.zh-CN.md)

> **版本**：`0.2.0-alpha.0`
> **目标宿主**：DeepSeek Harness Desktop **0.3.0-rc.5**
> **当前状态**：M1/M2 已完成；M3-A OpenCode 实机验证（59/59）；M3-B0 Runtime API 选型（38/38）；**M3-B1 通用 `ExternalAgentFacade` + OpenCode Driver（L1）已实现并注册**（自动化测试 79/79、真实 DSH Profile 12/12）。路线见 [`../docs/m2/m3-roadmap.md`](../docs/m2/m3-roadmap.md) 与 [`../docs/m3/README.md`](../docs/m3/README.md)。
> 方案 C 依赖 DSH/Cordis 内部机制，DSH 升级必须重跑兼容金丝雀 + 测试；详见 `../docs/04`、`../docs/07`。

## 架构总览

```mermaid
flowchart LR
  subgraph DSH["DSH Host 0.3.x"]
    A["ctx.agents（唯一 AgentFactory）"]
    M["DSH 模型配置 + 凭证"]
    S["Session Store / 投影 / UI"]
  end
  subgraph Dock["Dock 插件"]
    C["AgentRuntimeDock<br/>路由 / Link 持久化"]
    N["Native Driver（官方 loop 代理）"]
    F["ExternalAgentFacade"]
    B["Model Resolver + Binding + Adapter"]
    L["Runtime Launcher"]
    O["OpenCode Driver<br/>API client + SSE + Event Adapter"]
  end
  subgraph OC["私有 OpenCode 2.6.7（每 Session 一个）"]
    Srv["opencode serve + 原生 Agent Loop"]
  end
  A --> C
  C -->|默认| N
  C -->|显式绑定| F
  M --> B --> L -->|启动私有进程| Srv
  F --> O <-->|HTTP + SSE| Srv
  O -->|canonical + DSH 事件| F --> S
```

详见[仓库根 README](../README.zh-CN.md) 与 [`../docs/m2/architecture.md`](../docs/m2/architecture.md)。

## 已实现能力

### M1（保持并通过回归）
- **唯一 AgentFactory**：`src/plugin.mjs` 向宿主 `ctx.agents.setFactory()` 注册唯一 Dock factory，官方 `agent-loop` 行由 `cordis.patch.yml` 禁用。
- **Factory Capture（方案 C）**：`src/capture.mjs` 用 `ctx.isolate('agentLoop').extend({ agents: facade })` 捕获官方 `AgentLoop.factory`。
- **Dock 核心 / Native Driver**：`src/dock.mjs`、`src/native-driver.mjs`；无 native 特判；Session Link 持久化 `src/link.mjs` / `src/link-store.mjs`。

### M2（本次新增，位于 `src/management/` 与 `ui/`）
- **Runtime Registry**（`runtime-registry.mjs`）：3 个内置 Runtime（`claude-code` / `opencode` / `pi`）；管理配置持久化；**显式拒绝模型/provider/endpoint/凭证字段**（`RUNTIME_CONFIG_FORBIDDEN`）、保留 env 名与模型/凭证类启动参数。
- **CLI Discovery**（`cli-discovery.mjs`）：PATH、Windows `%APPDATA%\npm` / `%LOCALAPPDATA%\pnpm` 等全局目录、自定义路径、注册记录；`.exe/.cmd/.bat` 支持（`.ps1` 拒绝）；重复候选；安全探针（隔离环境、超时、`cmd.exe /d /s /c` 引号处理）。
- **Runtime Health**（`health.mjs`）：八态 `not_installed / detected / version_incompatible / authentication_unknown / authentication_required / model_incompatible / runtime_error / ready`；文件存在或版本成功不等于 Ready；认证默认 `unknown`。
- **DSH Model Resolver**（`model-resolver.mjs`）：读取 DSH `agentDefaultModel` → `llm.resolveModelInfo` → `llm.listConfigurableProviders` → `settings.describe({redactSecrets:true})` → `credentials.describe`；输出只读 `ResolvedModelConfig`（只含 `secretRef` 与 `configured`，不含明文）；`source.revision` 随 DSH 模型相关配置变化。
- **Model Adapters**（`model-adapters.mjs`）：
  - Claude：Anthropic 端点规则 + `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY`/`--model` 映射；`verified:true`（仅映射层，真实 CLI 启动探针通过）；
  - OpenCode：按官方文档生成自定义 provider JSON（`providers`/`settings.baseURL`/`models.limit`/`env`），隔离临时配置/数据/DB（`OPENCODE_CONFIG`/`OPENCODE_CONFIG_CONTENT`/`OPENCODE_CONFIG_DIR`/`OPENCODE_DB`/`XDG_*`）；**M3-A 已对 OpenCode v2.6.7 实机验证**（真实 DeepSeek 请求 + 本地 mock endpoint + 异常/超时/销毁清理），`verified:true` + `testedVersions:['2.6.7']`，其他版本 fail-closed；`--standalone` 需由 Driver 显式传入；
  - Pi：`verified:false`，fail-closed（`MODEL_ADAPTER_UNVERIFIED`）。
- **Model Binding**（`model-binding.mjs`、`session-model-binding-store.mjs`）：新建绑定；恢复默认保留原模型快照；显式切换；凭证引用在模型身份不变时刷新；不兼容/跨 runtime 切换阻止；可通过 DSH Session 插件记录 `plugin:agent-runtime-dock/model-binding` 持久化（仅非敏感快照）。
- **Runtime Launcher**（`runtime-launcher.mjs`）：隔离临时目录/文件（无明文凭证）、清洗子进程环境（剥离环境变量密钥）、凭证仅入 env、禁止 secret 进入 argv/文件、超时/树杀/`dispose` 清理、输出脱敏。
- **Management API**（`manager.mjs`）：Cordis 服务 `ctx.get('agentRuntimeManagement')`（同时 `ctx.agentRuntimeDock.management`）；方法见 `../docs/m2/api-contract.md`。
- **独立管理控制台**（`console-server.mjs` + `ui/console.html`）：暗色主题、真实 API 驱动、token 保护、loopback；**需在配置中 `management.console.enabled: true` 才会启动**。

## 参考项目（两个）

本包的设计与迁移以以下两个既有项目为参考（均保持独立、未修改）：

1. **[`dsh-loop-dock`](https://github.com/our16/dsh-loop-dock)**（v0.1.0）：原多 Loop / Driver Dock，参考「唯一 AgentFactory」、Factory Capture、Session Link 与模块迁移；不复用其 0.1 时代 vendored loop。
2. **[`relay-dsh-plugin-claude`](https://github.com/our16/relay-dsh-plugin-claude)**（v0.2.5-rc.1）：Claude Code 接入 DSH 的成熟实践（L0），参考原生会话生命周期、事件归一化、审批/提问桥接，作为 M4 Claude Driver 能力来源；不沿用 `llm/stream` 双环拦截。

详见 [`../docs/00-joint-audit-report.md`](../docs/00-joint-audit-report.md) 与 [`../docs/02-migration-and-roadmap.md`](../docs/02-migration-and-roadmap.md)。

- **M3-B1.1 稳定性验证已完成（COMPLETE）**：真实 DeepSeek 20 轮、并发/隔离、F01–F10 故障注入、资源与安全检查及全量回归全绿；报告 [`../docs/m3/m3-b1.1-stability-report.md`](../docs/m3/m3-b1.1-stability-report.md)。

## 尚未实现（不得误读为已完成）

- **DSH 原生设置页 `Agent Runtime`（client `settings.section` slot）未实现**；当前只有独立控制台。M3.1 计划完成 Remote 命名空间 + client bundle。
- **真实认证探针未实现**：默认 `authentication_unknown`；`testConnection` 只是“带 DSH 模型配置启动 CLI 的模式探针（`--version`）”，不发模型 API 请求。
- **OpenCode Server/API/SDK 入口已由 M3-B0 验证（38/38）**；`@opencode/sdk` 嵌入模式不用于第一版；ACP 备选。Pi Model Adapter 仍 fail-closed。
- **OpenCode Driver（M3-B1，L1）与通用 External Agent Facade 已实现并注册**；Native 仍为默认 Driver，OpenCode 通过 Session Driver 显式绑定。Host Tool Bridge、完整审批/提问桥接、steer/interrupt 统一语义、跨进程 Session 恢复与 Claude/Pi Driver 仍未实现；路线见 `../docs/m2/m3-roadmap.md`，报告见 `../docs/m3/m3-b1-external-agent-facade-opencode-driver.md`。
- **M1-D 实机仅 headless/CLI Profile**；Desktop UI/Web、`dsh plugin add` 安装流程尚未实测。
- **Native Driver 默认不写模型绑定记录**（保持 M1 行为）；模型绑定 API 供外部 Driver/管理层使用。

## 测试与验证

```powershell
$node = "C:\Users\<USER>\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
Set-Location D:\project\dsh-agent-loop\dsh-agent-runtime-dock

& $node --test                              # 79 pass / 0 fail（M1+M2+M3-A+M3-B1）
& $node experiments/m1-a/run.mjs            # Factory Capture：7 场景 / 140 断言
& $node experiments/m1-b/run.mjs            # 插件 + Native Driver 冒烟：20/20
& $node experiments/m1-compat/check.mjs     # 兼容金丝雀（0.3 支持；0.2.0-rc.1 不兼容）
& $node experiments/m1-d/run.mjs            # M1 独立 Profile：26/26（临时 DSH_HOME）
& $node experiments/m2/run.mjs              # M2 真实环境检测 + Claude CLI 启动：14/14
& $node experiments/m2-profile/run.mjs      # M2 独立 Profile（Management/Console API）：17/17
& $node experiments/m3-a/run.mjs            # M3-A OpenCode v2.6.7 实机：59/59（真实 DeepSeek + 本地 mock + 清理；需已安装/指定 OpenCode 与 DEEPSEEK_API_KEY）
& $node experiments/m3-b0/run.mjs           # M3-B0 Server/API/SDK/ACP Spike：38/38
& $node experiments/m3-b1/run.mjs           # M3-B1 真实 DSH Profile + OpenCode Driver：12/12（本地 mock 凭证）
```

- 测试只使用临时目录/临时 `DSH_HOME`；**不会触碰 `~/.dsh/profiles/desktop`**。
- 日志：`experiments/logs/m3b1-full-tests.log`（最新完整测试）、`experiments/m3-b1/logs/`、`experiments/m3-b0/logs/`、`experiments/m3-a/logs/`、`experiments/m2/logs/`、`experiments/m2-profile/logs/`、`experiments/m1-*/logs/`。
- M3-A 的 OpenCode CLI 安装在临时目录 `%TEMP%/opencode/m3-opencode/cli`（v2.6.7）；真实模式需要 `~/.dsh/.credentials.yaml` 中存在 `DEEPSEEK_API_KEY`（或设置 `M3A_USE_REAL_KEY=0` 只跑本地 mock 检查，但总报告会因缺少真实模式失败）。

## 包结构

| 路径 | 说明 |
|---|---|
| `src/index.mjs` / `plugin.mjs` / `dock.mjs` / `capture.mjs` / `native-driver.mjs` | M1 核心（Factory Capture / Dock / Native Driver / 插件入口） |
| `src/link.mjs` / `link-store.mjs` | M1 Session Link |
| `src/management/runtime-registry.mjs` | Runtime Registry（管理配置，无模型配置） |
| `src/management/cli-discovery.mjs` | CLI 发现 + 安全探针 + Windows `.cmd/.bat` 启动规格 |
| `src/management/health.mjs` | 八态健康状态机 |
| `src/management/model-resolver.mjs` | DSH Model Resolver（只读配置解析） |
| `src/management/model-adapters.mjs` | Claude / OpenCode / Pi Model Adapters + 兼容性检查 |
| `src/management/model-binding.mjs` / `session-model-binding-store.mjs` | Session 模型绑定策略与 DSH Session 持久化 |
| `src/management/runtime-launcher.mjs` | 隔离进程启动 / 清理 / 脱敏 |
| `src/management/manager.mjs` | `AgentRuntimeManager`（Management API 编排） |
| `src/management/console-server.mjs` | 可选 loopback HTTP 控制台服务器 |
| `src/management/errors.mjs` | M2 错误模型 / 错误码 |
| `src/dsh-packages.mjs` | 真实 DSH Profile 下的 `@deepseek-ai/*` 包解析桥接 |
| `src/runtime/external-agent-facade.mjs` | M3-B1 通用 External Agent Facade（DSH Agent 契约） |
| `src/drivers/opencode/` | M3-B1 OpenCode Driver（driver / api-client / event-stream / event-adapter / capabilities / errors） |
| `ui/console.html` | 暗色管理控制台（真实 API 连接） |
| `experiments/m2/`、`experiments/m2-profile/` | M2 真实环境与独立 Profile 实验（含测试夹具） |

## 文档

- M2 总览与九项交付索引：[`../docs/m2/README.md`](../docs/m2/README.md)
  - [`architecture.md`](../docs/m2/architecture.md)、[`cli-discovery.md`](../docs/m2/cli-discovery.md)、[`model-resolver.md`](../docs/m2/model-resolver.md)、[`model-adapters.md`](../docs/m2/model-adapters.md)、[`opencode-spike.md`](../docs/m2/opencode-spike.md)、[`ui.md`](../docs/m2/ui.md)、[`security.md`](../docs/m2/security.md)、[`api-contract.md`](../docs/m2/api-contract.md)、[`test-report.md`](../docs/m2/test-report.md)、[`m3-roadmap.md`](../docs/m2/m3-roadmap.md)
- **M3-A OpenCode 实机验证报告**：[`../docs/m3/m3-a-opencode-runtime-verification.md`](../docs/m3/m3-a-opencode-runtime-verification.md)
- **M3-B0 Runtime API 选型报告**：[`../docs/m3/m3-b0-opencode-runtime-api-spike.md`](../docs/m3/m3-b0-opencode-runtime-api-spike.md)
- **M3-B1 Facade + OpenCode Driver 报告**：[`../docs/m3/m3-b1-external-agent-facade-opencode-driver.md`](../docs/m3/m3-b1-external-agent-facade-opencode-driver.md)
- M1 交付：[`../docs/03`](../docs/03-m1-implementation-report.md)、[`../docs/04`](../docs/04-factory-capture-mechanism.md)、[`../docs/05`](../docs/05-m1-profile-verification.md)、[`../docs/06`](../docs/06-m0-m1-interface-changes.md)、[`../docs/07`](../docs/07-plan-c-conclusion-and-m2-plan.md)

## 边界

- 不修改 `dsh-loop-dock`、`relay-dsh-plugin-claude` 的 `main`；不触碰生产 `~/.dsh/profiles/desktop`。
- 仓库内不复制 DSH/外部依赖；测试夹具（`m1-mock-llm`、`m2-profile-probe`）仅存在于 `experiments/`，不属于发布内容。
- 包仍为 `private: true`，未发布 npm。