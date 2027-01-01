# AGENTS.md

本文件是 `dsh-agent-loop` 仓库的协作与开发规范，面向在本仓库工作的工程师与 AI Agent。除非用户明确要求偏离，所有代码、测试、文档、版本与发布操作都应遵守本文件。

## 1. 项目定位

`dsh-agent-runtime-dock` 是 **DeepSeek Harness (DSH) 0.4** 的 Cordis 插件包：

- 通过官方 `ctx.agents.setFactory()` 单一 Factory 槽位接管 Agent 创建/恢复。
- 同一 DSH Session 可选择三种 Runtime/Driver：
  - `native`（默认，显示为 `dsh`）：包装官方 DSH `AgentLoop`。
  - `claude`：基于官方 `@anthropic-ai/claude-agent-sdk@0.3.358`。
  - `opencode`：每 Session 一个私有嵌入式 `@opencode/sdk` 宿主（验证版本 `2.6.7`，无子进程/本地端口）。
- 外部 Driver 统一通过 `ExternalAgentFacade` 发布为 DSH 原生 Agent，不再触发第二套模型请求。
- 模型、Provider、Endpoint、凭证统一来自 DSH 的 Model Resolver / Model Adapter / Session Model Binding；Driver 不自行选择模型或读取凭证。

参考项目 `dsh-loop-dock/`、`relay-dsh-plugin-claude/` 已被 `.gitignore` 排除，仅作本地参考，不修改、不提交。

## 2. 目录结构

```text
.
├─ README.md / README.zh-CN.md         # 仓库总览
├─ docs/                               # 契约、架构、阶段验收报告、CHANGELOG
│  ├─ CHANGELOG.md                     # npm 包版本变更记录（唯一版本历史来源）
│  ├─ 01-agent-driver-contract.md      # Driver 契约
│  ├─ 09-1.2-session-runtime-migration-rfc.md
│  └─ 1.2/                             # 1.2 迁移执行计划、故障矩阵、Spike 报告
├─ openspec/                           # OpenSpec change 提案与规格
└─ dsh-agent-runtime-dock/             # 发布的 npm 包
   ├─ package.json / package-lock.json / icon.svg
   ├─ src/
   │  ├─ index.mjs                     # 公共入口（不静态依赖 DSH 包）
   │  ├─ plugin.mjs                    # Cordis 插件装配与 UI API 挂载
   │  ├─ dock.mjs                      # host-agnostic Dock 核心（路由/Link/Factory）
   │  ├─ capture.mjs                   # 捕获官方 AgentLoop Factory
   │  ├─ native-driver.mjs
   │  ├─ link.mjs / link-store.mjs
   │  ├─ management/                   # Registry、Resolver、Adapters、Launcher、Console、UI API
   │  ├─ runtime/                      # ExternalAgentFacade 与共享桥
   │  └─ drivers/{claude,opencode}/    # 外部 Driver
   ├─ client.js / ui/                  # DSH 客户端 UI 扩展与独立管理台
   ├─ test/                            # node:test 测试
   ├─ test-support/                    # 真实 DSH 宿主夹具与 fake SDK/Driver
   └─ experiments/1.2/                 # 1.2 隔离 Spike 实验代码
```

## 3. 环境与常用命令

- Node.js **>= 24**（已验证 DSH 内置 Node `24.22.3`）。
- Host 版本门禁：`@deepseek-ai/dsh-agent-loop` 必须满足 `>=0.4.0-rc.1 <0.5.0-0`，范围外 fail-closed。
- 真实 DSH 测试需要本机有从 Desktop `app.asar` 解包的 0.4 包；通过 `DSH_NODE_MODULES` 指定 `.../dsh/node_modules` 路径。没有时 DSH 相关测试应干净跳过，不能伪装通过。
- 本机没有全局 `npm`/`pnpm` 时，使用：
  - Node：`C:\Program Files\nodejs\node.exe` 或 `C:\Users\mongezheng\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`
  - pnpm：DSH runtime 的 `dependencies\pnpm\bin\pnpm.cjs`
  - npm：`C:\Program Files\nodejs\npm.cmd`

运行测试（仓库根 → 包目录）：

```powershell
Set-Location dsh-agent-runtime-dock
& $node --test
```

按修改范围运行相关测试文件，例如：

```powershell
& $node --test test/dock.test.mjs test/plugin-rebind.test.mjs test/management/ui-api.test.mjs
```

常用构建/检查：

```powershell
& "C:\Program Files\nodejs\npm.cmd" pack --dry-run
```

## 4. 架构与硬性边界

1. **单 Factory**：全仓库只有一个 `ctx.agents.setFactory(dock)`，只在 `src/plugin.mjs` 注册。`dock.mjs`、`native-driver.mjs` 不得自行调用 `setFactory` 或持有宿主 `ctx.agents`。DSH 0.4 的宿主入口是 `dock.start(ownerCtx, request: AgentStartRequest)`（`request.kind: 'create' | 'resume' | 'data'`），由它映射到内部 Driver 契约；内部 Driver 契约仍为 `createAgent` / `resume` / `createFromData`。
2. **Dock 不感知 Native 特例**：`src/dock.mjs` 是 host-agnostic 核心，不 import DSH 包，不出现 `driverId === 'native'` 之类特判；所有 Driver 统一实现 `createAgent` / `resume` / `createFromData` / `dispose` 并返回标准 handle。宿主 0.4 的 `AgentFactory` 只要求 `start(ownerCtx, request)`，由 `src/dock.mjs#start` 适配。
3. **路由与 Link 唯一归属 Dock**：Driver 不直接写 Session Link、不直接选择 Driver；Link 以 DSH Session 日志中的最新 `plugin:agent-driver/session-link` 为准。
4. **外部会话不跑第二套模型请求**：外部 Driver 使用 `ExternalAgentFacade`；`loopCtx` 中官方 AgentLoop 只为捕获 Factory，不承担外部会话推理。
5. **模型与凭证单一来源**：模型/Provider/Endpoint/凭证只能来自 DSH Model Resolver / Adapter / Session Model Binding；禁止在 Driver 或 `queryOptions` 中写死或覆盖 model/effort/thinking/`ANTHROPIC_*` 等保留配置。凭证只能瞬时注入子进程环境，不得进入 argv、临时文件、日志、Link 或 binding 记录。
6. **Fail-closed**：Host 版本不识别/超范围、模型不兼容、凭证不可用、Driver 无法调用、能力不支持时必须显式报错并拒绝启动或拒绝请求，不能静默降级。
7. **资源所有权**：谁打开 `SessionData` / 子进程 / MCP server，谁负责在所有失败路径关闭；`createFromData` 失败、handle 校验失败、重绑失败回滚都必须释放写句柄，避免 `SessionAlreadyOwnedError` 或孤立 Session。handle `dispose()` 必须幂等。DSH 0.4 下持久化恢复统一走 `ctx.agents.resume({ resumeSessionId })`；`createFromData` 只接受 `mode: 'create'`，`mode: 'restore'` 已由宿主移除。
8. **不修改官方 DSH 包**：不修改解包目录、生产 DSH profile 的依赖源码或参考项目；通过公共契约和插件适配实现需求。
9. **历史会话与空白会话**：只有尚未开始 turn 的空白会话允许切换 Driver；非空白/冷历史会话必须保持锁定，不能写入错误选择或破坏 persisted Link/Model Binding。

## 5. 版本号与发布规范

版本号遵循 **SemVer**：`MAJOR.MINOR.PATCH`，以 `dsh-agent-runtime-dock` npm 包版本为准。

### 5.0 当前迭代基线（2027-01-01）

- **当前发布版本：`dsh-agent-runtime-dock@2.1.1`**（npm `latest`；2.1.0 Subagent 自选 Core Loop 的设置页 native 内置子代理徽标补丁）。
- **下一个版本从 `2.1.2` 开始**（按变更类型选择 PATCH/MINOR/MAJOR）；不要基于记忆或历史文档从 `2.0.x` 重新递增。
- **已发布版本序列（截至 2027-01-01）**：`2.1.1`（native 内置子代理徽标）← `2.1.0`（Subagent 自选 Core Loop：Claude / OpenCode 作为子代理目标 + `subagent_core` 选择工具）← `2.0.5`（插件图标）← `2.0.2`（运行时版本放宽 + 驱动安装状态点）← `2.0.1`（生命周期/安全/OpenCode 懒启动/Claude baseURL）← `2.0.0`（DSH 0.4 适配）。`2.0.3`、`2.0.4` **从未发布**，不要回填或当作已发布版本。ACP Core 适配代码自 `2.1.0` 起随包发布但为**实验性**（草案设计，仅显式配置 `acp.cores` 时启用）；在其成为受支持能力之前，相关迭代按 MINOR 规划并单独承诺。
- **每次跨版本升级前必须核对以下来源**，取“当前最高已发布版本 + 本次递增位”：
  1. `node -p "require('./dsh-agent-runtime-dock/package.json').version"`
  2. `docs/CHANGELOG.md` 最上方的 `## X.Y.Z — YYYY-MM-DD`
  3. `npm view dsh-agent-runtime-dock version dist-tags --registry=https://registry.npmjs.org/`
  4. `git log --oneline -5` 与 `git tag --list 'v*'`
- 当前 DSH 宿主范围：`>=0.4.0-rc.1 <0.5.0-0`；自 `2.0.0` 起不支持 DSH 0.3。
- 插件图标规则与后续新增 Core 的更新流程见 [`docs/icon-update-guide.md`](./docs/icon-update-guide.md)。

### 5.1 递增规则

| 变更类型 | 版本位 | 示例 |
|---|---|---|
| 向后兼容的问题修复（重绑回滚、恢复失败、会话不可用、UI/API 修复等） | **PATCH** | `1.1.0 → 1.1.1` |
| 向后兼容的新功能/新能力/新配置/新 UI/新支持项 | **MINOR** | `1.0.1 → 1.1.0` |
| 破坏性变更（Driver 契约、协议、持久化格式、宿主范围等不兼容调整） | **MAJOR** | `1.x.x → 2.0.0` |
| 预发布 | `-alpha.N` 等后缀 | `1.0.0-alpha.1` |

注意：

- **PATCH 只用于修复和兼容性增强**；如果包含新能力或行为扩展，用 MINOR。
- 已经发布到 npm 的版本不可复用、覆盖或回退；历史上 `1.1.0` 已发布，后续修复只能是 `1.1.1+`（不能发布更低的 `1.0.2` 作为 `latest`）。
- 版本历史只记录在 `docs/CHANGELOG.md`，最新版本放在最上面，格式：`## X.Y.Z — YYYY-MM-DD`。不要改写已发布版本的历史记录。
- 同步修改：
  - `dsh-agent-runtime-dock/package.json` 的 `version`
  - `dsh-agent-runtime-dock/package-lock.json` 顶层 `version` 与 `packages[""].version`
  - `docs/CHANGELOG.md`
  - 必要时同步 README 中的版本/能力说明。
- 发布前不运行会修改源码的格式化脚本（仓库无构建步骤，发布的是原始 ESM/JS/UI 文件）。

### 5.2 发布前检查清单

1. 确认工作区改动范围与 `git status`，不包含临时文件、`.tgz`、密钥或生产数据。
2. 运行相关测试；涉及插件/Dock/Driver/UI 修复至少跑对应回归测试与相关真实 DSH 宿主测试。记录真实通过/跳过/阻塞数量，不夸大。
3. 更新版本号与 `docs/CHANGELOG.md`。
4. 分开提交功能/修复 commit 与发布 commit，例如：
   - `fix(plugin): ...`
   - `chore(release): dsh-agent-runtime-dock X.Y.Z`
5. 本地打包验证：
   ```powershell
   & "C:\Program Files\nodejs\npm.cmd" pack --dry-run
   ```
6. 发布 npm（必须使用显式 npmjs registry，注意本机用户环境可能默认 npmmirror）：
   ```powershell
   & "C:\Program Files\nodejs\npm.cmd" publish --registry=https://registry.npmjs.org/ --access public
   ```
   若账号触发 2FA，使用具备发布权限且免 OTP 的 token；不得把 token 写入仓库或日志。
7. 打 annotated tag 并推送：
   ```powershell
   git tag -a vX.Y.Z -m "dsh-agent-runtime-dock X.Y.Z"
   git push origin main
   git push origin vX.Y.Z
   ```
8. 在 GitHub 创建对应 Release（与 tag 一致，例如 `v1.1.1`），附发布说明与验证结果；如有需要，附加 `npm pack` 生成的 `.tgz` 资产。
9. 发布后验证 registry 的 `latest` 与版本：
   ```powershell
   & "C:\Program Files\nodejs\npm.cmd" view dsh-agent-runtime-dock version dist-tags --registry=https://registry.npmjs.org/
   ```

### 5.3 本地 DSH 联调安装（link 模式）

本地开发不要用 npm 安装副本覆盖本地 DSH profile，使用 pnpm `link:` 依赖：

- Profile 目录（本机）：`C:\Users\mongezheng\.dsh\profiles\desktop`
- `package.json` 依赖：
  ```json
  "dsh-agent-runtime-dock": "link:D:/project/dsh-agent-loop/dsh-agent-runtime-dock"
  ```
- 用 profile 内的 pnpm 执行：
  ```powershell
  & $node $pnpm add "dsh-agent-runtime-dock@link:D:/project/dsh-agent-loop/dsh-agent-runtime-dock"
  ```
- 期望 `node_modules/dsh-agent-runtime-dock` 为 Junction/软链指向工作区；工作区改动即时生效。
- profile 的 `package.json`、`pnpm-lock.yaml`、`cordis.patch.yml`、`.npmrc` 属于本机配置，**不提交到本仓库**。
- 不要用测试/诊断脚本读写生产 `~/.dsh/sessions`、profile 配置或凭证；需要复现必须使用隔离临时 `DSH_HOME` / `createTestHost`。

## 6. 开发规范

### 6.1 代码风格

- 全部使用 **ESM**（`"type": "module"` 或 `.mjs`），TypeScript 仅存在于文档/类型说明，不引入构建步骤。
- Node 内置模块使用 `node:` 前缀（`node:fs`、`node:path`、`node:test` 等）。
- 2 空格缩进、单引号、无分号；与周围文件保持一致。
- 导出函数与复杂逻辑写简洁 JSDoc；注释用英文、说明“为什么/不变量”，不要复述代码。
- 错误应带有稳定 `code`（如 `DRIVER_*`、`CLAUDE_*`、`OPENCODE_*`、`MODEL_*`）与必要 `details`，保留原始 `cause`；清理/关闭错误不得吞掉主错误，但清理失败不得掩盖原始异常。
- 不新增第三方依赖，除非用户明确要求并评估许可证/体积/安全；当前运行时依赖固定为 `@anthropic-ai/claude-agent-sdk@0.3.358`、`@opencode/sdk@2.6.7`、`zod@4.6.7`。
- 不修改 `client.js` 的既有 UI 注入/选择器语义除非任务明确要求；UI 逻辑遵守 DSH 客户端现有 `h()`/portal/样式约定。

### 6.2 模块职责

- `src/plugin.mjs`：仅负责插件装配、服务和 Driver 注册、UI API 路由、插件卸载清理；不要在其中塞入 Driver 业务。
- `src/dock.mjs`：路由、选择、Link 持久化、handle 包装、liveHandles 跟踪；保持纯 ESM/host-agnostic。
- `src/drivers/*`：Driver 内部 create/resume/restore/runtime 细节；必须通过统一 handle 返回，不直接操作 Host Factory 槽位。
- `src/management/*`：Runtime Registry、CLI discovery、health、model resolver/adapters/binding、UI API；不要绕过 manager 直接读 Secret。
- `src/runtime/*`：外部 Agent 共享生命周期、投影、桥；修改时同时检查 Claude/OpenCode 两个 Driver 兼容性。

### 6.3 安全与数据保护

- 禁止读取/修改/提交生产 `~/.dsh/sessions`、`.credentials.yaml`、用户 `.npmrc`、`.claude/settings.json`、持久化 Secret 或真实生产数据库，除非用户在明确任务中授权；测试/复现用隔离临时目录与 mock/假 Driver。
- 禁止在日志、错误消息、Link、binding、argv、测试快照中输出明文 token/API key；错误链需脱敏。
- 不创建、不粘贴、不提交真实密钥到仓库；不要用 shell history/临时文件保留 token。
- 诊断生产问题时优先看代码、契约、日志摘要与脱敏执行记录；不得伪造测试/验收结果。

### 6.4 测试规范

- 使用 `node:test` + `node:assert/strict`；测试文件放在 `dsh-agent-runtime-dock/test/`，DSH 夹具在 `test-support/`。
- 测试命名保持既有风格：`case-XX`、`L1-XX`、`L2.3 ...` 等描述性名称；新增回归测试必须明确断言失败路径与资源清理。
- 只依赖真实 DSH 包的测试要像现有 `l1test`/`dshTest` 一样在缺包时 skip，不把环境缺失当 PASS；真实 smoke 没有临时凭据时如实标记 BLOCKED。
- 不删除/弱化既有断言来让测试变绿；修复行为而不是改测试预期。
- 改动涉及以下路径必须覆盖：
  - Driver 失败/取消/超时/Dispose 后的 session data 关闭与句柄清理；
  - Resume/restore 后历史兼容、绑定保留与显式切换语义；
  - 空白会话 rebind 失败回滚后仍为 live Agent、可继续发送；
  - 非空白/冷历史会话锁定与 UI API 拒绝逻辑。
- 跑测试时优先用相关测试子集，提交前运行受影响包级测试；发布前跑稳定相关套件并记录结果。

## 7. 文档与变更记录

- 用户可见行为修复/功能必须更新 `docs/CHANGELOG.md`；文档放到 `docs/` 对应版本目录，报告命名与现有约定一致（`*-report.md`、验收报告等）。
- 架构/契约变化同步更新 `docs/01-agent-driver-contract.md`、相关 RFC 或 OpenSpec `openspec/changes/<change>/` 下的 proposal/design/specs/tasks。
- 不修改已关闭 Spike（如 S1/S2/S3）的既有报告与证据文件，除非用户明确要求；新增实验时间/结果写到对应报告或新目录。
- 文档中不嵌入真实会话内容、用户路径中的敏感信息、凭证或完整 token。

## 8. 1.2 Session Runtime Migration 约定

- 1.2 工作（RFC、Spike S1–S4、Phase 1）必须遵守 `docs/09-1.2-session-runtime-migration-rfc.md` 与 `openspec/changes/` 中已批准的约束。
- Spike 实验只放在 `dsh-agent-runtime-dock/experiments/1.2/` 与对应临时隔离目录，不修改 `src/` 生产代码（除非任务已授权进入生产修复/Phase 1）。
- S1/S2 类真实 Provider smoke 需要显式临时凭据（如 `S1_REAL_SMOKE_API_KEY` / `S2_REAL_SMOKE_API_KEY`）；无凭据标记 BLOCKED，不得伪造 PASS。
- S4 Native Integration 必须等待 S3 Request Lifecycle 完成并验收后再启动；Phase 1 实现需单独授权。
- 模型切换/默认模型语义：`ModelBindingService` 在 resume 时默认保留 Session 持久化 binding；新增“跟随 DSH 当前模型/会话级切换”行为必须有明确授权、双 Driver 一致性与回归测试，不得悄悄改变 binding 语义。

## 9. Git 与协作规范

- 提交信息使用 Conventional Commits：`feat:`、`fix:`、`chore:`、`docs:`、`test:`、`refactor:` 等，按逻辑拆分提交（功能修复、发布版本、文档/Spike 分开）。
- 未经用户明确要求，不执行 `git commit`、`git push`、`npm publish`、GitHub Release 或打 tag；用户授权后也要先检查状态与 diff，不包含未预期文件。
- 不 amend、不 force-push、不重写已推送历史；不覆盖他人的未提交改动；工作区存在无关改动时只提交本任务相关文件。
- `.gitignore` 已忽略：`node_modules/`、`.cordis/`、`*.log`、临时实验输出、`*.tgz`、`.credentials.yaml`、`*.pem`、`*.key` 等；不要强行加入版本库。
- 生成/更新 `AGENTS.md` 等协作文档时保持与实际代码、脚本、发布流程同步；流程变化时同步修订本文件。

## 10. 完成定义（DoD）

交付前逐项确认：

- [ ] 改动遵循模块边界与安全边界，无硬编码凭证/模型/生产数据访问。
- [ ] 新增/修改代码有对应回归测试；测试真实通过，跳过/阻塞项如实说明。
- [ ] 失败路径完成资源释放（SessionData、子进程、MCP、handle），错误码与消息清晰。
- [ ] 用户可见行为/版本变化已更新 `docs/CHANGELOG.md` 与必要文档。
- [ ] 若涉及发布：版本号已按 SemVer 递增，`package.json` 与 lock 同步，`npm pack` 检查通过，npm/Git 发布步骤按用户明确授权执行并完成 registry 验证。
- [ ] 最终总结说明：修改文件、根因/方案、测试结果、未完成/阻塞项，以及是否已 commit/push/publish。
