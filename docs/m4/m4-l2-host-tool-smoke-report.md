# M4-L2.1 · P4 真实 Claude Host Tool Smoke 报告

> **结论：真实 Claude 模型调用 `host_ping` 链路功能上 PASS（单次付费调用，全部业务检查通过）；原脚本自检项 `builtInToolsDisabled` 断言口径错误，已在不产生第二次付费调用的前提下修正并离线重评原始证据，重评结果 PASS。未修改 capabilities，等待 P5 最终验收。**
> 日期：2026-12-25。
> 执行基线：`main` @ `6e6918c`（P3 完成 + smoke 隔离所需的 SDK `tools` 选项透传）；P4 smoke 脚本修正提交：`d388199`。
> 环境：本机已有 Claude Code 认证（`~/.claude/settings.json` 的 `ANTHROPIC_*` env 仅透传给 SDK 子进程，值未进入 argv/日志/证据）；官方 `@anthropic-ai/claude-agent-sdk@0.3.358`（内嵌 Claude Code `2.1.358`）；`fakeSdkInjected: false`。

## 1. 执行约束与单次调用

- **唯一一次真实付费模型调用**已完成；失败/重评过程中**未再次调用真实模型**。
- 单 DSH Session、单 DSH turn：`sess-m4-l21-host-tool-smoke`。
- 只注册一个 DSH Host Tool：`host_ping`（无 pre-execute ask；未关闭或修改 DSH ApprovalService / approval policy）。
- 为 smoke 会话传入 `queryOptions.tools: []` 禁用 Claude 内建工具（仅本 Session；非全局修改），并保留 `permissionMode: 'default'`、`settingSources: []`。
- `host_ping` 工具体内部强制：若被调用超过 1 次直接抛错；记录调用次数、参数匹配、`exec.agent === facade`、`AbortSignal`。
- 超时预算：`executionTimeoutMs: 60_000`，脚本墙钟 65_000ms。
- Prompt（要求明确调用工具，不直接回答）：

  ```text
  Call the DSH host tool "mcp__dsh__host_ping" exactly once with input {"text":"M4-L2.1-SMOKE"}.
  Do not answer without calling that tool. Do not call any other tool.
  After receiving the tool result, return the exact result text and nothing else.
  ```

- 结果：模型确实调用了 `mcp__dsh__host_ping` 一次，返回 `HOST_PING_OK:M4-L2.1-SMOKE`。

## 2. 真实调用证据（脱敏）

证据文件（本地、`**/logs/` 忽略，不入库）：
- 原始单次运行证据：`dsh-agent-runtime-dock/experiments/m4-claude/logs/l2-host-tool-smoke.json`
- 离线重评派生证据：`dsh-agent-runtime-dock/experiments/m4-claude/logs/l2-host-tool-smoke-derivation.json`
- 可重跑脚本：`dsh-agent-runtime-dock/experiments/m4-claude/l2-host-tool-smoke.mjs`

| 采集项 | 实测值 | 判定 |
|---|---|---|
| SDK 实际版本 | `handle.link.extra.sdkVersion = "0.3.358"`；`fakeSdkInjected: false` | PASS |
| Claude Code 实际版本 | `system.init.claude_code_version = "2.1.358"`；`observedVersion = "2.1.358"` | PASS |
| `system.init` | 收到 `system.init`（`sawSystemInit: true`）；`model: "deepseek-v4-flash"`；`permissionMode: "default"`；`tools: ["mcp__dsh__host_ping"]`；`mcp_servers: [{name:"dsh", status:"connected", source:"sdk"}]` | PASS |
| host MCP tools/list | 当轮不可变快照（注册进官方 `createSdkMcpServer`）：`serverName: "dsh"`、`count: 1`、`tools: [{name:"host_ping", wireName:"mcp__dsh__host_ping"}]`、`skipped: []`；模型实际调用了 `mcp__dsh__host_ping` | PASS |
| MCP tools/call / DSH `ctx.tools.execute` | 工具体执行 **1 次**；`argumentsMatched: true`；`hasSignal: true`；`agentMatchesFacade: true`；`tools/result` 观察者收到 1 次：`callId: "hostcall_e46d9603-2c93-4691-b2b8-e393ae152cc5"`、`isError: false`、内容 `HOST_PING_OK:M4-L2.1-SMOKE` | PASS |
| 工具执行次数 | `hostPingExecutions` 长度 = **1** | PASS |
| MCP 返回结果（SDK 收到的 tool_result） | `claude-tool` 投影 `tool.completed` 1 次：`toolName: "mcp__dsh__host_ping"`、`content: [{type:"text", text:"HOST_PING_OK:M4-L2.1-SMOKE"}]`；无 `tool.failed` | PASS |
| Claude 最终响应 | `assistant/message` 文本 `HOST_PING_OK:M4-L2.1-SMOKE`（精确一致） | PASS |
| `canUseTool` 是否触发 | **未触发**（`triggered: false`, `callCount: 0`）；真实 SDK 产生 `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` 警告：`mcp__dsh__host_ping` 被 `allowedTools` 直接自动允许，callback 不被调用 | PASS |
| ApprovalService 事件数量 | `approval/asked: 0`、`approval/decided: 0`；ApprovalBridge active/inFlight 均为 0（`host_ping` 无审批，无重复审批路径） | PASS |
| turn/end 状态 | 单 turn 且仅 1 个 `turn/end`，`reason: {kind:"completed"}`；`agentErrorCount: 0`；无 DSH `tool/call`/`tool/result` 落盘（no-log） | PASS |
| Bridge dispose 状态 | `hostTools.state: "disposed"`、`active: false`、`inFlight: 0`、`scheduler: {maxParallel:1, running:0, queued:0, completed:1, rejected:0}`、`stats: {callsReceived:1, callsCompleted:1, callsErrored:0, rejected:0, unsupported:0, aborted:0, failedStarts:0, quiescenceTimeouts:0}`、`interactionsRecent` 1 条且 `status:"completed"`、`lastError: null` | PASS |
| Session / 资源清理 | `handle.dispose()` + 80ms 后：`contextDisposed: true`、`sdkClientClosed: true`、`activeQueries: 0`、`activeSessions: 0`、`approvalActive: 0`、`approvalInFlight: 0`、`hostPingExecutionCountAfterDispose: 1`、`hostToolsState: "disposed"`、`hostToolsInFlight: 0` | PASS |
| 耗时 | `elapsedMsToIdle ≈ 1845ms`；`totalElapsedMs ≈ 1939ms` | — |
| 成本（SDK 报告值） | `reportedCostUsd ≈ 0.006971`（由 SDK result 的 `total_cost_usd` 读取，若可用） | — |

## 3. 首次运行自检项误判说明与修复（重要）

- 第一次（也是唯一一次）真实付费调用完成后，原始脚本的 `checks.builtInToolsDisabled` 为 `false`，因此原始证据被脚本标为 `FAIL`，`failedChecks: ["builtInToolsDisabled"]`，其余 18 项检查全部为 `true`。
- **原因定位（脚本层，不是产物/驱动层）**：
  - 脚本误以为 `system.init.tools` 只列内建工具，于是断言 `tools.length === 0`。
  - 真实 SDK 的 `system.init.tools` 列出的是**所有模型可见工具（含 MCP 工具）**；本次 `system.init.tools = ["mcp__dsh__host_ping"]`，恰好证明内建工具已禁用、唯一可用工具是 host MCP 工具 `mcp__dsh__host_ping`，同时模型也确实只调用了它。
  - 证据中同时记录：`tool.started` 名称仅 `mcp__dsh__host_ping`，无 Bash/Read 等内建工具启动，`persistedNativeToolEvents` 为 0/0。
- **修复**：
  - 提交 `d388199` 修正脚本自检项为 `onlyHostToolAvailable`：要求 `system.init.tools` 恰好为 `["mcp__dsh__host_ping"]`（而非空数组）。脚本仍保持 `queryOptions.tools: []`。
  - 遵守“不重复付费调用”约束：**未重新运行真实模型**。使用同一份原始证据做离线派生校验（脚本读取原始 JSON，不触发任何模型进程），结果：`derivedStatus: PASS`，`failedChecks: []`，保存于本地 `l2-host-tool-smoke-derivation.json`；原始 `l2-host-tool-smoke.json` 保留原 `FAIL` 分类和失败自检项以保留追溯性。
  - 脚本层修复与报告分开提交；未修改 M3、未修改 capabilities。

## 4. 与必须验证清单的对应

| 检查项 | 结果 |
|---|---|
| SDK 启动 | 真实官方 SDK 0.3.358（无 fake 注入） |
| MCP 工具发现 | `system.init.mcp_servers` 中 `dsh` 为 `connected`（`source: "sdk"`）；`system.init.tools` 含 `mcp__dsh__host_ping`；host 快照仅 1 个工具 `host_ping` |
| 工具调用 | 真实模型调用 `mcp__dsh__host_ping` 1 次；工具体执行 1 次 |
| DSH 审批 | `host_ping` 无 pre-execute ask；ApprovalService `asked/decided` 均为 0；未关闭全局审批体系 |
| 结果映射 | DSH `tools/result` 与 SDK `tool.completed` 均为 `HOST_PING_OK:M4-L2.1-SMOKE`；最终响应精确一致 |
| turn/end | `completed`，单 turn，无 `agent.error` |
| Bridge dispose | `state: disposed`，`inFlight: 0`，`scheduler running/queued = 0` |
| Session | `activeSessions: 0`、`activeQueries: 0`、`contextDisposed: true`、`sdkClientClosed: true`，dispose 后工具体执行数保持 1 |

## 5. Git 提交与文件

- P4 前置配置（smoke 会话禁用内建工具所需的 SDK `tools` 选项透传；官方 API `sdk.d.ts:1961-1973`）：
  - `6e6918c feat(claude): forward SDK tools option for isolated smoke sessions`
  - `src/drivers/claude/sdk-client.mjs`、`test/drivers/claude-host-tool-sdk-client.test.mjs`（单测通过）
- P4 smoke 脚本（修正自检后的版本）：
  - `d388199 fix(m4): correct real host tool smoke system.init tool-list check`
  - `dsh-agent-runtime-dock/experiments/m4-claude/l2-host-tool-smoke.mjs`
- P4 报告（本文件）：单独 docs commit（见 `git log`）。
- 证据文件为本地 gitignored（`**/logs/`），未入库；证据与报告均不含认证信息、API Key、环境变量值或敏感参数。

## 6. 限制与后续

- 本次真实 smoke 只验证 **单个无害 `host_ping`** 的完整真实链路（真实模型、真实 SDK/Claude Code、真实 in-process MCP、真实 DSH `ctx.tools.execute`、真实工具一次执行、无审批事件、结果正确、turn/end 与 dispose 清理）。
- 审批通过/拒绝、取消/超时、多 Session、并发、快照边界、错误路径等 20+ 场景仍由 P1–P3 的真实 DSH Host + MCP Client/Client 自动化测试覆盖（全量最近一次 **229/229 PASS**），本报告不把自动化测试冒充真实模型调用。
- **capabilities 未修改**：`tools.hostBridge: 'none'`、`tools.parallelCalls: false`、`compatLevel: 'L1'`。
- P4 功能 PASS 待人工确认后进入 **P5：H01–H21 最终验收与能力声明更新**。
