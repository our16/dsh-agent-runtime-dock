# dsh-agent-runtime-dock 2.0.0 验收报告

> 日期：2026-12-27 · 版本：**2.0.0** · 基线：1.5.2（tag `v1.5.2`）· 范围：DSH 0.4.0-rc.1 宿主适配、0.4 Desktop 实机回归修复与发布验证

## 1. 结论

2.0.0 是 DSH **0.4.0-rc.1** 适配版本：

- **宿主范围变更（破坏性）**：支持 `>=0.4.0-rc.1 <0.5.0-0`，不再兼容 DSH 0.3；版本号按 SemVer 升为 `2.0.0`。
- **宿主边界适配**：接管 DSH 0.4 唯一的 `AgentFactory.start(ownerCtx, request)`（`create` / `resume` / `data`）；Factory Capture 移除 0.4 已删除的 `register`；持久化恢复走 `ctx.agents.resume()`，拒绝 `createFromData(mode:'restore')`；`ExternalAgentFacade` 实现 `Agent.wake()`。
- **实机回归修复**：
  1. AskUserQuestion 通过 `ctx.get('userQuestions')` 访问服务，并使用 0.4 的 `wait: { callId }` 提问卡片（不同时传 `timeoutMs`，本地计时器仍通过 abort 信号执行超时）；
  2. 连续 priority-now steer 出现的中间 `error_during_execution`（`queued_turn_count > 0`、`terminal_reason: 'aborted_streaming'`、`origin.kind: 'human'`）不再误报 `CLAUDE_EXECUTION_FAILED`；
  3. 排队/steer 消息在 `ExternalAgentFacade` next-step claim 后统一写入 `user/message`（`surfaceOp: 'append'`），对齐原生 `AgentLoop.step()`，聊天界面正常显示；移除 Claude/OpenCode 投影中重复的写入逻辑。

## 2. 验证结果

| 检查 | 结果 |
|---|---|
| 默认测试（无外部 0.4 宿主包） | **458 tests / 274 pass / 184 skipped / 0 fail** |
| 真实 DSH 0.4.0-rc.1 宿主测试 | **458 tests / 454 pass / 4 skipped / 0 fail** |
| `test/dsh-0.4-adaptation.test.mjs` | **12 tests / 12 pass**（默认与真实宿主两种模式） |
| 兼容金丝雀（0.4.0-rc.1） | `[SUPPORTED]` |
| `npm pack --dry-run` | 成功，`dsh-agent-runtime-dock-2.0.0.tgz`，77 files |
| 真实 DSH Desktop 0.4.0-rc.1 | Native / Claude / OpenCode 新会话与空白会话切换通过；AskUserQuestion 通过；排队/steer 消息显示通过 |

真实宿主套件跳过的 4 项均为依赖 `@earendil-works/pi-ai` 模型目录 / OpenCode CLI 的 E2E：

- `1.5.0 E2E: opencode-go/deepseek-v4.1-flash rebinds to Claude via the Go Anthropic gateway and completes a turn`
- `1.5.0 E2E: blank opencode-go session round-trips claude -> native and native model selection updates`
- `E2E O11: blank session on opencode-go/deepseek-v4.1-flash@medium rebinds to OpenCode via UI API and sends reasoning_effort=medium`
- `E2E O11: rebind to Claude fails closed for a custom non-Go endpoint, reports the rollback and restores a working native session`

实机确认（用户反馈）：重启加载最终修复后，排队 → steer 消息正常显示；OpenCode 驱动切换耗时较之前明显改善，但仍比 Claude 慢（本轮未记录精确毫秒值）。

## 3. 变更与文档

- 适配细节与根因分析：[`docs/0.4/adaptation-report.md`](../0.4/adaptation-report.md)
- 修复任务与方案记录：[`docs/0.4/follow-up-plan.md`](../0.4/follow-up-plan.md)
- 版本历史：[`docs/CHANGELOG.md`](../CHANGELOG.md)

## 4. 已知限制与后续

- OpenCode 首次切换仍需创建嵌入式宿主并做 Runtime 检测，虽然已通过检测复用、延迟 MCP 握手和客户端 `/state` 预热明显提速，但仍慢于 DSH Native / Claude 的即时切换；后续可继续针对首次宿主创建路径优化。
- 4 项 pi-ai 模型目录 / OpenCode CLI E2E 在本次环境跳过，需在具备完整依赖的环境补跑。
- DSH 0.4 客户端 `discardRemovedProjections` 语义下，projection store 补丁仍需在真实 Web/Desktop 切换后做一次模型选择器刷新回归；若 0.4 官方行为已修复卡旧模型问题，可移除内部补丁。
- `experiments/` 下历史 0.3 实验脚本未迁移到 0.4 宿主形状，仅保留为历史记录。

## 5. 界面截图（DSH 0.4.0-rc.1 Desktop）

- 驱动选择器：DSH Native、Claude 与 OpenCode 图标及空白会话切换菜单。

  ![DSH 0.4 驱动选择器](./screenshots/dsh-0.4-driver-selector.png)

- OpenCode Driver 会话：DSH 0.4 中由 DSH 提供模型、OpenCode 原生 Loop 处理会话。

  ![DSH 0.4 OpenCode 会话](./screenshots/dsh-0.4-opencode-session.png)
