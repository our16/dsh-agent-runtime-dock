# M3-A · OpenCode Runtime 实机验证报告

> **结论：M3-A 通过（59/59 检查）。** OpenCode CLI **v2.6.7** 在独立临时 DSH Profile 中，通过 M2 的 Runtime Model Resolver / OpenCode Model Adapter / Runtime Launcher，真正使用 **DSH 下发的 `deepseek-official / deepseek-flash` 模型配置与凭证**完成了模型请求、流式事件输出与安全清理；本地 Anthropic-compatible mock 进一步证明请求确实发往 DSH 指定的 endpoint，并携带 DSH 注入的凭证。
> 日期：2026-12-24；环境：Windows / DSH 自带 Node v24.22.3 / DSH 0.3.0-rc.5 / OpenCode v2.6.7。

---

## 1. 安装与隔离环境

- 从 OpenCode 官方 standalone 下载地址安装到临时开发目录（非系统 PATH、非生产 Profile）：
  - URL：`https://opencode.ai/update/api/latest/cli/opencode/opencode-windows-x64.zip`
  - 路径：`C:\Users\<USER>\AppData\Local\Temp\opencode\m3-opencode\cli\bin\opencode.exe`
  - `opencode --version` → `opencode v2.6.7`
- 测试使用两个独立临时 `DSH_HOME` Profile（`%TEMP%\opencode\m3-opencode\m3a-dsh-home`）：
  - `m3a-opencode-real`：`dsh-base` + `dsh-headless` + `dsh-agent-runtime-dock` + 测试夹具 `m3a-opencode-probe`；使用默认 `deepseek-official / deepseek-flash`。
  - `m3a-opencode-mock`：同上，并把 `llm-deepseek.baseURL` 覆盖为本地 mock `http://127.0.0.1:<port>/anthropic`。
- 真实模式凭证来源：只在实验脚本内存中读取用户已有 `~/.dsh/.credentials.yaml` 的 `DEEPSEEK_API_KEY`，通过子进程环境 `DEEPSEEK_API_KEY` 传给**独立测试 Profile 的 DSH 进程**；不写入仓库/报告/日志/OpenCode 配置。Mock 模式使用 `sk-m3a-local-mock-secret-...` 假凭证。
- 未修改生产 `~/.dsh/profiles/desktop`；未修改旧仓库 `dsh-loop-dock` / `relay-dsh-plugin-claude`。
- 实验代码：`dsh-agent-runtime-dock/experiments/m3-a/run.mjs` + 夹具 `experiments/m3-a/fixtures/m3a-opencode-probe/`；日志：`experiments/m3-a/logs/`。

## 2. 实机发现与修复（M3-A 的核心价值）

| # | 实机发现 | 修复 / 结论 | 位置 |
|---|---|---|---|
| 1 | **`OPENCODE_CONFIG` 与 `OPENCODE_CONFIG_CONTENT` 在 v2.6.7 均被读取**（`opencode debug config` 同时显示两个来源；真实与 mock run 均成功） | Adapter 保持同时输出二者（内容相同），配置文件写入隔离临时目录；说明：两来源合并行为在本版本验证为可用，后续版本需重新验证 | `src/management/model-adapters.mjs` |
| 2 | **`OPENCODE_CONFIG_DIR` / `XDG_*` / `OPENCODE_DB` 可用**（`debug paths` 显示 config/data/cache/state/db 全部落到指定目录） | Adapter 新增隔离环境：`OPENCODE_CONFIG_DIR`、`OPENCODE_DB`、`XDG_CONFIG_HOME/DATA_HOME/CACHE_HOME/STATE_HOME` 全部指向 Launcher 临时目录；增加目录创建能力；设置 `OPENCODE_DISABLE_MODELS_FETCH=1`、`OPENCODE_DISABLE_AUTOUPDATE=1`；进程/异常/超时结束由 Launcher 删除整个临时目录 | `model-adapters.mjs`、`runtime-launcher.mjs` |
| 3 | **OpenCode v2.6.7 `run` 在 stdin 为打开 pipe 时会挂起**（只输出到 `cli starting`/数据库 bootstrap 后停住；`stdin: 'ignore'` 立即正常完成） | `RuntimeLauncher` 默认 `stdin: 'ignore'`（node 子进程 stdin 关闭），需要 stdin 的 Runtime 可显式 `stdin:'pipe'`；Manager `launchRuntime` 透传该选项；新增单测 | `runtime-launcher.mjs`、`manager.mjs`、`test/management/launcher.test.mjs` |
| 4 | **DSH `llm-deepseek-api-key` 的 configurable provider 目录没有 `defaultBaseURL`**，导致 M2 Resolver 在真实 profile 中解析不出 endpoint，OpenCode Adapter 报 `CHECK_ENDPOINT` | Model Resolver 增加 DSH Provider 端点默认表：`deepseek-official` 默认 `https://api.deepseek.com/anthropic`，并优先读取 `$DEEPSEEK_BASE_URL`；profile 显式 `baseURL` 仍最优先（mock profile 已验证） | `src/management/model-resolver.mjs`；单测 `test/management/model.test.mjs` |
| 5 | **OpenCode Anthropic-compatible provider 的请求路径**：以 baseURL `…/anthropic` 时实际请求 `POST /anthropic/messages`；DSH Native 使用 `/anthropic/v1/messages` | 真实 DeepSeek 对 OpenCode 的 `/anthropic/messages` 返回成功（`M3A_OK`），mock 捕获同一路径；记录为 Driver/Server Spike 需继续遵守的协议事实 | `experiments/m3-a/logs/mock-requests.json` |
| 6 | OpenCode Adapter `verified` 需要版本门控，不能对所有版本放开 | Adapter 改为 `verified: true` + `testedVersions: ['2.6.7']`；`checkCompatibility` 需要 `runtimeVersion` 才给 `adapterVerified:true`，缺失或非 2.6.7 仍 fail-closed（`MODEL_ADAPTER_UNVERIFIED`）；Manager 在检测/启动时把检测到的 CLI 版本传入兼容性检查与 Adapter | `model-adapters.mjs`、`manager.mjs`、`runtime-launcher.mjs` |

## 3. 实机结果

### 3.1 真实 DeepSeek 模式（独立 Profile `m3a-opencode-real`）

- DSH Model Resolver 输出（真实 DSH 服务读取，非 mock）：
  - `providerId: deepseek-official`
  - `modelId: deepseek-flash`
  - `endpoint: https://api.deepseek.com/anthropic`（默认端点 fallback）
  - `credentials: { source: 'dsh', secretRef: 'DEEPSEEK_API_KEY', configured: true, providerSource: 'launch-env' }`
  - `parameters: { maxTokens: 256000, contextWindow: 1048576 }`
  - `source: { configId: 'llm-deepseek:$', revision: 'r…', settingsRevision: 0 }`
- OpenCode Runtime 检测：`opencode.exe` v2.6.7 被发现；`adapterVersionVerified: true`。
- 生成配置：`model: dsh-deepseek-official/deepseek-flash`，`providers['dsh-deepseek-official'].package = @opencode/ai/providers/anthropic-compatible`，`settings.baseURL = https://api.deepseek.com/anthropic`，`env = ['DSH_RUNTIME_MODEL_KEY']`；配置文件不含密钥。
- 子进程环境：`DSH_RUNTIME_MODEL_KEY` 仅存在于 env（长度非 0）；父进程 `DEEPSEEK_API_KEY` 被清洗，子进程 env 中没有该变量名；`OPENCODE_CONFIG`/`CONTENT`/`CONFIG_DIR`/`DB`/`XDG_*` 均在临时目录。
- OpenCode 执行结果：exit 0，无超时；流式 JSON 事件 `step_start` → `text` → `step_finish`（3 条）；`text = M3A_OK`；`step_finish.reason = stop`；OpenCode 原生 `sessionID = ses_…`；stdout/stderr 不含密钥。
- 同一 Profile 的 DSH headless native 任务（真实 DeepSeek）也成功：`DSH_NATIVE_OK`，说明独立 Profile 与真实 DSH 模型链路正常。
- 退出后临时配置目录已删除（`tempDirExistsAfterExit: false`）。

### 3.2 本地 Anthropic-compatible mock 模式（`m3a-opencode-mock`）

- Profile 将 `llm-deepseek.baseURL` 指向本地 mock；Model Resolver 读到 `endpoint = http://127.0.0.1:<port>/anthropic`，凭证 ref `DEEPSEEK_API_KEY`（假密钥）。
- OpenCode 输出 `LOCAL_MOCK_OK`（流式事件 3 条、`step_finish stop`、`ses_…`，exit 0）。
- Mock 捕获的 OpenCode 请求（`experiments/m3-a/logs/mock-requests.json`）：
  - `POST /anthropic/messages`，`model: deepseek-flash`，`stream: true`；
  - `x-api-key` == 注入的假密钥（`credentialMatchesFake: true`）；`authorization` 未使用；
  - 一条 `maxTokens: 256000`（主请求）与一条 `maxTokens: 32000`（OpenCode 辅助请求，如标题/摘要生成）；均走 DSH 指定 endpoint。
- DSH Native 自身请求也命中同一 mock：`POST /anthropic/v1/messages`（`DSH_NATIVE_MOCK_OK`），与 OpenCode 请求可区分；全部携带假密钥。
- 无真实 API Key 参与；配置与临时文件不含密钥。

### 3.3 异常退出 / 超时 / 主动销毁清理（真实 OpenCode 进程）

| 场景 | 结果 |
|---|---|
| 异常退出（`--model no-such-provider/no-such-model`） | OpenCode exit 1、非超时；临时配置目录已删除；输出无密钥 |
| 超时（指向只接受不响应的本地 TCP 端口，1500ms timeout） | `timedOut: true`、进程树被杀；临时目录已删除；`launcher.active.size = 0`；输出无密钥 |
| 主动销毁（运行中 `launcher.dispose()`） | `handle.stopped: true`；进程被终止；临时目录已删除；active = 0 |
| 进程残留检查 | 运行后无残留 `opencode.exe` 进程 |

## 4. M3-A 通过标准对照

| 标准 | 结果 | 证据 |
|---|---|---|
| OpenCode 确实使用 DSH 下发的模型，而不是自身默认模型 | **通过** | 真实模式 JSON 输出 `M3A_OK` 来自 `dsh-deepseek-official/deepseek-flash`；mock 模式请求 body `model: deepseek-flash` 且命中本地 mock；显式 `--model dsh-deepseek-official/deepseek-flash` + 配置 `model` |
| 不需要在 OpenCode 配置文件中持久化明文凭证 | **通过** | 生成配置中只有 `env: ["DSH_RUNTIME_MODEL_KEY"]`；`configFileContainsSecret:false`；临时文件删除 |
| 能完成一次真实模型请求 | **通过** | 真实 DeepSeek API 请求返回 `M3A_OK`（OpenCode）+ `DSH_NATIVE_OK`（DSH native） |
| 能接收流式输出 | **通过** | `--format json` NDJSON：`step_start` / `text` / `step_finish`；mock SSE 流被解析为 `LOCAL_MOCK_OK` |
| 退出后没有残留敏感临时文件 | **通过** | 正常/异常/超时/主动销毁均 `tempCleaned:true`；临时目录仅放临时配置与隔离数据；退出后删除 |
| 不通过修改 DSH 生产 Profile 来验证 | **通过** | 仅临时 `DSH_HOME` + 临时 Profile；测试脚本未写 `~/.dsh/profiles/desktop` |

**日志**：
- `dsh-agent-runtime-dock/experiments/m3-a/logs/m3a-report.{txt,json}`（总报告：PASS 59/59）
- `probe-real.json` / `probe-mock.json`（安全快照：模型配置、生成配置、启动参数/环境键名、结果、清理状态；无密钥）
- `mock-requests.json`（mock 请求安全摘要）
- `real-run.*` / `mock-run.*`（CLI stdout/stderr；已脱敏）
- 完整自动化测试：`experiments/logs/m3-full-tests.log`（**73 pass / 0 fail**；M1 50 + M2 21 + M3-A 新增 2 项单测）

## 5. 仍未验证 / 不属于 M3-A 的范围

1. **OpenCode Server/API/SDK 入口**：本阶段只验证了 CLI `run --format json` 与模型配置 handoff。M3-B 应优先 Spike `opencode serve`/`opencode api`/ACP（及会话/事件/权限接口），确定 Driver 的主执行入口；**不能把解析终端文本当方案**（本次使用结构化 JSON 事件，非终端文本）。
2. **`--standalone` 必须由 Driver/启动参数显式提供**：M3-A 测试命令显式传 `--standalone`，避免连接/启动用户级共享后台 server（会污染跨会话/跨用户状态）；Adapter 不负责附加 CLI 运行参数，Driver/Launcher 调用规范需固定 `--standalone` 或私有 server。
3. **会话恢复/双层持久化（M3-C）**：已验证 OpenCode 原生 `sessionID` 产生；尚未验证重启后 `--session`/Server 恢复、DSH Session 与原生 Session Link。
4. **工具/审批/提问/中断（M3-D/E）**：未验证 OpenCode 原生工具事件、Host Tool Bridge、permission/question 交互；`--auto` 仅用于 M3-A 最小模型请求验证，不能作为产品默认权限策略。
5. **认证探针**：M3-A 使用的是 DSH 注入的模型凭证；OpenCode 自身登录状态仍为 `authentication_unknown`；Driver 的认证/就绪语义需在 M3-B 细化。
6. **其他版本**：仅验证 OpenCode **2.6.7**；`testedVersions` 之外的版本保持 fail-closed，升级后必须重新验证清单（`docs/m2/opencode-spike.md` §5，并更新此报告）。
7. **临时目录残留**：实验脚本手工测试目录已清理；M3-A 脚本的 launcher 临时目录均清理；`m3a-dsh-home` 作为测试 Profile/日志保留在系统临时目录，可随时删除，不影响仓库或生产。
