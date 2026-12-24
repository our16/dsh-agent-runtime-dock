# M2 · Automated Test Report

> 运行环境：DeepSeek Harness 自带 Node **v24.22.3**，Windows；DSH 0.3.0-rc.5 Desktop asar 解包依赖；测试仅使用临时目录/临时 `DSH_HOME`，不触碰生产 `desktop` Profile 与旧仓库 `main`。
> 全部日志位于 `dsh-agent-runtime-dock/experiments/`。

## 1. 结果总览

| 套件 | 命令 | 结果 | 日志 |
|---|---|---|---|
| 完整自动化测试（M1 + M2；M3-A 后） | `node --test` | **73 pass / 0 fail** | `experiments/logs/m3-full-tests.log` |
| M3-A OpenCode 实机验证 | `node experiments/m3-a/run.mjs` | **59/59** | `experiments/m3-a/logs/m3a-report.{txt,json}`；见 `docs/m3/m3-a-opencode-runtime-verification.md` |
| M2 真实环境实验 | `node experiments/m2/run.mjs` | **14/14** | `experiments/m2/logs/m2-real-env-report.{txt,json}` |
| M2 独立 Profile 实验 | `node experiments/m2-profile/run.mjs` | **17/17** | `experiments/m2-profile/logs/m2-profile-report.{txt,json}` + `run.stdout.txt`/`dump-config.stdout.txt` |
| M1-A Capture 回归 | `node experiments/m1-a/run.mjs` | 7/7 场景，140/140 | `experiments/m1-a/logs/m1-a-report.{txt,json}` |
| M1-B 插件回归 | `node experiments/m1-b/run.mjs` | 20/20 | `experiments/m1-b/logs/m1-b-run.log` |
| M1-D 独立 Profile 回归 | `node experiments/m1-d/run.mjs` | 26/26 | `experiments/m1-d/logs/m1-d-report.{txt,json}` |

完整测试 71 项构成：

| 文件 | 用例数 | 说明 |
|---|---|---|
| `test/protocol.test.mjs` | 22 | M0 协议 |
| `test/registry.test.mjs` | 10 | M0 注册表 |
| `test/link.test.mjs` | 5 | M1 Link |
| `test/dock.test.mjs` | 6 | M1 Dock 核心 / fake driver |
| `test/conformance/l1/l1-native.test.mjs` | 7 | M1 真实宿主 L1 |
| `test/management/registry-discovery-health.test.mjs` | 4 | M2 Registry / Discovery / Probe / Health |
| `test/management/model.test.mjs` | 8 | M2 Resolver / Adapters / Binding / Store |
| `test/management/launcher.test.mjs` | 5 | M2 Launcher / 安全 / 清理 |
| `test/management/manager-console.test.mjs` | 3 | M2 Manager + Console HTTP |
| `test/management/dsh-integration.test.mjs` | 1 | M2 真实 DSH 宿主集成（缺 DSH 时自动 skip） |
| **合计** | **71** | 全通过 |

## 2. 任务要求的 12 项测试覆盖映射

| # | 要求 | 测试与证据 |
|---|---|---|
| 1 | CLI 未安装 | `registry-discovery-health.test.mjs` discovery 空 PATH、health `not_installed`；Manager/Profile 中 `opencode`/`pi` 为 `not_installed`；真实环境实验 `real.opencode-installed-state`、`real.pi-installed-state` |
| 2 | CLI 已安装但无法执行 | health `RUNTIME_ERROR`（probe EACCES/非零/超时）；`runCliProbe` 失败/超时测试；Manager `noCli`/missing executable 清理测试；Windows `.ps1` 不被当作可执行 |
| 3 | 多个版本并存 | discovery PATH + custom + Windows npm/pnpm 全局目录得到 2 个候选并列出 `duplicates`；Manager detail `cli.duplicates` |
| 4 | 自定义安装路径 | discovery custom 优先/缺失回退/Windows `.ps1` 拒绝；Manager 配置自定义 `claude.cmd` 并检测；真实 Profile 中 Claude 通过 PATH/npm 找到 |
| 5 | 认证未知 | 默认 health `authentication_unknown`（认证状态机测试、真实环境 Claude、Profile 实测）；不把文件存在/版本成功当 Ready |
| 6 | 认证失败 | health `authentication_required`（authProbe required）与 Manager `requiredMgr` 测试 |
| 7 | 模型不兼容 | `model.test.mjs`：Claude OpenAI 端点/缺凭证/unsupported 参数、Pi fail-closed、未知 adapter；Manager 端点不兼容测试；Profile 中 mock 模型缺 endpoint/credential → `model_incompatible` |
| 8 | DSH 模型配置变更 | Resolver revision 变化（selection/provider settings/secretRef）；Manager `getModelStatus` 模型切换；Binding 恢复保留旧模型/显式切换新模型 |
| 9 | Session 模型绑定恢复 | `ModelBindingService` 多场景；`SessionModelBindingStore` 真实 DSH Session 插件记录写入、dispose 后从持久化读取（`dsh-integration.test.mjs`） |
| 10 | Runtime 启动失败 | Launcher missing executable 返回失败并清理；Manager `testConnection` 失败阶段（cli/model）；`prepareLaunch` 拒绝 secret 置于 argv/文件/路径逃逸 |
| 11 | Runtime 退出清理 | Launcher 正常退出/超时/dispose 清理临时目录与 active 句柄；输出脱敏；Manager logs/launch 句柄无 env/secret |
| 12 | 凭证不泄露 | 全链路断言测试 key 不出现在 ResolvedModelConfig/describeModelConfig/ModelStatus/Manager snapshots/HTTP JSON/UI fetched HTML/JS logs/Session binding/Launcher argv/temp files/stdout/stderr/live logs；探针环境剥离 `DSH_TEST_SECRET`；子进程环境剥离 `MY_SECRET`；故意回显 secret 被 `[REDACTED]` |

## 3. M2 真实环境实验（`experiments/m2/logs/m2-real-env-report.txt`）

- Claude Code：**已安装** `2.1.346`，路径 `C:\Users\<USER>\AppData\Roaming\npm\claude.cmd`（source `path`）。
- OpenCode / Pi：未安装（`not_installed`）。
- Claude 健康状态：`authentication_unknown`，`ready:false`（认证未被非侵入确认；Driver 未注册）；模型兼容性（mock DSH 配置：`anthropic/claude-sonnet-test`，`https://api.anthropic.com`）通过 Claude Adapter。
- 真实 CLI 连接测试：`claude.cmd --version` 带 DSH 模型环境变量成功（exit 0，输出 `2.1.346 (Claude Code)`，耗时 43ms）；输出和结果中无测试密钥。
- OpenCode Spike：对本地自定义 endpoint 生成 OpenCode 配置通过（provider key、package 选择、baseURL、model ref、limit、不含 secret），Adapter `verified:false` 被记录。

## 4. M2 独立 Profile 实验（`experiments/m2-profile/logs/m2-profile-report.txt`）

临时 `DSH_HOME` / Profile `m2-dock-test`（bundles：dsh-base + dsh-headless + dsh-agent-runtime-dock；测试夹具 `m1-mock-llm`、`m2-profile-probe`）。

- `--dump-config` 通过；Dock 行启用管理控制台配置；probe 插件行存在。
- 真实 headless CLI 完成 mock 任务 `pong from m1 mock`；无 Dock/probe 错误。
- Probe 插件在真实 DSH 进程内：
  - `manager.detectAll()` 检测到 3 个 Runtime；Claude `2.1.346` 通过真实机器路径发现；
  - 真实 DSH `agentDefaultModel` 被 Model Resolver 读取为 `m1-ping/ping`（`source:'dsh'`）；因 mock provider 无 endpoint/credential，Claude 状态 `model_incompatible` 且 `ready:false`，原因明确列出 `CHECK_ENDPOINT`、`CHECK_CREDENTIAL`（不误报成功）；
  - 控制台 HTTP API：带 token `GET /api/management/model` 200；无 token `GET /api/management/runtimes` 401；详情 200；响应不含 secret。
- 检查 17/17 通过。

## 5. 已知测试缺口（不掩盖）

- M3-A 后已安装 OpenCode v2.6.7 并完成真实 CLI 版本解析、隔离配置 handoff、真实 DeepSeek / 本地 mock 请求、流式输出与清理验证（见 `docs/m3/m3-a-opencode-runtime-verification.md`）；Pi 仍未安装/未验证；认证探针与完整 Driver 行为仍未实现；
- 认证检测没有真实探针（仅状态机/注入 hook/默认未知）；
- 未做真实模型 API 请求（`testConnection` 明确仅验证启动探针；真实请求需配合外部 Runtime Driver 与本地 mock endpoint，属于 M3）；
- 未做 DSH 原生设置页（client slot）的浏览器自动化测试（页面未实现）；
- 未对 `envOverrides` 的危险通用变量（如 `LD_PRELOAD`/`NODE_OPTIONS`）做完整 denylist 测试（M3 安全加固项）。
