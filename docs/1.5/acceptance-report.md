# dsh-agent-runtime-dock 1.5.0 验收报告

> 日期：2026-12-26 · 版本：**1.5.0** · 基线：1.4.0（`cbcc17f` / tag `v1.4.0`）· 范围：用户反馈的两个驱动选择问题 + core 选择器图标
>
> **后续更新**：1.5.1 已用 DSH 客户端 projection store 保留方案替代本报告中的整页重载（解决切换驱动时的整体 loading），并在后台预热 OpenCode SDK 导入；见 [1.5.1 验收报告](../1.5.1/acceptance-report.md)。本报告保留为 1.5.0 的历史记录。

## 1. 结论

1.5.0 为向后兼容的修复与体验版本，解决 1.4.0 交付后用户报告的两个问题，并完成 core（驱动）选择器图标优化：

- **Claude Code 使用 `opencode-go/*` 模型**：不再报「不支持」。Claude 适配器将 OpenCode Go 官方网关端点映射到官方文档提供的 Anthropic Messages 网关，保留 DSH 的 provider/model/参数/凭证引用与 Binding 快照；自定义非 Go endpoint 与其他 provider 仍 fail-closed。
- **切换驱动后模型选择器卡在旧模型**：定位到 DSH 客户端在 Session 移除时删除 projection store、而模型选择器仍持有旧 `modelSelection` projection face 的行为；客户端在真实驱动切换成功（以及失败回滚并重建 Session）后自动重载一次，重建投影与模型选择器；回滚错误提示跨重载保留。
- **core 选择器图标**：chip、驱动菜单、Settings 默认驱动选择器、已注册驱动卡片与会话选择列表显示内联品牌图标：`dsh` = DeepSeek 蓝色鲸鱼、`claude` = Claude 星芒、`opencode` = OpenCode mark。

验证结果：全量 **433/433 pass（0 fail、0 skip，约 38s，Node 24.22.3）**；新增真实 DSH 宿主 + fake Claude SDK 的 Claude-over-OpenCode-Go E2E 与 11 项客户端图标/重载测试。真实 OpenCode Go 网关调用未使用付费凭据执行（见 §5）。

## 2. 用户反馈与根因

### 2.1 问题 1：opencode-go 模型切到 Claude 提示不支持

- 1.4.0 的 Claude adapter 严格要求 endpoint 为 Anthropic Messages 兼容（`/anthropic`、`/v1/messages`、`api.anthropic.com`）。DSH 为 `opencode-go/deepseek-v4.1-flash` 解析出的 pi-ai 原生路由是 `https://opencode.ai/inference/go/openai/v1`（`openai-completions`），因此必然 `CHECK_ENDPOINT` / `MODEL_INCOMPATIBLE`，失败回滚 native 并显示错误提示。
- **上游事实**：OpenCode 官方文档《Claude Code》明确说明把 Claude Code 指向 Console/Go 的 Anthropic 端点即可使用**任意** Go 模型，Console 会为原生不是 Anthropic Messages 的模型做协议转译；OpenCode Go 的 Anthropic 网关为 `https://opencode.ai/inference/go/anthropic`。相关 upstream：#55714 已关闭（DeepSeek 模型接入 Anthropic 端点）、#60530（Anthropic 端点对 `deepseek-v4.1-flash` 忽略 `output_config.effort`，但仍可请求）。
- 结论：1.4.0 的「OpenAI 协议模型不能由 Claude 使用」判断对直接 endpoint 成立，但遗漏了 OpenCode Go 网关的协议转译路径。

### 2.2 问题 2：切换驱动后模型选择器一直停在旧模型

- 复现路径（用户反馈）：默认 `opencode-go` + dsh → 切到 deepseek API → 切到 Claude 成功 → 切回 dsh → 再改模型为 opencode-go 或其它模型都失败，UI 一直显示 deepseek API。
- 生产会话事件复核（仅诊断摘要，不记录会话内容）：切回 native 后 DSH 确实追加了 `model/selection`（多次选择不同模型均已写入日志，且 DSH 默认模型配置也被更新），说明 **host 侧 `selectModel` 成功**，问题在客户端展示/投影。
- **根因（DSH 0.3.0-rc.5 客户端）**：空白会话 rebind 会 dispose 旧 Agent 并对同一 Session `createFromData`；host 发出 `session/disposed` → `session/created`。DSH 客户端 `dsh-api-session-controller/src/client/sessions/manager.ts` 的 `handleSessionRemoved` 会 `projectionStores.delete(sessionId)`（无 subagent catalog 时）；而 `dsh-client-ui-model-selection` 的 `ModelDirectory` 在 `ModelDirectoryResolver.directoryFor` 中只创建一次并订阅 `binding.session.projections.faceOf('modelSelection')`——即旧 store 的 face。新 Session 的 frame 写入新的 projection store，旧 face 永不更新，`projected` 保持旧值，`syncInputs()` 继续显示旧模型；用户每次选择仍会调用 host 并追加 `model/selection`，表现为「选择成功但一直旧模型」。
- 同一机制也会在**失败的 rebind 回滚**后发生：旧 Agent dispose 后回滚重新创建同一 Session，客户端 projection store 同样被删除重建。
- 修复策略：在客户端真实驱动切换成功、或失败回滚重建 Session 后重载页面，让 DSH 从服务端 baseline 重建 projection store 与 `ModelDirectory`。DSH 草稿本身跨重载持久化（`contract/views.ts`: "Composer draft (persisted; survives session switches and reloads)"）；回滚失败提示暂存 `sessionStorage` 并在重载后恢复。

### 2.3 问题 3：core 选择器图标

- 需求：展示各 core 的图标，例如 DeepSeek 蓝色鲸鱼。
- 选取 Simple Icons 品牌 mark（CC0-1.0）并在开发期内联到 `client.js`：DeepSeek whale（`#4D6BFE`）、Claude starburst（`#D97757`）、OpenCode square mark（`currentColor`）。无运行时 CDN 请求、无新依赖。

## 3. 实现摘要

### 3.1 Claude ↔ OpenCode Go 路由（`src/management/model-adapters.mjs`）

- 新增 `CLAUDE_OPENCODE_GO_ANTHROPIC_ENDPOINT = 'https://opencode.ai/inference/go/anthropic'`、`claudeOpenCodeGoEndpoint()`、`claudeEffectiveConfig()`、`isClaudeOpenCodeGoGateway()`。
- 仅当 `providerId === 'opencode-go'`、endpoint host 为 `opencode.ai` 且 path 以 `/inference/go/` 开头时映射；其他 provider 或自定义 endpoint 保持原 endpoint，继续走严格 `CHECK_ENDPOINT` fail-closed。
- `claudeModelAdapter.checkCompatibility` / `buildLaunchConfig` / `buildSdkConfig` 统一使用 effective config：endpoint 改为 Anthropic 网关、`metadata.protocol = 'anthropic-messages'`（保留 `metadata.nativeProtocol` 与 `routeTranslation` 仅作诊断，不写 Binding）；DSH 原始 config/Binding 不被修改，resume/credential-refresh 身份比较保持一致。
- 网关启动 env：`ANTHROPIC_BASE_URL=https://opencode.ai/inference/go/anthropic`；仅 `ANTHROPIC_AUTH_TOKEN`（遵循 OpenCode 文档，不写 `ANTHROPIC_API_KEY`）；`ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_OPUS_MODEL`、`ANTHROPIC_DEFAULT_SONNET_MODEL`、`ANTHROPIC_DEFAULT_HAIKU_MODEL` 均设为所选 Go 模型，避免 Claude Code 的 haiku/后台任务使用 Anthropic 原生模型 id；`CLAUDE_CODE_MAX_OUTPUT_TOKENS` 与其他参数保持原有映射。
- `src/management/ui-api.mjs`：Claude 端点不兼容提示更新为说明 opencode-go 官方端点自动走 Anthropic 网关，仅自定义 baseURL 或其他非 Anthropic 端点才失败。

### 3.2 驱动切换后的客户端投影重建（`client.js`、`src/plugin.mjs`）

- `client.js`：`useUiState` 在 POST 前捕获 `previous` 状态，成功后比较 `effectiveDriver`；真实变化时以 `reloadPendingRef` 防重并延迟 250 ms 调用 `window.location.reload()`（无 `location.reload` / `setTimeout` 时安全跳过）。同驱动 no-op、selection-only 变化、默认驱动变更、初始加载不重载。
- 失败回滚：`plugin.mjs` 的 `rebindBlankSession` 在 `createFromData` 失败并 best-effort 回滚后，若 `ctx.agents.get(sessionId)` 已恢复，则在原错误上附 `details.sessionRecreated: true`（并带 `sessionId`/`driverId`）；原错误仍抛出。客户端 `callApi` 转存 `error.details`；`mutate` 捕获到 `session-driver` 错误且 `sessionRecreated === true` 时，将错误消息与中文 `hint` 写入 `sessionStorage`（key `dsh-agent-runtime-dock:rebind-issue`）并重载；重载后 `useUiState` 恢复并保留错误提示（`load()` 不会清除），用户可关闭；仅匹配当前 `sessionId` 的提示会恢复。
- 未触发重建的失败（例如非空白会话禁止切换、参数错误）不重载，提示照常显示。

### 3.3 core 选择器图标（`client.js`）

- 内联 SVG path（24×24 viewBox、`aria-hidden`、`focusable=false`、`data-driver-icon`）；`native`/`dsh` → DeepSeek 蓝鲸 `#4D6BFE`；`claude` → `#D97757`；`opencode` → `currentColor`；未知 driver 不渲染图标。
- 应用于 `SessionDriverChip` 触发器（保留锁定图标、文本、箭头、错误 ⚠ / ErrorTip）、chip 菜单项、`DefaultDriverPicker` 触发器与菜单项、Settings 已注册驱动卡片与会话驱动列表。

## 4. 验证

### 4.1 自动化测试

- 全量：`node --test` → **433 tests / 433 pass / 0 fail / 0 skip**，最终复跑 **37.36s**（首次 38.37s；Node 24.22.3；1.4.0 基线 420）。
- 新增 `test/drivers/claude-opencode-go-e2e.test.mjs`（2 项，真实 DSH 宿主 + 真实已安装 pi-ai 目录 + fake Claude SDK + 隔离临时目录）：
  - 默认 `opencode-go/deepseek-v4.1-flash@high` 的空白会话经真实 UI API 切到 Claude 成功；Binding 保留 `opencode-go` / `deepseek-v4.1-flash` / `https://opencode.ai/inference/go/openai/v1` / `openai-completions` / `high`；fake SDK 收到 `model='deepseek-v4.1-flash'`、`options.effort='high'`、`ANTHROPIC_BASE_URL=https://opencode.ai/inference/go/anthropic`、`ANTHROPIC_AUTH_TOKEN=<fake secret>`、无 `ANTHROPIC_API_KEY`、四个模型别名 env、`CLAUDE_CODE_MAX_OUTPUT_TOKENS=16384`；mock turn 完成；默认 `resolveModelForSession` resume 兼容且不切换；响应/错误中不含 fake secret。
  - 空白会话 `native → claude → native` 往返成功，host `model.select({provider:'opencode-go', model:'deepseek-v4.1-flash'})` 后 `model.current()` 与 `modelSelection` projection 均为 opencode-go。
- 新增 `test/client-icons.test.mjs`（11 项）：图标出现在 trigger/菜单/卡片/会话列表，fill/path/aria/label/锁定图标正确；无 CDN/运行时网络引用；成功切换仅调度一次 150–300ms 重载；失败（无 sessionRecreated）不重载；同驱动 no-op、默认驱动、selection-only 不重载；无 reload/timer 宿主安全跳过；`sessionRecreated: true` 失败重载一次、`sessionStorage` 保存错误、重载后 `.load()` 不清除且可关闭并清除；其他 session 的旧提示不恢复。
- 更新 `test/management/model.test.mjs`：Claude 对 opencode-go 官方端点兼容并映射 SDK env/args；DSH config 快照不被改写；自定义 endpoint 与其他 provider 仍 `CHECK_ENDPOINT`；`opencode-go` Anthropic 原生模型（minimax-m3）继续走同一网关且 env 正确。
- 更新 `test/management/ui-api.test.mjs`：Claude 端点提示新文案（`Anthropic 网关`、`自定义 baseURL`）。
- 更新 `test/drivers/opencode-piai-e2e.test.mjs`：自定义 mock endpoint 的 Claude 重绑仍 fail-closed（`CHECK_ENDPOINT`），并断言 `details.sessionRecreated === true`、`sessionId`/`driverId` 正确、回滚后的 native 仍可完成 turn、响应不含 fake secret。
- `node --check client.js` 通过；`git diff --check` 无空白错误。

### 4.2 关键代码证据（供复核）

- `dsh-api-session-controller/src/client/sessions/manager.ts:689-705`：`handleSessionRemoved` → `this.projectionStores.delete(sessionId)`。
- `dsh-client-ui-model-selection/src/client/service.ts:88`：`binding.session.projections.faceOf('modelSelection')`；`directory.ts:164-204` 以该 face 计算 `current`。
- `dsh-session-projection/src/index.ts:680-729`：新 Session view 的 projection cell 首次发布 → 新 store 收到 frame；旧 face 不再更新。
- `dsh-agent-default-model/src/index.ts`：`selectModel` 成功时 `agentDefaultModel.saveSelection` 更新默认；生产日志复核证实 host 侧选择生效。

## 5. 未验证 / 已知限制

- **真实 OpenCode Go 网关 smoke（Claude Code → `https://opencode.ai/inference/go/anthropic`）未执行**：按项目约定与「无显式临时凭据不发起真实付费 Provider 调用」，本次未读取/使用生产凭据；`deepseek-v4.1-flash` 经 Anthropic 网关的行为依据 OpenCode 官方 Claude Code 文档与 upstream issue（#55714/#60530）。需用户重启 DSH 后在真实会话验证；若网关拒绝或行为不同，迭代映射/提示。
- OpenCode Go Anthropic 网关对 `deepseek-v4.1-flash` 忽略 `output_config.effort`（upstream #60530，截至 2026-10-30 仍 open）：Claude 的 `effort=high` 参数仍按原样传入，但可能不生效；不影响请求成败。其他 Go 模型（原生 Anthropic 路由如 `minimax-m3`）不涉及该转译限制。
- `opencode-go` 自定义非官方 baseURL 或其他仅 OpenAI/Google 协议的 provider 仍 fail-closed（`CHECK_ENDPOINT`），不自动改走 OpenCode 网关。
- 页面重载方案会刷新整个 DSH 客户端界面（约 250 ms 延迟后）；DSH 草稿跨重载持久化；极少数场景下 `sessionStorage` 不可用会丢失重载后的错误提示（重载仍发生）。尚未在真实 DSH 桌面窗口做视觉截图验证（图标经 fake React DOM 级测试与真实源码对照；实际浏览器渲染需要重启 DSH 后确认）。
- 真实 Provider smoke / 跨进程 OS 重启等 1.4 验收报告中的既有 BLOCKED 项保持原状。

## 6. 发布记录（2026-12-26 最终）

- 版本：`dsh-agent-runtime-dock@1.5.0`（`package.json` / `package-lock.json`）。
- **实现/测试提交**：`8972599` `fix(1.5): support Claude on OpenCode Go and refresh driver-switch model picker`（9 files / +1086 −32；`client.js`、`model-adapters.mjs`、`ui-api.mjs`、`plugin.mjs` 与新增/更新测试）。
- **发布提交**：`483b5db` `chore(release): dsh-agent-runtime-dock 1.5.0`（docs/README/CHANGELOG/版本号/report；10 files / +151 −17）。
- **Git**：`git push origin main` 成功（`3267ea5..483b5db`）；annotated tag `v1.5.0`（tag object `f5da55b835d91237f87ac991893336d12e39cc29`，target `483b5dbc0673466965c645fe4e8aff6f6664d824`），`git push origin v1.5.0` 成功；`main == origin/main == 483b5db`（发布后文档提交另见 `git log`）。
- **GitHub Release**：[`v1.5.0`](https://github.com/our16/dsh-agent-runtime-dock/releases/tag/v1.5.0)，title `dsh-agent-runtime-dock 1.5.0`，非 draft/prerelease；资产 `dsh-agent-runtime-dock-1.5.0.tgz`（236957 bytes，sha256 `2b247bc0d9b7d67532961952d0a23a592cbf25296bbd8deb62706ccf6fccf957`，与本仓库 `npm pack` 产物一致；下载复核通过）。
- **npm pack**：76 files，size 236957，unpackedSize 983445，shasum `a5a45661726818be129f482200624b0a36cd15e0`，integrity `sha512-LpPwOSyso+I5xs360lbRZO+b05gIPuUzjA2XApBAf4Q+RuAzCN0bYDGgj14kmLc43OSk0i+3oWPG0Y3EIlsYQA==`。
- **npm publish：成功**。使用 User 作用域 `NPM_TOKEN`（当前进程未继承，沿用 1.4.0 发布方式：临时 userconfig 注入、`--registry https://registry.npmjs.org/ --access public`；token 未打印/未写入仓库，临时配置已删除）。`npm whoami` → `mongezheng`；输出 `+ dsh-agent-runtime-dock@1.5.0`（`Publishing ... with tag latest and public access`）。
- **registry 验证**（约 70–80 s 传播后，直接查 `https://registry.npmjs.org/dsh-agent-runtime-dock?ts=...`）：`latest = 1.5.0`，`dist-tags = { alpha: '1.0.0-alpha.1', latest: '1.5.0' }`，`version = 1.5.0`，`dist.fileCount = 76`，`dist.unpackedSize = 983445`，`dist.shasum = a5a45661726818be129f482200624b0a36cd15e0`，`dist.integrity = sha512-LpPwOSyso+I5xs360lbRZO+b05gIPuUzjA2XApBAf4Q+RuAzCN0bYDGgj14kmLc43OSk0i+3oWPG0Y3EIlsYQA==`，tarball `https://registry.npmjs.org/dsh-agent-runtime-dock/-/dsh-agent-runtime-dock-1.5.0.tgz`。`npm view dsh-agent-runtime-dock version dist-tags dist.integrity --registry=https://registry.npmjs.org/ --prefer-online` → `version = '1.5.0'`、`latest: '1.5.0'`、integrity 同上。
- **后续文档提交**：发布后回填本 §6 与 §7（`docs: record 1.5.0 release results`），main 再前进一个 docs commit；tag `v1.5.0` 保持指向 `483b5db`。

## 7. 签核

| 角色 | 结论 | 备注 |
|---|---|---|
| 实现（lead + client-ui） | 通过 | 路由映射、客户端重载/提示恢复、图标；client-ui 负责 `client.js` 图标与成功切换重载 |
| 全量回归 | **通过** | 433/433 pass，0 fail，0 skip，最终复跑 37.36s（Node 24.22.3） |
| 发布（lead） | **通过** | commit `8972599` + release `483b5db`、push main、tag `v1.5.0`、GitHub Release + tgz 资产（sha256 `2b247bc0…ccf957`）、npm publish 1.5.0（`latest=1.5.0`，integrity 与 pack 一致）；详见 §6 |

