# M4-L2.2 · Claude Model Binding 架构审查与设计

> **状态：设计及 §7.2 五项决策已获人工确认；P1–P5 已按批准连续实施并完成，M4-L2.2 PASS（待人工最终验收）。** 最终能力：`models.selection: true`、`models.effort: true`、`models.dynamicDirectory: false`；`compatLevel` 保持 L1。最终验收与真实 SDK mock 验证见 [`m4-l2-model-binding-acceptance-report.md`](./m4-l2-model-binding-acceptance-report.md)；P1 初查/修复复验见 [`m4-l2-model-binding-p1-acceptance.md`](./m4-l2-model-binding-p1-acceptance.md)。
> 日期：2026-12-25。审查基线：`main` @ `3d88790`（M4-L2.1 已正式验收 PASS，P5 已推送；L1 发布分支保持 `release/m4-l1-claude-driver` @ `a1fc063` 不变）。
> 运行基线：DSH **0.3.0-rc.5**；`@anthropic-ai/claude-agent-sdk@0.3.358`（内嵌 Claude Code `2.1.358`）。
> 范围：**只设计 M4-L2.2（C09 Model Binding）**。M4-L2.3 Cross-process Native Session Resume、Question Bridge、Image/File、原生 hooks/MCP/plugins、steer/inject 均不在本轮范围；不修改 M3/OpenCode/Native Driver 的行为。

## 0. 结论摘要

1. **DSH 是 Claude Session 的唯一模型配置来源。** 每个 DSH Session 在 create 时通过 `AgentRuntimeManager.resolveModelForSession()` 解析并绑定模型（`provider/model/endpoint/parameters/credential ref`），绑定快照写入 DSH Session 的 `plugin:agent-runtime-dock/model-binding` 插件记录，并在同进程内与 Session 生命周期一致。
2. **官方 SDK 仍是模型调用与认证的执行边界。** Driver 不自己发 HTTP 模型请求，不读取 `~/.claude/settings.json`，不维护模型库。凭证由 DSH `resolver.resolveSecret(secretRef)` 在需要时解析，只通过官方 SDK `query({ options: { env } })` 注入 Claude Code 子进程；不进入 argv、link、绑定记录、日志或错误摘要。SDK 的 `env` 选项会**整体替换**子进程环境（`sdk.d.ts:1974-1992`），因此注入值必须与 `process.env` 合并后再交给 SDK。
3. **推荐在 Session create 时绑定，在显式选择时切换，在下一 DSH turn 生效。** 新 Session 使用 DSH 当前默认（或 DSH host 传入的 `agentOptions` selection）绑定；已有 Session 默认保持绑定，不因 DSH 默认模型变化而静默切换。显式 `agent.model.select(selection)` 只同步记录 DSH `model/selection` 事件（复用 DSH `AgentModel` 语义），实际的适配器兼容性校验、凭证解析和绑定更新在下一 turn 的 preflight 中完成，失败则 turn 明确失败且不发起 SDK 查询。
4. **SDK 映射：** `binding.model.modelId → options.model`；endpoint/凭证/maxTokens → 子进程 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` / `CLAUDE_CODE_MAX_OUTPUT_TOKENS`；`reasoningEffort` 只有在实测与映射契约完成后才开放（`effort` / `thinking.disabled`），未知 effort fail-closed。
5. **能力声明目标（最终值取决于 P4 真实 SDK 验证）：**
   - 目标：`models.selection: true`、`models.dynamicDirectory: false`；
   - `models.effort`：只有在 P4 真实 SDK 验证通过后设为 `true`，否则保持 `false` 且明确拒绝未支持 effort；
   - `compatLevel` 仍为 **L1**（`permissions.userQuestions` 仍为 `false`，不因 Model Binding 升级 L2）；L2.1 的 `tools.hostBridge: 'full'` 等能力不变。
6. **关键行为变更：** L1 的“无模型绑定则直接沿用 Claude Code SDK 默认/本机认证”不再是 L2.2 的静默回退路径。DSH 模型配置不可用、适配器不兼容或凭证缺失时，create/切换/turn **显式失败**；不再偷偷使用 SDK 默认模型。该变更需在人工确认设计时明确接受。
7. **交付边界：** 本文件只提交审查/设计与入口文档同步；不开始 P1 实现，不运行真实付费模型调用，不修改 L2.1 已验收实现，不 push。

---

## 1. 当前状态与缺口

### 1.1 Claude Driver 现状（L1 + L2.1）

| 关注点 | 现状 | 代码/文档证据 |
|---|---|---|
| 模型来源 | L1 只有 driver 级 `model` / `queryOptions` 透传 SDK；**未调用** `AgentRuntimeManager.resolveModelForSession`，也不读取 DSH 凭证 | `src/drivers/claude/driver.mjs:148-155`；`docs/m4/m4-claude-driver-l1-report.md:22` |
| SDK 选项 | `cwd`、`permissionMode`、`settingSources: []`、`includePartialMessages`、`model/effort/resume/sessionId/env` 等；生产默认不传 model/env | `src/drivers/claude/sdk-client.mjs:43-80` |
| create / reattach | `createForSession` 先 `sdkClient.start()`，再生成 native session id、创建 DSH handle；未做 DSH 模型预检/绑定 | `src/drivers/claude/driver.mjs:157-227` |
| 每 turn 查询 | `send()` 创建 host tool turn 后调用 `sdkClient.startQuery({ text, turn, abortController, ..., mcpServers, allowedTools, canUseTool })`；**未传** per-turn model/env/effort | `src/drivers/claude/session.mjs:250-291` |
| 模型选择 | `ExternalAgentFacade.model.select()` 一律抛 `DriverCapabilityUnsupportedError`；`current()` 只返回构造时的 `agentOptions.provider/model` | `src/runtime/external-agent-facade.mjs:46-50`；测试 `test/drivers/claude-driver.test.mjs:398` |
| 投影来源 | `ClaudeDshEventProjection` 固定 `provider: 'anthropic'`，model 取构造参数或观察到 init 的 model | `src/drivers/claude/driver.mjs:61-66`；`src/drivers/claude/event-adapter.mjs:301-383` |
| 能力声明 | `models: { selection: false, dynamicDirectory: false, effort: false }`；`compatLevel: 'L1'` | `src/drivers/claude/capabilities.mjs:57-61, 87` |
| 错误码 | `CLAUDE_ERROR_CODES` 尚无模型绑定专用错误 | `src/drivers/claude/errors.mjs:6-16` |
| 诊断/快照 | `snapshot()` 仅含 turn/query/approval/hostTool/observedModel 等；`sdk-client` 的 `record.options` 保留完整 options，设备忘录需处理 env 脱敏 | `src/drivers/claude/session.mjs:489-503`；`src/drivers/claude/sdk-client.mjs:153-161` |

### 1.2 可复用的 M2 Model Binding / Adapter

| 关注点 | 现状 | 证据 |
|---|---|---|
| Resolver | `RuntimeModelResolver.resolveCurrent(selectionOverride?)` 读取 DSH selection、模型元数据、provider settings（已脱敏）、endpoint、secretRef 和凭证状态，产出冻结 `ResolvedModelConfig`（**无密钥值**） | `src/management/model-resolver.mjs:161-308` |
| Secret 解析 | `resolver.resolveSecret(secretRef)` 只在需要时返回值；不进入管理 API 快照 | `src/management/model-resolver.mjs:310-315` |
| Session Binding | `ModelBindingService.resolveForSession()` / `switchModel()` 负责 create/resume/switch 策略、兼容性检查与持久化；create 写 `bindingMode:'created'`，显式切换写 `'switched'`；不兼容抛 `MODEL_INCOMPATIBLE`，不写新绑定 | `src/management/model-binding.mjs:171-271` |
| Manager API | `resolveModelForSession`、`getModelBinding`、`switchSessionModel` 已存在；可接受 `selection` / `currentConfig` / `allowSwitch` | `src/management/manager.mjs:504-514` |
| Claude Adapter | 支持 `anthropic` 与 `deepseek-official`（及任意 Anthropic-compatible 自定义 provider），要求 Anthropic Messages 兼容 endpoint、credential ref 已配置；`maxTokens` 映射到 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`；`temperature/topP/reasoningEffort` 目前均声明 `unsupported`；`buildLaunchConfig` 输出 CLI `args` + 子进程 `env` | `src/management/model-adapters.mjs:162-237` |
| Binding 持久化 | `SessionModelBindingStore` 在 live Agent 时把记录写入 `plugin:agent-runtime-dock/model-binding`（ignorable）；Agent 尚未创建时只暂存 `pending`，需 `flush(agent)` 才落入 Session 日志 | `src/management/session-model-binding-store.mjs:17-81` |
| OpenCode 先例 | OpenCode Driver 在 create 前 `resolveModelForSession`，通过 adapter 注入环境，并在 link/snapshot 中暴露非敏感 `modelBinding` 摘要；L2.2 可借鉴其边界，但 Claude 需要额外处理 SDK `env`、`models.selection` 和 per-turn model 切换 | `src/drivers/opencode/driver.mjs:573-680, 727-735` |

### 1.3 本次需要补的缺口

| 缺口 | L2.2 需要 |
|---|---|
| create 模型来源 | 每个 Claude Session 从 DSH Model Binding 取得唯一模型配置；默认/显式 selection 可追溯 |
| SDK 配置映射 | 把 DSH endpoint/model/凭证/参数映射为官方 SDK `query` options + 子进程 env，且不重复 `--model` |
| 认证边界 | 凭证仅由 DSH resolver 提供、仅进入 SDK 子进程 env；不读取 Claude 用户设置文件、不写入 link/日志/argv |
| Session 级选择/隔离 | `agent.model.select()` 可记录选择；选择和绑定按 Session 隔离；下一 turn 生效 |
| 默认/冲突/不可用 | DSH 默认变化不篡改已有绑定；driver 级模型覆盖冲突明确拒绝；配置不可用/不兼容/凭证缺失 fail-closed |
| 能力与验收 | `models.selection`（及条件性的 `models.effort`）只在测试和真实 SDK 验证通过后声明 |

---

## 2. SDK / DSH 机制证据

### 2.1 官方 SDK 0.3.358 的模型相关选项

| API/选项 | 证据 | 对 L2.2 的含义 |
|---|---|---|
| `model?: string` | `sdk.d.ts:2333-2337`（“Claude model to use. Defaults to the CLI default model.”） | DSH `binding.model.modelId` 作为 `options.model`；SDK 侧不需要 `--model` 参数 |
| `effort?: EffortLevel`，`EffortLevel = 'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'` | `sdk.d.ts:822, 2250-2256`；运行时拼 CLI 参数 `--effort`（`sdk.mjs` 约 `1409937`） | 只在映射 contract 与真实 SDK 验证后开放；未知 DSH effort 不得静默丢弃 |
| `thinking?: ThinkingConfig`，其中 `{ type: 'disabled' }` 可用 | `sdk.d.ts:2238-2249, 11921+`；运行时 `--thinking=disabled`（`sdk.mjs` 约 `1409920`） | DSH `reasoningEffort:'off'` 的候选映射；仍需 P4 验证，不作为默认承诺 |
| `env?: Record<string, string \| undefined>` | `sdk.d.ts:1974-1992`：**设置时整体替换子进程环境，不与 `process.env` 合并**；需要自己展开 `process.env` | 构建 `{ ...process.env, ...adapterEnv }`；不得只传 4 个变量，否则丢失 `PATH/HOME` 等 |
| `settings` / `settingSources` | L1 生产路径 `settingSources: []`；不读取 `~/.claude/settings.json` | 不为了模型/认证重新打开用户设置源；模型来源必须是 DSH 绑定 |
| `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` / `CLAUDE_CODE_MAX_OUTPUT_TOKENS` | 已存在于 Claude adapter launch env（`model-adapters.mjs:207-214`）；`sdk.mjs` 变量白名单含这些名字 | 复用 adapter 的 env 映射；SDK/Claude Code 官方子进程负责实际认证和 HTTP 请求 |
| `Query.setModel()` | `sdk.d.ts:3607`（运行时方法） | L1/L2.2 每 DSH turn 新建 `query()`；**不**做 mid-turn `setModel`，下一 turn 自然使用新绑定，避免并发/边界问题 |
| `supportedModels()` | `sdk.d.ts:3732` | 本轮不接入运行时模型目录（`dynamicDirectory: false`）；目录由 DSH 提供 |

> 说明：具体 `sdk.mjs` 行号为压缩 bundle 位置；设计以官方类型声明与运行时拼接逻辑为准，测试中使用 fake SDK 验证选项形状，P4 用真实官方 SDK 进程验证最终链路。

### 2.2 DSH 模型选择机制与无同步异步约束

- DSH 官方 Agent 的 `AgentModel.current()` / `select()`（`@deepseek-ai/dsh-agent/src/model-selection.ts:99-121`）是**同步**接口：
  - `current()` 优先返回已记录的 `pending/lastUsed` selection，否则返回 `AgentOptions` 的 `provider/model/reasoningEffort`；
  - `select(selection)` 只比较并 `session.append('model/selection', {provider, model, reasoningEffort?})`；
  - `AgentModel` 的注释明确“Callers own model availability and capability validation”（`model-selection.ts:63-71` 附近；`runtime-types.ts:63-73`）。
- DSH `api-session-controller.selectModel()`（`dsh-api-session-controller/src/commands.ts:165-180`）在调用 `agent.model.select(selected)` 之前已经异步校验：
  - `requireModel()` → `ctx.llm.isModelInCatalog(provider, model)`；
  - `ctx.llm.resolveCallConfig(selected)`。
  - 但这两项校验针对 **DSH LLM registry 目录**，不等价于 Claude 外部 Runtime 的适配器兼容性。
- 因此外部 Driver 不能假装 `model.select()` 是异步验证接口。推荐语义：
  1. `agent.model.select(selection)` 同步校验基本结构并追加 DSH `model/selection` 事件（与官方 `AgentModel` 一致，不阻塞 DSH host 调用）；
  2. 下一 DSH turn preflight 才执行 Claude Adapter 兼容性、凭证解析和绑定写入；
  3. preflight 失败时该 turn 以明确错误结束、不启动 SDK query；旧绑定保持，用户可切换回兼容模型。
- 这一“选择记录与执行校验分离”的语义必须在验收报告和能力边界中写清楚，不能宣称为“select 调用时即刻校验”。

### 2.3 DSH 默认/恢复与宿主传入的 selection

- DSH session-controller 在构造新 Agent 时使用 live `agentOptions` getter（`dsh-api-session-controller/src/agent.ts:470-478`），最终读取 `agentDefaultModel.currentSelection()`。
- DSH SDK JSON-RPC server 创建 Session 时传入显式 `{ provider, model, reasoningEffort?, maxTokens? }`（`dsh-sdk-jsonrpc-server/src/server.ts:739-744`），resume setup 中也会调用 `agent.model.select(...)`（同文件 `759-767`）。
- 因此 L2.2 的 create 选择来源优先级建议为：
  1. `sessionOptions.agentOptions` 中同时存在 `provider` 与 `model` 时的 selection（DSH host 明确传入）；
  2. 否则由 `RuntimeModelResolver.resolveCurrent()` 读取 DSH 当前默认 selection。
- 一旦 create 完成绑定，**后续 DSH 默认模型变化不自动改写已有 Session 绑定**；只有显式 `model.select` / `switchSessionModel` 才切换。与 M2 `ModelBindingService` 的恢复/切换策略保持一致。

---

## 3. 推荐架构与契约

### 3.1 总体结构

```
DSH Session create
  └─ Claude Driver createForSession
       ├─ normalize selection (agentOptions or DSH default)
       ├─ resolveClaudeModelRuntime()  [preflight]
       │    ├─ manager.resolver.resolveCurrent(selection) -> ResolvedModelConfig
       │    ├─ manager.adapters.checkCompatibility('claude-code', config)
       │    ├─ manager.resolver.resolveSecret(secretRef)    // 仅内存
       │    └─ claudeModelAdapter.buildSdkConfig(config, { secretValue })
       ├─ manager.resolveModelForSession({ ..., currentConfig: config })  // 写 created 绑定
       ├─ sdkClient.start()
       ├─ createExternalAgentHandle({ modelSelection enabled, initial: binding })
       ├─ attachFacade()
       └─ manager.flushModelBinding(handle.agent)  // 落地 plugin record

每个 DSH turn（ClaudeSessionRuntime.send）
  ├─ 读取 facade.model.current() selection
  ├─ 若 selection 与当前 binding 不同：
  │    └─ preflight -> manager.switchSessionModel({ ..., currentConfig })
  ├─ 从当前 binding 构建 per-turn launch（secret 仅本次 query 使用）
  ├─ sdkClient.startQuery({ ..., model, effort/thinking, env })
  └─ 现有 L2.1 host tool / approval / query / projection / cleanup 全流程不变

agent.model.select(selection)   [同步]
  ├─ 基本结构校验（provider/model 非空；reasoningEffort 若存在须为字符串）
  ├─ 与已记录 selection 相同则 no-op
  └─ session.append('model/selection', { provider, model, reasoningEffort? })

agent.model.current()
  └─ 最新 model/selection 事件（pending/lastUsed 语义）优先，否则初始绑定 selection
```

### 3.2 资源所有权与生命周期

| 资源 | 所有者 | 生命周期 | 说明 |
|---|---|---|---|
| DSH 模型配置/解析/凭证 | DSH `AgentRuntimeManager`（Resolver + Adapter + BindingService） | 持续 | Driver 不保存第二套模型库；`ResolvedModelConfig` 无密钥值 |
| Session model binding | `SessionModelBindingStore`（live 时为 DSH plugin record） | Session 生命周期 | 只存非敏感快照；create 后 `flush` 到 live Session |
| 当前绑定的选择 | Claude `ClaudeRuntimeContext` + `ExternalAgentFacade.model` | Session 生命周期 | 初始绑定 selection；显式 select 后以 DSH `model/selection` 事件为准 |
| SDK 子进程 env（含凭证） | 每次 `startQuery()` 的临时局部变量 / SDK Query options | 单次 turn | 不写入 context 长期字段、link、snapshot、plugin record、日志；`record.options` 需脱敏/不保留原始 env |
| 模型切换 preflight | 当前 turn 的 `send()` | 单次 turn | 兼容性/凭证失败在本 turn 关闭 error；不启动 SDK query |

### 3.3 DSH → Claude SDK 映射契约

`claudeModelAdapter` 新增显式 SDK 映射（建议方法名 `buildSdkConfig(config, options)`，或等价独立 helper；不破坏现有 CLI `buildLaunchConfig` 的返回形状）：

| DSH `ResolvedModelConfig` 字段 | SDK `query` 配置 | 规则 |
|---|---|---|
| `providerId` | （诊断/投影来源，不直接作为 SDK 字段） | 用于兼容性、非敏感 binding 摘要和 DSH assistant source；`claudeModelAdapter` 校验 provider 是否支持/自定义是否 Anthropic-compatible |
| `modelId` | `options.model` | 必填非空；直接透传；不通过 CLI `args` 重复传 `--model` |
| `endpoint` | `env.ANTHROPIC_BASE_URL` | 必须通过 Anthropic Messages endpoint 规则；缺失/不兼容 fail-closed |
| `credentials.secretRef` → `resolveSecret()` | `env.ANTHROPIC_AUTH_TOKEN`、`env.ANTHROPIC_API_KEY` | **只在运行时**解析；两者均设（沿用 adapter 既有做法）；不进入日志/link/argv/绑定记录 |
| `parameters.maxTokens` | `env.CLAUDE_CODE_MAX_OUTPUT_TOKENS` | 有值时设置；`agentOptions.maxTokens` 覆盖不在 L2.2 范围（见 §3.6） |
| `parameters.contextWindow` | 不直接传 SDK | Metadata/兼容性用途，沿用 adapter `support:'metadata'` |
| `parameters.reasoningEffort` | `options.effort` 或 `options.thinking` | 目标映射见下；未知值必须兼容性失败；**是否开放 `models.effort` 取决于 P4 验证** |
| `parameters.temperature` / `topP` | 无 | 保持 `unsupported`，adapter 兼容性失败，不能静默忽略 |
| `source.configId/revision` | 非敏感 `modelBinding` 摘要 / link / 诊断 | 用于审计和配置漂移判断，不含凭证 |

**环境合并顺序（仅构造临时 env 时）：**

```
childEnv = {
  ...process.env,
  ...(allowed non-model queryOptions.env?),
  ...adapterEnv,          // ANTHROPIC_BASE_URL / token / key / maxTokens 覆盖 ambient
}
```

- SDK 的 `env` 是替换而非合并（§2.1），所以必须带 `process.env`；否则会丢失 `PATH/HOME` 等基础环境。
- Adapter model/auth keys 必须覆盖 ambient `ANTHROPIC_*` / `CLAUDE_CODE_MAX_OUTPUT_TOKENS`，确保 Session 绑定不被宿主进程环境影响。
- `queryOptions.env` 若包含模型/认证保留键（`ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_API_KEY`、`ANTHROPIC_MODEL`、`CLAUDE_CODE_MAX_OUTPUT_TOKENS` 等）视为**配置冲突**，create 显式失败（详见 §3.5），避免“谁覆盖谁”的不确定性。
- 不做全局 `process.env` 修改；每个 Session/每次 query 独立 env。

### 3.4 认证边界与脱敏

1. Driver 不调用 `fs` 读取 `~/.claude/settings.json`、`.credentials.json` 或任何 Claude 用户凭据文件；认证材料只能来自 DSH Resolver 的 `resolveSecret(secretRef)`。
2. 官方 SDK/Claude Code 仍负责实际的 endpoint 请求和认证；Driver 仅通过官方 `query({ options: { env } })` 提供子进程环境。这不改变 `settingSources: []` 的隔离边界。
3. Secret 只在：
   - `resolveClaudeModelRuntime()` 的局部变量；
   - `buildSdkConfig()` 返回的临时 env；
   - 传给 `sdk.query()` 的 options.env（SDK 子进程继承）中出现。
4. Secret 不进入：
   - `model-binding` plugin record（`assertModelBinding` 已拒绝 `apiKey/secret/token` 字段）；
   - link（只写 provider/model/effort/revision 摘要）；
   - `snapshot()` / `inspect()` / diagnostics；
   - 错误 message/details/log（对 SDK stderr/异常继续使用 `redactClaudeText`，并建议增加把已知 secret 值替换为 `[REDACTED]` 的兜底）；
   - `ClaudeSdkClient` 的长期 `record.options`：保存前对 `env` 做脱敏（只保留键名或移除），避免诊断路径意外泄漏；fake SDK 测试直接读取传给 `sdk.query()` 的 options，不受影响。
5. 兼容性失败、凭证缺失、endpoint 错误等信息可包含 provider/model/secretRef 名称和 adapter reasons，但不得包含 secret 值或完整 env dump。

### 3.5 选择、默认与切换语义

#### 3.5.1 Create

- 读取 `sessionOptions.agentOptions` 中同时存在的 `provider`/`model`（以及可选 `reasoningEffort`）作为选择来源；不完整则视为未提供，回退 DSH 当前默认。
- `resolveModelForSession({ sessionId, runtimeId, driverId, mode: 'create', selection?, currentConfig? })`：
  - 先由 Driver 预检 `resolver.resolveCurrent(selection)` → adapter compatibility → secret → SDK launch 配置；
  - 再让 `ModelBindingService` 用同一 `currentConfig` 写 `bindingMode:'created'`（避免二次解析漂移与“解析成功但写绑定失败”）；
  - 兼容性/凭证失败时，不发布 DSH Agent、不启动 SDK query、不创建 handle；若已写 pending binding 则确保失败清理不留下可见 Session。
- `createExternalAgentHandle` 成功后，通过 manager 的 additive API（建议 `flushModelBinding(agent)` 委托现有 `SessionModelBindingStore.flush`）把绑定写入 DSH Session plugin record。
- Link 增加非敏感摘要：

```js
link.extra.modelBinding = {
  providerId,
  modelId,
  ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  ...(source?.revision === undefined ? {} : { revision: source.revision }),
}
```

（`secretRef`、endpoint、env 不写入 link；实际模型配置以 Session 日志中的 binding record 为准。）

#### 3.5.2 默认模型变化

- Session 创建后，即使 DSH 当前默认模型或配置变化，已有 Session 的绑定不自动变化；下一 turn 继续使用已绑定模型（直到显式切换）。
- 这是 M2 绑定策略的直接延续，也是“Session 级隔离”的一部分。

#### 3.5.3 显式 Session 选择（`models.selection`）

- `ExternalAgentFacade` 增加**向后兼容的可选** model controller（默认仍抛 `DRIVER_CAPABILITY_UNSUPPORTED` 以保持 OpenCode/现有测试行为）：
  - Claude Driver 传入启用 flag 与初始 selection；
  - `current()`：读取当前 Session 最新 `model/selection` 事件（按 DSH `model-selection` 的 pending/lastUsed 语义），无记录时返回初始绑定 selection；
  - `select(selection)`：基本结构校验后按需 `session.append('model/selection', { provider, model, reasoningEffort? })`；与已记录选择相同时 no-op；不在这里做异步模型解析。
- `facade.model.current()` 的选择与当前 `ClaudeRuntimeContext.modelBinding` 不一致时，`ClaudeSessionRuntime.send()` 在启动 host tool/query 前执行：
  1. `resolver.resolveCurrent(selection)`；
  2. `adapters.checkCompatibility('claude-code', config)`；
  3. `resolver.resolveSecret(secretRef)`；
  4. 构建本次 SDK launch；
  5. `manager.switchSessionModel({ sessionId, runtimeId, driverId, selection, currentConfig: config, reason })` 写入 `bindingMode:'switched'`；
  6. 更新 context 的 binding、link 摘要、projection source；本 turn 使用新 model/env。
- 若 preflight/切换失败：绑定保持旧值（`switchModel` 成功前不写新记录），本 turn 以 `CLAUDE_MODEL_BINDING_FAILED` 失败，**不启动 SDK query**；不静默回退到旧模型或 SDK 默认模型。
- **进行中的 turn 不切换模型。** `model.select` 发生在活动 turn 期间时，当前 SDK query 保持原模型；selection 记录在 Session 中，下一 turn 生效。L2.2 不调用 SDK `Query.setModel()` 做 mid-turn 切换。
- `session-controller.selectModel()` 的 DSH 目录校验仍在 Driver 之前发生；Driver 的 adapter 兼容性校验在其后下一 turn preflight 发生。该两阶段行为写入验收报告与用户文档。

#### 3.5.4 Session 隔离与恢复

- 每个 `ClaudeRuntimeContext` 独立持有 `modelBinding` 与 facade model controller；SDK client/query 也按 Session 独立，不共享 env 或 model 变量。切换/失败 A 不影响 B。
- 同进程 `resume` / `createFromData(restore)` 仍走 live reattach（L1 已验收），保留原绑定/当前选择；不重新按 DSH 当前默认改写。
- 跨进程 native session restore 仍由 L2.3 负责，继续显式 `DRIVER_RESUME_FAILED`，不在 L2.2 处理绑定跨进程持久化恢复。

### 3.6 L2.2 明确不做 / 不支持

- **不实现 L2.3 跨进程恢复**；不把 binding 持久化/恢复宣称为跨进程完成。
- **不实现 `models.dynamicDirectory`**：不调用 `supportedModels()` 建立或暴露运行时模型目录，目录仍由 DSH 提供；保持 `false`。
- **不实现 mid-turn `setModel`**：选择只对下一 turn 生效；不承诺活动 turn 内切换。
- **不实现 `agentOptions.maxTokens` per-session 覆盖**：L2.2 只映射 DSH 绑定中的 `parameters.maxTokens`；若 host 显式传入冲突的 `agentOptions.maxTokens`，需在契约中明确拒绝或另行评估（实现前在 P1 测试中固定行为；不静默忽略）。
- **不改变** L2.1 Host Tool Bridge、ApprovalService、Question/Image/File、原生 hooks/MCP/plugins、steer/inject、`permissions.userQuestions`；`compatLevel` 仍为 L1。
- **不读取 Claude 用户设置/凭据文件**；不把 DSH 凭证存入 repo、link、日志或测试快照。

### 3.7 配置冲突处理

| 冲突场景 | 建议行为 |
|---|---|
| `sessionOptions.agentOptions` provider/model 与 DSH 默认不同 | 以 host 显式 `agentOptions` selection 为准，经 resolver 解析；解析/兼容失败则 create 失败 |
| `agentOptions` 只给 provider 或只给 model | 视为不完整 selection：不属于有效显式选择；按未提供处理或显式报错（实现时统一并测试，不静默拼默认值） |
| Driver 配置 `claude.model` 或 `queryOptions.model/effort/thinking` 与 DSH 绑定并存 | **显式拒绝**（`CLAUDE_MODEL_BINDING_FAILED` / conflict details），不允许 driver 级覆盖悄悄盖过 DSH 绑定；移除 L1 的隐式透传依赖 |
| `queryOptions.env` 含模型/认证保留键 | 显式拒绝，避免与 adapter 注入 env 冲突；其他非保留 env 可保留 |
| DSH 默认模型变化（已有 Session） | 不切换已有绑定；继续使用绑定模型 |
| 显式选择与当前绑定相同 | `model.select` no-op；不写新 binding，不重复解析 |
| 显式选择在 DSH 目录有效但 Claude adapter 不兼容 | `model.select` 先记录；下一 turn preflight 失败，绑定保持旧值，不启动 query |
| DSH 模型配置/服务不可用 | create/switch/turn 明确 `CLAUDE_MODEL_BINDING_FAILED`，不退回 SDK 默认模型/本机认证 |

---

## 4. 代码模块与接口建议

### 4.1 新增/修改模块（实施阶段）

| 文件 | 责任 |
|---|---|
| `src/drivers/claude/model-binding.mjs`（新） | selection 规范化；`resolveClaudeModelRuntime()` 预检（resolver → adapter → secret → SDK launch → binding 持久化调用）；无密钥泄露的摘要构造 |
| `src/management/model-adapters.mjs` | Claude adapter 增加 SDK 映射（`buildSdkConfig` 或等价）：`model/effort/thinking/env`；effort 支持与未知值 fail-closed；保持现有 `buildLaunchConfig` CLI 兼容 |
| `src/drivers/claude/driver.mjs` | create 阶段 resolve/bind/preflight；context 保存非敏感 binding；link 摘要；暴露 facade model controller；错误映射；冲突配置检查 |
| `src/drivers/claude/sdk-client.mjs` | per-turn `model/effort/thinking/env` 选项传递；`record.options` 脱敏（移除/隐藏原始 env）；保留既有 API 兼容 |
| `src/drivers/claude/session.mjs` | turn 前 binding 检查/切换；使用 per-turn launch；失败 turn 语义；snapshot 模型摘要（无 secret） |
| `src/drivers/claude/capabilities.mjs` | 仅在 P4 验收后更新 `models.selection` / 条件性 `models.effort`；`dynamicDirectory:false`；`compatLevel` 保持 L1 |
| `src/drivers/claude/errors.mjs` | 新增 `CLAUDE_MODEL_BINDING_FAILED`（以及必要的 safe details 规范） |
| `src/runtime/external-agent-facade.mjs` + `src/runtime/external-agent-handle`（若有） | 可选 model controller 注入/默认行为不变；支持 `model.select` 的 `model/selection` 事件记录与 `current()` 读取；OpenCode/Native 不启用 |
| `src/management/manager.mjs`（可选 additive） | `flushModelBinding(agent)`，委托 `SessionModelBindingStore.flush`；不改既有模型策略 |
| `test-support/claude.mjs` / 测试 setup | 为 Claude 测试 host 提供 fake DSH model services（agentDefaultModel/settings/credentials/configurable provider）与 secret 断言 helper；不触碰真实凭证文件 |

### 4.2 关键错误契约

新增稳定错误码：

```js
CLAUDE_MODEL_BINDING_FAILED
```

建议 details（只含非敏感字段）：

```js
{
  stage: 'create' | 'selection' | 'switch' | 'turn',
  causeCode: 'MODEL_CONFIG_UNAVAILABLE' | 'MODEL_INCOMPATIBLE' | 'MODEL_SECRET_UNAVAILABLE' | 'MODEL_BINDING_MISSING' | ...,
  providerId?: string,
  modelId?: string,
  // compatibility reasons 可按需带，但必须已脱敏
}
```

- 管理层的 `RuntimeManagementError` 由 Driver 捕获并包装为 `CLAUDE_MODEL_BINDING_FAILED`（`cause` 保留），避免把管理面错误码直接当 Driver 错误码；message 经 `redactClaudeText`。
- create 失败走现有 cleanup 路径（dispose handle/sdk context/data），不留下 live Agent、pending query 或待 flush 的可恢复 Session。
- turn 切换失败走 `send()` 的既有错误路径：关闭 DSH turn，原因 `{kind:'error', ...}`，不产生 SDK `system/init` 或 assistant 输出。

---

## 5. 测试与验收计划（L2.2 专项）

> 所有自动化优先使用 fake SDK + **真实 DSH 0.3.0-rc.5 Host / AgentRegistry / SessionStore / 真实 bind store / 真实 Model Resolver + Management API**；不读取本机真实 Claude 凭证；不产生付费调用。真实官方 SDK 验证单独在 P4 报告。

| ID | 场景 | 关键断言 |
|---|---|---|
| MB01 | create 默认绑定 | DSH 默认 selection → binding `created`；plugin record 持久化；link 摘要含 provider/model/effort/revision，不含 secretRef/endpoint/env |
| MB02 | 显式 `agentOptions` selection | 覆盖 DSH 默认并经 resolver 解析；不完整 selection 行为固定；成功绑定 source 正确 |
| MB03 | 已有 Session 默认变化 | DSH 默认切换到另一模型后，已有 Session 下一 turn 仍用原绑定；新 Session 用新默认 |
| MB04 | SDK 映射 | fake SDK 收到 `options.model`、`env`（含 endpoint/auth/maxTokens 且合并了 `process.env` 基础变量如 PATH）、effort/thinking（若支持）；无重复 `--model` 参数 |
| MB05 | 配置冲突 | `claude.model`、`queryOptions.model/effort/thinking`、保留 env 键与 DSH 绑定冲突时 create 明确失败；无 SDK query/Agent 发布 |
| MB06 | 配置不可用/不兼容 | resolver 无服务/元数据缺失、endpoint 非 Anthropic、未支持参数、provider 不支持、凭证未配置 → create 失败（`CLAUDE_MODEL_BINDING_FAILED`），cleanup 完整 |
| MB07 | 凭证缺失/不可解析 | `credentialStatus` 与 `resolveSecret` 不一致时 fail-closed；不写新绑定（或按固定行为回滚），不启动 query |
| MB08 | Secret 隔离 | secret 不出现在 plugin record、link、snapshot、错误消息、日志、`record.options`；只在传给 fake SDK 的临时 options.env 中出现 |
| MB09 | Session 选择 | `agent.model.select()` 追加 `model/selection`；`current()` 正确；与当前 selection 相同则 no-op |
| MB10 | 下一 turn 切换 | 选择新模型后下一 turn preflight 写 `switched` binding，SDK 用新 model/env；projection/link 更新；旧 turn 不受影响 |
| MB11 | 活动 turn 选择 | turn 进行中 select：当前 SDK query 仍用旧模型，下一 turn 用新模型；不调用 mid-turn `setModel` |
| MB12 | 不可用/不兼容选择 | select 记录事件；下一 turn 在 SDK query 前失败；旧 binding 保持；切回原模型后可继续；不静默回退 |
| MB13 | Session 隔离 | 两个 Session 不同 binding/model/env；切换/失败/销毁 A 不影响 B；不同时修改全局 env |
| MB14 | 同进程 reattach / 跨进程边界 | reattach 保留绑定与当前选择；不按 DSH 当前默认改写；跨进程 restore 仍 `DRIVER_RESUME_FAILED`（L2.3 边界） |
| MB15 | effort（条件） | `low/medium/high/xhigh/max → options.effort`；`off → thinking.disabled`（若采用）；未知 effort 在绑定/适配器检查失败；能力 gate 与实现一致 |
| MB16 | 与 L2.1 回归组合 | Host Tool、Approval、interrupt/cancel/dispose、多 Session、H01–H21 专项仍通过；模型切换不影响审批/工具生命周期 |
| MB17 | 真实官方 SDK 验证（P4） | 官方 SDK 0.3.358 真实子进程通过本地 Anthropic-compatible mock endpoint 验证 model/env/effort 实际到达请求；若另获批准，可选一次真实付费 smoke（不擅自重复） |
| MB18 | 能力/文档/全量回归 | capabilities 如实；manifest `compatLevel` 仍 L1；全量 `node --test` 通过，文档同步 |

**能力门禁：**

- P1–P3 完成前：`models.selection` / `models.effort` 保持 `false`，不提前宣称。
- `models.selection` 只有在 MB09–MB13 通过（含真实 DSH facade/session 集成）后才可设 `true`。
- `models.effort` 只有在 MB15 与 P4 真实 SDK 验证完成后才可设 `true`；否则保持 `false`，并确保带 effort 的选择/绑定在兼容性检查中 fail-closed，而不是静默忽略。
- `models.dynamicDirectory` 始终 `false`；`compatLevel` 始终 L1（userQuestions false）；`tools.hostBridge` 等 L2.1 能力不变。

---

## 6. 分阶段实施计划（待批准后执行）

| 阶段 | 范围 | 退出条件/提交 |
|---|---|---|
| **P1** | 模型绑定核心 + create 接线 + adapter SDK 映射 + secret 注入/脱敏 + binding flush/link；测试 harness fake DSH model services | MB01–MB08 通过；L1/L2.1 回归不退化；独立 commit（能力仍 false） |
| **P2** | ExternalAgentFacade 可选 model controller + Claude selection/每-turn 切换/preflight/失败语义 + 隔离；测试 | MB09–MB14 通过；L1/L2.1 回归；独立 commit（能力仍 false） |
| **P3** | effort 映射/未知值 fail-closed + 边界补测/脱敏强化 + 全量回归 | MB15–MB16、MB18 自动化通过；独立 commit（能力待 P4） |
| **P4** | 真实官方 SDK 验证（优先本地 mock endpoint，零付费；如需付费真实 smoke 必须另行人工批准且只做一次）+ 能力声明更新 | MB17 通过；`capabilities` 按验证结果更新；真实证据脱敏存档（logs 不入库）；独立 commit |
| **P5** | 最终验收测试补齐、验收报告/README/架构/计划/路线图同步、工作区 clean、独立 commit | 全套 L2.2 专项/全量/回归通过；H/M 矩阵报告；不 push，等待人工最终验收 |

**范围控制：** P1–P5 均不触碰 M4-L2.3 跨进程恢复；不修改 OpenCode/Native Driver；不改变 L2.1 已验收的 Host Tool/Approval/取消路径（仅 additive 接口）；每个阶段独立 commit，不把后续阶段混入。

---

## 7. 风险、限制与待确认决策

### 7.1 已识别风险

| 风险 | 缓解 |
|---|---|
| SDK `env` 整体替换导致子进程缺少 PATH/HOME | 明确 `{...process.env, ...adapterEnv}`；测试断言合并结果；P4 真实 SDK 验证 |
| 凭证通过 SDK options/诊断泄漏 | 仅临时 env；record.options 脱敏；link/record/snapshot 白名单；测试扫描 secret |
| DSH `model.select` 同步而兼容性校验异步 | 采用“同步记录 + 下一 turn preflight”语义，测试不兼容切换的显式失败；文档明确 |
| DSH 默认模型变化错误切换已有 Session | 仅 create 时绑定；默认变化不从 manager 重新解析已有 binding；测试 MB03 |
| 切换过程中 DSH 配置在 preflight 与写绑定间变化 | 使用 `currentConfig` 让 resolver 快照与绑定写入同一份配置；必要时比较 revision，不匹配则 fail-closed |
| `agentOptions` live getter 被重复读取导致不一致 | create 时一次性读取并冻结 selection；facade 使用绑定 selection 作为初始值 |
| 已有 L1 测试未提供 DSH 模型服务 | 测试 harness 增加 fake model services/secret；不保留“无配置静默回退 SDK 默认”的旧断言 |
| effort 映射与 endpoint 实际支持不一致 | 不在未验证时声称 `models.effort`；定义明确支持集合和 unknown fail-closed；P4 真实 SDK 验证后再打开 |
| 付费调用 | P4 默认本地 mock；任何真实付费 smoke 必须预先人工批准、单次、最小化，证据脱敏且 logs 不入库 |
| 持久化 | create 绑定在 Agent live 后 flush；失败清理；跨进程恢复仍由 L2.3 处理，不混入本轮 |

### 7.2 需要人工确认的决策（建议默认值）

1. **DSH 绑定为唯一模型来源，取消 L1 的 SDK 默认/本机认证静默回退**（建议接受）。
   - 影响：没有可用 DSH 模型配置（或配置仅依赖 DSH 原生登录且无 secretRef）的机器，Claude Session create 会显式失败；需在 DSH 配置 Anthropic-compatible endpoint 与 credential ref。
2. **`models.selection: true` 采用“同步记录选择、下一 turn preflight 校验/生效”语义**（建议接受）。
   - 影响：选择不兼容模型时，DSH `selectModel` 可能先成功记录，下一 turn 才显式失败；不在 `select()` 调用内报 adapter 错误。
3. **`models.effort` 作为条件目标**：实现映射并完成 P4 真实 SDK 验证后设为 `true`，否则保持 `false`；建议 P4 先以本地 Anthropic-compatible mock endpoint 验证（零付费），如需一次真实付费 smoke 将另行请求批准。
4. **Driver 级 `model/effort/thinking` 覆盖视为配置冲突并拒绝**（建议接受），不再保留 L1 的透传路径。
5. **`agentOptions.maxTokens` 不纳入 L2.2**：建议在 P1 固定为“不支持/显式拒绝”而不是静默忽略；如要求支持，需扩大契约（另议）。

### 7.3 人工批准后的第一项可执行任务（P1）

- 新增 `src/drivers/claude/model-binding.mjs` 与 `CLAUDE_MODEL_BINDING_FAILED`；
- 扩展 Claude adapter 的 SDK 映射与预检契约（不改变现有 CLI 映射测试）；
- `driver.mjs` 接入 create 绑定/flush/link；`sdk-client.mjs` 支持 per-turn model/env 并脱敏 `record.options`；
- 测试 harness 增加 fake DSH model services；先落 MB01–MB08，确认全量回归后提交 P1 独立 commit。

---

## 8. 结论

M4-L2.2 的边界应严格限定为 **DSH Session Model Binding → Claude Adapter SDK 映射 → 官方 SDK 子进程 env/model → Session 级选择与隔离**。它补齐的是 C09 的模型来源、认证边界、配置错误、默认/切换与隔离，不触及 L2.3 跨进程恢复，也不扩大已验收的 L2.1 工具桥范围。待 §7.2 决策确认后，从 P1 开始实现。
