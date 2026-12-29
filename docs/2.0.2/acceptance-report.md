# dsh-agent-runtime-dock 2.0.2 验收报告

> 日期：2026-12-29 · 版本：**2.0.2** · 基线：2.0.1（tag `v2.0.1`）· 范围：Claude/OpenCode 运行时版本校验放宽、设置页驱动安装状态小点

## 1. 结论

2.0.2 为 2.0.1 的补丁版本，保持 DSH `>=0.4.0-rc.1 <0.5.0-0` 宿主范围与 Driver 契约不变。

- **运行时版本不再强校验**：Claude Code / OpenCode 的版本范围仅记录已验证版本，不再因版本号拒绝调用；DSH 宿主版本门禁保持不变。OpenCode 移除适配器 `testedVersions` 与 Driver SDK/CLI 版本检查，只要能加载并调用即可启动。
- **驱动安装状态展示**：Agent Runtime 设置页“已注册驱动”卡片在品牌图标旁展示安装状态圆点（已安装绿色 `#22c55e`，未安装灰色 `#6b7280`）；`dsh` Native 始终为已安装，Claude/OpenCode 通过 `AgentRuntimeManager.isRuntimeInstalled()` 的 CLI 可执行文件发现结果判断，不启动进程、不做版本探测。
- **错误提示与文档同步**：更新版本支持元数据、UI 错误提示、README 与 CHANGELOG。

## 2. 验证

| 检查 | 结果 |
|---|---|
| 默认测试 | **466 tests / 278 pass / 188 skipped / 0 fail** |
| 真实 DSH 0.4 宿主定向回归 | `plugin-rebind`、OpenCode no-CLI 均通过（2/2） |
| `npm pack` | 通过，77 files，`dsh-agent-runtime-dock-2.0.2.tgz` |

## 3. 关联文档

- 2.0.1 验收报告：[`../2.0.1/acceptance-report.md`](../2.0.1/acceptance-report.md)
- 2.0.0 验收报告：[`../2.0.0/acceptance-report.md`](../2.0.0/acceptance-report.md)
- 变更记录：[`../CHANGELOG.md`](../CHANGELOG.md)
