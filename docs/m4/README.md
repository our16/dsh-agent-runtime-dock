# M4 · Claude Driver

> **状态：M4-L1 PASS；M4-L2.1 Host Tool Bridge 正式关闭（`main` @ `3d88790`）；M4-L2.2 Model Binding P1–P5 完成并 PASS（待人工最终验收；P1 初查问题已修复复验）；M4-L2.3 Cross-process Native Session Resume 已实现，待人工验收。** L2.1 能力保持：`tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`tools.additionalContexts: false`；L2.2 能力：`models.selection: true`、`models.effort: true`、`models.dynamicDirectory: false`；`compatLevel` 保持 **L1**。当前测试：Claude + facade **113/113**、全量 **261/261 PASS**；真实官方 SDK + 本地 mock endpoint 验证 PASS（零付费）。L2.2 报告见 [`m4-l2-model-binding-acceptance-report.md`](./m4-l2-model-binding-acceptance-report.md)、L2.3 报告见 [`m4-l2-cross-process-resume-report.md`](./m4-l2-cross-process-resume-report.md)。其余能力继续按人工批准顺序实施。L1 发布分支 `release/m4-l1-claude-driver` @ `a1fc063` 保持不变。

## 入口

- **L2.3 Cross-process Native Session Resume 报告（待验收）**：[`m4-l2-cross-process-resume-report.md`](./m4-l2-cross-process-resume-report.md)
- **L2.2 最终验收报告（P1–P5）**：[`m4-l2-model-binding-acceptance-report.md`](./m4-l2-model-binding-acceptance-report.md)
- **L2.2 P1 独立代码验收报告（初查 + 修复复验）**：[`m4-l2-model-binding-p1-acceptance.md`](./m4-l2-model-binding-p1-acceptance.md)
- **L2.2 P1 实施报告**：[`m4-l2-model-binding-p1-report.md`](./m4-l2-model-binding-p1-report.md)
- **L2.2 Model Binding 架构审查与设计（已批准）**：[`m4-l2-model-binding-design.md`](./m4-l2-model-binding-design.md)
- **L2.1 最终验收报告（P5）**：[`m4-l2-host-tool-acceptance-report.md`](./m4-l2-host-tool-acceptance-report.md)
- **L2.1 P4 真实 Smoke 报告**：[`m4-l2-host-tool-smoke-report.md`](./m4-l2-host-tool-smoke-report.md)
- **L2.1 Host Tool Bridge 架构审查与设计**：[`m4-l2-host-tool-bridge-design.md`](./m4-l2-host-tool-bridge-design.md)
- **L1 实现与验收报告**：[`m4-claude-driver-l1-report.md`](./m4-claude-driver-l1-report.md)
- **实施计划**：[`m4-claude-driver-implementation-plan.md`](./m4-claude-driver-implementation-plan.md)
- **M3 最小可靠验收与边界**：[`../m3/m3-acceptance-report.md`](../m3/m3-acceptance-report.md)
- **M3 技术债（五项完整能力）**：[`../m3/m3-technical-debt.md`](../m3/m3-technical-debt.md)

## 当前状态

- 官方 SDK 精确锁定 `@anthropic-ai/claude-agent-sdk@0.3.358`（内嵌 Claude Code `2.1.358`），`runtimeMode: 'sdk'`，不维护 CLI/SDK 双路径。
- `src/drivers/claude/` 已实现注册/路由、create/dispose/同进程 reattach、单轮流式文本、Canonical/DSH 投影、错误、interrupt/cancel、DSH ApprovalService 单审批（`canUseTool` 桥）、多 Session 隔离与资源释放；M4-L2.1 已接入每 turn 不可变 DSH 工具快照、SDK in-process MCP Server（官方 `createSdkMcpServer`）、快照绑定 handler/scheduler、仅经 `ctx.tools.execute` 执行、text-only 结果投影、精确快照 host wire name 审批 guard、取消/超时/quiescence/dispose 生命周期清理。
- M4-L2.2 P1（待验收）：Session create 通过 `AgentRuntimeManager.resolveModelForSession` 绑定 DSH 模型（`version:1` 快照，写 `plugin:agent-runtime-dock/model-binding` 并在 live Session 上 flush）；`modelId → SDK options.model`，endpoint/凭证/maxTokens 合并 `process.env` 后注入 SDK 子进程 env；凭证仅经 DSH `resolveSecret` 按需解析；SDK 诊断 options/stderr/异常/持久化/link/snapshot 均脱敏；配置不可用/不兼容/凭证缺失/冲突/`agentOptions.maxTokens` 均 fail-closed；无模型服务时不再回退 SDK 默认/本机认证。P1 **未**实现模型切换、**未**开放 `models.selection`/`models.effort`，`agent.model.select()` 仍不支持。
- 自动化：Claude L1 24/24；M4-L2.1 专项 61/61；M4-L2.2 专项 23/23（P1 13、P2 6、P3 4）；M4-L2.3 专项 4/4；Claude + facade **113/113**；OpenCode/Native **46/46**；全量 `node --test` **261/261 PASS**。真实官方 SDK + 本地 Anthropic-compatible mock endpoint 验证 PASS（零付费，证据 `experiments/m4-claude/logs/l2-model-binding-mock.json` 不入库）。
- 真实官方 SDK smoke：
  - L1：`experiments/m4-claude/real-smoke.mjs` → PASS（本地证据 `experiments/m4-claude/logs/real-smoke.json`，`**/logs/` 不入库）。
  - L2.1 P4：`experiments/m4-claude/l2-host-tool-smoke.mjs` 单次真实付费调用，真实模型调用 `mcp__dsh__host_ping` 1 次 → 工具体执行 1 次 → DSH `tools/result` / MCP result / Claude 最终响应均为 `HOST_PING_OK:M4-L2.1-SMOKE`；审批事件 0；`canUseTool` 未触发（`allowedTools` 自动允许）；turn/end completed；Bridge disposed；无残留 Session/工具任务（详见 P4 报告；原始脚本自检项误判已修正并离线重评，无第二次付费调用）。
- Capabilities 如实声明：`tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`tools.additionalContexts: false`、`models.selection: true`、`models.effort: true`、`models.dynamicDirectory: false`、`steer/inject: false`、`permissions.userQuestions: false`、`input.images/attachments: false`、`native.mcpServers/hooks: false`；`compatLevel` 保持 **L1**（`userQuestions=false`，不升级 L2）。

## 下一步

1. **M4-L2.2 等待人工最终验收**：报告 [`m4-l2-model-binding-acceptance-report.md`](./m4-l2-model-binding-acceptance-report.md)；未 push。
2. **M4-L2.3 Cross-process Native Session Resume（C10）**：按批准连续实施（独立设计/实现/验证）；真实持久化 link 恢复后再声明 `nativeResume` 相关能力，失败显式 `DRIVER_RESUME_FAILED`。
3. 其余能力（按批准连续实施）：steer/inject 中途输入、Question Bridge、Image/File、完整 Transcript/活动投影、原生 hooks/MCP/plugins、UI activity/settings、Pi Driver/M5 多 Driver 统一体验；逐项设计、实现、测试并如实声明能力。
4. M3 五项完整能力与 P2/P3 技术债仍保留在 `docs/m3/m3-technical-debt.md`，不因进入 M4 而删除。
