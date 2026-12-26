# Changelog

本文件记录 `dsh-agent-runtime-dock` 的版本变更；各阶段设计、验收证据与测试明细统一保留在 `docs/` 下的对应报告中。

## 1.1.1 — 2026-12-26

- **修复空白会话切换 Driver 失败后消息卡在“发送中”**：`createFromData` 在 Driver 预检失败或返回非法 handle 时防御性关闭 `SessionData` 写句柄；失败重绑回滚到原 Driver 时透传 `setup` 并正确恢复 Driver 选择，不再因 `SessionAlreadyOwnedError` 留下无 live Agent 的孤立会话。
- **修复历史会话显示“会话不可用”的相关触发路径**：冷历史会话在内存中尚未加载 Persisted Link 时保持 Driver 选择锁定，服务端拒绝为非空白会话写入 Driver 选择；失败重绑回滚后重新公告 live 会话，客户端可清除 removed 状态。
- **回归测试**：补充 `createFromData` 失败关闭、live handle `setup`/`meta` 跟踪、真实 DSH 宿主插件失败重绑回滚、冷历史会话锁定等用例。

## 1.1.0 — 2026-12-26

- **DSH 宿主版本门禁**：`@deepseek-ai/dsh-agent-loop` 要求 `>=0.3.0-rc.5 <0.4.0-0`；范围外或无法识别版本时 fail-closed，插件拒绝加载（不注册任何服务 / Driver / Factory）。
- **CLI 版本支持范围**：新增共享 `version-support.mjs`，管理台与原生设置页展示各 Runtime 的 CLI 支持范围与已验证版本；检测版本超出范围时明确提示“此版本不适配”。
  - Claude Code：`>=2.1.0 <2.2.0-0`（已验证 `2.1.358`）
  - OpenCode：`>=2.6.7 <2.7.0-0`（已验证 `2.6.7`）
  - Pi：尚未实现，不支持任何版本
- **Agent Runtime 设置页 UI**：默认驱动下拉从原生 `<select>` 改为适配暗色主题的自定义 listbox（portal 定位、键盘导航、ESC / 点击外部关闭、ARIA 状态），驱动卡片展示 CLI 支持范围。
- **文档**：插件 README 精简为当前能力、使用方式与版本范围；版本历史移入 `docs/CHANGELOG.md`。

## 1.0.1 — 2026-12-26

- 对齐 OpenCode / Claude 的 reasoning、工具调用卡片、`tool/call` + `tool/result` 投影与 transcript / activity 重建；共享 tool-card 格式化模块。
- 稳定 live tool-card 测试与既有回归。

## 1.0.0-alpha.1 — 2026-12-26

- 完善 npm 发布元数据与包内容配置（`publishConfig`、`files` 等）。
- 同步 M4-L2.2 模型绑定验收文档状态。

## 1.0.0-alpha.0 — 2026-12-26

首个统一发布，覆盖 M1–M4 已验收能力：

- **M1**：Factory Capture、唯一 `AgentFactory`、Native Driver、Session Link 持久化与恢复。
- **M2**：Runtime Registry、CLI Discovery、八态 Runtime Health、DSH Model Resolver / Adapters、Model Binding、Runtime Launcher、独立 loopback 管理控制台。
- **M3**：`ExternalAgentFacade` 与 OpenCode Driver（`opencode serve` v2 API + SSE、Host Tool Bridge、审批 / 提问 / 输入 / 控制桥、稳定性与故障注入验证）。
- **M4 Claude Driver**：官方 `@anthropic-ai/claude-agent-sdk@0.3.358`；L1、L2.1 Host Tool Bridge、L2.2 模型绑定与推理强度、L2.3 跨进程恢复实现；steer / inject、Question Bridge、图片 / 文件、受控 hooks / MCP / plugins、工具卡片与推理投影。
- **DSH 原生 UI**：`Agent Runtime` 设置页、会话头部 / 输入栏驱动切换 chip 与暗色驱动菜单。

> 详细阶段报告与验收证据见 [`m2/README.md`](./m2/README.md)、[`m3/README.md`](./m3/README.md)、[`m4/README.md`](./m4/README.md) 及 [`01-agent-driver-contract.md`](./01-agent-driver-contract.md)。
