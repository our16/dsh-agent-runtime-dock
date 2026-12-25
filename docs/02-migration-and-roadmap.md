# 02 · 模块迁移计划与分阶段实施路线图

> **状态**：计划与迁移设计（尚未实施生产改造）。
> **前提**：`00-joint-audit-report.md`（审计结论）、`01-agent-driver-contract.md`（契约）。
> **纪律**：审计阶段不修改 `dsh-loop-dock`、`relay-dsh-plugin-claude` 的生产代码；新插件作为**第三个独立包**推进（不合并两个仓库、不让 Dock 反向依赖 Claude 插件）。

---

## 1. 目标包布局

### 1.1 推荐方案（方案 N：新独立插件 + 旧仓库不合并）

```
D:\project\dsh-agent-loop\
├─ docs\                               # 本审计/契约/路线图（纯设计）
├─ dsh-loop-dock\                      # 旧插件（0.1.0，保持不动；作为 Driver 模型/客户端参考）
├─ relay-dsh-plugin-claude\            # 旧插件（0.2.5-rc.1，保持不动；作为 Claude Driver 的能力来源）
└─ dsh-agent-runtime-dock\             # 新插件（名称暂定；0.3.0-rc.5 目标）
   ├─ package.json                     # 0.1.0-alpha.0；M0 为 private 纯 ESM 库，无 DSH peer 依赖
   ├─ README.md                        # M0 边界、用法与测试结果
   ├─ src\
   │  ├─ errors.mjs                    # M0 已建：18 个契约错误码/错误类
   │  ├─ protocol.mjs                  # M0 已建：契约常量、manifest/能力校验、等级推导、canonical 事件
   │  ├─ registry.mjs                  # M0 已建：DriverRegistry（注册/查找/防重复/等级门禁）
   │  ├─ index.mjs                     # M0 已建：AgentRuntimeDock 纯核心门面（非 Cordis 入口）
   │  ├─ selection.mjs                 # （M1+）每 Session Driver 选择与绑定
   │  ├─ scaffold.mjs                  # （M1+）DSH Agent 面实现
   │  ├─ events.mjs                    # （M1+）canonical 事件总线与 DSH 映射
   │  ├─ tool-bridge.mjs               # （M2+）Host Tool Bridge
   │  └─ policy.mjs                    # （M2+）权限策略合成
   ├─ drivers\                         # 各 Driver 作为子包或独立包（M1+）
   │  ├─ dsh-native\                   # Native Driver（官方 AgentLoop factory 代理）
   │  ├─ claude\                       # Claude Code Driver（从 relay 抽取）
   │  ├─ opencode\                     # OpenCode Driver
   │  └─ pi\                           # Pi Driver
   ├─ test\
   │  ├─ protocol.test.mjs             # M0 已建（22 用例）
   │  ├─ registry.test.mjs             # M0 已建（10 用例）
   │  └─ conformance\                  # L1/L2/L3 门禁套件（M1 起）
   └─ test-support\
      └─ fixtures.mjs                  # M0 已建：仅测试用，不随包发布
```

> 包名 `dsh-agent-runtime-dock` 为暂定名，需用户确认（备选：`dsh-agent-driver-dock`、`dsh-runtime-dock`、沿用 `dsh-loop-dock` 发布 0.3 版本）。

**为什么新包而不是原地改 `dsh-loop-dock`**：

1. 旧 dock 的 `src/` 约一半是 0.1 专属适配（vendored headless loop、`agent-preset/selected` 扩展字段、旧 Remote/settings、`client.js` 旧模块格式），改造成本接近重写；且 0.3 下其核心入口（vendored loop）已无法加载。
2. 新包可以保留旧包作为参考和回退，不破坏现有 0.1 用户；两仓库 git 历史/发布节奏独立。
3. 若用户倾向于复用 `dsh-loop-dock` 的包名与仓库（例如要延续其 npm 发布），可把新包结构平移回 `dsh-loop-dock` 的 0.3 分支；协议与代码结构不变。

### 1.2 发布与依赖策略

- `package.json`：`type: "module"`、`peerDependencies` 指向 `@deepseek-ai/cordis ~4.2.1`、`@deepseek-ai/dsh-agent/llm/session/session-store/tools/user-approval/user-questions/system-prompt` 等 `0.3.0-rc.5`（M1 起按实际 import 精确声明，避免声明未用到的 peer）。
- 不把 DSH 包放进 `dependencies`；开发/测试使用本机 DSH asar 解包目录或项目内 DSH 依赖（需用户同意安装依赖时再做）。
- `dsh.bundle.patch` 指向 `cordis.patch.yml`：M1 验证方案 C 时按需禁用 `agent-loop` 行；若方案 D/兜底则可先不禁用（但那样无法接管工厂，仅 L0）。
- 版本号策略：`0.1.0-alpha.N`（实验）→ `0.1.0-rc.N`（契约稳定）→ `0.1.0`；`dsh.client` 等 UI 字段在 M5 客户端里程碑再声明。

---

## 2. 模块迁移：dsh-loop-dock → 新 Dock

| 旧模块（`dsh-loop-dock`） | 旧职责 | 0.3 新去向 | 迁移方式 | 阶段 |
|---|---|---|---|---|
| `src/index.mjs`（`apply`、settings、Remote、PingAdapter、内置 standard loop、`setFactory`、prompt 变量、`startConfiguredAgents`） | 插件入口 + 工厂接管 | `dsh-agent-runtime-dock/src/index.mjs` | 重写：M0 仅纯核心门面 `AgentRuntimeDock`；M1 再加 Cordis 插件入口/`inject`/注册 `agentRuntimeDock` 服务/工厂注册 | M0（门面）/M1（插件入口与工厂） |
| `src/hub.mjs` `LoopDock` | create/resume 路由、driver 校验、`_inspectPersisted`、`_hasPersistedSession`、`_decorateOptions`（持久化绑定） | `selection.mjs` + `scaffold.mjs` + `factory.mjs` | 重写：三方法工厂（含 `createFromData`）；持久化改用 0.3 `stat/list`（`snapshot.header.id`）；绑定改 `plugin:` 记录；去掉 `sessionPersistence.inspect` | M1 |
| `src/registry.mjs` `LoopRegistry`/`validateLoopDefinition` | loop 注册（strategy/driver 两态） | `registry.mjs`（DriverRegistry） | 升级：Driver 独立一等公民，不再有“strategy loop 复用 driver”的包装层；增加 manifest/capabilities/等级校验；保留 loop/strategy 概念可作为上层“预设/路由配置” | M0（基础）/M1（完整） |
| `src/provider.mjs` `wrapStrategyLoop`/`composeSetups` | 包装 strategy | `scaffold.mjs` | 不再需要 loop 包装；`composeSetups` 思路可用于 setup 组合（如默认路由策略） | M1 |
| `src/selection.mjs` | loop/driver 选择与 `agent-preset/selected.data.agentLoopDock` 绑定、resume 冲突校验 | `selection.mjs` + `link-store` | 重写：选择按 `driverId`；绑定写 `plugin:agent-driver/session-binding`（合规记录）或专用投影；resume 冲突校验保留（`DRIVER_SWITCH_FORBIDDEN`） | M1 |
| `src/config.mjs` | 配置规范化（defaultLoop/defaultDriver/presetLoops/sessionLoops/pingReply/agents） | `config.mjs` | 重命名/语义调整：`defaultDriver`、`sessionDrivers`、`presetDrivers`、`drivers` 配置；兼容读取旧字段（迁移告警） | M1 |
| `src/default-driver.mjs` | 包装 dock-safe `HeadlessAgentLoop` | `drivers/dsh-native/` | 替换：Native Driver 通过方案 C 捕获官方 `AgentLoop.factory`（或方案 B） | M1 |
| `src/headless-driver-plugin.mjs` | 注册默认 driver + fake driver | `drivers/dsh-native/index.mjs` | 重写为 Driver 注册；fake driver 保留为一致性测试用 mock driver | M0/M1 |
| `src/fake-driver.mjs` | 双 driver 路由测试（`driver-ping`） | `test/fixtures/fake-driver.mjs` | 改为新的 Driver 契约测试夹具（不发布生产） | M0/M1 |
| `src/ping-adapter.mjs` | 本地固定回复 LlmAdapter | `test/fixtures/ping-adapter.mjs` | 保留测试用途（Native Driver 会话的 LLM 测试替身；外部 Driver 不可用） | M1 |
| `src/driver-settings.mjs` | settings namespace + Remote `agentLoops/*` | `settings.mjs` / Remote | 适配 0.3 `dsh-settings`、Typert Remote；M5 再做完整 UI | M5 |
| `src/errors.mjs` | 错误码 | `errors.mjs` | 按契约错误码表重命名/扩充 | M0 |
| `vendor/dsh-agent-loop-headless/*` | 0.1 vendored loop | **废弃** | 不再打包；Native Driver 走官方 0.3 loop | M1 |
| `client.js` | 旧 `window.__ModuleLoader__` 客户端 | `client/`（0.3 模块） | 重写（M5） | M5 |
| `cordis.patch.yml` | 禁用官方 `agent-loop` + 插入 dock/driver 行 | 新 `cordis.patch.yml` | 按 M1 方案调整（方案 C 需禁用 `agent-loop`） | M1 |
| `docs/*`（dock 自带） | loop-provider-spec 等 | 合并进本 `docs/` 或新包 docs | 抽象升级为 Driver Contract；旧文档留作历史 | M1 |
| `examples/*`、`scripts/vendor-headless-loop.mjs` | 示例与 vendoring 脚本 | M1 示例重写；脚本废弃 | M1 |

**复用而非重写**：`LoopRegistry` 的幂等 disposer、错误码命名风格、`composeSetups` 的 commit 语义、dual-driver 路由测试思路均可保留；但要按 `01` 契约升级接口。

---

## 3. 模块迁移：relay-dsh-plugin-claude → Claude Driver（+ Dock 职责）

| 旧文件（`relay-dsh-plugin-claude`） | 旧职责 | 新去向 | 迁移方式 | 阶段 |
|---|---|---|---|---|
| `plugin.mjs`（内部 capability 插件 + `FallbackClaudeClient` SDK→CLI 回退） | 组装执行插件与客户端 | `drivers/claude/index.mjs` | Driver 入口；后端选择/回退逻辑保留；不再走内部 `CapabilityRegistry` 对外，改为 `AgentDriver` 接口 + `manifest.capabilities` | M2 |
| `internal/plugin-sdk.mjs` | 内部 `PluginHost`/`CapabilityRegistry` | `drivers/claude/internal/*`（仅内部）或删除 | 非必需：Driver 由 Dock 装载，不再需要第二套插件宿主；若 driver 内部仍需要能力注入可保留私有简化版 | M2 |
| `sdk-client.mjs` | Claude Agent SDK `query()`、流归一化、权限请求、MCP 工具桥、脱敏、会话发现/导入 | `drivers/claude/sdk-client.mjs` + 拆分：`events.mjs`（normalizeSdkMessage→canonical）、`bridge.js`、`redaction.mjs` | 复用 80%+：`queryOptions` 保留；`dshMcpOptions` 改为通过 Dock Bridge 回调；`requestPermission` 输出 canonical/回调 Dock；`normalizeSdkMessage` 产出 canonical 输入 | M2 |
| `cli-client.mjs` | `claude -p --output-format stream-json` 回退 | `drivers/claude/cli-client.mjs` | 保留但能力降级（L1 上限）；文档/UI 明示无图片/无 DSH 工具桥；权限走 `--permission-mode` 映射 | M2（可选） |
| `session-runtime.mjs` | Claude 内存会话/turn/请求管理（`EventEmitter`） | `drivers/claude/runtime.mjs` | 保留核心状态机；方法名对齐 `DriverSessionRuntime`（`send`/`interrupt`/`resolvePermission`/`dispose`/`snapshot`）；会话状态由 Driver 持有，Link 由 Dock 持久化 | M2 |
| `claude-adapter.js`（1-739 行，`ClaudeDshAdapter extends LlmAdapter`） | `llm/stream` 拦截、preset 绑定、Link 持久化、工具调用旧 API、activity 投影、策略推导 | **拆分**：`normalize/project/activity/images` → `drivers/claude/activity.mjs`；策略推导（`:604-613`）→ Dock `policy.mjs`；Link（`:134-170`）→ Dock `link-store`；`stream()`/`LlmAdapter` 外壳 → **废弃** | 不要整体搬迁 LlmAdapter；`stream()` 的“读取最新 user content → runtime.sendMessage → 转 StreamChunk”逻辑由 Scaffold 的 turn 驱动替代 | M2 |
| `claude-tools.js` | Claude SDK request → `ctx.approval.request` / `ctx.userQuestions.ask` | `drivers/claude/requests.mjs` → Dock `approval.js` | 改为回调桥：Driver 发 `requestPermission/askUser` → Dock 在打开的 turn 内调用 0.3 服务（带 `callId`、`signal`、`reason`） | M2 |
| `claude-link-store.js` | `~/.relay/claude-dsh-links.json` 原子写 | Dock `link-store.mjs` + 一次性旧文件导入 | 新存储：`plugin:agent-driver/session-link` 记录为主（若合规确认），JSON 索引为辅；旧文件在首次启动时迁移合并 | M1/M2 |
| `dsh-import-target.js` | 导入：建/恢复 agent、seed 构建、标题、workspace attach、`loadPersistedIds` | Dock `import.mjs` + `drivers/claude/import-seed.mjs` | 适配 0.3：`createFromData`/seed 规范；去掉 `meta.createdAt`；`list()` 读 `snapshot.header.id`；标题/投影缓存 API 按 0.3 核对 | M2.3（L3） |
| `claude-import.mjs`、`claude-import-route.js`、`claude-import-contract.mjs`、`claude-image-output.js`、`claude-plugin-config.mjs` | 导入工作流、Web 路由鉴权、图片输出、本地 Claude 插件配置 | Dock 路由/导入服务 + `drivers/claude/*` | 复用逻辑；`ctx.webServer.register` 等 0.3 API 核对；鉴权（loopback/Bearer + timingSafeEqual）保留 | M2.3 |
| `preset.js`、`presets/relay-claude/*` | 写 `~/.dsh/.agent-presets/relay-claude` | Dock 预设注册（`ctx.agentPresets.register` 或 `@deepseek-ai/dsh-agent-preset` 行） | 重写为 0.3 预设注册；预设内容改为“选择 Claude Driver 的预设/组合”+ 可选 UI 文案/图标 | M2/M5 |
| `model-selection.mjs`、`dsh-client-compat.mjs` | 客户端自动切 provider/模型 | `client/`（M5 重写） | 0.3 模型选择 API 核对后适配 | M5 |
| `src/client/*`（activity 视图、会话导入 UI、locales 等） | 客户端 UI | `client/` | 保留交互设计与文案；按 0.3 client 模块（`dsh-package-manifest` 的 `DshClientModuleManifest`、`dsh-client-ui-*`）重写入口；并核对 0.3 slots/Remote 名称 | M5 |
| `host-plugin.js`、`dsh-plugin.js` | 旧插件入口与 `llm/stream` 拦截 | 废弃/替换为 `drivers/claude/index.mjs` + `cordis.patch.yml` | 不再注册 `relay-claude` LlmAdapter；Driver 通过 `agentRuntimeDock.registerDriver` 注册；`cordis.patch.yml` 只插入新 Dock / Driver 行 | M2 |
| `cordis.patch.yml` | 插入 relay session-import + relay-claude-host | 新 `cordis.patch.yml` | 改为插入 `dsh-agent-runtime-dock` 与其 Driver 行（或由 Dock 自动发现）；会话导入 provider 可选保留为独立包 | M2 |
| `package.json` | 0.2.5-rc.1，peer 0.1.x，构建 `lib/` | 新 `drivers/claude/package.json` | 更新 peer 到 0.3.0-rc.5；依赖保留 `@anthropic-ai/claude-agent-sdk`、`@modelcontextprotocol/sdk`、`sharp`、`zod`；`react` 等仅客户端需要 | M2 |
| `test/*`（23 文件约 3870 行） | relay 已有测试 | `drivers/claude/test/*` + `test/conformance/*` | 逐项移植：纯逻辑（归一化、脱敏、导入 projection、链接）可直接移植；依赖旧 `LlmAdapter`/`tools.execute`/preset 目录的用例适配或改写为 Driver 级测试；**禁止删断言换取通过**（L3-04） | M2–M2.3 |

**保留不变的能力红线**（L3 必须覆盖，来自 relay 现状）：

1. 原生 Claude 会话恢复（Session ID 延续、`resume` 失败保留 binding）。
2. 会话导入：SDK `listSessions/getSessionInfo/getSessionMessages` → DSH seed/projection/标题/workspace attach。
3. Claude 本地插件（`plugins`）、`settingSources`（默认 user/project/local）、`systemPrompt` preset `claude_code`。
4. DSH 工具桥（进程内 MCP server `dsh`）与工具结果/图片回传。
5. 审批（`canUseTool` → DSH approval）与用户提问（`AskUserQuestion`）。
6. 多模态输入（png/jpeg/gif/webp）与结构化图片输出。
7. 敏感环境变量/工具输出脱敏（`PostToolUse` hook）。
8. 模型/effort 选择与自动切换、活动视图（Claude activity 自定义 UI）。
9. CLI 回退后端（明确能力降级边界）。

---

## 4. 分阶段实施计划

> 所有阶段都遵守：先测试/门禁后实现；每个阶段结束时更新 `docs/` 的状态列，把「已实现」与「尚未实现」写清。测试使用 DSH 自带 Node（`...\dependencies\node\bin\node.exe`），安装依赖须先经用户确认。

### Phase M0 · 契约与原型（已完成初版，本仓库 `dsh-agent-runtime-dock/`）

**交付**：

- 三份文档 + 两份 `.d.ts` 设计类型。
- 新插件骨架：`protocol.mjs`（契约常量、manifest/能力校验、等级推导、canonical 事件构造/校验）、`registry.mjs`（DriverRegistry）、`errors.mjs`；`test/protocol.test.mjs`、`test/registry.test.mjs` 用 Node 内置测试运行通过。
- 明确“M0 不接管 AgentFactory、不装载进 DSH”的边界。

**退出门禁**：`node --test` 全绿；`index.mjs` 暂不依赖 DSH 包（可被纯 Node 导入）；文档无“设计当已实现”的表述。

### Phase M1 · 0.3 工厂策略 spike + Native Driver + L1 一致性套件

**目标**：证明新插件能在 DSH 0.3.0-rc.5 中作为唯一 AgentFactory 工作，且官方 native loop 能力不回退；建立 L1 自动化测试基座。

**任务**：

1. **方案 C spike**：在 0.3 解包环境中构造最小 Cordis 宿主（或使用 DSH 测试工具，如官方 `dsh-agent-loop-testkit` 若可从安装源获取），禁用 `agent-loop` 行；用 facade `ctx.extend({ agents: ... })` 构造官方 `AgentLoop`，捕获 `factory`；断言 `agents.enter/announce/register/requireInitiator/withInitiator` 代理后官方 native agent 可完整 create/resume/createFromData。
   - 失败判定：若 Cordis 追踪层或 `FactoryOwnership(ctx.fiber)` 导致生命周期/注销异常且无法低风险修复 → 切换方案 B（范围限定：Native Driver 仅实现 DSH 0.3 loop 必要子集）或方案 D（暂保留官方 loop，只做 L0/L1 外部 Driver 的“旁路”实验，不发布）。
2. **Agent Scaffold**：实现 `Agent` 运行时面（`options/session/model/inbox/status/ctx/cancel/whenIdle/runMaintenance/send/followup/steer/inject`）与 turn/step 持久化编排；复用官方 loop 的 `Inbox`/`modelSelection` 投影做法（参考 `dsh-agent-loop/src/index.ts`）。
3. **DockFactory**：三方法 `createAgent/resume/createFromData`；按 Driver 路由；单环 spy。
4. **Native Driver**：包装捕获的官方 factory；驱动 `dsh-agent-loop-headless` 的测试替身或 `PingAdapter` 跑通一轮（无真实模型亦可）。
5. **L1 一致性套件**：`test/conformance/l1/*` 覆盖 `00` §8.2 的 L1-01..L1-11（fake driver 优先，后接 Native Driver）。

**退出门禁**：L1 全部门禁通过（Native Driver + Fake Driver）；spike 结论与方案选择写入文档；真实 DSH Desktop 装载测试（若可构造 Profile）通过或明确阻塞原因。

### Phase M2 · Claude Code Driver（L1 → L2 → L3）

拆成三个子里程碑，每步可独立验收：

- **M2.1（L1）**：抽取 `sdk-client`/`session-runtime`/事件归一化 → 新 Driver；实现 `createAgent/resume/createFromData`、Link 持久化与旧 JSON 迁移、canonical 事件、Scaffold turn 驱动；**不接 Host 工具桥与审批**（manifest 如实声明 L1 能力）；L1 门禁通过（用 SDK 录播/真实 Claude 均可，先录播后实机）。
- **M2.2（L2）**：Host Tool Bridge（`dshMcpOptions` 改为桥接回调；0.3 `tools.execute` 批量接口）；原生工具审批 → `ctx.approval.request`（callId/打开 turn/四态 outcome）；`userQuestions`；策略合成；模型选择/多模态；L2 门禁通过。
- **M2.3（L3）**：会话导入（`scan/import` 适配 0.3：seed/createFromData、`list()` snapshot、去掉 `meta.createdAt`、标题/投影缓存/workspace attach）；Claude 本地插件/settingSources/systemPrompt preset/MCP；敏感信息脱敏；活动投影（`plugin:agent-driver/activity` + `sessionProjections`）；移植 relay 23 个测试文件为 Driver 级回归（L3-04）；跨进程原生会话恢复测试（L3-02）；CLI 回退明确降级声明。

**退出门禁**：Claude SDK Driver L3 全部门禁通过，附 `conformance-report.json`；对比 relay 原功能清单逐项勾选“已保留/已改进/已明确降级”。

### Phase M3 · OpenCode Driver

1. Spike：核对本机/目标版本 OpenCode 的 server/SDK 协议（会话创建/恢复、事件流、工具扩展、权限请求、模型列表）；产出 `docs/drivers/opencode.md` 能力实测表。
2. 实现 L1：会话、Link、canonical 事件、中断、恢复。
3. 实现 L2：Host Tool Bridge（OpenCode 自定义工具/MCP）、权限/审批（若存在权限事件通道）、模型选择。
4. L3 视原生能力（会话导入/枚举、扩展/插件）评估。

**退出门禁**：M3.1 产出一页“接入可行性结论”；能达 L1 则发布实验性 Driver（manifest 如实声明），不能达则记录原因与替代形态（例如仅作为 subagent provider 或仅模型 provider）。

### Phase M4 · Pi Driver

> **命名说明（2026-12-25）**：本节为早期编号（当时 M2 尚未调整为 Runtime Management）。当前阶段重排为 **M3 = OpenCode Driver，M4 = Claude Driver，Pi Driver 后移**；M4 Claude Driver L1 已 PASS，见 §11 与 `docs/m4/m4-claude-driver-l1-report.md`。本节保留为历史路线设计。

1. Spike：确认 Pi Agent Runtime 是否存在结构化事件/SDK/扩展协议与会话存储；若只有终端文本输出 → 结论为“不做 Driver”（红线），或只在存在结构化接口时继续。
2. 可行则 L1（会话、事件、中断、恢复）；L2 视工具/权限通道。
3. 与 `dsh-llm-pi-ai`（LLM provider）定位区分写清，避免用户混淆。

**退出门禁**：可行性评估报告 + （若可行）最小 L1 Driver 与门禁；不可行则文档定性并关闭。

### Phase M5 · 多 Driver 统一体验（配置/选择/客户端）

- 每 Session 独立选择 Driver 的配置与持久化绑定、默认 Driver、预设→Driver 映射（0.3 `agentPreset` 机制合规接入：`ctx.agentPresets.register`）。
- 设置页（替换旧 `client.js`）Default Driver + 会话内 Driver 标识/切换（仅 blank）；Driver 能力/等级展示（来自 manifest）。
- Claude 活动视图/导入 UI 迁移；OpenCode/Pi 活动视图通用化（canonical 事件渲染）。
- 发布打包：`dsh.bundle.patch`、`dsh.client`（0.3 client 模块 manifest）、文档与迁移指南（旧 `dsh-loop-dock` / `relay-dsh-plugin-claude` 用户）。

### Phase M6 · 生态与深化

- 外部 Runtime 作为 `SubagentProvider`（参考官方 `dsh-subagent-claude-code`）的可选能力；与 Driver 主会话的边界。
- Fork/回放/导入跨 Driver 语义完善。
- 性能与稳定性：多会话并发、长会话、崩溃恢复；契约快照 CI。

---

## 5. 自动化测试与 CI 计划

### 5.1 测试分层

| 层 | 位置 | 内容 | 运行环境 |
|---|---|---|---|
| 纯单元 | `dsh-agent-runtime-dock/test/*.test.mjs` | protocol/registry/selection/事件规范化/Link 校验 | 纯 Node（DSH 自带 Node 24） |
| 一致性套件 | `test/conformance/l1/l2/l3` | `00` §8.2 门禁；用 fake host + 录播 fixtures，L2/L3 部分需要 DSH 0.3 包 | 需 DSH 0.3 依赖（安装前需用户确认） |
| Driver 集成 | 各 Driver `test/*` | 真实/录播 Runtime；Claude 录播优先 | 同上 |
| 实机冒烟 | 手动/半自动 | DSH Desktop 0.3.0-rc.5 Profile 安装、启动、会话、工具、审批、导入 | 本机 DSH |
| 契约快照 | CI | `api-catalog.ts` 的 `SERVICE_API` 等与 0.3.0-rc.5 对比 | 只需解包目录/依赖 |

### 5.2 命令约定（避免污染本机 PATH）

```powershell
$node = "C:\Users\<USER>\AppData\Local\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
Set-Location D:\project\dsh-agent-loop\dsh-agent-runtime-dock
& $node --test
# 或在仓库根目录：& $node --test "dsh-agent-runtime-dock/test/*.test.mjs"
```

（注意：Node 24 的 `--test <目录>` 会把目录当模块解析而失败；使用包内默认发现或 glob。M0 已按上述命令运行通过 32/32。M1 起如需临时安装依赖到新包 `node_modules`，先与用户确认。）

### 5.3 门禁与报告

- 每个 Driver 保留 `conformance-report.json`：driverId、版本、runtime 版本、契约版本、通过的门禁项列表、失败项与跳过原因、时间戳。
- 等级发布规则：manifest 声明的等级必须 ≤ 实际通过门禁对应的等级；CI 不过则阻断发布。

---

## 6. 风险登记与缓解

| 风险 | 概率/影响 | 缓解 |
|---|---|---|
| 方案 C（捕获官方 AgentLoop factory）受 Cordis 私有机制影响不可行 | 中 / 高 | M1 第一件事 spike；预置方案 B（自实现 native 子集）与方案 D（回退 L0+L1 实验）；限定 M1 范围避免沉没成本 |
| 0.3 允许 `appendPluginRecord` 的范围有限（注释限 experimental） | 中 / 中 | 先与 0.3 owner 确认；设计上所有自定义持久化均“可降级为 live 投影/不持久化”，规范事件尽量只用已知事件 |
| 0.3 API 在 rc 版本间变动 | 高 / 中 | 锁定 `0.3.0-rc.5` 精确版本；契约快照测试；适配层集中在 `bridge/`；每个 Driver 记录 testedVersions |
| Claude SDK 版本/行为变化（字段、resume 语义） | 中 / 中 | 依赖锁定 + 集成测试录播；`permissionMode/thinking/plugins` 用 SDK 类型校验 |
| OpenCode/Pi 协议不明确导致 Driver 无法达到 L2 | 高 / 中 | M3/M4 先 spike 后承诺；如实声明等级与能力；不把终端输出伪装成事件 |
| relay 既有功能在抽取中回退 | 中 / 高 | 以 relay 测试文件 + 功能清单为回归门禁（L3-04），逐项勾选 |
| 双环/双写事件 | 中 / 高 | Scaffold 独占规范事件写入；单环 spy 测试（L1-06/L3-08）；Bridge 不重复写 `tool/call` |
| 导入路径破坏原生 Claude 会话 | 低 / 高 | 导入只读原生源、写 DSH 侧；导入状态机 + 幂等测试；失败回滚保留原生不变 |
| 新旧插件并存冲突（两个工厂/两个 adapter） | 中 / 中 | 新插件 `cordis.patch.yml` 明确禁用旧插件行（若同时安装），文档给迁移步骤；运行时检测到旧 `relay-claude` 适配器/旧 dock 服务时给出启动告警 |

---

## 7. 需要用户确认的决策点

在进入 M1 生产实现前，需要确认以下事项（已给出推荐）：

| # | 决策点 | 选项 | 推荐 |
|---|---|---|---|
| D1 | 新插件形态与命名 | A. 新独立包 `dsh-agent-runtime-dock`（暂定名）；B. 在 `dsh-loop-dock` 内开 0.3 分支原地升级；C. 其他名称/单独仓库 | A（新包，旧两仓库保持不动作为参考与能力源）；名称可改 |
| D2 | M1 Native Driver 路线 | A. 先 spike 方案 C（捕获官方 factory）再决定；B. 直接自实现 native driver；C. 暂保留官方 loop，只做 L0 桥（降级） | A，C 仅作兜底 |
| D3 | 依赖安装与实机验证 | 是否允许在新包内生成 `node_modules` 并使用本机 DSH 0.3 解包包做 M1 集成测试；是否允许在 DSH Desktop Profile 中做装载实验 | 允许在独立新包内安装 + 用独立测试 Profile，不改两个旧仓库与用户现有 desktop profile |
| D4 | MVP 是否包含客户端 UI | A. 先后端/宿主能力（M1–M4），UI 放 M5；B. Claude 活动视图随 M2 迁移 | A；Claude 活动视图可在 M2.3 以投影数据先行，UI 在 M5 统一 |
| D5 | Claude CLI 后端 | A. 保留为 L1 降级；B. 不迁移，只做 SDK Driver | A（成本低，能力如实降级） |
| D6 | 旧 dock 包名/发布 | 新包独立发布，旧 dock 停留在 0.1.x，还是未来把新代码迁回 dock 包名 | 先独立；如需延续包名再迁移 |

---

## 8. M0 当前实际完成情况（截至本文档写入时）

- **已完成（本仓库内）**：
  - `docs/00-joint-audit-report.md`、`docs/01-agent-driver-contract.md`、`docs/02-migration-and-roadmap.md`。
  - `docs/schemas/agent-driver.d.ts`、`docs/schemas/agent-events.d.ts`（设计类型）。
  - `dsh-agent-runtime-dock/` M0 原型：`package.json`（`0.1.0-alpha.0`，`private: true`，无 DSH 依赖）、`README.md`、`src/errors.mjs`（18 个错误码/错误类）、`src/protocol.mjs`（常量/semver 契约范围/能力与 manifest 校验/`deriveCompatLevel`/`validateDriver`/canonical 事件构造与校验）、`src/registry.mjs`（`DriverRegistry`）、`src/index.mjs`（`AgentRuntimeDock` 纯核心门面，`factoryAttached=false`，**不是 Cordis 插件入口**）、`test/protocol.test.mjs`（22 用例）、`test/registry.test.mjs`（10 用例）、`test-support/fixtures.mjs`（仅测试夹具）。
  - 用 DSH 自带 Node v24.22.3 在包目录运行 `node --test`：**32 个用例全部通过（32 pass / 0 fail）**；详见 `dsh-agent-runtime-dock/README.md`。
  - 说明：`deriveCompatLevel()` 返回的是**静态能力上限**；声明等级高于该上限默认拒绝（`CompatLevelMismatchError`，可配置 `warn`）。L3 仍需一致性套件认证，M0 未实现一致性套件。
- **明确未做（不得声称已实现）**：
  - 未修改 `dsh-loop-dock` 与 `relay-dsh-plugin-claude` 任何文件；
  - 新插件尚未在真实 DSH 0.3.0-rc.5 宿主中装载运行；
  - 未实现 Agent Scaffold、工厂捕获、Host Tool Bridge、Claude Driver 迁移；
  - 未运行任何需要安装依赖的测试或实机验证。

---

## 9. M1 当前实际完成情况（2026-12-24 更新）

> 第 8 节是 M0 当时状态，保留作历史记录；M1 的实际状态以本节与 `03`–`07` 文档为准。

- **已完成并验证**：
  - **M1-A 方案 C Factory Capture**：`src/capture.mjs` + `experiments/m1-a/run.mjs`，真实 DSH 0.3.0-rc.5 Cordis 宿主 **7/7 场景、140/140 断言**通过。
  - **M1-B/C Dock 插件与 Native Driver**：`src/dock.mjs`（统一路由/选择/绑定/link，无 native 特判）、`src/native-driver.mjs`（普通 Driver，包装捕获的官方 factory，含 send/steer/inject/interrupt/snapshot/dispose）、`src/link.mjs` / `src/link-store.mjs`（`plugin:agent-driver/session-link` 持久化）、`src/plugin.mjs`（唯一 `ctx.agents.setFactory(dock)`、失败回滚、卸载清理）、`src/index.mjs`（纯导入兼容 + Cordis 元数据/动态 apply）、`package.json`（`0.1.0-alpha.1`、peerDependencies、`dsh.bundle.patch`）、`cordis.patch.yml`。
  - **M1-D 独立 Profile 实机验证**：临时 `DSH_HOME` / `m1-dock-test`（base + headless + dock bundle，junction 链接），真实 DSH CLI 首轮 + 第二进程 `--session-id` 恢复：**26/26 检查**通过；落盘 Session 日志包含 created/resumed link，全部 plugin record 为 `ignorable`。
  - **自动化测试**：`node --test` **50 pass / 0 fail**（M0 原 32 项通过 + link 5 + dock 6 + L1 真实宿主 7）。
  - **兼容金丝雀**：`experiments/m1-compat/check.mjs` 对 0.3.0-rc.5 24/24 通过；对 0.2.0-rc.1 源码树明确报告 6 项不兼容（无 `createFromData`、`turnBoundaryOf`、session-store 插件记录等）。
- **明确未做（不得声称已实现）**：
  - 未实现外部 Driver 的 Agent Scaffold、canonical 事件真实落盘/投影、Host Tool Bridge/审批/提问桥（L2）、L3 套件。
  - 未实现 Claude / OpenCode / Pi Driver（按 M1 约束；M2 计划见 `07-plan-c-conclusion-and-m2-plan.md`）。
  - 未验证 `dsh plugin add` 安装/升级流程、Desktop UI/Web 客户端、外部子进程 Runtime 崩溃隔离。
- **退出条件复核**：M1 结论为“方案 C 在 0.3.0-rc.5 上条件长期可行”；如宿主升级破坏捕获所依赖的内部机制且无法低风险适配，按 `07` §1.1 触发方案 B/D 评估。
- **测试命令更新**：`dsh-agent-runtime-dock/experiments/m1-d/run.mjs` 使用临时 `DSH_HOME`，不触碰生产 `desktop` Profile；其余见 `03-m1-implementation-report.md` §6。

---

## 10. M2 当前实际完成情况（2026-12-24 更新，范围已调整）

> 按用户新要求，M2 改为 **Agent Runtime 管理中心 + DSH 模型配置统一下发**，本阶段不做完整 Claude/OpenCode/Pi Driver，首个外部 Driver 验证对象改为 OpenCode。完整文档见 `docs/m2/`。

- **已完成**（`dsh-agent-runtime-dock@0.2.0-alpha.0`）：
  - Runtime Registry（3 个内置 Runtime、管理配置持久化、拒绝模型/凭证字段）；
  - CLI Discovery（PATH、Windows npm/pnpm 全局目录、自定义/注册路径、重复安装、`.exe/.cmd/.bat`、安全探针）；
  - Runtime Health 八态（安装/可执行/版本/认证/模型/Adapter/Driver 分离；默认认证 unknown）；
  - DSH Model Resolver（`agentDefaultModel` → `resolveModelInfo` → `listConfigurableProviders` → `settings.describe({redactSecrets:true})` → `credentials.describe/resolve`；只输出安全 `ResolvedModelConfig`）；
  - Model Adapters（Claude 映射已验证启动；OpenCode 配置生成 Spike、`verified:false` fail-closed；Pi fail-closed）；
  - Model Binding（新建/恢复保留/显式切换/凭证引用刷新/不兼容阻止；Memory 与 DSH Session 插件记录存储）；
  - Runtime Launcher（清洗环境、隔离临时文件、凭证只入 env、超时/树杀/清理、输出脱敏）；
  - `AgentRuntimeManager` Management API（`ctx.agentRuntimeManagement`）与独立暗色控制台（HTTP API + `ui/console.html`，token 保护，默认关闭）；
  - 自动化测试 **71/71**；真实环境实验 **14/14**（发现 Claude Code 2.1.346 并启动验证）；M2 独立 Profile 实验 **17/17**。
- **部分实现 / 尚未实现**：
  - DSH 原生设置页 `settings.section`（`Agent Runtime`）**尚未实现**；当前 UI 是独立 loopback 控制台；
  - 各 Runtime 的真实认证探针未实现（默认 unknown；testConnection 仅启动探针，不发模型 API 请求）；
  - OpenCode 隔离配置 handoff 未经真实 CLI 验证；Pi Model Adapter 仅 fail-closed；
  - 外部 Driver Scaffold、Host Tool Bridge、真实 OpenCode/Claude/Pi Driver、L2 验收未实现，列入 M3 路线（`docs/m2/m3-roadmap.md`）。
- 回归：M1 Factory Capture（140/140）、M1 插件与独立 Profile（26/26）仍通过；未修改旧仓库 `main` 与生产 Profile。

---

## 11. M3 / M4 当前实际完成情况（2026-12-25 更新）

> 第 8–10 节为 M0–M2 当时状态，保留作历史记录；当前阶段状态以本节、`docs/m3/` 与 `docs/m4/` 为准。

- **M3 OpenCode Driver 最小可靠阶段：PASS**（`docs/m3/m3-acceptance-report.md`）。当前阶段命名：M3 = OpenCode Driver；验收基线 `d9b55a3`；全量 149/149、真实 DSH CLI Profile 19/19；五项完整能力与 P2/P3 技术债保留在 `docs/m3/m3-technical-debt.md`，不阻塞 M4。
- **M4 Claude Driver L1：PASS（2026-12-25）**（`docs/m4/m4-claude-driver-l1-report.md`）：
  - 官方 `@anthropic-ai/claude-agent-sdk@0.3.358` 精确锁定（`runtimeMode: 'sdk'`，不自研协议，不维护 CLI/SDK 双路径）；默认 Driver 仍为 Native，Claude Driver 注册为 `claude`（`runtimeId: 'claude-code'`），显式 `dock.selectDriver(sessionId, 'claude')` 路由。
  - 已实现：注册/路由、create/dispose/同进程 reattach、单轮流式文本 + Canonical/DSH 投影、错误/恢复、interrupt/cancel/超时、dispose in-flight 与资源释放、`canUseTool` → DSH `ApprovalService` 单审批桥（allow-once/reject/timeout/cancel/dispose、fail-closed、去重、并发隔离）、多 Session 隔离。
  - 自动化：Claude 24/24；全量 `node --test` **173/173 PASS**（M3 历史实现未修改，仅 2 处默认 Driver 注册期望同步更新）。
  - 真实官方 SDK smoke：`experiments/m4-claude/real-smoke.mjs` PASS（隔离 temp cwd、单轮短文本、观测 `system.init`/`stream_event`/`assistant SMOKE_OK`/`turn/end completed`、dispose 后无残留 query/session）；证据 `experiments/m4-claude/logs/real-smoke.json`。本机认证位于 `~/.claude/settings.json` 的 `ANTHROPIC_*` env，smoke 仅透传这些本机已有 env 到 SDK 子进程且不记录；生产默认 `settingSources: []` 保持隔离。
  - **延后 / 未实现（capabilities 如实声明，不阻塞 L1）**：C09 manager 模型绑定（M4-L2.2；`models.selection: false`；未接 `resolveModelForSession`）、C10 跨进程 native session resume（M4-L2.3；跨进程显式 `DRIVER_RESUME_FAILED`）、`steer`/`inject`（显式 `DRIVER_CAPABILITY_UNSUPPORTED`）、Question Bridge、Image/File、完整 Transcript/活动投影、原生 hooks/MCP/plugins、UI 设置页。
- **M4-L2.1 Host Tool Bridge：PASS（2026-12-25）**（[`docs/m4/m4-l2-host-tool-acceptance-report.md`](./m4/m4-l2-host-tool-acceptance-report.md)）：H01–H21 全部通过；L2.1 专项 61/61、全量 234/234；真实官方 SDK `host_ping` smoke 单次调用功能 PASS（[`docs/m4/m4-l2-host-tool-smoke-report.md`](./m4/m4-l2-host-tool-smoke-report.md)）；能力声明 `tools.hostBridge: 'full'`、`tools.parallelCalls: false`、`tools.additionalContexts: false`，`compatLevel` 保持 L1。
- **M4-L2.2 P1（实施待验收）**：设计已批准；P1 完成 Session create 模型绑定、SDK 映射、Secret 注入与脱敏，专项 11/11、全量 245/245；`models.selection`/`models.effort` 尚未开放，P2–P5 未开始（[`docs/m4/m4-l2-model-binding-p1-report.md`](./m4/m4-l2-model-binding-p1-report.md)）。
- **下一步**：先完成 M4-L2.2 P1 人工验收，再按 `docs/m4/README.md` 逐阶段推进 L2.2 P2–P5 与 M4-L2.3 跨进程恢复，随后 Pi Driver 与 M5 多 Driver 统一体验；所有旧阶段文档保留为历史设计追溯。
