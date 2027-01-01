# Changelog

本文件记录 `dsh-agent-runtime-dock` 的版本变更；各阶段设计、验收证据与测试明细统一保留在 `docs/` 下的对应报告中。

## 2.1.1 — 2027-01-01

2.1.1 为 2.1.0 的设置页 UI 补丁：明确 native (`dsh`) 驱动的内置子代理语义，避免与插件注册的 Core 开关混淆。

- **设置页 native 驱动卡片**：显示非交互「内置子代理」徽标（提示：官方内置子代理 `spawn` / `fork`，始终可用、不可取消）。native 子代理由官方 `dsh-subagent-spawn-in-process` / `dsh-subagent-fork-in-process` 提供并随官方 `dsh-base` bundle 默认挂载；插件不为 native 注册 Provider，因此该卡片保持无开关是正确的所有权边界（设计决策 D6：不重复注册官方已有 Provider）。
- **测试**：`test/management/console-ui.test.mjs` 覆盖 native 徽标渲染（非交互、无 `data-subagent-enabled` 开关）与 claude 开关行为回归。

## 2.1.0 — 2027-01-01

2.1.0 为 Subagent 自选 Core Loop 版本：父会话可以把子任务显式委托给其他已注册 Agent Core（Claude Code / OpenCode），生命周期、容量与结果投递仍完全由官方 `ctx.subagents` 管理；插件只提供 Provider 适配与一个薄的选择工具。

- **通用 Subagent Core 层**：新增 `src/subagent/`（`profile` / `provider` / `selector` / `registration` / `errors` / `driver-adapter`），与任何具体 Driver 解耦——新增一个可被 Subagent 选择的 Core 只需提供 `adapter.run({ request, profile, parentCore })`；通用测试不导入任何 ACP 模块，也不启动 ACP 进程。
- **`subagent_core` 选择工具**：单一入口 + 每个 Core 的场景说明（`description` / `whenToUse` / `avoidWhen` / `selectorVisible`），在注册时编译进模型可见的工具 schema；`core` enum 只来自已启用且 Provider 已注册的 Profile。选择是模型显式决策：硬校验（Subagent 启用、父 Core 白名单、Provider 存在、可用性）失败返回明确错误，不自动换 Core、不自动回退。
- **Claude / OpenCode 子代理接入**：driver-backed adapter 通过现有 Driver 创建短生命周期子 DSH Session（`origin: subagent`、`parentSession` 指向父会话），复用模型绑定、Host Tool Bridge、审批与 Transcript 投影，任务结束 dispose，不登记为官方 Subagent catalog 子会话；官方同名 Provider 优先，插件不覆盖已有注册。
- **父 Core 白名单与运行时开关**：`allowedParentCores`（含 `native` 与通配符）校验发起会话的 Core，父 Core 未知时按不允许处理；`subagentCoreSelection.enabled` 全局开关；设置页每个支持子代理的驱动卡片提供「允许作为子代理」开关（持久化在 `ui-config.json` 的 `subagentEnabled`），运行时注销/恢复对应 Provider 并重建选择工具，已启动的 activation 不回溯；设置页状态改为默认 2 秒自动刷新。
- **启动期竞态修复**：公开入口在动态导入 DSH 依赖插件前先同步安装 boot factory；`session-auto-resume` 在插件捕获官方 AgentLoop 期间调用 `ctx.agents.resume()` 不再得到 `no agent factory registered`。
- **ACP Core（实验性，不在本版本支持范围）**：ACP Driver / CoreSubagentProvider 适配代码随包发布，仅在显式配置 `acp.cores` 时启用；ACP 设计文档仍为草案（[2.1 ACP 设计](./2.1/acp-core-subagent-design.md)）。本版本仅承诺通用 Subagent 自选 Core（Claude / OpenCode）。
- **验证**：通用单元/契约测试 16/16；真实 DSH 0.4 宿主上的 generic、Claude（parent/target）、OpenCode（parent/target）E2E 全部通过；完整套件 531/532（1 个真实 Pi 模型测试需 `DSH_LIVE_PI_E2E=1` 显式开启，默认跳过）。详见 [2.1 验证报告](./2.1/subagent-core-selection-validation.md)。

## 2.0.5 — 2026-12-29

2.0.5 为插件图标发布版本（2.0.2 之后的图标专项版本）：新增 DSH 大鲸鱼领队 + 外部 Agent Core 小鲸鱼漩涡 SVG 图标，并固化后续图标更新规则。

- **新增插件图标**：`dsh-agent-runtime-dock/icon.svg`（256×256，约 15 KiB，扁平暖米色底）——中心固定为 DSH 蓝色大鲸鱼，外围漩涡队列当前包含 Claude、OpenCode、Pi 与一个未来 Core 占位小鲸鱼；每条小鲸鱼带品牌徽标。
- **包元数据**：`package.json` 增加 `"icon": "./icon.svg"`、`exports["./icon"]`，并将 `icon.svg` 纳入 `files`；npm 包内可直接读取图标。
- **图标更新规则**：新增 [`docs/icon-update-guide.md`](./icon-update-guide.md)，记录当前槽位参数、徽标来源、新增 Core 时的占位替换/统一缩放流程（DSH 主鲸鱼固定不变）、包与插件索引读取要求及设计红线。
- **验证**：`npm pack --dry-run` 确认包内包含 `icon.svg`；默认测试套件通过。

## 2.0.2 — 2026-12-29

2.0.2 为 2.0.1 的运行时兼容性与设置页体验补丁：取消 Claude Code / OpenCode 版本号强校验，并展示驱动安装状态。

- **不再强校验 OpenCode / Claude Code 运行时版本**：`CLAUDE_VERSION_SUPPORT` / `OPENCODE_VERSION_SUPPORT` 仅保留已验证版本信息，不再按版本号拒绝调用（DSH 宿主版本门禁保持不变）；OpenCode 模型适配器移除 `testedVersions` 版本门禁，OpenCode Driver 移除 SDK/CLI 版本校验，只要能加载并调用即可启动。
- **驱动安装状态小点**：Agent Runtime 设置页已注册驱动卡片在图标旁展示状态点——已安装为绿色、未安装为灰色；`dsh` Native 始终为已安装，Claude/OpenCode 通过运行时 CLI 发现结果判断（不启动进程、不做版本探测）。
- 更新版本支持测试、管理台状态测试、客户端渲染测试与错误提示/README 文案。

## 2.0.1 — 2026-12-28

2.0.1 为 2.0.0 的稳定性、安全与兼容性补丁：补齐失败资源回收与 rebind 回滚，收紧控制面认证，OpenCode 空白会话切换改为首条消息懒启动，Claude 改为基于配置 baseURL 请求 `/v1/messages`（不再按 URL 形状拒绝双协议网关），并支持 Claude/OpenCode 均不安装外部 CLI。

- **资源与失败清理**：OpenCode 创建/恢复/reattach 失败统一 dispose 已发布 DSH handle；detached host 由 driver dispose 直接关闭；Dock `createAgent`/`resume` 在 invalid handle 时释放 handle；`createExternalAgentHandle` 初始化失败关闭 SessionData/scope。
- **rebind 下沉**：空白会话切换移入 `AgentRuntimeDock.rebindBlankSession()`，修复 sessionData open 失败无回滚，plugin 只注入 blank/openData/recreate/isLive hooks。
- **安全加固**：console-server 无 token 改为 fail-closed、`timingSafeEqual` 比较、移除 UI URL query token；插件 UI API 拒绝跨站 POST 和非 JSON 写请求（403 `UI_API_FORBIDDEN`）。
- **契约与解耦**：`AgentRuntimeManager` 显式保存 `ctx` / `dock`；`boundMaxTokens` 改为 Runtime 通用 hook；`plugin` / `native-driver` / `link-store` 统一经 `importDshPackage()` 加载 DSH 包；同步修正 AGENTS/README/docs08 的过期口径。
- **OpenCode 空白会话懒启动**：`createFromData` 切换时只做 runtime/模型/凭证预检、提交 Model Binding 并写入 `nativeSessionId: null` 的 lazy Link；第一条消息才创建嵌入 host/SQLite/event stream/native session，并补写带真实 `nativeSessionId` 的 Link；未发送即切换/关闭不启动 host；空白 lazy 会话重启恢复会回退到安全的 blank 草稿恢复路径。
- **Claude 双协议网关端点预检**：`claudeEndpointCheck` 不再按 URL 形状拦截，任意合法 http(s) baseURL 均可继续；`buildClaudeModelEnv` 归一化尾部 `/v1` / `/v1/messages`，由 Claude Code 请求 `<base>/v1/messages`（Anthropic 消息格式）。仅非法/缺失 endpoint 预检失败，实际连通性交给真实网关响应；不依赖外部 CLI。
- **零外部 CLI 支持**：OpenCode Driver 在未安装 `opencode` CLI 时回退到随包 `@opencode/sdk` 版本 2.6.7，仍可创建/恢复/切换空白会话；Claude 使用随包 Claude Agent SDK，无需 `claude` CLI；外部 CLI 仅作为可选版本探测来源。
- **测试**：新增 P0/P1/安全/lazy 回归（OpenCode 失败清理、Dock invalid handle、lazy 首消息/首个 Link 刷新、lazy 空白 resume、UI CSRF、console fail-closed）。真实 DSH 0.4 套件与默认套件均通过。

## 2.0.0 — 2026-12-27

2.0.0 为 DSH **0.4.0-rc.1** 适配版本：支持范围改为 `>=0.4.0-rc.1 <0.5.0-0`，不再兼容 DSH 0.3（宿主范围不兼容变更，按 SemVer 升为 MAJOR）。内部 Driver 契约（`createAgent` / `resume` / `createFromData` / `dispose`）保持不变，改动集中在宿主边界：

- **宿主 Factory**：`AgentRegistry` 0.4 以 `AgentFactory.start(ownerCtx, request)`（`request.kind: 'create' | 'resume' | 'data'`）为唯一入口；`Dock.start()` 将其映射到内部 Driver 方法；`Native Driver` 将内部调用映射回捕获的官方 `factory.start`。`createFromData` 不再接受 `mode:'restore'`；持久化恢复统一走 `ctx.agents.resume({ resumeSessionId })`，Native Driver 对直接 data-restore fail-closed。
- **Factory Capture**：`DELEGATED_AGENTS_METHODS` 移除 0.4 已删除的 `register`（只保留 `enter`/`announce`）；factory 校验从 `createAgent/resume/createFromData` 改为 `start`；兼容金丝雀同步更新，并对 0.4 源码树返回 SUPPORTED。
- **外部 Agent**：`ExternalAgentFacade` 实现 0.4 `Agent.wake()`（排队消息恢复，对齐 `AgentLoop.wake()` 的 idle/pending/latch/disposed 语义）；审批/提问桥继承 0.4 `agent/paused` / `agent/resumed` 暂停态。**Steer/inject 消息可见性**：`ExternalAgentFacade._deliverOne()` 在 next-step 投递成功并 `inbox.claimById` 后写 `user/message`（`surfaceOp:'append'`），对齐原生 `AgentLoop.step()`；主 turn 消息仍由各 Driver `beginTurn` 投影写入。移除 Claude/OpenCode 投影里重复的 steered `user/message` 写入与 OpenCode `input.steered` 的 `message` 载荷，避免两处维护。
- **实机修复（0.4 Desktop）**：AskUserQuestion 通过 `ctx.get('userQuestions')` 访问服务，并按工具调用传 `wait: { callId }`（不同时传 `timeoutMs`），本地计时器仍通过 abort 信号执行超时；连续 priority-now steer 产生的中间 `error_during_execution`（`queued_turn_count>0`、`aborted_streaming`、`origin.kind:'human'`）不再误判为 `CLAUDE_EXECUTION_FAILED`；排队/steer 消息在会话记录中补齐 `user/message`，聊天界面可见。
- **版本与测试宿主**：`DSH_COMPAT_RANGE`、peerDependencies、native manifest 更新为 0.4；真实 DSH 测试宿主解析未打包的 0.4 包（`DSH_NODE_MODULES`），检测到 0.3 包时干净跳过；新增 `test/dsh-0.4-adaptation.test.mjs` 覆盖 capture / `Dock.start` / Native `factory.start` / `wake()` / question `wait.callId` / facade next-step `user/message`。
- **文档**：README/AGENTS/活动契约文档更新至 0.4.0-rc.1；0.3 历史验收报告保留为历史记录。客户端 projection store 补丁在 0.4 的 `discardRemovedProjections` 语义下需要实机回归（当前保留特征检测与整页重载回退）。

验证（2026-12-27）：默认无外部 0.4 宿主包 `node --test` 为 458 tests / 274 pass / 184 skipped / 0 fail；接入 DSH 0.4.0-rc.1 包后为 458 tests / 454 pass / 4 skipped / 0 fail（4 项跳过均为依赖 pi-ai 模型目录 / OpenCode CLI 的 E2E）；`test/dsh-0.4-adaptation.test.mjs` 两种模式下均 12/12 通过；兼容金丝雀对 0.4.0-rc.1 返回 `[SUPPORTED]`；`npm pack --dry-run` 成功。真实 DSH Desktop 0.4.0-rc.1 上已验证 Native/Claude/OpenCode 新会话与空白会话切换，并修复实机发现的三个问题：AskUserQuestion 的 `ctx.userQuestions` 未 inject 访问改为 `ctx.get('userQuestions')` 并使用 0.4 的 `wait.callId` 提问卡片；连续 priority-now steer 产生的中间 `error_during_execution` 不再被误判为 `CLAUDE_EXECUTION_FAILED`；排队/steer 消息通过 Facade next-step claim 写入 `user/message` 并在聊天记录中显示。最终重启后已确认排队/steer 消息正常显示；OpenCode 切换耗时明显改善（仍比 Claude 慢，本轮未记录精确毫秒值）。详见 [`2.0.0/acceptance-report.md`](./2.0.0/acceptance-report.md)、[`0.4/adaptation-report.md`](./0.4/adaptation-report.md) 与 [`0.4/follow-up-plan.md`](./0.4/follow-up-plan.md)。

## 1.5.2 — 2026-12-27

1.5.2 为 1.5.1 的兼容性修复与性能补丁：修复 Claude 续跑/steer 中间结果导致排队提示丢失与流式多工具投影错误、带图片消息在真实 DSH 宿主中无法送达外部 Runtime、以及 OpenCode 拒绝 DSH 声明的 `medium` reasoningEffort 导致无法切换的问题；默认关闭整轮 30 分钟执行超时（仍可显式配置），修复旧 steer 重启后自动复活，补齐 npm 包 MIT LICENSE 与仓库元数据，并缩短 OpenCode 首次切换/启动等待。验收见 [`1.5.2/acceptance-report.md`](./1.5.2/acceptance-report.md)。

### 修复

- **Claude 不再因中间 `result` 结束 turn 或关闭 query**：新增 `isClaudeNonTerminalResult`，识别恢复会话排空后台任务时的 `origin.kind === 'task-notification'` 结果，以及 steer 中止当前流后 `queued_turn_count > 0` 的中间成功结果；`ClaudeSessionRuntime._pump` 将其中间结果保留为 `plugin:agent-driver/claude-raw` 诊断记录并继续同一 query，等待真实用户提示的最终结果，不再丢失排队提示或产生无回复的 turn。
- **Claude 流式逐 block `assistant` 事件按 API 响应归并**：以 `message.id`（缺省 `uuid`）识别同一响应，共享同一 DSH step；在 `message_stop` / `user` / `result` / 新响应边界统一提交一次 `assistant/message` 并声明全部工具调用，不再重复切分 step 或把同响应的工具调用误判为 “Tool call did not produce a result”。非流式 `stop_reason` 非空的完整消息仍在到达时立即提交。
- **带图片/文件消息无法送达 Claude/OpenCode**：真实 DSH 宿主中插件未 inject `attachments`，Cordis 代理的 `ctx.attachments` 属性读取会抛出 「cannot get property attachments without inject」，导致 `send()` / `steer()` 在 `turn/start` 前失败、图片消息被 inbox 领取后丢弃且图像 steer 永不产生 `input.steered`。`readAttachmentBytes` 现优先使用未检查服务访问器 `ctx.get('attachments')`，再回退 `ctx.attachments`；Claude 与 OpenCode 的图片/文件输入同时修复。
- **OpenCode 拒绝 DSH 声明的 `reasoningEffort`（`opencode-go/deepseek-v4.1-flash@medium` 切换报错）**：`opencodeAllowedEfforts` 在模型提供 `metadata.reasoningEfforts` 时改用 DSH 模型目录声明的 effort 集合（排除 `off`），不再与固定的 `low/high/max` 白名单取交集；`medium` 现映射为 `variant=medium`（openai-compatible 请求体 `reasoning_effort:'medium'`），通过切换预检；无 metadata 时仍回退 `low/high/max`。
- **旧 steer 在重启后被当作 inject 自动注入新 turn**：用户 steer 因投递失败停在 next-step，重启后进程内 `_modes` 丢失，原用户 steer 会被当作 `inject` 注入之后任意新 turn（表现为只问“图片里面写了什么”，助手却自动开始排查旧报错）。恢复会话时现取消带 `rpcId` 的旧客户端用户 steer（durable discarded、不唤醒、不注入），非客户端 next-step 上下文仍按原语义保留；同一进程内新的唤醒 turn 也会丢弃之前残留的 steer-mode next-step，防止旧任务在后续 turn 自动复活。
- **默认取消整轮 30 分钟执行超时**：Claude 与 OpenCode driver 的默认 `executionTimeoutMs` 由 `30 * 60_000` 改为 `0`（默认不设整轮上限），长任务可持续运行到用户停止、宿主 dispose 或模型/工具自身报错；仍支持显式正整数覆盖（`claude.executionTimeoutMs`、`openCode.executionTimeoutMs`）。模型请求、审批、steer/reconcile 等局部超时不受影响。
- **npm 包补齐许可证与仓库元数据**：新增 `dsh-agent-runtime-dock/LICENSE`（MIT，与仓库根 `LICENSE` 一致）；`package.json` 增加 `repository`（`directory: dsh-agent-runtime-dock`）、`homepage`、`bugs`，并将 `LICENSE`、`README.en.md` 纳入发布文件；README 补充仓库、npm 与许可链接。

### 性能与启动

- **OpenCode 最近检测复用**：`AgentRuntimeManager` 缓存完整检测结果（含配置快照与可执行文件 mtime/size，TTL 由调用方指定，OpenCode 创建/切换为 5 分钟）；配置变更、可执行文件替换、TTL 过期或禁用探针时失效。切换/创建不再重复 spawn CLI 版本探针。
- **OpenCode 空白会话 rebind 延迟 Host Tool Bridge 启动**：`createFromData` 在后台启动 MCP 握手，rebind 立即返回；首个 `send()` 前等待同一 `start()` 就绪，失败保持原 `OPENCODE_HOST_TOOL_BRIDGE_FAILED`；连接确认前 250 ms 快速轮询，`dispose()` 等待进行中的启动收敛。
- **OpenCode 检测预热改为客户端就绪信号**：UI API 新增可选 `onStateRequest` 钩子，客户端首个 `GET /state` 后后台运行一次 `detectRuntime('opencode')`（受 `openCode.prewarm` 控制），配合最近检测缓存让首次切换直接复用，避免与插件启动首屏竞争。
- **启动 GC 只扫描 launcher 前缀**：`gcStaleTempDirs` 仅检查 `dsh-runtime-launch-*` 目录，不再枚举系统临时目录中的无关条目。

### 测试与文档

- 新增 `test/drivers/claude-nonterminal-results.test.mjs`（B2 resume / steer 两项）；`test/drivers/claude-tool-display.test.mjs` 新增流式多工具响应合并用例；新增 `test/management/runtime-detection-cache.test.mjs`（缓存复用/失效与客户端首次 `/state` 预热）；`test/drivers/opencode-piai-e2e.test.mjs` 的 O11 覆盖延迟握手、检测复用与首个 `send()` 等待 Host Tool 快照；`test/management/state-gc.test.mjs` 增加无关临时目录跳过断言；`test-support/claude.mjs` 支持指定 `messageId`。
- `test/drivers/claude-multimodal.test.mjs` 新增 “attachment service resolves through ctx.get when ctx.attachments needs an inject”；`test/management/model.test.mjs` 新增 DSH 声明 `medium` → variant 用例并更新 minimax-m3 variants；`test/drivers/opencode-piai-e2e.test.mjs` 的 O11 默认场景改为真实 DSH 目录的 `@medium` 并断言请求体 `reasoning_effort='medium'`。
- `test/drivers/external-agent-facade-inbox.test.mjs` 新增两项：重启后恢复的旧客户端用户 steer（带 `rpcId`）被丢弃且不注入后续 turn；同进程内失败 steer 在后续唤醒 turn 前也被丢弃，不再回放。
- `test/drivers/claude-control.test.mjs` / `test/drivers/opencode-control.test.mjs` 新增默认 `executionTimeoutMs === 0` 断言；Claude host-tool session/e2e 的显式 timeout 回归保持通过。
- 全量 **445/445 pass（0 fail、0 skip，43.14 s，Node 24.22.3）**；新增 `docs/1.5.2/acceptance-report.md`；README、docs/10 与协议文档同步 1.5.2。

## 1.5.1 — 2026-12-26

1.5.1 为 1.5.0 的交互修复与性能补丁：移除切换驱动后的整页重载（不再出现 “Loading plugins...” 整体 loading），并预热 OpenCode 嵌入式 SDK 导入以缩短首次切换到 OpenCode 的等待。验收见 [`1.5.1/acceptance-report.md`](./1.5.1/acceptance-report.md)。

### 修复

- **驱动切换不再整页重载**：用 DSH 客户端 projection store 保留方案替代 1.5.0 的 `window.location.reload()`。在 `session-driver` POST 前标记本次 Session；仅对由插件 rebind 触发的 `SessionManager.handleSessionRemoved` 保留旧 projection store（其余移除行为不变），重建后 Session 的 baseline / control frames 落回同一 store，`ModelDirectory` 等既有 projection face 原地更新。模型选择器仍正常刷新，但不再出现 “Harness / Loading plugins...” 全页加载。
- 特征检测失败（DSH 客户端内部结构不含 `sessions.manager.projectionStores` / `handleSessionRemoved`）时，自动回退到 1.5.0 的 guarded reload + `sessionStorage` 错误提示恢复；非空白会话拒绝、同驱动 no-op、默认驱动变更仍不重载。客户端 `inject` 增加 `sessions`（仅用于该保留守卫）。
- **OpenCode 首次切换提速**：插件启动后默认延迟 800 ms 在后台预热 `@opencode/sdk` 动态导入（只加载模块，不创建 host/DB/临时目录；`node:test` 默认关闭，可用 `openCode.prewarm` / `openCode.prewarmDelayMs` 配置）。`loadOpenCodeSdk()` 失败后可重试，不再永久缓存 rejected promise。隔离实测（真实 DSH 宿主 + 真实嵌入式 OpenCode 2.6.7，mock LLM 不请求）：首次 `native → opencode` **2885 ms → 602 ms（预热后）**，后续 **246–290 ms**；`@opencode/sdk` 冷导入约 2158 ms。

### 测试与文档

- `test/client-icons.test.mjs` 增至 14 项：新增 projection store 保留、既有 face 更新、非标记移除仍删除、回滚标记场景不重载、内部结构缺失时回退 reload；`test/management/console-ui.test.mjs` 更新客户端 inject 为 `['slots', 'sessions']`。
- 全量 **436/436 pass（0 fail、0 skip、约 37.4 s，Node 24.22.3）**；新增 `docs/1.5.1/acceptance-report.md`；README、docs/10 与协议文档同步 1.5.1。

## 1.5.0 — 2026-12-26

1.5 为向后兼容的驱动选择修复与体验版本：解决 1.4.0 中「opencode-go 模型切到 Claude Code 提示不支持」与「切换驱动后 DSH 模型选择器卡在旧模型」两个问题，并为 core（驱动）选择器增加品牌图标。验收与发布结果见 [`1.5/acceptance-report.md`](./1.5/acceptance-report.md)。

### 修复

- **Claude Code 支持 OpenCode Go 模型（Anthropic 网关路由）**：Claude 模型适配器对 `opencode-go` 官方网关端点（`https://opencode.ai/inference/go/*`）自动改走 OpenCode Go 的 Anthropic Messages 网关 `https://opencode.ai/inference/go/anthropic`（OpenCode 官方 Claude Code 文档：Console 会为原生不是 Anthropic 协议的 Go 模型做协议转译）。DSH 的 provider/model/参数/凭据引用仍由 Model Resolver 与 Session Model Binding 解析并提供；Binding 快照继续保存 DSH 原始模型配置（endpoint 仍为 `.../go/openai/v1`），恢复与 `secretRef` 刷新按同一身份比较。Claude 启动环境在该网关下仅注入 `ANTHROPIC_AUTH_TOKEN`（不写 `ANTHROPIC_API_KEY`），并将 `ANTHROPIC_MODEL` 与 `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL` 设为所选 Go 模型，避免 Claude Code 的 haiku/后台任务使用 Anthropic 模型 id。用户自定义的非 `opencode.ai/inference/go/*` endpoint 与其他 provider 仍 fail-closed（`CHECK_ENDPOINT`）；UI 错误提示同步说明。上游已知限制：OpenCode Go Anthropic 网关对部分模型（如 `deepseek-v4.1-flash`）会忽略 `output_config.effort`（anomalyco/opencode#60530），Claude 的 effort 可能不生效但请求可完成；未使用真实付费凭据做线上验证。
- **切换驱动后模型选择器卡在旧模型**：根因是空白会话 rebind 会 dispose 旧 Agent 并对同一 Session `createFromData`，DSH 客户端 `handleSessionRemoved` 因而删除该 Session 的 projection store，而 `ModelDirectory` 仍持有旧的 `modelSelection` projection face；host 后续追加的 `model/selection` 已写入日志但选择器 UI 收不到。客户端现于真实驱动切换成功后延迟约 250 ms 自动 `window.location.reload()`，重建 projection store 与模型选择器。失败的 rebind 若已回滚并重建 Session，同样重载，并把原错误/中文提示暂存 `sessionStorage` 在重载后恢复（可关闭；不串用其他 Session 的提示）。同驱动 no-op、未触发重建的失败、默认驱动变更不重载；DSH 草稿本身跨重载持久化。服务端回滚错误新增 `details.sessionRecreated: true` 标记供客户端判断。
- **core（驱动）选择器图标**：`client.js` 内联 Simple Icons 品牌图标（无运行时网络请求、无新依赖）：`dsh`/native → DeepSeek 蓝色鲸鱼（`#4D6BFE`），`claude` → Claude 星芒（`#D97757`），`opencode` → OpenCode mark（`currentColor`）。展示于会话驱动 chip、驱动下拉菜单、Settings 默认驱动选择器、已注册驱动卡片与会话选择列表；图标 `aria-hidden`，保留锁定图标、文本标签、箭头与错误提示。
- **错误提示更新**：Claude 端点不兼容提示改为说明 `opencode-go` 官方端点会自动走 Anthropic 网关，只有自定义 baseURL 或其他非 Anthropic 端点才失败。

### 测试与文档

- 新增 `test/drivers/claude-opencode-go-e2e.test.mjs`（真实 DSH 宿主 + 真实 pi-ai 目录 + fake Claude SDK）：`opencode-go/deepseek-v4.1-flash@high` 空白会话经 UI API 切到 Claude 成功；fake SDK 收到 `ANTHROPIC_BASE_URL=https://opencode.ai/inference/go/anthropic`、`ANTHROPIC_AUTH_TOKEN`、模型别名、`effort=high` 与 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`；mock turn 完成；默认 resume 通过；空白会话 `claude → native` 往返后 host `model.select` 与 projection 更新。
- 新增 `test/client-icons.test.mjs`（11 项）：品牌图标、reload 时序/守卫、成功/失败/回滚/同驱动 no-op/默认驱动变更，以及错误提示跨重载恢复与关闭。
- 更新 `test/management/model.test.mjs`、`test/management/ui-api.test.mjs`、`test/drivers/opencode-piai-e2e.test.mjs`：OpenCode Go 网关兼容性、SDK env、自定义端点仍 fail-closed、回滚 `sessionRecreated` 标记与提示文案。
- 全量 **433/433 pass（0 fail、0 skip，约 38 s，Node 24.22.3）**；README 与 `docs/1.5/acceptance-report.md` 同步至 1.5.0。

## 1.4.0 — 2026-12-26

1.4 为向后兼容的恢复语义、Facade 契约与 OpenCode 能力加固版本；1.3.0 记录保留在下文。完整验收证据与最终测试数字见 [`1.4/acceptance-report.md`](./1.4/acceptance-report.md)，Spike 结论见 [`1.4/spikes/`](./1.4/spikes/)。

### 恢复语义与 Binding（O1 / O2 / O7）

- **恢复只认最近成功 Binding（O1）**：Claude/OpenCode 的 `model.current()` 优先级改为“本进程 live `model.select` → 最近一次成功提交的 Model Binding”，跨进程恢复不再读取/重试历史未提交或失败的 `model/selection`；同一进程切换失败后仍可在下一 turn 重试。`runtime.snapshot()` 新增只读 `ignoredPendingSelection` 诊断。
- **Binding-first 恢复（O2）**：历史会话恢复以已有 Binding 为兼容性/凭证基线；DSH 当前默认配置不可解析或已切换为其它模型时不再阻断；仅同模型身份且 `secretRef` 变化时刷新凭证引用，模型/endpoint/参数保持快照；`resolveForSession` 返回只读 `credentialRefresh: refreshed|skipped|unavailable`。
- **显式配置刷新（O7）**：新增 `manager.refreshSessionModelBinding({ sessionId, runtimeId, driverId, selection? })`（仅管理 API，无 UI/HTTP 入口）；仅允许同 provider/model 刷新 endpoint/参数/`secretRef`，写 `bindingMode:'switched'` + `refreshReason:'explicit-config-refresh'`，失败不改 Binding；Claude 下一 turn 采纳新配置，OpenCode 在配置指纹变化时按 O5 复用或在需要时重建宿主；默认恢复继续冻结。
- **显式选择 no-op 边界**：同进程与当前 live/初始 Binding 相同为 no-op；新进程再次选择与日志残留未提交值相同的值会重新追加 `model/selection` 形成新意图；非法/写入失败不改变内存选择且可重试。

### 模型切换事务（O4）

- 新增共享协调器 `src/management/model-switch.mjs`：`previewModelSwitch`（配置解析 + 适配器兼容性 + `secretRef` 存在性，无写入/无 secret）、`resolveModelSwitchCredential`（瞬时凭证）、`commitModelSwitch`（版本化 Binding 提交与校验）、`summarizeModelBinding` / `modelConfigFingerprint`。
- Claude 与 OpenCode 的创建预检和 turn 切换统一委托该协调器；Driver 仍抛 `CLAUDE_MODEL_BINDING_FAILED` / `OPENCODE_MODEL_BINDING_FAILED`，并在 `details.causeCode` 保留 `MODEL_*`；失败时旧 Binding/Link/Runtime 保持不变、不发送错误模型请求。

### ExternalAgentFacade 官方契约（O3）

- 新增 `src/runtime/durable-inbox.mjs`：从 `agent/inbox/spliced` 增量 fold 持久 inbox（语义对齐 DSH 0.3.0-rc.5 官方 `inbox` 投影），实现 `nextTurn/nextStep`、`clear/append/prepend/replace/remove/splice`、claim 与 `restoreInterrupted`；队列跨重启保留，中断 claim 回到 `next-turn`。
- `ExternalAgentFacade` 完整实现 inbox、`followup/steer/inject/send` 路由矩阵、`cancel(cause,{keepInbox})`、`whenIdle()`、`runMaintenance(task)`（真正 idle 同步认领；忙时同步抛 `AgentBusyError` / `AGENT_BUSY`；维护期间 status 保持 `idle`）、只读实时 `options` Proxy（provider/model/reasoningEffort 取 `model.current()`，maxTokens 取当前有效 Binding 参数，不含 secret）。
- 逐消息发出 `agent/inbox/inserted|claimed|discarded` live 事件；取消后提交的唤醒输入改路由到 `next-turn` 并在活动收敛后开新 turn；rc.5 无 `wake()`，不定义/不伪造。
- Claude/OpenCode 的 `lifecycle.maintenance` 更新为 `true`。

### OpenCode 能力与一致性（O5 / O6 / O9）

- **多模型复用（O5）**：同一 provider/endpoint/凭证/package 下，创建宿主时 best-effort 从 DSH 模型列表（`llm.listModels`，带超时/上限）预置同 provider 模型目录；目标 model/variant（及 `limit`）匹配时在当前宿主内 `sessions.switchModel` 并提交 Binding，不重建宿主/不复制 SQLite；提交失败 best-effort 回滚原生模型。跨 provider/endpoint/凭证/协议、未预置模型或 variant 不允许时继续走安全重建路径；`runtime.snapshot()` 暴露非敏感 `hostCatalog` 摘要。
- **`reasoningEffort` → variant（O6）**：OpenCode 2.6.7 的 `low/high/max` 实测映射为 `model.variants[id]`（openai-compatible → `settings.reasoningEffort`；anthropic-compatible → `settings.effort`），create/switch/restore 均生效；恢复时按原生模型/variant 对齐，避免 `switchModel` 丢失 variant；不支持值在 adapter 预检以 `CHECK_REASONING_EFFORT` fail-closed；`capabilities.models.effort: true`。
- **`callIdCorrelation` / L2（O9）**：原生工具/原生审批的 `data.id` / `permission.asked.source.id` 与 DSH `tool/call.callId`、`tool/result.message.toolCallId`、assistant `tool-call.id`、`approval/asked.callId` 对齐；`permissions.callIdCorrelation: true`，`deriveCompatLevel` 推导 OpenCode 为 **L2**。Host Tool（MCP）仍无原生 callId：保留 `ocCallId:null` / `ocCallIdBinding:'unavailable'` 与独立 `dshCallId`，不按 name/FIFO 配对。

### 新会话选择驱动与失败提示（O11）

- `RuntimeModelResolver` 在既有来源（profile/defaultBaseURL/baseURLEnv/known defaults）没有 endpoint 时，best-effort 读取已安装 `@earendil-works/pi-ai` catalog 的 per-model `baseUrl` 与 `api`（写入非敏感 `metadata.protocol`）；导入失败优雅降级。
- OpenCode adapter 支持 `opencode-go`；按协议（`metadata.protocol` 或 `/anthropic` 路径）选择 `anthropic-compatible` / `openai-compatible` provider package。
- UI API 失败响应新增可操作中文 `hint`（`error.hint` 与 `details.hint`），覆盖模型不兼容/参数不支持/凭证缺失/配置不可用/驱动锁定等；客户端 Settings 与 Session 驱动 chip 显示可见、可关闭的 `role=alert` 提示（不再仅 `title` 中的 `⚠`），不泄露 secret。
- 空白会话在 DSH 当前模型为 `opencode-go/deepseek-v4.1-flash@high` 时可选 OpenCode 并完成 mock turn；Claude 对 OpenAI 协议模型继续 fail-closed，明确提示换用 Anthropic 协议模型或其它驱动，并回滚 native 保持可发送。

### 临时/状态目录 GC（O8）

- 新增 `src/management/state-gc.mjs`：launcher 临时目录写入非敏感所有权标记（插件名/pid/createdAt/sessionId 摘要）；启动时仅清理带合法标记、超过 TTL（默认 1h）且 owner 进程已退出的目录；OpenCode state root 下清理过期且创建进程已退出的 `*.tmp-<pid>`，以及未被 DSH Session/live handle 引用的空状态目录；不删非空会话目录/未标记目录/非插件目录。
- 受控清理 `cleanupSessionState`：仅当 DSH Session 不存在且无 live handle 时删除，校验 stateRoot 内路径、拒绝穿越与符号链接、Windows `EBUSY/EPERM/EACCES/ENOTEMPTY` 重试；清理失败 best-effort 返回报告。
- `plugin.mjs` 启动接线（`management.gc` 可配置；`node:test` 下默认关闭，仅隔离 `gc.tempRoot` 显式启用）；**不会自动删除历史生产残留目录**。

### 文档与测试

- 同步 `docs/10-standard-agent-driver-interface.md`、`docs/protocol/agent-driver-interface.md`、`docs/protocol/agent-event-mapping.md` 的恢复语义、Binding-first、inbox/事件、显式刷新、OpenCode 复用/effort/callId 能力矩阵与诊断字段；新增 `docs/1.4/acceptance-report.md` 与 Spike 报告（`docs/1.4/spikes/`）；README 更新至 1.4.0。
- 新增/更新回归：`model-switch.test.mjs`、`state-gc.test.mjs`、`model-selection-controller.test.mjs`、`claude-model-recovery.test.mjs`、`opencode-model-recovery.test.mjs`、`opencode-piai-e2e.test.mjs`、`external-agent-facade-contract.test.mjs`、`external-agent-facade-inbox.test.mjs`、`external-agent-facade-opencode-routing.test.mjs`、`opencode-approval.test.mjs` 等；全量 **420/420 pass（0 fail、0 skip，约 37s）**，详见 `docs/1.4/acceptance-report.md`。
## 1.3.0 — 2026-12-26

- **OpenCode 会话级模型切换**：实现 `OpenCodeModelSelectionController` 与 `agent.model.current/select`，`select` 只持久化 `model/selection`，下一 turn 在 `prepareTurn()` 中经 Model Resolver / Adapter / 凭证预检后生效；首次创建支持显式 `agentOptions` 模型选择。
- **嵌入式 SDK 切换事务**：切换时克隆当前 SQLite 状态到新的隔离数据目录，创建新 `@opencode/sdk` 宿主并用 `session.switchModel` 切到目标模型；全部预检与宿主准备完成后再提交 Model Binding，失败时释放新资源并保持旧 Host / Binding 不变；恢复/重启时按 DSH Binding 对齐原生会话模型。
- **能力与测试**：`capabilities.models.selection: true`；新增 mock LLM 验证（下一 turn 切换、失败 fail-closed 与恢复、活动 turn 期间延后生效与多会话隔离、dispose 后恢复保留切换模型）；全量测试 **356/356** 通过。

## 1.2.0 — 2026-12-26

- **标准 Driver 基础接口**：新增 `src/drivers/standard-driver.mjs`（`StandardAgentDriver` / `StandardDriverRuntime` / `STANDARD_DRIVER_METHODS`），统一校验 Driver manifest 并约束 `createAgent` / `resume` / `createFromData` / `dispose` 与运行时 SPI；`ClaudeDriver`、`OpenCodeDriver` 及 `ClaudeSessionRuntime` 继承该标准接口，包入口导出 `./drivers/standard`。
- **OpenCode Driver 切换为官方嵌入式 SDK**：使用 `@opencode/sdk@2.6.7` 进程内宿主替代每 Session 的 `opencode serve` 子进程 + HTTP/SSE；不再创建本地 HTTP 端口、server 密码或子进程，事件通过 SDK `events.subscribe()` 迭代器接入原有事件适配器，Link 记录 `runtimeMode: 'sdk'` 与 `sdkVersion: '2.6.7'`（不再写 `serverPid`/`port`/`serverEndpoint`）。
- **保留并适配现有能力**：隔离配置/数据库目录、临时凭证仅在内存配置中瞬时注入（不落盘、不入日志/Link/Binding）、SDK 客户端响应适配层继续支撑审批 / 问题 / Host Tool MCP Bridge、`steer` / `inject` / `interrupt` / `cancel`（保留调用方取消原因）、in-process detach/reattach 与基于 SQLite 持久化的重启恢复。
- **依赖**：新增 `@opencode/sdk@2.6.7`；其完整依赖树安装体积约 305 MB，含 `effect`、`@opencode/core`、`@opencode/server` 与原生模块可选依赖，Node 24+ 已验证可运行。
- **测试**：新增标准 Driver 契约测试；更新 OpenCode 测试以适配嵌入式 SDK（无 server 进程、SDK updateSession、事件流断开模拟）；OpenCode 54/54、Claude 144/144、相关管理/插件测试通过。

## 1.1.1 — 2026-12-26

- **修复空白会话切换 Driver 失败后消息卡在“发送中”**：`createFromData` 在 Driver 预检失败或返回非法 handle 时防御性关闭 `SessionData` 写句柄；失败重绑回滚到原 Driver 时透传 `setup` 并正确恢复 Driver 选择，不再因 `SessionAlreadyOwnedError` 留下无 live Agent 的孤立会话。
- **修复历史会话显示“会话不可用”的相关触发路径**：冷历史会话在内存中尚未加载 Persisted Link 时保持 Driver 选择锁定，服务端拒绝为非空白会话写入 Driver 选择；失败重绑回滚后重新公告 live 会话，客户端可清除 removed 状态。
- **回归测试**：补充 `createFromData` 失败关闭、live handle `setup`/`meta` 跟踪、真实 DSH 宿主插件失败重绑回滚、冷历史会话锁定等用例。

## 1.1.0 — 2026-12-26

- **DSH 宿主版本门禁**：`@deepseek-ai/dsh-agent-loop` 要求 `>=0.3.0-rc.5 <0.4.0-0`；范围外或无法识别版本时 fail-closed，插件拒绝加载（不注册任何服务 / Driver / Factory）。
- **CLI 版本支持范围**：新增共享 `version-support.mjs`，管理台与原生设置页展示各 Runtime 的 CLI 支持范围与已验证版本；检测版本超出范围时明确提示“此版本不适配”。
  - Claude Code：`>=2.1.0 <2.2.0-0`（已验证 `2.1.358`）
  - OpenCode：`>=2.6.7 <2.7.0-0`（已验证 `2.6.7`）
  - Pi：尚未实现，不支持任何版本
- **Agent Runtime 设置页 UI**：默认驱动下拉从原生 `<select>` 改为适配暗色主题的自定义 listbox（portal 定位、键盘导航、ESC / 点击外部关闭、ARIA 状态），驱动卡片展示 CLI 支持范围。
- **文档**：插件 README 精简为当前能力、使用方式与版本范围；版本历史移入 `docs/CHANGELOG.md`。

## 1.0.1 — 2026-12-26

- 对齐 OpenCode / Claude 的 reasoning、工具调用卡片、`tool/call` + `tool/result` 投影与 transcript / activity 重建；共享 tool-card 格式化模块。
- 稳定 live tool-card 测试与既有回归。

## 1.0.0-alpha.1 — 2026-12-26

- 完善 npm 发布元数据与包内容配置（`publishConfig`、`files` 等）。
- 同步 M4-L2.2 模型绑定验收文档状态。

## 1.0.0-alpha.0 — 2026-12-26

首个统一发布，覆盖 M1–M4 已验收能力：

- **M1**：Factory Capture、唯一 `AgentFactory`、Native Driver、Session Link 持久化与恢复。
- **M2**：Runtime Registry、CLI Discovery、八态 Runtime Health、DSH Model Resolver / Adapters、Model Binding、Runtime Launcher、独立 loopback 管理控制台。
- **M3**：`ExternalAgentFacade` 与 OpenCode Driver（`opencode serve` v2 API + SSE、Host Tool Bridge、审批 / 提问 / 输入 / 控制桥、稳定性与故障注入验证）。
- **M4 Claude Driver**：官方 `@anthropic-ai/claude-agent-sdk@0.3.358`；L1、L2.1 Host Tool Bridge、L2.2 模型绑定与推理强度、L2.3 跨进程恢复实现；steer / inject、Question Bridge、图片 / 文件、受控 hooks / MCP / plugins、工具卡片与推理投影。
- **DSH 原生 UI**：`Agent Runtime` 设置页、会话头部 / 输入栏驱动切换 chip 与暗色驱动菜单。

> 详细阶段报告与验收证据见 [`m2/README.md`](./m2/README.md)、[`m3/README.md`](./m3/README.md)、[`m4/README.md`](./m4/README.md) 及 [`01-agent-driver-contract.md`](./01-agent-driver-contract.md)。
