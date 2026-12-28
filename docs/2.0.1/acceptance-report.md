# dsh-agent-runtime-dock 2.0.1 验收报告

> 日期：2026-12-28 · 版本：**2.0.1** · 基线：2.0.0（tag `v2.0.0`）· 范围：生命周期/安全修复、OpenCode 懒启动、Claude 双协议网关 baseURL 兼容与零外部 CLI 支持

## 1. 结论

2.0.1 是 2.0.0（DSH 0.4.0-rc.1 适配版）的补丁版本，兼容原有 Driver 契约与 DSH host 范围 `>=0.4.0-rc.1 <0.5.0-0`。主要变化：

- **资源回收**：OpenCode 创建/恢复/reattach 失败统一释放 DSH handle；detached host 由 driver dispose 直接关闭；Dock invalid handle 和 SessionData 初始化失败路径补齐清理。
- **rebind 归属**：空白会话 rebind 下沉到 `AgentRuntimeDock.rebindBlankSession()`，补 open 失败回滚；plugin 只提供 blank/openData/recreate/isLive hooks。
- **控制面安全**：console-server 无 token fail-closed、`timingSafeEqual`、移除 URL query token；UI API 拒绝跨站/非 JSON 写请求。
- **OpenCode 懒启动**：空白会话切换到 OpenCode 时只做预检/Model Binding 与 lazy Link；第一条消息才创建嵌入式 host/SQLite/event stream/native session，并刷新 Link；未发送直接切走不启动 host。
- **Claude baseURL**：`claudeEndpointCheck` 不再按 URL 形状拒绝端点；任意合法 http(s) baseURL 均可用，适配器归一化尾部 `/v1` 或 `/v1/messages`，由 Claude Code 请求 `<base>/v1/messages`（Anthropic Messages/Claude 消息格式）；仅非法/缺失 endpoint 预检失败，实际连通性由网关响应决定。
- **零外部 CLI**：OpenCode 未检测到 `opencode` CLI 时回退随包 `@opencode/sdk` 2.6.7；Claude 使用随包 Claude Agent SDK；不安装任何外部 CLI 时 Native/Claude/OpenCode 均可工作。
- **契约与文档**：manager 显式保存 `ctx`/`dock`；`boundMaxTokens` 改为 Runtime 通用 hook；DSH 包统一经 `importDshPackage()` 加载；修正 README/AGENTS/docs08 的过时描述。

## 2. 验证

| 检查 | 结果 |
|---|---|
| 默认测试 | **465 tests / 277 pass / 188 skipped / 0 fail** |
| 真实 DSH 0.4.0-rc.1 宿主测试 | **465 tests / 461 pass / 4 skipped / 0 fail** |
| OpenCode 无外部 CLI 回归 | 通过（真实 DSH 宿主 + 随包嵌入式 SDK，PATH/全局 bin 为空仍可创建会话并完成 turn） |
| `npm pack` | 通过，77 files，`dsh-agent-runtime-dock-2.0.1.tgz` |

真实宿主跳过的 4 项仍为依赖 `@earendil-works/pi-ai` 模型目录 / OpenCode CLI 的 E2E 场景。自动化真实宿主测试覆盖 OpenCode 首消息懒启动、lazy Link 刷新、lazy 空白会话恢复、失败 handle 回收、UI/console 安全与 Claude baseURL 归一化；Desktop UI 人工点击验收需重启 DSH 加载新版本后补做。

## 3. 关联文档

- 2.0.0 验收报告：[`../2.0.0/acceptance-report.md`](../2.0.0/acceptance-report.md)
- DSH 0.4 适配报告：[`../0.4/adaptation-report.md`](../0.4/adaptation-report.md)
- 变更记录：[`../CHANGELOG.md`](../CHANGELOG.md)
