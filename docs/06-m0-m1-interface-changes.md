# 06 · M0 → M1 接口变化记录

> 范围：`dsh-agent-runtime-dock` 从 `0.1.0-alpha.0`（M0 纯契约/注册表原型）到 `0.1.0-alpha.1`（M1 可装载 Cordis 插件 + 唯一 Factory + Native Driver）。
> 兼容基线：M0 原有 **32 项测试保持通过**（`test/protocol.test.mjs` 22 + `test/registry.test.mjs` 10）；契约版本 `CONTRACT_VERSION = '0.1.0'` 未变；18 个错误码与 `ERROR_CODES` 未变。

---

## 1. 兼容性摘要

| 项 | M0 | M1 | 兼容性 |
|---|---|---|---|
| `CONTRACT_VERSION` | `0.1.0` | `0.1.0` | 不变 |
| `DOCK_SERVICE_NAME` | `agentRuntimeDock` | `agentRuntimeDock` | 不变；M1 插件实际通过 `ctx.provide` 暴露 |
| `AgentDriverError` / 18 个错误类 / `ERROR_CODES` | 有 | 有 | 不变 |
| `validateDriver` / manifest / capabilities 校验 | 有 | 有 | 不变（Native Driver manifest 通过） |
| `normalizeCanonicalEvent` 等协议函数 | 有 | 有 | 不变 |
| `DriverRegistry` | 有 | 有 | 不变 |
| `createAgentRuntimeDock()` 纯库构造 | 有，`factoryAttached=false` | 有，`factoryAttached=false` | 兼容（M0 测试原样通过） |
| 包根 `import` 是否纯 Node 可导入 | 是 | **仍是**（无 DSH 顶层 import） | 兼容 |
| 包版本 | `0.1.0-alpha.0` | `0.1.0-alpha.1` | 版本变化（alpha 阶段） |
| `peerDependencies` | 无 | `dsh-agent-loop` / `dsh-llm` / `dsh-session-store` 均为 `0.3.0-rc.5` | **新增**：linked Profile 装载时需要这些 peer 解析 |
| `dsh.bundle.patch` | 无 | `./cordis.patch.yml` | **新增**：成为 Profile bundle |
| cordis.patch.yml | 无 | 禁用 `agent-loop`，插入 `agent-runtime-dock` 行 | **新增** |
| 新模块导出 | 无 | `src/dock.mjs`、`capture.mjs`、`link.mjs`、`link-store.mjs`、`native-driver.mjs`、`plugin.mjs` | 新增 |

---

## 2. `AgentRuntimeDock` 公共面（`src/dock.mjs`，`src/index.mjs` 重导出）

### 2.1 构造选项（向后兼容扩展）

```js
createAgentRuntimeDock({
  contractVersion?,          // M0 已有
  levelMismatchPolicy?,      // M0 已有：'reject' | 'warn'
  defaultDriver?,            // M1 新增：driver id；可不先注册，选择时懒校验
  sessionDrivers?,           // M1 新增：{ [sessionId]: driverId }
  linkStore?,                // M1 新增：link 持久化适配器；缺省为内存实现
})
```

- M0 的 `AgentRuntimeDock` 只有 `drivers` 与 `factoryAttached=false`；M1 构造函数新增 `defaultDriver`、`sessionDrivers`、`linkStore`、`bindings`、`disposed`。
- `defaultDriver` 的构造参数只校验非空字符串，不要求注册；`setDefaultDriver(id)` 同样**不再要求 driver 已注册**（这是 M1 实现中为“Driver 插件可后加载”做的调整；M0 无此方法）。
- `sessionDrivers` 构造参数是普通对象；M1 不要求其中 driver 已注册（使用时报 `DRIVER_UNKNOWN`）。

### 2.2 新增公共方法

| 方法 | 说明 |
|---|---|
| `setDefaultDriver(id \| null \| undefined)` | 设置/清空默认 driver；返回 `this` |
| `getDefaultDriver()` | 返回默认 driver id 或 `undefined` |
| `selectDriver(sessionId, driverId)` | 在绑定前选择 driver；driver 必须已注册，否则 `DRIVER_UNKNOWN`；已绑定或已有选择冲突抛 `DRIVER_SWITCH_FORBIDDEN`；返回 `this` |
| `getSelectedDriver(sessionId)` | 返回显式选择 |
| `clearDriverSelection(sessionId)` | 仅未绑定 Session 可清除；已绑定抛 `DRIVER_SWITCH_FORBIDDEN` |
| `getBinding(sessionId)` | 内存绑定的 driver id（诊断/测试） |
| `dispose()` | 清空内存路由/绑定/默认 driver（不负责销毁宿主 agent；由插件/Cordis 负责） |
| `createAgent(ownerCtx, options)` | **M1 起成为真正的 AgentFactory 方法**，签名对齐 DSH `AgentRegistry.create` |
| `resume(ownerCtx, options)` | 对齐 DSH `AgentRegistry.resume` |
| `createFromData(ownerCtx, data, options)` | 对齐 DSH `AgentRegistry.createFromData` |

`factoryAttached` 保留：纯库构造/未挂载时仍为 `false`；插件在 `ctx.agents.setFactory(dock)` 成功后才置 `true`，卸载/失败时恢复 `false`。

### 2.3 Driver 方法签名在 M1 的落地约定

M0 `validateDriver` 只要求存在 `createAgent` / `resume` / `createFromData` / `dispose` 四个函数。M1 Dock 实际调用约定为：

```js
driver.createAgent(ownerCtx, options)                         // options = DSH CreateAgentOptions 原样
driver.resume(ownerCtx, options, context?)                    // context = { driverId, link?: DriverSessionLink }
driver.createFromData(ownerCtx, data, options, context?)      // context 同上
driver.dispose()
```

**Driver 必须返回 M1 handle 形状**（M0 fixture 的 no-op 仍能通过注册校验，但不能直接用于真实路由）：

```js
{
  agent,        // DSH Agent 运行时面（至少包含 .session、.id）；Dock 用它取 header 与写 link
  runtime,      // DriverSessionRuntime：至少包含 send/interrupt/dispose（Native 还提供 steer/inject/snapshot）
  dispose(),    // 幂等或可安全重复调用的释放函数
  link?,        // Driver 提供的 { runtimeKind, nativeSessionId, nativeCwd?, ... }，Dock 补齐其余字段并持久化
}
```

Dock 返回给宿主/调用方的 handle 是：

```js
{
  agent, runtime, link, driverId, nativeSessionId,
  originalHandle,          // 包装前的 driver handle
  dispose(),               // 记忆化包装
}
```

兼容性说明：M0 的 `validateDriver` 未要求 `driver.initialize`（可选的 `initialize` 仍允许）；M1 未调用 `driver.initialize`。

---

## 3. Link 与持久化（新增）

新增 `src/link.mjs`：

- `SESSION_LINK_RECORD_TYPE = 'plugin:agent-driver/session-link'`、`SESSION_LINK_VERSION = 1`
- `computeConfigFingerprint(parts)`
- `buildDriverLink(input)`、`assertDriverLink(link, expected?)`
- `sessionLinkFromEvents(events)`
- `createMemoryLinkStore()`

新增 `src/link-store.mjs`：

- `SessionLinkStore({ ctx, recordType? })`
  - `read(sessionId)`：`ctx.get('sessionPersistence')` → `stat` / `open('read')` / `handle.read()` / `close()`；找不到返回 `undefined`
  - `readFromData(data)`：从 `data.snapshotEvents()` 读取
  - `write(agent, link)`：`appendPluginRecord(agent.session, 'plugin:agent-driver/session-link', link)`

Link 结构按 `docs/01` §4.2 实现（version/dshSessionId/driverId/runtimeKind/nativeSessionId/bindingMode/configFingerprint/createdAt/lastUsedAt 等）；`bindingMode` 在 create → `'created'`，resume / createFromData(restore) → `'resumed'`，保留 `createdAt`。

新增的 link 相关错误路径（复用已有错误类）：

- link 格式/身份校验失败 → `DriverLinkMismatchError`（`DRIVER_LINK_MISMATCH`）
- link 持久化写入失败 → `DriverLinkMismatchError`（带 `cause`），并回滚已创建的 driver handle
- resume/restore 时显式选择与 link 冲突 → `DriverSwitchForbiddenError`
- link 指向未注册 driver → `DriverUnknownError`

---

## 4. 插件入口与打包（新增）

### 4.1 包根导出（仍保持纯 Node 可导入）

`src/index.mjs` 新增导出：

- `name = 'agent-runtime-dock'`
- `inject = ['agents','sessions','llm','tools','systemPrompt','sessionProjections','sessionData']`
- 异步 `apply(ctx, config)`：动态 `import('./plugin.mjs')` 并委托。

`src/plugin.mjs` 直接实现 Cordis `name`/`inject`/`apply`；它静态 import 三个 DSH peer 包：

```js
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage } from '@deepseek-ai/dsh-llm'          // native-driver.mjs
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store' // link-store.mjs
```

**约束发现**：Cordis 将 `apply()` 的返回值当作 effect 收集；返回非 effect 对象会抛 `TypeError: Invalid effect`。因此 `plugin.mjs` 的 `apply` **不返回 dock 对象**；Dock 实例通过 `ctx.provide('agentRuntimeDock', dock)` 暴露，用 `ctx.get('agentRuntimeDock')` 获取。这是 M1 实跑修正的一个接口行为，后续 Driver 插件也必须遵守。

插件配置（`config`）新增字段：

```yaml
nativeDriverId: native        # 默认 native
defaultDriver: native         # 默认 native；可为未来 Driver 预留 id
maxParallelToolCalls: 1       # 传给捕获的官方 AgentLoop
sessionDrivers: {}            # 可选，sessionId -> driverId
native:
  driverId: native            # 可选，nativeDriverId 的别名
  runtimeKind: dsh-native     # 可选
version: ...                  # 可选，Native Driver manifest version
```

`cordis.patch.yml`：

```yaml
- id: agent-loop
  disabled: true
- insert:
    - id: agent-runtime-dock
      name: 'dsh-agent-runtime-dock'
      config:
        nativeDriverId: native
        defaultDriver: native
        maxParallelToolCalls: 1
        sessionDrivers: {}
```

`package.json` 新增：

- `exports`: `./plugin`, `./core`, `./capture`, `./link`, `./link-store`, `./native-driver`（原有 `.`、`./protocol`、`./registry`、`./errors` 保留）
- `peerDependencies`: `@deepseek-ai/dsh-agent-loop: 0.3.0-rc.5`、`@deepseek-ai/dsh-llm: 0.3.0-rc.5`、`@deepseek-ai/dsh-session-store: 0.3.0-rc.5`
- `dsh.bundle.patch: './cordis.patch.yml'`
- `files` 增加 `cordis.patch.yml`
- 版本 `0.1.0-alpha.1`

---

## 5. 新增模块/导出清单

| 模块 | 主要导出 | 状态 |
|---|---|---|
| `src/capture.mjs`（M0 时不存在；M1-A 引入） | `captureAgentLoopFactory`、`createAgentsFacade`、`DELEGATED_AGENTS_METHODS`、`FactoryCaptureError`、`FIBER_STATE`、`writeCaptureEvent` | 实现 |
| `src/dock.mjs`（M1） | `AgentRuntimeDock`、`createAgentRuntimeDock` | 实现 |
| `src/link.mjs`（M1） | `SESSION_LINK_RECORD_TYPE`、`SESSION_LINK_VERSION`、`computeConfigFingerprint`、`buildDriverLink`、`assertDriverLink`、`sessionLinkFromEvents`、`createMemoryLinkStore` | 实现 |
| `src/link-store.mjs`（M1） | `SessionLinkStore` | 实现 |
| `src/native-driver.mjs`（M1） | `createNativeDriver`、`NATIVE_DRIVER_ID`、`NATIVE_RUNTIME_KIND` | 实现 |
| `src/plugin.mjs`（M1） | `name`、`inject`、`apply` | 实现 |
| `src/index.mjs` | 原 M0 导出 + 上述部分重导出 + Cordis 插件元数据/动态 `apply` | 扩展，纯导入兼容 |

`src/capture.mjs` 中 `FactoryCaptureError.code` 当前使用：

- `FACTORY_CAPTURE_INVALID_HOST`
- `FACTORY_CAPTURE_INVALID_PLUGIN`
- `FACTORY_CAPTURE_INVALID_FACTORY`
- `FACTORY_CAPTURE_DUPLICATE`
- `FACTORY_CAPTURE_LOOP_FAILED`
- `FACTORY_CAPTURE_MISSING`
- 默认 `FACTORY_CAPTURE_FAILED`

这些是**捕获层内部错误码**，不是 `docs/01` §8.4 的 18 个 Driver 错误码，未加入 `ERROR_CODES`；对宿主/调用方可观察为插件启动失败（`apply` reject），M1 未将其映射为 `AgentDriverError` 子类。

---

## 6. 行为调整/偏差记录（需后续注意）

1. **`apply` 返回约束**：见 §4.1。旧 `dsh-loop-dock` 的 `apply` 返回 dock 对象，在 0.3 Cordis 上若直接运行会触发 `Invalid effect`；本包已避免。不要因为“M0 文档示例/旧包这样写”而把返回值恢复。
2. **`defaultDriver` 懒校验**：`setDefaultDriver()` 不要求显式注册；选择时若未注册抛 `DRIVER_UNKNOWN`。M0 没有该接口；对 M0 测试无影响。
3. **`AgentRuntimeDock` 从“纯注册表占位”变成“真的 AgentFactory + 路由核心”**：`factoryAttached` 默认仍 `false`，但对象已有 `createAgent/resume/createFromData` 方法；直接调用这些方法（即使未 attach）会真实路由 driver，这是 M1 测试（fake host）所需行为。M0 测试未假设无这些方法。
4. **原生 Driver 错误直通**：Native Driver 不把官方 factory 的 create/resume/setup 错误包装成 `DriverCreateFailedError` 等；保留官方错误对象/消息。这是为了让真实宿主调用方与已有测试保持原生体验；Dock 自身路由/link 错误仍用契约错误类。后续外部 Driver 应映射为契约错误（M2 设计项）。
5. **`bindingMode` 更新**：createFromData create → `'created'`；resume 与 restore → `'resumed'`（保留 `createdAt`）。M0 设计文档原本已定义枚举，M1 落地了更新规则。
6. **返回的 handle 新增字段**：`driverId`、`nativeSessionId`、`link`、`originalHandle`；宿主代码只依赖 `agent`/`dispose`，自定义调用方需知道 `handle.dispose` 是 Dock 记忆化包装。
7. **`DriverSessionLink` 持久化是“对官方 factory resolve 后追加”**，不是 `agent/created` 之前（见 `docs/04` §6）。
8. **`compatLevel` 声明**：Native Driver 的 capabilities 覆盖到静态 L3，但 manifest 声明 L1；`validateDriver` 允许 under-claim，`derivedLevel` 为 `L3`。M0 `deriveCompatLevel` 公式未变。
9. **无改动项**：M0 的 `validateCapabilities`/`validateDriverManifest`/`validateDriver` 规则、`DriverRegistry` 行为、canonical event 类型集合（27 个）与 `driver.raw` 归一化规则、18 个错误码/错误类名称和 code 字符串均保持原样。

---

## 7. M1 测试与接口变化对应

- M0 原 32 项：全部通过（未改动断言）。
- 新增 18 项纯 Node / L1 测试（`link.test.mjs` 5 + `dock.test.mjs` 6 + `l1-native.test.mjs` 7），覆盖上述新增接口与真实宿主行为。
- 总计 **50 项**，见 `experiments/logs/m1-full-tests.log`。
