# dsh-agent-runtime-dock

[中文](./README.md) | [English](./README.en.md)

DeepSeek Harness (DSH) 0.4 的 Agent Runtime 插件：在同一个 DSH 会话入口中按会话选择 **DSH 原生**、**Claude Code** 或 **OpenCode** 驱动；模型配置与凭证仍由 DSH 统一提供。

> 当前版本：**2.1.1**。变更见 [CHANGELOG](../docs/CHANGELOG.md)，验证与已知限制见 [2.1 验证报告](../docs/2.1/subagent-core-selection-validation.md)。

仓库：<https://github.com/our16/dsh-agent-runtime-dock/tree/main/dsh-agent-runtime-dock> · npm：<https://www.npmjs.com/package/dsh-agent-runtime-dock>

## 当前支持

**宿主版本**：DeepSeek Harness 0.4.x，要求 `@deepseek-ai/dsh-agent-loop` 满足 `>=0.4.0-rc.1 <0.5.0-0`。版本超出范围或无法识别时插件拒绝加载（不注册任何服务 / Driver / Factory）。

| 驱动 | Runtime | 版本要求 | 已验证版本 | 说明 |
|---|---|---|---|---|
| `dsh`（默认） | DSH Native | `>=0.4.0-rc.1 <0.5.0-0` | `0.4.0-rc.1` | 代理官方 Agent Loop |
| `claude` | Claude Code（官方 Agent SDK `0.3.358` 内嵌 `2.1.358`） | 不校验（只要可调用） | `2.1.358` | 可用；不因版本号拒绝调用 |
| `opencode` | OpenCode（官方嵌入式 `@opencode/sdk` 2.6.7） | 不校验（只要可调用） | `2.6.7` | 可用；不因版本号拒绝调用，未安装 CLI 时用随包 SDK |
| `pi` | Pi | — | — | 尚未实现，不支持 |

**已支持的能力**

- **Subagent 自选 Core Loop（2.1.0）**：父会话（Native / Claude / OpenCode）可以通过 `subagent_core` 选择工具把子任务委托给其他已注册 Core（Claude Code / OpenCode），官方 `ctx.subagents` 负责 activation 生命周期、容量与完成通知；每个 Core 的场景说明（`whenToUse` / `avoidWhen`）写入工具描述，供模型显式选择，硬校验失败不自动换 Core。设置页驱动卡片提供「允许作为子代理」开关，支持父 Core 白名单 `allowedParentCores`。验证见 [2.1 验证报告](../docs/2.1/subagent-core-selection-validation.md)。
- **2.0.5 更新**：新增 DSH 大鲸鱼领队 + 外部 Core 小鲸鱼漩涡插件图标；规则见 [图标更新指南](../docs/icon-update-guide.md)。
- **2.0.2 更新**：Claude/OpenCode 运行时版本不强制校验（只要可调用）；设置页已注册驱动卡片显示绿/灰安装状态点。
- **2.0.1 修复**：失败资源回收、rebind 下沉与回滚、控制台/UI API 安全、OpenCode 空白会话懒启动、Claude 任意 http(s) baseURL 请求 `/v1/messages`、未安装外部 CLI 的 OpenCode SDK 兜底。
- **DSH 0.4 适配与实机修复（2.0.0）**：支持 DSH `>=0.4.0-rc.1 <0.5.0-0`（不再兼容 0.3）；适配 `AgentFactory.start`、`ctx.agents.resume` 与 `Agent.wake()`；AskUserQuestion 使用 `wait.callId` 提问卡片；排队/steer 消息在 Facade next-step claim 后写入 `user/message`，聊天记录正常显示。
- **按会话路由**：一个 Session 只运行一个 Agent Loop；默认驱动用于新会话，未开始 turn 的会话可切换，开始后锁定。
- **Claude Driver**：流式文本 / 推理 / 工具卡片、Host Tool Bridge、审批与提问桥接、图片 / 文件输入、steer / inject、DSH 模型与推理强度绑定；受控 hooks / MCP / plugins 为部分支持。
- **OpenCode Driver**：每个 DSH 会话独立嵌入式 `@opencode/sdk` 宿主（无子进程 / 本地端口 / HTTP SSE）、DSH 模型与凭证隔离注入、审批与提问桥接、Host Tool Bridge、图片 / 文件输入、steer / interrupt；与 Claude Driver 共同继承标准 `StandardAgentDriver` 基础接口。
- **恢复语义与模型切换（1.4.0）**：历史会话恢复使用**最近一次成功提交的 Model Binding**；当前进程内 `model.select` 立即生效、切换失败可在下一 turn 重试；未提交或失败的历史 `model/selection` 不会跨重启重试，也不跟随 DSH 默认模型变化。已有 Binding 的历史会话在 DSH 当前默认模型变化 / 不可解析时仍可恢复（Binding-first；仅同模型身份且 `secretRef` 变化时刷新凭证引用）。显式配置刷新通过 `manager.refreshSessionModelBinding()` 提供（仅管理 API，无 UI/HTTP 入口）。
- **官方 `Agent` 完整表面（1.4.0）**：`ExternalAgentFacade` 提供持久 `inbox`（由 `agent/inbox/spliced` 折叠、与宿主官方投影一致、跨重启保留）、`followup/steer/inject/send` 路由、`cancel(..., { keepInbox })`、`whenIdle`、`runMaintenance` 与只读实时 `options`；Claude/OpenCode 均声明 `lifecycle.maintenance: true`。
- **OpenCode 能力（1.4.0）**：同一 provider / endpoint / 凭证 / package 且目标模型已预置时，切换复用当前嵌入式宿主（不重建宿主、不复制 SQLite），其它情况安全重建；`reasoningEffort` 的 `low/high/max` 映射到 `model.variants`（`models.effort: true`），其它值 fail-closed；原生工具 / 原生审批支持 callId 关联（`permissions.callIdCorrelation: true`，兼容等级 L2）。
- **新会话选择驱动（1.4.0）**：`RuntimeModelResolver` 在既有来源无 endpoint 时 best-effort 读取已安装 `@earendil-works/pi-ai` catalog 的 per-model endpoint（如 `opencode-go/deepseek-v4.1-flash@high`）；OpenCode 支持 `opencode-go` 与协议选择。选择失败时 UI API 返回可操作中文 `hint`，Settings 与会话驱动 chip 显示可见、可关闭的提示，而非只有 `⚠`。
- **驱动切换、图标与 OpenCode 预热（1.5.0 / 1.5.1）**：Claude Code 使用 `opencode-go/*` 模型时自动经 OpenCode Go 的 Anthropic Messages 网关（OpenCode 官方文档：Console 为 Go 模型转译）；仅 Claude 启动视图映射，DSH provider/model/参数/凭证引用与 Binding 快照不变；网关环境注入 `ANTHROPIC_AUTH_TOKEN` 并把 `ANTHROPIC_MODEL` 与 `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL` 设为所选 Go 模型。驱动/core 选择器（chip、菜单、Settings 默认驱动与驱动卡片/会话列表）显示内联品牌图标：`dsh`=DeepSeek 蓝色鲸鱼、`claude`=Claude 星芒、`opencode`=OpenCode mark。**1.5.1 起切换驱动不再整页重载**：客户端在 `session-driver` 请求前标记 Session，仅对本插件 rebind 触发的 DSH 客户端 Session 移除保留 per-session projection store（特征检测；其他移除不变），重建后的 baseline/control frames 写回同一 store，模型选择器既有 projection face 原地更新；若 DSH 客户端内部结构不符则回退到 1.5.0 的 guarded reload + `sessionStorage` 提示恢复。插件启动后约 800 ms 在后台预热 `@opencode/sdk` 导入（仅模块，不创建 host；`node:test` 默认关闭，可用 `openCode.prewarm` / `openCode.prewarmDelayMs` 配置）；隔离实测首次 `native → opencode` 2885 ms → 602 ms，热切换 246–290 ms。
- **Claude 续跑/流式与 OpenCode 切换修复（1.5.2）**：恢复会话排空后台任务产生的 `task-notification` result、以及 steer 后 `queued_turn_count > 0` 的中间结果不再关闭 DSH turn / query，排队提示不会丢失（中间结果保留为 raw 诊断）；同一 API 响应（相同 `message.id`）的逐 block 流式 `assistant` 事件合并为一个 step / `assistant/message`，全部工具调用一起声明，不再产生虚假工具失败。OpenCode 最近检测结果 5 分钟内可复用（配置或可执行文件变化即失效），空白会话 rebind 不再阻塞等待 Host Tool MCP 握手（首个 `send()` 前等待就绪），客户端首次 `/state` 轮询触发一次后台检测预热；启动 GC 仅扫描 `dsh-runtime-launch-*` 目录。
- **临时 / 状态目录 GC（1.4.0）**：启动时仅清理带插件所有权标记、超过 TTL 且 owner 进程已退出的临时目录，以及过期 `*.tmp-<pid>` / 未被引用的空 state 目录；不删有效会话目录、未标记目录或非插件目录。`state-gc.mjs` 另提供受控 `cleanupSessionState()`（DSH Session 不存在且无 live handle 才删除）。
- **管理与诊断**：DSH 设置页 `Agent Runtime` 可选择默认驱动并查看驱动信息；独立管理控制台展示 Runtime 状态、CLI 版本范围与已验证版本，版本超出范围时明确提示“此版本不适配”。诊断字段：`runtime.snapshot()` 的 `ignoredPendingSelection`、恢复返回的 `credentialRefresh`、OpenCode `hostCatalog` 与 Link/snapshot 的 `configFingerprint`、UI 错误 `hint`（均不含 secret）。
- **安全边界**：模型 / provider / endpoint / 凭证不写入 Runtime 配置；凭证不进入 argv、普通文件、日志或 session link。

**已知限制**

- Pi Driver 尚未实现。
- 真实认证探针未实现：认证默认显示未知；运行测试只做启动 / 版本探针，不发送模型 API 请求。真实 Provider smoke 仍需显式临时凭据，无凭据时标记 BLOCKED（不伪造 PASS）；O5/O6/O9 证据来自本地 mock LLM / MCP。
- Host Tool 仅支持 text-only 结果；不支持并行 host tool 调用（`parallelCalls: false`）与 `additionalContexts`。OpenCode 的 `callIdCorrelation` 仅覆盖原生工具 / 原生审批；MCP Host Tool 无原生 callId，保留 `ocCallId: null` / `ocCallIdBinding: 'unavailable'` 与独立 `dshCallId`（不按 name/FIFO 配对）。
- Claude Code 需要可用的 Anthropic Messages 端点：`deepseek-official` 等 Anthropic 端点模型可直接使用；`opencode-go/*` 官方端点（`opencode.ai/inference/go/*`）由 Claude 适配器自动改走 OpenCode Go 的 Anthropic 网关（沿用 DSH 的 provider/model/参数/凭证）。`reasoningEffort` 仍由 DSH 传入，但上游网关对部分模型可能忽略 `output_config.effort`（如 `deepseek-v4.1-flash`，见 anomalyco/opencode#60530）。`opencode-go` 使用自定义非官方 endpoint 或其它仅 OpenAI/Google 的 provider 时仍 fail-closed（`CHECK_ENDPOINT`）并回滚 native；真实 OpenCode Go 网关调用未在本版本用付费凭据自动验证。任意有效的 http(s) baseURL 都可作为 Claude Code 的 base URL：适配器会归一化尾部 `/v1` 或 `/v1/messages`，由 Claude Code 请求 `<base>/v1/messages`（Anthropic 消息格式）；LiteLLM / OneAPI / new-api 等双协议网关不再因 URL 形状被误拒，实际连通性由真实请求决定，仅非法 http(s) URL（如缺失或非 http(s)）在预检 fail-closed。该检查不依赖任何外部 CLI。
- 驱动切换不再整页重载，但保留对 DSH 客户端内部字段（`sessions.manager.projectionStores` / `handleSessionRemoved`）的特征检测补丁来保留 projection store（0.4 已将删除逻辑改为 `discardRemovedProjections`，升级后需实机回归）；已做特征检测，内部结构不符时自动回退到整页重载（模型选择器仍正确，但会出现 “Loading plugins…” loading）。OpenCode SDK 预热在启动后约 800 ms 于后台进行（仅生产默认开启；`node:test` 默认关闭），不创建 host/DB；真正的首次切换仍包含 host 创建耗时。
- OpenCode `reasoningEffort` 仅开放已实测的 `low/high/max`；`off/minimal/medium/xhigh` 等 fail-closed；真实上游 Provider 是否接受对应字段未做付费验证。
- O5 多模型复用仅限同 provider / endpoint / 凭证 / package 且目标模型已预置；跨 provider、未预置模型或凭证变化仍重建宿主。O7 显式刷新仅管理 API，无 UI/HTTP 入口。
- GC 不会自动删除历史生产残留目录；`cleanupSessionState()` 尚未接入 DSH 会话删除事件（当前作为导出 API 显式使用）；`node:test` 下启动 GC 默认关闭。`wake()` 已按 DSH 0.4 `Agent.wake()` 语义实现（排队消息恢复）。
- 兼容等级：Claude L2、OpenCode L2（非 L3 认证）。跨进程恢复的真实 OS 重启场景仍待人工验收；更细的验证边界见文档。

## 如何使用

1. **安装并启用**：在 DSH 0.4.x Profile 中安装 / 启用本包（npm 包 `dsh-agent-runtime-dock`，本地开发可使用 `link:`），并将其加入 Profile 的 `dsh.profile.bundles`。插件自带的 `dsh.bundle.patch` 会禁用官方 `agent-loop` 行并接管唯一 `AgentFactory`。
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
- DeepSeek Harness 0.4.x（`@deepseek-ai/dsh-agent-loop` `>=0.4.0-rc.1 <0.5.0-0`）
- 按需准备 Claude Code 官方 SDK、OpenCode 嵌入式 SDK（均为随包依赖）及 OpenCode CLI 版本探测路径；外部 CLI 为可选安装，未安装不影响插件加载及 Native/Claude 使用

## 文档与许可

- [版本变更记录](../docs/CHANGELOG.md)（历史版本与详细验证报告统一放在 `docs/`）
- [图标更新指南](../docs/icon-update-guide.md)（当前图标参数、新增 Core 的更新流程与发布规则）
- [2.0.2 验收报告](../docs/2.0.2/acceptance-report.md)（版本放宽与安装状态点）；[2.0.1 报告](../docs/2.0.1/acceptance-report.md)（生命周期、安全、懒启动与 baseURL 修复）；[2.0.0 报告](../docs/2.0.0/acceptance-report.md)（DSH 0.4 适配）；[0.4 适配报告](../docs/0.4/adaptation-report.md)、[1.5.2 报告](../docs/1.5.2/acceptance-report.md) 为历史/配套记录
- [Agent Driver 接口标准](../docs/protocol/agent-driver-interface.md) / [事件映射标准](../docs/protocol/agent-event-mapping.md) / [标准 Agent Driver 接口定义](../docs/10-standard-agent-driver-interface.md)
- [架构与 M2 文档索引](../docs/m2/README.md)
- [M3 OpenCode 验收报告](../docs/m3/m3-acceptance-report.md)
- [M4 Claude Driver 文档索引](../docs/m4/README.md)
- [Agent Driver 契约](../docs/01-agent-driver-contract.md)

MIT License — 见 [LICENSE](./LICENSE)。
