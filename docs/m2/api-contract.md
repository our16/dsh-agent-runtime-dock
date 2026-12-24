# M2 · Management API Contract

> 实现：`src/management/manager.mjs`（`AgentRuntimeManager`）
> Cordis 服务名：`agentRuntimeManagement`（同时 `ctx.agentRuntimeDock.management` 指向同一实例）
> HTTP 控制台：可选，`src/management/console-server.mjs` + `ui/console.html`

## 1. Cordis 服务

```js
const manager = ctx.get('agentRuntimeManagement')
```

`manager` 只返回可安全用于 UI/日志/HTTP 的快照；**`prepareLaunch()` 是内部方法**，返回含子进程凭证环境变量的 spec，禁止通过任何管理 API/HTTP 暴露。

### 1.1 构造（插件内部）

```js
new AgentRuntimeManager({
  ctx, registry, resolver, adapters, bindingStore,
  listRegisteredDrivers,   // () => string[]，检查 Driver 是否注册
  authProbe,               // 可选 ({runtime, config, discovery, probe, version}) => {status}|string
  env, platform, tempRoot,
  runProbe, credentialStatus, launcher, modelSource,
  allowUnverifiedAdapters, // 仅 spike/测试；默认 false
})
```

### 1.2 方法

| 方法 | 返回（安全快照） | 说明 / 错误 |
|---|---|---|
| `detectRuntime(runtimeId, { runProbe?, timeoutMs?, signal?, cwd? })` | `RuntimeDetail`（见 §2） | 发现 + 探针 + 模型兼容性 + 健康状态 + 日志；未知 runtime → `RUNTIME_UNKNOWN` |
| `detectAll({ runProbe?, ... })` | `{ generatedAt, summary:{runtimes,available,ready,pending}, runtimes:[RuntimeDetail] }` | 顺序探测 3 个内置 Runtime；单个失败以 `runtime_error` 条目返回，不拖垮其他 |
| `getRuntimeDetail(runtimeId, { refresh? })` | `RuntimeDetail` | 默认返回缓存；`refresh:true` 重新检测 |
| `listRuntimeSummaries()` | 上一次快照的 runtimes 或基础占位 | 未检测时状态为 `not_installed` 占位 |
| `updateRuntimeConfig(runtimeId, patch)` | `{ id, config }` | 校验管理字段；模型/凭证字段或非法 env/args → `RUNTIME_CONFIG_FORBIDDEN`；未知 runtime → `RUNTIME_UNKNOWN` |
| `setEnabled(runtimeId, enabled)` | `{ id, config }` | 等价 `updateRuntimeConfig({enabled})` |
| `getModelStatus()` | `ModelStatus`（见 §3） | 读取 DSH 当前模型与各 Runtime 兼容性；读取失败返回 `available:false,error`，不抛异常 |
| `testConnection(runtimeId, { timeoutMs?, signal?, ... })` | `{ ok, stage, ... }`（见 §4） | 带 DSH 模型配置 + 凭证环境启动 CLI 的版本/连接探针；**不发模型 API 请求** |
| `prepareLaunch(runtimeId, options)` | secret-bearing LaunchSpec | **内部**：供 Launcher/Driver 使用；不暴露 HTTP |
| `launchRuntime(runtimeId, options)` | Launcher handle `{ pid, startedAt, exited, stop(), wait() }` | **内部**：启动 Runtime；handle 不含 env/spec；`exited` 结果为脱敏输出 |
| `resolveModelForSession({ sessionId, runtimeId, driverId, mode, selection?, currentConfig?, allowSwitch?, switchReason? })` | `{ binding, source, switched, credentialRefreshed, switchReason?, compatibility }` | 新建/恢复模型绑定；不兼容抛 `MODEL_INCOMPATIBLE`；runtime/driver 冲突抛 `MODEL_SWITCH_FORBIDDEN` |
| `getModelBinding(sessionId)` | `ModelBinding \| undefined` | 从绑定存储读取 |
| `switchSessionModel({ sessionId, runtimeId, driverId, selection?, currentConfig?, reason? })` | 同 `resolveModelForSession` | 显式切换模型；不能同时切换 runtime/driver |
| `getLogs(runtimeId)` | `[{ time, level, runtimeId, message, meta? }]` | 脱敏后的环形日志（默认上限 100 条/运行时） |
| `dispose()` | `void` | 终止活跃子进程、清理临时目录、清空缓存；幂等 |

## 2. RuntimeDetail 快照

```js
{
  id, name, description, driverId, adapterId,
  runtimeMode, supportedModes, capabilities, enabled,
  version, status, ready,
  driver: { id, registered },
  cli: {
    installed, executablePath, source, kind,
    candidates: [{ path, realPath, source, command }],
    duplicates: [{ path, realPath, source, command }],
    warnings: [{ code, path? }], errors: []
  },
  authentication: { status: 'authenticated'|'required'|'unknown', note? },
  model: {
    available,
    config?: { version, providerId, modelId, endpoint?, credentials:{source,secretRef?,configured,providerSource?}, parameters, source:{configId,revision,settingsRevision?}, metadata },
    error?: { code, message },
    compatibility: {
      status: 'compatible'|'incompatible'|'pending',
      compatible, adapterVerified, unverifiedReason?,
      reasons: [{ code, message }], checks: [{ id, ok, message? }], unsupportedParameters: string[]
    }
  },
  adapter?: adapter.describe(),
  config: { enabled, customPath?, knownPath?, extraArgs, envOverrides, timeoutMs, exitPolicy, autoDetectUpdates, connectionProbeArgs? },
  health: { runtimeId, status, ready, enabled, version, executablePath, executableSource, executableKind, driverRegistered, checks:{installed,executable,version,authentication:{status,ok},model:{status,adapterVerified,...},driver:{registered}}, reasons, lastCheckedAt },
  diagnostics: { logs, duplicates },
  lastCheckedAt
}
```

所有字段均不含模型凭证值。

## 3. ModelStatus 快照

```js
{
  available: true,
  config: {
    version: 1, providerId, modelId, endpoint?,
    credentials: { source: 'dsh', secretRef?, configured, providerSource? },
    parameters: { temperature?, topP?, maxTokens?, contextWindow?, reasoningEffort? },
    source: { configId, revision, settingsRevision? },
    metadata: { modelName?, providerName?, inputModalities?, providerNativeAuth?, reasoningEffort? }
  },
  runtimeCompatibility: {
    [runtimeId]: { status, compatible, adapterVerified, unverifiedReason?, reasons, unsupportedParameters }
  },
  adapters: [AdapterSummary],
  source: 'dsh'
}
```

`available:false` 时：`{ available:false, error:{code,message}, runtimeCompatibility, adapters, source:'dsh' }`。

## 4. testConnection 结果

```js
// 成功
{
  ok: true, runtimeId, stage: 'runtime',
  exitCode: 0, signal?, timedOut: false, durationMs,
  stdout, stderr, // 已脱敏
  note: 'This verifies executable launch with DSH model configuration; it does not make a model API request.'
}
// 失败
{ ok:false, runtimeId, stage:'cli'|'adapter'|'model'|'launch'|'runtime',
  status?, reasons?, error?:{code,message}, exitCode?, timedOut?, stdout?, stderr? }
```

stage 含义：`cli` 未找到可执行文件；`adapter` Adapter 未验证/不存在（`MODEL_ADAPTER_UNVERIFIED` 等）；`model` 模型不兼容/凭证不可用（`MODEL_INCOMPATIBLE`/`MODEL_SECRET_UNAVAILABLE`）；`launch` 未能生成/写入启动配置；`runtime` 进程已启动但探针失败。

## 5. 错误码（`src/management/errors.mjs`）

| 错误码 | 触发 |
|---|---|
| `RUNTIME_UNKNOWN` | runtime id 不存在 |
| `RUNTIME_INVALID` | runtime 定义/请求体无效 |
| `RUNTIME_CONFIG_FORBIDDEN` | 试图配置模型/凭证字段、保留 env、保留 args 或非法配置值 |
| `RUNTIME_NOT_ENABLED` | 对已禁用 Runtime 启动/测试连接（`testConnection` 在检测阶段通常返回 `cli`/status，内部 `_launchInput` 用此错误） |
| `CLI_NOT_FOUND` | 无已安装可执行文件 |
| `CLI_UNSUPPORTED_EXECUTABLE` | Windows 扩展名不支持（如 `.ps1`） |
| `CLI_PROBE_FAILED` | 探针失败（探针结果中也可能出现 `LAUNCH_TIMEOUT`、`EACCES` 等底层 code） |
| `MODEL_CONFIG_UNAVAILABLE` | DSH `agentDefaultModel`/`llm.resolveModelInfo` 不可用或 selection 无效 |
| `MODEL_SECRET_UNAVAILABLE` | `secretRef` 在 DSH 中未配置/无法解析 |
| `MODEL_INCOMPATIBLE` | Adapter 兼容性检查失败 |
| `MODEL_BINDING_MISSING` | 绑定不存在或格式非法 |
| `MODEL_SWITCH_FORBIDDEN` | 已绑定 Session 试图切换 runtime/driver 或无权切换模型 |
| `MODEL_ADAPTER_UNVERIFIED` | Adapter `verified:false` 且未显式 `allowUnverified` |
| `LAUNCH_FAILED` | 启动配置写入/进程启动失败，或 secret 出现在 argv/临时文件 |
| `LAUNCH_TIMEOUT` | 子进程超时 |
| `CONSOLE_UNAUTHORIZED` | 控制台 token 缺失/错误（HTTP 401） |

## 6. HTTP 控制台 API

Base：`http://127.0.0.1:<port>/`；所有 `/api/management/*` 在配置 token 时需要 `x-management-token: <token>` 或 `Authorization: Bearer <token>`；未配置 token 时仅依赖 loopback 绑定。

| 方法 | 路径 | 请求体 | 响应 |
|---|---|---|---|
| GET | `/`、`/index.html` | — | 暗色管理控制台 HTML |
| GET | `/api/management/runtimes?refresh=1` | — | `detectAll()` 或最近快照 |
| POST | `/api/management/detect` | — | 强制 `detectAll()` |
| GET | `/api/management/runtimes/:id?refresh=0|1` | — | `RuntimeDetail`（默认 refresh） |
| POST | `/api/management/runtimes/:id/probe` | — | 重新 `detectRuntime` |
| POST | `/api/management/runtimes/:id/enable` | `{enabled: boolean}` | 更新后 `detectRuntime` |
| PATCH | `/api/management/runtimes/:id/config` | 允许的管理字段 | `{id, config}` |
| POST | `/api/management/runtimes/:id/test-connection` | `{}`（可选 timeoutMs/extraArgs?） | `testConnection` 结果 |
| GET | `/api/management/runtimes/:id/logs` | — | `{runtimeId, logs}` |
| GET | `/api/management/model` | — | `getModelStatus()` |

错误响应：`{ "error": { "code", "message", "details"? } }`，HTTP 状态：`RUNTIME_UNKNOWN` 404、`CONSOLE_UNAUTHORIZED` 401、其他 `RuntimeManagementError` 400、未知异常 500。

**明确不存在的端点**：`/api/management/prepare-launch`（404）；任何返回原始环境变量/凭证/启动 spec 的端点均不提供。

## 7. 插件配置契约

```yaml
config:
  management:
    persist: true                     # false 时不写管理状态文件
    stateFile: '.../runtimes.json'    # 可选；默认 $DSH_HOME/agent-runtime-dock/runtimes.json
    autoDetectOnStart: false          # true 时异步 detectAll()
    allowUnverifiedAdapters: false    # 仅 spike；默认 false
    console:
      enabled: false
      host: '127.0.0.1'              # 固定建议 loopback
      port: 0                        # 0 = 随机端口；可从 ctx.get('agentRuntimeConsole') 读取
      token: '<optional>'
```

服务暴露：`ctx.provide('agentRuntimeManagement', manager)`；启用控制台时 `ctx.provide('agentRuntimeConsole', { url, host, port })`（不暴露 token 值）。
