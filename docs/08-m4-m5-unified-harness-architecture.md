# M4/M5 Unified Harness Completion Architecture

> **历史文档**：以下内容基于 DSH 0.3 时期的设计决策；当前 0.4 适配状态与能力以 `docs/2.0.0/acceptance-report.md` 和当前源码为准（Pi Driver 仍未实现）。
>
> **文档性质**：正式架构设计文档（design-only）。本轮**不修改任何生产代码、测试代码或 profile 配置**；仅输出统一契约、模块依赖、阶段重规划与验收标准，决策冻结版 v2；实施顺序为阶段 A–G。
> **版本**：决策冻结版 v2 · 2026-12-25（Asia/Shanghai）
> **目标宿主**：DSH `0.3.0-rc.5`（Desktop `app.asar` 实测）；Contract `0.1.0`。
> **本轮最终目标**：以 DSH 完整替代原生 Harness 的能力——**Claude 完整交互能力 + Pi Driver + M5 多 Driver 统一体验**，且分阶段实现、分阶段验收，不允许把功能揉进一个大版本。
> **调研基线**：`docs/00`–`07`、`docs/schemas/*`、`docs/m2/*`、`docs/m3/*`、`docs/m4/*`、`dsh-agent-runtime-dock` 源码、DSH 0.3.0-rc.5 安装包类型/源码、本机 Pi Runtime `@mariozechner/pi-coding-agent@0.49.3`。

---

## 0. 执行摘要与事实基线

### 0.1 治理口径与仓库事实（严格区分）

**治理口径（本轮唯一生效的实施范围）**：

| 范围 | 决策 |
|---|---|
| 阶段 A 实际验收 | **仅 M4-L2.2 P1**（Session Model Binding、Secret Isolation、Binding Recovery、Turn Lifecycle、Adapter Contract）；门禁为 P1 独立审查通过 |
| P2–P5 | 纳入总体路线图，**暂停实施**，不作为本轮前置条件；后续按统一 Model Contract 规划 |
| L2.3（Cross-process Native Session Resume） | 纳入总体路线图，**暂停实施**，不作为本轮前置条件 |
| 后续模型能力 | 按统一 Model Contract 规划；DSH 模型配置始终是唯一来源 |

**仓库事实（仅为审计事实，不改变治理口径）**：

| 项目 | 事实 | 证据 |
|---|---|---|
| 分支/提交 | `main` @ `ed25e7e`，本地领先 `origin/main`(`3d88790`)，工作区 clean；**所有 L2.2/L2.3 提交未 push、未合并发布分支** | `git status` / `git log` |
| M1 / M2 / M3 | M1 Factory Capture（方案 C）完成；M2 Model Resolver/Adapter 完成；M3 OpenCode 最小可靠 PASS（149/149、真实 CLI Profile 19/19），五项完整能力列为技术债 | `docs/03`, `docs/m2/README.md`, `docs/m3/README.md`, `docs/m3/m3-technical-debt.md` |
| M4-L1 / L2.1 | Claude Driver L1 PASS；L2.1 Host Tool Bridge 正式关闭并推送（`3d88790`），`tools.hostBridge: "full"`，v1 no-log | `docs/m4/m4-claude-driver-l1-report.md`, `docs/m4/m4-l2-host-tool-acceptance-report.md` |
| M4-L2.2 P1 | P1 已实施；独立审查初查 CONDITIONAL PASS（P1-AC-01 HIGH），修复后复验 PASS（§8，13/13 专项）；`models.selection:false`、`models.effort:false`、`compatLevel:"L1"` | `m4-l2-model-binding-p1-report.md`, `m4-l2-model-binding-p1-acceptance.md` |
| P2–P5 / L2.3 的本地提交 | 本地存在 P2–P5 与 L2.3 的未验收提交与报告（257/257、261/261），但按本次决策**不计入本轮交付、不视为已批准实施**，后续须按统一 Model Contract 重审或收敛 | `m4-l2-model-binding-acceptance-report.md`, `m4-l2-cross-process-resume-report.md` |
| 文档口径冲突 | 根 `README.md` 与 `m4-l2-model-binding-p1-report.md` 停在 P1 时点；`docs/m4/README.md` 等包含未验收的 P2–L2.3 声明。**本架构以 P1 验收口径为准，不把未验收内容标记为已实施** | 同上 |

**对阶段 A 的影响**：阶段 A 只完成 P1 独立验收 + 架构冻结；不验收、不推进 P2–P5 与 L2.3。后续模型选择/切换能力进入统一 Model Contract 重新设计，不沿用未验收的 P2–P5 口径。

### 0.2 关键结论（先读）

1. **底层契约必须先改，否则后续阶段必然返工**：`ExternalAgentFacade` 当前强制「仅 next-turn + wakeup + text-only」，是 Image/File、Mid-turn steer/inject、Question 回复注入的共同阻塞点；`DriverCapabilities` 严格 schema 拒绝未知键，无法表达三态能力与 `inject`/Question 语义。详见 §6。
2. **六个 Canonical Contract 以 DSH 0.3.0-rc.5 宿主原语为锚点**：`dsh-llm` 的 `ContentBlock`/`UserMessage`、`ctx.userQuestions.ask/askTimed`、`ctx.approval.request`、`ctx.attachments`、`ctx.tools.execute`、`ctx.settings`、`Agent.steer/inject/followup`、`KNOWN_SESSION_EVENT_TYPES`。外部 Driver 做投影与适配，**不重造宿主语汇**。
3. **Pi Runtime 0.49.3 具备完整结构化 RPC 能力**：`--mode rpc` 提供逐行 JSON 事件、`prompt`/`steer`/`follow_up`/`abort`、双向 `extension_ui_request`/`extension_ui_response`（可承载 Question/Approval）、`images` 附件、JSONL v3 会话与 `get_messages`。它**明确无 MCP**（README:1407）；按决策采用 **Pi 自定义工具扩展桥接 DSH Host Tool**，且只有兼容性验证通过后才声明 `hostBridge: "full"`。
4. **统一体验 ≠ 全 Driver 全能力**：所有 Driver 必须实现三态能力声明 `{ supported: [], partial: [], unsupported: [] }`；空实现不得冒充支持；`compatLevel` 由 `deriveCompatLevel()` 静态推导，不提前升级。
5. **历史技术债不删除**：M3 五项完整能力（原生 callId 关联、Image/File ContentBlock、完整 Canonical Transcript 对齐、动态工具零中断、边缘事件兼容）与 P2/P3 TD 全部并入冻结路线图的验收口径。

---

## 1. 不可变架构原则与所有权边界

### 1.1 六条核心原则（本轮不得改变）

1. **DSH 拥有外层 Session、事件索引、权限和 UI**：外层 SessionId、事件顺序、`KNOWN_SESSION_EVENT_TYPES`、投影、审批、提问、设置、UI 由 DSH/Dock 所有；Driver 只通过契约面追加已知事件与 `plugin:` + `ignorable:true` 记录。
2. **Runtime 保留原生执行 Session**：原生会话、原生 LLM 循环、原生工具、原生 transcript 与配置由 Runtime 所有；**禁止把子进程终端文本包装成 canonical Agent 事件**。
3. **通过 `DriverSessionLink` 关联两者**：`version:1`、`dshSessionId`、`driverId`、`runtimeKind`、`nativeSessionId`、`bindingMode`、`configFingerprint`、`createdAt/lastUsedAt`，持久化在 `plugin:agent-driver/session-link`；`driverId` 冲突 `DRIVER_SWITCH_FORBIDDEN`，原生恢复失败 `DRIVER_RESUME_FAILED`，禁止静默换 Driver。
4. **Host Tool 统一通过 `ctx.tools.execute()`**：所有 DSH Host Tool 执行经 `ctx.tools.execute({ calls, signal, agent: facade, log })`，`ApprovalService` 为唯一审批权威；Transport 层允许（如 `allowedTools` / wildcard `once`）只为防双审批，**不是授权决定**；原生工具不得伪造 DSH `tool/call`。
5. **DSH 模型配置是唯一来源**：`RuntimeModelResolver` → `ResolvedModelConfig` → Model Adapter → `resolveModelForSession` → 版本化 `plugin:agent-runtime-dock/model-binding`；不兼容/凭证缺失/无配置一律 fail-closed，禁止回退 SDK 默认模型或本机认证；`RuntimeRegistry` 拒绝 Driver 自带模型/endpoint/凭证字段。
6. **凭证不能进入持久化记录**：`resolveSecret(secretRef)` 仅按需解析，仅作为当次子进程 env / SDK options 临时变量；binding/link/snapshot/日志/诊断/异常/消息历史事件只含 `secretRef` 名称或 `[REDACTED]`；`dsh-settings` 对 secret role 只提供存在性标记。

### 1.2 继承的七项 Driver 契约原则与红线（`docs/01-agent-driver-contract.md:11-26, 606-613`）

1. Dock 是唯一 `ctx.agents.setFactory()` 持有者；2. 一 Session 一 Loop 控制者（外部 Session 禁调官方 `ctx.llm.stream`/AgentLoop，Native Session 禁调外部 Runtime）；3. 外层/原生所有权分离；4. 复用宿主能力不重造；5. 不为统一牺牲已验证能力；6. `manifest.capabilities` 是唯一能力事实来源且声明不得高于推导值；7. 未知原生事件以 `native.raw`/`driver.raw` 无损保留。

**禁止事项清单**：① Driver 调 `ctx.agents.setFactory`；② 修改 `KNOWN_SESSION_EVENT_TYPES` 或写非已知事件；③ 外部 Driver 会话触发 `ctx.llm.stream`；④ 绕过 `ctx.tools.execute` 执行 Host 工具；⑤ 在打开的 turn 之外调用 `ctx.approval.request`；⑥ 把子进程终端文本当作 canonical 事件；⑦ 未声明的能力被调用时静默成功。

### 1.3 角色与所有权表

| 层 | 拥有 | 不拥有 |
|---|---|---|
| **DSH Host** | Session Store / 事件顺序 / 投影 / AgentRegistry / Tools 管线 / ApprovalService / UserQuestionService / AttachmentService / Model Resolver / Settings / Credentials / Client UI | 外部 Runtime 内部执行循环 |
| **Dock（`dsh-agent-runtime-dock`）** | 唯一 AgentFactory、DriverRegistry、选择/绑定、DriverSessionLink、Agent Scaffold（`ExternalAgentFacade`）、Canonical Event Bus、Host Tool Bridge、权限策略合成、生命周期 | 某个 Runtime 的具体协议 |
| **Driver（Claude / OpenCode / Pi / Native）** | `createAgent/resume/createFromData`、原生会话生命周期、原生事件 → canonical 映射、配置/模型/凭证透传、能力声明 | `setFactory`、直接写未知 Session 事件、直接执行 Host 工具 |
| **Runtime（Claude Code / OpenCode / Pi）** | 原生会话存储、原生 LLM 循环、原生工具、原生 hooks/MCP/扩展/权限模式 | DSH 外层元数据 |
| **Host Tool Bridge** | 工具快照、Runtime 回调 → `ctx.tools.execute`、结果投影、取消传播 | 工具实现本身 |

### 1.4 新增三条架构约束（本次决策冻结）

1. **不允许 Driver 私自形成第二套 Host Tool 执行体系**：所有 DSH Host Tool 必须经 `ctx.tools.getAll(facade) → Driver Bridge → ctx.tools.execute()`；Driver 可以有自己的原生工具，但不得绕过 DSH 权限与审计执行 DSH Host Tool。
2. **统一契约不等于强制能力一致**：所有 Driver 必须实现统一的三态能力声明 `{ supported: [], partial: [], unsupported: [] }`；不支持的能力必须显式表达，不允许空实现冒充支持。
3. **Transcript 和 Activity 必须可独立重建**：不得把 UI 当前显示的数据当作唯一历史记录；必须能从持久化事件、消息和工具审计记录恢复完整对话、工具调用及结果、Question 生命周期、Turn 生命周期与 Activity 时间线。

---

## 2. 真实能力盘点（Claude / OpenCode / Native / Pi Runtime）

### 2.1 四套执行体的真实能力（源码与实测证据）

#### Native Driver（`native` / `dsh-native`）
- 通过方案 C（`src/capture.mjs`）捕获官方 `AgentLoop.factory`，作为普通 Driver 注册，无 native 特判；`compatLevel: "L1"`（未跑 L2/L3 套件），但 `capabilities` 镜像官方全能力：`tools.hostBridge:"full"`、`parallelCalls:true`、`additionalContexts:true`、`permissions.*` 全 true（含 `userQuestions`）、`input.images/attachments:true`、`models.*` 全 true、`lifecycle.*` 全 true（含 `steer`/`inject`）、`native.*` 全 true。
- `NativeSessionRuntime` 直接委托 `agent.followup/steer/inject/cancel(cause,{keepInbox}) + whenIdle`；canonical 不额外合成信封，官方原生事件即事实来源。
- **架构意义**：Native 是 DSH 原生 Harness 的「参考实现」和统一契约的语义基准；阶段 B/C/D 的目标是把外部 Driver 投影到与 Native 一致的用户体验，而不是复制 Native 内部实现。

#### OpenCode Driver（`opencode` / `2.6.7`）
- 已实现：私有 `opencode serve` v2 + SSE；`ExternalAgentFacade`；`DriverSessionLink`；`steer/inject/interrupt/cancel`（B2.1，`input.steered`/`execution.interrupted`）；Approval Bridge（B2.2.1，DSH 唯一权威、60s 超时、三 ID 分离、绝不 `always`）；Host Tool Bridge（B2.3.1–4，`127.0.0.1:0` HTTP MCP + bearer、不可变快照、`ctx.tools.execute`、no-log、安全边界重连、quiescence 15s）。
- 未实现/限制：跨进程恢复 `DRIVER_RESUME_FAILED`；Question Bridge（`form.created` 仅 raw，`userQuestions:false`）；`hostBridge` 声明仍为 `"none"`（与代码实现不一致，属陈旧声明）；原生 `ocCallId` 不可可靠关联（禁止伪关联）；Image/File 输入与 Host Tool 非 text 结果均不支持；完整 Transcript 对齐与动态工具零中断未实现；`native.*` 全 false；无 SSE 自动重连。

#### Claude Driver（M4，`claude` / `claude-code` / SDK `0.3.358` + Claude Code `2.1.358`）
- **按本轮验收口径（P1 已验收 + L1/L2.1）**：注册/路由、create/dispose/同进程 reattach、流式文本 + canonical 投影、interrupt/cancel/dispose、Approval Bridge（`canUseTool` → DSH 唯一审批）、L2.1 Host Tool Bridge（每 turn `createSdkMcpServer`、精确 wire name guard、text-only、`maxParallelToolCalls:1`、v1 no-log）、L2.2 P1（create 模型绑定、version:1 快照、Secret 按需解析与脱敏、fail-closed）。`compatLevel: "L1"`，`models.selection:false`、`models.effort:false`。
- 未实现：`lifecycle.steer:false`（`ExternalAgentFacade.steer/inject` 或 runtime 抛 `DRIVER_CAPABILITY_UNSUPPORTED`）；`permissions.userQuestions:false`；`input.images/attachments:false`；`native.hooks/mcpServers/plugins/redaction/uiActivityProjection:false`；完整 Transcript/Activity UI 投影；跨进程恢复与模型选择/切换（暂停实施）；动态工具零中断（turn 边界安全刷新）。
- **SDK 0.3.358 已具备但 Driver 未开放的接口**：`query({ prompt: string | AsyncIterable<SDKUserMessage> })`、`SDKUserMessage.priority('now'|'next'|'later')` 与 `origin`、Anthropic `image`/`document` content blocks、内置 `AskUserQuestion` 工具与 `toolConfig.askUserQuestion.previewFormat`、`options.hooks`、`options.mcpServers`、`settingSources`、`plugins`、`interrupt_receipt_v1`/`interrupt_cancel_queued_v1` 协议能力探测。这是阶段 B/C 可行性的直接依据，**但每一项仍需实测与契约测试后才可变更 capability**。

#### Pi Runtime（本机 `0.49.3`，`@mariozechner/pi-coding-agent`）
- 位置：`C:\Users\mongezheng\AppData\Roaming\npm\node_modules\openclaw\node_modules\@mariozechner\`（`openclaw` 的嵌套依赖；PATH 无 `pi` 命令；需显式路径或 `customPath`）。用户配置目录 `C:\Users\mongezheng\.pi\agent\`（`auth.json`、`settings.json`、`sessions/`）。
- **与 DSH 中同名包的区分**：`@deepseek-ai/dsh-llm-pi-ai` / `@earendil-works/pi-ai@1.9.0` 是 LLM provider 适配器（`ctx.llm` seam，dormant），不是 Pi Agent Runtime；DSH ASAR 全量搜索确认无 Pi Driver 实现。`dsh-agent-runtime-dock` 仅有 `runtime-registry.mjs` 的 `pi` descriptor 和 fail-closed 的 `piModelAdapter`。
- 原生能力实证（详见附录证据）：
  - **会话**：`--mode rpc`；`new_session/switch_session/fork/get_state/get_messages/get_session_stats/export_html`；JSONL v3 树结构（`id`/`parentId`）、`buildSessionContext()`、`SessionManager.open/continueRecent`；`--session/--continue/--resume/--session-dir`。
  - **控制**：`prompt(message, images, streamingBehavior:'steer'|'followUp')`、`steer`、`follow_up`、`abort`、`abort_bash`、`abort_retry`、`set_steering_mode`、`set_follow_up_mode`；SDK `session.steer/followUp/abort`。
  - **结构化事件**：`AgentEvent`（`agent_start/end`、`turn_start/end`、`message_start/update/end`、`tool_execution_start/update/end`）、细粒度 `message_update.assistantMessageEvent`（`text_delta`/`thinking_delta`/`toolcall_delta`/`done`/`error`）、`AgentSessionEvent`（compaction/auto_retry）、`extension_error`、`extension_ui_request`。
  - **Question / Approval**：无内置 `ask_user` 工具；**RPC 模式提供双向 UI 桥** `extension_ui_request`（`select|confirm|input|editor|notify|setStatus|setWidget|setTitle|set_editor_text`，含 `id`、`timeout`）↔ `extension_ui_response`（`value|confirmed|cancelled:true`）；`pi.on("tool_call")` 可 `{block:true, reason}` 阻断工具。这是 Pi Question/Approval Bridge 的原生落点。
  - **Image / File**：`prompt.images`（base64/URL）、`UserMessage.attachments`（`id/type/fileName/mimeType/size/content/extractedText/preview`）、`@file` 与 `@image` CLI 输入；支持 png/jpeg/gif/webp，>2000×2000 自动缩放。
  - **工具 / 扩展 / MCP**：默认 `read,bash,edit,write`；可选 `grep,find,ls`；自定义工具 `pi.registerTool()`；扩展目录 `~/.pi/agent/extensions/` 与 `<cwd>/.pi/extensions/`，jiti 免编译 TS；**明确 "No MCP"**（README:1407）——若要接入 DSH Host Tool，必须编写 Pi 自定义工具扩展桥接 `ctx.tools.execute`，否则只能声明 `hostBridge: "none"`。
  - **模型 / 设置 / 凭证**：`--provider/--model/--models/--list-models`、RPC `set_model/get_available_models/set_thinking_level`；`settings.json` 与 `<cwd>/.pi/settings.json` 键级合并；`models.json` 自定义 provider（含 `baseUrl`/`apiKey`/`api`）；`auth.json` + env + `--api-key`；`AuthStorage`。

### 2.2 M5 Driver Capability Matrix（三态声明）

图例：**S**=supported（已验证，可声明 true）；**P**=partial（有限子集或待验证，必须显式标注边界）；**U**=unsupported（capability 为 false / unsupported，调用抛 `DRIVER_CAPABILITY_UNSUPPORTED`）。「当前」以**本轮验收口径**为准；「目标」是本轮结束承诺，**不是当前事实**。

| 能力 | Native（当前） | OpenCode（当前） | Claude（当前：P1 口径） | Pi（当前） | 本轮目标 Claude | 本轮目标 Pi | 本轮目标 OpenCode/Native |
|---|---|---|---|---|---|---|---|
| Session / Link | S | P（仅同进程恢复） | P（仅同进程 reattach；跨进程恢复 U/暂停） | U（未实现） | S（按统一契约，不依赖暂停的 L2.3） | S（RPC + JSONL 会话） | OC: P→S（M3-C）；Native S |
| Model 统一管理 | S | P（launch 绑定，selection U） | P（P1 create 绑定；selection/effort U，P2–P5 暂停） | U（adapter fail-closed） | S（按统一 Model Contract，下一 turn 生效） | S（DSH 唯一来源，模型/effort 映射） | OC: P→S（可选）；Native S |
| Steer / Inject | S | P（Steer 到下次模型调用；inject 不唤醒） | U | U（Runtime S，Driver U） | **S/P（仅当前活动 turn；SDK 不支持则 P/U）** | **S（RPC steer/follow_up）** | OC: P（补齐语义与回执）；Native S |
| Interrupt | S | S | S | U（Runtime S） | S（含 in-flight 结算） | S（abort + quiescence） | OC: S；Native S |
| Question | S | U（form.created 仅 raw） | U | U（Runtime RPC UI 桥可用） | **S（Question Bridge）** | **S（extension_ui_request 桥）** | OC: P→S（form 类型白名单）；Native S |
| Approval | S | S | S（native；host 唯一审批） | U（Runtime tool_call block） | S（含 callId 关联） | S（tool_call block → DSH） | OC: S；Native S |
| Image / File | S | U | U | U（Runtime images/attachments） | **S（统一 ContentBlock）** | **S（prompt.images + attachments）** | OC: P→S（受 Runtime 能力限制）；Native S |
| Transcript | S | P（核心事件+plugin 记录） | P（核心事件+plugin 记录） | U | **S（对齐+可独立重建）** | **S（对齐+可独立重建）** | OC: P→S（M3-E2）；Native S |
| Activity | S | P（native 工具事件） | P（native 工具事件） | U | **S（统一活动投影）** | **S（统一活动投影）** | OC: S；Native S |
| Host Tool Bridge | S | P（实现完整但声明 none） | S（text-only，v1 no-log，turn 边界刷新） | U（Runtime 无 MCP） | S（text-only 契约不变；零中断刷新） | **P→full（自定义工具扩展桥；无原生 MCP）** | OC: S（同步声明）；Native S |
| Hooks | S（宿主事件） | U | U（SDK options.hooks 可用） | U（扩展生命周期钩子） | P（DSH 驱动 + 原生 hooks 受控接入） | P（扩展钩子受控接入） | OC: U/P；Native S |
| MCP Servers | S（dsh-mcp-manager） | U（仅 Host Tool MCP） | U（SDK mcpServers 可用） | U（No MCP） | P（DSH 托管 MCP 转发；原生 MCP 受控） | U（原生 MCP 明确 U；仅经扩展桥接 DSH Host Tool） | OC: U/P；Native S |
| Plugins | S（dsh-plugin-manager） | U | U（SDK plugins 可用） | U（Pi 扩展体系） | P（本地插件白名单 + 审计） | P（扩展清单管理） | OC: U；Native S |
| Settings UI | S | P（独立管理台） | P（模型设置，无统一页） | U（settings.json） | **S（统一 Settings）** | **S（统一 Settings）** | 四 Driver 统一 UI |
| compatLevel | L1（声明，静态上限 L3） | L1（声明陈旧） | L1 | —（未实现） | 按 `deriveCompatLevel` 推导，不提前升 | 按推导，不提前升 | 由实测门禁决定 |

> **纪律**：表中「Runtime 原生支持」不等于「Driver 已支持」。Pi 的 RPC UI 桥、steer、images 与自定义工具扩展桥只有在 Pi Driver 实现并通过跨 Driver 契约测试后，才可改变声明；`hostBridge: "full"` 仅在自定义工具扩展桥的 schema、取消、并发、生命周期全部通过验证后开放，实施期间保持 partial。

---

## 3. 六个 Canonical Runtime Contracts

### 3.0 契约分层与通用不变量

```text
统一 DSH UI（Settings · Activity · Transcript · Question · Input）
        │  仅消费 Canonical Projection / Remote API，不直接调用任何 Runtime
        ▼
Canonical Runtime Contracts（本轮新增/固化的六份协议）
  C1 Input  · C2 Interaction  · C3 Event  · C4 Transcript  · C5 Extension  · C6 Settings
        │
        ▼
Dock（唯一 Factory / Link / Facade / Event Bus / Host Tool Bridge / Capability Gate）
        │
        ├─ Claude Driver ─┐
        ├─ OpenCode Driver┼─→ 各自 Native Runtime（保留原生执行 Session 与扩展能力）
        ├─ Pi Driver ─────┤
        └─ Native Driver ─┘
        │
        ▼
DSH Host Services（Tools · Approval · UserQuestions · Attachments · Models · Settings · Credentials · Session Index · Persistence）
```

**通用不变量**：
- **稳定标识**：`dshSessionId`、`nativeSessionId`、`turnId`、`step`、`callId`、`requestId`、`itemId`、`messageId`、`eventId`、`seq`、`dshCallId` 各司其职；跨系统 ID 不猜测等价，无法可靠关联时显式 `null/unavailable`。
- **单一事实来源**：持久化以 DSH 已知事件为准，未知/原生细节进 `plugin:` + `ignorable:true`；任何投影可从「已知事件 + 插件记录 + Link」完整重建。
- **turn 收敛**：`turn.completed` / `turn/end` 不得早于所有已发起工具、审批、提问与 signal quiescence；中断/取消不得伪装 `completed`。
- **fail-closed**：不支持的内容/能力显式抛 `DRIVER_CAPABILITY_UNSUPPORTED` 或 `isError` 占位 + 诊断，禁止静默丢弃或伪造成功。
- **secret 隔离**：所有契约载荷只引用 `secretRef`；字节/文本脱敏在 Driver 边界完成。

### 3.1 C1 · Input Contract（文本、图片、文件、多模态输入）

**锚点**：`@deepseek-ai/dsh-llm` 的 `UserMessage` / `ContentBlock`（`text` / `reasoning` / `image` / `file` / `tool-call` / `tool-result` / `tool-result-attachment`）与 `@deepseek-ai/dsh-attachment` 的 `ImageAttachmentRef` / `FileAttachmentRef` / `AdmittedPromptContentPart` / `ImageMediaType`。**禁止为 Claude、Pi 各自定义上传格式**。

```ts
interface CanonicalInput {
  sessionId: SessionId
  turnId: string
  mode: "followup" | "steer" | "inject" | "question-reply"
  message: UserMessage,                 // content: readonly ContentBlock[]
  provenance: { source: MessageSource; origin: "user" | "steer" | "bridge" }
  attachments: readonly (ImageAttachmentRef | FileAttachmentRef)[] // 由 block.attachment 派生
  limits: { maxImageBytes; maxImagesPerMessage; maxImageDimension; mediaTypes }
}
```

**规则**：
1. 浏览器/客户端上传经 `ctx.attachments.admitPromptContent()` 先落内容寻址的不可变附件，再生成 `image`/`file` block；Driver 只读 `attachmentId` 与字节（`ctx.attachments.readImage` / `readFile`），绝不接收路径或 bearer URL 作为身份。
2. `ImageBlock` 保留 `attachment`（`attachmentId/mediaType/bytes/width/height/name?/originalDimensions?`）与 `offloaded?`；`FileBlock` 保留 `attachment`（`attachmentId/name/bytes`）及 MIME/引用关系；`File` 在模型请求中按宿主规则投影为确定性句柄文本，但持久化 transcript 保留结构化引用。
3. 有序混合消息（text + image + file 任意顺序）必须保持块顺序与来源关系；驱动映射不允许重排或丢弃非文本块。
4. `capabilities.input.{images,attachments,mediaTypes}` 与每消息校验结果一致；不支持时拒绝整条消息并给 `DRIVER_CAPABILITY_UNSUPPORTED`，不得降级为纯文本后静默执行。
5. `user/message` 落盘保留完整 blocks；`driver.raw` 只记诊断，不记 base64。

| Driver | 映射策略（目标） | 明确边界 |
|---|---|---|
| Claude | `image` → Anthropic `{type:"image", source:{type:"base64", media_type, data}}`；`file` → `{type:"document"}` 或宿主文件句柄文本（需实测 SDK 支持）；`SDKUserMessage` 流保持块顺序 | `SDKUserMessage` 单条可携带多块；超限/不可解码 fail-closed；P1 先验证图片，文件依 SDK 实测声明 |
| Pi | `prompt.images` 传 `ImageContent`；`attachments` / `@file` → `UserMessage.attachments`；保持 `id/fileName/mimeType/size` | 2000×2000 自动缩放需报告 `originalDimensions`；`blockImages` 下显式拒绝 |
| OpenCode | 依 v2.6.7 实际能力，优先 DSH 句柄文本 + 明确 capability；不得伪造图片输入 | 当前 `images:false, attachments:false`；MCP image 结果被转省略文本，须在诊断中披露 |
| Native | 官方 UserMessage 直通 | 以宿主 admission 为准 |

### 3.2 C2 · Interaction Contract（Steer / Inject / Interrupt / Question）

**核心区分（不可混为消息队列）**：

| 操作 | 语义 | 目标边界 | 排序与对齐 | 回执/落盘 |
|---|---|---|---|---|
| `followup` | 唤醒 idle Session 开始新 turn | `next-turn` + `wakeup:true` | 单飞排队，turn 序号递增 | `user/message` + `turn/start` |
| `steer` | 修改**当前活动 turn** 的后续执行方向 | `next-step` + `wakeup:true`；当前工具执行时等当前工具结束/在下一个模型调用前投递；**仅作用于当前活动 turn** | 单调递增 `steerSeq`，与 `turnId` 绑定；多次 steer 按 FIFO；超时未投递必须明确失败而非滞留 | `input.steered` / `plugin:agent-driver/control` + `agent/inbox/spliced`（合规时） |
| `inject` | 向当前 turn 注入支持的上下文，**不唤醒 idle** | `next-step` + `wakeup:false` | 与当前 assistant 消息对齐到下一个 pre-step；不打断当前工具；idle 时仅入 inbox | `agent/inbox/inserted` 或 `plugin:agent-driver/control` |
| `interrupt` | 中止**当前活动 turn**（user/parent/disposed/hook） | 单飞；传播到 in-flight 工具/审批/提问 | 必须等所有 in-flight 结算，取消 queued steer/inject（除非 `keepInbox`） | `execution.interrupted` + `turn/end(aborted, reason)` |
| 新消息 | 创建**新的 turn** | 当前 turn 结束后 | 独立 turnId / 独立 Host Tool 快照 / 独立模型与凭证预检 | `user/message` + `turn/start` |
| 新模型配置 | **下一 turn 生效** | 不改变活动 turn 的模型/query | 活动 turn 内只记录选择，不切换 | `model/selection` |

#### 3.2.1 Claude 架构边界（决策冻结）

- **不采用「单 query 跨多 turn」**：保持每 turn 重建 query，以保留每 turn 独立 Host Tool 快照、独立模型配置与凭证预检、独立取消/错误/完成状态、清晰模型切换边界与准确 Transcript turn 区分。
- **steer / inject / interrupt 仅作用于当前活动 turn**；不得通过把多个 turn 合并进一个长期 query 来伪造完整支持。
- **如果 Claude SDK 原生能力无法在活动 query 中安全 steer**，必须声明 `partial` 或 `unsupported`，并显式报错，不得静默降级或伪造支持。
- 当前活动 turn 内可结合 `SDKUserMessage` 的 `priority` 与 `origin` 投递，但必须先通过 SDK spike 验证与 L2.1 每 turn 快照语义兼容。

#### 3.2.2 Driver 侧接口（对 `DriverSessionRuntime` 的增量）

```ts
interface DriverSessionRuntime {
  send(input: DriverTurnInput): Promise<void>
  steer?(input: DriverInteractionInput): Promise<SteerReceipt>
  inject?(input: DriverInteractionInput): Promise<InjectReceipt>
  interrupt(reason: DriverInterruptReason): Promise<void>
  resolvePermission?(requestId: string, decision: DriverPermissionDecision): Promise<void>
  resolveQuestion?(questionId: string, answer: DriverQuestionAnswer): Promise<void>
  snapshot?(): Promise<DriverSessionSnapshot>
  dispose(): Promise<void>
}
interface DriverInteractionInput {
  turnId: string; steerSeq: number; message: UserMessage;
  signal: AbortSignal; deadlineMs: number
}
```

**投递状态机（统一由 Dock 的 `PendingInteractionManager` 管理）**：`queued → delivering → acknowledged (| rejected | timed-out | cancelled)`；每次 steer 有 `deadlineMs`，超时触发 `cancelInbox` 并回报明确错误；`interrupt` 时 `settleAll("cancelled")` 先于 `turn.completed`。

**Driver 映射（目标）**：
- **Claude**：在当前活动 query 内以 `SDKUserMessage` 流投递 steer/inject；`interrupt` 用 `query.interrupt()` + 能力探测 `interrupt_cancel_queued_v1` 决定是否取消 queued 输入；每 turn 结束时关闭 query 并结算所有 pending。
- **Pi**：RPC `steer` / `follow_up` + `prompt.streamingBehavior`；`abort` + `set_steering_mode`；`abort` 后恢复队列消息的语义应映射为 `keepInbox` 或明确丢弃。
- **OpenCode**：保持 `delivery:"steer"` / `delivery:"queue", resume:false` 与 `session.inbox.delivered` 回执；明确「下一次模型调用前送达，若本 turn 无后续模型调用则超时失败」的边界。
- **Native**：`agent.steer/inject/cancel` 直通，作为语义基准。

#### 3.2.3 Question Bridge（完整闭环）

```text
Agent 提问（Claude AskUserQuestion / Pi extension_ui_request / OpenCode form.created）
   → Driver QuestionBridge 捕获并归一为 CanonicalQuestionRequest
   → Canonical Event: user.question.required（requestId, callId?, questions[]）
   → Dock 在打开的 turn 内调用 ctx.userQuestions.ask({ agent: facade, questions, signal[, timeoutMs] })
   → UI 展示（单选/多选/文本 Other；intent: plan-review / approval 可选）
   → 用户回答 / 取消 / 超时 → Canonical Event: user.question.answered
   → Driver 回写原生答案（canUseTool answer / extension_ui_response / form.reply）
   → Runtime 恢复执行；turn/end 不早于该结算
```

**协议要求**：
1. **ID 关联**：`questionId`（Stable caller id）、`callId`（如源是工具调用）、`requestId`（Bridge 分配）三字段分离；答案按 `question.id` 回到对应问题，不靠位置。
2. **宿主语义对齐**：`ctx.userQuestions.ask({ timeoutMs })` 阻塞直到回答/超时，超时 `ASK_TIMED_OUT`；`askTimed()` 用于 Agent 可继续独立工作的场景，返回 `{ pending:true, callId }`，后续回答通过 `user-question-reply` 消息 steer 进 Agent（`open` → `continued` → `settled`）。Question Bridge 必须声明采用哪种模式并持久化对应投影；**不支持 timed 时不得假装支持**。
3. **多 Question 生命周期**：`PendingInteractionManager` 按 `sessionId` 隔离，支持并发/批量题；`cancel`/`interrupt`/`dispose` 时先结算所有 pending 为 `cancelled`，绝不能让 Runtime 悬等或伪造答案。
4. **禁止双 UI**：Runtime 原生提问界面与 DSH UI 不能同时出现；Driver 必须在 Runtime 侧抑制原生交互（如 Pi `ctx.ui` 在 RPC 模式下由宿主接管，Claude `AskUserQuestion` 经 `canUseTool` 拦截）。
5. **形状白名单**：仅映射 DSH `AskUserQuestionItem`（`id/question/detail?/header?/options?/multiSelect?/intent?`）支持的形状；`plan-review`/`approval` intent 按宿主规则校验；不支持的原生表单字段 fail-closed 并记 `driver.raw`。

### 3.3 C3 · Event Contract（Agent / Turn / Tool / Approval 生命周期）

**锚点**：`CanonicalEventEnvelope`（`version/eventId/sessionId/driverId/nativeSessionId/turnId?/step?/seq/timestamp/type/payload/native?`），现有实现 `protocol.mjs:CANONICAL_EVENT_TYPES` 共 **29 种**，设计稿 `docs/schemas/agent-events.d.ts` 为 **27 种**（缺 `input.steered`、`execution.interrupted`）。本轮以 **29 种为实现基线**，按 minor 版本回填设计稿并按 §6 增补必要类型。

**事件组**：session（4）、agent（4）、turn/step（4）、message/reasoning（5）、control（2：`input.steered`、`execution.interrupted`）、tool（7）、approval（2）、question（2）、passthrough（1：`driver.raw`）。

**关联与排序不变量**：
- `seq` 由 Dock 按 DSH Session 单调递增分配；`eventId` 全局唯一；`timestamp` 为主机时钟，原生时间放 `native.raw`。
- `tool.approval.required` 尽量携带 `callId`；工具生命周期事件必须共享同一 `callId`；无法可靠关联时显式 `null/unavailable` 且**禁止 FIFO/名称/时间猜测**（M3-E1 红线）。
- 工具生命周期事件顺序：`tool.started → tool.arguments.delta* → (tool.approval.required → tool.approval.resolved)? → tool.completed|failed|cancelled`；`turn.completed` 在所有 in-flight 结算之后。
- 动态工具更新（tools/change）**不得中断正在执行的 turn**：在当前 turn 内保持不可变快照，turn 边界再重建；若上游不支持热更新，声明 `partial` 与边界，不取消在途调用。

**落盘规则（决策冻结）**：
- 已知 DSH 事件：`request/header, turn/start|end, step/start|end, user/message, assistant/message, assistant/attempt, tool/call, tool/result, approval/asked|decided, sandbox/mode, approval/policy, permission/preset, agent-preset/selected, model/selection, agent/inbox/spliced`。
- Live-only：`agent.message.delta`、`agent.reasoning.delta`、`tool.arguments.delta`、`agent.status.changed`、`driver.raw`。
- **Host Tool 落盘契约（正式裁决 = 方案 b）**：采用 `plugin:` 记录为 **Host Tool 权威审计记录**，维持 v1 no-log 契约（`ctx.tools.execute()` 不传 `log`/`toolStep`）；不修改现有 no-log 实现，不放宽原 L2-02 门禁，而是正式明确其审计权威来源。详见 §3.5.2。
- 原生工具写 `origin:"native"` canonical + `plugin:` 记录，不伪造 `tool/call`；扩展记录一律 `plugin:` + `ignorable:true`。

### 3.4 C4 · Transcript Contract（消息、ContentBlock、历史记录）

**两层分离**：
- **Transcript**：用户与 Agent 之间实际发生了什么——`user/message`、`assistant/message`、工具调用与结果（含 `ContentBlock` 与 `callId`）、Question 与答案；用于会话历史展示、恢复、导出、模型上下文重建。
- **Activity**：系统执行过程——`turn.started`、`step.started`、`tool.requested`、`tool.approval.required`、`tool.started`、`tool.completed`、`input.steered`、`execution.interrupted`、`turn.completed`，以及 `plugin:` 诊断记录；用于进度、状态、审计与故障排查。

**可重建性要求（独立重建，约束 #3）**：
```text
TranscriptView = Rebuild(KnownSessionEvents, ModelBindingRecord, SessionLink, PluginRecords)
ActivityView  = Rebuild(CanonicalEventStream | PluginRecords, Link, Snapshot)
关联键：turnId + callId + requestId + itemId + nativeSessionId + dshCallId
```
1. **Host Tool 投影来源固定**：Host Tool 调用 ID 为独立生成的 `dshCallId`；Transcript 的 Host Tool 调用与结果来自 `plugin:` 执行记录，Activity 的 Host Tool 时间线来自 `plugin:` 生命周期记录；**不得仅凭工具名称、执行顺序或 FIFO 推断 Claude Runtime 的 `toolu_*` 与 `dshCallId` 的对应关系**。
2. Runtime 原生工具事件来自 Driver 原生事件（`origin:"native"`），与 Host Tool 审计记录分层，不混用 ID 空间。
3. 流式 delta 必须以 `itemId` 累积成最终 `assistant/message` 的 `ContentBlock[]`，支持 reasoning、text、tool-call、image/file（若有）；重放结果必须幂等、不重复文本。
4. 恢复后（按统一契约实现的跨进程恢复 / Pi JSONL / OpenCode M3-C），Transcript 与 Activity 可从持久化事件完整重建，且恢复 turn 与历史 turn 无 ID 冲突；UI 当前显示数据不得作为唯一历史来源。
5. 未知原生事件保留在 `driver.raw` / `plugin:` 记录中，不导致状态错误或崩溃；边缘事件按 mapped / raw / unsupported 矩阵逐版本维护。
6. 多模态块在 Transcript 中以 `ImageAttachmentRef`/`FileAttachmentRef` 持久化（含元数据与来源），不存 base64 或本地绝对路径。

### 3.5 C5 · Extension Contract（Hooks / MCP / Plugins）

**三类扩展概念不强行统一为同一接口**，但统一管理生命周期、权限、配置与状态，并严格区分 **DSH Host Tool** 与 **Runtime 原生工具**：

| 类别 | 定义 | 生命周期与配置 | 权限/审计 | Claude | Pi | OpenCode |
|---|---|---|---|---|---|---|
| **Hooks** | 执行生命周期扩展点（pre/post tool、session start、turn end、输出脱敏） | Runtime 侧注册/启停；DSH 侧以 `plugin:` 记录状态与诊断；**不得绕过 DSH 审批** | 只能观察/脱敏/阻断，不能替代 `ctx.tools.execute`；hook 阻断需产生明确 `tool.failed`/诊断 | SDK `options.hooks`（如 `PostToolUse` 脱敏），受控白名单 | 扩展生命周期钩子 `session_start/tool_call/tool_result/...` | 有限（配置/plugin） |
| **MCP Servers** | 外部工具协议服务（stdio / streamable-http） | DSH 侧由 `dsh-mcp-manager` 统一管理（`config.servers`、`server` 行、启用/禁用/重启/probe/watch、`${credential:REF}`）；Runtime 侧原生 MCP 单独声明 | **原生 MCP 工具不得绕过 DSH 权限与审计**；两条路径：① 经 DSH MCP Manager 暴露为 Host Tool → `ctx.tools.execute`；② Runtime 原生 MCP 以 `origin:"native"` 投影 + 独立权限策略，绝不写 `tool/call` | SDK `mcpServers` 可受控接入，需策略隔离 | **No MCP（明确 U）**；仅经自定义工具扩展桥接 DSH Host Tool | 仅 Host Tool MCP |
| **Plugins** | 可安装、配置、管理的扩展包（DSH bundle / Claude 本地插件 / Pi 扩展） | DSH 侧 `dsh-plugin-manager` 管理安装/启停/版本；Runtime 侧本地插件白名单+目录隔离；辅助会话禁用插件 | 清单校验、版本门禁、secret 不落盘、启停即时生效或 fail-closed | `plugins:[{type:"local",path,skipMcpDiscovery?}]`，辅助会话强制 `[]` | `~/.pi/agent/extensions/`、`<cwd>/.pi/extensions/`、`-e/--extension`，`--no-extensions` | 未开放 |

#### 3.5.1 DSH Host Tool 唯一执行体系（约束 #1）

```text
ctx.tools.getAll(facade) → 每 turn 不可变工具快照 → Driver Bridge
   → ctx.tools.execute({ calls, signal, agent: facade })   // v1 no-log
   → DSH ApprovalService（唯一审批）
   → plugin: 执行记录（权威审计，dshCallId）
   → 结果投影回 Runtime（v1 text-only，非 text 显式报错）
```
- Driver 可以拥有原生工具，但不能绕过 DSH 权限体系执行 DSH Host Tool。
- **Host Tool vs Runtime 原生工具**：DSH Host Tool 统一经上述链路；Runtime 原生工具由 Runtime 自行执行，Driver 只投影 `origin:"native"` 事件与权限请求（`canUseTool` / `permission.*` / `tool_call` block → `ctx.approval.request`），不写 DSH `tool/call`/`tool/result`，不重复审批。
- **审批防双审**：Host Tool 命名空间在 transport 层自动允许（Claude `allowedTools` + 精确 guard；OpenCode `dsh_*` wildcard once；Pi 自定义工具扩展内直接进入 `ctx.tools.execute`），真实审批只发生在 `ctx.tools.execute` 内部。

#### 3.5.2 Host Tool 权威审计表（决策 #2，方案 b）

| 数据 | 权威来源 |
|---|---|
| Host Tool 执行审计 | `plugin:` 记录（v1 no-log，不传 `log`/`toolStep`） |
| Host Tool 调用 ID | `dshCallId`（独立生成，不复用 Claude `toolu_*` 或 MCP requestId） |
| Runtime 原生工具事件 | Driver 原生事件（`origin:"native"`） |
| Transcript Host Tool 投影 | `plugin:` 执行记录 |
| Activity Host Tool 投影 | `plugin:` 生命周期记录 |

**禁止**：仅凭工具名称、执行顺序或 FIFO 推断 Claude Runtime `toolu_*` 与 `dshCallId` 的对应关系。Transcript 可重建 Host Tool 调用与结果，但必须使用明确的 DSH 关联 ID。

#### 3.5.3 Pi 自定义工具扩展桥（决策 #4）

```text
Pi Agent
   │
   ▼
Pi Custom Tool Extension
   │
   ▼
DSH Host Tool Bridge
   ├── ctx.tools.getAll(facade)
   ├── Schema Mapping（明确映射 + 验证）
   ├── ctx.tools.execute()（唯一执行入口）
   └── DSH ApprovalService（唯一审批）
   │
   ▼
Host Tool Result（text-only v1；非 text 明确转换或拒绝）
```

**实施要求（10 条）**：
1. 工具定义从 DSH Host Tool Registry 获取（`ctx.tools.getAll(facade)`）；2. Schema 转换必须有明确映射与验证；3. 禁止直接调用 Tool Definition 的 execute；4. 审批只经过 DSH ApprovalService；5. 每个 turn 建立独立工具快照；6. 支持 `AbortSignal`、取消、超时与并发限制；7. 记录统一 `dshCallId`；8. 处理 Pi 原生工具与 DSH Host Tool 的命名冲突；9. 对非 text 返回内容建立明确转换或拒绝策略；10. 上述契约与测试全部通过后才可声明 `capabilities.tools.hostBridge = "full"`，实施期间保持 partial，不提前宣称 full。

### 3.6 C6 · Settings Contract（模型、Driver、工具、扩展配置）

**锚点**：`ctx.settings`（`dsh-settings`：`Config.volatile()` 表单、revisioned descriptors、secret role redaction、profile patch 持久化、reset 语义）、`dsh-client-ui-settings-agent-loop`（决策 #5 唯一扩展入口）、`dsh-mcp-manager`、`dsh-plugin-manager`、`RuntimeModelResolver`。

**统一入口（决策 #5）**：扩展现有 `dsh-client-ui-settings-agent-loop`，**不新增** Dock 自有 settings section client slot，避免两套设置体系。由 Dock 提供设置内容，配置持久化由对应 DSH 服务负责；UI 不直接读取或修改 Runtime 私有配置文件；Driver 不支持的设置显示能力状态，不提供无效选项。

```text
Settings
├── General
├── Agent Runtime
│   ├── Driver
│   ├── Session
│   └── Runtime Behavior
├── Models
│   ├── Providers
│   ├── Models
│   └── Effort
├── Tools
│   ├── Host Tools
│   └── Permissions
├── Extensions
│   ├── Hooks
│   ├── MCP Servers
│   └── Plugins
└── Advanced
```

**统一设置域（DSH 为唯一来源）**：
1. **Driver 选择/默认**：`defaultDriver`、`sessionDrivers`、`presetDrivers`；不得热迁移运行中 Session，冲突 `DRIVER_SWITCH_FORBIDDEN`。
2. **模型与推理**：DSH 默认 `agentDefaultModel` + `model/selection` + `ResolvedModelConfig`；Driver 只能消费冻结绑定快照，不接受自带 `model/provider/endpoint/apiKey/secretRef/maxTokens`（`RUNTIME_CONFIG_FORBIDDEN`）；后续模型选择/切换按统一 Model Contract 规划，Claude `reasoningEffort` 映射、Pi `defaultThinkingLevel`/`set_thinking_level` 均以此为准。
3. **Runtime 安装/发现**：`enabled/customPath/extraArgs/envOverrides/timeoutMs/exitPolicy/autoDetectUpdates/knownPath`；严禁模型与凭证字段；`envOverrides` 需 `LD_PRELOAD`/`NODE_OPTIONS` denylist 与 Windows `.cmd` 转义防护。
4. **工具与扩展**：MCP Servers（DSH 托管）、Plugins（bundle/local）、Hooks 白名单、Host Tool 超时/并发策略；设置页展示实时状态（connected/disconnected/error/restart/probe）。
5. **UI Settings 投影**：统一 Settings 页读取描述符与状态，不直接读 Runtime 配置文件；所有 secret role 仅显示存在性标记。
6. **热更新边界**：设置变更在安全边界生效；活动 turn 内不得重建模型绑定、工具快照或 Runtime 连接；需要重连时按 turn 边界执行并保留旧绑定/旧连接直到新配置验证通过。

---

## 4. 模块依赖关系

```text
┌──────────────────────────────────────────────────────────────────────┐
│ UI Layer（扩展 dsh-client-ui-settings-agent-loop + 统一投影视图）      │
│  SettingsPage  ActivityView  TranscriptView  QuestionPanel  InputBar │
└───────────────▲──────────────────────────────────────────────────────┘
                │ Canonical Projection / Remote API（单一投影契约）
┌───────────────┴──────────────────────────────────────────────────────┐
│ Dock Core（dsh-agent-runtime-dock/src）                               │
│  protocol.mjs(契约校验/三态能力)   dock.mjs(唯一Factory/路由)          │
│  link/link-store(DriverSessionLink)   registry.mjs                    │
│  runtime/external-agent-facade.mjs(★前置改造：多模态/steer/inject)     │
│  runtime/pending-interaction-manager.mjs(★扩展：Question/steer 结算)   │
│  runtime/canonical-event-bus.mjs(★统一：29+事件→已知+plugin 记录)       │
│  runtime/transcript-projector.mjs(★新增：Transcript/Activity 重建)     │
│  runtime/host-tool-bridge.mjs(ctx.tools.execute 唯一入口, v1 no-log)   │
│  management/{model-resolver,model-binding,model-adapters,manager}     │
│  interaction/{input-adapter,question-bridge}(★新增：C1/C2 适配层)      │
└───────▲──────────────▲──────────────▲───────────────────▲────────────┘
        │              │              │                   │
┌───────┴──────┐ ┌─────┴──────┐ ┌─────┴──────┐  ┌─────────┴────────┐
│ claude/      │ │ opencode/  │ │ pi/ (★新增)│  │ native-driver.mjs│
│ driver       │ │ driver     │ │ driver     │  │ (官方 AgentLoop)  │
│ session      │ │ session    │ │ session    │  │                  │
│ sdk-client   │ │ api-client │ │ rpc-client │  │                  │
│ event-adapter│ │ event-...  │ │ event-...  │  │                  │
│ approval/q-  │ │ approval/h │ │ ui-bridge  │  │                  │
│ host-tools   │ │ host-tools │ │ ext-tools  │  │                  │
│ model-binding│ │            │ │ model-...  │  │                  │
└───────┬──────┘ └─────┬──────┘ └─────┬──────┘  └─────────┬────────┘
        │              │              │                   │
  Claude SDK      OpenCode v2       Pi 0.49.3         DSH AgentLoop
  0.3.358         serve + SSE       --mode rpc        (captured factory)
```

**依赖方向铁律**：UI → Canonical Projection → Dock → Driver → Runtime；Driver **不得**反向依赖 UI、其他 Driver 或旧 `relay-dsh-plugin-claude`/`dsh-loop-dock` 生产代码（仅参考算法）。`dsh-agent-runtime-dock` 不把 DSH 包放入 `dependencies`，只声明 peer。

**共享基础模块（先建后接）**：
- `runtime/canonical-types.mjs`：六份契约的运行时类型/校验器（由 `docs/schemas/*` 回填生成）。
- `runtime/input-adapter.mjs`：`UserMessage/ContentBlock` 校验、附件读取、大小/类型限制、非 text 块 fail-closed。
- `runtime/interaction-controller.mjs`：steer/inject 排序、`steerSeq`、deadline、quiescence、与 `PendingInteractionManager` 的统一结算。
- `runtime/question-bridge.mjs`：`CanonicalQuestionRequest` ↔ `ctx.userQuestions.ask/askTimed` ↔ Driver 回写，多题/取消/超时/并发。
- `runtime/transcript-projector.mjs`：Transcript 与 Activity 双视图独立重建、ID 关联矩阵、边缘事件兼容矩阵、`plugin:` 审计投影。
- `runtime/capability-matrix.mjs`：由实测生成 `{ supported, partial, unsupported }` 三态矩阵与 UI 展示数据。
- `drivers/pi/*`：`rpc-client.mjs`（JSON 行协议）、`event-adapter.mjs`（AgentEvent → canonical）、`ui-bridge.mjs`（`extension_ui_request/response`）、`ext-tools.mjs`（Pi 自定义工具扩展 ↔ `ctx.tools.execute`）、`model-binding.mjs`、`capabilities.mjs`。

---

## 5. 冻结实施顺序与阶段验收标准（A–G）

> 原 A–F 路线图按本次正式决策重排为 **A–G 七步冻结顺序**；每阶段独立设计 → 实现 → 测试 → 验收 → 能力声明，不允许合并成一个大版本。

### 5.1 M4 / M5 定义

- **M4（Claude Driver 完整交互能力）**：在 P1 已验收 + L1/L2.1 之上，完成 C1/C2/C3/C4/C5/C6 在 Claude 上的完整投影、受控原生扩展接入与 UI 完整体验；P2–P5 与 L2.3 暂停，后续模型能力按统一 Model Contract 规划。
- **M5（Multi-Driver Unified Harness Experience）**：**不是单纯的 Pi Driver 开发阶段**。Pi 是 M5 的重要组成部分，但 M5 的验收对象是「四 Driver 统一契约、统一 Factory/Session/Model/Event/工具与审批/交互 UI、三态 Driver Capability Matrix」。OpenCode/Native 同步补齐 P0/P1 统一投影与声明漂移。

### 5.2 阶段 A–G

#### 阶段 A · 架构冻结与 P1 验收【已实施，待独立验收】
- **入口**：P1 实施完成且修复复验 PASS；当前 `main` @ `ed25e7e`（本地未 push，含 P2–L2.3 未验收提交）。
- **工作包**：A1 仅验收 M4-L2.2 P1（五项风险 + P1 独立审查结论）；A2 冻结本架构五项决策与三条约束；A3 明确 P2–P5、L2.3 暂停并按统一 Model Contract 重新规划；A4 冻结 contract 策略（0.1.0 → 0.2.0 minor 增补）与 §6 底层契约改造清单。
- **出口门禁**：① P1 独立审查 PASS 才允许批准后续工作；② 能力声明与 P1 验收口径一致（不把 P2–P5/L2.3 标为已支持）；③ §6 必须先改项有 owner 与顺序；④ **不 push/不合并发布分支，直到人工放行**。

#### 阶段 B · Claude 核心交互能力【P0：Steer / Inject、Question Bridge、Image/File、Transcript、Activity】
- **前置**：阶段 A 出口 + §6.1–§6.5、§6.7 底层契约改造完成并通过回归。
- **工作包**：
  - B1 **Contract 底座**：`ExternalAgentFacade` 解除 text-only 与 `next-turn` 限制；`ContentBlock` 适配；capability schema 支持三态声明与 `lifecycle.inject`；事件 schema 回填 29 种。
  - B2 **Steer / Inject（仅当前活动 turn）**：保持每 turn 重建 query；SDK spike 验证 `SDKUserMessage` 流在活动 query 内的安全性；`steerSeq`/deadline/`input.steered`；当前工具执行中的投递、多次 steer 排序、inject 对齐、中断后结算；不安全即 P/U，禁止伪造。
  - B3 **Question Bridge**：`AskUserQuestion` → `canUseTool` 拦截 → `ctx.userQuestions.ask/askTimed` → 答案回写；ID 关联、单选/多选/文本、取消/超时、并发多题。
  - B4 **Image / File 输入**：`ctx.attachments` → Anthropic content blocks；有序多模态、元数据/MIME/引用、失败 fail-closed、输出块投影边界实测。
  - B5 **完整 Transcript / Activity Projection**：统一已知事件落盘 + `plugin:` 权威审计（v1 no-log）；`dshCallId` 与 `toolu_*` 不伪关联；两视图独立重建；边缘事件与动态工具更新零中断。
- **出口门禁**：① 相关 capability 仅在测试 PASS 后开启，不支持即 P/U；② 闭环实测（steer 改变当前 turn 后续行为、Question 回答后恢复、多模态到达模型、Transcript/Activity 独立重建并通过稳定 ID 关联）；③ 真实 SDK + 本地 mock endpoint 验证（付费 smoke 单独批准）；④ 全量 0 fail。

#### 阶段 C · 扩展体系【P1：Hooks、MCP Servers、Plugins，统一权限与生命周期】
- **前置**：阶段 B 的 C3/C4/C5 契约稳定。
- **工作包**：C1 Hooks 受控接入（白名单、脱敏、禁止绕过审批）；C2 MCP Servers 与 DSH `dsh-mcp-manager` 统一生命周期、原生 MCP 权限与审计隔离；C3 Plugins 白名单、版本门禁与辅助会话禁用；C4 统一 Extension 状态投影与 Settings 数据源。
- **出口门禁**：三类扩展分别管理且不混淆；原生 MCP/插件不得绕过 `ctx.tools.execute` 与 `ApprovalService`；secret 不落盘；能力声明如实。

#### 阶段 D · UI 完整体验【P1：Settings、Activity UI、Transcript UI、Question UI】
- **前置**：阶段 B/C 的 Canonical Event / Transcript / Question / Settings 契约稳定。
- **工作包**：D1 扩展 `dsh-client-ui-settings-agent-loop` 实现 §3.6 设置树；D2 Activity UI（turn/step/tool/approval/question/steer/interrupt 实时与回放）；D3 Transcript UI（完整对话、多模态、Host Tool 与原生工具分层）；D4 Question UI（单选/多选/文本、超时、取消、重连）；D5 文件/图片展示、工具执行状态、错误/取消/恢复状态。
- **出口门禁**：① UI 仅消费 Canonical Projection/Remote API，零 Runtime 直连、不直接读写 Runtime 私有配置；② 从持久化记录重建的 UI 与实时流一致；③ 设置修改不打断活动 turn、不泄露 secret、不支持项显示能力状态；④ 真实 Web GUI 验收（刷新恢复、取消、错误展示）。

#### 阶段 E · Pi Driver【P1：接入统一契约 + Host Tool 扩展桥 + 原生扩展能力】
- **前置**：阶段 B 的六份 Canonical Contract 稳定 + 阶段 D 的 UI 可消费统一投影（可与 D 部分并行，但不得各自实现一套 steer/Question/Transcript）。
- **工作包**：
  - E0 **Pi Runtime Spike（必须先做）**：固定 `0.49.3` 与解析策略（全局 `openclaw` 嵌套路径 vs 独立安装/customPath）；`--mode rpc` 启动/退出/清理、`new_session`/`switch_session`/`get_messages`、结构化事件样例、`extension_ui_request` 双向桥、`images`/`attachments`、`steer/follow_up/abort`、Windows bash 依赖检查。
  - E1 **Session 生命周期 & Link**：`DriverSessionLink`（`runtimeKind:"pi"`、JSONL 路径/session id/fingerprint）、create/resume/createFromData restore、失败 `DRIVER_RESUME_FAILED`、进程树清理。
  - E2 **Input / Interrupt / Steer / Inject**：C1 + C2 到 RPC 命令映射；`set_steering_mode`/`set_follow_up_mode`；quiescence。
  - E3 **Question Bridge & Approval**：`extension_ui_request/response` ↔ `ctx.userQuestions.ask`；`pi.on("tool_call", {block:true})` ↔ `ctx.approval.request`；超时/取消/会话保持。
  - E4 **Image / File**：`prompt.images`、`UserMessage.attachments`、`@file`；DSH attachment refs 映射与 scale 元数据。
  - E5 **Host Tool Bridge（决策 #4）**：实现 §3.5.3 的 Pi 自定义工具扩展桥，逐条验证 10 项实施要求；实施期间 `partial`，全通过后才 `full`。
  - E6 **Transcript / Activity**：`AgentEvent` → canonical；JSONL v3 → 独立重建；边缘事件矩阵。
  - E7 **Extensions / Model / Settings**：扩展发现与白名单；DSH 模型配置唯一来源（模型/effort/thinking 映射、fail-closed、secret 隔离）；Pi settings 只读诊断，不建第二套设置源；原生 MCP 明确 `unsupported`。
- **出口门禁**：① Pi 通过 L1/L2 契约套件（按真实 capability，三态声明）；② 结构化事件（禁终端文本）；③ RPC UI 桥闭环；④ 与 Claude 共用同一 UI/Question/Transcript/Activity/Host Tool 体系；⑤ 资源清理无孤儿；⑥ 全量回归 PASS。

#### 阶段 F · M5 多 Driver 统一【P0（最终目标）】
- **前置**：阶段 B/C/D/E 出口 + OpenCode M3 技术债 P0/P1 清零。
- **工作包**：F1 统一 Driver Factory / Registry / 选择 / Link / 恢复策略（Native 无特判）；F2 统一 Session 管理与模型配置（DSH 唯一来源、统一 Model Contract）；F3 统一事件协议（29+ 事件、关联 ID 矩阵、`plugin:` 权威审计、边缘事件兼容矩阵）；F4 统一工具与审批（`ctx.tools.execute` 唯一入口、`ApprovalService` 唯一权威、DSH 权限与审计不绕过）；F5 统一交互 UI（一套组件覆盖四 Driver）；F6 **三态 Driver Capability Matrix**（`{supported, partial, unsupported}`，UI 如实展示，Dock 拒绝声明高于实现）；F7 OpenCode/Native 补齐跨进程恢复、Question Bridge、声明漂移修正、callId 与完整 Transcript 对齐。
- **出口门禁**：① 四 Driver 在统一契约测试下逐项 S/P/U 结论；② 同一 Session 操作（发送/图片/steer/提问/中断/工具审批/恢复）UI 体验一致或明确显示不支持原因；③ 无「空实现冒充支持」；④ OpenCode/Native 回归 0 fail。

#### 阶段 G · 全量验收与发布【P0】
- **工作包**：G1 Claude 全量回归；G2 Pi 全量回归；G3 OpenCode/Native 回归；G4 跨 Driver 契约测试（同一向量投影一致性、ID 关联、状态机、独立重建）；G5 多模态与长会话/恢复测试；G6 真实环境 Smoke；G7 DSH 版本升级静态金丝雀（`experiments/m1-compat/check.mjs` → `node --test` → 真实 Profile）；G8 最终发布与能力声明。
- **出口门禁**：① 全量 `node --test`、真实 DSH CLI Profile、真实 SDK/本地 mock 全部 PASS；② 公开能力声明与三态矩阵一致；③ 0 P0/P1 未解决项，P2/P3 全部有 owner 与记录；④ 版本门禁通过；⑤ 回滚点与发布分支确认，人工批准后才 push/发布。

### 5.3 阶段门禁汇总

| 阶段 | 必测维度 | 关键硬门禁 | 能力声明变更 |
|---|---|---|---|
| A | 仅 P1（13/13 专项 + 独立审查） | P1 独立审查 PASS；P2–P5/L2.3 暂停；声明与 P1 一致 | 不开放 selection/effort/跨进程恢复 |
| B | 单元 + 真实 DSH Host + 官方 SDK/mock + 故障注入 | steer 仅当前 turn 且改变后续行为；Question 回答后恢复；多模态到达模型；Transcript/Activity 独立重建；no-log 审计 | 逐项实测后开启对应能力，不安全即 P/U |
| C | 三类扩展生命周期 + 权限/审计 | 无第二套执行体系；原生 MCP 不绕过 DSH；secret 不落盘 | 按受控范围声明 hooks/MCP/plugins |
| D | Web GUI 端到端 + 刷新/恢复 | UI 与重建投影一致；复用现有 Settings 入口；不支持项显示能力状态 | `native.uiActivityProjection` 与实际一致 |
| E | Pi RPC Spike + L1/L2 契约 + 真实 Pi 0.49.3 | 结构化事件；RPC UI 桥闭环；自定义工具扩展桥 10 项验证；MCP 明确 U；full 不提前声明 | 新增 `pi` manifest 三态声明 |
| F | 跨 Driver 契约矩阵 + 四 Driver 回归 | 三态矩阵真实；统一 UI 覆盖；无能力冒充；M3 TD P0/P1 清零 | 四 Driver capability 与 matrix 同步 |
| G | 全量 + 长会话/恢复 + 版本金丝雀 | 0 P0/P1；发布与能力声明一致；人工批准 | 最终正式发布声明 |

---

## 6. 必须先改的底层契约（避免后续返工）

按「阻塞范围 × 返工成本」排序，**这些是阶段 B 的前置条件**。

| # | 文件/契约 | 当前问题（事实） | 必须先改的内容 | 影响阶段 |
|---|---|---|---|---|
| 1 | `src/runtime/external-agent-facade.mjs:98-154` | `send()` 仅允许 `target==="next-turn" && wakeup!==false`；`followup/steer/inject` 经 `extractText` 强制 text-only，否则抛 `DRIVER_CAPABILITY_UNSUPPORTED` | 以 `UserMessage/ContentBlock` 为输入；`send()` 支持 `next-step`/`wakeup:false` 并按 capability 分派；`steer/inject` 传完整 message；保留不支持时显式拒绝 | B/E |
| 2 | `src/protocol.mjs:176-305` `CAPABILITY_SCHEMA` / `validateCapabilities` | 严格白名单，未知键判非法；`lifecycle` 无 `inject`；无三态能力表达（约束 #2）；`native` 六项过粗 | minor 扩展 contract（0.1.0→0.2.0）：新增 `lifecycle.inject`、`input.mediaTypes`、`interaction.{steerModes,questionModes}`、`transcript.alignment`、`extension.{hooks,mcpServers,plugins}` 三态枚举与统一 `{supported,partial,unsupported}` 生成；旧键默认 false 兼容 | 全阶段 |
| 3 | `src/runtime/pending-interaction-manager.mjs` + `DriverSessionRuntime` | 当前围绕 Approval；无 `inject?`/`steer` 回执类型；`cancel` 与 `interrupt` 命名不统一 | 扩展统一管理 Approval / Question / Steer 三类 pending，统一 deadline、单飞结算、session 隔离、`settleAll("cancelled")` 顺序；统一 runtime 方法签名 | B/E |
| 4 | `docs/schemas/agent-events.d.ts` vs `src/protocol.mjs:484-514` | 设计稿 27 种 canonical 事件，实现 29 种（多 `input.steered`、`execution.interrupted`）；映射规则分散在 Driver | 回填设计稿至 29+；定义 Event Contract 单一注册表与 `native → canonical → DSH known / plugin` 映射矩阵；未知事件统一 `driver.raw`；明确 live-only/持久化属性 | B/E/F |
| 5 | **Host Tool 落盘契约（已裁决 = 方案 b）** | 原设计稿与 L2-02 门禁要求 `tool/call`+`tool/result` 同 `callId`；M3/M4 实现为 v1 no-log + `plugin:` 记录 | **不修改现有 no-log 实现，不放宽原门禁，正式明确 `plugin:` 为 Host Tool 权威审计来源（§3.5.2）**；冻结 `dshCallId` 独立生成、`toolu_*` 不伪关联；仅修订架构契约与审计口径 | B/E/F |
| 6 | `src/drivers/{claude,opencode}/capabilities.mjs` | OpenCode 已实现 Host Tool Bridge 却声明 `hostBridge:"none"`；Claude 本地存在 P2–L2.3 未验收内容，不得据此开放声明 | 以**验收口径**同步声明（Claude 仅 P1 + L1/L2.1）；OpenCode 按实测修正 `hostBridge`；新增三态 Capability Matrix 生成源 | A/B/F |
| 7 | Question / Attachment 对接面 | `dsh-user-questions` 支持 `ask`/`askTimed`、`open/continued/settled` 与 `user-question-reply`；`dsh-attachment` 有内容寻址 refs；Dock 尚无统一 QuestionBridge 与 InputAdapter | 新增 `runtime/question-bridge.mjs` 与 `runtime/input-adapter.mjs`，Claude/Pi 复用同一套宿主对接 | B/E |
| 8 | 扩展与设置归属 | `native.*` 二值无法表达「DSH 托管 MCP 可用、Runtime 原生 MCP 不可用」；`appendPluginRecord` 合规风险仍存在 | 拆分 Extension/Settings 契约三态；对 `appendPluginRecord` 做版本门禁与缺失降级（live-only 投影）；Settings 扩展 `dsh-client-ui-settings-agent-loop`，不新增 slot | C/D/E |
| 9 | Transcript / Activity 独立重建（约束 #3） | UI 视图与持久化记录未建立统一独立重建路径；Host Tool 审计分散在 `plugin:` 记录 | 新增 `runtime/transcript-projector.mjs`：从已知事件 + `plugin:` 执行/生命周期记录 + Link 独立重建 Transcript 与 Activity，禁止以 UI 当前状态为历史事实源 | B/D/E/F |
| 10 | 版本门禁与回滚 | 方案 C 强耦合 Cordis/AgentLoop 私有实现；Pi 依赖本机 0.49.3 嵌套安装 | 每阶段出口执行 `experiments/m1-compat/check.mjs` → `node --test` → 真实 Profile；Pi 固定 `0.49.3`；每阶段可回滚提交点 | 全阶段 |

---

## 7. 决策冻结、约束与授权边界

### 7.1 五项最终决策表

| 编号 | 决策事项 | 最终选择 |
|---|---|---|
| 1 | 阶段 A 验收范围 | **仅 P1**；P2–P5、L2.3 暂停实施，纳入总体路线图与统一 Model Contract |
| 2 | Host Tool 落盘契约 | **(b) `plugin:` 权威审计，v1 no-log**；`dshCallId` 独立，不凭名称/顺序/FIFO 推断 `toolu_*` 对应关系 |
| 3 | Claude Mid-turn Steer | **每 turn 重建 query，steer 仅作用于当前活动 turn**；SDK 不安全即 partial/unsupported，不伪造跨 turn query |
| 4 | Pi Host Tool | **自定义工具扩展桥接 DSH Host Tool**（`ctx.tools.getAll(facade) → Schema Mapping → ctx.tools.execute() → ApprovalService`）；全验证后才声明 `full`，实施期 partial；原生 MCP 明确 U |
| 5 | UI Settings | **扩展现有 `dsh-client-ui-settings-agent-loop`**，不新增 Dock 自有 settings section client slot |

### 7.2 三条新增架构约束（§1.4 同步）

1. 不允许 Driver 私自形成第二套 Host Tool 执行体系；所有 DSH Host Tool 经 `ctx.tools.getAll(facade) → Driver Bridge → ctx.tools.execute()`。
2. 统一契约不等于强制能力一致；所有 Driver 实现 `{ supported: [], partial: [], unsupported: [] }`，不支持显式表达，禁止空实现冒充支持。
3. Transcript 和 Activity 必须可独立重建；不得把 UI 当前显示数据当作唯一历史记录，须从持久化事件、消息与工具审计记录恢复完整对话、工具调用及结果、Question 生命周期、Turn 生命周期与 Activity 时间线。

### 7.3 高风险项与授权边界

1. **Claude SDK 活动 query 内 steer 可行性**：每 turn 重建 query 是硬边界；若 SDK 无法安全 steer，声明 partial/unsupported，不得改跨 turn query。
2. **Pi 0.49.3 安装形态**：PATH 无 `pi`，且用户目录含 `lastChangelogVersion:"0.83.0"`；阶段 E0 需确认目标版本与 `customPath`，固定 `testedVersions`。
3. **Pi 自定义工具扩展桥复杂度**：schema、取消、超时、并发、命名冲突与非 text 结果策略需逐条实测，未通过不得声明 `hostBridge:"full"`；原生 MCP 始终 U。
4. **DSH `userQuestions` 的 timed/continued 语义**：Claude `AskUserQuestion` 为阻塞工具调用；不支持 timed 不得假装支持。
5. **contract 0.1.0 → 0.2.0 兼容性**：扩展 `CAPABILITY_SCHEMA` 与事件类型需通过注册表与现有测试回归。
6. **需人工单独批准**：真实付费模型 smoke、push、合并发布分支；未批准前继续保持本地提交状态。

---

## 8. 附录 · 证据索引

- **契约与设计**：`docs/00-joint-audit-report.md`、`docs/01-agent-driver-contract.md`、`docs/02-migration-and-roadmap.md`、`docs/03`–`07`、`docs/schemas/agent-driver.d.ts`、`docs/schemas/agent-events.d.ts`。
- **M2/M3**：`docs/m2/README.md`、`model-resolver.md`、`model-adapters.md`、`cli-discovery.md`、`security.md`、`docs/m3/README.md`、`m3-acceptance-report.md`、`m3-technical-debt.md`、`m3-b2.1-input-interrupt-bridge.md`、`m3-b2.2.1-approval-bridge.md`、`m3-b2.3.1`–`b2.3.4`、`m3-b0-opencode-runtime-api-spike.md`。
- **M4**：`docs/m4/README.md`、`m4-claude-driver-implementation-plan.md`、`m4-claude-driver-l1-report.md`、`m4-l2-host-tool-bridge-design.md`、`m4-l2-host-tool-acceptance-report.md`、`m4-l2-model-binding-design.md`、`m4-l2-model-binding-p1-report.md`、`m4-l2-model-binding-p1-acceptance.md`；`m4-l2-model-binding-acceptance-report.md` 与 `m4-l2-cross-process-resume-report.md` 仅作为未验收本地提交的事实索引，不作为本轮实施状态依据。
- **实现源码**：`dsh-agent-runtime-dock/src/protocol.mjs`、`dock.mjs`、`link.mjs`、`link-store.mjs`、`native-driver.mjs`、`capture.mjs`、`runtime/external-agent-facade.mjs`、`runtime/pending-interaction-manager.mjs`、`drivers/claude/{capabilities,driver,session,sdk-client,event-adapter,approval-bridge,host-tool-bridge,model-binding}.mjs`、`drivers/opencode/{capabilities,driver,event-adapter,approval-bridge,host-tool-bridge}.mjs`、`management/{model-resolver,model-adapters,model-binding,manager}.mjs`。
- **DSH 0.3.0-rc.5 宿主证据**（`C:\Users\mongezheng\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\`）：`dsh-llm/src/types.ts`（ContentBlock/ImageBlock/FileBlock）、`dsh-attachment/src/types.ts`（AttachmentRef/AdmittedPromptContentPart）、`dsh-user-questions/src/types.ts` 与 `README.md`（AskUserQuestionItem/ask/askTimed/open|continued|settled）、`dsh-mcp-manager/README.md`、`dsh-settings/README.md`、`dsh-plugin-manager/package.json`、`dsh-client-ui-settings-agent-loop` / `dsh-client-ui-user-questions` / `dsh-client-ui-attachment`；Claude SDK `0.3.358` `sdk.d.ts`（`query`/`SDKUserMessage`/`AskUserQuestion`/`hooks`/`mcpServers`/`interrupt_*` capabilities）。
- **Pi Runtime 证据**：`C:\Users\mongezheng\AppData\Roaming\npm\node_modules\openclaw\node_modules\@mariozechner\pi-coding-agent\{package.json,README.md,docs/rpc.md,docs/sdk.md,docs/session.md,docs/extensions.md,dist/modes/rpc/rpc-types.d.ts,dist/modes/rpc/rpc-mode.js,dist/core/agent-session.d.ts}`；`@mariozechner/pi-agent-core/dist/types.d.ts`、`dist/agent.d.ts`；`C:\Users\mongezheng\.pi\agent\settings.json`；DSH ASAR 中 `dsh-llm-pi-ai` 与 `@earendil-works/pi-ai@1.9.0` 仅 provider 适配器。

---

> **变更纪律**：本文件为设计文档，不修改生产代码。后续每阶段必须先出具该阶段的设计/验收方案并获批准，再实施；能力声明只能在对应契约测试 PASS 后变更；除人工明确批准外，不 push、不合并发布分支、不执行真实付费模型调用。

---

## 9. 本地实施进度与验证快照（v3 · 2026-12-25）

> **用户指令**：本地目标全部完成、不中间停止；随后明确「Pi 先不动，先只做 OpenCode 和 Claude」。Pi Driver 本轮 **parked（不实现、不注册）**；本轮交付覆盖 Core Contracts、Claude、OpenCode、统一 UI、M5 声明同步与全量验证。所有改动仅本地、未 commit/push。

### 9.1 已实现并验证的工作包

| 工作包 | 内容 | 主要文件 | 验证 |
|---|---|---|---|
| B1 Core Contracts | 三态能力 schema（可选 `interaction`/`transcript`/`extension` 组、`lifecycle.inject`、`capabilityState()`）；`ExternalAgentFacade` 支持完整 `ContentBlock` 与 `next-step`/`wakeup:false` 输入；共享 `input-adapter`、`question-bridge`、`transcript-projector`、`capability-matrix`；事件 schema 回填至 29 种 canonical 事件 | `src/protocol.mjs`、`src/runtime/*.mjs`、`docs/schemas/*.d.ts` | 5 项契约测试通过（`test/runtime/canonical-contracts.test.mjs`） |
| B2 Claude Steer/Inject | `ClaudePromptStream` 可推送 `AsyncIterable<SDKUserMessage>`（`priority:now/later`、ack、cancelPending、close）；steer/inject 仅当前活动 turn，带 `steerSeq`、deadline、超时取消队列、回执、`input.steered` + `plugin:agent-driver/control` 审计；每 turn 重建 query 不变 | `src/drivers/claude/sdk-client.mjs`、`session.mjs` | `claude-interaction.test.mjs` 6/6 |
| B3 Claude Question Bridge | `canUseTool` 拦截 `AskUserQuestion` → 共享 Question Bridge → `ctx.userQuestions.ask` → `{behavior:"allow", updatedInput:{answers}}`；`questionId/callId/requestId` 关联、多选、自定义文本、超时/取消/并发、拒绝畸形形状 | `src/drivers/claude/question-bridge.mjs`、`approval-bridge.mjs`、`driver.mjs` | `claude-question.test.mjs` 6/6 |
| B4 Claude Image/File | 有序 text/image/file → Anthropic content blocks（base64 仅内存）；`ctx.attachments.readImage/readFile`；媒体类型/大小校验、fail-closed；输出 image/file 仅保留元数据、base64 不落盘 | `src/drivers/claude/input-adapter.mjs`、`event-adapter.mjs` | `claude-multimodal.test.mjs` 5/5 |
| B5 Claude Transcript/Activity | canonical + `plugin:` 记录独立重建；native/raw 的 base64 脱敏；`user.question.*` 审计；不改 no-log Host Tool 契约、不推断 `toolu_*` 对应 | `src/drivers/claude/event-adapter.mjs`、`src/runtime/transcript-projector.mjs` | `claude-projection.test.mjs` 1/1 |
| C Claude Extensions（受控） | 白名单：`PostToolUse` 脱敏 hook、仅 stdio MCP servers、仅位于 session cwd 内的 local plugins（强制 `skipMcpDiscovery`）、`settingSources` 恒为 `[]`；默认行为不变；禁止配置在发布 Agent 前 fail-closed | `src/drivers/claude/extensions.mjs`、`sdk-client.mjs` | `claude-extensions.test.mjs` 8/8 |
| D Unified UI | console API：`/transcript`、`/activity`、`/questions`、`/capabilities`、`/settings`（只读、token、深度脱敏，基于持久化事件独立重建）；`ui/console.html` 增加 Settings/Activity/Transcript/Question 面板与三态能力矩阵；`client.js` 提供统一设置树并**扩展 `dsh-client-ui-settings-agent-loop`**（不新增 slot）；`plugin.mjs` 注入 eventSource/drivers 接线 | `src/management/console-server.mjs`、`ui/console.html`、`client.js`、`src/plugin.mjs`、`package.json` | `console-ui.test.mjs` 7/7；既有 console 测试通过 |
| E OpenCode（本轮） | Question Bridge：`form.created` → `ctx.userQuestions.ask` → `form.reply`/`form.cancel`，仅 `string`/`multiselect`+options 白名单、否则 fail-closed 取消；API 新增 `replyForm/cancelForm/listForms`；能力声明同步（hostBridge 修正为 `full`、userQuestions true、questionModes blocking、transcript.independentRebuild true、uiActivityProjection true） | `src/drivers/opencode/question-bridge.mjs`、`driver.mjs`、`api-client.mjs`、`capabilities.mjs`、`event-adapter.mjs` | `opencode-question.test.mjs` 5/5；既有 OpenCode 回归全绿 |
| F M5 统一 | 三态能力矩阵 + 跨 Driver conformance 套件；Native 增补 `lifecycle.inject` 与 optional 组；OpenCode 声明漂移修正 | `src/runtime/capability-matrix.mjs`、`test/conformance/unified/unified-contract.test.mjs`、`src/native-driver.mjs` | conformance 3/3 |
| G 全量验证 | 全量 `node --test`：**307 tests / 307 pass / 0 fail / 0 skipped**（44.6s，bundled Node） | — | PASS |

### 9.2 当前能力声明（已实测，非目标）

- **Claude**：`compatLevel: "L2"`；`permissions.userQuestions: true`；`input.images: true`、`input.attachments: true`（mediaTypes: png/jpeg/webp/gif/pdf/txt/md/json）；`lifecycle.steer: true`、`lifecycle.inject: true`；`native.uiActivityProjection: true`；`interaction: {steerModes:"current-turn", questionModes:"blocking"}`；`transcript: {alignment:"aligned", independentRebuild:true}`；`extension: {hostToolBridge:"full", hooks:"partial", mcpServers:"partial", plugins:"partial"}`；`native.{configSources,plugins,hooks,mcpServers,redaction}` 仍为 false。
- **OpenCode**：`compatLevel: "L1"`；`tools.hostBridge: "full"`（原「none」为陈旧声明）；`permissions.userQuestions: true`；`interaction: {steerModes:"current-turn", questionModes:"blocking"}`；`transcript: {alignment:"partial", independentRebuild:true}`；`input.images/attachments: false`；`models.*: false`。
- **Native**：增补 `lifecycle.inject: true` 与 `interaction/transcript/extension` 组（镜像官方能力，`compatLevel` 仍 L1 声明）。

### 9.3 明确未完成 / 限制

1. **Pi Driver 暂停**（用户决定「Pi 先不动」）：无 `src/drivers/pi/`，未注册，不参与本轮测试；§5 阶段 E 仍为后续路线。
2. **OpenCode**：Image/File 输入仍 `false`（Runtime 能力限制）；Transcript `alignment: partial`（完整对齐剩余 M3-E2）；跨进程恢复仍 deferred；动态工具零中断仍为 turn 边界安全刷新。
3. **Claude**：Question Bridge 仅阻塞 `ask`（不支持 `askTimed/continued`）；文件输入仅白名单 mediaTypes 且需 ref.mediaType 或受支持扩展名；扩展接入为受控 partial profile；未做真实付费 smoke。
4. **全局**：仅用官方 SDK + 本地 mock / 真实 DSH Host + fake SDK 验证；未执行真实付费模型调用、未 push/commit。


---

## 10. 直接实施轮次记录（v4 · 2026-12-25，本地未提交）

针对只读基线发现的问题，按「先修契约错误 → 再接入真实输入 → 最后恢复」落地：

1. **Canonical Event 字段校验**：`src/protocol.mjs` 为 10 个已使用事件（agent.message.completed / tool.started / tool.completed / tool.failed / input.steered / execution.interrupted / user.question.required / tool.approval.required / tool.approval.resolved / turn.completed）增加 required+type 校验；失败返回 `{ok:false, issues, code:'CANONICAL_EVENT_INVALID', eventType, validationErrors}`（成功仍为 `{ok:true, issues:[]}`）；两个 Driver 的 emit/ingest 把失败记入 `invalidCanonicalEvents` 而非静默丢弃。
2. **OpenCode Event Adapter 对齐**：新增 `normalizeMessageCompleted` / `normalizeToolEvent` / `normalizeQuestionEvent`（`event-adapter.mjs`）；`agent.message.completed→content[]`、`tool.started→arguments`、`tool.completed→content+isError:false`、`execution.interrupted→turnId`、`input.steered→turnId/steerSeq/mode/status`（保留 inboxId 供回执关联）、`user.question.required→AskUserQuestionItem[]`。`DshEventProjection` 的 `payload.text` 读取改为 content 拼接。Claude adapter 同步对齐同样的 payload 字段。
3. **OpenCode Input Adapter**：新增 `src/drivers/opencode/input-adapter.mjs`（`convertCanonicalInputToOpenCode` / `OpenCodeInputStaging`），经 `readAttachmentBytes(ctx, ref, signal)` 读附件 → staging 目录 → `file:` URI 写入 `prompt.files`；真实 OpenCode v2.6.7 集成测试验证 LLM 请求收到 image block 与文件文本、base64 不落盘；`input.images/attachments=true`、mediaTypes 开放；不支持格式 `INPUT_ATTACHMENT_UNSUPPORTED`；staging 在 turn 结束/dispose 清理。
4. **Claude Question 错误路径**：`question-bridge.mjs` 新增 `classifyClaudeQuestionFailure` / `claudeQuestionDenyMessage`；timeout / cancelled / unavailable / invalid / failed / pending-unsupported 分别映射，且发射可观测 `driver.raw`（native.type=`ask_user_question.rejected`，raw.reason）。保留 `askTimed:false` 与既有 canUseTool 主路径，不实现 Deferred/PreToolUse。
5. **Capability / Manifest**：OpenCode `permissions.callIdCorrelation=false`（ocCallId 原生关联不可用；DSH dshCallId 不等于原生关联）；`compatLevel` 改为 `deriveCompatLevel(capabilities)`（结果 L1）；两个 Driver 的 manifest.permissions 补齐实际使用的 tools/approval/userQuestions/attachments/models 等。
6. **OpenCode Resume（阶段 1）**：新增 `driver.detachSession(sessionId)`（in-process：撤掉 DSH facade、保留 server/stream/native session）与 `resume()` reattach 路径（`sessionData.open` → `createExternalAgentHandle` restore → 重新 `attachFacade` → `hostToolBridge.start()`）；恢复前用 `client.getSession(nativeSessionId)` 验证，失败/身份不匹配明确 `DRIVER_RESUME_FAILED`；不创建新 native session。Link extra 增加 `runtimeDataDir` / `projectDirectory` / `serverEndpoint`。**跨 OS 进程恢复仍未实现**：`OPENCODE_DB`/XDG 数据目录位于 launcher tempDir，dispose 会被 cleanupSpec 删除；`opencode serve` 密码只在内存；跨进程跳过验证，不宣称支持。

**验证**：`node --test` → **319 tests / 319 pass / 0 fail**（新增：`test/runtime/canonical-payload-validation.test.mjs` 4、`test/drivers/opencode-input.test.mjs` 3、`test/drivers/opencode-reattach.test.mjs` 3、claude-question 新增 2）。OpenCode input 测试是真实 `opencode.exe v2.6.7` + mock LLM，不是 mock Driver。
