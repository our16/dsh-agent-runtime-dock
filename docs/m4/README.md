# M4 · Claude Driver

> **状态：启动准备完成（2026-12-25），尚未实现生产 Claude Driver。** M3 OpenCode 最小可靠阶段已 PASS，正式下一阶段为 M4 Claude Driver。

## 入口

- **实施计划（下一次启动先读）**：[`m4-claude-driver-implementation-plan.md`](./m4-claude-driver-implementation-plan.md)
- **M3 最小可靠验收与边界**：[`../m3/m3-acceptance-report.md`](../m3/m3-acceptance-report.md)
- **M3 技术债（五项完整能力）**：[`../m3/m3-technical-debt.md`](../m3/m3-technical-debt.md)

## 当前现场

- 本机 `claude` CLI 存在，`claude --version` = **2.1.346 (Claude Code)**（2026-12-25 检查）；未在本轮调用 Claude 实际模型/账户。
- 工作区已有独立旧项目 `relay-dsh-plugin-claude`（嵌套 git 仓库，最近提交 `a84e087`，包版本 0.2.5-rc.1），包含基于 `@anthropic-ai/claude-agent-sdk` 的 `ClaudeSdkClient`、`canUseTool` 审批请求、会话导入、工具桥等；它面向 DSH 0.1.x 的 LLM Adapter 插件，**不是 DSH 0.3 Agent Driver**，其 `node_modules` 中没有安装 `@anthropic-ai/claude-agent-sdk`，必须先做 DSH 0.3 兼容审计/最小移植。
- 现有 DSH Driver 入口/契约：`dsh-agent-runtime-dock/src/{dock,registry,protocol,plugin,native-driver}.mjs`、`src/runtime/external-agent-facade.mjs`、`src/drivers/opencode/`、`src/management/{runtime-registry,model-adapters,model-resolver}.mjs`。Runtime Registry 已有 `claude-code` descriptor（`driverId: claude`, `runtimeMode: sdk`, cli `claude`）。

## 下一步（直接执行）

1. 按计划 §5 的 **第一项可执行任务**：建立 fake Claude SDK 测试替身 + `createClaudeDriver` L1 contract skeleton（先不碰 M1/M2 稳定契约，不修改旧 `relay-dsh-plugin-claude`）。
2. 首先新增/修改：`src/drivers/claude/{sdk-client,session,driver,capabilities,errors,event-adapter}.mjs`、`src/plugin.mjs`、`src/management/runtime-registry.mjs`（仅复核已有 descriptor）、`test/drivers/claude-*.test.mjs`。
3. 不把 OpenCode 的五项完整能力（callId、image/file、Transcript、零中断热更新、边缘事件）作为 M4 的前置；它们保留在 `docs/m3/m3-technical-debt.md`，按归属阶段推进。
