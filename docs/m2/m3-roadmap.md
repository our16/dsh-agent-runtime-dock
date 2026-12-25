# M3 Implementation Roadmap

> 前置：M2 已完成 Runtime Management 基础设施（Registry/CLI Discovery/Health/Model Resolver/Adapters/Binding/Launcher/Management API/独立控制台/OpenCode Spike），完整测试 71/71、真实环境 14/14、独立 Profile 17/17。
> 本文档替代旧版 `docs/07` 中“M2 直接做 Claude Driver”的安排：按新要求，外部 Driver 先行验证对象改为 **OpenCode**，Claude/Pi 后移；UI 需从独立控制台迁移进 DSH 原生设置页。
>
> **2026-12-25 最新状态：M3 OpenCode 最小可靠阶段 PASS，M4 Claude Driver L1 已实现并 PASS，M4-L2.1 Host Tool Bridge 已实现并 PASS（H01–H21 全部通过）。** M3 验收 [`docs/m3/m3-acceptance-report.md`](../m3/m3-acceptance-report.md)（全量 149/149，真实 DSH CLI Profile 19/19）；M4-L1 报告 [`docs/m4/m4-claude-driver-l1-report.md`](../m4/m4-claude-driver-l1-report.md)（Claude 24/24，真实官方 SDK smoke PASS）；M4-L2.1 最终验收 [`docs/m4/m4-l2-host-tool-acceptance-report.md`](../m4/m4-l2-host-tool-acceptance-report.md)（L2.1 专项 61/61，全量 234/234；真实 `host_ping` smoke 单次调用功能 PASS；`tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`compatLevel: L1`）；五项完整能力/P2/P3 后置见 [`docs/m3/m3-technical-debt.md`](../m3/m3-technical-debt.md)；M4 入口 [`docs/m4/README.md`](../m4/README.md)。以下旧表/门禁保留为历史设计追溯，未完成的 Question Bridge、M4-L2.2 模型绑定、M4-L2.3 跨进程恢复、原生 settings UI、完整能力增强不阻塞 M4。

## 1. 与用户 M2 阶段表的对应

| 用户建议阶段 | 工作 | 本仓库状态 |
|---|---|---|
| M2-A | Runtime Management API（CLI 检测、版本、状态） | **已完成**（Registry/Discovery/Health/Manager 服务；3 个 Runtime；真实环境检测） |
| M2-B | Model Resolver（DSH 模型配置统一下发） | **已完成**（Resolver/Adapters/Binding/Launcher；Claude 映射已验证启动；OpenCode 配置 Spike；Pi fail-closed） |
| M2-C | Runtime Management UI | **部分完成**：独立暗色控制台 + 真实 HTTP API 已实现；**DSH 原生设置页 client slot 未实现** → 移入 M3.1 |
| M2-D | OpenCode Driver（首个外部 Runtime） | **未开始**（仅完成 Adapter 配置生成与 Spike；OpenCode 未安装） → M3.2 |
| M2-E | Host Tool Bridge（工具、审批、提问） | **未开始** → M3.3（M2 未实现外部 Driver canonical/Scaffold/Host Bridge） |
| M2-F | L2 验收（真实任务执行及恢复） | **未开始** → M3.4 |

## 2. M3 工作包

### M3.1 DSH 原生设置页 `Agent Runtime`（补齐 UI）

**目标**：在 DSH 设置中以一级入口 `Agent Runtime` 展示与操作 M2 Management API，采用 DSH 原生组件/暗色主题，替代当前独立控制台入口。

**任务**：
1. Host 侧新增 DSH Remote 命名空间（或复用 DSH 允许的插件 Remote 注册机制），将 `AgentRuntimeManager` 安全方法映射为 Remote 方法：`listRuntimes`、`detectAll`、`probeRuntime`、`getRuntimeDetail`、`updateRuntimeConfig`、`setEnabled`、`getModelStatus`、`testConnection`、`getLogs`；**不映射 `prepareLaunch`**。
2. 构建 `dsh.client` 浏览器端 bundle：`window.__ModuleLoader__.load({ id: 'dsh-agent-runtime-dock', factory: require => ... })`，注册 `settings.section`（`id: 'agent-runtime'`，label `Agent Runtime`），使用 `@deepseek-ai/dsh-client-ui-primitives`/`ui-react`/`ui-settings` 共享模块与 `ctx.locale`；页面结构迁移 `docs/m2/ui.md` 的 A–D 区与模型兼容诊断。
3. 在独立 Desktop/Web 测试 Profile 实际打开设置页验证：Runtime 列表、详情、重新检测、启用/禁用、高级设置保存与拒绝、test-connection、日志、模型只读展示；无 token/权限问题（由 DSH Remote 权限承担，替代独立 token）。
4. 保留独立控制台作为调试后备（可配置关闭）。

**退出门禁**：真实 DSH Web/Desktop 测试 Profile 中设置页可见可用；无密钥出现在 DOM/网络响应/日志；M1/M2 回归全绿。

### M3.2 OpenCode Driver L1（首个外部 Runtime）

> **M3-A 进展（2026-12-24）**：OpenCode v2.6.7 已安装并完成实机验证（59/59，报告 `docs/m3/m3-a-opencode-runtime-verification.md`）：Model Resolver 读取真实 DSH `deepseek-official/deepseek-flash`、Adapter 隔离配置/版本门控、真实 DeepSeek 请求与流式 JSON、本地 mock endpoint、凭证仅入 env、异常/超时/销毁清理均通过。修复：Launcher 默认 `stdin:'ignore'`（OpenCode 2.6.7 打开 stdin pipe 会挂起）、DeepSeek 默认 endpoint fallback、OpenCode Adapter 隔离 env/DB。**尚未做**：OpenCode Server/API/SDK 入口 Spike、会话恢复、Host Tool Bridge、Control Bridge、Driver 本体。

 **前置验证（M3-A + M3-B0 已完成）**：按 `docs/m2/opencode-spike.md` §5 安装 OpenCode 并验证：
- 版本输出解析；
- `OPENCODE_CONFIG`/`OPENCODE_CONFIG_CONTENT` 或实际可用的隔离配置机制；隔离配置优先于项目/全局配置；
- 以本地 OpenAI-compatible mock 服务验证 `opencode run` 真正消费生成的 provider/model/baseURL/env；
- `--standalone`/私有 server 行为；共享后台 server 是否应禁用/隔离；
- 若隔离配置 handoff 不成立，改为官方支持的配置方式（临时工作目录/受控环境/`--config` 官方参数）或降低 Driver 能力声明，绝不改写用户全局配置。

> **M3-B0 结论（2026-12-24，38/38，报告 `docs/m3/m3-b0-opencode-runtime-api-spike.md`）**：`opencode serve` v2 API 是主执行入口（214 operations、`GET /api/event` SSE）；ACP 备选（v2.6.7 中 `session/cancel` 未实现，需用 `$/cancel_request`）；`@opencode/sdk` 为进程内嵌入宿主，不用于第一版；Runtime 启动粒度选**方案 A（每 DSH Session 一个私有 `serve` 进程）**。Session 创建/重启恢复、流式文本增量、原生工具事件、权限审批、中断、运行中 steer、外部 MCP 工具、提问表单、多 Session 并发隔离与独立销毁均已实机通过。
>
> **M3-B1 结论（2026-12-24，报告 `docs/m3/m3-b1-external-agent-facade-opencode-driver.md`）**：通用 `ExternalAgentFacade` 与 `OpenCode Driver` 已落地并注册（L1，Native 仍为默认）。真实 DSH CLI Profile 端到端 12/12、完整自动化 79/79、M1/M2/M3-A/M3-B0 回归全绿。M3-B2 起开发 steer/interrupt/审批/提问桥接，M3-B3 开发 Host Tool Bridge；跨进程原生 Session 恢复在 M3-C 实现。
>
> **M3-B1.1 结论（2026-12-24，COMPLETE，报告 `docs/m3/m3-b1.1-stability-report.md`）**：真实 DeepSeek 20 轮、双 Session 并发与独立销毁、5 次生命周期、F01–F10 真实进程故障注入、资源与安全检查及全量回归全部通过；修复并发 dispose 重复清理、超时后原生会话仍运行、销毁中断分类。具备进入 M3-B2 的条件。
>
> **M3-B2.0 契约审查（2026-12-24，设计文档 `docs/m3/m3-b2-control-input-contract.md`）**：完成 DSH 0.3 Agent Contract 与 OpenCode v2.6.7 控制 API 审查，明确 send/steer/interrupt/cancel、Approval/Question 生命周期、Pending Interaction Manager、状态转换与 Canonical Event 增补建议；未修改生产代码，等待确认后进入 B2.1。
>
> **M3-B2.1 结论（2026-12-24，报告 `docs/m3/m3-b2.1-input-interrupt-bridge.md`）**：Input + Interrupt Bridge 完成，86/86 自动化、10/10 真实 DSH CLI Profile、16/16 B1.1 故障注入与全量回归通过。下一步 M3-B2.2 Approval Bridge。
>
> **M3-B2.2.0 契约审查（2026-12-24，设计文档 `docs/m3/m3-b2.2-approval-bridge-contract.md`）**：完成 DSH `ApprovalService` 与 OpenCode `permission.*` 映射、三 ID 分离、审批状态机、并发/幂等、cancel/interrupt/dispose 交互与故障注入矩阵；未修改生产代码，等待确认后进入 B2.2 实现。
>
> **M3-B2.2.1 实现完成（2026-12-25，报告 `docs/m3/m3-b2.2.1-approval-bridge.md`）**：Approval Bridge 实现与验证完成（97/97 自动化、真实 DSH CLI Profile 12/12、B1.1 故障 16/16、全量回归全绿）；`compatLevel` 仍 L1；Approval Bridge 完成，下一步 B2.3 Host Tool Bridge 需用户确认后再启动。

**交付**：
1. 外部 Driver Scaffold（M2 未实现）：用公开 DSH 0.3 API 创建/发布 Session、`Agent` 运行时面、turn/step 编排、canonical 事件落盘/投影；FakeExternalDriver 先通过 L1 门禁。
2. `OpenCode Driver`（`src/drivers/opencode/` 或独立包）：
   - manifest `runtimeKind:'opencode'`、`runtimeMode:'cli'`（或 `server`）、capabilities 如实声明 L1；
   - 使用 `AgentRuntimeManager` 的 `prepareLaunch`/`resolveModelForSession` 获取模型配置与凭证（Driver 不自己读 DSH 配置/密钥）；
   - create/resume/createFromData；原生会话 id 写入 `DriverSessionLink`；
   - canonical 事件（session/turn/step/message/tool native/driver.raw）；
   - `interrupt`/`whenIdle`/`dispose` 清理进程树与临时配置；
   - 崩溃/退出映射为 Session 错误态、其他会话不受影响；
   - resume 失败保留原 Link 并抛 `DRIVER_RESUME_FAILED`。
3. Adapter `verified:true`（完成实机验证后），manifest 记录 OpenCode testedVersions；更新 Runtime Health：真实认证探针（若 OpenCode 提供非侵入状态命令）或保持 unknown + 明确测试连接。

**退出门禁**：L1-01..L1-11 对 OpenCode Driver + FakeExternalDriver 全通过；真实 OpenCode 至少一次任务执行、中断、进程退出清理、跨进程 resume；Driver 注册后 OpenCode Runtime 在测试环境可达 `ready`（认证探针或显式确认）。

### M3.3 Host Tool Bridge（L2：工具、审批、提问）

- Dock 内唯一 Host Tool Bridge：`ctx.tools.getAll(scope)` 快照、OpenCode 自定义工具/MCP 暴露、`ctx.tools.execute({calls, signal, agent, log:{turn,step}})`、结果规格化、不重复写 `tool/call|result`。
- 原生工具审批 → `ctx.approval.request`（callId/打开 turn/四态 outcome）；OpenCode 权限事件/策略映射。
- 用户提问 → `ctx.userQuestions.ask`（若 OpenCode 有对应通道；否则如实声明 L1/L2 降级）。
- 策略配置读取（`permission/preset`、`sandbox/mode`、`approval/policy`）并映射到 OpenCode 配置；fail-closed。
- 完善认证/模型连接测试：在受控条件下发最小模型请求（可用本地 mock endpoint），区分“启动成功/认证成功/模型请求成功”。

**退出门禁**：L2 门禁通过（工具/审批/提问/桥接断言）；无重复落盘；不可用能力明确降级声明。

### M3.4 L2 验收与真实任务恢复

- 真实任务执行并恢复：OpenCode 会话中断/退出后恢复继续；跨进程 restart；模型配置变化后的绑定策略（保留/显式切换/凭证刷新）；不兼容阻止。
- 在独立临时 `DSH_HOME` Profile 中完成完整流程（含 Management UI/Remote、OpenCode Driver、OpenCode CLI、本地 mock 模型 endpoint）。
- 性能/并发/长会话基础稳定性；安全复查（`envOverrides` 危险变量 denylist、`.cmd` fuzz、控制台/Remote 权限）。

## 3. M3 前置技术验证清单（按顺序）

1. `dsh-remote`/`dsh-api-remotes` 插件 Remote 注册机制与客户端调用方式（源码/实验）。
2. DSH client plugin bundle 构建方式（如何在本仓库无 DSH 构建链的情况下产出 `lib/client.js`；可参考官方 `dsh-client-ui-settings-agent-loop` 的 `window.__ModuleLoader__.load` 格式，或引入最小 esbuild/tsdown 构建脚本）。
3. OpenCode 安装（隔离测试环境）与 `opencode --version` / `opencode debug paths` / 隔离配置优先级实验。
4. OpenCode 运行模式选择：`opencode run` CLI 事件格式（JSON？stream？）与 `--standalone`/server API 的会话/事件/权限接口；确定 Driver 首选接入方式。
    **已完成（M3-A + M3-B0）**：CLI `run --format json` 与 `serve` v2 API 均已实机验证；Driver 首选 `serve` v2 API + SSE。
5. 外部 Driver Scaffold 所需公开 DSH API：SessionData/SessionStore 发布顺序、`agents.enter/announce/register`、`scope`、turn/step 事件 schema、Inbox/modelSelection 投影复用或自建。
6. 本地 mock 模型服务（OpenAI-compatible / Anthropic-compatible）用于模型真实请求验证，避免依赖外部 API Key。

## 4. M3 风险与回退

| 风险 | 应对 / 回退 |
|---|---|
| OpenCode 隔离配置环境变量不被支持或与全局配置冲突 | 改用官方支持的配置开关/临时工作目录/私有 server；若无法阻止读取/改写用户全局配置，OpenCode Adapter 保持 fail-closed，考虑只读/SDK 接入或延后 |
| OpenCode CLI 事件不足（仅 TUI/纯文本） | 不使用终端文本包装为 Agent 事件（红线）；改用官方 server/API 或降级为不可做 Driver |
| 外部 Scaffold 依赖私有 DSH 构造路径 | 仅使用公开服务/事件；若不可行，触发方案 B/D 评估（与 M1 相同退出原则） |
| DSH 升级破坏 M1 Factory Capture 或 M2 管理依赖 | 每次升级运行兼容金丝雀 + 全部 71 项测试 + M2 真实环境/Profile 实验；失败按 `docs/07` §1.1 处理 |
| UI 与 Remote 权限/打包复杂度 | 独立控制台保留为可用后备；原生设置页分小步验证（先只读列表，再操作） |
| 真实 Driver 默认未注册导致 OpenCode 永远不 Ready | 这是诚实状态；OpenCode Driver 落地后注册 `opencode` driver，并在测试/实机 Profile 中验证 Ready |

## 5. 明确推迟到后续（M4+）

- Claude Code Driver（从 relay 抽取，L1→L3）——按用户调整不再作为 M2 首个 Driver；在 OpenCode 路径验证后开展（M4）。
- Pi Driver 与 Pi Model Adapter（需先确认 Pi Agent Runtime 的结构化接口与会话能力）。
- M5：多 Driver 设置页/会话内 Driver 选择、每个 Session 单独选择 Runtime 与模型、能力/等级展示、安装/升级（`dsh plugin add`）完整流程。
- M6：外部 Runtime 作为 `SubagentProvider`、Fork/导入跨 Driver 语义、契约快照 CI。

## 6. 每步回归要求

每个 M3 里程碑都必须重跑：

```powershell
$node = "C:\Users\<USER>\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
Set-Location D:\project\dsh-agent-loop\dsh-agent-runtime-dock
& $node --test
& $node experiments/m1-a/run.mjs       # Factory Capture 回归
& $node experiments/m2/run.mjs         # 真实环境检测/Claude 启动回归
& $node experiments/m2-profile/run.mjs # 独立 Profile 回归
& $node experiments/m1-d/run.mjs       # M1 原生 Profile 回归
```

任何一步破坏 M1 Factory 唯一性/Native Driver、M2 模型统一来源/凭证不泄露，必须先修复再继续。
>
> **M3-B2.3.0 Host Tool Bridge 契约审查（2026-12-25，设计文档 `docs/m3/m3-b2.3-host-tool-bridge-contract.md`）**：完成 DSH `dsh-tools` 与 OpenCode v2.6.7 MCP 真实 API 审计，明确双向工具映射、审批复用、取消/超时/并发/身份关联边界与 H01–H16 测试矩阵；未修改生产代码，待确认后进入 B2.3.1 spike。
>
> **M3-B2.3.1 Host Tool Bridge 协议 Spike（2026-12-25，报告 `docs/m3/m3-b2.3.1-host-tool-bridge-spike.md`）**：8 项协议验证完成（Q1 ocCallId 无可靠关联 FAIL、Q2 permission PASS、Q3 scope PASS、Q4 cancel/timeout 通知 PASS、Q5 timeout/quiescence PASS、Q6 tools/list_changed 不生效 FAIL→reconnect 可刷新、Q7 log PASS、Q8 image PARTIAL）；未修改生产代码，`compatLevel` 保持 L1。
>
> **M3-B2.3.2 Host Tool Bridge Discovery（2026-12-25，报告 `docs/m3/m3-b2.3.2-host-tool-discovery.md`）**：每 Runtime 独立 MCP Server（`127.0.0.1:0` + bearer）、facade 不可变快照、自动 `dsh_` 前缀与 `codemode:false`、`tools/change` → 安全边界 `disconnect`+`connect`、snapshotVersion/connectionGeneration 会话固定、dispose 清理完成；**探针证明 disconnect 会杀在途 tools/call，故 active turn/在途调用期间禁止重连**；`tools/call` 仍 `-32601`（B2.3.3 边界）。新增 18 单元 + 4 真实集成，OpenCode 历史回归 22/22；下一步 B2.3.3 Execution/Result。
>
> **M3-B2.3.3–B2.3.4 Host Tool Bridge Execution / Lifecycle（2026-12-25，报告 `docs/m3/m3-b2.3.3-host-tool-execution-result.md`、`docs/m3/m3-b2.3.4-host-tool-lifecycle.md`，实现 `d9b55a3`）**：`tools/call → ctx.tools.execute(agent: facade, signal)`、text-only 结果与显式 image/file 失败、不泄露 value、独立 interactionId/dshCallId/mcpRequestId 与 ocCallId:null（无伪关联）、per-Runtime scheduler（safe parallel / unsafe barrier）、唯一 DSH ApprovalService（OpenCode host permission transport-once）、no-log；取消双通道（notifications/cancelled 按 session+requestId 与 HTTP close）、DSH interrupt/cancel/dispose、timeout、quiescence、审批 pending 取消；新增 16+5 B2.3.3 单元/真实 + 3+6 B2.3.4 单元/真实，真实 CLI Profile 19/19，全量 149/149。
>
> **M3 最小可靠验收（2026-12-25，`docs/m3/m3-acceptance-report.md`）**：**PASS；P0/P1=0；下一阶段 M4 Claude Driver**。`compatLevel` L1；完整五项能力（原生 callId、Image/File、完整 Transcript、零中断热更新、边缘事件）保持正式后置路线（`docs/m3/m3-technical-debt.md`），不阻塞 M4。M4 启动计划 `docs/m4/m4-claude-driver-implementation-plan.md`：旧 `relay-dsh-plugin-claude` 是 DSH 0.1.x 的 SDK/LLM-adapter 插件、不是 Driver，须最小移植；本机 claude CLI 2.1.346 已存在、SDK 未安装。
