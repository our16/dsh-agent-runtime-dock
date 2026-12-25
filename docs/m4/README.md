# M4 · Claude Driver

> **状态：M4-L1 已实现并 PASS（2026-12-25）；M4-L2.1 Host Tool Bridge 架构审查文档已完成（2026-12-25，待人工批准，未进入实现）。** C08 Host Tool Bridge 尚未实现、C09 manager 模型绑定、C10 跨进程恢复按计划延后并如实声明为不支持；真实官方 Claude Agent SDK smoke PASS。M3 OpenCode 最小可靠阶段仍为验收基线，未修改 M3 历史实现。

## 入口

- **L2.1 Host Tool Bridge 架构审查与设计（最新，待批准）**：[`m4-l2-host-tool-bridge-design.md`](./m4-l2-host-tool-bridge-design.md)
- **L1 实现与验收报告**：[`m4-claude-driver-l1-report.md`](./m4-claude-driver-l1-report.md)
- **实施计划**：[`m4-claude-driver-implementation-plan.md`](./m4-claude-driver-implementation-plan.md)
- **M3 最小可靠验收与边界**：[`../m3/m3-acceptance-report.md`](../m3/m3-acceptance-report.md)
- **M3 技术债（五项完整能力）**：[`../m3/m3-technical-debt.md`](../m3/m3-technical-debt.md)

## 当前状态

- 官方 SDK 精确锁定 `@anthropic-ai/claude-agent-sdk@0.3.358`（内嵌 Claude Code `2.1.358`），`runtimeMode: 'sdk'`，不维护 CLI/SDK 双路径。
- `src/drivers/claude/` 已实现注册/路由、create/dispose/同进程 reattach、单轮流式文本、Canonical/DSH 投影、错误、interrupt/cancel、DSH ApprovalService 单审批（`canUseTool` 桥）、多 Session 隔离与资源释放。
- 自动化：Claude 24/24 PASS；全量 `node --test` **173/173 PASS**。
- 真实官方 SDK smoke：`experiments/m4-claude/real-smoke.mjs` → PASS，本地证据 `experiments/m4-claude/logs/real-smoke.json`（`**/logs/` 不入库，可重生成）。本机 Claude Code 登录位于 `~/.claude/settings.json` 的 `ANTHROPIC_*` env（非 credentials 文件），smoke 仅把这些本机已有 env 传给 SDK 子进程且不记录；生产默认 `settingSources: []` 保持隔离。
- Capabilities 如实声明：`tools.hostBridge: 'none'`、`models.selection: false`、`steer/inject: false`、`permissions.userQuestions: false`、`input.images/attachments: false`；`compatLevel` 保持 **L1**。

## 下一步（不阻塞 L1）

1. **M4-L2.1 Host Tool Bridge（C08）**：架构审查已完成，按 [`m4-l2-host-tool-bridge-design.md`](./m4-l2-host-tool-bridge-design.md) 的接口契约（SDK in-process MCP 暴露 scope 工具快照、每 turn 安全边界快照、`ctx.tools.execute({ agent: facade, signal })`、DSH ApprovalService 唯一审批、取消/超时/并发/多 Session 隔离）等待人工批准后再进入实现。L2 顺序保持 L2.1 → L2.2 → L2.3，不混做。
2. **C09 模型绑定**：接入 `AgentRuntimeManager.resolveModelForSession`/Model Adapter（保留 SDK 官方认证边界；凭证不进入日志/link/argv）；打开 `models.selection`/`effort` 前实测。
3. **C10 跨进程恢复**：真实持久化 link 的 native session restore 验证后再声明 `nativeSessionResume`；失败保持绑定并显式 `DRIVER_RESUME_FAILED`。
4. 其余延后项：steer/inject 中途输入、Question Bridge、Image/File、完整 Transcript/活动投影、原生 hooks/MCP/plugins、UI activity 投影。
5. M3 五项完整能力与 P2/P3 技术债仍保留在 `docs/m3/m3-technical-debt.md`，不因进入 M4 而删除。
