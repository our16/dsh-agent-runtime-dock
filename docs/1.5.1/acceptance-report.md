# dsh-agent-runtime-dock 1.5.1 验收报告

> 日期：2026-12-26 · 版本：**1.5.1** · 基线：1.5.0（`483b5db` / tag `v1.5.0`）· 范围：用户反馈的「切换 core 整体 loading」与「切换到 OpenCode 卡顿很久」

## 1. 结论

1.5.1 为 1.5.0 的交互修复与性能补丁：

- **移除切换驱动后的整页重载**：1.5.0 为解决 DSH 客户端模型投影失效而采用 `window.location.reload()`，导致每次切换驱动都出现 “HARNESS / Loading plugins...” 全屏 loading。1.5.1 改为保留 DSH 客户端的 per-session projection store，让既有 projection face 原地更新；正常路径不再重载页面。
- **缩短首次切换到 OpenCode 的等待**：`@opencode/sdk` 冷导入约 **2158 ms**，占首次 `native → opencode` 约 2885 ms 的大部分。插件启动后在后台预热该导入（只加载模块），隔离实测首次切换降至 **602 ms**，后续 **246–290 ms**。
- **回退与兼容**：若 DSH 客户端内部结构不符合预期，自动回退到 1.5.0 的整页重载 + 错误提示跨重载恢复；失败回滚提示、同驱动 no-op、默认驱动变更等语义保持不变。

验证：全量 **436/436 pass（0 fail、0 skip，37.43 s，Node 24.22.3）**；`test/client-icons.test.mjs` 14 项通过。

## 2. 用户反馈与根因

### 2.1 切换 core 时整体 loading

- 现象：用户截图显示 “HARNESS / Loading plugins...”，每次切换 core 都会整页加载。
- 根因：**这是 1.5.0 引入的 deliberately reload workaround**。1.5.0 定位到 DSH 客户端 `SessionManager.handleSessionRemoved` 会在 Session 移除时删除 per-session projection store，而 `ModelDirectory`（模型选择器）等仍持有旧 store 的 face；我们的空白会话 rebind 会 dispose 旧 Agent 并对同一 Session `createFromData`（host 发出 `session/disposed` → `session/created`），因此需要用整页重载重建客户端 store。该方案虽修复了模型选择器卡旧模型，但代价是每次切换都整页重载并显示 loading。
- 1.5.0 的 250 ms 延迟重载、失败回滚重载与 `sessionStorage` 错误提示恢复均属于同一 workaround。

### 2.2 切换到 OpenCode 卡顿很久

- 现象：切到 OpenCode 时等待明显长于 Claude/native。
- 根因（两部分叠加）：
  1. 整页重载（上述）带来约 2–3 s 的 Loading plugins 时间；
  2. OpenCode 的 `@opencode/sdk` 是动态 `import()`，进程内**首次**导入耗时约 **2158 ms**（实测）；随后嵌入式 host 创建/会话准备约 0.6 s。1.5.0 的时序中，首次 `native → opencode` 实测 **2885 ms**；预热后再切为 **602 ms**，热切换 **246–290 ms**。
- 生产事件复盘：切换驱动时 host 侧 rebind 本身很快（native 约 1–80 ms；OpenCode 首次创建包含 SDK 冷导入与 host 初始化）；用户感知的长时间停顿主要来自整页重载 + 首次 SDK 导入。

## 3. 实现

### 3.1 客户端 projection store 保留（`client.js`）

- 在 `session-driver` POST 前（`mutate` 中）对本次 `sessionId` 调用 `markGuardedRebind()`，加入 15 s 过期的 pending 集合。
- `apply(ctx)` 时调用 `installProjectionStoreGuard(ctx)`（`inject` 增加 `sessions`）：特征检测 `ctx.sessions.manager.projectionStores`（Map）与 `manager.handleSessionRemoved`；若存在则用 wrapper 替换 `manager.handleSessionRemoved`：
  - 仅当 `sessionId` 在 pending 集合中时，在调用原方法前保存 `stores.get(sessionId)`；原方法执行后（含 `projectionStores.delete`）若 store 已被删除则放回同一个 store；随后清除 pending。
  - 其他 Session 的移除（真实删除、归档等）不保留 store，保持 DSH 原行为。
  - wrapper 以 `try/finally` 保证异常路径也恢复；`manager.__agentRuntimeDockProjectionGuard` 防止重复包装，重复 `apply` 复用同一 pending 集合。
- 效果：Session 重建后 `Session.projections` 仍指向同一 `ProjectionValueStore`；`handleSessionAdded` 的 list block 与后续 control frames（`model/selection` 等）写入同一 store，`ModelDirectory.projected` 等既有 face 立即收到更新。**正常路径无需整页重载**。
- **回退路径**：若特征检测失败（`ctx.sessions.manager.projectionStores` / `handleSessionRemoved` 不可用），`projectionGuardInstalled` 为 false，仍沿用 1.5.0 的 `scheduleDriverSwitchReload`（成功且 effectiveDriver 实际变化、失败且 `details.sessionRecreated === true` 时延迟 250 ms 重载；`sessionStorage` 保存/恢复错误提示）。该回退已在 `test/client-icons.test.mjs` 的 1.5.0 reload 用例中保持覆盖。
- `src/plugin.mjs` 的 `details.sessionRecreated` 标记保留（回退路径与诊断仍使用）；服务端行为不变。

### 3.2 OpenCode SDK 预热与加载重试（`src/plugin.mjs`、`src/drivers/opencode/sdk-client.mjs`）

- `plugin.mjs` 在 `ctx.agents.setFactory(dock)` 之后安排后台预热：默认延迟 **800 ms**，调用 `loadOpenCodeSdk()`（只执行动态 import，不创建 SDK host、DB、临时目录或任何会话资源）；`unref` 计时器并在插件 dispose 时清除。
- 默认在 `NODE_TEST_CONTEXT` 下关闭（避免拖慢/污染测试环境）；生产默认开启，可用 `config.openCode.prewarm === false` 关闭，`config.openCode.prewarm === true` 在测试中显式开启，`config.openCode.prewarmDelayMs` 可调整延迟。
- `loadOpenCodeSdk()`：导入失败（或预热失败）时重置 `sdkModulePromise`，后续真实使用会重试，不再永久缓存 rejected promise；共享同一成功 promise，避免重复导入。

### 3.3 测试更新

- `test/client-icons.test.mjs`：
  - 原 1.5.0 图标与 reload 回退用例保留（14 项总计）；
  - 新增 projection guard 用例：标记的 rebind 移除保留 store 且既有 face 看到新模型、不调度重载；非标记的其他 Session 移除仍删除 store；回滚标记场景保留 store、错误提示保留且不重载/不写 sessionStorage；无内部结构时回退 reload。
- `test/management/console-ui.test.mjs`：客户端 inject 断言更新为 `['slots', 'sessions']`。
- 全量 **436/436 pass**（1.5.0 为 433；新增 3 项 guard 测试）。

### 3.4 隔离计时探针（临时脚本，不入库）

- 环境：真实 DSH 0.3.0-rc.5 宿主 + 隔离临时目录 + 真实 OpenCode 2.6.7 嵌入式 SDK + 真实 pi-ai 目录；mock LLM endpoint（`http://127.0.0.1:9/v1`，不发起真实请求）；`NODE_TEST_CONTEXT` 未设置（生产默认路径）。
- 步骤：`mountPlugin` → 等待 3500 ms（让 800 ms 延迟的预热完成）→ 对同一空白 Session 依次 `native ↔ opencode` 通过真实 UI API `/session-driver` 切换，记录每次 HTTP 耗时。
- 结果（ms）：`native 2` → `opencode 602` → `native 46` → `opencode 290` → `native 71` → `opencode 246` → `native 76`。
- 对照（未预热、1.5.0 时同探针首次切换）：`native 2` → `opencode 2885` → `native 52` → `opencode 258` …；单独测 `import('@opencode/sdk')` 冷导入 **2158 ms**。
- 结论：预热使首次 OpenCode 切换约降到原来的 ~1/5（2885 → 602 ms）；热切换 246–290 ms。生产实际值仍取决于 DSH `llm.listModels`/host 初始化等环境因素。

## 4. 验证

- 全量 `node --test`：**436 tests / 436 pass / 0 fail / 0 skip**，37.43 s（Node 24.22.3）。
- `node --check client.js`、`node --check test/client-icons.test.mjs`、`node --check test/drivers/claude-opencode-go-e2e.test.mjs` 通过；`git diff --check` 退出码 0。
- 关键源码核对：DSH 0.3.0-rc.5 编译后的 `dsh-api-session-controller/lib/client.js` 确认存在运行时字段 `manager`、`projectionStores`、方法 `handleSessionRemoved`（minified 后字段名保留）；`ClientSessions` 由 `rootCtx.reflect.provide('sessions', this, undefined)` 提供，客户端插件可 `inject: ['sessions']`。`handleSessionRemoved` 中 `projectionStores.delete(sessionId)` 的代码位置与源码一致。
- 1.5.0 的 Claude↔OpenCode Go 网关 E2E、OpenCode 模型复用/恢复、UI API、模型 adapter 等既有用例全部通过；`opencode-piai-e2e.test.mjs` 仍通过（node:test 下预热关闭，首次 SDK 导入仍走懒加载）。

## 5. 未验证 / 已知限制

- **未在真实 DSH 桌面窗口做截图级验证**：当前运行中的 DSH 仍是启动时加载的 1.5.0 客户端；需要重启 DSH 加载 1.5.1 后确认无 “Loading plugins...” 且模型选择器在切换后能正常更新。若真实环境的 `sessions` 服务/内部字段与 rc.5 编译产物不一致，将自动回退到整页重载（模型选择器仍可用，但会重新看到 loading），可通过是否有重载判断。
- projection store 保留依赖 DSH 0.3.0-rc.5 客户端内部字段（非公开 API）；已做特征检测与回退，但 DSH 未来小版本若调整内部结构会回退到重载方案。若 DSH 后续修复该投影问题，本守卫不会造成功能回归（仅保留 store 至本 Session 重建完成）。
- 预热只在生产（非 `NODE_TEST_CONTEXT`）默认启用；计时探针为隔离环境 + mock LLM，未使用真实 OpenCode Go 付费请求；真实环境下首次切换耗时受磁盘/CPU/`llm.listModels` 等影响。
- 1.5.0 的其它已知限制保持：真实 OpenCode Go 网关调用未使用付费凭据自动验证；Anthropic 网关对 `deepseek-v4.1-flash` 可能忽略 `output_config.effort`（anomalyco/opencode#60530）。

## 6. 发布记录

- 版本：`dsh-agent-runtime-dock@1.5.1`（`package.json` / `package-lock.json`）。
- 发布状态：**待发布**（实现、文档与测试完成；commit / tag / GitHub Release / npm publish 尚未执行）。

## 7. 签核

| 角色 | 结论 | 备注 |
|---|---|---|
| 实现（lead） | 通过 | projection store 保留 + 回退、OpenCode 预热与重试、测试与文档 |
| 全量回归 | **通过** | 436/436 pass，0 fail，0 skip，37.43 s |
| 发布 | 待执行 | 见 §6 |
