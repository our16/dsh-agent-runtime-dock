# 05 · M1 独立 Profile 实机验证报告（M1-D）

> **验证对象**：`dsh-agent-runtime-dock` 作为真实 DSH 0.3.0-rc.5 Profile bundle 装载，接管官方 `agent-loop` 行并通过 Native Driver 驱动真实 headless CLI 会话。
> **隔离环境**：仅使用临时 `DSH_HOME = C:/Users/<USER>/AppData/Local/Temp/opencode/m1-dsh-home` 与 Profile `m1-dock-test`；**未触碰** `~/.dsh/profiles/desktop`，未改两个旧仓库。
> **脚本**：`dsh-agent-runtime-dock/experiments/m1-d/run.mjs`；日志：`dsh-agent-runtime-dock/experiments/m1-d/logs/`。

---

## 1. 结果摘要

| 检查 | 结果 |
|---|---|
| `--dump-config` 正常退出 | 通过 |
| 组合配置包含 `agent-runtime-dock` 行（`name: dsh-agent-runtime-dock`） | 通过 |
| 官方 `agent-loop` 行被 Dock bundle patch 禁用（`disabled: true`） | 通过 |
| 测试用 `m1-mock-llm` 插件行出现 + `agent-default-model` 被 patch 为 `provider: m1-ping / model: ping` | 通过 |
| 真实 DSH CLI 首轮输出 session、turn 1 completed、`pong from m1 mock`、退出码 0、无 Dock/Factory 错误 | 通过 |
| 第二个 CLI 进程以 `--session-id <同一 id>` 恢复并跑 turn 2 completed、同 sessionId、退出码 0 | 通过 |
| 解压落盘 `session.v4.jsonl.zstd`：出现 `created` + `resumed` 两条 `plugin:agent-driver/session-link`，`driverId:'native'`、`nativeSessionId` 正确、`createdAt` 保留、配置指纹稳定 | 通过 |
| 所有 `plugin:*` 事件仅 `plugin:agent-driver/session-link` 且全部 `ignorable:true` | 通过 |
| 落盘含 `turn/start`、`step/start`、`user/message`、`assistant/message`、`step/end`、`turn/end`，两轮 assistant 文本正确 | 通过 |
| **总计** | **26/26 检查通过**（`m1-d-report.txt` / `m1-d-report.json`） |

摘要输出（`TOTAL: PASS — 26/26 checks`），以及本文档成文前的关键运行输出：

```text
# run1 (--json, fresh session)
{"type":"session","sessionId":"session-5fb86bcc-6ad6-42b5-a315-d3799644b6f7","cwd":"C:\\...\\m1-dsh-home\\work"}
{"type":"status","phase":"turn_start","turn":1}
{"type":"status","phase":"step_start","turn":1,"step":1}
{"type":"text","text":"pong from m1 mock"}
{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}
{"type":"final","sessionId":"session-5fb86bcc-...","reason":{"kind":"completed"},"text":"pong from m1 mock"}

# run2 (--session-id session-5fb86bcc-... --json)
{"type":"session","sessionId":"session-5fb86bcc-...","cwd":"..."}
{"type":"status","phase":"turn_start","turn":2}
...
{"type":"final","sessionId":"session-5fb86bcc-...","reason":{"kind":"completed"},"text":"pong from m1 mock"}
```

（session id 每次清空会话目录重跑都会变化；以 `experiments/m1-d/logs/m1-d-report.json` 中最新 `run1.sessionId` 为准。）

---

## 2. 独立 Profile 构造方式

Profile 目录（临时 `DSH_HOME` 下）：

```text
m1-dsh-home/
  profiles/m1-dock-test/
    package.json          # bundles: dsh-base, dsh-headless, dsh-agent-runtime-dock
    cordis.patch.yml      # agent-default-model -> m1-ping/ping; insert m1-mock-llm
    cordis.yml            # []
    pnpm-workspace.yaml
    node_modules/
      dsh-agent-runtime-dock -> D:\project\dsh-agent-loop\dsh-agent-runtime-dock       (junction)
      m1-mock-llm            -> ...\experiments\m1-d\fixtures\m1-mock-llm             (junction)
  sessions/               # DSH 写入的 session.v4.jsonl.zstd（每次实验前清空）
  work/                   # cwd
```

`package.json` 内容：

```json
{
  "name": "dsh-profile-m1-dock-test",
  "private": true,
  "dependencies": {
    "dsh-agent-runtime-dock": "link:D:/project/dsh-agent-loop/dsh-agent-runtime-dock",
    "m1-mock-llm": "link:D:/project/dsh-agent-loop/dsh-agent-runtime-dock/experiments/m1-d/fixtures/m1-mock-llm"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-headless",
        "dsh-agent-runtime-dock"
      ]
    }
  }
}
```

`cordis.patch.yml` 内容：

```yaml
- id: agent-default-model
  config:
    provider: m1-ping
    model: ping

- insert:
    - id: m1-mock-llm
      name: m1-mock-llm
      config:
        reply: pong from m1 mock
```

为什么不用 `dsh plugin add`：本机 PATH 无 npm/pnpm 且测试不应联网；使用 DSH 自己支持的 Profile `node_modules` 链接机制（`dsh-app-boot/src/profile.ts:290` `linkedProfileRoots` 识别符号链接/junction；junction 指向 Profile 树之外时成为 linked root），并在本包与 mock 插件中声明 `peerDependencies`，由 DSH 的运行时解析（`profile-resolution/resolver.ts:638` `routeLinked`）把 `@deepseek-ai/*` 路由到安装作用域副本。M1-D 实跑证明这条路径可用。

>`dsh-agent-runtime-dock` 已声明 `dsh.bundle.patch = ./cordis.patch.yml`（`package.json`），所以加入 `dsh.profile.bundles` 后其 patch 自动应用：禁用官方 `agent-loop` 行，插入 Dock 行。
>`m1-mock-llm` 只存在于 `experiments/m1-d/fixtures/`（测试夹具，不属于 Dock 发布内容），通过 Profile 用户层 `cordis.patch.yml` 插入，不污染本包生产代码。

### 2.1 CLI 启动方式

`experiments/m1-d/run.mjs` 为避免 Windows `cmd.exe` 引号问题，直接复刻 `dsh.cmd` 的启动方式：

```text
DeepSeek Harness.exe --expose-internals
  <resources>/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js
  --profile m1-dock-test ...
```

环境变量：`ELECTRON_RUN_AS_NODE=1`、`DSH_HOME=<临时目录>`；不继承任何生产 Profile/凭据写入。

---

## 3. 实际验证步骤与结果

### 3.1 `--dump-config`

确认各 bundle patch 叠加结果：

- `- id: agent-loop` / `name: '@deepseek-ai/dsh-agent-loop'` / `disabled: true`（来自 `dsh-agent-runtime-dock` bundle patch）
- 新增 `- id: agent-runtime-dock` / `name: dsh-agent-runtime-dock` / `config: { nativeDriverId: native, defaultDriver: native, maxParallelToolCalls: 1, sessionDrivers: {} }`
- `agent-default-model` 被用户层 patch 为 `provider: m1-ping` / `model: ping`
- `m1-mock-llm` 行存在

原始输出：`experiments/m1-d/logs/dump-config.stdout.txt` / `.stderr.txt`。

### 3.2 首轮 headless CLI（进程 1）

命令（脚本内参数）：`--profile m1-dock-test --json "say ping"`。

- 退出码 0；stdout 为 NDJSON run events；stderr 仅出现 Electron/Chromium 的 crashpad 日志行（本机每次启动 Electron-as-Node 都有，与本插件无关），无 Dock/FactoryCapture 错误。
- 解析出 `session` 事件、`status(turn_start)`、`status(step_start)`、`text = pong from m1 mock`、`status(turn_end, reason completed)`、`final`。
- 证明：CLI 启动 → Profile 加载 → Dock 捕获/接管唯一 Factory → headless runner 通过 `ctx.agents.create` 创建 Agent → Native Driver 委托官方 AgentLoop → 本地 mock LLM adapter 返回 → 原生 Session 事件落盘。

日志：`run-1-create.stdout.txt` / `.stderr.txt`。

### 3.3 第二进程恢复（进程 2）

命令：`--profile m1-dock-test --session-id <run1 的 session id> --json "second turn"`。

- 退出码 0；同一 `sessionId`；`turn_start` 为 `turn: 2`；`final.reason.kind = completed`；文本仍为 `pong from m1 mock`。
- 证明：新进程重新挂载 Dock；`ctx.agents.resume` 经 Dock 读取持久化 link → 路由到 Native Driver → 官方 AgentLoop 打开已存储 Session 并保留历史；无需任何内存状态。

日志：`run-2-resume.stdout.txt` / `.stderr.txt`。

### 3.4 落盘 Session 日志检查

定位 `sessions/<cwd 编码>/<sessionId>/session.v4.jsonl.zstd`，用 Node `zlib.zstdDecompressSync` 解压后逐行解析 JSON。结果：

- `plugin:agent-driver/session-link` 共 2 条（来自 `m1-d-report.json` 的 `linkRecords`）：
  - 第一条：`driverId:'native'`, `runtimeKind:'dsh-native'`, `nativeSessionId:<sessionId>`, `bindingMode:'created'`, `configFingerprint:'sha256:...'`, `createdAt == lastUsedAt`；
  - 第二条：同 driver/runtime/nativeSessionId/configFingerprint/createdAt，`bindingMode:'resumed'`，`lastUsedAt` 更新。
- 两条记录均 `ignorable: true`，且全部 `plugin:*` 记录类型只有该 link 记录。
- 事件类型集合包含 `plugin:agent-driver/session-link`、`user/message`、`assistant/message`、`turn/start`、`step/start`、`step/end`、`turn/end` 等原生事件；两轮 `assistant/message` 文本均为 `pong from m1 mock`，两条 `turn/end` 均为 `completed`。

原始报告：`experiments/m1-d/logs/m1-d-report.json`（含 `sessionFile`、`linkRecords`、`eventTypes`、`assistantTexts`、`turnEnds`）。

---

## 4. 边界与未覆盖项

| 项 | 状态 | 说明 |
|---|---|---|
| 生产 `desktop` Profile | **未触碰** | 实验只写临时 `DSH_HOME`；Profile 名 `m1-dock-test`；全局 `~/.dsh/profiles/desktop` 未修改 |
| 桌面 UI / Web 启动 | **未测试** | M1-D 使用 headless bundle + 真实 CLI runner；按 D4 规划 UI 归 M5。Desktop 主进程装载同 profile 机制相同，但需在 M5/后续用独立 desktop 类 Profile 验证客户端/HTTP 面 |
| 真实模型 API | **未使用** | 使用本地 `m1-mock-llm`（`LlmAdapter` 子类，只产出确定性 text/finish chunk）以排除网络/凭据变量；官方 LLM 运行时校验真实通过 |
| 插件热卸载 / 同进程重挂 | **自动化测试覆盖，CLI 未逐项演示** | 真实 CLI 每次进程退出即卸载；同进程卸载/重挂由 M1-A s3 与 L1-03 验证（真实 Cordis 宿主，但非 CLI 入口） |
| 外部 Driver / L2/L3 | **未测试 / 不宣称** | 本 Profile 仅注册 Native Driver（test alias 只在自动化测试中注册） |
| 安装/升级流程（`dsh plugin add`） | **未验证** | 本机无 pnpm/网络假设；M1-D 用 manual link 方式验证运行时装载与解析；发布前需补 `dsh plugin add` 安装测试 |
| 旧 Session（无 link 记录） | **设计兼容，未在真实 Profile 测试** | Dock resume 在无 link 时回退到 default driver 并写入 link；真实 CLI 测试只用 Dock 创建的新 Session。该路径在纯单测中覆盖 |
| 审计原 shell 输出编码 | 信息项 | 某些 PowerShell 输出显示 `TOTAL` 行分隔符为乱码，但断言/退出码与 JSON 报告一致；以 UTF-8 JSON/日志为准 |

---

## 5. 复现

```powershell
$node = "C:\Users\<USER>\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
Set-Location D:\project\dsh-agent-loop\dsh-agent-runtime-dock
& $node experiments/m1-d/run.mjs
```

脚本会：
1. 在临时 `DSH_HOME` 重建/覆盖 `m1-dock-test` Profile 的清单、patch 与 junction；
2. 清空该临时 `DSH_HOME` 下的 `sessions` 与 `work`；
3. 运行 `--dump-config`、首轮 CLI、恢复 CLI，并检查落盘日志；
4. 把 stdout/stderr 写入 `experiments/m1-d/logs/*.stdout.txt` / `*.stderr.txt`，把汇总写入 `m1-d-report.{txt,json}`。

若需使用其他临时目录：设置环境变量 `M1_DSH_HOME`（仍切勿指向真实 `~/.dsh`）。
