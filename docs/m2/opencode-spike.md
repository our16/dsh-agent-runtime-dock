# M2 · OpenCode 适配性 Spike

> 结论（**M2 Spike 当时状态，已被下方 M3-A 更新取代**）：OpenCode 模型配置生成可按官方文档实现并通过单测/Spike；但 M2 时本机未安装 OpenCode CLI，隔离配置 handoff、运行行为、Server 模式均未实机验证，Adapter 当时保持 `verified:false`。

> **M3-A 更新（2026-12-24，已实机验证）**：已在临时开发环境安装 OpenCode **v2.6.7** 并完成 M3-A 实机验证（59/59）：真实 DSH DeepSeek 模型配置 + 真实请求、本地 Anthropic-compatible mock endpoint、`OPENCODE_CONFIG`/`OPENCODE_CONFIG_CONTENT` 读取、`OPENCODE_CONFIG_DIR`/`XDG_*`/`OPENCODE_DB` 隔离、流式 JSON 事件、异常/超时/主动销毁清理均通过。发现并修复：OpenCode 2.6.7 在 stdin 为打开 pipe 时会挂起（Launcher 默认 `stdin:'ignore'`）；OpenCode Adapter 增加隔离环境与版本门控（`verified:true`、`testedVersions:['2.6.7']`）；Model Resolver 增加 `deepseek-official` 默认 endpoint 回退。OpenCode Server/API/SDK 入口与会话/事件/权限控制能力已由 M3-B0 实机验证（见文首更新）；Adapter 已验证不代表 OpenCode Driver 已完成。旧文以下“未安装/未验证”内容保留为 M2 Spike 当时记录；最终实机报告以 `docs/m3/m3-a-opencode-runtime-verification.md` 为准。

> **M3-B0 更新（2026-12-24，Server/API/SDK/ACP Spike 完成，38/38）**：`opencode serve` v2 API 已实机验证（214 operations、Basic 认证、`GET /api/event` SSE、Session 创建/重启恢复、流式增量、工具事件与权限审批、中断、steer、MCP 外部工具、提问表单、多 Session 并发隔离、独立销毁）；ACP v1 与 `@opencode/client`/`@opencode/sdk` 关系已确认。结论：**主接入 Server API + SSE，ACP 备选，SDK 嵌入模式不用于第一版；粒度选每 DSH Session 一个私有 Runtime**。详见 [`docs/m3/m3-b0-opencode-runtime-api-spike.md`](../m3/m3-b0-opencode-runtime-api-spike.md)。旧文 §4/§5「Server/会话/事件/权限未验证」已被 M3-B0 取代。

## 1. 本机现状

- 2026-12-24 在目标 Windows 环境执行 `Get-Command opencode`：未找到；`%APPDATA%\npm` 与 `%LOCALAPPDATA%\pnpm` 也无 OpenCode 可执行文件。
- 因此 M2 对 OpenCode 的结论来自：
  1. 官方文档（读取于 2026-12-24）：`https://opencode.ai/docs/providers/`、`https://opencode.ai/docs/config/`、`https://opencode.ai/docs/cli/`；
  2. 生成配置的自动化测试与静态兼容性检查；
  3. 真实环境 CLI 探测（`opencode` 状态 `not_installed`）。
- 没有执行任何未验证的 OpenCode 命令，也没有把 OpenCode 标为“已就绪”。

## 2. 文档确认的事实（可直接引用）

来自 OpenCode 官方 Providers / Config / CLI 文档（见上 URL）：

1. 根配置支持 `model: "provider/model"`。
2. 自定义 Provider 使用 `providers` 对象，支持字段：
   - `name`
   - `env`（有序环境变量名列表，提供凭证）
   - `package`（Runtime provider 包，例如 `@opencode/ai/providers/openai-compatible`、`@opencode/ai/providers/anthropic-compatible` 等）
   - `settings`（包特定配置，如 `baseURL`、`apiKey`）
   - `models`（模型 map；每项支持 `modelID`、`name`、`limit.context`、`limit.output` 等）
   - `headers` / `body` / `discovery` 等。
3. 配置变量替换支持 `{env:VAR_NAME}`（字符串内）。
4. 配置位置：用户全局 `~/.config/opencode/opencode.json(c)`、项目 `opencode.json(c)`/`.opencode/`、系统目录（Windows `%ProgramData%\opencode`）；配置按优先级合并。
5. CLI 自动化入口：`opencode run "<prompt>"`；`--standalone` 使用私有 server；`--server <url>` 连接指定 server；默认发现/启动用户级共享后台 server。
6. OpenCode 自带 `providers` 配置与模型目录（models.dev）；自定义 OpenAI-compatible / Anthropic-compatible provider 可用上述 `providers` 配置声明。

## 3. M2 实现（已实现部分）

`src/management/model-adapters.mjs` 的 `openCodeModelAdapter`：

- 支持任意 http(s) endpoint（`acceptsCustomProviders:true`）；
- endpoint path 包含 `anthropic` → `@opencode/ai/providers/anthropic-compatible`，否则 `@opencode/ai/providers/openai-compatible`；
- provider key 稳定生成：`dsh-<sanitized providerId>`；模型引用 `${providerKey}/${modelId}`；
- config 中 `providers[providerKey].env = ['DSH_RUNTIME_MODEL_KEY']`；Launcher 仅把 DSH 凭证注入子进程环境变量 `DSH_RUNTIME_MODEL_KEY`，**不把值写入配置文件**；
- 参数映射：`contextWindow → models[model].limit.context`，`maxTokens → models[model].limit.output`；`temperature/topP/reasoningEffort` 声明为 unsupported（若出现则阻止启动并报告）；
- 隔离：在 `mkdtemp` 临时目录写入 `opencode.json`（0600），环境同时提供 `OPENCODE_CONFIG=<临时文件>` 与 `OPENCODE_CONFIG_CONTENT=<JSON>`，进程结束/失败时删除临时目录；不修改用户全局 `~/.config/opencode`；
- `verified:false`：正常启动 `MODEL_ADAPTER_UNVERIFIED` 阻止；仅 `allowUnverified:true`（Spike/测试）可生成配置用于检查。

## 4. 尚未验证（必须保持 fail-closed）

| 项 | 状态 | 需要验证的内容 |
|---|---|---|
| `opencode --version` 输出格式 | **未验证** | 版本解析正则是否匹配真实输出 |
| 隔离配置环境变量 `OPENCODE_CONFIG` / `OPENCODE_CONFIG_CONTENT` | **未验证** | 当前 OpenCode 版本是否支持这两个变量；是否被项目级 `opencode.json`/系统配置覆盖；token 与值是否按预期合并 |
| 自定义 provider `package` 名称与 `env` 行为 | **未验证** | 实际 OpenCode 版本（文档显示 v2 风格）是否接受生成的 JSON；是否需要 `canonical`/`compatibility` 字段 |
| DeepSeek `/anthropic` 端点 | **未验证** | OpenCode `anthropic-compatible` 包是否可直接对接 DeepSeek Anthropic 端点、鉴权头（x-api-key vs Authorization）是否一致 |
| 本地模型自定义 endpoint | **未验证** | `openai-compatible` 端点对本地 gateway 的工具调用/流式/上下文行为 |
| `opencode run` / Server 会话、事件、权限 | **未验证** | 后续 OpenCode Driver 的会话创建/恢复、事件流、工具与权限通道 |
| 共享后台 server vs `--standalone` | **未验证** | 在 DSH 管理下应使用 `--standalone`/私有 server 还是连接已有 server，避免跨会话/跨用户状态污染 |

## 5. 进入 OpenCode Driver 前的必做验证（M3）

1. 在独立测试环境安装 OpenCode（记录确切版本、`opencode --version` 真实输出）。
2. 验证隔离配置优先级：在临时 `HOME`/`XDG_CONFIG_HOME` + `OPENCODE_CONFIG`/`OPENCODE_CONFIG_CONTENT` 下运行 `opencode debug paths config`/`run`，确认不会读写用户全局配置，且 DSH model 配置生效。
3. 用本地 OpenAI-compatible mock 服务验证 `opencode run` 真正读取生成的 provider/model/baseURL/env 并完成一次请求；再验证 DeepSeek `/anthropic` 兼容性（若可用）。
4. 确认 server 模式：`opencode --standalone` 或固定端口私有 server 的会话/事件/权限 API；后续 Driver 连接方式。
5. 全部通过后，才把 Adapter 改为 `verified:true`，并在 manifest 中记录 testedVersions；同时保留 fail-closed 检查。
