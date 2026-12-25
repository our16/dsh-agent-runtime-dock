# M2 · Runtime Management Architecture

## 1. 目标与边界

M2 在现有 `dsh-agent-runtime-dock` 上增加 **Runtime Management 层**，为后续 Claude / OpenCode / Pi Driver 提供统一基础设施：

- 统一发现、检测、配置本机 Agent CLI；
- 让 **DSH 成为唯一模型配置来源**，把 DSH 当前模型配置转换为各 CLI 可消费的启动参数/环境/隔离临时配置；
- 让管理状态、模型兼容性、凭证注入、进程生命周期可独立测试与审计。

**M2 不做**：完整 Claude/OpenCode/Pi Driver、Host Tool Bridge、L2 验收（这些属于后续阶段，见 `m3-roadmap.md`）。M2 只产出基础设施、OpenCode 适配性 Spike 与 fail-closed 的适配器骨架。

## 2. 分层架构

```text
DSH Desktop / Web / CLI
        │
        ▼
AgentRuntimeManagement (Management API service)
  ├─ Runtime Registry        管理配置（非模型配置）：启用、自定义路径、额外参数、安全环境变量、超时、退出策略
  ├─ CLI Discovery            PATH / Windows npm,pnpm 全局目录 / 自定义路径 / 已注册路径 / 重复安装识别
  ├─ Runtime Health          八态状态机：安装、可执行、版本、认证、模型、Adapter、Driver 分离
  ├─ Model Resolver          读取 DSH 当前模型选择/模型元数据/provider 配置/设置/凭证引用 → ResolvedModelConfig
  ├─ Model Adapters          Claude / OpenCode / Pi 的模型配置转换与兼容性声明（不读密钥）
  ├─ Model Binding           Session 模型绑定策略（新建/恢复/切换/凭证引用刷新/不兼容阻止）
  └─ Runtime Launcher        隔离进程：清洗环境、临时配置、凭证仅入 env、超时/中止、树杀、输出脱敏、清理
        │
        ▼
Driver Registry / Dock 唯一 AgentFactory（M1 已有）
        │
        ├─ Native Driver（M1，不依赖管理模块，官方 loop）
        ├─ OpenCode Driver（M3-B1–B2.3.4 已实现：opencode serve + SSE + loopback MCP Host Tool Bridge）
        ├─ Claude Driver（M4-L1 + M4-L2.1 已实现并 PASS：官方 Claude Agent SDK 0.3.358；Host Tool Bridge `hostBridge: 'full'`、`parallelCalls: false`，`compatLevel` L1）
        └─ (后续) Pi Driver
```

> 说明：本图为 M2 阶段的分层架构图；Driver 实现状态已按 M3/M4 更新，当前完整架构见 [`architecture.svg`](../architecture.svg)。

### 2.1 职责边界（硬约束）

| 模块 | 负责 | 不负责 |
|---|---|---|
| Management API (`AgentRuntimeManager`) | 编排、聚合状态、提供快照/操作 | 不直接拼 CLI 参数、不直接写 Session/模型日志 |
| Runtime Registry | 管理配置与持久化 | 不保存模型/provider/endpoint/凭证配置 |
| CLI Discovery | 找可执行文件、运行探针 | 不决定模型兼容性、不读密钥 |
| Runtime Health | 将探测结果映射到八态 | 不推断“认证成功”（未确认一律 unknown） |
| Model Resolver | 从 DSH 读取并构造 `ResolvedModelConfig` | 不保存第二套模型库、不读取凭证明文返回给 UI |
| Model Adapter | 声明支持范围、检查兼容性、生成 CLI 启动配置 | 不直接读取 DSH 密钥、不修改用户全局配置文件（优先隔离配置） |
| Model Binding | Session 级模型快照与切换策略 | 不存明文凭证、不替用户静默切换模型 |
| Runtime Launcher | 启动子进程、环境隔离、清理、脱敏 | 不执行 Agent 协议、不解析 CLI 事件 |
| Driver（后续） | Agent 执行协议、canonical 事件、Host Tool Bridge | 不管理 CLI 安装、不解析 DSH 模型配置 |

### 2.2 Native Driver 的隔离

`src/native-driver.mjs` 与 `src/dock.mjs` 在 M2 **未加入任何外部 Runtime 逻辑**；M2 全部新增代码位于 `src/management/*` 与 `ui/`，由 `src/plugin.mjs` 在捕获 Native Factory 之外额外实例化 Manager 并 `ctx.provide('agentRuntimeManagement', manager)` / `ctx.provide('agentRuntimeConsole', ...)`。

## 3. 生命周期集成

`src/plugin.mjs` 的 `apply` 新增（失败可回滚）：

1. 构造 `RuntimeRegistry`（`JsonRuntimeConfigStore`；默认路径 `$DSH_HOME/agent-runtime-dock/runtimes.json`，可配置 `management.stateFile` 或 `persist:false`）。
2. 构造 `SessionModelBindingStore`（绑定到 `ctx.get('agents')?.get` 的 live Agent；无 live Agent 时内存暂存）。
3. 构造 `AgentRuntimeManager`（传入 `dock.listDrivers` 作为 driver 注册检查、`ctx` 作为模型源）。
4. 发布服务：`ctx.provide('agentRuntimeManagement', manager)`；`dock.management = manager`。
5. 可选控制台：`management.console.enabled: true` 时启动 loopback HTTP 服务并 `ctx.provide('agentRuntimeConsole', {url,host,port})`。
6. 可选启动检测：`management.autoDetectOnStart: true` 时异步 `manager.detectAll()`（默认 `false`，避免启动期无谓进程探测）。
7. 卸载/失败：关闭 console，`manager.dispose()`（停止活跃子进程、清理临时目录），随后按 M1 顺序释放 native driver / Factory / 捕获 loop。

M1 的 Factory Capture、唯一 Factory、Native Driver、Session Link 行为保持不变；M1 的 50 项测试（含真实 Profile CLI 脚本）仍通过。

## 4. 配置样例

`cordis.patch.yml`（bundle 默认）：

```yaml
config:
  nativeDriverId: native
  defaultDriver: native
  maxParallelToolCalls: 1
  sessionDrivers: {}
  management:
    persist: true
    autoDetectOnStart: false
    console:
      enabled: false
      host: '127.0.0.1'
      port: 0
```

启用独立控制台（Profile 用户层覆盖）：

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
        token: '<local-management-token>'   # 建议设置；缺省仅绑定 loopback
```

## 5. 关键设计决策

| 决策 | 理由 |
|---|---|
| `AgentRuntimeManager` 只返回安全快照 | UI/HTTP API 永不接触凭证；`prepareLaunch()` 返回含环境密钥的 spec，明确标为内部 API，不暴露 HTTP 路由 |
| 模型配置禁止写入 Runtime Registry | 避免形成第二套模型库；`RUNTIME_CONFIG_FORBIDDEN` 明确拒绝 |
| OpenCode/Pi Adapter 为 `verified:false` | 遵循“不把未验证能力当已实现”；OpenCode 生成配置可单测，但隔离配置 handoff 未对真实 CLI 验证前不允许正常启动；Pi 完全 fail-closed |
| 认证默认 `unknown` | 不尝试读取/展示 Token；不把“CLI 存在”当成“已认证”；由显式连接测试或后续真实探针确认 |
| 模型不兼容阻止启动 | Adapter 兼容性检查不通过时 `MODEL_INCOMPATIBLE`，不静默忽略参数 |
| Session 恢复默认保留模型快照 | 只有显式 `switchModel` 或 `allowSwitch:true` 才切换；凭证引用可在模型身份不变时安全刷新 |
| 临时配置优先于改写全局配置 | OpenCode 配置写入隔离临时目录（进程结束清理）；Claude 使用子进程环境变量；绝不改用户 `~/.config/opencode` 等全局文件 |
