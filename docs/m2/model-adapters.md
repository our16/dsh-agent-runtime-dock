# M2 · Runtime Model Adapter Specification

> 实现：`dsh-agent-runtime-dock/src/management/model-adapters.mjs`
> 测试：`test/management/model.test.mjs`、`test/management/manager-console.test.mjs`
> 适配器只做**模型配置转换与兼容性声明**，不是 Driver。

## 1. 通用契约

每个 Adapter 必须声明（`describe()` 可供 UI/管理 API 读取）：

- `id` / `runtimeId` / `displayName` / `verified`
- `runtimeModes`（`cli | sdk | server | embedded` 的支持子集）
- `supportedProviders`、`acceptsCustomProviders`
- `requiresEndpoint`、`requiresCredential`、`requiresTempDir`
- `credentialInjection`：`{ mode, env, note }`（凭证如何进入子进程）
- `parameters`：`temperature / topP / maxTokens / contextWindow / reasoningEffort` 的 `support: mapped | metadata | unsupported` 与 `target`
- `capabilities`：`toolCalls`、`streaming`
- `minContextWindow`
- `checkEndpoint(endpoint, config)`、`checkCompatibility(config, options)`、`buildLaunchConfig(config, { secretValue, tempDir, allowUnverified })`

`checkCompatibility` 输出：

```js
{
  adapterId, runtimeId, adapterVerified,
  unverifiedReason?,
  compatible,                    // provider/endpoint/model/credential/tool/stream/context/parameters 全部通过
  checks: [{ id, ok, message? }],
  reasons: [{ code, message }],
  unsupportedParameters: string[]
}
```

检查项：`provider`、`endpoint`、`modelId`（非空且无空白/引号/反斜杠/控制字符）、`credential`（credential ref 存在且 DSH `configured:true`）、`toolCalls`、`streaming`、`contextWindow`（仅当 min > 0 或显式提供时）、`parameters`（任何 `unsupported` 参数都会导致不兼容并列入 `unsupportedParameters`）。

`adapterVerified:false` 单独区分：**不冒充模型兼容**；Health 状态机会因此不返回 `ready`，Manager 正常启动时以 `MODEL_ADAPTER_UNVERIFIED` 阻止，只有 Spike/测试显式 `allowUnverified:true` 才允许生成配置。

## 2. Claude Code Adapter（`claude` / `claude-code`）

- 状态：**已实现映射层，`verified:true`（CLI 映射）**；M4-L2.2 P1–P4 增加显式 SDK 映射 `buildSdkConfig()`（`options.model` + 子进程 env + `effort`/`thinking`），供官方 Claude Agent SDK Driver 使用。
- Provider：`anthropic`、`deepseek-official`，并允许自定义 provider，但必须通过 Anthropic Messages 端点规则。
- 端点规则：`api.anthropic.com`，或 URL pathname 以 `/anthropic`、`/v1/messages` 结尾/包含 `/anthropic/`；OpenAI `/v1` 端点明确不兼容（避免“三家都能用 OpenAI Compatible”的误判）。
- 凭证注入：子进程环境变量 `ANTHROPIC_AUTH_TOKEN` 与 `ANTHROPIC_API_KEY`（同一 DSH secret；由 Launcher/SDK child env 只注入子进程环境，不出现在 argv/文件/日志）。
- 启动参数（CLI 映射）：`['--model', modelId]`；SDK 映射（M4-L2.2 P1）：`options.model = modelId`，不重复传 `--model`。
- 参数映射：
  - `maxTokens` → env `CLAUDE_CODE_MAX_OUTPUT_TOKENS`
  - `contextWindow` → `metadata`（不发送）
  - `temperature` / `topP` → `unsupported`（若 DSH 配置提供则报告并阻止）
  - `reasoningEffort` → SDK `effort`（`low/medium/high/xhigh/max`）或 `thinking:{type:'disabled'}`（`off`）；未知值 fail-closed（M4-L2.2 P3/P4）
- 临时配置：不使用（`requiresTempDir:false`）。
- 实测：本机真实 `claude.cmd`（2.1.346）被检测、版本解析、`testConnection` 以 DSH 模型环境成功执行 `--version`；**未发模型 API 请求**。M4-L2.2 P1 的 SDK 映射经 fake SDK + 真实 DSH Host 测试验证（未执行真实付费调用）。

## 3. OpenCode Adapter（`opencode` / `opencode`）

- 状态（M3-A 后更新）：**已实机验证（OpenCode v2.6.7，版本门控）**：`verified:true`、`testedVersions:['2.6.7']`；其他/未检测版本仍 fail-closed。验证详情见 `docs/m3/m3-a-opencode-runtime-verification.md`。
- M3-A 修复/补充：隔离环境增加 `OPENCODE_CONFIG_DIR`、`OPENCODE_DB`、`XDG_CONFIG_HOME/DATA_HOME/CACHE_HOME/STATE_HOME`、`OPENCODE_DISABLE_MODELS_FETCH=1`、`OPENCODE_DISABLE_AUTOUPDATE=1`；目录由 Launcher 创建并随临时目录清理；`RuntimeLauncher` 默认 `stdin:'ignore'`（OpenCode 2.6.7 在打开的 stdin pipe 下会挂起）；已用真实 DeepSeek 与本地 mock 验证请求路径 `POST /anthropic/messages`、`x-api-key` 注入与流式 JSON 事件；`--standalone` 需由 Driver/启动参数显式提供以避开共享后台 server。

> 以下“未安装/未验证”内容为 M2 Spike 阶段记录，保留作背景：
- 依据：OpenCode 官方文档 `https://opencode.ai/docs/providers/` 与 `https://opencode.ai/docs/config/`（2026-12-24 读取）：
  - 配置根字段 `model: "provider/model"`；自定义 provider 在 `providers` 下，支持 `env`、`package`、`settings.baseURL`、`models`、`limit.context/output`；
  - 兼容 provider 包：`@opencode/ai/providers/openai-compatible`、`@opencode/ai/providers/anthropic-compatible` 等；
  - 凭证引用可用 `{env:VAR}` 形式或前端 `env` 变量列表。
- 生成配置（示例）：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "dsh-deepseek-official/deepseek-flash",
  "providers": {
    "dsh-deepseek-official": {
      "name": "DSH · DeepSeek API",
      "env": ["DSH_RUNTIME_MODEL_KEY"],
      "package": "@opencode/ai/providers/anthropic-compatible",
      "settings": { "baseURL": "https://api.deepseek.com/anthropic" },
      "models": {
        "deepseek-flash": {
          "name": "DeepSeek Flash",
          "limit": { "context": 128000, "output": 8192 }
        }
      }
    }
  }
}
```

- 参数映射：`maxTokens` → `limit.output`；`contextWindow` → `limit.context`；`temperature/topP/reasoningEffort` → `unsupported`。
- 凭证注入：临时配置只写环境变量名 `DSH_RUNTIME_MODEL_KEY`；Launcher 只把实际 secret 放进子进程环境。工具/日志中不出现值。
- 隔离配置 handoff：Adapter 同时写 `OPENCODE_CONFIG`（临时文件路径）与 `OPENCODE_CONFIG_CONTENT`（JSON 文本）环境变量，并把 `opencode.json` 写入 `mkdtemp` 临时目录（0600，进程结束删除）。**这两个环境变量是否被当前 OpenCode CLI 支持、是否与项目级 `opencode.json`/全局认证配置合并冲突，尚未对真实 CLI 验证**；因此：
  - 正常启动（`allowUnverified:false`）拒绝：`MODEL_ADAPTER_UNVERIFIED`；
  - Spike/测试可 `allowUnverified:true` 生成并检查配置；
  - UI/Health 不把 OpenCode 标为 Ready。
- 未做：真实 OpenCode 安装/版本探测、真实 CLI `--version` 与 `run` 行为、server 模式、项目级配置覆盖优先级验证、OpenCode Driver。

## 4. Pi Adapter（`pi` / `pi`）

- 状态：**仅 fail-closed 声明（部分实现）**；Pi 模型接口、CLI/SDK 配置格式未核实。
- `supportedProviders: []`、`verified:false`、`buildLaunchConfig` 一律抛 `MODEL_ADAPTER_UNVERIFIED`。
- 已在 Registry 中声明 `pi` Runtime 与 `runtimeMode:'cli'`、`supportedModes:['cli','sdk']`，用于 UI/CLI 检测；模型映射留待 M4 spike，不在 M2 猜测实现。

## 5. 兼容性诊断（UI/API）

`AgentRuntimeManager.getModelStatus()` 返回：

```js
{
  available, error?,
  config: ResolvedModelConfig 的安全投影（无密钥）,
  runtimeCompatibility: {
    [runtimeId]: { status, compatible, adapterVerified, unverifiedReason?, reasons, unsupportedParameters }
  },
  adapters: [adapter.describe(), ...],
  source: 'dsh'
}
```

`testConnection(runtimeId)` 的失败阶段：`cli`（未安装）、`adapter`（Adapter 未验证/不存在）、`model`（模型不兼容/凭证缺失）、`launch`（无法准备或启动）；成功阶段 `runtime` 仅代表可执行启动探针成功，不代表模型 API 调用成功。

## 6. 测试要求对应

| 测试要求 | 覆盖 |
|---|---|
| 模型不兼容 | `model.test.mjs`（Claude OpenAI 端点、未配置凭证、unsupported 参数、Pi fail-closed、未知 adapter）；Manager/Profile 状态 `model_incompatible` |
| DSH 模型配置变更 | Resolver revision 变化；Manager `getModelStatus` 模型切换；Binding 恢复保留/显式切换 |
| Session 模型绑定恢复 | `ModelBindingService` 多场景 + 真实 DSH Session 插件记录持久化（`dsh-integration.test.mjs`） |
| 凭证不泄露 | 全部适配器/Resolver/Manager/Console/Launcher 测试断言 secret 不出现在快照/文件/argv/输出/日志 |
