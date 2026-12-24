# M3-B1 · External Agent Facade + OpenCode Driver

> **结论：M3-B1 完成。** 在 M3-B0 确定的 `opencode serve` v2 API + SSE、每 DSH Session 一个私有 Runtime 的架构上，实现了通用 `ExternalAgentFacade` 与 `OpenCode Driver`，在真实 DSH 0.3.0-rc.5 宿主 + 真实 OpenCode 2.6.7 进程中验证了：DSH 创建 Agent → 私有 Server 启动 → 模型配置经 M2 Model Binding 统一下发 → DSH 发送消息 → SSE 流式事件 → DSH 原生 Session 日志投影 → 状态收敛 → 独立销毁；官方 DSH AgentLoop **没有**发起第二次模型请求。
> 日期：2026-12-24；环境：Windows / DSH 自带 Node v24.22.3 / DSH 0.3.0-rc.5 / OpenCode v2.6.7；测试日志：`dsh-agent-runtime-dock/experiments/logs/m3b1-full-tests.log`、`run-m3b1-*.txt`；真实 DSH Profile 实验：`experiments/m3-b1/logs/m3b1-report.txt`（**12/12**）。

---

## 1. 交付模块（五个模块独立分层）

| 模块 | 路径 | 职责 |
|---|---|---|
| `opencode-api-client` | `src/drivers/opencode/api-client.mjs` | v2 HTTP API + Basic 认证（`opencode:<server password>`）、错误脱敏、超时、SSE 打开 |
| `opencode-event-stream` | `src/drivers/opencode/event-stream.mjs` | SSE 帧解析、心跳、事件 ID 去重、缓冲上限、显式 `connected/disconnected/closing/closed` 状态 |
| `opencode-event-adapter` | `src/drivers/opencode/event-adapter.mjs` | **三层映射**：Native Event → Canonical Event（`normalizeCanonicalEvent`）→ DSH Projection（仅写 DSH 0.3 已知事件与 ignorable `plugin:` 记录） |
| `opencode-driver` | `src/drivers/opencode/driver.mjs` + `capabilities.mjs` + `errors.mjs` + `index.mjs` | Runtime Context（每 Session 独占 PID/URL/密码/临时目录/SSE/原生 Session ID）、M2 模型绑定启动链、原生 Session 创建、发送/轮询、销毁、诚实能力声明 |
| `external-agent-facade` | `src/runtime/external-agent-facade.mjs` | 通用 DSH `Agent` 契约实现（顺序发布 Session/Agent、scope、status、inbox/model 拒绝、quiescent teardown），后续 Claude/Pi 可复用 |

插件入口 `src/plugin.mjs` 默认注册 OpenCode Driver（id=`opencode`，`runtimeId=opencode`），Native Driver 仍为默认 Driver；`package.json` 新增 `./drivers/opencode` 与 `./runtime/external-agent-facade` 导出。

### 1.1 真实 DSH Agent 契约核对（实现前先查证）

依据 `@deepseek-ai/dsh-agent` 0.3.0-rc.5 源码（`src/runtime-types.ts`、`src/index.ts`、`src/dispatch.ts`）：
- `Agent` 必须实现 `id`、`options`、`session`、`model`、`inbox`、`status`、`ctx`、`cancel`、`whenIdle`、`runMaintenance`、`send`、`followup`、`steer`、`inject`；使用 `agentEvents(loopCtx, agent)` 分发 `agent/status`、`agent/assistant-stream`、`agent/error` 等 agent-scoped 事件。
- 顺序发布与 M1 `AgentLoop.initializeAgent` 一致：`sessionData.create` → `sessions.prepare` + `SessionPreparation` → `createScope(loopCtx, facade)` → `sessions.enter` + `sessions.announce` → `setup` → `agents.enter` + `agents.announce`；teardown 逆序且 memoized。
- DSH 0.3 会话日志只允许 `KNOWN_SESSION_EVENT_TYPES`（见 `dsh-session/src/known-event-types.ts`）；非法类型只能通过 `appendPluginRecord` 写 `plugin:` 且 `ignorable:true`。因此本阶段由 Projection 把 OpenCode 事件投影为 `turn/start`、`user/message`、`step/start`、`assistant/message`（含 `surfaceOp:'append'` 与 `stream`）、`step/end`、`turn/end`，未知/原生工具/生命周期事件写入 `plugin:agent-driver/opencode-{raw,tool,lifecycle}`。
- `assistant/message` 使用 `createAssistantMessage` + `AssistantStreamAccumulator` / `BlockAssembler` 与 `agent/assistant-stream` start/chunk/end 帧，保证 DSH UI 既有投影可直接消费。

---

## 2. 关键技术决策与实机约束

1. **DSH AgentLoop 不参与外部会话**：ExternalAgentFacade 由 Dock 的 `ctx.agents.setFactory(dock)` 路由创建，不调用捕获的官方 factory；测试中 `host.llmCalls.length === 0` 断言覆盖正常、失败与并发场景。
2. **模型配置唯一来源**：Driver 调 `manager.resolveModelForSession` → `manager.prepareLaunch`（内含 `detectRuntime`、`checkCompatibility`、`adapterVerified` 版本门禁、凭证仅注入 env）→ 启动 `opencode serve`。原生 Session 的 `model` 使用 `spec.generatedConfig.model`（`dsh-<provider>/<model>`），避免 OpenCode 报 `Model unavailable`。
3. **每 Session 独立 Runtime Context**：`OpenCodeRuntimeContext` 持有 spec、child、port、内存密码、ApiClient、EventStream、nativeSessionId、modelBinding、adapter、projection、disposeResolve；`DriverSessionLink.extra` 记录 `driverId/runtimeId/dshSessionId/nativeSessionId/serverPid/port/tempDir/modelBinding`，不含任何密钥或 server 密码；密码仅随 `OpenCodeApiClient` 存活于内存。
4. **完成信号**：M3-B0 发现 `session.idle` 不发出，因此以 canonical `turn.completed`（由 `session.execution.succeeded/failed/interrupted` 映射）与 `agent.error` 唤醒等待中的 turn；`_failPending` 与 `disposeResolve` 保证进程退出/销毁不悬挂。
5. **SSE 生命周期**：`OpenCodeEventStream` 独立管理连接、去重、EOF/异常 → `disconnected`，`onStatus` 通知 Driver 使 pending turn 立刻失败并 emit `agent/error`；`dispose()` 先停止 SSE，再杀进程树并等待 `close`，最后重试清理临时目录（Windows SQLite 文件句柄可能短暂残留）。
6. **诚实能力声明**：`manifest.compatLevel='L1'`，`tools.hostBridge='none'`、`permissions.*=false`、`input.images/attachments=false`、`lifecycle.{interrupt,steer,followupQueue,maintenance}=false`、`native.*=false`；调用 `steer/inject/runMaintenance/model.select` 或非文本输入均抛 `DriverCapabilityUnsupportedError`。
7. **真实 DSH Profile 的模块解析桥接**：`src/dsh-packages.mjs`。实机发现 DSH 的插件加载器仅向外部 Profile 插件暴露 `@deepseek-ai/dsh-agent-loop`、`dsh-llm`、`dsh-session-store` 等少量 bare specifier，而 `dsh-agent`/`dsh-scope` 不在其中；桥接模块在 bare import 失败时以 `import.meta.resolve('@deepseek-ai/dsh-agent-loop')` 为锚点按同级路径加载 `dsh-agent`/`dsh-scope` 的 asar 内 lib/index.js，保证与宿主使用**同一模块实例**（scope 符号一致）。该问题由真实 Profile 回归发现并修复，M1/M2/M3-A/M3-B0 回归全绿。
8. **明确延迟（按任务边界）**：跨进程原生 Session 恢复与完整一致性校验 → M3-C；Host Tool Bridge → M3-B3；完整审批/提问桥接与 steer/interrupt 统一语义 → M3-B2/B3。跨进程 `resume` / `createFromData(restore)` 抛 `DRIVER_RESUME_FAILED`（保留 Link）；同进程 live reattach 可用。

---

## 3. 验收标准对照

### A. Driver 基础能力

| 标准 | 结果 | 证据 |
|---|---|---|
| Native Driver 完全回归通过 | **通过** | `test/conformance/l1/l1-native.test.mjs`（更新 driver 列表含 `opencode`）、M1-A/M1-D 回归 |
| OpenCode Driver 可注册 | **通过** | `dock.getDriver('opencode')`，`validateDriverManifest` 0 issues，`compatLevel='L1'` |
| 通过 Dock 创建 OpenCode Agent | **通过** | `dock.selectDriver(sessionId,'opencode')` → `host.ctx.agents.create` → `handle.driverId='opencode'` |
| 每 Session 独立 Server | **通过** | 3 个并发 Session 的 `serverPid`/`port`/`tempDir`/`nativeSessionId` 均唯一 |
| 原生 Session 创建成功 | **通过** | `nativeSessionId` 匹配 `^ses_`，Link 与 `plugin:agent-driver/session-link` 一致 |
| 模型配置正确下发 | **通过** | mock 捕获 `model='ping'`、`x-api-key` 等于 DSH 注入假凭证、`promptSnippet` 含 DSH 文本；`manager.getLogs` 无密钥 |
| 启动失败完整清理、不回退 Native | **通过** | `OPENCODE_START_FAILED`、无 agent 注册、`launcher.tempDirs.size===0`、`llmCalls===0` |

### B. Agent Facade

| 标准 | 结果 | 证据 |
|---|---|---|
| `send()`/`followup()` 触发 OpenCode | **通过** | `agent.followup(host.userMessage(...))` → mock 收到请求 |
| SSE 持续接收事件 | **通过** | `session.text.delta` 等经 `OpenCodeEventAdapter` 转换为 canonical + DSH 投影 |
| 文本增量正确传递 | **通过** | `agent/assistant-stream` start/chunk/end 帧；`assistant/message` 文本 `M3B1_DSH_OK` |
| 执行成功正确结束 | **通过** | `status` 序列 `['running','idle']`、`turn/end {kind:'completed'}`、`whenIdle()` 收敛 |
| 执行失败正确报告 | **通过** | mock 400 → `agent/error` + `turn/end {kind:'error'}`、`status` 回到 `idle`、不悬挂 |
| Agent 状态与 Session 一致 | **通过** | `host.ctx.agents.get(id)`、`host.ctx.sessions.get(id)`、`agent/disposed` 事件对应 |
| 未支持能力明确拒绝 | **通过** | `steer/inject/runMaintenance/model.select` 与非文本输入抛 `DriverCapabilityUnsupportedError` |

### C. 生命周期与隔离

| 标准 | 结果 | 证据 |
|---|---|---|
| 两 Session 同时执行不串流 | **通过** | 并发 A/B 各自仅 1 条 `assistant/message`、文本正确 |
| 模型配置不串扰 | **通过** | 3 个独立 Server/DB/配置/凭证 env；`manager.resolveModelForSession` 按 Session 绑定 |
| 一个 Runtime 销毁不影响另一个 | **通过** | 销毁 A 后 B 仍存在且 `idle`，可继续工作 |
| SSE 断开可识别 | **通过** | 外部 `taskkill` 杀 Server → `sseStatus==='disconnected'` → 后续 followup 报 `agent/error` 且收敛 |
| OpenCode 异常退出可识别 | **通过** | 启动阶段 `exit` 拒绝 startup promise；运行中退出通过 `exitedPromise` + SSE 断开识别 |
| `dispose()` 关闭连接/杀进程/清目录 | **通过** | tempDir 不存在、`tasklist` 无残留 PID、`activeSessions===0`、`agent/disposed` 发出 |
| 不影响 Native Driver | **通过** | 外部会话后创建的默认 Session 仍走 `native`，返回 `pong` |

---

## 4. 测试与回归数字

| 验证 | 结果 | 日志 |
|---|---|---|
| 完整自动化测试（M1 50 + M2 21 + M3-A 2 + M3-B1 6） | **79 pass / 0 fail** | `experiments/logs/m3b1-full-tests.log` |
| M3-B1 实机单测 + 集成测试（真实 DSH Host + 真实 OpenCode 2.6.7 + 本地 mock） | **6/6** | `run-m3b1-driver.txt`、`run-m3b1-lifecycle.txt` |
| M3-B1 真实 DSH CLI Profile 端到端验证（Model Binding + 私有 serve + SSE + 投影 + 销毁） | **12/12** | `experiments/m3-b1/logs/m3b1-report.{txt,json}`、`probe-real.json` |
| 回归：M1-A 140/140、M2 14/14、M2 Profile 17/17、M1-D 26/26、M3-A 59/59、M3-B0 38/38 | **全部 PASS** | `experiments/logs/run-m3b1-*.txt` |

测试代码：`experiments/m3-b1/run.mjs` + `fixtures/m3b1-opencode-probe/`、`test/drivers/opencode-event-adapter.test.mjs`、`test/drivers/external-agent-facade.test.mjs`、`test/drivers/opencode-driver.test.mjs`、`test/drivers/opencode-lifecycle.test.mjs`；共享 mock：`test-support/opencode.mjs`。所有测试使用本地 Anthropic-compatible mock 与假凭证，未触碰生产 `~/.dsh/profiles/desktop`，未使用真实 API Key。

## 5. 仍未验证 / 下一步

1. **M3-B2**：steer / inject / interrupt 统一语义、审批与提问桥接的模型主动触发路径、Control Bridge。
2. **M3-B3**：Host Tool Bridge（client-mcp WebSocket 与本地 HTTP MCP 选型）、工具快照/revision、`ctx.tools.execute` 结果规格化与取消传播；当前 `capabilities.tools.hostBridge='none'`。
3. **M3-C**：跨进程 Session 恢复与完整 Link 一致性校验；当前 `resume`/`createFromData(restore)` 明确抛 `DRIVER_RESUME_FAILED`。
4. **真实 DeepSeek 长会话冒烟**：M3-B1 使用本地 mock 验证完整闭环；建议在 M3-B2 前以真实 DeepSeek 在独立 Profile 中持续运行观察长连接与异常退出。
5. **DSH 原生设置页与 Session 级 Runtime 选择 UI**：按既定计划延后。