# M2 · Runtime Management UI Specification

## 1. 状态与范围（先写结论）

| 项 | 状态 |
|---|---|
| 暗色 Runtime 管理中心页面（独立控制台） | **已实现**：`ui/console.html`，由 loopback HTTP 服务 `src/management/console-server.mjs` 提供，调用真实 Management API |
| 页面分区：总览统计、Runtime 列表、详情（CLI 环境 / 模型配置 / Runtime 配置 / 日志与诊断 / 模型兼容性） | **已实现** |
| 重新检测、手动检测、启用/禁用、自定义路径/参数/环境变量/超时/退出策略/自动检测升级、运行测试、日志查看、令牌访问 | **已实现** |
| 模型配置只读展示（来源 DSH、当前模型、Endpoint、凭证状态、参数映射/不兼容原因） | **已实现** |
| **DSH 设置中一级入口 `Agent Runtime`（`settings.section` 客户端插件）** | **尚未实现** |
| 移动端/窄屏适配 | 已实现基础响应式（<860px 单列） |

### 为什么 DSH 原生设置页尚未实现（如实说明）

`@deepseek-ai/dsh-client-ui-settings` 的原生设置页需要：

1. 一个 DSH Remote 命名空间（Host API + 客户端 `remote.<namespace>`）来传递 Management API 数据（现有 `dsh-api-remotes` 的 Remote 命名空间是固定的：settings/credentials/llm/models/pluginManager 等，本包尚无自己的 Remote 命名空间）；
2. 一个构建后的浏览器 bundle（`dsh.client` + `./client` 导出，遵循 `window.__ModuleLoader__.load({id, factory(require) {...}})` 格式，并使用 DSH 客户端 slot/React/locale/configForms 等共享模块）；
3. 与 `dsh-client-ui-settings` 的 `settings.section` slot 合约对齐，以及 `dsh.client.inject` 声明。

M2 为避免在未验证 DSH 客户端 Remote/构建协议的情况下伪造一个“能设置但拿不到数据”的页面，先实现**独立的、调用真实 Management API 的控制台**，并把它作为后续 DSH 设置页的 UI/交互原型。进入 `settings.section` 的剩余工作见 `m3-roadmap.md`。

## 2. 已实现的控制台

### 2.1 启动方式

在 Profile 用户层覆盖 Dock 行配置（示例）：

```yaml
- id: agent-runtime-dock
  config:
    nativeDriverId: native
    defaultDriver: native
    maxParallelToolCalls: 1
    sessionDrivers: {}
    management:
      persist: true
      autoDetectOnStart: false
      console:
        enabled: true
        host: '127.0.0.1'
        port: 47321
        token: 'choose-a-local-token'
```

- 服务 URL 通过 Cordis 服务 `ctx.get('agentRuntimeConsole')` 暴露（`{url, host, port}`）；也可用固定 `port` 直接打开。
- 默认 `console.enabled: false`，避免无意开启本地端口；绑定固定为 loopback `127.0.0.1`。
- 如配置 `token`，页面首次请求 401 时提示输入；令牌通过 `x-management-token` 头发送，不写入 URL（支持 `?token=` 仅作为显式便捷入口，注意本机浏览器历史）。
- 页面无外部网络依赖（无 CDN/字体），CSP `default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'`。

### 2.2 页面结构

与需求示意一致：

1. **顶部**：`Agent Runtime / 管理中心`、说明“DSH 是唯一模型配置来源”、`重新检测`、`刷新模型配置` 按钮。
2. **三个统计卡**：Runtime 总数、可用 CLI（非 `not_installed`）、待配置/未就绪。
3. **Runtime 列表**（左）：
   - 名称、状态徽章（未安装/已检测/版本不兼容/认证未知/需要认证/模型不兼容/运行错误/已就绪）；
   - `CLI · v版本 / 尚未检测到`、`模型由 DSH 提供`、RuntimeMode、Driver 是否注册。
4. **Runtime 详情**（右）：
   - **A. CLI 环境**：安装状态、版本、执行路径、发现来源、可执行性、认证状态（未知时提示做运行测试）、重复安装候选、Driver 注册、Runtime Mode/支持模式；操作按钮：`检测 CLI`、`运行测试`、`启用/停用`、`填入自定义路径`。
   - **B. 模型配置（DSH 唯一来源）**：DSH 全局模型、Provider/Model、Endpoint、凭证状态（只显示引用名与是否配置）、参数、配置版本；Adapter 验证状态、模型兼容性、参数映射/不兼容原因。
   - **C. Runtime 配置**：自定义路径、超时、退出策略、自定义启动参数（每行一个）、环境变量覆盖（`KEY=VALUE`）、自动检测升级；提示“高级设置不能覆盖 DSH 模型配置”；保存按钮。
   - **D. 日志与诊断**：`管理日志`（检测、配置更新、启动/退出、连接测试等，已脱敏）；最近事件。
5. **模型兼容诊断**：已融合在 B 区，展示 provider/endpoint/model/credential/tool/stream/context/parameters 检查原因；未单独再做一个三级页面。

### 2.3 前端安全

- 所有动态内容通过 `textContent` 或统一 `escapeHtml`（`& < > " '`）插入，避免 API 返回内容注入 HTML。
- 不展示任何密钥值；UI 只读取 API 返回的安全快照。
- 前端不直接访问文件系统/不执行任意命令；所有操作经 HTTP API。
- 错误 banner/toast 展示服务端错误消息，不包含密钥。

## 3. HTTP API（由控制台使用）

完整定义见 `api-contract.md`；控制台使用：

- `GET /`（UI）
- `GET /api/management/runtimes[?refresh=1]`
- `POST /api/management/detect`
- `GET /api/management/runtimes/:id`
- `POST /api/management/runtimes/:id/probe`
- `POST /api/management/runtimes/:id/enable`
- `PATCH /api/management/runtimes/:id/config`
- `POST /api/management/runtimes/:id/test-connection`
- `GET /api/management/runtimes/:id/logs`
- `GET /api/management/model`

**不暴露** `prepareLaunch()`（含子进程 env/密钥）或任何 `launchRuntime` 原始句柄。

## 4. 待办（M3 · 进入 DSH 原生设置页）

1. 在 Host 侧提供稳定的 Remote 命名空间（例如 `management`/`agentRuntime`）或在 DSH 允许的扩展点注册控制器；将 `AgentRuntimeManager` 只读/操作 API 映射为 Remote 方法（使用现有 DSH Remote 协议与权限校验）。
2. 将 `ui/console.html` 的交互迁移为 `dsh-client-ui-settings` 的 `settings.section` 注册（`id: 'agent-runtime'`, `label: 'Agent Runtime'`），使用 `ctx.slots.inject('settings.section', ...)`、`ctx.locale`、DSH primitives（与 `dsh-client-ui-settings-models`/`agent-loop` 相同模式）。
3. `json`/`dsh.client` 构建：生成 `lib/client.js` 的 `window.__ModuleLoader__.load(...)` bundle，声明 `dsh.client.platform='web'`、`inject` 列表。
4. 在独立 Desktop/Web 测试 Profile 中验证设置页实际渲染、错误状态、token/权限、响应式与可访问性。
