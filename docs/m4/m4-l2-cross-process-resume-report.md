# M4-L2.3 · Claude Cross-process Native Session Resume 实施与验收报告

> **状态：已实现，待人工验收（PASS 自测）。** 基线：`main` @ `bb2e266`（M4-L2.2 P1–P5 完成）。未 push；未修改 OpenCode/Native 生产实现；未执行真实付费调用。

## 1. 实现范围

- `driver.resume()` 不再强制同进程 live reattach：
  1. 仍支持同进程 live reattach（保持原行为）；
  2. 跨进程时校验持久化 SessionLink（version/runtimeKind/nativeSessionId/dshSessionId），通过 `loopCtx.sessionData.open(sessionId, {mode:'write'})` 打开持久化 SessionData；
  3. 校验已持久化 `plugin:agent-runtime-dock/model-binding`：不存在或版本不是 `version:1` 时 **DRIVER_RESUME_FAILED** fail-closed；
  4. 调用 `resolveModelForSession({ mode:'resume' })` 保留绑定快照（不回退 DSH 当前默认），并预检 credential/SDK launch；
  5. 使用持久化 `nativeSessionId` 创建新的 SDK client/context，`sessionEstablished=true`，首个恢复 turn 使用 `resume: nativeSessionId`（不建立新会话）；
  6. 通过 `createExternalAgentHandle({ prepareMode:'restore', data })` 恢复 DSH Session/Agent，flush 绑定，保留历史事件。
- `createFromData(..., { mode:'restore' })` 支持从给定 SessionData 恢复（同样校验 link/binding）；同进程 live 时继续走 reattach。
- 绑定/凭证/权限失败均保持旧持久化绑定与 link，不启动 SDK query；失败清理 data/handle 并附件 cleanup 诊断。
- 持久化 link 中 `extra.modelBinding` 仅作为非敏感摘要；恢复以 Session 中 `model-binding` 记录为权威（P2 切换后旧 link 摘要可能滞后，恢复成功时 Dock 会重新持久化新 link）。

## 2. 测试证据

新增 `test/drivers/claude-resume.test.mjs`（4/4 PASS）：

1. 跨进程 restore：新 facade、同一 nativeSessionId、历史 assistant/turn 事件保留、首个恢复 turn 传入 `options.resume` 且无 `options.sessionId`、绑定 version:1 保留；
2. P2 switched 绑定跨恢复保留（model + reasoningEffort high），下一 turn 使用 `resume` + 绑定模型/effort；
3. 缺失持久化 binding / 非法 version:999：`DRIVER_RESUME_FAILED`，无 Agent/SDK query，link 不被替换；
4. `createFromData(mode:'restore')` 从持久化 SessionData 恢复并在下一 turn 使用 native resume。

回归：Claude + Facade 专项 **113/113 PASS**；全量 `node --test` **261/261 PASS**（0 fail / 0 skipped / 0 cancelled）。

## 3. 边界与限制

- 真实官方 SDK 的 native session resume 在本进程多 turn 路径已由 P4 本地 mock 验证；**真实 OS 进程重启 + Claude Code 原生 session 文件**的跨进程验证仍标记 UNVERIFIED（本轮未执行真实付费调用；DSH 持久化/link/binding/恢复逻辑由真实 DSH Host + fake SDK 覆盖）。
- 不实现 Claude 原生 session import/list/delete/fork（能力仍 false/unsupported）。
- 不修改 OpenCode/Native 驱动；其跨进程恢复状态保持不变。

## 4. 本地提交

- `4548dc5 feat(claude): implement M4-L2.3 cross-process native session resume`
- `443bf20 test(claude): cover M4-L2.3 cross-process resume, binding preservation and fail-closed restore`
- 文档：本报告提交（未 push）
