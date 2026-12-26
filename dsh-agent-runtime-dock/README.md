# dsh-agent-runtime-dock（M1 + M2 + M3 + M4-L1 + M4-L2.1）

[中文](./README.md) | [English](./README.en.md) | [仓库根 README](../README.zh-CN.md)

> **版本**：`1.0.1`
> **1.0.1 状态**：Core Canonical Event 字段校验；Claude 当前 turn steer/inject、Question Bridge（blocking）、Image/File 输入、Transcript/Activity 投影与受控 Hooks/MCP/Plugins；OpenCode Question Bridge、Image/File 输入（真实 `opencode.exe` v2.6.7 验证）、in-process detach/reattach；统一能力矩阵与 UI。`node --test` 340/340。**Pi Driver 未实现（暂停）**；OpenCode 跨 OS 进程恢复仍 blocked。
> **目标宿主**：DeepSeek Harness Desktop **0.3.x**；强版本门禁要求宿主 `@deepseek-ai/dsh-agent-loop` 满足 **`>=0.3.0-rc.5 <0.4.0-0`**（含 0.3.0-rc.5 基线），范围外或无法识别版本时插件拒绝加载（不注册任何服务/Driver/Factory）。
> **当前状态**：M1/M2 已完成；**M3 最小可靠验收 PASS（2026-12-25：自动化 149/149、真实 DSH CLI Profile 19/19；包含 OpenCode Driver 与 Host Tool Bridge）**，`compatLevel` L1 — 见 [`../docs/m3/m3-acceptance-report.md`](../docs/m3/m3-acceptance-report.md)；**M4 Claude Driver L1 PASS（2026-12-25：Claude 24/24、真实官方 SDK smoke PASS）** — 见 [`../docs/m4/m4-claude-driver-l1-report.md`](../docs/m4/m4-claude-driver-l1-report.md)；**M4-L2.1 Host Tool Bridge PASS（2026-12-25：H01–H21 全部通过；L2.1 专项 61/61、全量 234/234；真实 `host_ping` smoke 单次调用功能 PASS；`tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`tools.additionalContexts: false`，`compatLevel` L1）** — 见 [`../docs/m4/m4-l2-host-tool-smoke-report.md`](../docs/m4/m4-l2-host-tool-smoke-report.md) 与 [`../docs/m4/m4-l2-host-tool-acceptance-report.md`](../docs/m4/m4-l2-host-tool-acceptance-report.md)。
> 方案 C 依赖 DSH/Cordis 内部机制，DSH 升级必须重跑兼容金丝雀 + 测试；详见 `../docs/04`、`../docs/07`。

## 架构总览

![架构图](../docs/architecture.svg)

详见[仓库根 README](../README.zh-CN.md)、[`../docs/m2/architecture.md`](../docs/m2/architecture.md)、[`../docs/m3/m3-acceptance-report.md`](../docs/m3/m3-acceptance-report.md)、[`../docs/m4/m4-l2-host-tool-bridge-design.md`](../docs/m4/m4-l2-host-tool-bridge-design.md)、[`../docs/m4/m4-l2-host-tool-smoke-report.md`](../docs/m4/m4-l2-host-tool-smoke-report.md) 与 [`../docs/m4/m4-l2-host-tool-acceptance-report.md`](../docs/m4/m4-l2-host-tool-acceptance-report.md)。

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
- **M3-B2 / M3-B2.3**：控制/输入桥（`send`/`steer`/`inject`/`interrupt`/`cancel`）、审批桥（DSH `ApprovalService` 唯一权威）与 OpenCode Host Tool Bridge（每 Runtime loopback MCP + bearer、facade 快照、`dsh_` 前缀、安全边界 reconnect、`ctx.tools.execute` 管线、唯一 DSH 审批、text-only 结果边界、safe/unsafe 调度、双通道取消/超时/quiescence 与 dispose）。M3 最小可靠验收 PASS（149/149 自动化、19/19 真实 DSH CLI Profile）；`compatLevel` L1。见 [`../docs/m3/m3-acceptance-report.md`](../docs/m3/m3-acceptance-report.md) 与 [`../docs/m3/m3-technical-debt.md`](../docs/m3/m3-technical-debt.md)。

### M4（Claude Driver）
- **M4-L1 PASS**：官方 `@anthropic-ai/claude-agent-sdk@0.3.358` 精确锁定（`runtimeMode: 'sdk'`，内嵌 Claude Code 2.1.358）；`src/drivers/claude/*` 已实现注册/路由、create/dispose + 同进程 reattach、每 DSH turn 一次 `query()`、流式文本 + canonical/DSH 投影、错误、interrupt/cancel/超时、`canUseTool` → DSH `ApprovalService` 单审批、多 Session 隔离与真实官方 SDK smoke。Claude 24/24；L1 时全量 173/173；`compatLevel` L1。见 [`../docs/m4/m4-claude-driver-l1-report.md`](../docs/m4/m4-claude-driver-l1-report.md)。
- **M4-L2.1 Host Tool Bridge — PASS**：每 turn 不可变 DSH 工具快照（`ctx.tools.getAll(facade)`）→ 官方 `createSdkMcpServer` in-process MCP（`mcp__dsh__<raw>`，精确锁定 `zod@4.6.7 fromJSONSchema`）→ 快照绑定 handler/scheduler → 只经 `ctx.tools.execute` 执行（无 `log/toolStep`，内部 `maxParallelToolCalls=1`）→ text-only 结果投影；精确快照 host wire name 审批 guard 防双审批，DSH `ApprovalService` 仍为唯一审批权威；abort → waitForQuiescence → close MCP server → turn/end 生命周期。H01–H21 全部通过；L2.1 专项 61/61；全量 234/234；真实官方 SDK `host_ping` smoke（模型 `deepseek-v4-flash`、Claude Code 2.1.358）单次调用功能 PASS。能力声明：`tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`tools.additionalContexts: false`、`compatLevel: 'L1'`。见 [`../docs/m4/m4-l2-host-tool-acceptance-report.md`](../docs/m4/m4-l2-host-tool-acceptance-report.md)。

## 尚未实现（不得误读为已完成）

- **M4-L2.2**：Claude manager 模型绑定 / DSH 模型选择（`models.selection`、`effort`），保留 SDK 认证边界；**M4-L2.3**：Claude 原生 Session 跨进程恢复（目前仅同进程 live reattach；跨进程 `resume` / `createFromData(restore)` 显式 `DRIVER_RESUME_FAILED`）。
- Host Tool `additionalContexts`/concluded 注入、Host Tool Claude↔DSH callId 关联与并行工具能力（`parallelCalls: false`）仍未支持/不宣称。
- Claude L1 延后项：`steer`/`inject`、Question Bridge（`AskUserQuestion`）、Image/File、原生 hooks/MCP/plugins、完整 Transcript/UI activity 投影。
- **OpenCode 完整能力技术债**见 [`../docs/m3/m3-technical-debt.md`](../docs/m3/m3-technical-debt.md)（例如 callId 关联、Image/File、完整 Transcript）。
- **DSH 原生 `Agent Runtime` 设置页与 session driver 入口**：`settings.section`（默认 driver、driver 列表、session 选择）+ `conversation.session.header.actions` / `conversation.input.left` 的 session driver chip；host API `/agent-runtime-dock/api/*`，选择持久化在 `ui-config.json`；已开始 turn 的绑定 session 只读锁定；blank（未开始 turn）会话可切换 driver 并重建 agent。独立控制台仍保留。
- **真实认证探针未实现**：默认 `authentication_unknown`；`testConnection` 只是“带 DSH 模型配置启动 CLI 的模式探针（`--version`）”，不发模型 API 请求。
- **Pi Driver（M5）** 与 `Pi Model Adapter` 仍 fail-closed。
- **M1-D 实机仅 headless/CLI Profile**；Desktop UI/Web、`dsh plugin add` 安装流程尚未实测。
- **Native Driver 默认不写模型绑定记录**（保持 M1 行为）；模型绑定 API 供外部 Driver/管理层使用。

## 测试与验证

```powershell
$node = "C:\Users\<USER>\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
Set-Location D:\project\dsh-agent-loop\dsh-agent-runtime-dock

& $node --test                              # 234 pass / 0 fail（M3 + M4-L1 + M4-L2.1）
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
| `src/drivers/opencode/` | M3 OpenCode Driver（driver / api-client / event-stream / event-adapter / host-tool-* / capabilities / errors） |
| `src/drivers/claude/` | M4 Claude Driver（L1 + L2.1：driver / session / sdk-client / event-adapter / approval-bridge / capabilities / errors / host-tool-snapshot / host-tool-result / host-tool-bridge） |
| `ui/console.html` | 暗色管理控制台（真实 API 连接） |
| `experiments/m2/`、`experiments/m2-profile/` | M2 真实环境与独立 Profile 实验（含测试夹具） |

## 文档

- M2 总览与九项交付索引：[`../docs/m2/README.md`](../docs/m2/README.md)
  - [`architecture.md`](../docs/m2/architecture.md)、[`cli-discovery.md`](../docs/m2/cli-discovery.md)、[`model-resolver.md`](../docs/m2/model-resolver.md)、[`model-adapters.md`](../docs/m2/model-adapters.md)、[`opencode-spike.md`](../docs/m2/opencode-spike.md)、[`ui.md`](../docs/m2/ui.md)、[`security.md`](../docs/m2/security.md)、[`api-contract.md`](../docs/m2/api-contract.md)、[`test-report.md`](../docs/m2/test-report.md)、[`m3-roadmap.md`](../docs/m2/m3-roadmap.md)
- **M3-A OpenCode 实机验证报告**：[`../docs/m3/m3-a-opencode-runtime-verification.md`](../docs/m3/m3-a-opencode-runtime-verification.md)
- **M3-B0 Runtime API 选型报告**：[`../docs/m3/m3-b0-opencode-runtime-api-spike.md`](../docs/m3/m3-b0-opencode-runtime-api-spike.md)
- **M3-B1 Facade + OpenCode Driver 报告**：[`../docs/m3/m3-b1-external-agent-facade-opencode-driver.md`](../docs/m3/m3-b1-external-agent-facade-opencode-driver.md)
- **M3 最小可靠验收报告**：[`../docs/m3/m3-acceptance-report.md`](../docs/m3/m3-acceptance-report.md)
- **M3 后置技术债**：[`../docs/m3/m3-technical-debt.md`](../docs/m3/m3-technical-debt.md)
- **M4 Claude Driver 入口**：[`../docs/m4/README.md`](../docs/m4/README.md)
- **M4-L1 实现与验收报告**：[`../docs/m4/m4-claude-driver-l1-report.md`](../docs/m4/m4-claude-driver-l1-report.md)
- **M4-L2.1 Host Tool Bridge 架构审查与设计**：[`../docs/m4/m4-l2-host-tool-bridge-design.md`](../docs/m4/m4-l2-host-tool-bridge-design.md)
- **M4-L2.1 P4 真实 Smoke 报告**：[`../docs/m4/m4-l2-host-tool-smoke-report.md`](../docs/m4/m4-l2-host-tool-smoke-report.md)
- **M4-L2.1 最终验收报告（H01–H21）**：[`../docs/m4/m4-l2-host-tool-acceptance-report.md`](../docs/m4/m4-l2-host-tool-acceptance-report.md)
- **M4 实施计划**：[`../docs/m4/m4-claude-driver-implementation-plan.md`](../docs/m4/m4-claude-driver-implementation-plan.md)
- M1 交付：[`../docs/03`](../docs/03-m1-implementation-report.md)、[`../docs/04`](../docs/04-factory-capture-mechanism.md)、[`../docs/05`](../docs/05-m1-profile-verification.md)、[`../docs/06`](../docs/06-m0-m1-interface-changes.md)、[`../docs/07`](../docs/07-plan-c-conclusion-and-m2-plan.md)

## 边界

- 不修改 `dsh-loop-dock`、`relay-dsh-plugin-claude` 的 `main`；不触碰生产 `~/.dsh/profiles/desktop`。
- 仓库内不复制 DSH/外部依赖；测试夹具（`m1-mock-llm`、`m2-profile-probe`）仅存在于 `experiments/`，不属于发布内容。
- 包已设置 `publishConfig`（registry `https://registry.npmjs.org/`，access public），可发布 npm。