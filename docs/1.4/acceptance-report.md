# 1.4.0 验收报告（最终）

> **版本**：`dsh-agent-runtime-dock@1.4.0`（工作区版本号已更新；**发布状态以 §6 为准**）
> **日期**：2026-12-26
> **状态**：实现、Spike、文档同步完成；全量回归最终数字、`npm pack --dry-run`、发布结果由 lead 最终确认并回填本报告。
> **设计 / 计划**：[`docs/11-1.4-optimization-design.md`](../11-1.4-optimization-design.md) · [`docs/1.4/execution-plan.md`](./execution-plan.md)
> **配套标准**：[`docs/10-standard-agent-driver-interface.md`](../10-standard-agent-driver-interface.md) · [`docs/protocol/agent-driver-interface.md`](../protocol/agent-driver-interface.md) · [`docs/protocol/agent-event-mapping.md`](../protocol/agent-event-mapping.md)
> **基线**：HEAD `bc56387`（1.4 设计评审与执行计划之后）；1.4 前全量测试基线 **356 / 356 pass, 0 skip**（约 65s）。

---

## 1. 总结论

1.4 的 11 个优化项（O1–O11）均已实现或完成文档/测试收尾；向后兼容（已有 1.2/1.3 会话记录、Link、Binding 可读），不修改官方 DSH 包，不新增运行时依赖，不触发真实付费 Provider 调用（真实 Provider smoke 仍为 **BLOCKED**）。

| 项 | 内容 | 状态 | 负责人（任务） |
|---|---|---|---|
| O1 | 恢复语义收紧：只认最近成功 Binding；同进程可重试、跨进程不重放未提交/失败选择 | 已实现并验证 | model-core（task-2） |
| O2 | Binding-first 恢复：当前 DSH 默认配置不可用/变化不阻断；仅同身份 `secretRef` 刷新；`credentialRefresh` 诊断 | 已实现并验证 | model-core（task-2） |
| O3 | `ExternalAgentFacade` 官方契约：持久 inbox、输入路由、cancel/`keepInbox`、`runMaintenance`、live `options` | 已实现并验证 | facade-inbox（task-3） |
| O4 | 共享模型切换协调器 `model-switch.mjs`，Claude/OpenCode 创建预检与切换统一事务 | 已实现并验证 | model-core（task-2） |
| O5 | OpenCode 多模型复用：同路由且目录预置时宿主内切换，不重建/不复制 SQLite；否则回退重建 | 已实现并验证（`opencode-model-reuse.test.mjs` 5/5；最终全量由 lead 复核） | opencode-spikes → opencode-integration（task-4/5） |
| O6 | OpenCode `reasoningEffort` → variant（`low/high/max`）；`models.effort: true` | Spike GO + 已实现并验证 | opencode-spikes + selection-fix/model-core + opencode-integration |
| O7 | 显式 Binding 刷新 API `manager.refreshSessionModelBinding`（无 UI/HTTP 入口）；默认恢复冻结 | 已实现并验证 | model-core（task-2） |
| O8 | 临时/状态目录 GC：所有权标记 + TTL + owner 存活；受控清理；插件启动接线 | 已实现并验证 | opencode-spikes（task-4） |
| O9 | OpenCode `callIdCorrelation` 原生范围置 `true`，推导 **L2**；Host Tool `ocCallId` 限制保留 | Spike GO（限定）+ 已实现并验证 | opencode-spikes + opencode-integration（task-4/5） |
| O10 | 文档同步（docs/10、protocol 两份、README、CHANGELOG）与验收报告 | 已完成（本报告 + 文档 diff） | docs-release（task-6） |
| O11 | 新会话选择驱动修复：pi-ai per-model endpoint、`opencode-go`/协议适配、兼容 effort、UI 可操作提示 | 已实现并验证 | selection-fix（task-1） |

**全量测试**（`node --test`，包目录 `dsh-agent-runtime-dock`）：

> **最新全量报告（opencode-integration，O5/O9 并入后，2026-12-26）**：**420 tests / 420 pass / 0 fail / 0 skip**，37.05s。
> **lead 独立复跑（2026-12-26）**：**420 tests / 420 pass / 0 fail / 0 skip**，36.78s。
> **lead 最终复跑（2026-12-26，全部实现与文档完成、含 lead 的 `lifecycle.inject` 能力声明修正后）**：**420 tests / 420 pass / 0 fail / 0 skip**，耗时 **36.82s**（Node 24.22.3；本机真实 DSH 包/OpenCode 环境齐全，无 skip）。
> 中间记录：O1–O4/O6–O8/O11 稳定后 lead 记录 **412 / 412 pass**；O5/O9 收尾新增 `opencode-model-reuse.test.mjs`（5 个 dshTest）等后为上述 420。

**发布检查**（docs-release 预检，2026-12-26，O5 代码落地后）：

- `npm pack --dry-run --json` exit 0：`dsh-agent-runtime-dock@1.4.0`，**76 files**，`size` 230128 bytes / `unpackedSize` 965579 bytes，`filename` `dsh-agent-runtime-dock-1.4.0.tgz`（`--dry-run` 未生成实际 tgz）；文件列表包含 `src/management/model-switch.mjs`、`state-gc.mjs`、`src/runtime/durable-inbox.mjs`、`client.js`、`ui/`、README；不含 `test/`、`experiments/`、`package-lock.json`、`.tgz` 或密钥。
- 版本号已同步：`package.json` **1.4.0**、`package-lock.json` 顶层与 `packages[""].version` **1.4.0**、`docs/CHANGELOG.md` 新增 `## 1.4.0 — 2026-12-26`（保留 1.3.0）。
- **lead 最终确认（2026-12-26）**：复跑 `npm pack --dry-run --json` exit 0；`dsh-agent-runtime-dock@1.4.0`，**76 files**，`size` **230247** bytes / `unpackedSize` **966024** bytes，`shasum` `c81d5fd7b53e7160fc92c22ef6c6ec25e35c3b86`；新增模块 `src/management/model-switch.mjs`、`state-gc.mjs`、`src/runtime/durable-inbox.mjs` 均在包内；无 `test/`、`experiments/`、`package-lock.json`、`.tgz`、tmpdir 或密钥。实际 `npm pack` 生成的 `dsh-agent-runtime-dock-1.4.0.tgz` 作为 GitHub Release 资产上传（见 §6）。

**发布状态（2026-12-26 最终）**：1.4.0 已 commit（`cbcc17f`）/ push `main` / annotated tag `v1.4.0` / GitHub Release [`v1.4.0`](https://github.com/our16/dsh-agent-runtime-dock/releases/tag/v1.4.0)（附 `dsh-agent-runtime-dock-1.4.0.tgz`，sha256 `86f8eaeb…aefd188`）；**npm publish 已成功**——使用用户 User 作用域 `NPM_TOKEN`（临时 userconfig 注入，未写入仓库/日志，已删除）发布 `dsh-agent-runtime-dock@1.4.0` 到 npmjs；registry 验证 `latest = 1.4.0`，`dist.integrity` 与本地 pack 一致（`sha512-WubPbdyHlO29…WZNNQv+ykbjXw==`，shasum `c81d5fd7b53e7160fc92c22ef6c6ec25e35c3b86`）。1.3.0 仍未发布。详见 §6。

---

## 2. 各项交付摘要

### 2.1 O11 新会话选择驱动 + 失败提示（task-1）

- **pi-ai per-model endpoint**：`src/dsh-packages.mjs` 新增 `hostNodeModulesRoots()` / `importPiAiModels()`，best-effort 读取已安装 `@earendil-works/pi-ai` catalog 的 `MODELS[provider][model].baseUrl` 与 `.api`（失败优雅降级为 `undefined`）；`src/management/model-resolver.mjs` 仅在既有来源（profile/defaultBaseURL/baseURLEnv/known defaults）没有 endpoint 时使用 catalog `baseUrl`，并将 `protocol`（catalog `api`）与 `reasoningEfforts` 写入非敏感 `metadata`；catalog 读取支持注入式 fake（测试不依赖真实 Provider）。
- **OpenCode adapter**：`src/management/model-adapters.mjs` 支持 `opencode-go`；按 `metadata.protocol`（`anthropic-messages` / `openai-completions`）或 endpoint `/anthropic` 路径选择 provider package；`reasoningEffort` 映射为 model variants（见 O6）。
- **UI 错误提示**：`src/management/ui-api.mjs` 新增 `buildUiApiErrorHint(error)`，依据稳定 code/causeCode/reasons 生成可操作中文 `hint`，错误响应同时提供 `error.hint` 与 `details.hint`（不含 secret）；覆盖 `MODEL_INCOMPATIBLE`（协议/endpoint/参数）、`MODEL_SECRET_UNAVAILABLE`、`MODEL_CONFIG_UNAVAILABLE`、`DRIVER_SWITCH_FORBIDDEN`、`MODEL_SWITCH_FORBIDDEN` 等。`client.js` 的 Settings 与 `SessionDriverChip` 在失败时渲染可见、可关闭的 `role="alert"` `ErrorTip`（不再只有 `title` 里的 `⚠`），并保留原有错误信息与确认/重试能力。
- **行为验证**：隔离 DSH host 中 DSH 当前模型为 `opencode-go/deepseek-v4.1-flash@high`（pi-ai per-model endpoint + reasoningEffort）时，空白会话经 UI API 选择 OpenCode 成功并完成一次 mock turn（`reasoning_effort=high` 进入 mock 请求）；选 Claude 时对 OpenAI 协议模型 fail-closed、返回可读 hint 并回滚为可发送的 native 会话；不静默改模型。
- **测试**：`test/drivers/opencode-piai-e2e.test.mjs`（2 E2E：OpenCode 成功 + Claude 失败回滚/hint）、`test/management/model.test.mjs`（catalog endpoint/protocol/effort 与 adapter）、`test/management/ui-api.test.mjs`（hint 生成/响应）、`test/management/console-ui.test.mjs`（tip 渲染/关闭/不泄露 secret）。
- **修改文件**：`src/dsh-packages.mjs`、`src/management/model-resolver.mjs`、`src/management/model-adapters.mjs`、`src/management/ui-api.mjs`、`client.js` 及上述测试。

### 2.2 O1 / O2 / O4 / O7 恢复语义、Binding-first 与共享切换事务（task-2）

- **O1 恢复语义**：`src/drivers/claude/model-selection.mjs`、`src/drivers/opencode/model-selection.mjs` 的 `current()` 改为“本进程 live selection → 最新成功 Binding 的 `initialSelection`”；恢复不读历史 `model/selection`；同进程 `select` 后 live selection 保留，失败可在下一 turn 重试；no-op 边界按设计 §4.1（同 live/初始 Binding 相同 no-op；新进程再次选择历史未提交值形成新意图）；`select` 写入失败不改变内存状态；`ignoredPendingSelection` 只读诊断在 `runtime.snapshot()` 暴露（Claude `session.mjs` / OpenCode `driver.mjs`）；Driver 内部 `adoptBindingSelection` 用于 O7。
- **O2 Binding-first**：`src/management/model-binding.mjs` 的 `resolveForSession` 在 `mode:'resume'` 且已有 Binding 时以 `existing.model` 为基准；`resolveCurrent` best-effort（失败不阻断，`allowSwitch:false`）；仅当 `sameModelIdentity`（provider/model/endpoint/`source.configId`）且 `secretRef` 非空不同才刷新凭证引用；兼容性用 Binding 模型 + `credentialStatus(secretRef)`；返回 `credentialRefresh: 'refreshed'|'skipped'|'unavailable'`、`credentialRefreshed`、`switched`；失败仍 `MODEL_INCOMPATIBLE` / `MODEL_SECRET_UNAVAILABLE`。
- **O4 共享协调器**：新增 `src/management/model-switch.mjs`（`normalizeModelSwitchSelection`、`modelSelectionFromBinding`、`previewModelSwitch`、`resolveModelSwitchCredential`、`commitModelSwitch`、`summarizeModelBinding`、`modelConfigFingerprint`）；`src/drivers/claude/model-binding.mjs` 与 `src/drivers/opencode/driver.mjs` 的创建预检/切换委托它；Driver 级错误码保持并在 `details.causeCode` 保留 `MODEL_*`；`src/management/manager.mjs` 的 `switchModel` / 新增刷新逻辑复用相同校验。
- **O7 显式刷新**：`src/management/manager.mjs` 新增 `refreshSessionModelBinding({ sessionId, runtimeId, driverId, selection? })`：校验 runtime/driver 一致、仅同 provider/model（不同 → `MODEL_SWITCH_FORBIDDEN`），`previewModelSwitch` + `resolveModelSwitchCredential` 成功后写 `bindingMode:'switched'` + `refreshReason:'explicit-config-refresh'`（保留 `createdAt`），更新 endpoint/参数/`source`/`secretRef` 引用；失败不改旧 Binding。Claude `createModelLaunch()` 比较最新 Binding（配置指纹 + `secretRef`），无 pending 不同选择时采纳并用于该 turn；OpenCode `prepareTurn()` 检测配置指纹变化后以已提交 Binding 走 `_switchModel`：满足 O5 复用条件时在当前宿主切换/仅更新 Binding 与 Link 摘要（同有效配置仅 revision 变化时复用，不重建宿主），否则重建宿主且不二次提交。**当前无 UI/HTTP 入口**，默认创建/恢复不调用刷新。
- **测试**：`test/management/model-switch.test.mjs`（9 tests：preview/credential/commit/summary/fingerprint/O7 refresh/失败注入/create 不读旧 Binding）、`test/drivers/model-selection-controller.test.mjs`（两 Driver 控制器语义）、`test/drivers/claude-model-recovery.test.mjs`（O1/O2/O4 失败注入/O7）、`test/drivers/opencode-model-recovery.test.mjs`（O1/O2/O4/O6/O7）、`test/management/model.test.mjs` 增量。
- **修改文件**：`src/management/model-switch.mjs`（新）、`model-binding.mjs`、`manager.mjs`、`src/drivers/claude/{driver,session,model-selection,model-binding}.mjs`、`src/drivers/opencode/{driver,model-selection}.mjs` 及对应测试。

### 2.3 O3 ExternalAgentFacade 官方契约（task-3）

- **实现文件**：`src/runtime/external-agent-facade.mjs`（阶段机/输入路由/cancel/whenIdle/runMaintenance/live options/dispose）、`src/runtime/durable-inbox.mjs`（新增：移植 DSH 0.3.0-rc.5 `@deepseek-ai/dsh-agent-loop/src/inbox.ts` 的 fold + `ReactLoopInbox` 语义并注明来源）；`src/drivers/claude/capabilities.mjs`、`src/drivers/opencode/capabilities.mjs` 仅将 `lifecycle.maintenance` 从 `false` 改为 `true`（`capability-matrix.mjs` 由 manifest 推导，无需改）。
- **inbox 持久化/投影**：facade 自己从 `session.snapshotEvents()` 增量 fold `agent/inbox/spliced`（等价官方 `inboxProjectionDefinition`；累加 `queues` + `claim.pending/interrupted`），不依赖私有 projection handle；只写已知 `agent/inbox/spliced`，不新增持久事件类型。事件形状 `{ target:'next-turn'|'next-step', start, removedCount?, inserted: UserMessage[], outcome?:'canceled' }`；`nextTurn/nextStep` 为 frozen 只读快照；与宿主已注册的官方 `inbox` 投影一致（测试断言 `sessionProjections.getProjections(session,['inbox'])` 队列一致且 `meta.inbox.error=false`）。
- **命令/事件**：`clear`（先 `next-step` 后 `next-turn`）、`append`、`prepend`、`replace`、`remove`、`splice`；命令层按标准数组语义归一化；重复 id 抛 `INBOX_MESSAGE_DUPLICATE` 且不写日志；持久日志非法/越界 splice 在 fold 抛错；每次插入逐消息 `agent/inbox/inserted`，删除/替换/clear/cancel 逐消息 `agent/inbox/discarded`，消费 `agent/inbox/claimed {message, turn}`；turn = 此前 `turn/start` 数 + 1。
- **输入路由/取消**：`followup`=next-turn+wake；`steer`=next-step+wake（running 经 `runtime.steer`，idle 经 `runtime.send` 开 turn）；`inject`=next-step 不唤醒；`next-turn + false` 仅入队；非法 target/wakeup 抛 `DriverCapabilityUnsupportedError`；无 `runtime.steer`/`runtime.inject` 时显式拒绝（`details.capability='lifecycle.steer'|'lifecycle.inject'`）；next-step 交付等待 `snapshot().activeTurnId===turn`（Claude 还要求 `queryActive!==false`），最多 10s；取消后提交的唤醒输入改路由到 `next-turn` 并在收敛后开新 turn；cancel 队列写入失败仍 abort 并抛出原错误。
- **cancel/idle 语义**：`cancel()` 默认按官方顺序清空 next-step → next-turn 并 emit discarded；`keepInbox:true` 保留；**idle 时仍默认清空 pending inbox（rc.5 官方语义），但不 abort、不武装后续活动**（no-op 仅针对 abort/未来活动）；活跃时第一个 cause 生效；maintenance 只 abort 维护 signal；disposed cause 走 dispose。
- **runMaintenance**：仅 phase===idle 且未 disposed 时同步认领；running/maintenance/disposed 同步抛 `AgentBusyError`（`code:'AGENT_BUSY'`）；任务 signal 可由 cancel/dispose abort；期间公开 status 保持 `idle`；新唤醒输入留在 inbox 并 latch，任务结束后若 pending 则进入 turn；结果/拒绝原样保留；cancel 对当前维护生效一次且不武装后续。
- **live options**：`facade.options` 为稳定身份的只读 Proxy，每次读取重算 provider/model/reasoningEffort/maxTokens；provider/model/effort 优先 `model.current()`，否则创建时 `agentOptions`（选中选择省略 effort 不回退旧 effort）；`maxTokens` 优先当前有效 Binding 参数（Claude `ctx.modelConfig` / OpenCode `ctx.modelBinding`），否则创建时选项；不泄露 secret；历史会话不跟随 DSH 默认模型。
- **生命周期**：rc.5 无 `wake()`，facade 不定义/不伪造；`dispose()` 幂等并 abort 活动/维护、等待 `whenIdle`、清理内存状态；scope/SessionData 仍由 `createExternalAgentHandle` teardown 释放；`emitStatus()` 仅为旧 fake 保留 deprecated no-op。
- **已知限制**：steer/inject 的投递模式是进程内元数据；重启后恢复的 parked next-step 项在非自身 primary 的 turn 中默认按 inject 交付；next-step 就绪判断依赖 `runtime.snapshot()` 的 `activeTurnId`/`queryActive`（无 snapshot 的 fake 视为就绪）。
- **测试**：`test/drivers/external-agent-facade-contract.test.mjs`（T-F2/T-F3/T-F4 + capabilities）、`external-agent-facade-inbox.test.mjs`（T-F1 命令/事件/投影一致/持久化/中断 claim）、`external-agent-facade-opencode-routing.test.mjs`、更新 `external-agent-facade.test.mjs`、Claude/OpenCode driver 旧 runMaintenance 断言。

### 2.4 O5 OpenCode 多模型复用（task-5）

- **Spike 前提**：`docs/1.4/spikes/opencode-multi-model.md` — **GO**（12/12；单宿主预置 model-a/model-b，`hostCreations=1`、`sqliteCopies=0`；5 次 warm-up 中位总耗时约 303ms vs 重建基线 735ms，非 CI 阈值）。
- **adapter**：`src/management/model-adapters.mjs` 的 `ensureConfig` / `buildSdkConfig` 支持可选 `modelCatalog`（仅同 provider/endpoint/secretRef/package 的模型条目；生成 `models[modelId]` 含 variants/limit；返回 `catalog` / `catalogModelIds`，不含 secret；默认不传时行为不变）。
- **driver 目录来源**：`src/drivers/opencode/driver.mjs` 在创建宿主时 best-effort 通过 DSH `llm.listModels(providerId)`（带 1.5s 超时、最多 64 个候选）取同 provider 模型，逐个经 `resolver.resolveCurrent` 解析并只保留同 provider/endpoint/`secretRef`/协议（`metadata.protocol`）的模型；解析失败/列表不可用则目录仅当前模型（自动回退重建）。目录保存在内存 `ctx.hostCatalog`（providerKey/endpoint/secretRef/protocol/package/models 的 variant allowlist 与 limit、`secretFingerprint` 为 secret 的 sha256，不保存明文 secret、不落盘）。
- **复用路径**：`openCodeHostReuse` 要求 providerId、endpoint、`secretRef`、protocol 相同，secret 指纹一致，目标 modelId 在 host 目录，目标 variant 在该模型 variant allowlist 中，且 `contextWindow`/`maxTokens` limit 与预置时一致；满足则 `_switchModelInPlace`：`client.switchModel(nativeSessionId, { providerID, id, variant? })` → `commitModelSwitch` 写 Binding → 更新 `ctx.modelBinding`/投影 provider/model/Link `extra.modelBinding` 摘要；不新建宿主、不建临时目录、不复制 SQLite。
- **失败回滚**：复用提交失败时 best-effort 用旧 `nativeModel` 回滚原生会话模型，抛 `OPENCODE_MODEL_BINDING_FAILED`（`details.causeCode` 保留 `MODEL_*`），旧 Binding/host 保持可用；原生 `switchModel` 失败映射 `MODEL_SWITCH_NATIVE_FAILED`。
- **回退重建**：任一路由/凭证/协议/模型/variant/limit 不匹配 → 走既有 `_switchModel` 重建路径（克隆 SQLite → 新宿主 → 校验会话 → `switchModel` → 流/桥 → 提交 → swap）。重建后的宿主同样建立新 `hostCatalog`，之后可复用。
- **诊断**：`runtime.snapshot().hostCatalog` 暴露非敏感摘要（providerId/providerKey/endpoint/secretRef/protocol/package/catalogModelIds/variantIds/models 的 modelId/variantIds/limit；不含 secret 值或 secretFingerprint）；Link 仅保留既有安全 `modelBinding` 摘要。
- **测试**：新增 `test/drivers/opencode-model-reuse.test.mjs`（5 个 dshTest，docs-release 复跑 5/5 pass）：同 provider 目录内复用（单宿主、model+reasoning_effort 正确、历史保留）、未预置模型回退重建且重建后可复用、跨 provider/endpoint/secretRef 强制重建、复用提交失败回滚原生模型并保留旧 host 可用、O5/O7 同有效配置刷新复用并更新 binding/Link revision；`opencode-piai-e2e.test.mjs` 覆盖 OpenCode 端到端 mock turn。
- **边界**：跨 provider/endpoint/凭证/package 或目标未预置仍重建；真实上游多模型行为未做付费验证；复用仅在会话空闲/串行切换约束下发生（与既有 `_switchModel` 并发约束一致）；多会话并发切换未额外压测。
- **修改文件**：`src/management/model-adapters.mjs`、`src/drivers/opencode/driver.mjs`、`test/drivers/opencode-model-reuse.test.mjs`（新）等。

### 2.5 O6 OpenCode `reasoningEffort` / `variant`（task-4 Spike + 实现）

- **Spike 结论**：`docs/1.4/spikes/opencode-effort.md` — **GO（有条件）**，15/15：OpenCode 2.6.7 模型配置支持显式 `variants: [{ id, settings }]`；`sessions.switchModel`/`sessions.create` 接受 `model.variant`；`openai-compatible` 用 `settings.reasoningEffort` → 请求体 `reasoning_effort`，`anthropic-compatible` 用 `settings.effort` → 请求体 `output_config.effort`；`low/high/max` 实测通过。
- **关键约束**：`switchModel` 不校验 variant（非法值 prompt 时才 `provider.no-route`）；不带 variant 会重置为 `default`，因此恢复时必须带 variant 或在原生模型一致时跳过 `switchModel`；不支持值必须在 adapter/Driver 预检 fail-closed。
- **实现**：`src/management/model-adapters.mjs` 导出 `OPENCODE_REASONING_VARIANTS = ['low','high','max']`；`ensureConfig` 为模型写 `variants`（按 provider package 选择 `reasoningEffort` / `effort` settings key）；`checkCompatibility` 追加 `opencodeReasoningCompatibility`（非法值 `CHECK_REASONING_EFFORT`）；`capabilities.models.effort: true`。`src/drivers/opencode/driver.mjs` 的 `openCodeNativeModelFromConfig` 把 `selection.reasoningEffort ?? config.parameters.reasoningEffort ?? metadata.reasoningEffort` 写入 `nativeModel.variant`，create / `_switchModel` / `_switchModelInPlace` / restore 对齐时都带 variant；`sameNativeModel` 在原生已一致时跳过 `switchModel` 以保留 variant。
- **边界**：仅 `low/high/max` 已实测；`off/minimal/medium/xhigh` 或不在模型 `metadata.reasoningEfforts` 中的 effort fail-closed；真实上游 Provider 行为未做付费验证；Anthropic-compatible 仅验证 `output_config.effort` 进入请求体，未验证真实网关心智。
- **测试**：`test/drivers/opencode-model-recovery.test.mjs`（O6：create/switch/restore 的 model+variant 与请求 body）、`opencode-piai-e2e.test.mjs`（`reasoning_effort=high`）、`model.test.mjs`（adapter variants/兼容性/allowlist）。

### 2.6 O8 临时/状态目录 GC（task-4）

- **实现**：新增 `src/management/state-gc.mjs`（323 行）：`OWNERSHIP_MARKER_FILE='.dsh-runtime-dock-owner.json'`、`digestSessionId`（sha256 前 16 位，不写原始 id）、`writeOwnershipMarker`（plugin/pid/createdAt/sessionIdDigest）、`isProcessAliveDefault`（`process.kill(pid,0)`，EPERM 保守视为存活）、`removeWithRetry`（EBUSY/EPERM/EACCES/ENOTEMPTY/EMFILE 重试，默认 4 次/100ms）、`gcStaleTempDirs`、`gcStateRoot`、`runStartupGc`、`resolveStateDir`、`cleanupSessionState`。
- **启动 GC 规则**：temp 目录仅在带合法标记、超过 TTL（默认 1h）、owner 进程已退出且不在本次 launcher active temp 集合时删除；未标记/foreign/有效期/owner 存活/符号链接均保留。stateRoot 下 `*.tmp-<pid>` 仅当 mtime 超 TTL 且创建进程已退出时删；非空会话 state 目录在启动 GC 中绝不删除；空目录仅在 `isSessionReferenced` 明确返回 `false` 时删（引用查询失败保守视为引用）。
- **受控清理**：`cleanupSessionState({ stateRoot, sessionId, hasLiveHandle, dshSessionExists })` 仅在 DSH Session 不存在且无 live handle 时删除；两项谓词必须显式解析为 boolean/函数，未知/抛错 fail-closed；`resolveStateDir` 拒绝路径分隔符/`..`/空名/越界，`realPathInside` 校验真实路径在 stateRoot 内，拒绝符号链接；不自动接入 DSH 会话删除事件（当前为导出 API，供调用方显式使用）。
- **接线**：`src/management/runtime-launcher.mjs` 的 `createTempDir()` 写所有权标记（best-effort）；新增 `RuntimeLauncher.startupGc(options)` 合并 temp/state GC 并跳过自身 active temp；`src/plugin.mjs` 在注册 OpenCode Driver 后调用 `manager.launcher.startupGc({ tempRoot, stateRoot: openCodeStateRoot, isSessionReferenced })`（引用查询：`dock.liveHandles`、`ctx.agents.get`、`ctx.sessions.get`），由 `management.gc` 配置控制；`node:test`（`NODE_TEST_CONTEXT`）默认关闭，需隔离 `gc.tempRoot` 显式 `enabled:true`；异常被包含，不阻断插件启动。
- **边界**：不自动删除历史生产残留（如 `~/.dsh/agent-runtime-dock/opencode-sessions/*.tmp-*`、`%TEMP%\dsh-oc-*`；生产 `ui-config.json` 中 `diag-plugin-rebind-*` 测试残留）；按要求留待人工/后续授权清理。
- **测试**：`test/management/state-gc.test.mjs`（8 tests：标记、temp 清理条件、stateRoot、受控清理谓词/失败包含、路径穿越/符号链接、Windows 重试、`startupGc` 跳过 active、插件启动接线 skip-if-no-DSH）。

### 2.7 O9 OpenCode `callIdCorrelation` / L2（task-5）

- **Spike 结论**：`docs/1.4/spikes/opencode-callid.md` — **GO（限定范围）**，11/11：原生工具链路 `session.tool.input.started.id` / `session.tool.called/success/failed.id` / `permission.asked.source.id` 为同一 provider `tool_call.id`（如 `call_*`）；`assistantMessageID`/`source.messageID` 指向所属 assistant message；现有 `event-adapter.mjs` 的 `callId = data.id` 与 `approval-bridge.mjs` 的 `callId: raw.source?.id` 映射已正确。
- **实现**：`src/drivers/opencode/capabilities.mjs` 将 `permissions.callIdCorrelation` 改为 `true`（注释明确仅原生工具/原生审批），`models.effort: true`；`openCodeManifest` 的 `compatLevel` 由 `deriveCompatLevel` 自动变为 **L2**；未修改 `approval-bridge.mjs`/`event-adapter.mjs` 的既有正确映射，也未改 `host-tool-bridge.mjs` 的 `ocCallId:null` / `ocCallIdBinding:'unavailable'`。
- **Host Tool 限制**：MCP `tools/call` payload 只有 raw name/arguments/`_meta.progressToken`/`_meta.ai.opencode/sessionID`，无原生 callId；`dshCallId` 独立生成，禁止 name/FIFO 配对。`callIdCorrelation: true` 不表示 Host Tool 关联。
- **验证**：`test/drivers/opencode-approval.test.mjs` 新增 O9 用例（允许 + 拒绝两个原生 shell 调用：provider id 依次流经 `session.tool.*`、`permission.asked.source.id`、DSH `tool/call.callId`、`tool/result.message.toolCallId`、assistant `tool-call.id`、`approval/asked.callId`，并断言 DSH approval audit id ≠ native callId）；`opencode-host-tool-execution.test.mjs` 既有断言 `ocCallId===null`/`ocCallIdBinding==='unavailable'`；`opencode-driver.test.mjs` 的 compatLevel 断言由 L1 更新为 L2。
- **边界**：Spike 走 OpenAI-compatible 路径；Anthropic `toolu_*` 路径未在本次重跑；只验证顺序调用；`parallelCalls:false` 声明不变。

### 2.8 O10 文档、版本与验收（task-6）

- 更新 `docs/10-standard-agent-driver-interface.md`：删除“默认模型跟随”，改写 `options`/`model`/恢复语义（O1/O2）、显式刷新（O7）、共享切换事务（O4）、inbox/cancel/maintenance（O3）、OpenCode effort/复用/callId（O5/O6/O9）、T3/T6/T7/T8/T9/T11/T12 与 1.4 状态。
- 更新 `docs/protocol/agent-driver-interface.md`：§4.2 能力说明、§5.2 表面语义（含 inbox、live options、cancel/idle、runMaintenance）、§5.3 事件（新增 `agent/inbox/spliced`）与新增 §5.4 inbox/模型选择持久语义、§6.2 共享事务/恢复约束、§7.1–§7.4 选择优先级/切换事务/错误码、§10 T3/T6/T7/T8/T9/T11/T12、§11 1.4.0 实现状态与能力矩阵（Claude L2 / OpenCode L2、maintenance/effort/callId true）、§12 参考。
- 更新 `docs/protocol/agent-event-mapping.md`：新增 §2.4 非 canonical 的 facade 事件、§4.1 OpenCode 原生 callId 与 Host Tool 限制、§5.1 `agent/inbox/spliced`、§5.2 inbox live 事件、§5.4 inbox 与模型选择持久语义、§6 断言 9–13；同步 `agent/status`、`input.steered`、OpenCode 工具/审批行。
- 更新 `README.md`、`README.zh-CN.md`、`dsh-agent-runtime-dock/README.md`、`README.en.md`：1.4.0 新能力/限制与 1.4.0 验收报告链接。
- 更新 `docs/CHANGELOG.md`：顶部新增 `## 1.4.0 — 2026-12-26`（保留 1.3.0 原记录未改），按 O1/O2/O7、O4、O3、O5/O6/O9、O11、O8、文档与测试分组。
- 版本：`dsh-agent-runtime-dock/package.json` → `1.4.0`；`package-lock.json` 顶层与 `packages[""].version` → `1.4.0`；其它字段未改。
- 本报告 `docs/1.4/acceptance-report.md`；`docs/1.4/execution-plan.md` §6 执行记录补充。

---

## 3. Phase 0 Spike 结论

| Spike | 结论 | 关键证据 | 限制 / 后续 |
|---|---|---|---|
| O6 `reasoningEffort`/variant | **GO（有条件）** | [`spikes/opencode-effort.md`](./spikes/opencode-effort.md)；本地 mock LLM 抓包 15/15；`low/high/max` → `reasoning_effort`/`output_config.effort`；create/switch/restore 与 SQLite 持久化 | 仅本地 mock；`switchModel` 不校验 variant，需 adapter/Driver 预检；恢复必须带/保留 variant；其它 effort fail-closed |
| O5 OpenCode 多模型复用 | **GO** | [`spikes/opencode-multi-model.md`](./spikes/opencode-multi-model.md)；12/12；单宿主 `hostCreations=1`、`sqliteCopies=0`；mock 收到目标 model+variant；历史保留；中位总耗时 303ms vs 基线 735ms | 仅 OpenAI-compatible mock；跨 provider/endpoint/凭证/package 需重建；真实上游未验证 |
| O9 `callIdCorrelation` | **GO（限定范围）** | [`spikes/opencode-callid.md`](./spikes/opencode-callid.md)；11/11；原生工具/审批同一 `call_*` id 贯穿 `session.tool.*`/`permission.asked.source.id` → DSH 的 tool/assistant/approval 事件 | 仅原生工具/原生审批；MCP Host Tool 无原生 callId（`ocCallId:null`/`unavailable`）；Anthropic 路径未在本次重跑 |

**Phase 0 rc.5 inbox 核对（O3）**：DSH 0.3.0-rc.5 的 `ReactLoopInbox` / `inboxProjectionDefinition` 未从包入口导出，但被捕获的 AgentLoop 已注册 `inbox` 投影；`agent/inbox/spliced` 与 `agent/inbox/{inserted,claimed,discarded}` 为官方事件。实现选择：facade 增量 fold 同一 `agent/inbox/spliced`（语义移植官方 `inbox.ts` 并注明来源），不依赖私有 projection handle，不新增持久事件；测试验证与宿主已注册 `inbox` 投影一致。

Spike 证据脚本/原始结果：`dsh-agent-runtime-dock/experiments/1.4/`（`o6-effort-spike.mjs`、`o5-multi-model-spike.mjs`、`o9-callid-spike.mjs`、`o9-mcp-server.mjs`、`results/*.json`）；不在生产代码路径引用。

---

## 4. 测试与验证

### 4.1 全量测试（最终由 lead 复跑并填写）

```powershell
$node = 'C:\Users\mongezheng\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
Set-Location D:\project\dsh-agent-loop\dsh-agent-runtime-dock
& $node --test
```

> **最新全量报告（opencode-integration，O5/O9 并入后）**：`node --test` → **420 tests / 420 pass / 0 fail / 0 skip**，耗时 **37.05s**；其中 `opencode-*` 全套 **69/69**、`management` 全套 **70/70**。
> **lead 独立复跑（2026-12-26）**：**420 tests / 420 pass / 0 fail / 0 skip**，耗时 **36.78s**。
> **lead 最终复跑（2026-12-26，全部改动完成后）**：**420 tests / 420 pass / 0 fail / 0 skip**，耗时 **36.82s**；无 skip。
> 中间记录：O1–O4/O6–O8/O11 完成后 lead 记录 **412 / 412 pass**；O5/O9 收尾后新增 `opencode-model-reuse.test.mjs`（5 个 dshTest，含 O5/O7 同配置刷新复用）、`opencode-approval.test.mjs` O9 用例等，总数增至 420。

### 4.2 新增/重点回归测试文件

| 文件 | 覆盖 |
|---|---|
| `test/management/model-switch.test.mjs` | 共享 preview/credential/commit/summary/fingerprint；O7 refresh 成功/失败；create 模式不读旧 Binding |
| `test/management/state-gc.test.mjs` | O8 所有权标记、temp/state 清理边界、受控清理谓词/失败包含、路径穿越/符号链接、Windows 重试、launcher/插件启动接线 |
| `test/drivers/model-selection-controller.test.mjs` | O1 两 Driver 控制器：恢复只认 Binding、append 失败保留 live、非法选择拒绝、`adoptBindingSelection` 保留 pending |
| `test/drivers/claude-model-recovery.test.mjs` | Claude O1/O2/O4 失败注入/O7（fake SDK）；多 turn 恢复、缺凭证 fail-closed、共享 causeCode、预览/凭证/SDK/commit 失败后旧状态保持、显式刷新下一 turn 生效 |
| `test/drivers/opencode-model-recovery.test.mjs` | OpenCode O1/O2/O4/O6/O7（真实嵌入式 SDK + mock LLM）；恢复语义、旧 host 回退、复用/重建、effort 请求体 |
| `test/drivers/opencode-model-reuse.test.mjs` | O5 同 provider 复用（单宿主、model+variant、历史）、未预置/跨 provider/endpoint/secretRef 回退重建、提交失败回滚、O7 同配置刷新复用（5/5 pass） |
| `test/drivers/opencode-piai-e2e.test.mjs` | O11 E2E：`opencode-go/deepseek-v4.1-flash@high` → OpenCode 成功 mock turn（reasoning_effort=high）；Claude 失败 hint + native 回滚 |
| `test/drivers/external-agent-facade-contract.test.mjs` | O3 T-F2/T-F3/T-F4、maintenance capabilities |
| `test/drivers/external-agent-facade-inbox.test.mjs` | O3 T-F1：命令 API、事件、与官方投影一致、重复/越界拒绝、持久化/中断 claim、畸形日志 |
| `test/drivers/external-agent-facade-opencode-routing.test.mjs` | O3 与 OpenCode 输入路由集成 |
| `test/drivers/opencode-approval.test.mjs` | O9 原生 callId 全链路 + 拒绝路径 + Host Tool 限制 |
| `test/management/model.test.mjs`、`ui-api.test.mjs`、`console-ui.test.mjs` | O11 catalog endpoint/protocol/effort、OpenCode adapter、UI hint、Session chip/Settings tip |

### 4.3 专项子集（来自任务完成汇报，供 lead 复核）

- O3：四个 facade 测试文件 **15/15 pass**；Claude 受影响子集 40/40；OpenCode 受影响子集 25/25；交叉子集 80/80；含 host-tool 的全量当时为 **412/412 pass, 0 fail, 0 skip**（约 38s）。
- O11：`opencode-piai-e2e.test.mjs` 2 个 E2E pass；模型/适配器/UI/客户端子集随 task-1 完成汇报通过（最终以 lead 复跑为准）。
- O1–O4/O6–O8：`model-switch`、`claude-model-recovery`、`opencode-model-recovery`、`model-selection-controller`、`state-gc` 等子集通过；中间全量 412/412。
- O5/O9：`opencode-model-reuse.test.mjs` **5/5 pass**（docs-release 于 2026-12-26 21:39 复跑，含 O5/O7 同配置刷新复用）；`opencode-integration` 最终报告：opencode-* 全套 **69/69 pass**、management 全套 **70/70 pass**、全量 `node --test` **420/420 pass，0 fail，0 skip（37.05s）**（O5/O9 并入后）；最终以 lead 复跑为准。

### 4.4 Spike 复现

```powershell
$node = 'C:\Users\mongezheng\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
Set-Location D:\project\dsh-agent-loop\dsh-agent-runtime-dock
& $node experiments/1.4/o6-effort-spike.mjs    # 15/15
& $node experiments/1.4/o5-multi-model-spike.mjs # 12/12
& $node experiments/1.4/o9-callid-spike.mjs    # 11/11
```

所有 Spike 仅使用 `127.0.0.1` mock 服务 / 本地 stdio MCP / `os.tmpdir()` 隔离目录，不使用生产 profile/会话/凭证。

### 4.5 打包与发布前检查

- docs-release 预检（O5 代码落地后）：`& "C:\Program Files\nodejs\npm.cmd" pack --dry-run --json` → exit 0；`dsh-agent-runtime-dock@1.4.0`；76 files；`size` 230128 / `unpackedSize` 965579；包含 3 个新增模块与 README/client/ui；无 `test/`、`experiments/`、`package-lock.json`、`.tgz`、密钥。
- **lead 最终确认（2026-12-26）**：复跑 `npm pack --dry-run --json` exit 0；76 files；`size` **230247** / `unpackedSize` **966024**；`dsh-agent-runtime-dock-1.4.0.tgz` 作为 GitHub Release 资产上传（见 §6）。

### 4.6 真实 Provider smoke

**BLOCKED**：未持有用户显式临时凭据，未调用真实付费 Provider。O5/O6/O9 的请求体、事件与恢复证据均来自本地 mock LLM / 本地 stdio MCP + 真实嵌入式 `@opencode/sdk@2.6.7` / fake Claude SDK；真实上游对 `reasoning_effort`/`output_config.effort`、多模型路由与原生 callId 的实际行为未验证。不得将 mock 结果写成真实 Provider PASS。

---

## 5. 已知限制与后续

1. **非空白会话跨 Driver handoff**：仍未定义，保持 fail-closed；模型切换不改变 Driver。
2. **真实 Provider smoke**：见 §4.6，BLOCKED；需要用户显式临时凭据后另做验收。
3. **O7 显式刷新**：仅 `manager.refreshSessionModelBinding` API，无 UI/HTTP 入口；默认恢复继续冻结。
4. **O5 复用条件**：仅同 provider/endpoint/凭证/package、目标 model/variant 已在 host 目录、limit 一致；跨 provider/未预置/凭证变化重建宿主。DSH `llm.listModels` 不可用或超时/超上限（1.5s、64 个）时目录仅当前模型，退回重建（仍正确）。
5. **O6 allowlist**：OpenCode 仅 `low/high/max`，其它 effort 或不在 `metadata.reasoningEfforts` 中的值 fail-closed；真实上游接受度未验证。
6. **OpenCode Host Tool callId**：`ocCallId:null` / `ocCallIdBinding:'unavailable'` 保留；`callIdCorrelation:true` 仅原生工具/原生审批；不按 name/FIFO 推断。
7. **`wake()`**：rc.5 宿主无该 API，facade 不定义/不伪造。
8. **GC**：不自动删除历史生产残留目录（`~/.dsh/agent-runtime-dock/opencode-sessions/*.tmp-*`、`%TEMP%\dsh-oc-*`、`ui-config.json` 中 `diag-plugin-rebind-*` 条目等）；`cleanupSessionState` 尚未接入 DSH 会话删除事件；`node:test` 下启动 GC 默认关闭；`management.gc` 配置可显式启用/指定隔离 `tempRoot`。
9. **兼容等级**：Claude L2、OpenCode L2（均非 L3 认证；L3 需 native 全量能力与一致性套件）。
10. **facade 边界**：steer/inject 的投递模式进程内；重启后 parked next-step 默认按 inject；next-step 就绪依赖 `runtime.snapshot()`（提供 `activeTurnId` 时须等于当前 turn、`queryActive !== false`；两者均未提供的 fake 视为就绪；最多 10s 超时）。
11. **跨 Driver / 旧会话**：旧版本无 Binding 的会话仍按首次恢复解析当前 DSH 配置创建 Binding（兼容路径）；已有 Binding 的会话默认不自动刷新 endpoint/参数。

---

## 6. 发布状态与执行记录

### 6.1 发布状态（草稿时；由 lead 最终更新）

- 版本号：`package.json` / `package-lock.json` 已为 **1.4.0**；`docs/CHANGELOG.md` 已新增 1.4.0（保留 1.3.0 记录）。
- **已执行（lead，2026-12-26）**：
  - Git 提交：`cbcc17f` `chore(release): dsh-agent-runtime-dock 1.4.0`（前序：`bc56387` 评审与执行计划、`ee9d2fd` Spike、`2592ca7` 实现与测试、`0218f57` 文档同步）；`git push origin main` 成功（`393b0df..cbcc17f`）。
  - Tag：`v1.4.0`（annotated，指向 `cbcc17f`），`git push origin v1.4.0` 成功；`ls-remote` 验证 main=`cbcc17f`、tag=`v1.4.0`。
  - GitHub Release：[`v1.4.0`](https://github.com/our16/dsh-agent-runtime-dock/releases/tag/v1.4.0)，title `dsh-agent-runtime-dock 1.4.0`，非 draft/prerelease；资产 `dsh-agent-runtime-dock-1.4.0.tgz`（230247 bytes，sha256 `86f8eaeb9046744a72aaa1d228fedf0cd932d3152a6b3a2f285dd1109aefd188`）。
  - `npm pack` 实际生成 `dsh-agent-runtime-dock-1.4.0.tgz` 作为 Release 资产；`npm pack --dry-run` 76 files，sha512 integrity 与预检一致。
  - **npm publish：曾失败，后已成功**。首次用 `~/.npmrc` 中旧 token：`npm whoami` → `E401 Unauthorized`、`npm publish` → `E404 Not Found - PUT https://registry.npmjs.org/dsh-agent-runtime-dock`（该 `.npmrc` token 无发布权限）。用户提示环境变量有 npm token 后，读取 User 作用域 `NPM_TOKEN`（当前进程未继承），用临时 userconfig（`//registry.npmjs.org/:_authToken=${NPM_TOKEN}`）设置 `$env:NPM_TOKEN` 后 `npm publish --registry=https://registry.npmjs.org/ --access public` → `+ dsh-agent-runtime-dock@1.4.0`；临时配置目录已删除，token 未打印/未入库。
  - 发布后 registry 验证（首次因 npm 处理后端延迟短暂仍显示 1.2.0，约 40s 后刷新）：`npm view dsh-agent-runtime-dock version dist-tags --registry=https://registry.npmjs.org/ --prefer-online` → `version = '1.4.0'`，`dist-tags = { alpha: '1.0.0-alpha.1', latest: '1.4.0' }`；`npm view dsh-agent-runtime-dock@1.4.0` → `dist.integrity = 'sha512-WubPbdyHlO29BryxrCQkf7wtCQTJXIZ6i05CEDOSDjSz0ZimlHs8KSQkXumrzTM+P3AaE8JYhWZNNQv+ykbjXw=='`、`dist.shasum = 'c81d5fd7b53e7160fc92c22ef6c6ec25e35c3b86'`；registry `versions` 含 `1.4.0`。
- **后续（可选）**：1.3.0 仍可从 GitHub tag/历史 commit 取用（未发布 npm）；如需发布 1.3.x 另行授权。

### 6.2 执行记录（时间线）

| 时间（2026-12-26） | 事件 |
|---|---|
| 20:xx | 读取并评审 `docs/11`；确认 HEAD `bc56387` / 基线 356 pass；定位 O11 根因；创建 task-1..task-4 并行轨道。 |
| 20:xx–21:xx | Spike 完成：O6 GO（15/15）、O5 GO（12/12）、O9 GO 限定（11/11），写入 `docs/1.4/spikes/` 与 `experiments/1.4/`；O8 GC 实现与测试。 |
| 21:xx | task-1 O11 完成；task-2 O1/O2/O4/O7 完成；task-3 O3 完成；中间全量 **412/412 pass**（lead 记录）。 |
| 21:1x–21:2x | task-5 O9 落地（callIdCorrelation/effort/L2）并实现 O5 多模型复用（`opencode-model-reuse.test.mjs` 等）。 |
| 21:1x–21:4x | task-6 文档同步：docs/10、protocol 两份、README 四份、CHANGELOG、版本号、acceptance-report（本文件）与 execution-plan 记录。 |
| 21:4x | lead 最终全量 **420/420 pass（36.82s）**、`npm pack --dry-run` 复核；提交 `2592ca7` 实现/测试、`0218f57` 文档、`cbcc17f` 发布；push main、tag `v1.4.0`、GitHub Release + tgz 资产；首次 npm publish 用旧 `.npmrc` token → E401/E404；回填本报告（当时记 BLOCKED）。 |
| 22:1x–22:2x | 用户提示环境变量有 npm token；用 User 作用域 `NPM_TOKEN`（临时 userconfig，不落盘/不入日志）发布 `dsh-agent-runtime-dock@1.4.0` 成功；registry 验证 `latest = 1.4.0`、integrity/shasum 与本地 pack 一致；更新本报告与执行记录为“已发布”。 |

### 6.3 后续/人工事项

- 本报告 §1/§4.1/§4.5/§6.1 已由 lead 回填真实数字与发布结果。
- **npm 发布**：已通过 User 作用域 `NPM_TOKEN` 发布 1.4.0（`latest=1.4.0`）；后续发布请继续使用有权限的 token，不要写入仓库或日志。
- 生产 DSH 重启后：启动 GC 会清理 stateRoot 下过期且 pid 已退出的 `*.tmp-*` 目录；无所有权标记的历史 `%TEMP%\dsh-oc-*` 目录与 `ui-config.json` 中 `diag-plugin-rebind-*` 残留**不会**被自动清理（按安全边界保留，可在用户确认后人工清理）；重启以加载 1.4.0 插件代码/客户端。
- 真实 Provider smoke（O5/O6/O9/1.4 选择链路）仍 BLOCKED，需显式临时凭据后另做验收。
- 历史生产残留目录的清理：本次不自动删除；如需清理，按 `docs/1.4/execution-plan.md` R8 由用户/后续任务在隔离审阅后执行。
- 真实 Provider smoke（Claude / OpenCode 真实 API、真实上游 effort 字段、多模型路由）：待显式临时凭据后单独执行。

---

## 7. 变更文件清单（1.4 工作区；供 lead 审查/提交分组）

### 7.1 源码（src/，非 docs-release 修改）

- 新增：`src/management/model-switch.mjs`、`src/management/state-gc.mjs`、`src/runtime/durable-inbox.mjs`
- 修改：`src/management/{manager,model-adapters,model-binding,model-resolver,runtime-launcher,ui-api}.mjs`、`src/dsh-packages.mjs`、`src/plugin.mjs`、`src/runtime/external-agent-facade.mjs`、`src/drivers/claude/{capabilities,driver,model-binding,model-selection,session}.mjs`、`src/drivers/opencode/{capabilities,driver,model-selection}.mjs`、`client.js`

### 7.2 测试（test/，非 docs-release 修改）

- 新增：`test/management/model-switch.test.mjs`、`test/management/state-gc.test.mjs`、`test/drivers/claude-model-recovery.test.mjs`、`test/drivers/opencode-model-recovery.test.mjs`、`test/drivers/opencode-model-reuse.test.mjs`、`test/drivers/opencode-piai-e2e.test.mjs`、`test/drivers/model-selection-controller.test.mjs`、`test/drivers/external-agent-facade-contract.test.mjs`、`test/drivers/external-agent-facade-inbox.test.mjs`、`test/drivers/external-agent-facade-opencode-routing.test.mjs`
- 修改：`test/management/{model,ui-api,console-ui}.test.mjs`、`test/drivers/{claude-driver,external-agent-facade,opencode-driver,opencode-approval}.test.mjs` 等

### 7.3 实验与 Spike

- `dsh-agent-runtime-dock/experiments/1.4/`（Spike 脚本、helper、`results/*.json`）
- `docs/1.4/spikes/opencode-effort.md`、`opencode-multi-model.md`、`opencode-callid.md`

### 7.4 文档与版本（task-6 / docs-release）

- `docs/10-standard-agent-driver-interface.md`、`docs/protocol/agent-driver-interface.md`、`docs/protocol/agent-event-mapping.md`
- `docs/CHANGELOG.md`、`docs/1.4/acceptance-report.md`（新）、`docs/1.4/execution-plan.md`（执行记录补充）
- `README.md`、`README.zh-CN.md`、`dsh-agent-runtime-dock/README.md`、`dsh-agent-runtime-dock/README.en.md`
- `dsh-agent-runtime-dock/package.json`、`dsh-agent-runtime-dock/package-lock.json`（版本 → 1.4.0）

> 说明：docs-release 未修改 `src/`、`test/`、`experiments/`；未删除任何 Spike 证据；未 commit/push/tag/publish。

---

## 8. 验收签署

| 角色 | 结论 | 备注 |
|---|---|---|
| 实现（各 task owner） | 通过（自测/子集） | 见 §2/§4.3 与各 task 完成汇报 |
| 文档同步（docs-release） | 完成 | 文档/README/CHANGELOG/版本号与报告草稿；lead 已回填最终测试/打包/发布结果 |
| 独立复核 / 全量回归（lead） | **通过** | `node --test` **420/420 pass，0 fail，0 skip**，36.82s（lead 最终复跑）；`npm pack --dry-run` 76 files / 230247 bytes / unpacked 966024；`git diff --check` 通过；diff 复核无越界/无临时文件/无密钥 |
| 发布（lead） | **通过** | commit `cbcc17f`、push main、tag `v1.4.0`、GitHub Release + tgz 资产完成；npm publish `dsh-agent-runtime-dock@1.4.0` 成功（User `NPM_TOKEN`），registry `latest=1.4.0`、integrity/shasum 与 pack 一致；详见 §6.1 |
