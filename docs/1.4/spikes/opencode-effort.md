# OpenCode `reasoningEffort` / `variant` Spike（O6，Phase 0）

> 状态：**GO（有条件）** — 2026-12-26；隔离本地 mock LLM + 嵌入式 `@opencode/sdk@2.6.7` 实测 15/15 通过。
> 证据脚本：[o6-effort-spike.mjs](../../../dsh-agent-runtime-dock/experiments/1.4/o6-effort-spike.mjs)；原始结果：[o6-effort-spike.json](../../../dsh-agent-runtime-dock/experiments/1.4/results/o6-effort-spike.json)。
> 未调用任何真实 Provider，未读写生产 DSH 数据；所有临时目录创建于 `os.tmpdir()/dsh-o6-spike-*` 并在结束时清理。

## 1. 结论

1. OpenCode 2.6.7 的模型配置支持显式 `variants: [{ id, headers?, body?, settings? }]`（`@opencode/schema/dist/config/provider.js:100`，类型见 `@opencode/protocol/dist/groups/model.d.ts:175`）。
2. 显式 variant 可把 DSH `reasoningEffort` 映射到 Provider 请求：
   - `openai-compatible`：`settings: { reasoningEffort: 'high' }` → 请求体 `reasoning_effort: 'high'`；
   - `anthropic-compatible`：`settings: { effort: 'high' }` → 请求体 `output_config.effort: 'high'`（无需额外 `thinking` 字段；实测加 `thinking:{type:'adaptive'}` 也会原样进入请求体）。
   - 也可用原始 `body` 覆盖，例如 `{ id:'high', body:{ reasoning_effort:'high' } }` 实测同样生效；但 `settings` 是协议感知的，推荐优先使用。
3. `sessions.switchModel({ sessionID, model: { providerID, id, variant } })` 与 `sessions.create({ model: { providerID, id, variant } })` 均实测生效；`high`（创建）、`max`（切换）、`low`（切换）分别产生 `reasoning_effort` / `output_config.effort` 对应值。`prompt` 入参**不接受** model/variant：`SessionPromptInput` 只有 `sessionID/text/files/agents/skills/metadata/delivery/resume`，variant 只能通过创建会话或 `switchModel` 设置。
4. **切换/恢复语义的坑（必须处理）**：
   - `switchModel` 本身**不校验** variant 是否存在；传入未声明值 `ultra` 会成功写入 Session（`session.model.variant === 'ultra'`），直到下一次 prompt 才失败：`session.execution.failed`、`error.type='provider.no-route'`、`Variant unavailable for <provider>/<model>: ultra`，且不会向上游发请求。因此“不支持值 fail-closed”必须由适配器/Driver 在切换前校验，不能只依赖 OpenCode。
   - variant 会持久化在 OpenCode SQLite 的 Session 记录中：关闭并重新打开同一 DB 后 `session.model.variant` 仍为 `max`，下一次 prompt 仍发送 `reasoning_effort: 'max'`。
   - **但** `switchModel({ providerID, id })`（不带 variant）会把 Session 的 variant 重置为 `default`，之后的请求不再带 `reasoning_effort`。当前恢复路径恰好这样调用，必须补上 variant，否则恢复后 effort 丢失。
5. `capabilities.reasoning: { supported: true, effort: ['low','high','max'] }` 的自动 variant 生成也实测可用（自动生成的 `high` variant 发送 `reasoning_effort: 'high'`）；但显式 `variants` 可精确控制 allowlist 与协议字段，推荐显式声明。

## 2. 请求体证据（本地 mock server 抓取）

| 场景 | 配置/调用 | mock 收到的关键字段 | 结果 |
|---|---|---|---|
| openai-compatible 创建 `variant:'high'` | model variants `high → settings.reasoningEffort='high'` | `model:'deepseek-v4.1-flash'`, `reasoning_effort:'high'` | `session.execution.succeeded` |
| openai-compatible `switchModel(variant:'max')` | 同上，variants 含 `max` | `reasoning_effort:'max'` | succeeded |
| openai-compatible `switchModel(variant:'low')` | 同上，variants 含 `low` | `reasoning_effort:'low'` | succeeded |
| openai-compatible 原始 body 覆盖 | variant `high → body:{reasoning_effort:'high'}` | `reasoning_effort:'high'` | succeeded |
| openai-compatible 未选 variant | 创建时不带 variant | 无 `reasoning_effort` 字段 | succeeded |
| openai-compatible 自动 variants | `capabilities.reasoning:{supported:true,effort:['low','high','max']}` | `reasoning_effort:'high'` | succeeded |
| openai-compatible 非法 variant `ultra` | `switchModel` 成功，prompt 时解析 | 无上游请求；`provider.no-route` / `Variant unavailable ... ultra` | `session.execution.failed` |
| anthropic-compatible 创建 `high` | variant `high → settings:{effort:'high'}` | `model`, `output_config:{effort:'high'}`（无 `thinking`） | succeeded |
| anthropic-compatible `switchModel('max')` | variant `max → settings:{effort:'max'}` | `output_config:{effort:'max'}` | succeeded |
| 重开同一 SQLite DB | 不调用 switchModel | Session 仍是 `variant:'max'`，请求 `reasoning_effort:'max'` | succeeded |
| 重开后 `switchModel` 不带 variant | `model:{providerID,id}` | Session 变为 `variant:'default'`，请求无 `reasoning_effort` | succeeded |

当前代码基线（阻塞根因）：`src/management/model-adapters.mjs:336` 把 `reasoningEffort` 标为 `{ support:'unsupported' }`，`ensureConfig` 的 modelEntry 只写 `name/limit`（同文件 348-356），所以 DSH 默认 `opencode-go/deepseek-v4.1-flash@high` 在 `checkBase` 的 `parameters` 检查即失败（`unsupported model parameters: reasoningEffort`），`models.effort:false`（`src/drivers/opencode/capabilities.mjs:62`）。修好 endpoint 仍会被此检查拒绝。

## 3. 精确实现方案（供 model-adapters / driver / capabilities owner）

### 3.1 `OpenCodeModelAdapter.ensureConfig`（`src/management/model-adapters.mjs`）

建议新增常量（仅纳入已实测值；其余一律 fail-closed）：

```js
const OPENCODE_REASONING_VARIANTS = Object.freeze(['low', 'high', 'max'])
```

在 `ensureConfig` 生成 `modelEntry` 前，按 endpoint 判定 `packageName` 后写入：

```js
const effort = config.parameters?.reasoningEffort
const anthropic = packageName === '@opencode/ai/providers/anthropic-compatible'
const variants = OPENCODE_REASONING_VARIANTS.map((id) => ({
  id,
  settings: anthropic ? { effort: id } : { reasoningEffort: id },
}))
const modelEntry = {
  name: config.metadata?.modelName ?? config.modelId,
  // limit 保持现状
  ...(effort === undefined ? {} : { variants }),
}
```

- 选择当前 model 的 variant 由 Driver 传入：`model: { providerID, id, variant: effort }`；生成全部 3 个 variants 是为了同一 host 内后续 effort 切换也能直接 `switchModel`（无需重建 host），未选中的 variant 不会出现在请求中。
- 若希望配置更小，也可只生成当前 `effort` 对应的一个 variant，但切换 effort 时必须重建 host 或重新生成配置。
- 不把 `reasoningEffort` 写成模型级 `settings`（那会对所有 variant 生效且不经过 variant 校验）；用 variant 的 `settings`。

### 3.2 `parameters` 与 `checkCompatibility`（同文件）

```js
parameters: {
  // ...
  reasoningEffort: { support: 'mapped', target: 'model.variants[id].settings.(reasoningEffort|effort)' },
}
```

并仿照 `claudeReasoningCompatibility`（同文件 192-212）在 `openCodeModelAdapter.checkCompatibility` 中追加校验：当 `parameters.reasoningEffort !== undefined` 且不在 `OPENCODE_REASONING_VARIANTS` 时，返回 `compatible:false`，`checks` 追加 `{ id:'reasoningEffort', ok:false, message }`，`reasons` 追加 `{ code:'CHECK_REASONING_EFFORT', message: 'unsupported OpenCode reasoningEffort "..."; supported values: low, high, max' }`。这样 `MODEL_INCOMPATIBLE` 在进入 host/switchModel 前就拒绝；不得依赖 OpenCode 的 prompt-time `provider.no-route`。

> 备注：DSH 的 thinking level 全集为 `off/minimal/low/medium/high/xhigh/max`；`opencode-go/deepseek-v4.1-flash` 的 pi-ai catalog 支持 `low/high/max`。初期仅开放已实测的 `low/high/max`，其它值（`off/minimal/medium/xhigh`）fail-closed；如后续要支持其它模型/级别，需逐个补实测与 allowlist。

### 3.3 Driver `nativeModel` 必须带 `variant`（`src/drivers/opencode/driver.mjs`）

当前三处构造都没有 variant：
- `_switchModel`：`const nativeModel = { providerID: modelRef[0], id: modelRef[1] }`（约 469-473），随后 `client.switchModel(ctx.nativeSessionId, nativeModel)`（约 514）；
- `startSessionRuntime`：`nativeModel`（约 999-1000），恢复分支 `client.switchModel(nativeSessionId, nativeModel)`（约 1010），新建分支 `client.createSession({ model: nativeModel })`（约 1012-1015）。

修复：
```js
const effort = launchModelConfig.parameters?.reasoningEffort
const nativeModel = {
  providerID: modelRef[0],
  id: modelRef[1],
  ...(effort === undefined ? {} : { variant: effort }),
}
```
并在 `_switchModel` 对目标 `selection.reasoningEffort` 取同一映射；`switchSessionModel` 预检应拒绝不在 allowlist 中的 effort（或让 adapter 校验先失败）。

**恢复特别注意**：重开 DB 后 Session 里已持久化 variant（例如 `max`），若此时 `switchModel` 不带 variant，会被重置为 `default` 并丢失 effort。因此恢复时要么(1) 不调用 switchModel（仅当 provider/model/variant 已与绑定一致），要么(2) 必须传 `variant: 绑定 effort`。当前 1010 行是不带 variant 的，必须修改，否则恢复后 high 不生效。

### 3.4 能力声明（`src/drivers/opencode/capabilities.mjs`）

上述实现 + 回归测试完成后，才可将 `models.effort` 从 `false` 改为 `true`；并同步协议能力矩阵。未完成前保持 `false`，避免虚假声明。

## 4. 复现

```powershell
$node = 'C:\Users\mongezheng\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
Set-Location D:\project\dsh-agent-loop\dsh-agent-runtime-dock
& $node experiments/1.4/o6-effort-spike.mjs
```

输出 15 项 `PASS` 与 `SUMMARY {"ok":true,"passed":15,"total":15}`，并刷新 `experiments/1.4/results/o6-effort-spike.json`。

## 5. 边界与未验证项

- 仅本地 mock HTTP 端点，验证的是 OpenCode → Provider 协议的请求体；未向真实 opencode-go/DeepSeek 发请求，上游是否接受 `reasoning_effort` 由真实 provider 决定（本机无凭据、任务禁止真实付费调用）。
- `anthropic-compatible` 仅验证 `output_config.effort` 字段进入请求体，未验证真实 Anthropic 兼容网关对非 Claude 模型的实际行为；适配器按端点路径选择 package，与现有逻辑一致。
- DSH `opencode-go` 模型 catalog 的 thinking levels 来自 lead 提供的 pi-ai catalog 信息（`low/high/max`）；本 spike 未读取生产 profile。
- OpenCode 2.6.7 的 `switchModel` 不做 variant 校验、无效 variant 到 prompt 才报 `provider.no-route`；适配器+/Driver 侧预检是 fail-closed 的必要条件。
