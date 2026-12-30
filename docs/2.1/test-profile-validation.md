# test-profile 稳定性与可行性验证

日期：2026-12-30

## 结论

在真实 DSH `test-profile`（headless CLI）中，ACP Core 作为主会话、以及原生 Core 通过
`subagent_core` 选择 ACP Core 执行子任务，均已端到端跑通。连续 3 轮均为退出码 0，未出现
Session 绑定、链接持久化或子代理结果回传失败。

| 场景 | 轮次 | 退出码 | 耗时 | 结果 |
| --- | --- | --- | --- | --- |
| ACP Core 作为主会话（Pi/pi-acp + 真实模型） | 3/3 | 0 | 6–11s | 输出 `ACP_MAIN_OK` |
| 原生 Core → `subagent_core` → ACP Core 子代理 | 3/3 | 0 | 11–12s | 子代理与父会话输出 `PI_SUBAGENT_OK` |

## 测试环境

- Windows 11，Node.js 25.1.0
- DSH 0.4.0-rc.1（真实 `dsh --profile test-profile`，headless bundle）
- 插件通过 `link:` 挂载到本地开发分支 `feat/acp-agent-core-l3`
- ACP Core：`acp.pi`，启动真实 Pi CLI 的 `pi-acp` ACP 适配器
- 模型：经临时 Pi agent 配置指向可用网关模型（配置位于本机临时目录，未入库）
- 测试 profile 叠加配置：
  - `test-profile-acp-main.yml`：`defaultDriver: acp.pi`
  - `test-profile-acp-pi.yml`：`defaultDriver: native`，启用
    `subagentCoreSelection` 与 `acp.pi.subagent`，并配置 `allowedParentCores: [native]`

测试凭证与临时 Pi 配置只存在于本机，未写入仓库或本报告。

## 执行方式

主会话（每轮执行一次）：

```bash
dsh --profile test-profile \
  --patch <test-profile-acp-main.yml> \
  "Reply with exactly: ACP_MAIN_OK"
```

子代理选择（每轮执行一次）：

```bash
dsh --profile test-profile \
  --patch <test-profile-acp-pi.yml> \
  "Use the subagent_core tool with core acp.pi and this task: Reply with exactly: PI_SUBAGENT_OK. Wait for the subagent result, then reply with its final answer only."
```

## 发现并修复的问题

首次在真实 profile 运行时，`SessionLinkStore.write()` 报错：

```text
Receiver must be an instance of class Session
```

原因：Windows 下 `app.asar` 的短路径（8.3）与长路径被 Node 当作不同 ESM 模块实例加载；
`Session` 的私有品牌检查会拒绝另一个实例创建的 Session。插件静态导入的
`dsh-session-store` 与宿主实际创建 Session 的模块实例不一致。

修复：

- 新增 `src/session-store-host.mjs`：
  - 按 Session 构造函数缓存已解析的宿主 `dsh-session-store` 实例；
  - 遍历宿主包根目录及其 `realpath` 别名；
  - 仍无法匹配时，用一次会在提交前抛错的无效记录探测 Session 自身调用栈，定位真实模块 URL；
  - `createPluginRecordAppender()` 向 ACP 投影提供同步插件记录追加器。
- `src/link-store.mjs` 改用解析后的宿主实例调用 `appendPluginRecord()`。
- ACP `session.mjs` / `driver.mjs` 在 attach facade 前注入 `appendRecord`。

修复后上述 6 轮 test-profile E2E 全部通过。

## 自动化测试

在 `dsh-agent-runtime-dock` 包目录运行完整测试套件（使用 DSH 0.4 解包依赖）：

```text
tests 520
pass  519
fail  0
skipped 1
duration_ms 39384.5675
```

唯一跳过项为需要显式开启的真实 Pi 模型 E2E：
`Set DSH_LIVE_PI_E2E=1, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL and install pi-acp/Pi`。
本次 test-profile 验证已覆盖同等真实链路。

## 边界与后续建议

- 本次验证使用 headless CLI profile，未直接验证 Desktop UI 的交互与展示。
- 子代理完成通知是异步的；本次观测到父模型在等待阶段进行了少量状态查询，最终结果正确回传，
  属于模型侧行为，不是运行时失败。
- Claude/OpenCode 驱动中仍有直接静态导入 `dsh-session-store` 的插件记录写入路径；在当前
  Windows app.asar 短/长路径混用场景下，同类品牌检查风险可能仍然存在，建议后续统一改用
  宿主实例解析辅助函数并补充真实 profile 覆盖。
- `test-profile` 依赖本机 `link:` 路径与临时 Pi 配置，不应作为可移植测试夹具提交。
