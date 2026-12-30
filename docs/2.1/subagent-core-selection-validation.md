# Subagent 自选 Core 通用能力验证

日期：2026-12-30

## 范围

本轮只验证从 ACP 中抽离出的通用能力：

- `SubagentProfile` 规范化与策略校验
- 通用 `CoreSubagentProvider`
- 通用 `subagent_core` 选择器
- `attachSubagentCoreSelection` 注册层
- 通过官方 `ctx.subagents` / `ctx.tools` 的真实激活链路

验证对象不依赖 ACP：通用测试不导入任何 `src/drivers/acp/*` 模块，也不启动 ACP 进程。
ACP 仅作为其中一个可选 adapter，另行回归，不作为本结论的依据。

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

### 2. 真实 DSH 官方 Subagent 运行时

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

结果：通过（301ms）。

### 3. 完整测试套件

见下一节；通用能力相关测试均包含在包测试内。

## 执行命令

```bash
cd dsh-agent-runtime-dock
DSH_NODE_MODULES=<dsh-0.4 node_modules> node --test \
  test/subagent/core-subagent.test.mjs \
  test/subagent/real-dsh-generic.test.mjs
```

## 边界

- 通用能力目前通过 `attachSubagentCoreSelection` 暴露，插件入口仍只为 ACP Core 组装
  adapter；其他 Core 类型需要各自的 adapter 后复用同一注册层。
- 本轮不验证 ACP 协议实现、ACP 主会话或 ACP 子代理 adapter。

## 附：ACP 适配器回归（不属于本轮通用能力验证）

上一轮曾在真实 `test-profile` 中跑过 ACP 主会话与 ACP 子代理，结果为各 3/3 成功。
该结果只说明 ACP adapter 可用，不能作为“通用 subagent 自选 Core 能力”的验证依据。
相关 ACP adapter 测试已从通用测试文件移出，放到
`dsh-agent-runtime-dock/test/drivers/acp-core.test.mjs`。
