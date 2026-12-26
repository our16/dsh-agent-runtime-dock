# dsh-agent-runtime-dock

[中文](./README.md) | [English](./README.en.md)

DeepSeek Harness (DSH) 0.3 的 Agent Runtime 插件：在同一个 DSH 会话入口中按会话选择 **DSH 原生**、**Claude Code** 或 **OpenCode** 驱动；模型配置与凭证仍由 DSH 统一提供。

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
- **管理与诊断**：DSH 设置页 `Agent Runtime` 可选择默认驱动并查看驱动信息；独立管理控制台展示 Runtime 状态、CLI 版本范围与已验证版本，版本超出范围时明确提示“此版本不适配”。
- **安全边界**：模型 / provider / endpoint / 凭证不写入 Runtime 配置；凭证不进入 argv、普通文件、日志或 session link。

**已知限制**

- Pi Driver 尚未实现。
- 真实认证探针未实现：认证默认显示未知；运行测试只做启动 / 版本探针，不发送模型 API 请求。
- Host Tool 仅支持 text-only 结果；不支持并行 host tool 调用（`parallelCalls: false`）与 `additionalContexts`。
- 跨进程恢复的真实 OS 重启场景仍待人工验收；更细的验证边界见文档。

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
- [架构与 M2 文档索引](../docs/m2/README.md)
- [M3 OpenCode 验收报告](../docs/m3/m3-acceptance-report.md)
- [M4 Claude Driver 文档索引](../docs/m4/README.md)
- [Agent Driver 契约](../docs/01-agent-driver-contract.md)

MIT License
