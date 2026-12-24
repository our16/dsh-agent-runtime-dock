# M2 · Model Resolver Specification（含 Model Binding）

## 1. 原则

- **DSH 是唯一模型配置来源**；`AgentRuntimeManager` 不保存第二套模型库。
- Resolver 输出**只读** `ResolvedModelConfig` 快照；凭证字段只有引用（`secretRef`）和“是否已配置”的布尔，不含明文。
- 不兼容参数必须报告并阻止启动，不静默忽略。
- 解析失败必须明确（`MODEL_CONFIG_UNAVAILABLE`），不能猜测模型/端点。

## 2. DSH 0.3.0-rc.5 读取面（实际源码依据）

`src/management/model-resolver.mjs` 的 `DshModelSource` 仅通过公开服务读取：

| 数据 | DSH 来源 | 源码依据 |
|---|---|---|
| 当前默认模型选择 | `ctx.get('agentDefaultModel').currentSelection()` → `{provider, model, reasoningEffort?}` | `@deepseek-ai/dsh-agent-default-model/src/index.ts`（Service `agentDefaultModel`） |
| 精确模型元数据 | `ctx.get('llm').resolveModelInfo(provider, model)` → `{name, defaultMaxTokens, context:{contextWindow}, inputModalities, ...}` | `dsh-llm/src/index.ts:755`（`resolveModelInfo`）、`normalizeModelInfo` |
| Provider 配置目录 | `ctx.get('llm').listConfigurableProviders()` → `{provider, displayName, settingsNs, settingsPath, defaultBaseURL, baseURLEnv, nativeAuth,...}` | `dsh-llm/src/index.ts:537`；类型 `LlmConfigurableProvider` |
| Provider 当前设置（已脱敏） | `ctx.get('settings').describe({redactSecrets:true})`，按 `settingsNs` 匹配后沿 `settingsPath` 取 profile | `dsh-settings/src/index.ts:304`；`redactSecrets` 删除 `role('secret')` 字段 |
| 端点解析 | profile.`baseURL` → `configurableProvider.defaultBaseURL` → `baseURLEnv` 列表在 launch environment / process env 的值 → 已知 Provider 默认表（M3-A 补充：`deepseek-official` 默认 `https://api.deepseek.com/anthropic`，并支持 `$DEEPSEEK_BASE_URL`） | `dsh-llm-deepseek-api-key/src/config.ts`（`baseURL` / `DEEPSEEK_BASE_URL` / `PUBLIC_BASE_URL`）；`dsh-llm-pi-ai/src/config.ts`（profile `baseURL`）；`model-resolver.mjs` `DSH_PROVIDER_ENDPOINT_DEFAULTS` |
| 凭证引用 | profile.`apiKeyEnv`（其次 `secretRef`/`credentialRef`，须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`） | `dsh-llm-deepseek-api-key/src/config.ts`（`apiKeyEnv: DEEPSEEK_API_KEY`，role credential-ref）；`dsh-llm-pi-ai` `PiAiProviderProfile.apiKeyEnv` |
| 凭证存在性（非明文） | `ctx.get('credentials').describe(ref)`（`configured/source/masked`）；无 credentials 服务时回退 launch env 名称存在性 | `dsh-credentials/src/index.ts`（`describe`）；`dsh-launch-environment` |
| 凭证实际值（仅启动时） | `ctx.get('credentials').resolve(ref)` → `{value,source}`；仅 `RuntimeModelResolver.resolveSecret()` 调用，结果不得进入快照/日志/HTTP | `dsh-credentials/src/index.ts`（`resolve`） |

**0.3.0-rc.5 没有“temperature/topP 等请求参数”的统一 DSH 模型配置服务**：Resolver 从 `resolveModelInfo` 读取 `defaultMaxTokens` / `contextWindow`，从 selection 读取 `reasoningEffort`（若存在）；`temperature`/`topP` 在 DSH 当前接口下通常为空。若上游未来提供，它们按 `parameters` 进入适配器；不支持的参数会被 Adapter 明确报错并阻止启动。

### 2.1 `ResolvedModelConfig`（实际实现）

```js
{
  version: 1,
  providerId: "deepseek-official",
  modelId: "deepseek-flash",
  endpoint: "https://api.deepseek.com/anthropic",     // 可缺省（Provider 无固定端点时）
  credentials: {
    source: "dsh",                                     // 固定表示来源为 DSH
    secretRef: "DEEPSEEK_API_KEY",                     // 可为空
    configured: true,                                  // 非敏感存在性
    providerSource: "store"                            // 可选诊断：store/launch-env/file...
  },
  parameters: {
    contextWindow: 128000,
    maxTokens: 8192,
    reasoningEffort?: "high"
  },
  source: {
    configId: "llm-deepseek:$",                        // settingsNs + ':' + settingsPath
    revision: "r<sha256前16位>",                        // 非敏感快照指纹（含 provider/model/endpoint/secretRef/parameters/modelName...）
    settingsRevision?: 3                               // settings descriptor revision
  },
  metadata: {
    modelName: "DeepSeek Flash",
    providerName: "DeepSeek API",
    inputModalities?: ["text"],
    providerNativeAuth?: true,
    reasoningEffort?: "high"
  }
}
```

- `source.revision` 对“当前 DSH 模型相关非敏感事实”做稳定哈希；模型切换、endpoint 变更、settings revision 变更、credential ref 名称变更都会改变 revision。
- `providerNativeAuth:true`（如 DeepSeek 账号 OAuth 类 Provider）**目前不能让外部 Runtime 复用 DSH 原生登录**：凭证注入必须通过 DSH credential ref；无 `secretRef`/未配置时 Adapter 返回 `CREDENTIAL` 不兼容并阻止启动（fail-closed）。这是 M2 已知限制，后续若 DSH 暴露可导出的本地 token/代理能力再评估。

### 2.2 行为

- `RuntimeModelResolver.resolveCurrent(selectionOverride?)`：读 selection → 模型元数据 → provider context → endpoint → secretRef → credential status → 生成冻结快照。
- 读取失败/无服务 → `RuntimeManagementError('MODEL_CONFIG_UNAVAILABLE')`；Manager 将 runtime 模型状态降级为 `pending`，UI 显示原因，不误判为兼容。
- `resolveSecret(secretRef)`：仅供 Launcher 启动时调用；返回 `string | undefined`，不缓存、不写日志。
- `describeModelConfig(config)`：Management API/UI 使用的安全投影（无任何密钥值）。

## 3. Model Binding（`src/management/model-binding.mjs` — 已实现）

### 3.1 记录结构

持久化类型：`plugin:agent-runtime-dock/model-binding`（可忽略插件记录；写入 DSH Session 日志，仅 live Agent 时）。

```js
{
  version: 1,
  sessionId,
  runtimeId,
  driverId,
  bindingMode: "created" | "resumed" | "switched",
  model: { providerId, modelId, endpoint?, credentials:{source, secretRef?}, parameters, source:{configId, revision}, metadata? },
  createdAt, updatedAt,
  credentialRefreshedAt?: number
}
```

- **只保存非敏感快照**；`assertModelBinding` 显式拒绝 `apiKey/secret/token` 字段；不包含凭证值。
- 实际存储实现：
  - `MemoryModelBindingStore`（纯测试/无 Session 时）；
  - `SessionModelBindingStore`（`src/management/session-model-binding-store.mjs`）：live Agent 存在时 `appendPluginRecord(agent.session, ...)`；读取时优先 live Session 日志，其次持久化日志，再其次内存 pending（无 live Session 时先暂存，`flush(agent)` 可补写）。

### 3.2 策略（`ModelBindingService.resolveForSession` / `switchModel`）

| 场景 | 行为 |
|---|---|
| 新建 Session | 读取 DSH 当前模型 → 兼容性检查 → 写 `bindingMode:'created'` 绑定 |
| 恢复 Session（默认） | 保留原绑定模型快照；即使 DSH 当前模型已改变也不切换；重新校验绑定模型对 Runtime 的兼容性，不兼容抛 `MODEL_INCOMPATIBLE` 阻止启动 |
| 凭证引用刷新 | 若 DSH 当前配置与绑定模型身份相同（provider/model/endpoint/configId 相同），但 `secretRef` 变化：仅更新绑定中的 `secretRef` 并记录 `credentialRefreshedAt`；不改变模型 |
| 显式切换模型 | `switchModel()` 或 `resolveForSession({allowSwitch:true})`；写 `bindingMode:'switched'`，保留 `createdAt`；不兼容则抛 `MODEL_INCOMPATIBLE` 且不持久化 |
| 切换 Runtime/Driver | 已绑定 Session 的 runtime/driver 不一致直接 `MODEL_SWITCH_FORBIDDEN`（不能借模型切换更换 Driver） |
| 兼容性失败 | 抛 `MODEL_INCOMPATIBLE`（含 `compatibility.checks/reasons`），不写新绑定 |
| M1 Native Session | M1 Native Driver 默认**不自动**写模型绑定（保持 M1 插件记录行为与测试不变）；绑定 API 供后续外部 Driver/管理层显式调用 |

### 3.3 DSH 模型配置变更（测试要求 8）

- 单测 `RuntimeModelResolver`：selection/endpoint/secretRef/settings revision 变化 → `source.revision` 变化；`getModelStatus()` 观察到新模型与更早 revision 不同。
- 单测 `ModelBindingService`：DSH 当前模型从 `deepseek-flash` 改为 `deepseek-pro` 后，恢复 Session 仍保留 `deepseek-flash`；显式 `switchModel` 后再变为 `deepseek-pro`。
- 真实 host 集成：`agentDefaultModel` 改变时（fake source）绑定保留/刷新/阻止路径均覆盖。

### 3.4 凭证不泄露测试（测试要求 12）

- `ResolvedModelConfig` / `describeModelConfig()` / `getModelStatus()` / Manager 快照 / HTTP 响应 / 日志中不包含测试密钥值；
- `ModelBinding` 记录不含密钥值；Launcher 生成临时文件时若包含密钥值直接拒绝启动；子进程输出中的密钥被替换 `[REDACTED]`；CLI 参数含密钥直接拒绝。
