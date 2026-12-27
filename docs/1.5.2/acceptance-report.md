# dsh-agent-runtime-dock 1.5.2 验收报告

> 日期：2026-12-27 · 版本：**1.5.2** · 基线：1.5.1（`e8174cc` / tag `v1.5.1`，发布后文档提交 `f95630e`）· 范围：Claude 续跑/steer 结果丢失、Claude 流式工具多步投影、带图片消息无法送达、OpenCode `medium` reasoningEffort 切换报错、旧 steer 重启后自动重新注入、默认整轮超时关闭、OpenCode 首次切换延迟与启动扫描

## 1. 结论

1.5.2 为 1.5.1 的兼容性修复与性能补丁：

- **Claude 不再因中间 `result` 丢失用户提示**：恢复会话时排空后台任务产生的 `task-notification` 结果，以及 steer 中止当前流后、队列中仍有用户提示时产生的中间结果，都不再结束 DSH turn / 关闭 query；中间结果保留为 `driver.raw` 诊断记录，只有真实用户提示的最终 result 才关闭 turn。
- **Claude 流式多 block 归并为一次响应**：同一 API 响应（相同 `message.id`）的逐 block `assistant` 事件只提交一个 DSH step 与一个 `assistant/message`，所有工具调用在同一条消息中声明；不再出现多条 assistant 消息、错误 step 切分或虚假的 “Tool call did not produce a result” 工具失败。
- **OpenCode 切换与启动提速**：完整 Runtime 检测结果可在 5 分钟内复用（配置、可执行文件 mtime/size 变化即失效），空白会话 rebind 不再等待 Host Tool MCP 握手（首个 `send()` 前等待同一 `start()`），首个客户端 `/state` 轮询触发一次后台 OpenCode 检测预热（不占用插件启动首屏）；启动 GC 只扫描 `dsh-runtime-launch-*` 目录，不再枚举整个系统临时目录。
- **带图片消息可正常送达外部 Runtime**：`readAttachmentBytes` 先通过 Cordis 未检查访问器 `ctx.get('attachments')` 取附件服务，再回退 `ctx.attachments`；修复真实 DSH 宿主中未 inject `attachments` 时属性读取抛错，导致图片 `followup` 在 `turn/start` 前失败、图片 `steer` 永不送达 SDK 的问题（Claude 与 OpenCode 共用）。
- **OpenCode 接受 DSH 模型声明的 `medium` reasoningEffort**：`opencode-go/deepseek-v4.1-flash@medium` 不再因固定白名单仅有 `low/high/max` 被 `CHECK_REASONING_EFFORT` 拒绝；按模型 `metadata.reasoningEfforts` 生成变体，请求体发送 `reasoning_effort='medium'`。
- **旧用户 steer 不再在重启后自动复活**：恢复会话时取消带 `rpcId` 的旧客户端用户 steer（durable discarded、不唤醒、不注入）；同一进程内新唤醒 turn 也会丢弃此前残留的 steer-mode next-step。只问“图片里面写了什么”的 turn 不再自动开始处理上一轮遗留的“切换opencode 报错”。
- **默认不再按整轮 30 分钟强制超时**：Claude/OpenCode driver 的默认 `executionTimeoutMs` 改为 `0`（不设整轮上限），显式正整数配置仍可作为硬上限；长任务不再在 30 分钟整点被 `CLAUDE_EXECUTION_FAILED` 切断，用户停止、dispose 与局部审批/steer 超时保持原语义。
- **npm 包补齐许可证与仓库元数据**：包内新增 MIT `LICENSE`，`package.json` 增加 `repository`（`directory: dsh-agent-runtime-dock`）/`homepage`/`bugs`，README 补充仓库、npm 与许可证链接，`npm pack` 已包含 `LICENSE` 与 `README.en.md`。

## 2. 问题与根因

### 2.1 Claude 续跑/steer 丢失队列中的用户提示

- 现象：恢复一个含未完成后台任务的 Claude 会话后发送「继续任务」，turn 在回复前结束、用户提示被丢弃；运行中 steer 后，被 steer 的提示同样可能没有回复。
- 根因：Claude Code 在同一次续跑查询中会先排空未完成的后台任务通知并发出 `origin.kind === 'task-notification'` 的 `result`，随后才处理排队的用户提示；priority-now steer 会中止当前流并发出 `queued_turn_count > 0` 的中间 `result`，然后在同一 query 内继续执行排队提示。`ClaudeSessionRuntime._pump` 把任意 `result` 都当作终止结果，投影 `turn.completed` 并关闭 query，导致排队提示的后续输出被丢弃。

### 2.2 Claude 流式逐 block assistant 事件被拆成多个 step / 虚假工具失败

- 现象：开启 `includePartialMessages` 且一次响应含多个工具调用时，出现多条 `assistant/message`、意外 step 边界，以及未产生结果的工具失败记录。
- 根因：Claude Code 对同一 API 响应按内容块逐个发出 `assistant` 事件（共享 `message.id`，`stop_reason` 仍为 `null`）。适配器此前将每个 `assistant` 事件都视为新的响应：`beforeSdkAssistantResponse()` 结束上一步并开启新 step，同时结算上一条响应已声明但尚未等到结果的工具调用，产生虚假失败。

### 2.3 OpenCode 切换等待与启动扫描

- 现象：切换到 OpenCode 时反复启动 CLI 版本探针并等待 MCP 握手；插件启动阶段需要枚举系统临时目录。
- 根因：
  1. 每次创建/切换会话都直接执行完整 `detectRuntime`（重新发现并 spawn 版本探针），即使刚刚已被 UI/健康检查检测过；
  2. 空白会话 rebind 的 `createFromData` 在返回前同步等待 Host Tool Bridge 的 MCP 握手/连接确认；
  3. OpenCode CLI 检测预热若与插件启动竞争会推迟首屏；原逻辑没有把预热绑定到客户端已就绪的信号；
  4. 启动 GC 对所有临时目录项做遍历和元数据检查，系统临时目录条目很多时增加启动开销。

### 2.4 带图片消息被 inbox 领取后无回应

- 现象：发送带截图的消息后没有回复且会话无 turn 记录；随后发送“继续”才启动；运行中再发带图 steer（如“切换opencode 报错”）也始终不生效，且该会话 Claude 原生 transcript 中没有任何 image block。
- 根因：`src/runtime/input-adapter.mjs` 的 `readAttachmentBytes` 通过 `ctx.attachments` 属性读取服务。插件 `inject` 未声明 `attachments`，真实 DSH 的 Cordis 上下文代理对未注入服务属性访问抛错（cannot get property attachments without inject）。`ClaudeSessionRuntime.send` 在 `turn/start` 之前先转换附件，`steer` 也在 `input.steered` 之前转换，因而图片消息被 `agent/inbox/spliced` 领取/移入 next-step 后失败；`agent/error` 仅 live 通知、不落盘，所以会话日志只剩 inbox 记录。DSH 自身插件使用 `ctx.get('attachments')`（无 inject 检查）正是正确访问方式。

### 2.5 切换 OpenCode 报 `reasoningEffort` 不兼容

- 现象：默认 DSH 模型 `opencode-go/deepseek-v4.1-flash`（当前 `reasoningEffort=medium`）在新会话切到 OpenCode 时预检失败：`DSH model ... is not compatible with the opencode runtime`；中文提示“当前 DSH 模型 ... 参数不被 OpenCode 支持：reasoningEffort”。
- 根因：`OPENCODE_REASONING_VARIANTS` 固定为 `['low','high','max']`，`opencodeAllowedEfforts` 又用它去过滤 DSH 模型 `metadata.reasoningEfforts`；真实 DSH 模型目录声明 `['low','medium','high']`，过滤后 `medium` 不在允许集合，触发 `CHECK_REASONING_EFFORT`。映射机制本身支持 `settings.reasoningEffort='medium'`；模型可接受值应以 DSH 模型目录为准。

### 2.6 只问图片内容，助手却自动开始排查旧报错

- 现象：14:37 发送图片 +「图片里面写了什么」，助手 14:37:28 回答完后**继续自动**执行 Bash 搜索并准备“修复 opencode 报错”；用户 14:38:05 手动停止。用户并未在本次 turn 要求修复。
- 根因（两层叠加）：① 13:09:40 的用户 steer「切换opencode 报错」+ 图片因上一节附件读取 bug 一直停在 durable `next-step`，13:13 自动续跑时又因同样 bug 失败，之后随进程重启保留；② 14:37:04 重启恢复后进程内 `_modes` 丢失，14:37:19 新 turn 开始时该旧 steer 被按默认 `inject` 投递（`input.steered` mode=inject, priority=later）；③ 首次回答的 SDK result 带 `queued_turn_count:1`，1.5.2 的非终止结果处理让同一 DSH turn 继续，于是 SDK 自动执行队列中的旧“切换opencode 报错”消息，模型据此开始排查。
- 修复：`ExternalAgentFacade` 新增 `discardRestoredUserSteers()`（恢复后取消 `source.kind==='user' && rpcId` 的 parked next-step）与 `_discardParkedSteers()`（phase idle 且收到新的唤醒输入时，先丢弃之前残留的 steer-mode next-step）；非客户端/system 的 next-step 上下文仍按原语义保留。

### 2.7 长任务在 30 分钟整点被强制超时，没有最终结论

- 现象：15:10:13 启动的 turn 9 在 15:40:15 正好 30 分钟整点以 `CLAUDE_EXECUTION_FAILED: Claude execution timed out` 失败；当时 step 61 的 Bash 被中断（生成 `Tool call was interrupted before a result was recorded`），UI 只显示“本轮运行失败 Claude execution timed out”与“继续”。
- 根因：整轮 30 分钟上限是 driver 自己实现的 `executionTimeoutMs` 默认值（Claude 与 OpenCode 均为 `30 * 60_000`）；到点 `setTimeout` 主动 abort 当前 query 并写 `turn/end error`，模型没有机会输出最终结论。该 turn 的 assistant 内容为 0 个 text / 53 个 reasoning / 92 个 tool-call，本来就没有可展示的结论文本。
- 处理：按用户要求将默认值改为不超时（`0`），保留显式 `claude.executionTimeoutMs` / `openCode.executionTimeoutMs` 正整数覆盖；不改变模型请求、审批、steer/reconcile 等局部超时。

## 3. 实现

### 3.1 Claude 非终止结果（`src/drivers/claude/event-adapter.mjs`、`session.mjs`）

- 新增 `isClaudeNonTerminalResult(message)`：
  - `result` 且 `origin.kind === 'task-notification'`；或
  - 成功 `result` 且 `queued_turn_count > 0`（排队中的 steer 提示尚未执行）。
- `_pump` 遇到非终止结果时调用 `recordNonTerminalResult()`（写入 `plugin/agent-driver/claude-raw` 的 `driver.raw` 记录），继续迭代同一 query，不结算审批/工具或投影 `turn.completed`。后续真实 `result` 仍走原有结束路径。
- 若 query 仅以非终止结果结束，`finally` 继续按既有“无结果”错误/中断路径收尾，不静默成功。

### 3.2 Claude 响应分组（`event-adapter.mjs`、`test-support/claude.mjs`）

- 以 `message.message.id`（缺省退回 `uuid`）识别同一 API 响应；同 id 的后续 `assistant` 事件不再触发 `beforeSdkAssistantResponse()`，而是累积到同一 DSH step。
- 在 `user` / `result` / `stream_event.message_stop` / 新的响应 id 到来前，若存在待提交的 blocks 或工具调用，先通过 `afterSdkAssistantResponse()` 合并提交（一次 `assistant/message` 声明全部工具调用，随后统一发出 `tool/call`）。
- 非流式完整 `assistant`（`stop_reason` 非空）仍在消息到达后立即提交；流式逐 block（`stop_reason: null`）在 `message_stop` 或边界统一结算。
- `test-support/claude.mjs` 的 `pushAssistant` 增加 `messageId` 参数，用于构造共享 id 的流式响应。

### 3.3 OpenCode 检测复用、延迟握手与预热（`src/management/manager.mjs`、`ui-api.mjs`、`plugin.mjs`、`src/drivers/opencode/{driver,host-tool-bridge}.mjs`）

- **最近检测缓存**：`AgentRuntimeManager.recentDetections` 记录完整检测结果、配置快照、可执行文件路径与 mtime/size；`detectRuntime(id, { reuseRecentMs })` 在 TTL 内、配置与可执行文件未变化时返回独立克隆并记录 `detected: reused recent detection` 日志。`updateRuntimeConfig`、executable 变化、TTL 过期或 `runProbe: false` 均不会/不写入可复用项。OpenCode 会话启动与模型切换使用 `RUNTIME_DETECTION_REUSE_MS = 5 分钟`。
- **延迟 Host Tool Bridge 启动**：`createFromData` 传入 `{ deferHostToolBridgeStart: true }`，rebind 响应不再等待 MCP 握手；第一个 `send()` 在开始新一轮前 `await hostToolBridge.start()` 与 `waitForReady()`（失败以同一 `OPENCODE_HOST_TOOL_BRIDGE_FAILED` 呈现）；`start()` 幂等，`dispose()` 在关闭 client/SDK 前等待进行中的 `start()` 收敛，避免竞态。`_waitForConnected` 在前 250 ms 使用 ≤10 ms 快速轮询，之后恢复配置间隔。
- **客户端就绪预热**：`createAgentRuntimeDockUiApi` 新增可选 `onStateRequest` 钩子，`GET /state` 响应后触发；`plugin.mjs` 在 `openCode.prewarm` 生效时仅调用一次 `manager.detectRuntime('opencode')` 做后台预热，后续真实切换复用缓存。`@opencode/sdk` 模块导入预热仍在启动后延迟执行（原有行为保留）。

### 3.4 启动 GC 限定前缀（`src/management/state-gc.mjs`）

- `gcStaleTempDirs` 只处理名称以 `dsh-runtime-launch-` 开头的目录（与 `RuntimeLauncher.createTempDir()` 前缀一致），跳过无关系统临时项；不改变既有标记/TTL/owner/拒绝符号链接等判定。

### 3.5 附件服务访问（`src/runtime/input-adapter.mjs`）

- `readAttachmentBytes` 先调用 `ctx.get('attachments')`（Cordis 无需 inject 的服务访问器），仅当 `ctx.get` 不存在时回退 `ctx.attachments`；不改变读取、大小限制、mediaType 校验与 fail-closed 错误映射。Claude 与 OpenCode 的 `convertCanonical*` 共用该入口，因此图片 followup、图片 steer 与文件附件同时恢复。

### 3.6 OpenCode 声明式 reasoningEffort（`src/management/model-adapters.mjs`）

- `opencodeAllowedEfforts(config)`：若 `config.metadata.reasoningEfforts` 非空则采用其中声明的 effort 值（去重、排除 `off`）；无 metadata 时回退 `OPENCODE_REASONING_VARIANTS=['low','high','max']`。`ensureConfig` 据此生成 `variants[{id, settings.reasoningEffort|effort}]`，Driver 以 `model.variant=effort` 调用 create/switchModel/restore。
- 预检 `opencodeReasoningCompatibility` 仍对未声明值与 `off` fail-closed（`CHECK_REASONING_EFFORT`）；真实上游是否接受 `reasoning_effort='medium'` 由 DSH 模型目录与 provider 决定（未付费验证）。

### 3.7 旧 steer 清理（`src/runtime/external-agent-facade.mjs`）

- `createExternalAgentHandle()` 在 `facade.inbox.restoreInterrupted()` 后调用 `facade.discardRestoredUserSteers()`：只移除带客户端 `rpcId` 的旧用户 next-step（durable `outcome:'canceled'` + `agent/inbox/discarded`），不唤醒新 turn；无 `rpcId` 的系统/测试注入上下文保留（既有 T-F1 语义不变）。
- `send()` 在 `wakeup===true && phase.kind==='idle'` 时先 `_discardParkedSteers()`：清除此前投递失败残留的 `_modes` 为 `steer` 的 next-step，防止后续新 turn 把旧 steer 当 steer/inject 回放。
- 真实 7488 会话日志证据：14:37:19.637 `input.steered` 的 message 正是 13:09:40 的旧 `image(b97b68d5…) + text 切换opencode 报错`；14:37:28 的 result `queued_turn_count:1`；随后同一 turn step 2–9 自动执行 Bash/Read（只读检索，无文件修改），14:38:05 被用户 aborted。

### 3.8 默认整轮超时关闭（`claude`/`opencode` driver 与 `plugin.mjs`）

- `src/drivers/claude/driver.mjs` / `session.mjs` 与 `src/drivers/opencode/driver.mjs` 的默认 `executionTimeoutMs` 从 `30 * 60_000` 改为 `0`；两处 turn 计时器仅在 `Number.isFinite(executionTimeoutMs) && executionTimeoutMs > 0` 时创建。
- `plugin.mjs` 新增 `openCode.executionTimeoutMs` 透传；`claude.executionTimeoutMs` 原有透传保留。`test/drivers/claude-control.test.mjs`、`test/drivers/opencode-control.test.mjs` 增加 `handle.runtime.executionTimeoutMs === 0` 断言；显式 40/60ms timeout 的 Claude host-tool 回归（含中断清理）继续通过。

### 3.9 发布包许可证与仓库元数据（`dsh-agent-runtime-dock/LICENSE`、`package.json`、READMEs）

- 仓库根 `LICENSE`（MIT，Copyright (c) 2026 monge）复制为 `dsh-agent-runtime-dock/LICENSE`，使 npm 安装包自带许可证（与根文件 SHA-256 一致：`fd7b6c29…15cb2`）。
- `package.json` 增加 `repository`（`git+https://github.com/our16/dsh-agent-runtime-dock.git`，`directory: dsh-agent-runtime-dock`）、`homepage`、`bugs`，并在 `files` 中加入 `LICENSE`、`README.en.md`；中英文 README（仓库根与包内）补充仓库地址、npm 包与许可证链接。
- `npm pack --dry-run` 确认包内包含 `LICENSE`、`README.md`、`README.en.md`、`package.json`，entryCount=77。

## 4. 验证

- 定向回归（`node --test test/drivers/claude-nonterminal-results.test.mjs test/drivers/claude-tool-display.test.mjs test/management/runtime-detection-cache.test.mjs`）：**6/6 pass**（约 3.0 s）。
  - `B2 resume`：task-notification result + 后续同一 query 的真实回复 → 仅 2 个 `turn/end`、1 条 turn 2 `assistant/message`、2 条 `turn.completed`，中间结果保留为 raw 记录。
  - `B2 steer`：`queued_turn_count: 1` 的中间 result 后同一 query 继续回复 → 仍只有 1 个 `sdk.calls`、1 个 `turn/end`，中间结果保留为 raw 记录。
  - 流式多工具响应：同 `msg_multi_response` 的两个 `assistant` 事件合并为一条 `assistant/message`（2 个 `tool-call`），step 为 `[1, 2]`，两个工具结果均为成功，无虚假工具失败，通过 DSH v4 关系校验。
  - 检测缓存：首次检测后按 TTL 复用（返回独立副本），配置变化、executable mtime 变化与 TTL 过期均强制重新探测；首次 `/state` 轮询只触发一次后台检测，之后切换复用缓存。
  - O11 rebind：切换返回时探针调用为 0 且 Host Tool Bridge 为 `starting`；首个 `send()` 等待就绪后 mock 请求包含 DSH Host Tool 快照，turn 正常完成。
- `node --test test/management/state-gc.test.mjs`：**8/8 pass**，新增断言确认无关临时目录（即使含陈旧插件标记）不会被扫描/报告。
- 新增 `B4 input adapter: attachment service resolves through ctx.get when ctx.attachments needs an inject`：构造属性访问抛错的上下文 + `get('attachments')` 服务，转换成功并生成 base64 image block（旧实现下失败）。
- 新增 `OpenCode adapter: DSH metadata-declared medium effort maps to a variant for opencode-go/deepseek-v4.1-flash`：`metadata.reasoningEfforts=['low','medium','high']`、`reasoningEffort='medium'` 时兼容性通过并生成 `variant=medium`。
- `test/drivers/opencode-piai-e2e.test.mjs` 的 O11 默认场景改为真实 DSH 模型目录的 `reasoningEffort='medium'`：经 UI API 从 native rebind 到 OpenCode，嵌入式 OpenCode + mock LLM 请求体确认 `reasoning_effort='medium'`，2/2 pass（约 8.2 s）。
- `test/drivers/external-agent-facade-inbox.test.mjs` 新增两项（5/5 pass）：恢复后带 `rpcId` 的旧用户 steer 被 durable discarded、不唤醒不注入，非客户端 next-step 上下文仍被消费；同进程失败 steer 在后续新唤醒 turn 前被丢弃，不进入 `runtime.calls`。
- 默认不超时断言：`claude-control.test.mjs`（C05 系列）与 `opencode-control.test.mjs` 的 `handle.runtime.executionTimeoutMs === 0` 通过；`claude-host-tool-session.test.mjs` / `claude-host-tool-e2e.test.mjs` 显式 `executionTimeoutMs: 40/60` 的超时中断、审批/工具清理断言仍通过。
- 发布包检查：`npm pack --dry-run --json` entryCount=77，文件列表包含 `LICENSE`（1062 B）、`README.md`、`README.en.md` 与含 `repository/homepage/bugs` 的 `package.json`；包内 LICENSE 与仓库根 LICENSE SHA-256 一致。
- 全量 `node --test`：**445/445 pass / 0 fail / 0 skip**（Node 24.22.3；43.14 s；相对 1.5.1 新增 9 项：B2 2 项、流式多工具 1 项、检测缓存 2 项、附件 `ctx.get` 1 项、OpenCode medium 1 项、旧 steer 清理 2 项）。
- `node --check` 关键源码通过；`git diff --check` 通过；`npm pack --dry-run` 通过（77 files）。

## 5. 未验证 / 已知限制

- 真实 DSH 桌面窗口未做截图级验证；`task-notification` / steer 中间结果字段依据 Claude Agent SDK 实际消息结构与测试夹具验证，若上游字段变化需同步更新 `isClaudeNonTerminalResult`。
- 检测缓存依赖本机可执行文件 stat 与配置快照；在 5 分钟 TTL 内，外部原地替换可执行文件但保持 mtime/size 不变的极端场景不会触发重新检测。
- 延迟 Host Tool Bridge 启动后，rebind 返回时 `hostTools.state` 可能为 `starting`；首个提示会等待就绪，若 MCP 握手失败则该轮次显式失败（不降级为无 Host Tool 的静默执行）。
- 1.5.1 的已知限制保持：真实 OpenCode Go 网关未用付费凭据自动验证；projection store 保留依赖 DSH 0.3.0-rc.5 客户端内部结构并带特征检测回退；`@opencode/sdk` 冷导入首次切换仍包含 host 创建时间。
- 图片附件修复通过隔离 DSH 宿主 + 真实附件文件读取单元验证，并在 2026-12-27 14:37 的真实桌面重启后带图消息中确认（“图片里面写了什么”正确识别）；图片 steer 的真实桌面复测未单独做。
- 旧 steer 清理通过 facade inbox 自动化测试验证；真实桌面上“旧 steer 被恢复后丢弃”的复现待下一次重启确认。
- OpenCode `medium` 仅以本地 mock LLM 请求体验证 `reasoning_effort='medium'`；真实 OpenCode Go 上游是否接受该值未用付费凭据验证。
- 整轮默认不超时后，卡死的回合依赖用户手动停止或宿主 dispose；需要硬上限的部署可显式配置 `claude.executionTimeoutMs` / `openCode.executionTimeoutMs`（毫秒）。

## 6. 提交与发布记录

- 版本：`package.json` / `package-lock.json` 已更新为 `1.5.2`，`docs/CHANGELOG.md` 已添加 1.5.2 条目。
- 修复提交：`307e387` — `fix(1.5.2): harden Claude results, image attachments, OpenCode effort and stale steers`。
- 修复提交：`2b53cd1` — `fix(1.5.2): disable overall turn timeout by default`。
- 版本/文档提交：`abd8bf2` — `chore(release): dsh-agent-runtime-dock 1.5.2`；`8d75a8e` — `docs(1.5.2): record no-timeout behavior, LICENSE and repository metadata`；发布结果记录：本提交 `docs: record 1.5.2 release results`。以上提交均已推送到 `origin/main`。
- Tag：annotated `v1.5.2`（tag object `708524c`，指向 `8d75a8e`）已推送 `origin`。
- npm：`dsh-agent-runtime-dock@1.5.2` 已发布到 `https://registry.npmjs.org/`，`dist-tags.latest = 1.5.2`；`license=MIT`，`repository.url=git+https://github.com/our16/dsh-agent-runtime-dock.git`（`directory=dsh-agent-runtime-dock`）；`dist.tarball=https://registry.npmjs.org/dsh-agent-runtime-dock/-/dsh-agent-runtime-dock-1.5.2.tgz`，shasum `04a9a5a6f16fe110f90af00b6fcf7a4a6600ab3b`，integrity `sha512-tlnpRfnYZysNsRn1f4bz6TFDpuhl35/dxh+KpfNyuXQgavaPliVYUTADtff3famLUJJK/ng8dTeRxi7NtIjLsA==`，`gitHead=8d75a8e`；77 个文件，含 `package/LICENSE`、`package/README.en.md`。下载的 registry tarball 与本地 `npm pack` 的 SHA-256 均为 `353dbc346ce73200b5bdef5c7468fc520c8069413750ecef1ccb5b77a537d411`。
- GitHub Release：https://github.com/our16/dsh-agent-runtime-dock/releases/tag/v1.5.2 （非 draft / 非 prerelease），附件 `dsh-agent-runtime-dock-1.5.2.tgz`（245,279 B，SHA-256 `353dbc…d411`）。
- 插件索引 issue 更新：https://github.com/polang233/dsh-plugin-index/issues/1321#issuecomment-8115509225 （issue 正文的补充信息同步为 1.5.2；issue 仍 OPEN，待索引维护者复核）。
