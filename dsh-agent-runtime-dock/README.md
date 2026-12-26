# dsh-agent-runtime-dock

[中文](./README.md) | [English](./README.en.md)

DeepSeek Harness (DSH) 0.3 的 Agent Runtime 插件：在同一个 DSH 会话入口中按会话选择 **DSH 原生**、**Claude Code** 或 **OpenCode** 驱动；模型配置与凭证仍由 DSH 统一提供。

> 当前版本：**1.4.0**。变更见 [CHANGELOG](../docs/CHANGELOG.md)，验证与已知限制见 [1.4.0 验收报告](../docs/1.4/acceptance-report.md)。

## 当前支持

**宿主版本**：DeepSeek Harness 0.3.x，要求 `@deepseek-ai/dsh-agent-loop` 满足 `>=0.3.0-rc.5 <0.4.0-0`。版本超出范围或无法识别时插件拒绝加载（不注册任何服务 / Driver / Factory）。

| 驱动 | Runtime | CLI 支持范围 | 已验证版本 | 说明 |
|---|---|---|---|---|
| `dsh`（默认） | DSH Native | `>=0.3.0-rc.5 <0.4.0-0` | `0.3.0-rc.5` | 代理官方 Agent Loop |
| `claude` | Claude Code（官方 Agent SDK `0.3.358` 内嵌 `2.1.358`） | `>=2.1.0 <2.2.0-0` | `2.1.358` | 可用 |
| `opencode` | OpenCode（官方嵌入式 `@opencode/sdk` 2.6.7） | `>=2.6.7 <2.7.0-0` | `2.6.7` | 可用；其他版本未单独验证，适配器默认 fail-closed |
| `pi` | Pi | — | — | 尚未实现，不支持 |

**已支持的能力**

- **按会话路由**：一个 Session 只运行一个 Agent Loop；默认驱动用于新会话，未开始 turn 的会话可切换，开始后锁定。
- **Claude Driver**：流式文本 / 推理 / 工具卡片、Host Tool Bridge、审批与提问桥接、图片 / 文件输入、steer / inject、DSH 模型与推理强度绑定；受控 hooks / MCP / plugins 为部分支持。
- **OpenCode Driver**：每个 DSH 会话独立嵌入式 `@opencode/sdk` 宿主（无子进程 / 本地端口 / HTTP SSE）、DSH 模型与凭证隔离注入、审批与提问桥接、Host Tool Bridge、图片 / 文件输入、steer / interrupt；与 Claude Driver 共同继承标准 `StandardAgentDriver` 基础接口。
- **恢复语义与模型切换（1.4.0）**：历史会话恢复使用**最近一次成功提交的 Model Binding**；当前进程内 `model.select` 立即生效、切换失败可在下一 turn 重试；未提交或失败的历史 `model/selection` 不会跨重启重试，也不跟随 DSH 默认模型变化。已有 Binding 的历史会话在 DSH 当前默认模型变化 / 不可解析时仍可恢复（Binding-first；仅同模型身份且 `secretRef` 变化时刷新凭证引用）。显式配置刷新通过 `manager.refreshSessionModelBinding()` 提供（仅管理 API，无 UI/HTTP 入口）。
- **官方 `Agent` 完整表面（1.4.0）**：`ExternalAgentFacade` 提供持久 `inbox`（由 `agent/inbox/spliced` 折叠、与宿主官方投影一致、跨重启保留）、`followup/steer/inject/send` 路由、`cancel(..., { keepInbox })`、`whenIdle`、`runMaintenance` 与只读实时 `options`；Claude/OpenCode 均声明 `lifecycle.maintenance: true`。
- **OpenCode 能力（1.4.0）**：同一 provider / endpoint / 凭证 / package 且目标模型已预置时，切换复用当前嵌入式宿主（不重建宿主、不复制 SQLite），其它情况安全重建；`reasoningEffort` 的 `low/high/max` 映射到 `model.variants`（`models.effort: true`），其它值 fail-closed；原生工具 / 原生审批支持 callId 关联（`permissions.callIdCorrelation: true`，兼容等级 L2）。
- **新会话选择驱动（1.4.0）**：`RuntimeModelResolver` 在既有来源无 endpoint 时 best-effort 读取已安装 `@earendil-works/pi-ai` catalog 的 per-model endpoint（如 `opencode-go/deepseek-v4.1-flash@high`）；OpenCode 支持 `opencode-go` 与协议选择。选择失败时 UI API 返回可操作中文 `hint`，Settings 与会话驱动 chip 显示可见、可关闭的提示，而非只有 `⚠`。
- **临时 / 状态目录 GC（1.4.0）**：启动时仅清理带插件所有权标记、超过 TTL 且 owner 进程已退出的临时目录，以及过期 `*.tmp-<pid>` / 未被引用的空 state 目录；不删有效会话目录、未标记目录或非插件目录。`state-gc.mjs` 另提供受控 `cleanupSessionState()`（DSH Session 不存在且无 live handle 才删除）。
- **管理与诊断**：DSH 设置页 `Agent Runtime` 可选择默认驱动并查看驱动信息；独立管理控制台展示 Runtime 状态、CLI 版本范围与已验证版本，版本超出范围时明确提示“此版本不适配”。诊断字段：`runtime.snapshot()` 的 `ignoredPendingSelection`、恢复返回的 `credentialRefresh`、OpenCode `hostCatalog` 与 Link/snapshot 的 `configFingerprint`、UI 错误 `hint`（均不含 secret）。
- **安全边界**：模型 / provider / endpoint / 凭证不写入 Runtime 配置；凭证不进入 argv、普通文件、日志或 session link。

**已知限制**

- Pi Driver 尚未实现。
- 真实认证探针未实现：认证默认显示未知；运行测试只做启动 / 版本探针，不发送模型 API 请求。真实 Provider smoke 仍需显式临时凭据，无凭据时标记 BLOCKED（不伪造 PASS）；O5/O6/O9 证据来自本地 mock LLM / MCP。
- Host Tool 仅支持 text-only 结果；不支持并行 host tool 调用（`parallelCalls: false`）与 `additionalContexts`。OpenCode 的 `callIdCorrelation` 仅覆盖原生工具 / 原生审批；MCP Host Tool 无原生 callId，保留 `ocCallId: null` / `ocCallIdBinding: 'unavailable'` 与独立 `dshCallId`（不按 name/FIFO 配对）。
- Claude Code 只支持 Anthropic Messages 协议端点；DSH 当前模型为 OpenAI 协议（如 `opencode-go/deepseek-v4.1-flash`）时选 Claude 会 fail-closed 并给出提示（回滚 native 后仍可发送）；可改用 OpenCode / dsh 或 Anthropic 协议模型。
- OpenCode `reasoningEffort` 仅开放已实测的 `low/high/max`；`off/minimal/medium/xhigh` 等 fail-closed；真实上游 Provider 是否接受对应字段未做付费验证。
- O5 多模型复用仅限同 provider / endpoint / 凭证 / package 且目标模型已预置；跨 provider、未预置模型或凭证变化仍重建宿主。O7 显式刷新仅管理 API，无 UI/HTTP 入口。
- GC 不会自动删除历史生产残留目录；`cleanupSessionState()` 尚未接入 DSH 会话删除事件（当前作为导出 API 显式使用）；`node:test` 下启动 GC 默认关闭。`wake()` 在 rc.5 宿主不存在，facade 不定义。
- 兼容等级：Claude L2、OpenCode L2（非 L3 认证）。跨进程恢复的真实 OS 重启场景仍待人工验收；更细的验证边界见文档。

## 如何使用

1. **安装并启用**：在 DSH 0.3.x Profile 中安装 / 启用本包（npm 包 `dsh-agent-runtime-dock`，本地开发可使用 `link:`），并将其加入 Profile 的 `dsh.profile.bundles`。插件自带的 `dsh.bundle.patch` 会禁用官方 `agent-loop` 行并接管唯一 `AgentFactory`。
2. **准备 Runtime**：
   - `dsh`：无需额外安装，直接使用 DSH 自身能力。
   - `claude`：使用插件依赖的官方 SDK（`@anthropic-ai/claude-agent-sdk@0.3.358`）；在 DSH 中配置可用模型与凭证。
   - `opencode`：使用随包依赖的官方嵌入式 SDK（`@opencode/sdk@2.6.7`）执行；同时确保本地 `opencode` CLI（建议 `2.6.7`）可从 `PATH` 发现或配置自定义路径，用于 Runtime 版本识别与验证门禁；模型与凭证同样由 DSH 提供。
3. **选择驱动**：打开 DSH 设置 → `Agent Runtime` 选择默认驱动；也可在会话头部 / 输入栏的驱动切换器为当前会话选择驱动。
4. **查看状态（可选独立控制台）**：在 Dock 配置中启用 loopback 管理控制台：

```yaml
- id: agent-runtime-dock
  config:
    management:
      console:
        enabled: true
        host: '127.0.0.1'
        port: 47321
        token: '<local-management-token>'   # 可选；建议设置
```

控制台地址由 `agentRuntimeConsole` 服务提供；默认关闭，仅绑定 loopback。

## 环境要求

- Node.js >= 24
- DeepSeek Harness 0.3.x（`@deepseek-ai/dsh-agent-loop` `>=0.3.0-rc.5 <0.4.0-0`）
- 按需准备 Claude Code 官方 SDK、OpenCode 嵌入式 SDK（均为随包依赖）及 OpenCode CLI 版本探测路径

## 文档与许可

- [版本变更记录](../docs/CHANGELOG.md)（历史版本与详细验证报告统一放在 `docs/`）
- [1.4.0 验收报告](../docs/1.4/acceptance-report.md)（含 Spike 结论与验证记录）
- [Agent Driver 接口标准](../docs/protocol/agent-driver-interface.md) / [事件映射标准](../docs/protocol/agent-event-mapping.md) / [标准 Agent Driver 接口定义](../docs/10-standard-agent-driver-interface.md)
- [架构与 M2 文档索引](../docs/m2/README.md)
- [M3 OpenCode 验收报告](../docs/m3/m3-acceptance-report.md)
- [M4 Claude Driver 文档索引](../docs/m4/README.md)
- [Agent Driver 契约](../docs/01-agent-driver-contract.md)

MIT License
