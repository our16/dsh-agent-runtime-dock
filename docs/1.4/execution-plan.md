# 1.4 优化计划评审与执行计划

> 状态：实现、文档、全量回归（420/420 pass）、打包、Git 提交/推送、tag `v1.4.0`、GitHub Release 与 **npm publish（`dsh-agent-runtime-dock@1.4.0`，`latest=1.4.0`）** 均已完成（2026-12-26）；npm 发布使用用户 User 作用域 `NPM_TOKEN`（临时 userconfig，不落盘/不入日志）。更新见 §6 执行记录与 [`acceptance-report.md`](./acceptance-report.md)。
> 设计输入：`docs/11-1.4-optimization-design.md`（v0.1 草案）。
> 目标版本：`dsh-agent-runtime-dock@1.4.0`；基线 HEAD `393b0df`（1.3.0 + 协议文档）；全量测试基线 **356 / 356 pass, 0 skip**（约 65s）。
> 执行模式：无人值守多 Agent 并行（共享任务板 task-1..task-4 起步），由 lead 统一审查、合并、回归、提交与发布。

---

## 1. 评审结论（对 v0.1 草案的审核意见）

总体判断：草案方向正确、边界清晰（DSH 唯一事实来源、凭证不落盘、fail-closed、Mock-first），O1/O2/O3/O4 确为高价值 P0。但按当前仓库实况，有几处需要先修正或收窄，否则会返工：

| # | 评审发现 | 处理决定 |
|---|---|---|
| R1 | 草案在 1.3.0 + 协议文档之后编写，但未记录真实回归：DSH `agent-default-model` 已改为 `opencode-go/deepseek-v4.1-flash@high`（llm-pi-ai 的 per-model endpoint provider）。空白会话选择 claude/opencode 时，`RuntimeModelResolver` 取不到 endpoint，preflight 失败并回滚 native；前端仅显示 `⚠`（title 中才有错误）。 | **新增 O11（P0）**，先于/并行于其它项修复：pi-ai per-model endpoint 解析、adapter 支持、可操作失败提示。O6（OpenCode effort）因此从 P1 提前为 P0 依赖。 |
| R2 | §4.3 假设可直接使用官方 `Inbox`/投影，但 `@deepseek-ai/dsh-agent-loop` 只导出 `AgentLoop`，`ReactLoopInbox`/`inboxProjectionDefinition` 不在公开导出中。被捕获的 AgentLoop 已向 `sessionProjections` 注册 `inbox` 投影，可读取其状态；事件 `agent/inbox/spliced` 与 `agent/inbox/{inserted,claimed,discarded}` 为官方契约。 | **调整 O3 实现路径**：可读已注册投影或移植官方 inbox 折叠/命令逻辑（注明来源）；必须使用官方事件类型，不新增持久事件。先验证投影读取 API。 |
| R3 | O6 不只是“能力补齐”：DSH 默认选择带 `reasoningEffort: 'high'`，OpenCode adapter 当前 `parameters.reasoningEffort: unsupported`，即使 endpoint/凭证/协议都通过也会被参数检查拒绝。 | **O6 Spike 提前**并作为 O11 的关键路径；若 variant 映射不能验证，O11 对 OpenCode 仍需给出清晰的失败 tip 并记录 no-go，不得静默丢弃 effort。 |
| R4 | O5（多模型复用）与 O9（callIdCorrelation）依赖 OpenCode 内部行为，草案已标 Spike-gated，但未给 no-go 后的明确收尾。 | 保持 Spike-gated；**时间盒**，结论写 `docs/1.4/spikes/`；不通过即保留重建路径/`callIdCorrelation:false` 并在文档/能力声明中诚实记录，不阻塞其它项，不做无证据的能力升级。 |
| R5 | O4 若按草案“重排整个事务”大改 OpenCode `_switchModel`，容易破坏现有 6 组控制/恢复/host-tool 测试；实际重复主要是 preview/credential/commit 解析。 | **收窄 O4**：抽出共享 `model-switch.mjs`（preview/credential/commit/summary）并让两 Driver 委托；保留各 Driver 已验证的资源准备→commit→swap 顺序与失败清理；不改变 OpenCode host 生命周期（O5 另行处理）。 |
| R6 | O1 草案未明确 `select()` 与 initial/live 相等的 no-op 边界、以及 live reattach 的归属；O2 未明确诊断字段与 credentialStatus 复用条件。 | 以 §4.1 伪代码 + 增补测试为准：新进程 select 同值也追加新意图；同进程同 live/initial 值 no-op；live reattach 共享 controller；`credentialRefresh: refreshed/skipped/unavailable` 只读诊断不写 Binding。 |
| R7 | O7 草案允许刷新 endpoint/参数，但管理台/UI 非必需；且若与 O5 交织会扩大改动面。 | 默认冻结语义不变；**先交付 manager 显式 refresh API + 两 Driver 生效 + OpenCode 配置变更识别**，UI 入口不做硬性要求（后续可加）。不自动刷新。 |
| R8 | 生产环境已出现两类残留：`~/.dsh/agent-runtime-dock/opencode-sessions/*.tmp-*` 与 `%TEMP%\dsh-oc-*` 大量目录；`ui-config.json` 中还有测试留下的 `diag-plugin-rebind-*` 条目。 | O8 按所有权标记 + TTL + owner 进程存活 + 路径校验实现启动 GC 与受控清理；**不在本次自动删除生产历史目录**（需人工/后续授权），报告中提示；测试只用隔离目录。 |
| R9 | 草案 §7 Phase 4 写“经用户授权后发布”；用户本次要求“无人值守完成计划内容”。1.3.0 已提交但未发布（npm latest 1.2.0，tag 最新 v1.2.0）。 | 本次视为授权完成实现、文档、版本号、commit/push/tag/Release；**npm publish 若本机无可用 npm 认证则记为 BLOCKED**，不绕过、不泄露 token；发布后保留 1.3.0 CHANGELOG 记录，直接发 1.4.0。 |
| R10 | 草案测试矩阵缺省选择/驱动切换回归与 UI 错误提示用例。 | 增补 T-A3（O11 选择驱动）、T-F5（失败提示/错误映射）、T-S2（提示不泄露 secret / endpoint 只读诊断）等验收项（见 §4）。 |

---

## 2. 优先级与优化后的执行轨道

```text
P0（并行）  A. O11 选择驱动修复 + 失败 tips        [task-1 · selection-fix]
             B. O1/O2/O4（→O7）恢复语义与切换事务   [task-2 · model-core]
             C. O3 Facade inbox/maintenance/options  [task-3 · facade-inbox]
             D. O6 effort Spike → O5/O9 Spike，O8 GC [task-4 · opencode-spikes]
P1（依赖）  E. O6/O5/O9 通过 Spike 的实现 + O7 收尾   [lead 指派 opencode-integration]
P2（收尾）  F. 文档同步（docs/10、protocol、README）  [docs-release]
             G. 全量回归 + 独立复核 + 打包检查         [verifier / lead]
             H. 1.4.0 版本号、CHANGELOG、提交、tag/Release、npm（视认证）
```

依赖关系：
- B 的控制器接口（`current()`/`select()`）被 C 的 live options 读取；保持接口不变，C 不修改 B 的语义。
- A 的 adapter/resolver 改动与 B 的 Driver 改动分属不同文件；A 需要 O6 结论才能让 OpenCode 在 `reasoningEffort=high` 下真正通过，故 D 的 O6 Spike 最先出结论。
- E 仅 B、A、D 的稳定成果落地后由 lead 指派；避免与 B 同时改 `drivers/opencode/driver.mjs`。
- F/G/H 在功能稳定后进行；任何 commit 只 `git add` 明确文件，不夹带无关改动。

---

## 3. 任务板与写入边界（协作约定）

| 任务 | 负责人 | 范围 | 写入边界（摘要） |
|---|---|---|---|
| task-1 | selection-fix | O11：pi-ai endpoint 解析、opencode-go adapter、UI hint/tip、回归测试 | `management/model-resolver.mjs`、`model-adapters.mjs`、`ui-api.mjs`、`dsh-packages.mjs`、`client.js`、相关测试 |
| task-2 | model-core | O1/O2/O4（O7 余力） | `management/model-binding.mjs`、`model-switch.mjs`(新)、`manager.mjs`、`drivers/claude/*`、`drivers/opencode/{model-selection,driver}.mjs`、相关测试 |
| task-3 | facade-inbox | O3 | `runtime/external-agent-facade.mjs`、`runtime/` 新 helper、`drivers/*/capabilities.mjs`、`capability-matrix.mjs`、相关测试 |
| task-4 | opencode-spikes | O6 Spike→O5/O9 Spike、O8 GC | `management/runtime-launcher.mjs`、`management/state-gc.mjs`(新)、`plugin.mjs`(仅 GC 接线)、`experiments/1.4/`、`docs/1.4/spikes/`、相关测试 |

通用规则：不改官方 DSH 包/生产 profile；不读写生产 sessions 或凭证值（诊断只读脱敏元数据）；不调用真实付费 Provider；不 commit/push（lead 统一）；不改 `docs/CHANGELOG.md`/`package.json`（发布阶段统一）。

---

## 4. 验收矩阵（在草案 §6 基础上增量）

草案 T-A1/A2、T-F1–F4、T-M1、T-O1–O5、T-S1、T-L1 全部保留；新增/强化：

| 编号 | 场景 | 必须断言 |
|---|---|---|
| T-A3 | 空白会话选择驱动（O11） | 隔离 DSH host：DSH 当前模型为 `opencode-go/deepseek-v4.1-flash` 形态（pi-ai per-model endpoint + reasoningEffort）时，选 OpenCode 能成功创建 live Agent 并完成一次 mock turn（无真实 Provider）；不兼容组合（如 Claude + openai-completions endpoint）返回明确 code + 可操作 hint，且 native 回滚后仍可发送；不静默改模型。 |
| T-F5 | 失败提示 | UI API 错误含 `hint`/可读建议；客户端在 chip/设置里显示可见、可关闭的提示（不仅 title），包含所选驱动/模型与建议；不泄露 secret。 |
| T-O6 | OpenCode effort | Spike 结论落地：通过则 `reasoningEffort` 映射到 variant 且请求体有证据、切换/恢复生效、不支持值 fail-closed、能力声明/文档同步；不通过则保持 unsupported + 明确错误/文档。 |
| T-O7 | 显式 refresh | 同模型新 endpoint/参数经显式 API 生效；模型不同拒绝并提示走 switch；失败旧 Binding 不变；OpenCode config 变化触发重建；默认恢复不自动刷新。 |
| T-GC | O8 | 只删带标记且过期/owner 已退出目录；有效期内、无标记、live 会话、非插件目录不删；路径穿越拒绝；Windows 重试；启动接线幂等。 |
| T-REL | 发布 | `npm pack --dry-run` 内容正确；版本/lock/CHANGELOG 同步；tag 指向发布提交；npm/GitHub Release 结果如实记录（无认证 BLOCKED）。 |

---

## 5. 风险与回滚（增补）

| 风险 | 缓解 |
|---|---|
| pi-ai catalog 导入在部分 DSH 安装缺失/结构变化 | helper 防御式 import + try/catch 降级为 undefined；有注入式 fake 测试；不影响原有 provider 路径 |
| O11 tips 只在前端做映射，错误信息漂移 | 服务端生成稳定 `hint`（基于 code/causeCode/reasons），客户端只展示；加 API 单测 |
| O6 variant 映射不实或 provider 差异 | Mock LLM 请求体证据 + 能力矩阵诚实声明；不通过保持 fail-closed 并在 tip 说明 |
| O3 改动破坏 steer/inject/followup 既有语义 | 先跑现有 claude/opencode control/input 测试作为护栏；新语义逐项测试；必要时保留兼容路径 |
| 共享文件被并行修改 | 任务写入边界互斥；lead 审查最终 diff 并在全量回归前统一处理冲突 |

---

## 6. 执行记录

| 时间 | 事件 |
|---|---|
| 2026-12-26 20:xx | 读取并评审 docs/11；确认 HEAD 393b0df / 基线 356 pass；定位 O11 根因（pi-ai endpoint 缺失、OpenCode effort 参数、UI 提示不可见）。 |
| 2026-12-26 20:xx | 创建 task-1..task-4，启动 selection-fix / model-core / facade-inbox / opencode-spikes 四个并行 Agent。 |
| 2026-12-26 20:xx–21:xx | Spike 完成：O6 GO（15/15）、O5 GO（12/12）、O9 GO 限定（11/11）；结论写入 `docs/1.4/spikes/` 与 `experiments/1.4/`；O8 GC 实现 + `test/management/state-gc.test.mjs`。 |
| 2026-12-26 21:xx | task-1（O11）、task-2（O1/O2/O4/O7）、task-3（O3）完成：pi-ai endpoint/协议与 UI hints、恢复语义与 Binding-first、共享 `model-switch.mjs`、Facade 持久 inbox/maintenance/live options；lead 记录中间全量 **412/412 pass**。 |
| 2026-12-26 21:xx | task-5 落地 O9（`callIdCorrelation: true`、`models.effort: true` → L2）并实现 O5 多模型复用（host catalog、`_switchModelInPlace`、`opencode-model-reuse.test.mjs`）。 |
| 2026-12-26 21:xx | task-6 完成文档同步与版本号：`docs/10`、`docs/protocol/{agent-driver-interface,agent-event-mapping}.md`、四份 README、`docs/CHANGELOG.md` 1.4.0、`package.json`/`package-lock.json` 1.4.0、`docs/1.4/acceptance-report.md` 草稿；未 commit/push/tag/publish。 |
| 21:4x | task-5（O5/O9）complete：`opencode-model-reuse.test.mjs` 5/5、opencode-* 69/69、management 70/70、全量 **420/420 pass（0 fail/0 skip，37.05s）**；lead 独立复跑全量 **420 tests / 420 pass / 0 fail / 0 skip（36.78s）**。 |
| 21:4x–21:5x | lead 最终全量 **420/420 pass（36.82s）**、`npm pack --dry-run` 复核；提交 `2592ca7`（实现/测试）、`0218f57`（文档）、`cbcc17f`（发布）；push main、tag `v1.4.0`、GitHub Release（附 tgz，sha256 `86f8eaeb…aefd188`）；首次 npm publish 用旧 `.npmrc` token → E401/E404，当时记为 BLOCKED。 |
| 22:1x–22:2x | 用户提示环境变量有 npm token；用 User 作用域 `NPM_TOKEN`（临时 userconfig）发布 `dsh-agent-runtime-dock@1.4.0` 成功；registry 验证 `latest=1.4.0`、`dist.integrity`/`shasum` 与本地 pack 一致；验收报告/执行计划更新为“已发布”。 |
