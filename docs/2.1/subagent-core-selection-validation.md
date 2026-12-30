# Subagent 自选 Core 通用能力验证

日期：2026-12-30

## 范围

验证从 ACP 抽离出的通用能力，以及 Claude Code / OpenCode 两个真实 Core 的接入：

- `SubagentProfile` 规范化与策略校验
- 通用 `CoreSubagentProvider`
- 通用 `subagent_core` 选择器
- `attachSubagentCoreSelection` 注册层
- 通过官方 `ctx.subagents` / `ctx.tools` 的真实激活链路
- Claude Code / OpenCode：父 Core 判定、目标 Core adapter、场景描述注入

通用测试不导入任何 `src/drivers/acp/*` 模块，也不启动 ACP 进程。

## 结果

### 1. 通用单元与契约测试

文件：`dsh-agent-runtime-dock/test/subagent/core-subagent.test.mjs`

共 15 个测试，覆盖：

- profile 默认值、自定义 provider/toolName、标签、可见性、父 Core 白名单与通配符
- provider 一次性能力声明、结果归一化、adapter 注入、失败隔离与幂等 dispose
- selector 生成、父 Core 策略、隐藏/禁用/未注册 provider 过滤、描述中的
  `Recommended when` / `Avoid when`
- 注册层不覆盖已有 provider、单个 Core 失败不影响其他 Core、工具注册可选

结果：15/15 通过，测试文件内无 ACP 引用。

### 2. 真实 DSH 官方 Subagent 运行时（非 ACP fake）

文件：`dsh-agent-runtime-dock/test/subagent/real-dsh-generic.test.mjs`

使用真实 DSH 0.4 的 `ctx.subagents`、`ctx.tools` 和 `dsh-tool-registry-native`，
注入一个非 ACP 的 fake Core adapter：

```text
selector tool (subagent_core)
  -> official ctx.subagents.startActivation
  -> generic CoreSubagentProvider
  -> fake Core adapter
  -> official subagent/end
```

断言结果：

- 通用 provider 与 selector 注册成功，无错误
- 选择器描述包含场景指引
- 官方激活完成，`provider = core.generic.echo`
- 子代理结果 `GENERIC_OK` 正确回传
- adapter 收到 prompt 与 cwd，父会话无 agent error

结果：通过。

### 3. Claude Code / OpenCode

#### 父 Core 调用 `subagent_core`

文件：

- `test/subagent/real-dsh-claude-parent.test.mjs`
- `test/subagent/real-dsh-opencode-parent.test.mjs`

使用真实 Claude Driver（fake SDK）和真实 OpenCode Driver（OpenCode 2.6.7 + mock LLM）
创建父会话，验证：

- 父会话 Binding 解析为 `claude` / `opencode`
- `allowedParentCores` 命中时，官方 `startActivation` 成功，结果回传
- `allowedParentCores` 未命中时返回 `SUBAGENT_NOT_ALLOWED`，adapter 不执行

结果：Claude 2/2、OpenCode 2/2 通过。

#### 作为子代理目标 Core

文件：

- `test/subagent/real-dsh-claude-target.test.mjs`
- `test/subagent/real-dsh-opencode-target.test.mjs`

原生父会话通过 `subagent_core` 选择 `claude` / `opencode`，验证：

- 插件注册 `core.claude` / `core.opencode` 官方 Provider
- selector 描述包含 `Recommended when` / `Avoid when`
- 官方 activation 调用 driver-backed adapter
- adapter 使用现有 Driver 创建临时子 DSH Session、执行一次 prompt、读取最终结果并回收
- 结果分别为 `CLAUDE_TARGET_OK` / `M3B1_DSH_OK`
- 原生 DSH AgentLoop 未发起模型请求

结果：Claude 1/1、OpenCode 1/1 通过。

### 4. 完整测试套件

```text
tests   527
pass    526
fail    0
skipped 1   # 需显式开启 DSH_LIVE_PI_E2E 的真实 Pi 模型测试
```

新增测试均包含在完整套件中。

## 执行命令

```bash
cd dsh-agent-runtime-dock
DSH_NODE_MODULES=<dsh-0.4 node_modules> node --test \
  test/subagent/core-subagent.test.mjs \
  test/subagent/real-dsh-generic.test.mjs \
  test/subagent/real-dsh-claude-parent.test.mjs \
  test/subagent/real-dsh-claude-target.test.mjs \
  test/subagent/real-dsh-opencode-parent.test.mjs \
  test/subagent/real-dsh-opencode-target.test.mjs
```

## 边界

- Claude Code / OpenCode 的 driver-backed adapter 通过现有 Driver 创建短生命周期子 DSH
  Session（`origin: subagent`、`parentSession`），以复用模型绑定、Host Tool Bridge、
  审批和 Transcript 投影；任务结束后 dispose。它与 ACP 的纯 ACP Session one-shot 路径不同。
- OpenCode 目标测试依赖本机 OpenCode 2.6.7 可执行文件；不存在时测试明确 skip。
- 本轮不验证 ACP 协议实现、ACP 主会话或 ACP 子代理 adapter；ACP 作为独立 adapter 回归。
