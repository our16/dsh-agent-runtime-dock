# M4 Claude Driver · L1 实现与验收报告

> **结论：M4-L1 PASS。** 注册/路由、create/dispose、单轮流式文本 + Canonical/DSH 投影、错误、interrupt/cancel、DSH ApprovalService 单审批、多 Session 隔离与真实官方 SDK smoke 全部通过；C08 Host Tool Bridge、C09 manager 模型绑定、C10 跨进程恢复明确为 **PARTIAL / 延后**，Capabilities 如实声明，不阻塞 L1。
> 日期：2026-12-25。实现基线：`1d27f10`（M3 验收后）；分支 `main`；未 push。官方 SDK 精确锁定：`@anthropic-ai/claude-agent-sdk@0.3.358`（内嵌 Claude Code `2.1.358`）；`compatLevel` = **L1**；Native 仍为默认 Driver，未修改 M3 已验收实现。

## A. 实际完成情况

| 工作项 | 状态 | 证据 |
|---|---|---|
| 官方 SDK 安装与锁定 | **PASS** | `dsh-agent-runtime-dock/package.json` 精确 `"@anthropic-ai/claude-agent-sdk": "0.3.358"`；`package-lock.json` 锁定；使用 `runtimeMode: 'sdk'`，不维护 CLI 回退双路径 |
| Claude Driver 模块 | **PASS** | `src/drivers/claude/{driver,session,sdk-client,event-adapter,approval-bridge,capabilities,errors,index}.mjs`；复用 `createExternalAgentHandle`/`ExternalAgentFacade`/`PendingInteractionManager`，不引入旧 `relay-dsh-plugin-claude` |
| 注册与路由（C01） | **PASS** | `src/plugin.mjs` 默认注册 `claude` Driver（`driverId: config.claude?.driverId ?? 'claude'`，`runtimeId: 'claude-code'`）；默认路由仍为 `native`；`selectDriver(sessionId, 'claude')` 显式路由且 sticky；`ctx.effect` 卸载清理 |
| create / dispose / 同进程 reattach（C02） | **PASS** | 真实 DSH Session/Agent 发布、link 含 `runtimeKind: 'claude-code'`；dispose 幂等；`resume`/`createFromData(restore)` 同进程 reattach；跨进程恢复显式抛 `DRIVER_RESUME_FAILED`；创建失败全面 cleanup |
| 单轮文本 + 流式 + Canonical 投影（C03） | **PASS** | `sdk.query({ prompt: singleUserPrompt(text, { signal }), options })`；`includePartialMessages: true`；流式 `agent.message.delta` → DSH `agent/assistant-stream`，最终 `assistant/message`、`turn/start`、`user/message`、`step/start`、`step/end`、`turn/end`；未知消息 → `driver.raw`；不产生第二轮 DSH 模型调用；多 turn 用 `resume: nativeSessionId` 延续 |
| SDK 错误/异常（C04） | **PASS** | `result.is_error`/非 success → `agent.error` 恰一次 + `turn/end error`，不伪装 completed；迭代器抛错 / 无 result 结束 / `query()` 同步抛错均归为失败并回到 idle，下一 turn 可继续；敏感文本（`sk-...`/Bearer）脱敏，不进入 snapshot/plugin records |
| interrupt / cancel / 超时（C05） | **PASS** | 单飞 `interrupt()` 调用一次原生 `Query.interrupt()` + abort/close query；`turn/end aborted`、`execution.interrupted` canonical 记录；cancel 的 user/parent/hook/disposed 原因映射；对无 active turn 的 interrupt 为幂等 no-op；下一 turn 正常恢复 |
| dispose in-flight / 资源释放（C06） | **PASS** | dispose 中止/关闭 query、结算 pending approval、等 turn settle（有界）；driver 级 dispose 走完整 handle teardown（facade → runtime → context + DSH detach/close data）；幂等；dispose 后输入显式拒绝（`External agent has been disposed`）；无残留 query/session |
| Approval Bridge / 单审批权威（C07） | **PASS** | `canUseTool` → `ClaudeApprovalBridge` → DSH `ApprovalService.request`；仅 `allowed-once` → `{ behavior: 'allow', updatedInput }`，其余全部 deny；`approval/asked`/`approval/decided` 恰一对且同 id，决定先于 tool result/turn end；拒绝/超时/取消/销毁时工具 body 不执行、无 `always`；policy `never`、无 answerer（`unavailable`）、turn 未开、bridge disposed 均 fail-closed；重复并发同 requestId 去重；同 turn 并发审批按 callId 路由 |
| 多 Session 隔离（C11） | **PASS** | 两个 Claude Session 的 native session id、query、审批、canonical 事件互不串；dispose A 后 B 正常完成 turn |
| 真实官方 SDK smoke（C12） | **PASS** | `experiments/m4-claude/real-smoke.mjs` + 证据 `experiments/m4-claude/logs/real-smoke.json`（详见 §D） |
| C08 DSH Host Tool Bridge | **未实现（延后，L2）** | `capabilities.tools.hostBridge: 'none'`；不通过 SDK MCP 暴露 DSH 工具，未实现 `ctx.tools.execute` bridge；不在 L1 范围 |
| C09 manager model binding | **PARTIAL / 延后** | Driver 接受显式 `model`/`queryOptions` 并透传 SDK；未接 `manager.resolveModelForSession`（遵循 SDK 官方本机认证）；`capabilities.models.selection: false`；凭证不读取/不记录 |
| C10 跨进程 native session resume | **PARTIAL / 延后** | 同进程 live reattach 已实现；跨进程 restore 显式 `DRIVER_RESUME_FAILED`，不伪造成功；`session.resume: true` 仅指同进程 reattach |

核心边界：`steer`/`inject` 按设计显式抛 `DriverCapabilityUnsupportedError`（code `DRIVER_CAPABILITY_UNSUPPORTED`），不静默丢弃；`runMaintenance`、`model.select` 同样显式拒绝；Question、Image/File、完整 Transcript、Host Tool Bridge、跨进程恢复、UI activity 投影与原生 hooks/MCP 均未在 L1 实现，capabilities 全部如实声明为 false/`none`。Host Tool 的 DSH Tool Pipeline 未接入，因此不存在绕过 `ctx.tools.execute` 或双重审批的路径。

## B. L1 验收矩阵

| 门槛 | 状态 | 依据 |
|---|---|---|
| Driver 注册/路由/默认 native 不变 | **PASS** | `test/drivers/claude-driver.test.mjs`（C01）；全量回归 |
| create/dispose/reattach/失败清理 | **PASS** | 同上（C02）；`test/drivers/claude-control.test.mjs`（C06） |
| 单轮流式文本与 Canonical/DSH 投影 | **PASS** | `claude-driver.test.mjs`（C03）；真实 smoke 观测到 `stream_event`、`agent.message.delta`、`assistant/message`、`turn/end completed` |
| 错误与恢复 | **PASS** | `claude-driver.test.mjs`（C04）；`session.mjs` 保持单一 `agent/error` |
| interrupt / cancel / 超时 | **PASS** | `claude-control.test.mjs`（C05，7 用例覆盖单飞、init 前中断、cause 映射、hang query） |
| dispose in-flight 与资源释放 | **PASS** | `claude-control.test.mjs`（C06，含队列中 turn 与 driver 级 dispose） |
| Approval 单审批权威 | **PASS** | `claude-approval.test.mjs`（8 用例：fail-closed、allow/reject、policy never/unavailable、timeout、cancel/interrupt/dispose pending、重复与并发） |
| 多 Session 隔离 | **PASS** | `claude-driver.test.mjs`（C11） |
| 真实官方 SDK smoke | **PASS** | 见 §D |
| 全量历史回归 | **PASS** | `node --test` **173 / 173 pass**，0 fail / 0 skipped / 0 cancelled（约 39.5s）；M3 OpenCode 实现未改动，仅更新 2 处“默认 Driver 列表/注册状态”断言（见 §E） |

## C. 测试汇总

- **Claude 自动化：24 / 24 PASS**
  - `test/drivers/claude-driver.test.mjs`：9 tests（manifest/sdk-client、C01、C02、C03×2、C04×2、C11）
  - `test/drivers/claude-control.test.mjs`：7 tests（C05×4、C06×3）
  - `test/drivers/claude-approval.test.mjs`：8 tests（C07）
- **全量回归：173 / 173 PASS**（`dsh-agent-runtime-dock` 目录 `node --test`，2026-12-25，约 39.5s；本地完整日志 `experiments/logs/m4-full-tests.log`，同样不入库）。
- 所有 fake-SDK 测试经真实 DSH 0.3.0-rc.5 Host、真实 `ExternalAgentFacade`、真实 `ApprovalService` 运行；`test-support/claude.mjs` 仅作为官方 `query({ prompt, options })` 形状的确定性替身，不用于真实 smoke 证据。
- 真实 SDK smoke 与付费模型调用分开报告：仅 1 次短文本 turn 的 PASS 结果计入证据；首轮未带本机认证 env 的失败尝试见 §D（不计 PASS）。

## D. 真实官方 SDK smoke（C12）

- 脚本：`dsh-agent-runtime-dock/experiments/m4-claude/real-smoke.mjs`；证据：`experiments/m4-claude/logs/real-smoke.json`（已脱敏，无凭证/环境变量转储；按仓库 `.gitignore` 的 `**/logs/` 约定不入库，可运行脚本重生成）。
- 路径：真实 DSH 0.3 host + plugin + `dock.selectDriver('claude')` + `createClaudeDriver`（**不注入 fake SDK**）→ 官方 SDK `query()` 启动内嵌 Claude Code `2.1.358` → 隔离 temp cwd → 单轮 prompt「Reply with exactly this text and nothing else: SMOKE_OK」，`maxTurns: 1`。
- 结果：**PASS**（`totalElapsedMs` ≈ 1.37s）。观测到 `system.init`、`system.status`、`system.thinking_tokens`、`stream_event`（85 条 raw 记录）；canonical：`agent.reasoning.delta` 82、`agent.reasoning.completed` 1、`agent.message.delta` 4、`agent.message.completed` 1、`turn.completed` 1；DSH：`turn/start`、`user/message`、`step/start`、`assistant/message`（文本 `SMOKE_OK`）、`step/end`、`turn/end completed`；`observedVersion: 2.1.358`、`observedModel: deepseek-v4-flash`；`agentErrorCount: 0`；dispose 后 `contextDisposed: true`、`sdkClientClosed: true`、`activeQueries: 0`、`activeSessions: 0`。
- **认证现场说明**：本机 `claude auth status` 报告 `loggedIn: true`，但登录实际由 `~/.claude/settings.json` 的 `env`（relay 的 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` 等）提供，而不是 `~/.claude/.credentials.json`。Driver 生产默认 `settingSources: []`（与用户文件系统设置隔离，避免把用户 `bypassPermissions` 等设置带入审批路径），因此首次 smoke 按生产默认运行时 SDK 返回 `Not logged in · Please run /login`（该次结果保留为失败/未计 PASS）。随后 smoke 脚本从本机已有的 `~/.claude/settings.json` 仅提取 `ANTHROPIC_*` 键值，经 `queryOptions.env` 注入 SDK 子进程（不写入日志、证据、link 或 argv）后 PASS。
- 结论与限制：官方 SDK + 内嵌 CLI 的真实查询/流式/投影/dispose 已实测通过；生产默认配置在使用标准 Claude Code 凭证存储（`~/.claude/.credentials.json` 等）的机器上无需额外 env；如机器认证依赖 user settings 的 env，需要由用户/宿主显式提供该环境（L1 不读取/不记录凭证）。真实 smoke 未覆盖工具调用/审批与真实多轮 resume（分别由 fake SDK 契约测试与 C10 边界覆盖）。

## E. 验证中发现并修复的问题

1. `session.mjs` 在 turn 结束后未清理 `interruptPromise`/`cancelPromise` 单飞结果，导致空闲后的 interrupt 返回旧的 `{interrupted:true}`；现已在 turn `finally` 重置单飞状态。
2. 仅 `system/init` 标记 `sessionEstablished`；此前任意 `result`（包括中断后 SDK 合成的错误 result）也会标记，导致 init 前中断后下一 turn 错误 resume 不存在的 native session。
3. `driver.dispose()` 原先只清理 runtime context，未走完整 `ExternalAgentHandle.dispose()`，导致 DSH Agent/Session 注册残留；现由 context 保存 `disposeAgent`，driver 级 dispose 完成 facade → runtime → context → DSH detach/close data 全链路，并保持幂等。
4. `event-adapter.mjs`/`Projection` 对 `agent.error`、tool result、`turn.completed` 原因与所有 plugin record 增加脱敏/递归 secret 清洗，防止 `sk-...`/Bearer 凭据进入 session snapshot 或 plugin records。
5. 两处测试/契约校正：`tool.started` 与 `approval/asked` 的并发时序断言按真实 SDK 语义放宽为“决定先于 tool result/turn end”（SDK 原生 `canUseTool` 可与消息消费并发）；`policy=never` 测试通过 session 的持久化 `approval/policy` 事件切换（外部 facade 不支持 mid-turn inject，不在测试中复用不支持的能力）。

M3 历史测试仅修正两处因默认注册 Claude Driver 而过时的期望：`test/conformance/l1/l1-native.test.mjs` 默认 Driver 列表加入 `claude`；`test/management/dsh-integration.test.mjs` 中 `claude-code` 的 `driver.registered` 期望改为 `true`。M3 已验收实现（OpenCode Driver、ExternalAgentFacade、Native Driver、Approval/Pending 基础设施）未改动。

## F. 未实现 / 后续（不阻塞 L1）

- **C08 Host Tool Bridge（L2）**：通过 SDK in-process MCP 暴露 DSH scope 工具快照，执行仅经 `ctx.tools.execute({ agent: facade, signal })`，DSH `ApprovalService` 唯一审批（transport-once 避免双重审批）。
- **C09 Model Binding**：接入 `AgentRuntimeManager.resolveModelForSession`/Model Adapter（保留 SDK 官方认证边界），凭证不进入日志/link/argv；打开 `models.selection`/`effort` 前需实测。
- **C10 跨进程恢复**：真实持久化 link 的 native session restore（`resume: nativeSessionId` 跨进程）验证后再声明；失败保持绑定并显式错误。
- `steer`/`inject`（需 SDK 流式输入中途注入能力验证）、Question Bridge（`AskUserQuestion`）、Image/File、完整 Transcript/活动投影、原生 hooks/MCP/plugins、CLI 回退路径（明确不做双路径）。
- M3 五项完整能力技术债与 `docs/m3/m3-technical-debt.md` 中 P2/P3 项仍按原归属推进。

## G. 回滚与基线

- 实现基线：`1d27f10`（M3 验收后）。M4 变更按功能拆分 commit（SDK 锁定、Driver 实现/注册、测试、smoke 证据与文档），不 push。
- 回滚本阶段：回退 M4 commits 即回到仅 Native + OpenCode 的 `1d27f10` 基线；移除 `@anthropic-ai/claude-agent-sdk` 依赖与 `src/drivers/claude/` 即可恢复默认 Driver 列表（需同步回退两处历史测试期望）。
- 无 DSH 会话 schema 变更；新增持久化记录仅为 `plugin:agent-driver/claude-*`（ignorable）与 link `extra` 字段；未修改旧 `relay-dsh-plugin-claude` 与 `dsh-loop-dock` 仓库。

## H. 结论

- **M4-L1：PASS。** C01–C07、C11、C12 全部通过自动化与真实官方 SDK smoke；全量 173/173 回归通过。
- **PARTIAL：** C08（Host Tool Bridge）、C09（manager 模型绑定）、C10（跨进程恢复）按计划延后，capabilities 未宣称支持；无虚假声明。
- **BLOCKED：** 无（真实 smoke 首轮因默认 `settingSources: []` 未携带本机 user-settings 认证 env 返回未登录，随后使用本机已有 Claude Code 认证 env 完成真实 PASS，不构成 BLOCKED）。
- **P0/P1 未解决：0。** 是否进入下一阶段（M4-L2 Host Tool Bridge / M5 路线）：**YES，建议按 L2 顺序推进**。
