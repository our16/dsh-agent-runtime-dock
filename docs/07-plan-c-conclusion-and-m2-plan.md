# 07 · 方案 C 长期结论与 M2 实施计划

> 依据：M1-A（7 场景/140 断言）、M1 自动化测试（50/50）、M1-B 冒烟（20/20）、M1-D 真实 CLI/独立 Profile（26/26）、跨版本静态金丝雀（0.3.0-rc.5 支持；0.2.0-rc.1 明确不兼容）。
> 本文档不把“未实现的设计”写成功能；M2 部分为**计划**。
>
> **范围调整（2026-12-24）**：M2 已按用户新要求调整为「Agent Runtime 管理中心 + DSH 模型配置统一下发」，首个外部 Runtime 验证对象改为 OpenCode，Claude/Pi Driver 后移。实际实施状态与新的 M3 路线以 `docs/m2/`（尤其 `docs/m2/README.md`、`docs/m2/m3-roadmap.md`）为准；本文 §3 的旧 M2 计划仅作历史设计参考，不再直接执行。

---

## 1. 方案 C 最终结论

### 1.1 结论

**方案 C 可以作为 DSH 0.3.0-rc.5 基线下的长期实现路线，但它是“带版本门禁的条件长期方案”，不是对 DSH 任意未来版本都成立的稳定公共 API 方案。**

具体表述：

1. **在当前锁定宿主（DSH 0.3.0-rc.5）上**：方案 C 通过全部五项硬性验收中 M1 可验证的项——
   - Factory 唯一性：捕获计数唯一、宿主槽位只有一个 Dock factory、重复/冲突路径均被拒绝且可回滚；
   - 生命周期一致性：create/resume/dispose/interrupt/steer/inject 及 setup 失败、turn 中 dispose、带 live agent 卸载、宿主重载隔离 loop 均通过；
   - Session 完整性：原生 Session 可恢复（同 SessionId、完整历史、二次/三次 resume、Dock 重载后 resume、真实 DSH CLI 跨进程 turn 2 续跑）；
   - 故障隔离：Driver/factory 失败路径隔离（setup 抛错、未知 Session resume、占用槽位、失败捕获）已实测；**外部子进程 Runtime 崩溃隔离尚未测试**（M2 引入外部 Runtime 后补齐）；
   - 卸载安全：无 Factory Hook/监听器/效果/服务/投影/槽位残留（M1-A s1/s3/s6、L1-02/L1-02b/09）。
2. **在跨版本维度上**：方案 C 依赖 Cordis `extend/isolate`、`AgentLoop` 构造顺序与 `setFactory` 注册方式、`AgentRegistry` 完整表面、`FiberState` 数值、`SystemPrompt` 变量命名、`appendPluginRecord` 插件记录路径等**内部机制**。0.2.0-rc.1 源码金丝雀已出现 6 项不兼容（最直接：0.2 的 `AgentLoop`/`AgentFactory` 根本没有 `createFromData`）。因此：
   - 不得宣称“DSH 升级后方案 C 仍自动可靠”；
   - 每次 DSH 升级必须依次运行：`experiments/m1-compat/check.mjs`（静态金丝雀）→ 完整 `node --test`（含 L1）→ `experiments/m1-d/run.mjs`（真实 Profile）；任一失败即视为方案 C 对目标版本失效，**停止发布该版本的 Dock**。
3. **长期架构约束**：
   - Native Driver 是普通 Driver：`src/dock.mjs` / `src/native-driver.mjs` 无 native 特判；路由、选择、绑定、link 持久化对所有 Driver 一致；
   - Dock 是唯一调度入口：只有 `src/plugin.mjs` 调用一次 `ctx.agents.setFactory(dock)`；
   - Claude/OpenCode/Pi 接入通过注册 Driver + 外部 Scaffold/桥接实现，不需要修改 Dock 核心路由逻辑（M1 静态断言 + alias driver 已验证路由层可扩展；真实外部 Driver 接入尚待 M2）。
4. **何时放弃方案 C，转方案 B/D（提前写入失败退出条件）**：
   - DSH 新版本中 `AgentLoop` 不再在启动期通过 `ctx.agents.setFactory(...)` 注册，或注册时机/工厂接口发生无法低成本适配的变化（金丝雀/捕获直接 `FACTORY_CAPTURE_MISSING`/`INVALID_FACTORY`/`LOOP_FAILED`）；
   - Cordis `extend/isolate` 语义或 `AgentRegistry` 单槽/ownership 语义变化，导致捕获无法在不改动宿主/不产生全局污染的前提下工作，或导致生命周期/卸载残留；
   - 官方明确禁止外部插件通过隔离方式捕获内部 factory，或 `appendPluginRecord` 一类链接持久化路径对外部插件关闭且无合规替代；
   - 在上述情况下：若问题只影响 Native Driver 的“委托官方 loop”部分，评估**方案 B**（Dock 仅实现 DSH 0.3 loop 必要子集的 Native Driver，不再捕获官方 factory）；若连唯一 Factory/外部 Driver 接入都无法稳定成立，则降级**方案 D**（仅做外部 Driver 旁路实验，不发布接管 Factory 的产品形态）并回到架构评估。
5. **不把“方案 C 在 0.3 成功”当作最终产品稳定性的全部依据**：M1 只证明 L1/native；M2 才引入真正的外部 Runtime 与更复杂的故障模式（子进程崩溃、权限/工具桥、恢复失败原 Link 保留等）。M2 的退出条件包含对方案 C 的二次复核；若外部 Driver 接入暴露 Dock 必须感知 native 特例，或 Scaffold 无法在公开宿主 API 上成立，同样触发 B/D 评估。

### 1.2 为什么不是“无条件长期方案”

- 捕获依赖的并非公开插件 API：例如 `AgentLoop` 私有 `factory` 字段、构造器内 `ctx.effect(() => ctx.agents.setFactory(this.factory), ...)` 的具体形态、13 个 `AgentRegistry` 方法、`ctx.sessionProjections.register` 的调用顺序、`systemPrompt.variable` 名称冲突行为、Fiber 枚举数值等，全部是内部实现细节。
- 0.2.0-rc.1 → 0.3.0-rc.5 已经真实发生过接口变化；未来 0.3.x 或 0.4 仍可能变化。方案 C 的可靠性来自“版本锁定 + 自动化金丝雀 + 可失败回滚”，不是来自 API 稳定性承诺。
- 0.3.0-rc.5 的 `appendPluginRecord` 运行时允许外部调用，但源码注释把调用限定在 DSH 仓库 `packages/experimental/`；这是一个需要持续监控的合规风险。

### 1.3 结论标签

- **当前目标版本 DSH 0.3.0-rc.5**：✅ 可采用（M1 已验证）。
- **作为长期路线**：⚠️ 有条件可采用——必须维持版本门禁与替代触发条件；每次宿主更新重新认证。
- **跨版本/无门禁直接升级**：❌ 不可依赖。

---

## 2. M1 未完成项与 M2 前置约束

M1 明确没有实现、**M2 不得假设已经存在**的能力：

1. 外部 Driver 的 Agent Scaffold：外部 Runtime 会话的 `Agent` 运行时面（options/session/model/inbox/status/ctx/cancel/whenIdle/runMaintenance/send/followup/steer/inject）与 turn/step 编排。
2. 外部 Driver canonical 事件在真实 Session 中的持久化与投影；当前只有协议层 envelope 与 `driver.raw` 归一化。
3. Host Tool Bridge（`ctx.tools.execute` 批量协议）、原生工具审批（`ctx.approval.request` 带 callId/打开 turn）、`ctx.userQuestions.ask`、权限策略合成。
4. 外部子进程 Runtime 的崩溃隔离、重启恢复。
5. `~/.relay/claude-dsh-links.json` 旧链接导入；侧车 `links.json`（可选）。
6. L2 / L3 自动化门禁。
7. UI/设置页、多 Driver 选择体验（规划 M5）。
8. `dsh plugin add` 安装/升级流程的真实测试（M1-D 用 junction 手动链接）。

约束：Claude / OpenCode / Pi 的接入仍须遵守“普通 Driver + Dock 核心不改调度逻辑 + Native Driver 无特判”；M2 只做 Claude Driver，不提前做 OpenCode/Pi。

---

## 3. M2 实施计划（Claude Code Driver，L1 → L2 → L3）

> 目标：把 `relay-dsh-plugin-claude` 的已验证能力迁移为 Dock 的标准 Driver，同时用它的真实外部 Runtime 特性反向验收 Dock 架构（唯一入口、外部 Scaffold、故障隔离、link、canonical 事件）。

### 3.1 工作包与顺序

#### M2.0 外部 Driver Scaffold 与 canonical 事件基座（前置，先于 Claude 接入）

**交付**：
- 在 `dsh-agent-runtime-dock` 新增（保持 Dock 路由核心不引用）：外部 Driver 可复用的 `AgentScaffold` / `SessionHost` 模块，按公开 DSH 0.3 API 创建/发布 Session、构造 `Agent` 运行时面、驱动 turn/step、落盘 `turn/start`、`user/message`、`assistant/message`、`turn/end`、`tool/call|result`（经官方管线）、`plugin:agent-driver/*` 记录。
- Canonical 事件持久化/投影：为外部 Driver 定义 canonical → DSH 已知/插件记录的落盘映射；`driver.raw` 仅 live/诊断；提供 `plugin:agent-driver/activity` 投影（参考 relay 的 activity 视图）。
- Inbox / modelSelection 投影复用评估：优先复用官方 `AgentLoop` 的公开投影定义或公开 API；若无法复用，按 0.3 源码实现自有投影并在文档记录依赖，禁止修改 DSH 包。
- 外部 Driver 故障隔离：Driver 异常/子进程退出 → 该 Session `session.error`/`agent/error` + `agent/status idle`，其他 Session 不受影响；补齐 L1-06/L1-08 外部 Driver 用例。

**验收**：一个测试用 `FakeExternalDriver`（进程内模拟外部 Runtime，不调用官方 `ctx.llm.stream`）通过：
- 真实宿主上的 create/resume/createFromData、turn、cancel、dispose；
- L1 全部门禁（包括外部 Driver canonical 事件落盘/重载、一次会话只命中一个 Driver）；
- Dock 核心零修改（`git diff`/静态检查证明新增代码只在外部 Scaffold/Driver 侧）。

**失败退出**：若 Scaffold 无法在不复制/篡改官方 `AgentLoop` 内部的前提下稳定创建 `Agent` 并接入官方工具/审批/事件（例如必须依赖私有构造函数或无法通过 `ctx.agents.enter/announce` 生命周期校验），停止 M2，评估方案 B/D。

#### M2.1 Claude Driver L1（Claude Code 会话与事件，不含 Host Bridge/审批）

**交付**：
- `dsh-agent-runtime-dock/src/drivers/claude/`（或独立包 `dsh-agent-driver-claude`，M2 开工前确认 D1/发布形态）：
  - 从 `relay-dsh-plugin-claude` 抽取纯逻辑：`sdk-client` 会话创建/恢复/发消息、`normalizeSdkMessage` 事件归一化、`session-runtime`、`ClaudeLinkStore` 旧 JSON 导入；
  - 使用 `@anthropic-ai/claude-agent-sdk` 作为首选后端；CLI 后端作为 L1 降级并如实声明能力；
  - manifest 如实声明 L1 能力（`tools.hostBridge:'none'`，`permissions` 按实际）；
  - `DriverSessionLink` 写入 `plugin:agent-driver/session-link`（`runtimeKind:'claude-code'`，`nativeSessionId` 为 Claude session id），旧 `~/.relay/claude-dsh-links.json` 一次性导入；
  - resume 失败保留原 Link 并抛结构化 `DRIVER_RESUME_FAILED`（原生错误信息保留在 details/cause）；
  - 原生工具事件走 canonical `tool.*`（origin:'native'），不写 `tool/call`。

**测试**：录播/模拟 SDK 消息 + 可选真实 Claude 实机；L1-01..L1-11（fake external + Claude）通过；跨进程 resume（Claude 原生 session）验证。

**退出门禁**：L1 全部通过；manifest 不高于实现；Dock 核心调度无 Claude 特判；无 API key 时测试使用录播/模拟。

#### M2.2 Claude Driver L2（Host Tool Bridge、审批、提问、策略、模型/多模态）

**交付**：
- Host Tool Bridge（Dock 内唯一实现）：
  - `ctx.tools.getAll(scope)` 快照、`ToolBatchInput` 构造（`arguments` JSON 字符串）、`ctx.tools.execute({ calls, signal, agent, log:{turn,step} })`；
  - 结果规格化（`ToolExecutionSuccess`/失败/partial、aborted、additionalContexts、concludesTurn）；
  - 不重复写 `tool/call|result`；只在打开的 turn 内操作；
  - Claude MCP server 暴露 `mcp__dsh__*` 工具（复用/改造 relay `dshMcpOptions`，回调改为 Bridge）。
- 原生工具权限回调 → Dock `ctx.approval.request({ agent, toolName, callId, reason, signal })`：四态 outcome 映射；打开 turn 保证；`policyMapping`（preset/sandbox/approval）到 Claude `permissionMode` 的映射与 fail-closed。
- 用户提问 → `ctx.userQuestions.ask({ agent, questions, signal })`；取消/超时映射。
- 多模态输入（图片/附件）、模型选择（provider/model/effort）透传；canonical `tool.approval.*`/`user.question.*` 同步 live 投影。
- manifest 升级到 L2（`tools.hostBridge:'full'`、`permissions.approval/callIdCorrelation/policyMapping/userQuestions:true`）。

**测试**：L2 门禁；真实宿主审批/提问集成测试；桥接工具结果与 `tool/call|result` 对应；非法/未知名/越权工具结果；aborted signal；无打开 turn 调审批的内部不变量测试。

> 待核实项（实现前先做 spike 并写文档）：0.3 `ctx.tools.execute` 的 `scope` 与 `Agent` scope key 的获取方式、`ctx.tools.getAll` 在 agent ctx 上的实际可见集合、`ctx.approval.request`/`ctx.userQuestions.ask` 在外部 Scaffold 下的 turn 归属、SDK 选项字段随版本变化（固定并记录 tested versions）。

#### M2.3 Claude Driver L3（原生会话导入、插件/配置、脱敏、活动投影）

**交付**：
- 原生会话枚举/导入：`scan → reserve(link) → create DSH Session(seed)/createFromData → hydrate(title/投影缓存/workspace attach) → commit`；按 `importState` 回滚；原生会话不修改；
- 本地 Claude 插件/`settingSources`/`systemPrompt` preset/MCP/模型目录（按 SDK 实际能力如实声明）；
- 敏感环境脱敏（`sensitiveEnvironmentRedactions`）与工具输出脱敏（`sensitiveOutputHooks`）迁移，同时覆盖 canonical 事件/投影输出；
- 活动视图投影（`plugin:agent-driver/activity` + `sessionProjections.register`）与 relay 23 个测试文件迁移为 Driver 级回归；
- L3 门禁：跨进程原生会话恢复、导入、插件、脱敏、活动视图、模型选择；manifest 升级 L3（`native.*` 全 true）且通过 L3 suite 后才允许声明 L3。

**退出门禁**：Claude SDK Driver L3 全部门禁通过，附 `conformance-report.json`；逐项对比 relay 功能清单并标记“已保留/已改进/已明确降级”；重新运行 M1 L1 + 独立 Profile 测试（防止外部 Driver 引入回归）。

### 3.2 M2 测试矩阵（新增）

| 层 | 内容 | 环境 |
|---|---|---|
| 纯单元 | Claude 事件归一化、link 转换/旧 JSON 导入校验、权限决定映射、工具结果规格化 | 纯 Node |
| L1 | FakeExternalDriver（真实 DSH Scaffold）+ Claude 录播 Driver：create/resume/createFromData、路由、canonical 落盘、重载、中断/释放、禁止项 | 真实 DSH 0.3 host |
| L2 | Bridge 工具执行与落盘、审批四态、提问、策略合成、多模态/模型选择 | 真实 DSH host + 模拟 SDK |
| L3 | 导入状态机、插件配置、脱敏、活动投影、跨进程原生会话恢复、relay 回归 | 录播优先；每版本至少一次实机 |
| 実机/Profile | 独立临时 `DSH_HOME` + 测试 Profile 装载 Dock + Claude Driver 插件；不触碰生产 Profile | DSH CLI/Desktop |

### 3.3 M2 主要风险与缓解

| 风险 | 缓解 |
|---|---|
| 外部 Scaffold 依赖 DSH 私有 Session/Agent 构造路径，形成新的版本耦合 | 尽量使用公开服务（`sessionData`/`sessions`/`agents`/投影/工具管线）；把最小依赖写成金丝雀与契约测试；若不得不依赖私有构造，触发方案 B/D 评估 |
| `appendPluginRecord` 仅限 experimental 的合规风险 | M2 开工前用真实宿主确认运行时/升级策略；准备替代（侧车索引 + Session 已知记录/官方扩展 API），但不放弃 Session 日志为主来源的契约 |
| Claude SDK 版本/选项漂移 | 固定 tested versions；manifest 记录；Provider 能力探测/降级（CLI 后端 L1） |
| 审批/工具桥重复落盘或绕过管线 | Bridge 只走 `ctx.tools.execute`；静态禁止直接执行 Host 工具；L2 测试断言无重复 `tool/call|result` |
| 子进程崩溃拖垮宿主 | 明确 Runtime 进程隔离、退出监听、每 Session 错误态与清理；L1/L2 故障注入测试 |
| 方案 C 在 DSH 升级中失效 | 每次升级跑兼容金丝雀 + L1 + 独立 Profile；失败按 §1.1 第 4 条评估 B/D |

### 3.4 M2 里程碑与验收安排

1. **M2.0**：Scaffold + FakeExternalDriver 通过 L1（最优先，先验证架构可行性）。
2. **M2.1**：Claude Driver L1 录播通过；真实 Claude 实机 smoke（可选、不依赖网络跑 CI）。
3. **M2.2**：L2 门禁通过。
4. **M2.3**：L3 门禁 + `conformance-report.json` + 功能对照表。
5. **每步结束**：重跑 M1 全部 50 项测试 + M1-D 独立 Profile 脚本；任何一步如破坏 M1 门禁或要求 Dock 核心加入 Driver 特判，先修复再继续。

---

## 4. M1 最终判定（供决策）

- **方案 C 在 DSH 0.3.0-rc.5 上通过验证，可作为当前基线的实现方案长期维护的前提是版本门禁。**
- **不建议**在没有兼容金丝雀/每次升级完整门禁的情况下把方案 C 当作“自动跟随 DSH 升级”的稳定基础。
- **下一步**：按本文 §3 启动 M2.0；在外部 Scaffold 验证前，不实现 Claude / OpenCode / Pi Driver。
