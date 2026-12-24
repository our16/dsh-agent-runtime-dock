# M2 · Agent Runtime 管理中心与 DSH 模型统一下发

> 状态：**M2 基础设施与本机验证已完成（2026-12-24）**；本阶段**未实现**完整 Claude / OpenCode / Pi Driver（按任务边界）。
> 包版本：`dsh-agent-runtime-dock@0.2.0-alpha.0`；目标宿主 DSH **0.3.0-rc.5**。

## 文档索引（对应交付要求）

| 要求 | 文档 |
|---|---|
| Runtime Management Architecture | [`architecture.md`](./architecture.md) |
| CLI Discovery Specification | [`cli-discovery.md`](./cli-discovery.md) |
| Model Resolver Specification（含 Model Binding） | [`model-resolver.md`](./model-resolver.md) |
| Runtime Model Adapter Specification | [`model-adapters.md`](./model-adapters.md)；OpenCode Spike：[`opencode-spike.md`](./opencode-spike.md) |
| Runtime Management UI Specification | [`ui.md`](./ui.md) |
| Security Design | [`security.md`](./security.md) |
| API Contract | [`api-contract.md`](./api-contract.md) |
| Automated Test Report | [`test-report.md`](./test-report.md) |
| M3 Implementation Roadmap | [`m3-roadmap.md`](./m3-roadmap.md) |

## 核心原则落地

1. **DSH 是唯一模型配置来源**：`RuntimeModelResolver` 只读取 DSH `agentDefaultModel` / `llm` / `llm.listConfigurableProviders()` / `settings.describe({redactSecrets:true})` / `credentials.describe`；`RuntimeRegistry` 持久化配置显式拒绝 `model/provider/endpoint/baseURL/apiKey/secretRef/temperature...` 字段（`RUNTIME_CONFIG_FORBIDDEN`）。
2. **不建立第二套模型库**：运行时配置只保存 CLI 路径、参数、安全环境变量、超时、退出策略、启用状态；Session 模型绑定只保存非敏感快照与 credential ref。
3. **状态分离**：`not_installed / detected / version_incompatible / authentication_unknown / authentication_required / model_incompatible / runtime_error / ready` 八态；`ready` 必须同时满足可执行探针成功、版本兼容、模型兼容、Adapter 已验证、认证已确认、Driver 已注册；文件存在绝不等于 Ready。
4. **分层**：Management API / Runtime Registry（配置）、CLI Discovery + Health（探测）、Model Resolver + Adapters（模型转换）、Runtime Launcher（进程/凭证/清理）、Driver（执行协议）各自独立；Native Driver 不含任何外部 Runtime 逻辑。
5. **凭证**：任何 UI/API/日志/绑定快照不含明文凭证；`secretRef` 仅为引用；Launcher 把凭证只注入子进程环境；临时配置文件禁止写入明文凭证；输出脱敏。
6. **RuntimeMode**：Registry 与 Adapter 均声明 `cli | sdk | server | embedded` 与支持模式；M2 的 CLI 管理层只负责发现 CLI 与启动可执行文件，不强制 Driver 只能用 CLI。

## 能力状态矩阵

| 能力 | 状态 | 证据 / 说明 |
|---|---|---|
| Runtime Registry（3 个内置 Runtime、配置持久化、模型字段禁止） | **已实现** | `src/management/runtime-registry.mjs`；`test/management/registry-discovery-health.test.mjs` |
| CLI 自动发现（PATH、Windows npm/pnpm 全局、自定义路径、注册记录、重复安装、`.exe/.cmd/.bat`） | **已实现** | `src/management/cli-discovery.mjs`；真实环境发现 Claude Code `2.1.346`（`C:\Users\...\AppData\Roaming\npm\claude.cmd`），OpenCode/Pi 未安装 |
| 安全版本/执行探针（隔离环境、超时、.cmd 引号处理） | **已实现** | `runCliProbe`，真实 `.cmd --version` 通过；测试覆盖超时/失败/环境剥离 |
| 八态健康状态机 | **已实现** | `src/management/health.mjs`；状态单测 + Manager 集成测试 |
| 认证检测 | **部分实现** | 状态机与可注入 `authProbe` 已实现；**未实现各 Runtime 的真实非侵入认证探针**，默认一律 `unknown`（不误报成功）；测试连接只验证“带 DSH 模型环境启动 CLI”，不发模型 API 请求 |
| DSH Model Resolver（当前默认模型、provider 配置、endpoint、credential ref、参数、revision） | **已实现** | `src/management/model-resolver.mjs`；真实 DSH host 与独立 Profile 读取 `m1-ping/ping` 成功 |
| Claude Model Adapter（env/args 映射、Anthropic 端点规则、参数声明） | **已实现（映射层）** | `claudeModelAdapter`；真实 Claude CLI 启动测试通过；**不是 Claude Driver** |
| OpenCode Model Adapter（按官方文档生成自定义 provider JSON、隔离临时配置/环境） | **已实现（M3-A 实机验证，版本门控）** | `openCodeModelAdapter`；M3-A 对 OpenCode **2.6.7** 实机验证通过（真实 DeepSeek 请求 + 本地 mock endpoint、`OPENCODE_CONFIG`/`CONTENT`、隔离 env/db、流式事件、清理），`verified:true` + `testedVersions:['2.6.7']`；其他版本/未检测版本 fail-closed；详见 `docs/m3/m3-a-opencode-runtime-verification.md` |
| OpenCode Runtime 接口选型（M3-B0） | **已完成（38/38）** | `opencode serve` v2 API + SSE 为主接入方式，ACP 备选，SDK 嵌入不用于第一版；Runtime 粒度选每 DSH Session 一个私有 Runtime；Session/事件/流式/工具/权限/中断/steer/MCP/提问/恢复/隔离/销毁全部实机通过；详见 `docs/m3/m3-b0-opencode-runtime-api-spike.md` |
| External Agent Facade + OpenCode Driver（M3-B1） | **已完成（L1）** | `src/runtime/external-agent-facade.mjs` + `src/drivers/opencode/*`；真实 DSH CLI Profile 12/12、单元/集成 79/79、M1/M2/M3-A/M3-B0 回归全绿；详见 `docs/m3/m3-b1-external-agent-facade-opencode-driver.md` |
| Pi Model Adapter | **部分实现（仅 fail-closed 声明）** | 未验证 Pi 模型接口；`MODEL_ADAPTER_UNVERIFIED`，阻止启动 |
| Model Binding（新建绑定/恢复保留/显式切换/凭证引用刷新/不兼容阻止；Session 日志插件记录） | **已实现** | `src/management/model-binding.mjs`、`session-model-binding-store.mjs`；Memory + DSH Session store 测试通过；M1 Native 默认不写绑定记录（保持 M1 行为） |
| Runtime Launcher（隔离临时目录/文件、凭证只入 env、清洗环境、超时/中止、树杀、输出脱敏、清理） | **已实现** | `src/management/runtime-launcher.mjs`；单元 + 真实 Claude `--version` 启动验证 |
| AgentRuntimeManager（Management API） | **已实现** | `src/management/manager.mjs`；通过 Cordis `ctx.provide('agentRuntimeManagement')` 与 `dock.management` 暴露 |
| 独立管理控制台（HTTP API + 暗色 UI） | **已实现（独立控制台）** | `src/management/console-server.mjs` + `ui/console.html`；token 保护、真实 API 测试；需在配置中 `management.console.enabled: true` |
| **DSH 设置页一级入口 `Agent Runtime`（client slot）** | **尚未实现** | 需要新增 DSH Remote 命名空间与 `dsh.client` 构建产物；M2 未做，见 `ui.md` “与 DSH 原生设置页的差距” |
| 真实 OpenCode / Claude / Pi Driver | **尚未实现（本阶段明确不做）** | 见 `m3-roadmap.md`；OpenCode 为首个验证对象 |

## 验证数字

| 验证 | 结果 | 日志 |
|---|---|---|
| 完整自动化测试（M1 回归 + M2 新增；M3-A 后 73 项） | **73 pass / 0 fail**（M1 50 + M2 21 + M3-A 2） | `dsh-agent-runtime-dock/experiments/logs/m3-full-tests.log` |
| M3-A OpenCode 实机验证 | **59/59**（真实 DeepSeek + 本地 mock + 异常/超时/销毁清理） | `experiments/m3-a/logs/m3a-report.{txt,json}`；报告 `docs/m3/m3-a-opencode-runtime-verification.md` |
| M3-B0 OpenCode Runtime 接口与控制能力 Spike | **38/38**（Server v2 API + SSE / ACP / 能力矩阵 / 粒度 A） | `experiments/m3-b0/logs/m3b0-report.{txt,json}`；报告 `docs/m3/m3-b0-opencode-runtime-api-spike.md` |
| M3-B1 External Agent Facade + OpenCode Driver | **79/79 自动化测试 + 12/12 真实 DSH Profile 端到端** | `experiments/logs/m3b1-full-tests.log`、`experiments/m3-b1/logs/m3b1-report.{txt,json}`；报告 `docs/m3/m3-b1-external-agent-facade-opencode-driver.md` |
| M2 真实环境检测 + 真实 Claude CLI 启动测试 + OpenCode Spike | **14/14** | `experiments/m2/logs/m2-real-env-report.{txt,json}` |
| M2 独立临时 Profile（真实 headless CLI + Management/Console API） | **17/17** | `experiments/m2-profile/logs/m2-profile-report.{txt,json}` |
| M1 回归：Factory Capture / 插件 / 独立 Profile | 仍通过（M1-A 140/140；M1-D 26/26） | 各 `experiments/m1-*/logs/` |

> 复现：在 `dsh-agent-runtime-dock/` 下用 DSH 自带 Node 运行
> `node --test`、`node experiments/m2/run.mjs`、`node experiments/m2-profile/run.mjs`、`node experiments/m1-d/run.mjs`。
