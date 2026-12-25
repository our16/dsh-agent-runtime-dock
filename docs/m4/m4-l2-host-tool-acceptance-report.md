# M4-L2.1 · Claude Host Tool Bridge 最终验收报告（P5）

> **结论：M4-L2.1 PASS（H01–H21 全部通过）。**
> 官方 Claude Agent SDK 0.3.358 / Claude Code 2.1.358 的真实 `host_ping` smoke（P4）已通过；P1–P3 的自动化与真实 DSH Host / 真实 MCP Client 集成测试全部通过；全量 `node --test` **234/234 PASS**。
> 日期：2026-12-25。
> 能力声明已按授权更新：`tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`tools.additionalContexts: false`；`compatLevel` 保持 **L1**；未宣称 Question / Image/File / 完整 Transcript / 原生 hooks/MCP/plugins / 跨进程恢复。
> 工作区 clean；P5 提交仅在本地，**未 push**。

## 1. 能力声明最终值

```js
capabilities.tools = {
  hostBridge: 'full',        // H01–H21 全部通过后更新
  nativeTools: true,
  parallelCalls: false,      // 内部 maxParallelToolCalls=1，不承诺并行工具能力
  additionalContexts: false, // DSH additionalContexts/concluded 不注入 Claude loop
}
manifest.compatLevel = 'L1'
```

- `permissions.userQuestions` 仍为 `false`，因此 `deriveCompatLevel(capabilities)` 仍为 **L1**（不是 L2）。
- `permissions.callIdCorrelation: true` 仅沿用 L1 native approval 的 `toolUseID → approval.callId` 关联；Host Tool 的 `dshCallId` 独立生成，不宣称与 Claude `toolu_*` 关联。
- `input.images/attachments`、`models.selection`、`lifecycle.steer`、`native.mcpServers/hooks` 等仍保持 `false`；未顺带宣称任何其他能力。

## 2. P1–P4 实现审查摘要

| 模块 | 职责与证据 |
|---|---|
| `src/drivers/claude/host-tool-snapshot.mjs` | 不可变 DSH 工具快照、`mcp__dsh__<raw>` 命名、DSH JSON Schema 子集校验、`zod@4.6.7 fromJSONSchema` 转换、跳过/fail-closed、digest/summary |
| `src/drivers/claude/host-tool-result.mjs` | DSH `ToolExecutionResult` → MCP `CallToolResult`（v1 text-only）；非 text 显式占位并 `isError:true`；错误脱敏；不泄露 `value/meta` |
| `src/drivers/claude/host-tool-bridge.mjs` | `createClaudeHostToolServer`（官方 `createSdkMcpServer`）、快照绑定 handler、独立 `dshCallId`、仅经 `ctx.tools.execute`、结果映射、脱敏诊断、`ClaudeHostToolScheduler`、`ClaudeHostToolTurn`（abort/waitForQuiescence/dispose/snapshot） |
| `src/drivers/claude/session.mjs` | 每 DSH turn 创建/销毁独立 Bridge；绑定 turn AbortSignal；result/cancel/interrupt/timeout/error/dispose 均先完成 Bridge abort → waitForQuiescence → close MCP server → turn/end |
| `src/drivers/claude/sdk-client.mjs` | 每 turn 传 `mcpServers` / `allowedTools`；空快照不传；`createSdkMcpServer` 调用官方 API；`tools` 选项透传（P4 smoke 隔离用） |
| `src/drivers/claude/approval-bridge.mjs` | 精确快照 host wire name guard（非前缀判断）；合法 host wire name transport-level allow 且不触达 ApprovalService；伪造/过期/快照外 wire name 走原审批或拒绝；真实 DSH 审批仍在 `ctx.tools.execute` 内 |
| `src/drivers/claude/driver.mjs` | 传递 host tool 配置选项；context 持有 hostToolTurn 引用；dispose 走 cancelForDispose → approvalBridge.dispose → sdkClient.close |
| `src/drivers/claude/capabilities.mjs` | `hostBridge: 'full'`、`parallelCalls: false`、`additionalContexts: false`、`compatLevel: 'L1'` |
| `src/drivers/claude/errors.mjs` | 新增稳定错误码 `CLAUDE_HOST_TOOL_BRIDGE_FAILED` |
| `test-support/claude.mjs` | fake SDK 暴露官方 `createSdkMcpServer`（保持真实 SDK 形状，不替代真实 smoke 证据） |

约束复核：
- 未修改 `src/drivers/opencode/**`、M3 已验收实现、`src/native-driver.mjs`、`src/dock.mjs`、`src/runtime/**`。
- 内部默认 `maxParallelToolCalls = 1`，`parallelCalls: false`。
- 未提前进入 L2.2 Model Binding / L2.3 Cross-process Resume。
- 未引入额外依赖（`zod@4.6.7` 为 P1 证据必要并已精确锁定）。

## 3. H01–H21 验收矩阵

> 所有自动化证据均为真实执行；L2.1 新增专项测试共 **61** 项（P1 12 + P2 25 + P3 19 + P5 5）。全量 234/234 含 L1 Claude 24 项与 M3/OpenCode/Native 回归。

| ID | 场景 | 结果 | 证据 |
|---|---|---|---|
| H01 发现与命名 | 仅 `getAll(facade)` 可见工具；raw DSH name 投影到 MCP；`allowedTools` 精确 wire name；`alwaysLoad`；空快照不传 `mcpServers/allowedTools` | **PASS** | `claude-host-tool.test.mjs`、`claude-host-tool-server.test.mjs`、`claude-host-tool-sdk-client.test.mjs`、`claude-host-tool-session.test.mjs`、`claude-host-tool-integration.test.mjs` test1、`claude-host-tool-e2e.test.mjs` test1 |
| H02 schema 往返 | object/nested/required/additionalProperties/enum/const/oneOf/array/integer/annotations/空参数；MCP 校验拒绝非法参数且不触达 handler/DSH；转换失败工具跳过 | **PASS** | `claude-host-tool.test.mjs` schema roundtrip/unsupported；`claude-host-tool-server.test.mjs` complex schema；`claude-host-tool-bridge.test.mjs` arg errors |
| H03 名称边界 | 非法名/超 54/空名/`run_code`/缺少 parameters/非 object schema 跳过；重复 raw/wire name fail closed；不重命名/截断 | **PASS** | `claude-host-tool.test.mjs` skipped/duplicate/server-name/invalid schema tests |
| H04 执行成功 | 真实 MCP Client 调用 → `ctx.tools.execute({calls, signal, agent: facade, maxParallelToolCalls:1})` 无 `log/toolStep`；body 一次；`tools/result`；无 DSH `tool/call/tool/result` 落盘 | **PASS** | `claude-host-tool-bridge.test.mjs` test1；`claude-host-tool-integration.test.mjs` test1；`claude-host-tool-e2e.test.mjs` test1 |
| H05 结果投影 | 多 text 块、DSH 失败保留 error name/code/message、空 content、非法/缺失结果、partial 结果；不泄露 `value/meta` | **PASS** | `claude-host-tool.test.mjs` result tests；`claude-host-tool-bridge.test.mjs` failure/partial/missing tests；`claude-host-tool-integration.test.mjs` test2 |
| H06 非 text 内容 | image/file/未知 block 不静默丢弃；显式占位文本 + 汇总 + `isError:true`；诊断 `unsupportedContent`；不泄露附件 ID/路径 | **PASS** | `claude-host-tool.test.mjs` non-text；`claude-host-tool-bridge.test.mjs` non-text；`claude-host-tool-integration.test.mjs` test2 |
| H07 审批通过 | DSH pre-execute `ask` → ApprovalService `allowed-once`；恰一对 `approval/asked`/`approval/decided`；decided < tool result < turn/end；body 仅 decided 后执行 | **PASS** | `claude-host-tool-integration.test.mjs` test4；`claude-host-tool-approval.test.mjs` integration allow；`claude-host-tool-e2e.test.mjs` approval；`claude-host-tool-acceptance.test.mjs` H07 时序 |
| H08 审批拒绝/取消/不可用/never | rejected/cancelled/unavailable/policy=never；body 不执行；结果 `isError:true` 对应 APPROVAL_*；审批 pair 唯一；answerer 不被绕过 | **PASS** | reject：`claude-host-tool-integration.test.mjs` test4、`claude-host-tool-e2e.test.mjs` approval；unavailable/never：`claude-host-tool-acceptance.test.mjs` H08；pending cancel：同文件 H10/H11 |
| H09 无双审批 / guard | 精确快照 wire name 返回 allow 不调用 ApprovalService；伪造 `mcp__dsh__` 前缀不豁免走原审批；`allowedTools` 自动允许 + guard 双保险；内建工具 L1 审批回归通过 | **PASS** | `claude-host-tool-approval.test.mjs` guard unit/integration/forged；`claude-host-tool-e2e.test.mjs` approval+forged；`claude-host-tool-acceptance.test.mjs` H07；`claude-approval.test.mjs` L1 回归 |
| H10 执行中取消 | interrupt/cancel/dispose 中止在途工具；DSH `ABORTED`/`ABORTED_BEFORE_DISPATCH`；action 不早于 quiescence；下一 turn 正常 | **PASS** | `claude-host-tool-lifecycle.test.mjs` signals/dispose；`claude-host-tool-integration.test.mjs` test5；`claude-host-tool-e2e.test.mjs` lifecycle+race；`claude-host-tool-acceptance.test.mjs` H10 next turn |
| H11 审批中取消 | pending DSH approval 时 interrupt/cancel/dispose：outcome `cancelled`，恰一对审批事件，body 不执行，turn aborted，无残留 | **PASS** | `claude-host-tool-acceptance.test.mjs` H10/H11（三种模式）；L1 native approval cancel/interrupt/dispose 回归 `claude-approval.test.mjs` |
| H12 MCP 请求取消 | MCP client `extra.signal` 取消传播到 `ctx.tools.execute`；DSH 结算；handler 不抛未处理异常；无悬挂 | **PASS** | `claude-host-tool-lifecycle.test.mjs` turn signal + MCP extra.signal test |
| H13 超时 | DSH `timeoutMs` 权威产生 `TOOL_TIMEOUT`；快速返回不等待默认 120s；body 观察 signal 并 quiesce；SDK MCP server 不设额外 timeout/per-tool policy | **PASS** | `claude-host-tool-integration.test.mjs` test5；`claude-host-tool-acceptance.test.mjs` H13 no SDK timeout |
| H14 并发调度 | 默认 `maxParallelToolCalls=1` 串行 safe 调用；`maxParallel=2` safe 可并行；unsafe 为 exclusive barrier；结果不串；不同 Session 调度独立 | **PASS** | `claude-host-tool-lifecycle.test.mjs` scheduler tests；`claude-host-tool-integration.test.mjs` test6；`claude-host-tool-e2e.test.mjs` multi-session/concurrent |
| H15 工具目录变化 | turn 内注册不暴露；移除快照工具调用返回 `UNKNOWN_TOOL` 不执行；下一 turn 新快照生效；旧工具 wire name 失败 | **PASS** | `claude-host-tool-integration.test.mjs` test3；`claude-host-tool-e2e.test.mjs` multi-turn；`claude-host-tool-session.test.mjs` refresh |
| H16 多 Session 隔离 | 各自独立 Bridge/快照/facade/MCP server/scheduler/signal；A 取消/dispose 不影响 B；scoped tool 不串 | **PASS** | `claude-host-tool-session.test.mjs` two-session；`claude-host-tool-integration.test.mjs` test6；`claude-host-tool-e2e.test.mjs` multi-session/concurrent |
| H17 Native/OpenCode 隔离 | 未修改 M3/OpenCode/Native 生产文件；全量历史测试通过；Native 默认行为不变 | **PASS** | `git diff` 审查；全量 `node --test` 234/234；M3/OpenCode 测试全部保留通过 |
| H18 诊断/脱敏 | 不记录 args/results/value/schema/凭证；错误消息脱敏截断；`driver.raw` 白名单；interactions 上限 20 | **PASS** | `claude-host-tool.test.mjs` redaction；`claude-host-tool-bridge.test.mjs` whitelist/redaction；`claude-host-tool-lifecycle.test.mjs` adapter diagnostics；`claude-host-tool-acceptance.test.mjs` H18 cap20/whitelist |
| H19 L1 回归 | L1 Claude 24 项 + 全量 234/234 通过；仅更新 capabilities 期望为 `hostBridge:'full'` | **PASS** | `claude-driver.test.mjs`、`claude-control.test.mjs`、`claude-approval.test.mjs`；全量 `node --test` |
| H20 能力/manifest | `validateDriverManifest` 0 issue；`hostBridge='full'`、`parallelCalls=false`、`additionalContexts=false`、`compatLevel='L1'`；`deriveCompatLevel` 仍 L1；其他延后能力保持 false | **PASS** | `claude-driver.test.mjs` manifest/capabilities assertions；`src/drivers/claude/capabilities.mjs` |
| H21 真实 SDK smoke | 官方 SDK 0.3.358 / Claude Code 2.1.358；真实模型调用 `mcp__dsh__host_ping` 1 次；DSH 执行 1 次；MCP/最终响应正确；0 审批事件；canUseTool 未触发；turn completed；Bridge/Session 清理完成 | **PASS** | `docs/m4/m4-l2-host-tool-smoke-report.md`；本地脱敏证据 `experiments/m4-claude/logs/l2-host-tool-smoke{,-derivation}.json`（gitignored）；P4 已获正式验收 |

## 4. 测试汇总与回归

- L2.1 新增专项测试：**61/61 PASS**
  - P1：`claude-host-tool.test.mjs` 12
  - P2.1：`claude-host-tool-server.test.mjs` 4
  - P2.2：`claude-host-tool-bridge.test.mjs` 6
  - P2.3：`claude-host-tool-lifecycle.test.mjs` 9
  - P2.4：`claude-host-tool-integration.test.mjs` 6
  - P3.1：`claude-host-tool-session.test.mjs` 4
  - P3.2：`claude-host-tool-sdk-client.test.mjs` 4
  - P3.3：`claude-host-tool-approval.test.mjs` 4
  - P3.4：`claude-host-tool-e2e.test.mjs` 7
  - P5.1：`claude-host-tool-acceptance.test.mjs` 5
- L1 Claude 回归：24/24 PASS。
- 全量回归：`node --test` **234/234 PASS**（0 fail / 0 skipped / 0 cancelled）。
- 真实付费 smoke：**1 次调用**（P4），未重复调用；功能检查全部通过，脚本自检项修正见 P4 报告。

## 5. 失败路径与资源清理复核

- Bridge 启动失败（`getAll`/snapshot/createSdkMcpServer）→ turn/end error `CLAUDE_HOST_TOOL_BRIDGE_FAILED`，不启动 query，`lastError.stage='start'`，无残留。
- interrupt/cancel/timeout/dispose/SDK query error → 在途 DSH 工具 signal abort 并收敛；Bridge `state='disposed'`、`inFlight=0`、`scheduler running/queued=0`；`turn/end` 在 Bridge 收尾之后。
- SDK result 早于 host tool 结束的竞态 → `abort → waitForQuiescence → close MCP server → turn/end`，测试断言 turn/end 观察点 `hostTools.state='disposed'` 且 `ctx.hostToolTurn=null`。
- dispose：`contextDisposed=true`、`sdkClientClosed=true`、`activeQueries=0`、`activeSessions=0`、`approvalActive/InFlight=0`、dispose 后无后台工具调用。
- 审批失败：rejected/cancelled/unavailable/policy=never 均不执行工具体，`APPROVAL_*` 错误返回 Claude；无重复审批。
- 敏感信息：证据/日志无认证信息、API Key、环境变量值；真实 smoke 报告与本地脱敏证据保留原始失败诊断和离线派生校验说明。

## 6. 已知限制（不阻塞 L2.1，不宣称支持）

- `tools.parallelCalls: false`：内部调度上限 1，不承诺并行工具执行能力（调度器支持 safe/unsafe 语义验证）。
- `tools.additionalContexts: false`：DSH `additionalContexts`/`concluded` 不注入 Claude loop。
- Host Tool 的 `dshCallId` 与 Claude `toolu_*` 无可靠关联，不宣称 Host Tool callIdCorrelation。
- 真实付费 smoke 只覆盖一个无害 `host_ping`；其余审批/取消/超时/并发/隔离场景由自动化 + 真实 DSH Host/MCP Client 测试覆盖。
- 未实现/未宣称：Question Bridge、Image/File、完整 Transcript/活动投影、原生 hooks/MCP/plugins、Model Binding（L2.2）、跨进程 Native Session Resume（L2.3）。
- P5 提交未 push；保留本地等待最终人工确认。

## 7. Git 提交（P5 与前置基线）

P5：
- `7707356 test(claude): add L2.1 acceptance coverage for remaining H01-H21 cases (P5.1)`
- `023824a feat(claude): declare host tool bridge full for L2.1 acceptance (P5.2)`
- 本报告及文档同步：P5.3 独立 docs commit（见 `git log`）

P4：
- `6e6918c feat(claude): forward SDK tools option for isolated smoke sessions`
- `d388199 fix(m4): correct real host tool smoke system.init tool-list check`
- `cfc3b05 docs(m4): record L2.1 real Claude host tool smoke evidence and report`

P1–P3 基线（均已通过验收，本地未 push）：
- `ce31d1e` P1 snapshot/result；`92b64c3` 设计文档
- `8a1e1b0` P2.1、`c3d37db` P2.2、`5be1f8f` P2.3、`f262a9f` P2.4
- `e00608d` P3.1、`c129b6a` P3.2、`dfbafbc` P3.3、`49767ef` P3.4
- 更早的 L1 发布分支仍为 `release/m4-l1-claude-driver` @ `a1fc063`，未被修改。

## 8. 结论

- **M4-L2.1：PASS。** H01–H21 全部满足；P1–P4 证据完整；全量 234/234 PASS；真实 `host_ping` smoke 已通过一次真实调用并经 P4 正式验收。
- **能力声明**：`tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`tools.additionalContexts: false`，`compatLevel: 'L1'`；未顺带宣称其他未实现能力。
- **下一步**：等待人工最终验收/确认；后续独立推进 M4-L2.2 Model Binding、M4-L2.3 Cross-process Resume（不再扩大 L2.1 范围）。
