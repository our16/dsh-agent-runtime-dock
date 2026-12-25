# M4-L2.2 P1 · Claude Session Create Model Binding 实施报告

> **状态：P1 已实施，待 P1 验收；P2–P5 尚未开始。** 本阶段只实现设计契约中的 P1（Session create 模型绑定、SDK 模型映射、Secret 注入与脱敏）；未实现模型切换、未开放 `models.selection` / `models.effort`、未修改 L2.1 Host Tool Bridge 行为、未修改 OpenCode / Native Driver 生产实现、未执行真实付费模型调用、未 push。
> 日期：2026-12-25。基线：`main` @ `39bbafc`（L2.2 设计已批准；L2.1 已验收推送 `3d88790`；L1 发布分支保持 `release/m4-l1-claude-driver` @ `a1fc063` 不变）。
> 设计依据：[`m4-l2-model-binding-design.md`](./m4-l2-model-binding-design.md)（五项决策已确认）。

## 1. 实施范围与结果

| P1 要求 | 状态 | 实现/证据 |
|---|---|---|
| 1. Session create 调用 `AgentRuntimeManager.resolveModelForSession` | PASS | `src/drivers/claude/model-binding.mjs` `preflightClaudeModelBinding()`；`driver.mjs createForSession()` |
| 2. 解析 DSH 模型配置并生成版本化绑定快照 | PASS | Resolver 产出 `ResolvedModelConfig`；`ModelBindingService` 写入 `version:1` 的 `bindingMode:'created'` 绑定（`plugin:agent-runtime-dock/model-binding`） |
| 3. 写入 `plugin:agent-runtime-dock/model-binding` | PASS | `SessionModelBindingStore.flush()` 在 live Agent 上调用 `appendPluginRecord`；MB01 断言 Session events 中恰有 1 条 `version:1` 记录 |
| 4. Create 完成后正确 flush 到 live Session | PASS | `createExternalAgentHandle` 成功后调用 `manager.flushModelBinding(handle.agent)`；flush 失败清理 handle 并丢弃 pending（MB06） |
| 5. `modelId → SDK options.model` | PASS | `claudeModelAdapter.buildSdkConfig()` + `ClaudeSdkClient.startQuery({ model })`；MB01/MB02 断言 fake SDK 收到 `options.model` |
| 6. endpoint、凭证、maxTokens 映射子进程 env | PASS | `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_API_KEY`、`CLAUDE_CODE_MAX_OUTPUT_TOKENS`；MB01 断言 |
| 7. SDK env 合并 `process.env`（保留 PATH/HOME 等） | PASS | `buildClaudeChildEnv({ baseEnv, extraEnv, adapterEnv })`；MB00 单测 + MB01 集成断言 `PATH/Path` 与基础环境 marker 保留 |
| 8. 凭证只经 DSH `resolveSecret` 获取 | PASS | `resolveCredential()` 只调用 `manager.resolver.resolveSecret(secretRef)`；不读取 Claude 用户设置/凭据文件 |
| 9. SDK options、日志、snapshot、异常、持久化数据脱敏 | PASS | `record.options.env` 只保留键名并置 `[REDACTED]`；stderr/启动异常精确替换 secret；link/snapshot 仅含非敏感 `modelBinding` 摘要；MB01/MB08 断言 |
| 10. 配置不可用/适配器不兼容/凭证缺失显式失败 | PASS | 统一 `CLAUDE_MODEL_BINDING_FAILED`，`details.causeCode` 区分 `MODEL_CONFIG_UNAVAILABLE` / `MODEL_INCOMPATIBLE` / `MODEL_SECRET_UNAVAILABLE`；MB03/MB04 |
| 11. 无绑定不得静默回退 SDK 默认模型/本机认证 | PASS | create preflight 失败即拒绝，不创建 SDK query/Agent；MB03（无 DSH 模型服务）断言 `sdk.calls === 0`、无 Agent、无 binding |
| 12. `agentOptions.maxTokens` 与冲突配置显式拒绝 | PASS | `assertClaudeModelConfigInputs()` 拒绝 `agentOptions.maxTokens`、driver `model`、`queryOptions.model/effort/thinking` 与保留 env 键；MB00 + MB05 |
| 不提前实现 P2 模型切换 | PASS | 未修改 `ExternalAgentFacade` 生产实现；`agent.model.select()` 仍抛 `DRIVER_CAPABILITY_UNSUPPORTED` |
| 不开放 `models.selection` / `models.effort` | PASS | `capabilities.mjs` 未修改：`selection:false`、`dynamicDirectory:false`、`effort:false`；`compatLevel` 仍为 L1 |
| 不修改 L2.1 Host Tool Bridge 行为 | PASS | Host Tool 相关生产文件未修改；L2.1 专项 61/61 仍通过 |
| 不修改 OpenCode / Native Driver 生产实现 | PASS | 生产文件未修改；新增 `ExternalAgentFacade` 默认行为回归断言，OpenCode/Native/facade 专项 46/46 通过 |
| 不执行真实付费模型调用 | PASS | P1 全程 fake SDK + 真实 DSH Host 测试；无真实模型请求 |
| 不 push | PASS | P1 commits 仅在本地 `main` |

## 2. 关键实现说明

### 2.1 Create 事务顺序

`preflightClaudeModelBinding()` 严格按以下顺序执行，所有可能失败的步骤都在绑定提交之前：

1. `resolver.resolveCurrent(selection?)` 解析 DSH 模型配置（`selection` 来自 DSH host 传入的 `agentOptions.provider/model`；未提供时读取 DSH 默认 selection）。
2. `adapters.checkCompatibility('claude-code', config)`：provider/endpoint/credential/参数兼容性检查。
3. `resolver.resolveSecret(secretRef)`：解析凭证；缺失/不可解析时立即失败。
4. `adapters.buildSdkConfig('claude-code', config, { secretValue })` + `buildClaudeChildEnv()`：构造并校验本次 SDK launch 配置（不持久化）。
5. `manager.resolveModelForSession({ ..., mode:'create', currentConfig: config })`：提交 `version:1`、`bindingMode:'created'` 绑定。
6. 仅在 preflight 成功后创建 SDK client、DSH handle；handle live 后 `manager.flushModelBinding(handle.agent)` 写入 plugin record。

失败清理：

- Preflight 失败时清理可能存在的 pending binding（`manager.discardModelBinding(sessionId)`），不会发布 Agent 或启动 query。
- SDK `start()` / DSH handle 创建失败时释放已创建资源并丢弃 pending binding。
- flush 持久化失败时包装为 `CLAUDE_MODEL_BINDING_FAILED`（`causeCode:'MODEL_BINDING_PERSIST_FAILED'`），dispose handle 并丢弃 pending；不会留下“内存有绑定、Session 无记录”的状态。
- `SessionModelBindingStore.write()` 改为 **先持久化、后更新内存 pending**；append 失败不会把新绑定提前放入内存（MB09）。新增 `discard()` 只清理未 flush 的 pending。

### 2.2 凭证生命周期

- Create preflight 解析一次以验证凭证可用；不保留 secret/env。
- 每个 DSH turn 在 `ClaudeSessionRuntime.send()` 即将启动 query 前调用 `ctx.createModelLaunch()`，重新从冻结的 binding config 检查兼容性并解析 secret，构建本次临时 child env；凭证之后随 query 结束释放。
- 如果凭证在 create 后变为不可用，下一 turn 在 SDK query 之前以 `CLAUDE_MODEL_BINDING_FAILED` / `MODEL_SECRET_UNAVAILABLE` 失败（MB07），旧绑定保持；恢复凭证后下一 turn 正常执行。
- Driver 不读取 `~/.claude/settings.json` 或 `.credentials.json`，不修改全局 `process.env`。

### 2.3 SDK 映射与脱敏

- `claudeModelAdapter.buildSdkConfig()` 为新增的 SDK 显式映射入口（保留现有 CLI `buildLaunchConfig` 行为）：
  - `model: config.modelId`
  - `env`: endpoint、双认证 env（`ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY`）、可选 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`
  - `reasoningEffort` 仍为 `unsupported`（P1 未开放 `models.effort`；带 effort 的绑定会在兼容性检查失败）
- SDK child env = `{ ...process.env, ...nonReservedQueryOptionsEnv, ...adapterEnv }`。`adapterEnv` 覆盖 ambient endpoint/auth/maxTokens；`PATH` / `HOME` 等基础变量由 `process.env` 保留。
- `ClaudeSdkClient.startQuery()`：
  - 传给 SDK 的真实 options 保持完整 env；
  - 诊断用 `record.options` 将 `env` 每个值替换为 `[REDACTED]`（键名保留）；
  - `stderrLog` / `onStderr` 对 regex 形态和已知 auth secret 精确脱敏；
  - `query()` 同步抛错包装为 `CLAUDE_START_FAILED`，message/cause 均精确脱敏；session 异步异常/中断错误也使用脱敏器。
- link、runtime snapshot、`model-binding` 记录只含非敏感摘要（providerId/modelId/revision 等）与 `secretRef` 名称；不含 secret 值、完整 env、endpoint 之外无额外凭据。

### 2.4 配置冲突策略

显式拒绝（`CLAUDE_MODEL_BINDING_FAILED` / `causeCode:'MODEL_CONFIG_CONFLICT'`）：

- `agentOptions.maxTokens`（maxTokens 只能来自 DSH 模型配置）
- driver 配置 `model`
- `queryOptions.model` / `queryOptions.effort` / `queryOptions.thinking`
- `queryOptions.env` 中任何 `ANTHROPIC_*` 或 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`、云/认证模式变量

不完整 selection（只给 provider 或只给 model）显式 `MODEL_SELECTION_INVALID`；非保留 `queryOptions`（如 `tools`、`maxTurns`、自定义 env）继续透传。无模型服务/配置可用时不再回退 SDK 默认或本机认证。

## 3. 测试结果

### 3.1 P1 专项测试（`test/drivers/claude-model-binding.test.mjs`）

**11/11 PASS**（0 fail / 0 skipped / 0 cancelled）：

| 用例 | 结果 |
|---|---|
| MB00 env builder：保留 PATH/HOME、extra env、adapter 覆盖 ambient/auth | PASS |
| MB00 config conflict validation：driver/queryOptions/env/maxTokens 冲突、非法 selection | PASS |
| MB01 create 绑定 DSH 模型、SDK model/env 映射、flush versioned binding、secret 不进入持久化/link/snapshot/log | PASS |
| MB02 显式 `agentOptions` selection 覆盖 DSH 默认 | PASS |
| MB03 无 DSH 模型配置：fail-closed，不回退，不启动 SDK query | PASS |
| MB04 凭证缺失/不可解析、非 Anthropic endpoint、未支持 effort：fail-closed | PASS |
| MB05 集成冲突：`agentOptions.maxTokens`、`queryOptions.env` 保留键、driver `model` 显式拒绝 | PASS |
| MB06 SDK start 失败与持久化 flush 失败：资源清理 + pending binding 丢弃 | PASS |
| MB07 凭证每 turn 解析；create 后凭证失效在 SDK query 前失败且绑定保留，恢复后成功 | PASS |
| MB09 binding store write 持久化失败不覆盖内存 pending（无内存领先持久化） | PASS |
| MB08 SDK 诊断 options/stderr/异常精确脱敏；真实 child env 仍含凭证 | PASS |

### 3.2 回归结果

| 范围 | 结果 |
|---|---|
| Claude 测试合计（L1 24 + L2.1 61 + P1 11） | **96/96 PASS**（0 fail / 0 skipped / 0 cancelled） |
| OpenCode + ExternalAgentFacade + Native L1 回归专项 | **46/46 PASS** |
| 全量 `node --test`（`dsh-agent-runtime-dock`） | **245/245 PASS**（0 fail / 0 skipped / 0 cancelled，约 40.8s） |

说明：

- 现有 Claude 测试 harness 增加真实 DSH fake model services（m1-ping 测试 provider、settings、credentials、model 默认 selection），仅为测试提供隔离凭证；不读取真实 Claude 凭证。L1 测试中旧的“无 model/env 透传”断言已按 M4-L2.2 P1 契约更新为绑定后的 model/env 断言。
- `test/drivers/external-agent-facade.test.mjs` 增加 P1 回归：未接入 model controller 的 Driver 仍保持 `model.current()` 来自 `agentOptions`、`model.select()` 抛 `DriverCapabilityUnsupportedError`；`ExternalAgentFacade` 生产实现未修改。
- OpenCode / Native Driver 生产文件均未修改；全量测试通过。

## 4. 变更文件

### 生产代码（commit `ea501db`）

- `dsh-agent-runtime-dock/src/drivers/claude/model-binding.mjs`（新增）：selection/config 冲突校验、child env 构建、DSH resolver/adapter/secret preflight、turn launch、binding summary
- `dsh-agent-runtime-dock/src/drivers/claude/driver.mjs`：create 绑定/预检/flush/清理、link 与 context 摘要、per-turn launch
- `dsh-agent-runtime-dock/src/drivers/claude/session.mjs`：turn 前模型 launch、失败边界、snapshot modelBinding、脱敏
- `dsh-agent-runtime-dock/src/drivers/claude/sdk-client.mjs`：per-turn model/env、诊断 options/env 脱敏、stderr/异常精确脱敏
- `dsh-agent-runtime-dock/src/drivers/claude/errors.mjs`：`CLAUDE_MODEL_BINDING_FAILED`、exact-secret 脱敏、sanitized cause
- `dsh-agent-runtime-dock/src/management/model-adapters.mjs`：Claude adapter `buildSdkConfig()` + registry additive 方法
- `dsh-agent-runtime-dock/src/management/manager.mjs`：additive `flushModelBinding(agent)` / `discardModelBinding(sessionId)`
- `dsh-agent-runtime-dock/src/management/session-model-binding-store.mjs`：write 持久化顺序、`discard()`

### 测试（commit `9d5d17c`）

- `dsh-agent-runtime-dock/test/drivers/claude-model-binding.test.mjs`（新增，11 用例）
- `dsh-agent-runtime-dock/test-support/claude.mjs`（fake DSH model services helper 与测试常量）
- 现有 Claude 测试 setup 接入 fake model services 并更新 P1 后 model/env 断言
- `dsh-agent-runtime-dock/test/drivers/external-agent-facade.test.mjs`（默认 model 行为回归断言）

### 文档（本报告提交）

- `docs/m4/m4-l2-model-binding-p1-report.md`（本文件）
- `docs/m4/README.md`、`docs/m4/m4-claude-driver-implementation-plan.md`、`docs/m4/m4-l2-model-binding-design.md`、`docs/m2/model-adapters.md`

## 5. 能力与边界（P1 结束时）

```js
capabilities.tools = {
  hostBridge: 'full',
  nativeTools: true,
  parallelCalls: false,
  additionalContexts: false,
}
capabilities.models = {
  selection: false,
  dynamicDirectory: false,
  effort: false,
}
manifest.compatLevel = 'L1'
```

- P1 **不声明** `models.selection` 或 `models.effort`；不开放 `agent.model.select()`；不做 mid-turn 模型切换；`agent.model.select` 仍显式不支持。
- P1 的 create 绑定路径**已移除了无配置时回退 SDK 默认模型/本机认证的行为**；后续 P2 才处理显式 Session 选择与下一 turn preflight/switch。
- 跨进程 native session restore 仍属 M4-L2.3，未开始；P1 只确保绑定快照为 `version:1` 且经 `assertModelBinding` 可识别版本。
- 未执行真实模型调用 / 付费 smoke；未修改 L2.1 Host Tool Bridge / Approval / 取消行为；未 push。

## 6. 提交记录（本地，未 push）

- `ea501db feat(claude): implement M4-L2.2 P1 session model binding`
- `9d5d17c test(claude): cover M4-L2.2 P1 model binding, secret isolation and regressions`
- 本报告与文档同步：`docs(m4): add L2.2 P1 implementation report and sync status`（当前文档提交）

## 7. P1 验收等待项 / 未进入 P2

- 等待人工按契约与测试证据逐项验收 P1。
- P2 计划（待单独批准）：`ExternalAgentFacade` 可选 model controller、`agent.model.select` 同步记录 `model/selection`、下一 turn preflight/switch、失败保持旧绑定、Session 隔离与活动 turn 不切换。
- P3（effort 条件映射）、P4（真实 SDK 验证/能力声明）、P5（验收报告）均未开始；P1 完成后停止，不自动进入 P2。
