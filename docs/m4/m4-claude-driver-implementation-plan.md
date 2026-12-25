# M4 · Claude Driver 实施计划（下一次启动直接执行）

> 状态：**M4-L1 已实现并 PASS（2026-12-25）；M4-L2.1 Host Tool Bridge 已全部完成并 PASS（P5，2026-12-25，H01–H21 全部通过；已正式验收关闭并推送 `main` @ `3d88790`）；M4-L2.2 Model Binding 设计已批准，P1 已实施待验收（P2–P5 未开始）。** L2.1 能力声明保持：`tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`tools.additionalContexts: false`、`compatLevel: 'L1'`；P1 后 `models.selection/effort/dynamicDirectory` 仍为 `false`，全量 `node --test` **245/245 PASS**。本文件保留为实施计划与历史设计依据，实际结果、测试与真实 SDK smoke 证据见 [`m4-claude-driver-l1-report.md`](./m4-claude-driver-l1-report.md)、[`m4-l2-host-tool-smoke-report.md`](./m4-l2-host-tool-smoke-report.md)、[`m4-l2-host-tool-acceptance-report.md`](./m4-l2-host-tool-acceptance-report.md) 与 [`m4-l2-model-binding-p1-report.md`](./m4-l2-model-binding-p1-report.md)；L2.1 设计见 [`m4-l2-host-tool-bridge-design.md`](./m4-l2-host-tool-bridge-design.md)；L2.2 设计见 [`m4-l2-model-binding-design.md`](./m4-l2-model-binding-design.md)。L2.2 P2–P5、C10 跨进程恢复（L2.3）尚未实现（capabilities 如实声明不支持）。
> 日期：2026-12-25。本文件是下一次 Agent 的入口；不必重新做 M3 或 M4 大范围架构调查。

## 0. 目标与原则

- 目标：Claude Code 作为 **DSH 正式外部 Agent Driver** 接入现有 `AgentRuntimeDock` 契约，而不是继续做旧版 LLM provider 插件；持续复用 `ExternalAgentFacade`、`AgentRuntimeManager`、M2 Model Binding 与 M3 的 bridge/生命周期原则。
- 第一版先做 **L1 最小可靠闭环**：创建/路由、真实或可注入 SDK 的文本 send、流式输出与 canonical 投影、interrupt/cancel/dispose、DSH ApprovalService 单审批权威、资源释放、Native 隔离。
- 不把 OpenCode 的五项完整能力当作 M4 前置：callId 原生关联、Image/File、完整 Transcript、零中断工具更新、边缘事件仍记录在 `docs/m3/m3-technical-debt.md`，按阶段推进。
- 不修改已稳定的 M1/M2 契约来迁就 Claude；先验证 Claude SDK 与 DSH 0.3.0-rc.5 的实际接口。

## 1. 启动现场（已核对）

### 1.1 本机 / DSH
- DSH 版本：**0.3.0-rc.5**；仓库分支 `main`；M3 验收实现基线 `d9b55a3`。
- `claude` CLI：**2.1.346 (Claude Code)**（`Get-Command claude` → `C:\Users\mongezheng\AppData\Roaming\npm\claude.ps1`）；不要在准备阶段用用户账户发送真实付费请求。
- DSH Driver 核心：`dsh-agent-runtime-dock/src/dock.mjs`、`registry.mjs`、`protocol.mjs`、`plugin.mjs`、`runtime/external-agent-facade.mjs`、`drivers/opencode/*`。
- M2：`management/runtime-registry.mjs` **已有 `claude-code` runtime descriptor**：`driverId:'claude'`, `adapterId:'claude'`, `runtimeMode:'sdk'`, `supportedModes:['sdk','cli']`, cli command `claude`, capabilities streaming/toolCalls/nativeSessionResume/hostToolBridge:false；`management/model-adapters.mjs` 已有 Claude adapter 测试。需要 M4 时复核，不要重建 descriptor。
- 当前运行时/配置由 `src/plugin.mjs` 注册 native 与 opencode；M4 需新增 `createClaudeDriver` 注册，默认仍 `native`，OpenCode/Claude 都通过 `dock.selectDriver(sessionId,'claude')` 显式路由。

### 1.2 可复用旧项目（不是 Driver）
`D:\project\dsh-agent-loop\relay-dsh-plugin-claude` 是独立嵌套 git 仓库（HEAD `a84e087`，包 `relay-dsh-plugin-claude` 0.2.5-rc.1，最近发布 0.2.4 verified on DSH 0.1.5-rc.2/0.1.6-alpha.1）。其 `package.json` 声明 `@anthropic-ai/claude-agent-sdk ^0.3.241`、`@anthropic-ai/sdk ^0.120.0`、MCP SDK、relay plugin。**该目录 `node_modules` 目前不存在 SDK 安装**；且它基于旧 DSH 的 LLM Adapter（`ClaudeDshAdapter extends LlmAdapter`）与 Relay `definePlugin`，并非 DSH 0.3 Agent Driver 契约。

可参考/最小移植（不要整包 import）：
- `sdk-client.mjs`（577 行）：`ClaudeSdkClient` 封装官方 `@anthropic-ai/claude-agent-sdk` 的 `query()`；`start/createSession/resumeSession/sendMessage/interruptTurn/releaseSession/close`；`queryOptions` 设置 `abortController/cwd/model/effort/thinking/permissionMode/settingSources/systemPrompt/pathToClaudeCodeExecutable/includePartialMessages/resume/sessionId/canUseTool/hooks/allowedTools`；`requestPermission` 建 pendingRequests、signal abort reject；`consumeQuery` 消费 SDK 消息，`completeTurn`；`dshMcpOptions` 把 DSH tools 转 SDK MCP tools；敏感环境值 redaction hooks。
- `claude-adapter.js`：Claude 活动规范化、流式文本/推理、工具/附件投影、模型列表、配置/链接等，作为事件与 attachment 映射参考。
- `claude-tools.js` / `claude-plugin-config.mjs` / `claude-link-store.js` / `claude-import.mjs`：审批/用户问题请求、插件配置、链接、导入参考；旧 DSH API 需重新对照。
- 该旧项目不能直接满足 M3 验收出的 driver 边界（ExternalAgentFacade、AgentRuntimeManager、Lifecycle、scope、Canonical 记录与能力声明）；不要为复用旧插件而绕过 Dock。

### 1.3 已阅读的 M3 经验（必须继承）
- 唯一审批权威是 DSH `ApprovalService`；禁止 OpenCode 式双审批，Claude 原生工具可 `canUseTool`→DSH approval，DSH 提供的工具走 `ctx.tools.execute` pipeline，不能再走一层 approval。
- 所有工具执行必须经 `ctx.tools.execute({agent: facade, signal})`；不直接执行 definition，不读全局未作用域表；scope key 用同一个 facade 对象。
- cancel/interrupt/dispose 必须等 in-flight 结算/已停止，turn/end 不早于必要工具/审批；`session.tool.failed` 不伪装成功。
- 无可靠 callId 时使用独立 ID/不伪关联；不拿 `executed` 字段或 repair 文本判断真实执行状态；v1 不支持内容要显式错误。
- `ExternalAgentFacade.steer/inject` 只在 runtime 提供对应方法时调用；目前 facade 对 Claude 的最小能力要如实声明，不支持则抛 `DriverCapabilityUnsupportedError`，不静默丢输入。

## 2. 目标模块与边界

建议新增 `dsh-agent-runtime-dock/src/drivers/claude/`：

| 文件 | 责任 |
|---|---|
| `index.mjs` | 公共导出 `createClaudeDriver`、capabilities、errors；不在裸 import 时加载 DSH 包（与 opencode/index 一致） |
| `driver.mjs` | `createClaudeDriver(options)`：per-DSH-Session runtime context；`createAgent/resume/createFromData/dispose`；注册进 Dock |
| `session.mjs` | `ClaudeSessionRuntime`：send、query 生命周期、turn 状态、interrupt/cancel/dispose、wait quiescence；驱动 `ExternalAgentFacade` |
| `sdk-client.mjs` | 仅保留 M4 需要的官方 Claude Agent SDK wrapper（或从旧项目最小移植并标注来源/许可）；可注入 `sdk` 以便 fake 测试；不依赖 Relay plugin SDK |
| `event-adapter.mjs` | SDK message/stream event → canonical DSH events；未知事件 `driver.raw`；不伪造缺失事件 |
| `approval-bridge.mjs` | Claude canUseTool 请求 → DSH ApprovalService（allow-once/deny/cancel/timeout）；pending request 与 turn ordering |
| `host-tools.mjs` | DSH Host Tool 快照 → SDK in-process MCP tools（如需）；执行只经 ctx.tools.execute；审批不重复 |
| `capabilities.mjs` / `errors.mjs` | manifest（初版 L1）、稳定 CLAUDE_* error code、能力矩阵（未验证项 false） |

测试：`test/drivers/claude-*.test.mjs` 与共享 `test-support/claude.mjs`（fake SDK / 可选真实 CLI smoke）；不触碰旧 `relay-dsh-plugin-claude`，不改其 git 状态。

## 3. 映射设计（需要 M4.0 spike 核实的点已标 `verify`）

### 3.1 入口/退出
- register：`createClaudeDriver` 在 `plugin.mjs` 注册，`config.claude?.driverId ?? 'claude'`；`ctx.effect` dispose；`dock.selectDriver(sessionId,'claude')`。描述符已在 runtime-registry，复核 `runtimeMode` 与健康检查。
- create：`startSessionRuntime` → SDK client start/query options → 创建 DSH `ExternalAgentFacade`（复用 `createExternalAgentHandle`）；只在成功并准备完 bridge 后返回 handle；失败全面 cleanup。
- dispose：abort/close active query → deny/cancel pending requests → wait query loop + runtime quiescence（bounded）→ release SDK session → 注销 link/资源；幂等；不使 Native/其他 Claude session 受影响。

### 3.2 Input / Output
- `send`：DSH 用户文本（含 message metadata）→ `ClaudeSdkClient.sendMessage` / SDK `query({prompt})`；每 DSH turn 独立 turnId；DSH `user/message` 投影一次。`steer/inject` 初始若 SDK 无等价流式输入，capabilities 声明 false 并抛 unsupported，明确不静默。
- output：SDK `stream_event` text/reasoning delta → canonical `agent.message.delta` → `agent.message.completed`/assistant; SDK `assistant` final/tool use、`user` tool_result、`result` → DSH tool/canonical/turn events；`result.is_error` → failed/aborted，不伪装 completed。
- toolName 与 call ID：Claude toolUseID 是 Claude 原生 ID，DSH callId 独立；不做跨 Runtime ID 等同或 FIFO 猜测。`verify` SDK assistant 消息/tool event 字段实际值后才能写断言。
- `turn/end` 必须在 SDK result、所有已开始工具、审批 request 结算之后；interrupt 原因 must not completed。

### 3.3 Approval / Questions
- 对 Claude 原生工具：`canUseTool(toolName,input,{signal,requestId,toolUseID})` → Bridge `PendingInteractionManager`（可参考 B2.2.1）→ `ctx.approval.request({agent:facade, toolName, callId?, reason?, signal})` → allow-once ⇒ SDK `{behavior:'allow', updatedInput}`；rejected/cancelled/unavailable ⇒ deny message；超时由 bridge timeout abort 并 deny；只由 DSH ApprovalService 写 approval/asked/decided。
- 对 DSH 工具（若通过 SDK MCP 提供）：`ctx.tools.execute` 自己会 `tools/pre-execute → ask → ApprovalService`；因此 Claude `canUseTool` 对该 host-tool namespace 必须自动 transport-level allow 或完全不走 canUseTool（`verify` SDK 对 MCP 工具是否调用 canUseTool）；禁止双审批。
- `AskUserQuestion`：与 Approval 分开。若 DSH `userQuestions` 在 0.3.0-rc.5 可用则做 Question Bridge；否则 capability 明确 false、不要静默丢弃/伪造回答（列 P2，不阻塞最小 L1）。
- timeout：B2.2.1 的 OpenCode approval timeout 是可复用模式；Claude canUseTool 的 timeout 需单独验证并记录 `approval/decided(cancelled)`；超时绝不能继续执行工具。

### 3.4 DSH Host Tools（M4 可后置，不阻塞首轮文本闭环）
> **L2.1 已完成并验收 PASS（2026-12-25）**：最终验收见 [`m4-l2-host-tool-acceptance-report.md`](./m4-l2-host-tool-acceptance-report.md)；接口契约、SDK 0.3.358 in-process MCP 证据、schema/zod 依赖决策、审批防双审、取消/超时/并发与测试矩阵以 [`m4-l2-host-tool-bridge-design.md`](./m4-l2-host-tool-bridge-design.md) 为准；本节保留为早期实施计划依据，若与 L2.1 设计冲突以后者为准。
- 从 `ctx.tools.getAll(facade)` 取当前 scope 的 ToolDefinition 快照；用 SDK `createSdkMcpServer`/`tool` 或旧 `dshMcpOptions` 方式暴露原始名/可核实命名；不读未作用域全局表、不改全局工具表。
- execution 只走 `ctx.tools.execute({calls:[...],agent:facade,signal})`；不在 SDK tool handler 中直接调用 definition；Dsh ApprovalService 是唯一审批。
- 若 SDK 每个 query 重建 tools，动态变更在 turn 边界重建（verify 是否可不中断）；先做安全边界刷新而非假称热更新。

### 3.5 Session / Resume / Model / Native
- 先做 per-DSH-Session Claude session（create）。SDK 有 `sessionId` 与 `resume` 选项（旧项目已验证有列表/导入）；M4 的 `resume/createFromData` 需实测后再声明 `nativeSessionResume` capability；失败保留绑定/明确错误，绝不能创建替代 session 冒充成功。
- model/reasoning：复用 M2 `SessionModelBinding`/`AgentRuntimeManager`/Claude model adapter 的配置与凭证注入；不要自己读/写 Claude 凭证到日志/link；Claude SDK 自身认证按官方用户登录，M4 spike 决定是传 model/effort 还是沿用 provider 配置。
- Native 隔离：默认 native 不变；Claude 使用自己的 context/scope/pending request；不改 Native driver 或全局审批策略。
- Capability 初始只填验证过项（manifest `compatLevel` 应为 L1；`lifecycle.steer/inject`/hostToolBridge/nativeSessionResume 初始 false，逐项通过后打开）。

## 4. 测试计划（M4 第一批）

| ID | 场景 | 关键断言 |
|---|---|---|
| C01 | 注册/路由 | `dock.listDrivers()` 有 claude；默认 native 不变；selectDriver claude 只路由 Claude；manifest L1 且 capabilities 合法 |
| C02 | create/dispose | 真实 DSH Session/Agent 发布；scope 唯一；dispose 幂等、无残留 query/pending |
| C03 | 文本 turn | fake SDK 流事件→DSH user/assistant/step/turn；`turn/end completed`；无重复文本/无第二轮模型 |
| C04 | SDK error/exit | error 映射 failed；不会 completed；状态回到 idle |
| C05 | interrupt/cancel | query.interrupt + abort；pending canUseTool deny；等 query settle 后 turn/end aborted；single-flight |
| C06 | dispose in-flight | abort/close query、pending denied、wait bounded、资源 released、其他 session 正常 |
| C07 | approval | canUseTool allow-once/reject/timeout/cancel → DSH approval/asked/decided 恰一对、decision 早于 result/turn end；body 不执行 on deny/timeout；无重复 |
| C08 | DSH Host Tool | fake SDK 通过 SDK MCP 调 `ctx.tools.execute`；scope/facade 身份；result text/error；不出现在 Native；无双重审批 |
| C09 | model/binding | manager resolves binding；secret 不在 snapshot/log/argv；异常 fail-closed |
| C10 | resume（若实现） | 同 Claude sessionId 继续；失败保持绑定不替换；跨进程真实验证后才声明 capability |
| C11 | multi-session isolation | 两个 Claude session 的 pending permission/tool 不串；dispose A 不影响 B |
| C12 | real CLI smoke | 使用隔离 temp cwd/env 的真实 `claude` CLI；明确 auth 前提；不把 mock SDK 当真实 CLI 证据 |

测试优先使用 **fake SDK**：`query()` 返回可控 AsyncIterable，支持 `interrupt()/close()`、canUseTool 回调和 model/list Session API；经真实 `ExternalAgentFacade`/test host 驱动。真实 Claude SDK/CLI smoke 与付费模型调用分开报告。

## 5. 实施顺序与第一项可执行任务

1. **M4.0（立即开始）**：fake SDK + Driver skeleton + L1 contract tests（C01/C02 + C03 最小 fake 文本）；读 `sdk-client.mjs` 所需子集，先建 `src/drivers/claude/{capabilities,errors,driver,session}.mjs` 和 `test-support/claude.mjs`。**不要先接旧 Relay 插件或改 M1/M2。**
2. M4.1：真实 SDK client 接入（可注入）+ 文本流式/错误/多 turn + canonical event adapter。
3. M4.2：interrupt/cancel/dispose 与 pending quiescence（复用 B2.1/B2.3.4 模式）。
4. M4.3：canUseTool -> ApprovalService（单审批）；超时/取消/并发/顺序。
5. M4.4：DSH Host Tool via SDK MCP server；scope 隔离。
6. M4.5：model/reasoning 绑定、resume/link、图片（按 SDK 能力）、Question（明确支持或 P2 推迟）、真实 CLI smoke 与全量回归。

### 第一项可执行任务（下一次启动直接做）
- 新建 `dsh-agent-runtime-dock/test-support/claude.mjs`（fake Claude SDK：query async iterable + interrupt/close + canUseTool hooks）。
- 新建 `src/drivers/claude/capabilities.mjs`、`errors.mjs`、`driver.mjs`、`session.mjs`、`index.mjs` 最小骨架，使用 `createExternalAgentHandle`/`ExternalAgentFacade`。
- 新建 `test/drivers/claude-driver.test.mjs`：C01 路由/manifest、C02 create/dispose、C03 fake 单轮文本投影。
- Exit：`node --test test/drivers/claude-driver.test.mjs` 通过；全量历史测试仍 pass；`git status` clean 后小步 commit `feat(claude): M4.0 driver skeleton and fake SDK contract`。

## 6. 已知风险 / 待 M4.0 验证

1. **旧项目不兼容 DSH 0.3**：`relay-dsh-plugin-claude` peer 范围是 0.1.x；导入 `@deepseek-ai/dsh-llm` 私有结构、Relay definePlugin、旧 session events 可能不适用。只复制明确算法，不直接依赖旧包。
2. **SDK 未安装**：嵌套旧仓库没有 `node_modules/@anthropic-ai/claude-agent-sdk`；M4 实施需确定依赖安装策略、版本 pin、CI lock；M4.0 先用 fake SDK 不阻塞。
3. **认证/成本**：`claude` CLI 已安装但未调用账户；真实 smoke 需用户/环境已有登录并避免意外付费长对话。
4. **SDK permission 语义**：canUseTool 对 MCP/DSH 工具是否触发、request id/signal 字段、interrupt 是否产生 result 事件——M4.0/M4.2 spike 验证。
5. **steer/inject**：Claude Agent SDK 能否中途追加输入需验证；不可用就 capability false + 明确错误，不静默丢弃，不以 OpenCode steer 测试替代。
6. **多进程/清理**：SDK query 可能管理 Claude CLI 子进程；dispose 后不能遗留子进程/等待 promise；M4.2 要真实检查。
7. **旧项目图片/问题/导入** 是参考而不是现成实现；不要为了 M4 最小 L1 引入旧 DSH 兼容层。

## 7. 进入 M4 的出口条件

- C01-C12 中适用的 L1 核心测试 PASS；真实 Claude CLI smoke（在可控认证/费用条件下）通过；全量历史测试通过；没有 P0/P1；Capability 声明与实测一致；报告、回滚、commit 完成。
- 达到后，更新 Roadmap 将 M4 标记完成/进入 M5 Pi Driver；未完成项按 TD 规则记录，不将 OpenCode 完整能力重新拖入 Claude 前置。
