# M4 · Claude Driver

> **状态：M4-L1 已实现并 PASS（2026-12-25）；M4-L2.1 Host Tool Bridge 已实现并 PASS（2026-12-25，H01–H21 全部通过，已正式验收关闭并推送 `main` @ `3d88790`）；M4-L2.2 Model Binding 设计提案已提交，待人工确认后进入 P1。** L2.1 能力声明：`tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`tools.additionalContexts: false`，`compatLevel` 保持 **L1**；L2.1 新增专项测试 **61/61**，全量 `node --test` **234/234 PASS**；真实官方 Claude Agent SDK `host_ping` smoke 单次调用功能 PASS（P4 正式验收）。C09 manager 模型绑定（L2.2）尚未实现，设计见 [`m4-l2-model-binding-design.md`](./m4-l2-model-binding-design.md)；C10 跨进程恢复（L2.3）按计划延后并如实声明为不支持；M3 OpenCode 最小可靠阶段仍为验收基线，未修改 M3 历史实现。L1 发布分支 `release/m4-l1-claude-driver` @ `a1fc063` 保持不变。

## 入口

- **L2.2 Model Binding 架构审查与设计提案（待确认）**：[`m4-l2-model-binding-design.md`](./m4-l2-model-binding-design.md)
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
- 自动化：Claude L1 24/24 PASS；M4-L2.1 新增专项 61/61 PASS（P1 12、P2 25、P3 19、P5 5）；全量 `node --test` **234/234 PASS**。
- 真实官方 SDK smoke：
  - L1：`experiments/m4-claude/real-smoke.mjs` → PASS（本地证据 `experiments/m4-claude/logs/real-smoke.json`，`**/logs/` 不入库）。
  - L2.1 P4：`experiments/m4-claude/l2-host-tool-smoke.mjs` 单次真实付费调用，真实模型调用 `mcp__dsh__host_ping` 1 次 → 工具体执行 1 次 → DSH `tools/result` / MCP result / Claude 最终响应均为 `HOST_PING_OK:M4-L2.1-SMOKE`；审批事件 0；`canUseTool` 未触发（`allowedTools` 自动允许）；turn/end completed；Bridge disposed；无残留 Session/工具任务（详见 P4 报告；原始脚本自检项误判已修正并离线重评，无第二次付费调用）。
- Capabilities 如实声明：`tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`tools.additionalContexts: false`、`models.selection: false`、`steer/inject: false`、`permissions.userQuestions: false`、`input.images/attachments: false`、`native.mcpServers/hooks: false`；`compatLevel` 保持 **L1**（`userQuestions=false`，不升级 L2）。

## 下一步（不阻塞 L2.1 验收）

1. **M4-L2.2 Model Binding（C09）**：接入 `AgentRuntimeManager.resolveModelForSession`/Model Adapter（保留 SDK 官方认证边界；凭证不进入日志/link/argv）；打开 `models.selection`/`effort` 前实测。
2. **M4-L2.3 Cross-process Native Session Resume（C10）**：真实持久化 link 的 native session restore 验证后再声明 `nativeSessionResume`；失败保持绑定并显式 `DRIVER_RESUME_FAILED`。
3. 其余延后项：steer/inject 中途输入、Question Bridge、Image/File、完整 Transcript/活动投影、原生 hooks/MCP/plugins、UI activity 投影、Host Tool 的 Claude/DSH callId 关联（不宣称支持）。
4. M3 五项完整能力与 P2/P3 技术债仍保留在 `docs/m3/m3-technical-debt.md`，不因进入 M4 而删除。
