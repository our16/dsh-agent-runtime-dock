# M2 · CLI Discovery & Runtime Health Specification

## 1. 发现机制（两级）

### 第一级：自动发现（`src/management/cli-discovery.mjs` — 已实现）

按优先级搜索候选可执行文件：

1. **用户自定义路径** `config.customPath`（必须是文件；Windows 仅接受 `.exe/.cmd/.bat/.com`，`.ps1` 或扩展名缺失的脚本拒绝并给 `CUSTOM_PATH_UNSUPPORTED` warning，不执行）。
2. **已注册/上次发现路径** `config.knownPath`（来源 `registry`；仍存在才采用）。
3. **系统 PATH**：按 PATH 顺序；Windows 对每个命令检查 `.exe`、`.cmd`、`.bat`、`.com`，不尝试直接 spawn `.ps1`；POSIX 检查精确命令名。
4. **Windows 常见 npm/pnpm 全局目录**：
   - `%APPDATA%\npm`
   - `%LOCALAPPDATA%\pnpm`
   - `%LOCALAPPDATA%\pnpm\bin`
   - `%USERPROFILE%\.local\bin`
5. 其他候选不主动扫描；已发现候选按 `realpath` 去重，保留第一个作为 `selectedPath`，其余进入 `duplicates`。

输出 `DiscoveryResult`：

```js
{
  runtimeId, found, selectedPath, selectedSource, executableKind,
  candidates: [{ path, realPath, source, command }],
  duplicates: [{ path, realPath, source, command }],
  searchedDirs: [{ path, source }],
  warnings: [{ code, path? }],
  errors: [],
  supported
}
```

`source` 取值：`custom | registry | path | npm-global | pnpm-global | user-bin`。`duplicates` 用于 UI“多个版本并存/重复安装”提示；不会自动删除或修改任一副本。

**不执行任意安装脚本**：发现阶段只做 `stat`/`realpath`；只有版本/探针阶段才执行候选 CLI 自身，且参数固定为 `cli.versionArgs`（默认 `['--version']`）或显式配置的 `connectionProbeArgs`。

### 第二级：安全探针（`detectRuntimeCli` / `runCliProbe` — 已实现）

- `runCliProbe` 超时（默认 10s，可配置）、输出大小上限 64 KiB、`shell:false`。
- 探针子进程仅获得 **allowlist 环境**：PATH/PATHEXT/ComSpec/SystemRoot/TEMP/HOME/APPDATA/LOCALAPPDATA/LANG 等必要变量；**不继承** DSH 的 API Key/Token/Secret 环境变量。
- Windows `.cmd`/`.bat` 经 `cmd.exe /d /s /c` 启动：`buildSpawnSpec` 使用 `/s` 外层引号规则并转义参数；测试覆盖“路径含空格 + 参数含空格 + `&`”。`.exe` 直接 `spawn`。
- 版本解析：`parseCliVersion` 提取第一个 semver（支持 prerelease/build）。
- 验证证据：本机真实 `%APPDATA%\npm\claude.cmd --version` 输出 `2.1.346 (Claude Code)`；OpenCode/Pi 未安装。

## 2. 健康状态机（`src/management/health.mjs` — 已实现）

八态（`RUNTIME_STATUS`）：

| 状态 | 条件 | Ready |
|---|---|---|
| `not_installed` | 未找到受支持的可执行文件 | false |
| `detected` | 找到文件但未运行探针 / 探针成功但无法解析版本 / 模型兼容性 pending / Adapter 未验证 / Driver 未注册 / Runtime 被禁用 | false |
| `runtime_error` | 探针启动失败、非零退出、超时，或 discovery 报告错误 | false |
| `version_incompatible` | 版本低于 `minVersion` | false |
| `authentication_required` | 认证探针明确返回 required | false |
| `model_incompatible` | Adapter 兼容性检查失败（provider/endpoint/model/credential/capability/参数） | false |
| `authentication_unknown` | 可执行、版本、模型、Adapter、Driver 均通过，但认证无法非侵入确认 | false |
| `ready` | 可执行探针成功 + 版本兼容 + 模型 compatible + Adapter verified + 认证 authenticated + Driver registered + 未禁用 | true |

优先级：`not_installed` → 未探针/无版本 `detected` → 探针失败 `runtime_error` → 版本 `version_incompatible` → 认证 required → 模型 incompatible → Adapter unverified/pending `detected` → 认证 unknown `authentication_unknown` → Driver 未注册 `detected` → `ready`。

**认证检测现状（部分实现）**：
- 状态机、`authProbe` 注入点、`authentication: {status, note?}` 输出已实现；
- **没有实现任何 Runtime 的真实认证探针**，默认 `unknown`；这是有意的 fail-closed，避免误报成功；
- `testConnection` 仅做“带 DSH 模型配置启动 CLI 的 `--version`/连接探针参数”验证，不发模型 API 请求，结果中的 `note` 明确说明这一点；
- 不读取、不展示 Token 明文；`credentials.describe()` 只返回 `configured/source/masked` 等非敏感信息。

## 3. 探针失败与超时

- `probe = { ok:false, timedOut:true, error:{code:'LAUNCH_TIMEOUT'} }` → `runtime_error`，reasons 含 `CLI_PROBE_TIMEOUT`。
- 非零退出 → `runtime_error`，reason `code` 保留 `probe.code`/`probe.error.code`。
- 不可执行权限/ENOENT → `runtime_error`，`probe.error.code`（如 `EACCES`/`ENOENT`）。
- UI/API 的 logs 只记录状态、路径、版本、耗时、退出码，不记录环境变量值。

## 4. 自定义路径与高级设置规则

`RuntimeRegistry.updateConfig(runtimeId, patch)` 仅允许：

- `enabled`（boolean）
- `customPath`（string/null）
- `extraArgs`（string[]）
- `envOverrides`（Record<string,string>）
- `timeoutMs`（100..600000）
- `exitPolicy`（`terminate | kill-tree`）
- `autoDetectUpdates`（boolean）
- 内部发现路径 `knownPath`（由检测记录写入，也可显式清空）
- `connectionProbeArgs`（string[]）

**禁止**（`RUNTIME_CONFIG_FORBIDDEN`）：

- 字段：`model, modelId, provider, providerId, endpoint, baseURL, apiKey, apiKeyEnv, secretRef, credentials, modelConfig, temperature, topP, maxTokens, contextWindow`
- `envOverrides` 名称匹配：`API_KEY`、`_KEY` 结尾、`TOKEN`、`SECRET`、`PASSWORD/PASSWD`、`BASE_URL`、`ENDPOINT`、`MODEL`、`PROVIDER`、或以 `OPENAI_/ANTHROPIC_/DEEPSEEK_/DASHSCOPE_/OPENCODE_/CLAUDE_/PI_/DSH_MODEL` 开头的变量。
- `extraArgs` 中的模型/凭证/配置文件参数：`-m/--model/--provider/--base-url/--api-base/--api-key/--endpoint/--config/-c`（含 `--model=...` 形式）。

这些字段必须由 DSH 模型配置 + Model Resolver/Adapter 生成，避免破坏统一模型管理。

## 5. 测试覆盖（对应任务要求 1–4）

| 要求 | 测试 |
|---|---|
| CLI 未安装 | `registry-discovery-health.test.mjs`（discovery found=false；health not_installed）；Manager/Profile 中 OpenCode、Pi |
| 已安装但无法执行 | health runtime_error（probe EACCES 模拟）；probe 非零退出/超时；missing executable |
| 多个版本并存 | discovery candidates/duplicates（PATH + custom + Windows npm/pnpm 全局目录） |
| 自定义安装路径 | custom 优先、缺失告警回退 PATH、Windows `.ps1` 拒绝；Manager/Profile 配置真实 `claude.cmd` |
| 认证未知/失败 | health authentication_unknown / authentication_required；Manager 默认 unknown；authProbe required 测试 |
