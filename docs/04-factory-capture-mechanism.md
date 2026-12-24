# 04 · Factory Capture 实际机制报告（方案 C）

> 目标宿主：**DSH Desktop 0.3.0-rc.5**（Desktop `app.asar` 解包目录）。
> 实现：`dsh-agent-runtime-dock/src/capture.mjs`；Cordis 接入：`src/plugin.mjs`；真实宿主验证：`experiments/m1-a/run.mjs`、`test/conformance/l1/l1-native.test.mjs`、`experiments/m1-d/run.mjs`。
> 本文只描述**已验证的 0.3.0-rc.5 行为**；跨版本推断单独标注。

---

## 1. 要解决的问题

官方 `@deepseek-ai/dsh-agent-loop` 的 `AgentLoop` 在启动时把自己的 factory 注册到宿主 `AgentRegistry` 的唯一槽位：

```ts
ctx.effect(() => ctx.agents.setFactory(this.factory), 'agentLoop.setFactory()')
```

而 `AgentRegistry.setFactory()` 只允许一个 factory（重复注册抛 `an agent factory is already registered`），`ctx.agents.create/resume/createFromData` 全部调用这个槽位的 factory。

Dock 想成为唯一 factory，同时又想复用官方 `AgentLoop` 的完整 native 能力（Session 初始化顺序、Inbox、model 投影、turn/step、工具、审批、清理），因此采用**方案 C**：

1. 官方 `agent-loop` 行在 Profile/组合层被禁用；
2. Dock 在一个**隔离的子 Cordis 上下文**中挂载官方 `AgentLoop`；
3. 子上下文的 `agents` 服务被替换成一个 **facade**：所有公开 `AgentRegistry` 方法代理到真实宿主 registry，唯独 `setFactory` 不转发，而是**截获**官方 factory 并返回 disposer；
4. Dock 把捕获到的 factory 包装成普通 `NativeDriver` 注册进 Dock，然后由 Dock 自己向宿主 `ctx.agents.setFactory(dock)` 注册唯一 factory。

这样官方 factory 仍然只被构造/初始化一次，却从未直接占据宿主槽位；Dock 同时拥有唯一槽位和完整官方能力。

---

## 2. 实际调用链（源码依据）

### 2.1 Dock 插件入口

`dsh-agent-runtime-dock/src/plugin.mjs`：

```text
Cordis apply(dockCtx, config)
  └─ captureAgentLoopFactory(dockCtx, AgentLoop, { maxParallelToolCalls: 1 })
       ├─ createAgentsFacade(dockCtx.agents)
       │    ├─ 校验宿主 registry 存在全部 DELEGATED_AGENTS_METHODS + setFactory
       │    ├─ facade[method] = (...args) => hostAgents[method](...args)   // 全部公开方法
       │    └─ facade.setFactory = capture only + return release disposer
       ├─ loopCtx = dockCtx.isolate('agentLoop').extend({ agents: facade })
       ├─ loopFiber = loopCtx.plugin(AgentLoop, { maxParallelToolCalls: 1 })
       ├─ await loopFiber
       ├─ 校验 loopFiber.state 非 FAILED/DISPOSED；未捕获则 dispose 并抛 FACTORY_CAPTURE_MISSING
       └─ 返回 { factory, facade, controller, loopFiber, loopCtx, events, isCaptured, disposeLoop() }
  ├─ createNativeDriver({ factory, driverId: 'native' })
  ├─ dock.registerDriver(nativeDriver)
  ├─ ctx.provide('agentRuntimeDock', dock)
  ├─ ctx.effect(() => () => nativeDriver.dispose())
  └─ dockCtx.agents.setFactory(dock)      // 唯一 root factory
```

### 2.2 Cordis 的隔离与覆盖

- `Context.extend(meta)`（`@deepseek-ai/cordis/src/context.ts:101`）：`Object.create(traceable(this))`，再用 `Object.defineProperty(self, prop, descriptor)` 把 `meta` 的每个属性定义为**自有属性**。因此 `loopCtx.agents` 读到的是 facade，而不是原型链上的宿主 `agents` 服务。
- `Context.isolate(name)`（`context.ts:126`）：创建一个新的服务隔离映射并 `extend({ [symbols.isolate]: shadow })`；`agentLoop` 服务只存在于子作用域，宿主根 `ctx.get('agentLoop')` 为 `undefined`（`m1-a/s1` 与 L1 用例均断言）。
- `ContextRegistry.plugin()`（`cordis/src/registry.ts:316`）创建 fiber；`await fiber` 等待其稳定。官方 `AgentLoop` 的 `static inject = ['agents','sessions','llm','tools','systemPrompt','sessionProjections','sessionData']`（`dsh-agent-loop/src/index.ts:182`）在子上下文里仍通过正常注入解析到宿主服务；只替换了 `agents` 的属性读取。
- **重要顺序发现**：`AgentLoop` 的 `[Service.init]` 在 `ctx.plugin(AgentLoop, ...)` 启动过程中、`await loopFiber` resolve 之前就调用了 `facade.setFactory(this.factory)`；捕获事件总是早于 `loopFiber.active`。

### 2.3 官方 AgentLoop 启动

`@deepseek-ai/dsh-agent-loop/src/index.ts`（0.3.0-rc.5）：

| 位置 | 行为 |
|---|---|
| `181–196` | `class AgentLoop extends Service`；私有 `factory: AgentFactory = { createAgent, resume, createFromData }`（委托到私有方法） |
| `182` | `static inject = ['agents','sessions','llm','tools','systemPrompt','sessionProjections','sessionData']` |
| `218–219` | `await ctx.sessionProjections.register(modelSelectionProjectionDefinition)` / `register(inboxProjectionDefinition)` |
| `220` | `ctx.effect(() => ctx.agents.setFactory(this.factory), 'agentLoop.setFactory()')` —— 经 `loopCtx.agents` 读到的正是 facade |
| `221–222` | `ctx.systemPrompt.variable('provider' | 'model', ...)`（**宿主全局变量名**；这就是同宿主第二次启动隔离 AgentLoop 会在启动阶段被拒绝的原因，见 §5） |
| `478 / 521 / 554` | 私有 `createAgent` / `createFromData` / `resume` |
| `233–414` | `initializeAgent`：创建/打开 SessionData、在 setup 中发布 session、`agent.ctx.sessions.enter/announce`、`loopCtx.agents.enter(agent)`、`loopCtx.agents.announce(agent, source, signal)`、返回 `{ agent, dispose }`；失败时关闭 data、取消 agent、清理生命周期效果 |
| `49–92` | `FactoryOwnership`：跟踪 live agent teardown 和 in-flight public create/resume；`dispose()` 设置 `accepting=false`、abort teardown signal、等待所有 teardown/pending wrapper |
| `~275–314` | `teardown` 记忆化（`disposing ??= ...`），逆序：cancel disposed → whenIdle → scope.dispose → data.close → detach registries → 释放 ownership |

### 2.4 宿主 AgentRegistry 单槽

`@deepseek-ai/dsh-agent/src/index.ts`：

| 位置 | 行为 |
|---|---|
| `253` | `NO_FACTORY_MESSAGE = 'no agent factory registered (load an agent-loop plugin)'` |
| `344–407` | `turnBoundaryOf` / `currentInitiator` / `requireInitiator` / `withInitiator` / `withoutInitiator` |
| `421–431` | `setFactory(factory)`：`this.ctx.effect(() => { if (this.factory !== undefined) throw new Error('an agent factory is already registered'); this.factory = { target }; return () => { this.factory = undefined } }, 'agents.setFactory()')`，返回该 effect 的 disposer |
| `454–470` | `create(options)`：取槽位 → `Reflect.apply(target.createAgent, receiver, [ownerCtx, options])`；`ownerCtx` 是调用者上下文 |
| `473–486` | `resume(options)`：同上，调用 `target.resume` |
| `489–507` | `createFromData(data, options)`：无 factory 时先 `await data.close()` 再抛错；有 factory 时整个 data 所有权交给 factory |
| `523–...` | `register/enter/announce`：live agent 注册、scope 化事件发布 |
| `681–...` | `runWithInitiator`：initiator 作用域 |

`ReactLoopAgent.wakeDriver()` 通过 `loopCtx.agents.withInitiator(this, () => this.kick())`（`dsh-agent-loop/src/agent.ts`）发布 `turn/start` 等事件；因此 facade **必须**代理 `withInitiator/withoutInitiator/currentInitiator/requireInitiator/turnBoundaryOf` 以及 `enter/announce/register/get/list`，否则官方 loop 在子上下文里读到的 `agents` 不完整。M1-A `s1` 校验 facade 包含 `DELEGATED_AGENTS_METHODS` 全部 13 个方法 + `setFactory`；`s2` 记录到官方 turn 期间 `withInitiator` 被代理调用。

### 2.5 facade 与捕获模块（`src/capture.mjs`）

- `DELEGATED_AGENTS_METHODS = ['turnBoundaryOf','currentInitiator','requireInitiator','withInitiator','withoutInitiator','create','resume','createFromData','register','enter','announce','get','list']`
- `facade.setFactory(factory)`：
  - 校验 factory 为对象且实现 `createAgent` / `resume` / `createFromData`，否则 `FACTORY_CAPTURE_INVALID_FACTORY`；
  - 已捕获则重复调用抛 `FACTORY_CAPTURE_DUPLICATE`；
  - 记录 `captured`、`captureCount++`，触发 `onCapture`；
  - 返回幂等 `releaseCapturedFactory()`：`releaseCount++`，若仍是该 factory 则清空 `captured`，触发 `onRelease`。
- 这个 release disposer 被官方 `ctx.effect(() => ctx.agents.setFactory(this.factory), ...)` 收集；当隔离的 AgentLoop fiber 卸载（正常卸载或失败回滚）时，Cordis 调用它，捕获自动释放。即**捕获的生命周期与 AgentLoop fiber 绑定**，Dock 无需额外猜测时机。
- `captureAgentLoopFactory()` 在 `await loopFiber` 后仍检查 `loopFiber.state === FAILED(3) | DISPOSED(4)`：Cordis 某些失败路径可能让 `await fiber` 正常 settle 而非 reject，因此显式检查 state 更稳妥（失败抛 `FACTORY_CAPTURE_LOOP_FAILED`）；若 fiber active 但未捕获 factory，则 `disposeLoop()` 后抛 `FACTORY_CAPTURE_MISSING`。

### 2.6 宿主根 factory 的注册与清理

Dock 插件最后调用 `dockCtx.agents.setFactory(dock)`：

- 成功：`AgentRegistry` 内部 effect 在 Dock 插件上下文登记 `agents.setFactory()`；`dock.factoryAttached = true`。根效果树中出现 `agents.setFactory()`（`m1-a/s1` 断言 dock fiber 效果恰好 1 条）。
- 失败（已有 factory）：`setFactory` 抛 `already registered`；`plugin.mjs` catch 依次执行 `capture.disposeLoop()` → `nativeDriver.dispose()` → `dock.dispose()`，随后 Cordis 把插件 fiber 标记 `FAILED` 并回滚其 effect。L1-02b 验证：失败后 `ctx.get('agentLoop')`/`ctx.get('agentRuntimeDock')` 均为 `undefined`，投影键恢复，原工厂仍占用槽位；释放原工厂后再次挂载 Dock 成功（证明提示变量与隔离 loop 已释放）。
- 卸载：逆序清理后，宿主 `ctx.agents.setFactory` 槽位清空；随后 `ctx.agents.create` 报 `no agent factory registered (load an agent-loop plugin)`（`m1-a/s1/s3`, L1-02）。

---

## 3. 捕获时序（实测）

`experiments/m1-a/run.mjs` 场景 `s1-capture-and-uniqueness` 记录 `onEvent` 与宿主事件到 `trace[]`，断言：

```text
capture:facade.setFactory
  < capture:loopFiber.active
  < dock.after-root-setFactory
```

即：

1. `loopCtx.plugin(AgentLoop)` 启动，官方 `[Service.init]` 先注册 model/inbox 投影，再调用 `ctx.agents.setFactory(this.factory)` → facade 同步捕获；此时官方 factory 已构造完成，但 `ctx.plugin` 尚未返回。
2. `AgentLoop` 启动完成（`loopFiber.state === 2`），注册 `provider`/`model` 变量；`capture:loopFiber.active`。
3. 返回 Dock `apply`，构造 Native Driver、注册 driver、`ctx.provide`；最后 `dockCtx.agents.setFactory(dock)` 成功；`dock.after-root-setFactory`。
4. `await dockFiber` resolve（`dock.fiber.state === 2`）。

在整个捕获阶段，`dock.routed.length === 0`（没有任何 create/resume 被路由）；`ctx.get('agentLoop')` 为 falsy，而 `capture.loopCtx.get('agentLoop')` 为 truthy。

补充实测出的宿主行为（都写入了实验断言）：

- `ctx.sessionProjections.summaryKeys()` 返回 `ReadonlySet`（不是普通对象）；捕获后新增 `inbox`、`modelSelection` 两项，卸载后恢复为空。
- 捕获的 loop 的 projection/lifecycle 效果位于 `loopFiber`；`agentLoop.lifecycle(sessionId)` 挂在调用 `ctx.agents.create` 的 `ownerCtx` 上，`agentLoop.scope(sessionId)` 挂在 `loopFiber`/隔离 loop 上（M1-A s2 据此断言）。
- 同宿主第二次挂载 Dock：第二份隔离 `AgentLoop` 在启动时就会因 `systemPrompt.variable("provider")` 已被第一份注册而失败（`prompt variable "provider" is already registered`），因此到达不了根 `setFactory`；实验断言第二 Dock 未 active、未尝试根 `setFactory`、没有效果残留、首个 Dock 仍能 create。即使宿主未因该变量报错，根 `AgentRegistry.setFactory` 与 `facade.setFactory` 也分别有第二道唯一性保护。
- 仅卸载隔离的 `AgentLoop`（模拟宿主重载）：live agent 由 `FactoryOwnership` 清理，capture release 计数 1、`captured===undefined`，但根 `ctx.agents` 槽位仍被 Dock 的 factory 对象占用（Dock fiber 还活着）。此时调用 `ctx.agents.create` 会由 Dock 路由到 Native Driver → 调用已释放/已销毁的捕获 factory，**必须干净失败**（实测拒绝、registry 不加入 live agent；M1-A s6 13/13）。Dock 随后卸载能正常释放槽位。该 fail-safe 行为不是“透明恢复”，但满足“不悬挂/不污染”的安全要求。

---

## 4. 实验代码与证据

- 正式捕获实验：`dsh-agent-runtime-dock/experiments/m1-a/run.mjs`。它不依赖仓库内 vendored DSH：`DSH_NODE_MODULES` 或默认路径指向 Desktop asar 解包目录；使用真实 Cordis + 8 个官方服务 + jsonl 持久化（`compression:'none'` 便于调试）+ 本地 `PingAdapter`。
- 实验输出：
  - `experiments/m1-a/logs/m1-a-report.json`：每个场景的 `checks`、`trace`、错误；用于复核时序。
  - `experiments/m1-a/logs/m1-a-report.txt`：摘要 `TOTAL: PASS — scenarios 7/7, checks 140/140`。
- 正式测试内嵌对应验证：`test/conformance/l1/l1-native.test.mjs` 的 7 个用例覆盖相同机制（真实宿主 + 生产插件）。
- 兼容金丝雀静态检查：`experiments/m1-compat/check.mjs` → `experiments/m1-compat/logs/m1-compat-report.txt`。
- 真实 Profile 装载：`experiments/m1-d/run.mjs` → `experiments/m1-d/logs/m1-d-report.txt`（26/26）。

**复现命令（PowerShell，在 `dsh-agent-runtime-dock/` 下）：**

```powershell
$node = "C:\Users\<USER>\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
& $node experiments/m1-a/run.mjs
& $node --test
& $node experiments/m1-compat/check.mjs
& $node experiments/m1-d/run.mjs
```

---

## 5. 机制依赖清单与失效条件（兼容性结论）

### 5.1 方案 C 实际依赖的内部机制

| 依赖 | 位置（0.3.0-rc.5） | 若变更如何失效 | 当前防护 |
|---|---|---|---|
| Cordis `Context.extend()` 定义自有属性覆盖服务读取 | `cordis/src/context.ts:101` | 改为合并/原型继承而不覆盖，则 `AgentLoop` 读到真实 `ctx.agents`，直接注册到根槽并导致 Dock `setFactory` 失败（“already registered”） | L1-02b、M1-A s1；金丝雀未覆盖 Cordis 源码形状（需运行 L1） |
| Cordis `Context.isolate()` 服务隔离 | `context.ts:126` | 隔离失效 → `agentLoop` 服务暴露给根，或两套实例冲突 | M1-A s1/s3 断言 `ctx.get('agentLoop')` 隐藏/卸载后消失 |
| `AgentLoop` 在 `[Service.init]` 中经 `ctx.agents.setFactory(...)` 注册 factory（且 factory 对象具有三方法） | `dsh-agent-loop/src/index.ts:181-222` | 改为其他注册方式/不调用 `setFactory` → `FACTORY_CAPTURE_MISSING`；factory 接口变化（如缺 `createFromData`）→ `FACTORY_CAPTURE_INVALID_FACTORY`；注册时机移出 `apply` 到异步启动之后 → `await loopFiber` 后未捕获而误判 `MISSING`（需重新校准等待条件） | 金丝雀 `registers-factory-through-effect`、`implements-*`；M1-A s7 验证缺失/启动失败错误码 |
| `AgentLoop` 的 `static inject` 列表与启动依赖 | `dsh-agent-loop/src/index.ts:182` | 新增必需服务但插件 `inject` 未包含/宿主未加载 → 捕获等待或启动失败；服务名重命名 → 同上 | 插件 `inject` 与官方列表同步；金丝雀 `injects-sessionData` 只能捕获已知变化；真实 L1 套件兜底 |
| `AgentRegistry` 公开表面（13 个方法）与单槽错误文本 | `dsh-agent/src/index.ts:344-619,421-431` | 新方法未加入 `DELEGATED_AGENTS_METHODS` → 官方 loop 调用 `undefined`；签名/语义变化（`ownerCtx`、`enter/announce`）→ 生命周期/ownership 异常；错误文本变化仅影响测试断言 | 金丝雀 method 检查；L1 全生命周期测试；facade 缺方法启动即抛 `INVALID_HOST` |
| `AgentLoop` 的 `FactoryOwnership` 与 `initializeAgent` teardown 顺序 | `dsh-agent-loop/src/index.ts:49-92,233-414` | ownership 清理顺序改变可能让 live agent 在 loop 卸载后残留；`agentLoop.lifecycle/scope` 效果标签变化会打破实验断言（生产不依赖标签字符串，仅实验/测试断言） | M1-A s3/s6、L1-02/09 检查事件成对、registry 清空、无残留 |
| `ctx.effect` 对 `setFactory` 返回 disposer 的收集语义 | `dsh-agent/src/index.ts:421-431`；`cordis` effect | 若 `setFactory` 不再返回 disposer 或 effect 不收集，捕获不会随 loop 卸载释放；M1-A s6 会失败 | M1-A s6、L1-02b |
| `SystemPrompt.variable` 全局命名空间 | `dsh-agent-loop/src/index.ts:221-222` | 同宿主不能有两个隔离 AgentLoop（这正是重复 Dock 在启动期就失败的原因）；若未来改变为按作用域隔离，重复 Dock 会改为在根 `setFactory` 处失败（第二道保护仍在） | M1-A s1 已实际观察；L1-02b 用占用槽位直接测根失败路径 |
| Fiber 状态数值（`FAILED=3`, `DISPOSED=4`, `ACTIVE=2`） | `src/capture.mjs: FIBER_STATE`（cordis 4.2.1） | Cordis 修改枚举/含义 → 捕获失败判定错误 | 目前仅用于 capture 检查；升级先跑 M1-A/L1 |
| `appendPluginRecord` 与插件记录语法 | `dsh-session-store/src/index.ts:120-172,429` | 运行时拒绝非 experimental 调用、或记录类型语法/导出改变 → link 写入失败（`DRIVER_LINK_MISMATCH` 包装）并回滚 handle | 金丝雀 `appendPluginRecord`/`pluginRecordOf`；L1-01、L1-03、M1-D 已实测写入/读取；风险见 §6 |
| `LlmAdapter` / `createUserMessage` | `dsh-llm/src/index.ts` 等 | NativeSessionRuntime 转换输入依赖 `createUserMessage`，构造 manifest 时并不依赖 LlmAdapter；测试替身继承 `LlmAdapter`（抽象 `stream`） | 金丝雀；升级后 L1 套件复验 |
| Profile 运行时解析：profile 包的 peerDependencies 经 linked root 路由到 installation 条目 | `dsh-app-boot/src/profile-resolution/resolver.ts:245,638`；`profile.ts:290,416` | 若不再按 peerDependencies 路由链接包，本包在 linked Profile 中裸 `@deepseek-ai/*` import 会失败 | M1-D 真实 Profile 已实测 junction + peer deps 可加载；升级重跑 `experiments/m1-d/run.mjs` |

### 5.2 跨版本证据（不只 0.3.0-rc.5）

本机同时存在 **0.2.0-rc.1** 源码树（`F:/github/deepseek-harness`，历史参考）。`experiments/m1-compat/check.mjs` 用同一组静态不变量检查：

- **0.3.0-rc.5（Desktop asar）**：24/24 通过。
- **0.2.0-rc.1（源码）**：明确不兼容，至少 6 项失败：
  - `AgentLoop` 没有 `createFromData`（0.2 的 `AgentFactory` 只有 `createAgent`/`resume`）→ 我们的 facade 校验会在捕获时抛 `FACTORY_CAPTURE_INVALID_FACTORY`；
  - `AgentLoop` 没有注入 `sessionData`；
  - `AgentRegistry` 没有 `turnBoundaryOf`、`createFromData`；
  - `dsh-session-store` 中找不到 `appendPluginRecord` / `pluginRecordOf`（0.2 的插件记录路径不同/缺失）。
- 另外 0.2 的 `AgentLoop` 是 `AgentLoop extends Service implements AgentFactory`，直接 `ctx.agents.setFactory(this)`；0.3 改成私有 `factory` 对象 + `this.factory`。这说明**内部注册形状本身在 rc 之间就会变化**。

**结论**：
1. 方案 C 在 0.3.0-rc.5 上可靠（140/140、50/50、20/20、26/26）；
2. 它不是公开 API，**跨版本没有保证**；0.2.0-rc.1 的静态检查已经证明至少一个方向会失效，不能把 0.3.0-rc.5 的通过外推到未来；
3. 可维护的前提是把兼容金丝雀 + L1 套件 + 独立 Profile 脚本作为**每次宿主升级的强制门禁**，并锁定已验证版本范围（当前仅 `0.3.0-rc.5`）；发生破坏性变化时，失败必须显式、可定位、可回滚（当前错误码/回滚已覆盖），并按 `docs/07` 的退出/替代方案处理。

---

## 6. 风险与尚未消除的项

| 风险 | 严重度 | 说明 / 缓解 |
|---|---|---|
| 内部 API 变更导致捕获失效 | **高** | 捕获依赖 Cordis `extend/isolate`、`AgentLoop` 构造顺序、`AgentRegistry` 表面、Fiber 状态、`setFactory` 语义；已加金丝雀静态检查与 L1/Profile 实跑门禁。若未来出现破坏性变化且无法低风险适配，应触发方案 B/D 评估（见 `docs/07`） |
| `appendPluginRecord` 的 experimental 合规限制 | 中 | 0.3.0-rc.5 运行时接受外部插件调用；但源码注释限定 DSH 仓库内 `packages/experimental/` 才能调用。若未来宿主加强限制，需要改用官方允许的扩展记录机制/在 Profile 侧声明 experimental，或退回 links 侧车索引。当前已在真实 Profile 验证写入与跨进程读取 |
| 重复 Dock 在 0.3.0-rc.5 首先被 `systemPrompt.variable("provider")` 拦截，根 `setFactory` 冲突路径未被“自然重复 Dock”覆盖 | 中 | L1-02b 通过预占根槽位单独验证根冲突回滚；升级后若 SystemPrompt 变量作用域变化，需重跑 M1-A s1 与 L1-02b |
| 捕获的生命周期依赖 loop fiber 的 disposer 调用顺序 | 中 | M1-A s3/s6、L1-02b/09 验证；生产不依赖效果标签字符串；升级后 M1-A 重新校准 |
| link 记录在官方 factory 发布/announce 之后追加 | 低（M1） | 已实测 resume/跨进程正常；契约理想顺序偏差已记录；M2 外部 Scaffold 可按理想顺序实现 |
| 仅卸载隔离 loop 而 Dock 仍挂载时，下一次 create 失败 | 低（已 fail-safe） | M1-A s6 验证干净失败、不产生 live agent；Dock 自身卸载仍正常。该状态不是常用热路径 |
| 没有运行 0.2.0-rc.1 运行时（仅静态源码检查） | 信息项 | 0.2.0-rc.1 不是目标宿主；静态差异已足以证明跨版本不可假设，未来版本必须实际运行门禁 |
