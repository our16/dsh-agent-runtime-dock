# M2 · Security Design

## 1. 资产与信任边界

| 资产 | 所在 | 保护措施 |
|---|---|---|
| DSH 模型 API Key / Token | DSH `ctx.credentials`、launch environment | 只在 Launcher 启动子进程时由 `RuntimeModelResolver.resolveSecret(secretRef)` 瞬时读取；不进入 `ResolvedModelConfig`、Session 绑定、Management API/控制台响应、管理日志、临时配置文件、argv |
| DSH 模型配置（provider/model/endpoint/参数） | DSH `agentDefaultModel` / `llm` / `settings` | Resolver 只读；Runtime Registry 显式拒绝模型字段；高级设置不能覆盖模型配置 |
| Runtime 管理配置 | `$DSH_HOME/agent-runtime-dock/runtimes.json` | 只含非模型配置（路径、额外参数、安全 env、超时等）；原子写，POSIX `0o600` |
| 子进程环境 | 外部 Runtime 子进程 | 从 allowlist 重建基础环境；**剥离**所有名称匹配 `API_KEY/_KEY/TOKEN/SECRET/PASSWORD/PASSWD/CREDENTIAL` 的环境变量（除 adapter 显式注入项）；不传 DSH 内部变量；不传无关变量 |
| 临时配置文件 | OS temp 下 `dsh-runtime-launch-*` | `mkdtemp` + 目录 `0o700` / 文件 `0o600`；路径必须位于隔离目录内（防路径遍历）；禁止写入 secret value；退出/超时/错误/dispose 均清理 |
| 子进程输出/日志 | Launcher 捕获 + Manager 日志 | 已知 secret value 全量替换 `[REDACTED]`；常见 `sk-...` / `Bearer ...` 模式脱敏；日志只记录状态/路径/版本/退出码/参数个数，不记录 env 值 |
| 管理控制台 | 可选 HTTP 服务 | 只绑定 `127.0.0.1`；可配置 token（`x-management-token` 或 Bearer）；不提供 `prepareLaunch`/原始 launch 句柄端点；CSP；不执行远程加载资源 |
| CLI 可执行文件 | 本机 PATH/npm/pnpm 全局/自定义路径 | 只接受受支持扩展名（Windows `.exe/.cmd/.bat/.com`；明确拒绝 `.ps1` 和无法直接 spawn 的脚本）；不执行安装/下载脚本；不自动删除/修改重复候选 |

## 2. 威胁模型与缓解

### 2.1 凭证泄露

| 途径 | 缓解 | 验证 |
|---|---|---|
| Management API / UI 快照带出 secret | `ResolvedModelConfig` 只存 `secretRef`+`configured`；`describeModelConfig`/Manager 快照只投影安全字段；`getModelStatus`/`detectAll`/`getRuntimeDetail` 测试断言不含测试密钥 | `model.test.mjs`、`manager-console.test.mjs`、`dsh-integration.test.mjs` |
| 临时配置文件写入 secret | Adapter 生成配置只引用 `DSH_RUNTIME_MODEL_KEY` 名称；`prepareLaunch` 若检测到 secretValue 出现在文件内容中直接 `LAUNCH_FAILED` | `launcher.test.mjs`、`model.test.mjs`（OpenCode 配置不含 secret） |
| 命令行参数泄露 secret | `prepareLaunch` 检查 args 是否包含 secretValue 并拒绝；凭证只进 env | `launcher.test.mjs` |
| 日志/子进程 stdout 泄露 secret | `redactText` 替换已知 secret 与 `sk-*`/Bearer 模式；测试脚本故意输出 secret，结果替换为 `[REDACTED]` | `launcher.test.mjs`、`dsh-integration.test.mjs`、`m2-profile` |
| 环境变量泄露（父进程 DSH 凭证/无关变量进入子进程） | `buildSanitizedChildEnv` allowlist + secret-name strip；测试断言 `MY_SECRET` 被剥离 | `launcher.test.mjs` |
| 探针进程读取 secret | `runCliProbe` 使用更窄的 allowlist 环境；版本探测不注入 DSH secret | `registry-discovery-health.test.mjs`（`DSH_TEST_SECRET` 不可见） |
| Session 绑定/日志插件记录带 secret | `ModelBinding` 只保存非敏感快照；`assertModelBinding` 拒绝 `apiKey/secret/token` 字段；测试断言 Session record 不含 secret | `model.test.mjs`、`dsh-integration.test.mjs` |

### 2.2 模型配置被旁路/劫持

- `RuntimeRegistry` 拒绝 `model/provider/endpoint/baseURL/apiKey/apiKeyEnv/secretRef/credentials/temperature/topP/maxTokens/contextWindow` 字段（`RUNTIME_CONFIG_FORBIDDEN`）。
- `envOverrides` 拒绝所有模型/端点/凭证相关的变量名（`API_KEY/_KEY/TOKEN/SECRET/BASE_URL/ENDPOINT/MODEL/PROVIDER/厂商前缀...`），只允许 `HTTP_PROXY`/`NO_COLOR` 等安全项。
- `extraArgs` 拒绝 `-m/--model/--provider/--base-url/--api-key/--endpoint/--config` 等模型/凭证/配置覆盖参数。
- Adapter 的 `buildLaunchConfig` 中模型参数由 Adapter 自己生成（且位于用户 extraArgs 之后）；用户不能覆盖。
- 不修改用户全局配置文件（Claude 用 env；OpenCode 用隔离临时配置，不改 `~/.config/opencode`）。
- 不兼容参数不会静默忽略：`unsupportedParameters` 非空 → `compatible:false` → 阻止启动。

### 2.3 进程与文件系统

- Launcher 不通过 shell 执行 `.exe`/POSIX 可执行文件；Windows `.cmd/.bat` 使用受控 `cmd.exe /d /s /c` 并对外层引号/参数做转义；对 `%`/引号/换行有约束（newline/NUL 被 registry 校验拒绝）。
- 临时配置文件目标路径必须解析在隔离目录内；`ensurePathInside` 防 `../` 逃逸。
- M3-A 实机补充：Launcher 默认 `stdin: 'ignore'`，避免 OpenCode 2.6.7 在打开 stdin pipe 时挂起；OpenCode Adapter 把 `OPENCODE_CONFIG_DIR`、`OPENCODE_DB`、`XDG_*` 全部指向 Launcher 临时目录，并禁用 models 抓取与自动更新；临时目录退出/异常/超时/销毁后均删除（真实验证见 `docs/m3/m3-a-opencode-runtime-verification.md`）。
- M3-A 发现并验证：父进程 `DEEPSEEK_API_KEY` 不会出现在 OpenCode 子进程环境（只注入 `DSH_RUNTIME_MODEL_KEY`）；OpenCode 配置与临时文件不含密钥；实际请求到达 DSH 指定 endpoint 并携带 `x-api-key`。
- 超时/中止/dispose 使用 `killProcessTree`（Windows `taskkill /PID <pid> /T /F`；POSIX SIGTERM→SIGKILL 回落）。
- 进程退出/失败/超时/`dispose` 一律清理临时目录和活动句柄集合；测试断言 `fs.existsSync(tempDir) === false` 与 `launcher.active.size === 0`。
- `manager.dispose()` 调用 `launcher.dispose()`；插件卸载/启动失败都会触发（`ctx.effect` 清理 + catch 回滚）。

### 2.4 控制台/HTTP

- 默认关闭；开启后只监听 `127.0.0.1`。
- 可配置 token；未带/错误 token 的 `/api/*` 请求返回 401 `CONSOLE_UNAUTHORIZED`。
- 请求体上限 64 KiB、仅接受 JSON 对象；不支持 `prepareLaunch` 或任意命令执行端点；`test-connection` 只使用受控的 `--version`/`connectionProbeArgs` 探针。
- 错误响应只返回 `code/message/details`（不包含凭证；`details` 仅来自配置/兼容性对象，这些对象本身不含密钥）。
- CSP：`default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'`；无外部资源。

## 3. 剩余风险（未完全消除）

| 风险 | 说明 | 后续 |
|---|---|---|
| 本地管理控制台默认无 token 时依赖 loopback 信任 | 同机其他进程可访问本地端口 | 建议启用时配置 token；M3 接入 DSH Remote 权限与设置界面后不再依赖独立 token |
| Windows `cmd.exe` 参数转义面 | 对 `.cmd` shim 无法完全避免 cmd 解析；已限制 newline/NUL 并转义引号/特殊字符/`%`；测试覆盖空格与 `&`，但复杂 cmd 元字符组合仍需安全审计 | M3 OpenCode/其他 CLI 优先使用 `.exe` 或 Node 入口；补充 fuzz 测试 |
| `connectionProbeArgs` 允许非模型参数 | 仍是受控 CLI 启动，但可配置参数会传给子进程 | 保持仅本地管理配置可写；后续 UI 限制 |
| 环境变量 `envOverrides` 仍可设置未知通用变量（如 `LD_PRELOAD`） | 当前禁止模型/凭证类，但任意高级 env 覆盖是需求允许项；恶意本地配置可影响子进程 | 可增加危险变量 denylist（如 `LD_PRELOAD`/`NODE_OPTIONS`）；列为 M3 安全加固 |
| OpenCode 隔离配置环境变量未实机验证 | 若 `OPENCODE_CONFIG_CONTENT` 不被支持，未来启用 `allowUnverified` 正常启动可能导致“模型未按 DSH 配置生效” | 在 `verified:true` 之前必须完成 `opencode-spike.md` §5 验证；当前正常启动 fail-closed |
| 日志脱敏模式可能漏掉非 `sk-` 格式自定义 Token | 已知 secretValue 会被精确替换；仅已知值之外的模式依赖通用正则 | 启动时把注入 secret 加入 redactor；不把未知凭证写入输出 |
