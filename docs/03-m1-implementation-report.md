# 03 · M1 实施报告（DSH 0.3.0-rc.5）

> **状态**：M1 已完成并通过全部已定义验证；目标宿主 **DSH Desktop 0.3.0-rc.5**。
> **包**：`dsh-agent-runtime-dock/`（`0.1.0-alpha.1`，仍未公开发布）。
> **边界**：未修改 `dsh-loop-dock`、`relay-dsh-plugin-claude` 的 `main`；未触碰生产 `~/.dsh/profiles/desktop`；M1 没有实现 Claude / OpenCode / Pi Driver。

---

## 1. 结论摘要

| 项 | 结果 | 证据 |
|---|---|---|
| 方案 C（隔离捕获官方 `AgentLoop.factory`）在当前宿主 | **可行** | M1-A 7/7 场景、140/140 断言（`experiments/m1-a/logs/m1-a-report.txt`） |
| 唯一 Factory / 无双重注册 | **通过** | 捕获计数 1；宿主 registry 第二工厂被拒；重复 Dock / 占用槽位启动回滚 |
| 生命周期一致性 | **通过** | create / setup / announce / dispose / resume / interrupt / dispose-during-turn 全部实跑 |
| Session 完整性（原生 Session 可恢复） | **通过** | M1 L1-03/L1-10；真实 DSH CLI 第二进程 `--session-id` 续跑成功（turn 2） |
| 故障隔离（Driver 失败不拖垮 Host） | **部分验证** | setup 抛错、未知 Session resume、占用槽位挂载失败均回滚且宿主仍可用；**外部子进程 Runtime 崩溃隔离未测**（M2 才引入外部 Runtime） |
| 卸载安全 | **通过** | 卸载后无 `ctx.get('agentLoop')` / `agentRuntimeDock`、无 `agentLoop.*` 根效果、投影键恢复、`setFactory` 槽位释放、重载后可 resume |
| 自动化测试 | **50/50 通过** | `experiments/logs/m1-full-tests.log` |
| 真实 DSH CLI + 独立 Profile | **26/26 通过** | `experiments/m1-d/logs/m1-d-report.txt` |
| 方案 C 长期结论 | **条件可行（版本强耦合）** | 见 `07-plan-c-conclusion-and-m2-plan.md` |

**一句话结论**：方案 C 在 DSH 0.3.0-rc.5 上已不是“最小原型可行”，而是有正式捕获模块、Native Driver、Cordis 插件入口、独立 Profile 实机验证和自动化门禁的实现；但它依赖 DSH/Cordis 内部形状，**对宿主版本是强耦合的**，不能宣称跨版本天然稳定。必须保留兼容金丝雀 + 每次宿主升级跑 L1/L1 真实 Profile 测试，并按 `docs/07` 的约束在长期方案中控制这一风险。

---

## 2. 八项交付物索引

| # | 要求 | 交付位置 | 状态 |
|---|---|---|---|
| 1 | M1 实施报告 | 本文档 | 已完成 |
| 2 | Factory Capture 实际机制（调用链、源码依据、捕获时序、实验代码、日志、风险与兼容性结论） | `04-factory-capture-mechanism.md`；实验 `dsh-agent-runtime-dock/experiments/m1-a/`；兼容金丝雀 `experiments/m1-compat/` | 已完成 |
| 3 | Native Driver 完整实现 | `src/native-driver.mjs`、`src/dock.mjs`、`src/plugin.mjs`、`src/capture.mjs`、`src/link.mjs`、`src/link-store.mjs`；说明见本文 §4 | 已完成（Native Driver 本身）；外部 Driver Scaffold 未实现（M2） |
| 4 | 独立 Profile 验证报告 | `05-m1-profile-verification.md`；实验 `experiments/m1-d/`；日志 `experiments/m1-d/logs/` | 已完成 |
| 5 | 自动化测试结果 | 本文 §6；`experiments/logs/m1-full-tests.log`；各实验 `logs/` | 已完成 |
| 6 | M0 → M1 接口变化记录 | `06-m0-m1-interface-changes.md` | 已完成 |
| 7 | 方案 C 是否可作为长期实现的最终结论 | `07-plan-c-conclusion-and-m2-plan.md` §1–§2 | 已完成（条件可行） |
| 8 | M2 实施计划 | `07-plan-c-conclusion-and-m2-plan.md` §3 | 已完成 |

---

## 3. M1-A：Factory Capture 正式 Spike

> 详见 `04-factory-capture-mechanism.md`。本处记录结果摘要。

实现：`dsh-agent-runtime-dock/src/capture.mjs`（不 import 任何 DSH 包；由调用者注入 `AgentLoop` 类）。
实验：`experiments/m1-a/run.mjs`，在真实 Cordis + 官方 0.3.0-rc.5 包上构造 7 个场景、140 条断言：

| 场景 | 覆盖 | 断言 |
|---|---|---|
| `s1-capture-and-uniqueness` | 捕获时序、facade 完整表面、`agentLoop` 对根隐藏、loop/dock 效果标签、宿主 registry 拒绝第二工厂、facade 拒绝重复 `setFactory`、重复 Dock 被拒且首个 Dock 仍可用、卸载零残留 | 36/36 |
| `s2-create-turn-dispose-resume` | create 顺序（`session/created` → setup → `agent/created` → resolve）、facade 代理 `enter`/`announce`、dispose 成对事件与 ownership 效果清理、持久化、resume 保留历史、用 `PingAdapter` 跑真实一轮、resume 后第二轮、重开后历史完整 | 37/37 |
| `s3-unload-with-live-agents-and-reload` | 两个 live agent 存在时卸载 Dock：agents 被清理、事件成对、无效果/投影残留、持久化保留；同宿主重挂第二 Dock 并 resume 第一 Dock 创建的 Session | 17/17 |
| `s4-create-from-data` | create/restore 模式、source 标记、`setup` 失败回滚、factory 保持健康 | 18/18 |
| `s5-create-failure-rollback` | `agents.create` setup 失败、未知 Session resume 失败后 Dock 仍健康 | 10/10 |
| `s6-loop-only-unload-failsafe` | 仅隔离的 `AgentLoop` 被卸载（模拟宿主重载）：live agent 清理、capture 释放、`agentLoop` 服务消失，随后 Dock `create` 干净失败、Dock 最终卸载无残留 | 13/13 |
| `s7-capture-failure-modes` | 无 factory 的假 loop → `FACTORY_CAPTURE_MISSING`；启动抛错 → `FACTORY_CAPTURE_LOOP_FAILED`；宿主/factory 形状校验；失败后真实挂载仍可用 | 9/9 |

**结论**：捕获机制、单槽唯一性、fail-safe 释放与重载均通过。

---

## 4. M1-B/C：Dock 插件与 Native Driver

### 4.1 模块状态（明确区分实现程度）

| 文件 | 内容 | 状态 |
|---|---|---|
| `src/capture.mjs` | facade 构造、隔离挂载官方 `AgentLoop`、捕获 factory、fiber 状态检查、失败回滚 | **已实现并验证** |
| `src/link.mjs` | `DriverSessionLink` 构造/校验、配置指纹、从事件提取最新 link、内存 link store | **已实现并验证** |
| `src/link-store.mjs` | 用 `appendPluginRecord()` 把 link 写入 DSH Session 日志；`sessionPersistence.open(...,'read')` 读取最新记录；`SessionData.snapshotEvents()` 读取 restore 数据中的 link | **已实现并验证**（真实 Profile 日志中已验证 `ignorable:true`） |
| `src/dock.mjs` | `AgentRuntimeDock`：注册表 + 默认/按 Session 选择 + `createAgent/resume/createFromData` 路由 + 绑定 + link 持久化 + 切换禁止 | **已实现并验证**（无任何 native 特判） |
| `src/native-driver.mjs` | 普通 Driver；包装捕获的官方 factory，返回统一 handle + `NativeSessionRuntime` | **已实现并验证** |
| `src/plugin.mjs` | Cordis 插件入口：捕获、注册 Native Driver、`ctx.provide('agentRuntimeDock')`、唯一 `ctx.agents.setFactory(dock)`、卸载/失败回滚 | **已实现并验证** |
| `src/index.mjs` | 纯库入口 + Cordis 插件元数据（`name`/`inject`/动态 `apply`），保持无 DSH 顶层 import | **已实现并验证** |
| `cordis.patch.yml` | bundle patch：禁用 `agent-loop` 行，插入 `agent-runtime-dock` 行 | **已实现并验证** |
| 外部 Driver 的 Agent Scaffold（官方 `Agent` 运行时面 + turn/step 编排 + canonical 事件落盘） | M1 仅 Native Driver 委托官方 loop；外部 Driver 尚未接入真实 turn/step 落盘 | **未实现（M2 计划）** |
| `~/.dsh/agent-runtime-dock/links.json` 侧车索引、`~/.relay/claude-dsh-links.json` 导入 | 契约允许但 M1 不依赖；Session 日志即事实来源 | **未实现（暂不需要）** |
| L2 / L3 门禁、Host Tool Bridge、审批/提问桥 | Native 走官方链路本身具备；外部 Driver 桥接未实现 | **未实现 / 不宣称** |
| Claude / OpenCode / Pi Driver | 按约束未实现 | **未实现** |

### 4.2 统一调度（Dock 是唯一入口）

`AgentRuntimeDock` 自身就是注册到 `ctx.agents.setFactory()` 的 factory，三个宿主方法全部走同一路径：

- `createAgent(ownerCtx, options)`：
  1. `sessionDrivers.get(sessionId) ?? bindings.get(sessionId) ?? defaultDriver` 选 driver；已绑定与选择冲突 → `DRIVER_SWITCH_FORBIDDEN`；未注册/无默认 → `DRIVER_UNKNOWN` / `DRIVER_MISSING`。
  2. 调用 `driver.createAgent(ownerCtx, options)`（不区分 driver 类型）。
  3. 校验 handle（`agent` / `runtime` / `dispose`）。
  4. 生成并写入 link（`bindingMode:'created'`），记录内存绑定。
  5. 返回统一 handle（`agent`、`runtime`、`link`、`driverId`、`nativeSessionId`、`originalHandle`、幂等 `dispose()`）。
- `resume(ownerCtx, options)`：
  1. 从 `linkStore.read(sessionId)` 读取持久化 Session 日志中的最新 link；不存在则按 `sessionDrivers` / `defaultDriver` 处理（兼容旧的原生未链接 Session）。
  2. 有 link 时**以 link.driverId 为准**；若显式选择与 link 冲突 → `DRIVER_SWITCH_FORBIDDEN`；link 指向未注册 driver → `DRIVER_UNKNOWN`。
  3. 调用 `driver.resume(ownerCtx, options, { driverId, link })`；失败时原 link 不变。
  4. 成功后写入 `bindingMode:'resumed'` 的新 link（保留 `createdAt`），返回统一 handle。
- `createFromData(ownerCtx, data, options)`：
  1. 参数/模式校验失败或路由失败（无可选 driver、link 冲突等）时由 Dock 先 `data.close()` 再抛错（宿主 registry 在无 factory 时也做同样事）。
  2. restore 模式先从 `data.snapshotEvents()` 读取 link 决定 driver；create 模式按选择/默认。
  3. 交给 driver 后 data 所有权归 driver/官方 factory（失败时由其关闭）。
  4. 成功后写 link（create → `created`；restore → `resumed`）。

**没有 native 特殊分支**：`src/dock.mjs` / `src/native-driver.mjs` 中不含 `driverId === 'native'` 或 `dsh-native` 判断；静态检查见 L1 套件与 `test/dock.test.mjs case-06`。

### 4.3 Native Driver

Manifest：
- `id: 'native'`（可配置 `nativeDriverId`），`runtime.kind: 'dsh-native'`，`contractVersion: '^0.1.0'`，`version: '0.1.0'`。
- `capabilities` 镜像官方 native loop（session create/resume/createFromData、宿主工具/审批/提问、文本/图片/附件、模型选择、中断/steer/maintenance、native 六项全 true），`deriveCompatLevel` 静态上限为 L3。
- **声明等级故意保持 `compatLevel: 'L1'`**：M1 只跑了 L1 相关门禁；未跑 L2/L3 套件前不宣称 L2/L3。
- `events.canonical: true` 的边界：**Native Driver 不额外合成一套 canonical 信封**；它委托官方 `AgentLoop`，直接产生 DSH 原生 Session 事件（对 native runtime 而言这就是宿主事实来源）。`normalizeCanonicalEvent` 的 canonical/`driver.raw` 行为在协议单测和 L1 用例中验证；**外部 Driver 的 canonical 事件落盘与投影尚未实现**。

`NativeSessionRuntime` 映射：

| Driver API | 官方 `Agent` API | 说明 |
|---|---|---|
| `send(input)` | `agent.followup(message)` → `await agent.whenIdle()` | 接受 `UserMessage`、字符串、`{text}`、`{content}`、`{message}`；`whenIdle` 后返回 |
| `steer(input)` | `agent.steer(message)` | 空闲时按官方语义开启新 turn |
| `inject(input)` | `agent.inject(message)` | 只排队 context，不唤醒 |
| `interrupt(reason)` | `agent.cancel(cause, { keepInbox })` → `await agent.whenIdle()` | `'user' | 'parent' | 'disposed' | 'hook'` 或对象；默认 `user` |
| `snapshot()` | `agent.status`、`agent.session.seq`、最后一个 `turn/end` | 诊断/恢复摘要 |
| `dispose()` | 记忆化的 `officialHandle.dispose()` | 幂等；disposed 后 `send/steer/inject/interrupt` 抛 `DRIVER_CAPABILITY_UNSUPPORTED` |

- 错误直通：Native Driver 不包装官方 create/resume/setup 错误，保留官方消息（如 `setup boom`、`session not found`），避免破坏 DSH 调用方/测试对原生错误的预期；Driver 层自有错误（`DRIVER_SWITCH_FORBIDDEN` 等）由 Dock 抛出。
- 活跃会话跟踪：driver 内部记录活跃 runtime，`driver.dispose()` 以 `Promise.allSettled` 释放；与官方 `FactoryOwnership` 的记忆化 teardown 协作（见 §4.5）。

### 4.4 Link 记录

- 类型：`plugin:agent-driver/session-link`。
- 写入：`appendPluginRecord(agent.session, 'plugin:agent-driver/session-link', link)`（`@deepseek-ai/dsh-session-store` 导出）。真实宿主接受且在日志中标记 `ignorable:true`；`Session.append()` 不用于未知类型（静态检查 + L1-11 说明）。
- 读取：`SessionLinkStore.read(sessionId)` 使用 `ctx.get('sessionPersistence')`：`stat` 不存在直接返回 `undefined`；否则 `open(sessionId,'read')` → `handle.read()` → `sessionLinkFromEvents()` 取最后一条 `ignorable` 的 link 记录 → `handle.close()`。
- 合规性说明：`dsh-session-store/src/index.ts:140` 注释写明 “Only production source under `packages/experimental/` may call this function; the `verify-plugin-record-callers` gate rejects any other production caller in this repository.” 这是 **DSH 仓库内的 source gate**，运行时没有拒绝外部插件调用；本次 0.3.0-rc.5 独立 Profile 实测写入与重启读取均成功。风险见 `04` §6（若未来宿主把运行时也限制为 experimental，本包需迁移或改用官方允许的扩展记录路径）。
- **时序偏差记录**：契约 §8.1 理想创建序列把“写 Link”放在发布/announce 之前；官方 `AgentLoop` 在内部完成 setup/enter/announce 后才返回 handle，因此 M1 的 link 记录是在 factory resolve 后立即追加（在 Dock 向调用方 resolve 之前），并非在 `agent/created` 之前。功能、resume 与持久化已验证；若未来需要“发布前 link 可见”，需在官方 factory 内预留钩子或采用外部 scaffold（M2 设计需评估）。

### 4.5 插件生命周期与卸载

`src/plugin.mjs` 的 `apply`：

1. `await captureAgentLoopFactory(ctx, AgentLoop, ...)`：在 `ctx.isolate('agentLoop').extend({ agents: facade })` 下挂载官方 `AgentLoop`，捕获 factory。
2. 创建并注册 Native Driver；设置默认 driver（`defaultDriver` 可指向尚未注册的 driver，选择时懒校验）。
3. `ctx.provide('agentRuntimeDock', dock)` 发布服务（测试用 `ctx.get('agentRuntimeDock')` 取得）。
4. 注册 `ctx.effect(() => () => nativeDriver.dispose(), ...)`。
5. `ctx.agents.setFactory(dock)` —— 唯一工厂注册；成功后才 `dock.factoryAttached = true`。
6. 注册清理 effect：`factoryAttached=false; dock.dispose()`（清空内存路由）。
7. **失败路径**：`capture?.disposeLoop()` → `nativeDriver.dispose()` → `dock.dispose()`，再抛出原错误；Cordis 回滚 fiber 效果。L1-02b 验证：宿主已有工厂时挂载失败、`agentLoop` 服务/投影/提示变量全部释放、原工厂仍占槽、随后可正常重挂。
8. **Cordis apply 返回值约束**：Cordis 把 `apply()` 返回值当作 effect 收集；返回非 effect 对象会报 `Invalid effect`。插件不返回对象（服务通过 `ctx.provide` 暴露）。这是 M1 实测发现并已修正的问题，记录于接口变化文档。

卸载时 Cordis 逆序清理 effect/子 fiber：清理状态 → 释放根 factory 槽 → `driver.dispose()` → 释放捕获 factory → 销毁隔离的 `AgentLoop`（`FactoryOwnership` 清理任何仍 live 的 agent/session）。实验 `m1-a/s3` 与 L1 用例覆盖“带 live agent 卸载”和“重载后 resume”。

### 4.6 M1 已知限制（不得误读为已实现）

1. **外部 Driver Scaffold 未实现**：没有独立的 `Agent` 运行时面/turn-step 编排；只有 Native Driver 通过官方 factory 获得完整生命周期。
2. **外部 Driver canonical 事件未接入真实 Session 落盘/投影**：只有协议层的 `normalizeCanonicalEvent`/`validateCanonicalEvent` 和 L1 断言。
3. **未实现 L2/L3 桥接**：Host Tool Bridge、审批/提问、策略映射等对 Native 而言走官方原链路；对外部 Runtime 尚未实现。
4. **未验证外部子进程 Runtime 崩溃隔离**：M1 的隔离测试是 Driver/factory 异常回滚，不是独立进程崩溃。
5. **无侧车 links.json**：M1 以 Session 日志为唯一事实来源；`links.json` 加速索引和 relay 旧链接导入留待 M2/M5。
6. **`compatLevel` 保持 L1**：即使 capabilities 静态上限是 L3，也不宣称 L3。
7. **版本强耦合**：见 `04` 与 `07`；当前只声明/测试 0.3.0-rc.5。

---

## 5. 真实插件装载与独立 Profile（M1-D 摘要）

> 详见 `05-m1-profile-verification.md`。

- 独立临时 `DSH_HOME`：`%TEMP%/opencode/m1-dsh-home`；Profile `m1-dock-test` 的 bundles 为 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-headless`、`dsh-agent-runtime-dock`。
- `dsh-agent-runtime-dock` 与测试用 `m1-mock-llm` 以 junction 链接进 Profile 的 `node_modules`，不复制依赖、不触碰生产 `desktop` Profile。
- 真实 DSH CLI / Electron-as-Node 启动：`--dump-config` 确认 `agent-loop` 被禁用、Dock 行存在；`--json` 首轮输出 `session-*`、turn 1 completed、文本 `pong from m1 mock`；第二进程 `--session-id` 续跑输出 turn 2 completed、同 SessionId；解压 `session.v4.jsonl.zstd` 看到 `created` + `resumed` 两条 link、全部 plugin record 均 `ignorable:true`、两轮 assistant/turn-end 完整。
- 结果：**26/26 检查通过**（`experiments/m1-d/logs/m1-d-report.txt`）。

---

## 6. 自动化测试结果

运行环境：DeepSeek Harness 自带 Node **v24.22.3**；DSH 0.3.0-rc.5 解包依赖来自 Desktop `app.asar`。

| 套件 | 文件 | 用例数 | 结果 |
|---|---|---|---|
| M0 协议单测 | `test/protocol.test.mjs` | 22 | pass |
| M0 注册表单测 | `test/registry.test.mjs` | 10 | pass |
| Link 单测 | `test/link.test.mjs` | 5 | pass |
| Dock 核心 / fake driver / 静态边界 | `test/dock.test.mjs` | 6 | pass |
| L1 一致性（真实 DSH 0.3 host + 插件 + Native Driver + alias driver） | `test/conformance/l1/l1-native.test.mjs` | 7 | pass |
| **合计** | | **50** | **50 pass / 0 fail** |

日志：`dsh-agent-runtime-dock/experiments/logs/m1-full-tests.log`。

其他实验日志：

| 实验 | 结果 | 日志 |
|---|---|---|
| M1-A Factory Capture Spike | 7/7 场景，140/140 断言 | `experiments/m1-a/logs/m1-a-report.{txt,json}` |
| M1-B 插件 + Native Driver 冒烟 | 20/20 断言 | `experiments/m1-b/logs/m1-b-run.log` |
| M1-D 真实 CLI / 独立 Profile | 26/26 断言 | `experiments/m1-d/logs/m1-d-report.{txt,json}` 及 `dump-config.*`、`run-1-create.*`、`run-2-resume.*` |
| 兼容金丝雀静态检查（0.3.0-rc.5 vs 0.2.0-rc.1 源码） | 0.3 支持（24/24）；0.2.0-rc.1 明确不支持（6 项失败） | `experiments/m1-compat/logs/m1-compat-report.{txt,json}` |

L1 门禁覆盖映射（`docs/00` §8.2）：

| 门禁 | 本 M1 覆盖方式 | 状态 |
|---|---|---|
| L1-01 契约清单校验 | protocol/registry 单测；`validateDriver(native)`；Dock 注册校验 | 已覆盖 |
| L1-02 创建/发布顺序与失败回滚 | L1-02、L1-02b（真实宿主）；M1-A s2/s4/s5/s6 | 已覆盖 |
| L1-03 恢复完整性 | L1-03/L1-10（dispose → resume → 再开 → Dock 重挂 → resume）；真实 CLI 跨进程 resume | 已覆盖 |
| L1-04 `createFromData` | L1-04 create/restore/失败所有权与 data 关闭 | 已覆盖 |
| L1-05 路由与选择 | Dock 单测 case-01..05；L1-05 真实宿主选择/绑定/禁止切换/按 link 恢复 | 已覆盖 |
| L1-06 驱动隔离（无双驱动） | Dock 单测仅命中选定 driver；L1-05 仅一次 LLM stream、alias 未被默认命中；静态无直接 `ctx.llm`；**真实外部进程 Runtime 未引入** | Native 范围已覆盖；外部 Runtime 待 M2 |
| L1-07 Canonical 事件 | protocol 单测 + L1-01 envelope/未知→`driver.raw`/raw 保留 | 协议层已覆盖；Native 为宿主原生事件直通；外部 Driver 映射待 M2 |
| L1-08 事件可持久化/重载 | L1-03/L1-04、L1-10、M1-D 落盘日志解压检查 | Native 范围已覆盖；外部 canonical 落盘待 M2 |
| L1-09 中断/取消/释放 | L1-09：user/parent cancel、steer/inject、snapshot、turn 中 dispose、dispose 幂等、disposed 后调用报错 | 已覆盖 |
| L1-10 Link 持久化 | link 单测；真实宿主 link 记录 + resume 更新 + Dock 重载后读取；M1-D CLI 日志 created+resumed | 已覆盖 |
| L1-11 禁止事项 | `test/dock.test.mjs case-06` 静态检查；L1-01 `appendPluginRecord` grammar；无 Driver 直接 `setFactory` / `ctx.llm` / `ctx.tools`；L1-09 dispose | 已覆盖（针对当前源码） |

---

## 7. 遗留风险与待办入口

- **版本兼容**：见 `04` §6；每次 DSH 升级先运行 `experiments/m1-compat/check.mjs`，再跑完整 L1 套件与 M1-D Profile 脚本。
- **外部 Driver Scaffold / canonical 持久化**：M2 首要任务，不能把 Native 的“委托官方 factory”误当成外部 Driver 已具备的能力。
- **link 记录写入时序**（发布后追加）：若 M2 的外部 Scaffold 能按契约在 announce 前写 link，应保持外部路径符合理想时序；Native 路径的偏差已在 `04` 明确记录。
- **`apply()` 不得返回非 effect 对象**：Cordis 的行为细节，已在 `06` 记录，后续插件/Driver 插件开发需遵守。
- **多驱动共存**：M1 只有一个 Native Driver + 测试 alias；M2 Claude Driver 作为独立插件注册到 `agentRuntimeDock` 时，需要验证默认 Driver 懒绑定、Session 选择 UI/配置与插件加载顺序（当前 `defaultDriver` 可不先注册，选择时再解析）。
