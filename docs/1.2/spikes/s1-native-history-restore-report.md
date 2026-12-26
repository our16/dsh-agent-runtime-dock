# S1 Spike 报告：Native History Restore

> 日期：2026-12-26  
> 结论：**CONDITIONAL**（19/21 PASS，0 FAIL，2 BLOCKED：真实 Provider smoke 无临时凭据；其余技术门槛全部通过）  
> 设计基线：`docs/09-1.2-session-runtime-migration-rfc.md`（Approved）  
> OpenSpec：`openspec/changes/spike-s1-native-history-restore/`

## 1. 环境与可复现性

- 工作区：`main`，HEAD `17f1c63`（`v1.1.0`）。本轮新增 `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/` 与本报告；`dsh-agent-runtime-dock/src/`、`client.js`、`package.json` 无改动；未安装依赖，未 commit/push/publish。未启动 S2、S4 或 Phase 1 生产实现。
- Node：`v25.1.0`（win32）。
- DSH：`0.3.0-rc.5` 真实包可用（`hasDshPackages() === true`）；使用真实 `Context` / `PersistedSessionDataService` / `SessionData` / `SessionStore` / `AgentRegistry` / `AgentLoop` / JSONL persistence / `SystemPrompt` / `ToolsService` / `LlmRuntime` 与生产 `Native Driver`（`src/capture.mjs` + `src/native-driver.mjs`），只读复用，未修改官方包或生产代码。
- LLM Provider：本地确定性 mock（用于全部 19 个非真实 smoke 用例）；不发起网络请求，不用真实凭据。真实 smoke 仅通过显式 `S1_REAL_SMOKE_API_KEY` 触发（本次未设置），使用官方 `@deepseek-ai/dsh-llm-deepseek` `DeepSeekAdapter` 路径；本次未发起真实 Provider 请求。
- 未在 S1 中启动 Claude Agent SDK / OpenCode CLI（外部历史由 fixture 事件日志按真实 1.1.0 外部 Driver 形状构造；SDK/CLI 版本 `0.3.358`/`2.6.7` 仅作为外部 Link 记录基线，不代表本 Spike 启动了对应进程）。
- 隔离策略：每个场景创建全新临时根 `<os-tmp>/dsh-spike-1.2-*/dsh-home`，子进程环境只通过 env 对象传入，不修改父进程 `process.env.DSH_HOME`；`finally`/`dispose` 清理并验证临时数据删除。不读取/写入真实 `~/.dsh`、Desktop profile、会话数据库或持久化 Secret。
- 复现命令（在 `dsh-agent-runtime-dock/` 下）：

```powershell
& 'C:\Program Files\nodejs\node.exe' experiments/1.2/s1-native-history-restore/run-cases.mjs
```

- 机器可读产物（`.gitignore` 的 `**/logs/` 忽略，不复制临时会话数据）：
  - `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/logs/s1-summary.json`
  - `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/logs/s1-summary.sha256`
  - 本次运行摘要 SHA-256：`sha256:724c3121965a349e3a9b995441164b497c043fb3f95189d6c0a66e3c2c353926`
- 是否使用真实凭据：**否**（`S1_REAL_SMOKE_API_KEY` 未提供；真实 Provider smoke 如实 `BLOCKED (credential unavailable)`）。

## 2. 用例结果

运行结果：**21 个用例：19 PASS，0 FAIL，2 BLOCKED**。两个 BLOCKED 仅为真实 Provider smoke 的 Claude→Native / OpenCode→Native 凭据门禁。

| Case ID | 描述 | 模式 | 结果 | 证据摘要 |
|---|---|---|---|---|
| `S1-RESTORE-CLAUDE` | Claude 外部历史真实 DSH 宿主恢复 + 续聊 | 真实 DSH 宿主/JSONL/SessionData/AgentRegistry/AgentLoop + 生产 Native Driver + mock LLM | PASS | 11 事件 seed，restore 后 12 事件（仅追加 `session/end-seed`）；`deriveMessages()` 3 消息匹配；surface seq 匹配；turn 1→2；`agent/created source=resume`；setup/persona/tool 在 announce 前且进入请求；原日志前缀 digest 前后相同；新 turn 请求 6 消息含历史+新 prompt；新增真实 user 消息 1 条 + runtime-context 1 条；errors=0 |
| `S1-RESTORE-OPENCODE` | OpenCode 外部历史真实 DSH 宿主恢复 + 续聊 | 同上 | PASS | 11 seed→12 restored；`deriveMessages`/surface 匹配；turn 1→2；原日志前缀 digest `3bbfc6…94ac` 前后相同；请求 6 消息；续聊成功；errors=0 |
| `S1-RESTORE-MIXED` | Claude/OpenCode 连续切换混合历史恢复 + 续聊 | 同上 | PASS | 19 seed→20 restored；`deriveMessages`/surface 匹配；turn 2→3；原日志前缀 digest `7d2242…bf4b` 前后相同；请求 8 消息；续聊成功；errors=0 |
| `S1-RESTORE-LEGACY` | 1.1.0 外部旧会话（无 `request/header`、无 `model/selection`，含旧 Link/Binding 插件记录）恢复 + 续聊 | 同上 | PASS | 12 seed→13 restored；原日志前缀 digest `719b3f…65bc` 前后相同；旧 Link/Binding 记录保留；无 header 也能恢复并续聊；mock 路由 `s1-mock/s1-mock-model`；errors=0 |
| `S1-RESTORE-COMPLEX` | 复杂历史：Claude/OpenCode 外部工具、连续调用、结果、reasoning、未知 block | 同上 | PASS | 28 seed→29 restored；`deriveMessages`/surface 匹配；turn 2→3；原日志前缀 digest `51936e…158d` 前后相同；请求 12 消息包含完整原始历史 + 新 turn；errors=0 |
| `S1-COMPAT-FAST-PATH` | 已知目标工具配对 + 支持 block 快路径 | 纯 `inspectAndAdapt` | PASS | `adapted:false`；输出与输入 deep-equal；深拷贝不返回同一引用；输入未修改；stats toolCalls=1/known=1/paired=1 |
| `S1-COMPAT-FOREIGN-TOOL-PAIRS` | Claude `Read`/`Bash`/MCP 与 OpenCode `shell` 外部工具配对转换 | 纯 `inspectAndAdapt` | PASS | 9 消息→9 消息；4 个外部调用均配对；source driver、callId、args、result、completed/error 状态均出现在历史文本 blocks；无 `tool-call`/`tool` 角色残留；原顺序保持；输入未修改；输出 digest `bf06d5…54b3` |
| `S1-COMPAT-NORMALIZATION-UNKNOWN-REASONING` | 非 JSON 参数、超长截断、未知 block、reasoning/thinking 排除 | 纯 `inspectAndAdapt` | PASS | 5→5 消息；`reasoningStripped=3`，输出不含隐藏 reasoning；`unknownBlocks=2` 转为可读文本占位；非 JSON args 归一化为 JSON 字符串；args/result 各截断 1 次；仅 reasoning 的 assistant 消息被文本占位保留；输入未修改 |
| `S1-COMPAT-ORPHANS-EDGE` | 孤立调用/结果、连续调用、malformed/空消息 | 纯 `inspectAndAdapt` | PASS | 9→9 消息；orphanCalls=1、orphanResults=1、consecutiveToolCalls=1、malformedMessages=1、emptyMessagesReplaced=2；孤立项标记 `unknown`；每条消息保留且非空；不丢 turn；输入未修改 |
| `S1-COMPAT-DETERMINISM-PURITY` | 复杂 fixture 投影转换确定性、目标工具目录差异、冻结输入/纯度 | 纯 `inspectAndAdapt` | PASS | 同输入/同 profile 两次输出与 stats deep-equal；深冻结输入不变；输出不含隐藏 reasoning；扩大目标工具目录后 `foreignToolCalls` 5→0、输出与 stats 改变；参数 key 顺序归一化稳定；输出 digest `763318…7606` |
| `S1-SEAM-01-REQUEST-VIEW` | 真实宿主请求视图接缝原型 | 真实 DSH 宿主 + 公共 `llm/stream` waterfall 重派发 + `inspectAndAdapt` | PASS | 外层 loop 请求 `isAgentLoopRequest:true`、options/messages 冻结；provider 收到适配后的新 unmarked 请求（`isAgentLoopRequest:false`）；原请求未被修改；隐藏 reasoning 不进请求视图；provider 文本含 Claude/OpenCode 历史工具/结果块；DSH 日志 28→41 事件、前缀 digest `51936e…158d` 相同、`deriveMessages` 仍保留原始 reasoning/工具 blocks；errors=0 |
| `S1-SEAM-02-FAIL-CLOSED-CONTRACT` | 无接缝时 fail-closed 准备契约模拟 | 纯契约模拟 | PASS | 复杂历史无接缝：`allowed:false`、`HANDOFF_HISTORY_INCOMPATIBLE`、`seamRequired:true`；有接缝：允许且需适配；快路径：无需接缝；不静默丢历史 |
| `S1-PROVIDER-MOCK-CLAUDE` | Claude→Native 本地 mock Provider 验收 | 真实宿主 + 公共接缝 + mock Provider | PASS | 适配请求 6→6 消息；1 个外部工具配对转为文本；provider 收到历史工具/结果文本与 source driver；新 prompt 在请求中；assistant reply 与正常 turn 追加；原日志前缀 digest `24a551…ccb4` 相同；durable `deriveMessages` 仍保留原 tool-call blocks；errors=0 |
| `S1-PROVIDER-MOCK-OPENCODE` | OpenCode→Native 本地 mock Provider 验收 | 同上 | PASS | 适配请求 6→6 消息；`shell` 配对转为文本；原日志前缀 digest `3bbfc6…94ac` 相同；续聊成功；errors=0 |
| `S1-PROVIDER-MOCK-MIXED` | 混合历史→Native 本地 mock Provider 验收 | 同上 | PASS | 适配请求 8→8 消息；外部工具配对转换；原日志前缀 digest `7d2242…bf4b` 相同；续聊成功；errors=0 |
| `S1-REAL-SMOKE-CLAUDE` | Claude→Native 真实 Provider smoke | 仅显式临时凭据；官方 DeepSeek Messages adapter | BLOCKED | `credential unavailable`；`credentialProvided:false`；`realProviderRequests:0`；未读取生产凭据；未伪造 PASS |
| `S1-REAL-SMOKE-OPENCODE` | OpenCode→Native 真实 Provider smoke | 同上 | BLOCKED | `credential unavailable`；`credentialProvided:false`；`realProviderRequests:0`；未伪造 PASS |
| `S1-SAFETY-ISOLATION` | 隔离临时 DSH_HOME、生产路径拒绝、host 清理验证 | 共享 isolated harness + 真实 host | PASS | 路径模式 `<temp-root>/dsh-home`；3 个生产 `~/.dsh` 路径被 `DSH_HOME_NOT_ISOLATED` 拒绝；throwaway host dispose 后目录已删除；父进程 `DSH_HOME` 未变 |
| `S1-SAFETY-CANARY` | S1 Secret/历史/fact/reasoning/unknown canary 检测与缺失 | 共享 `assertNoSecretsOrHistory` | PASS | 5 类植入违规均被 `SAFETY_CANARY_LEAK` 检出且错误不回显 canary；fixture 已植入 fact/reasoning/unknown/history 标记；扫描 prior cases=17、节点 1113；无泄漏；证据中 canary 值 0 |
| `S1-SAFETY-APPEND-ONLY` | append-only 断言与恢复用例日志检查 | 共享 `assertLogAppendOnly` | PASS | fixture 追加通过；修改/删除历史被拒绝；全部 5 个 restore 用例记录 `appendOnly:true` |
| `S1-SAFETY-NO-PRODUCTION-TOUCH` | 生产代码/官方 DSH 包只读、无实验引用 | 只读 digest + import/export 扫描 + 共享 guard | PASS | 生产 `src/**`+`client.js` 65 文件 digest 前后相同 `784a24…c701`；官方 DSH 8 个接缝源文件 digest 前后相同 `d290b6…0e96`；生产 `.dsh` 与 repo `src` 路径被拒绝；扫描 64 个 src 文件无实验引用；`package.json` exports 无实验路径 |

## 3. 关键发现

### 3.1 真实 Native Restore 成功（真实 DSH 宿主）

- **真实宿主路径已验证**：`cases/restore-cases.mjs` 使用真实 DSH 0.3.0-rc.5 `Context`、`PersistedSessionDataService`、`SessionData`、`SessionStore`、`AgentRegistry`、`AgentLoop`（通过生产 `src/capture.mjs` 捕获官方 factory）、JSONL persistence、`SystemPrompt`、`ToolsService`、`LlmRuntime`，并由生产 `createNativeDriver` 调用 `createFromData(mode:'restore', setup, agentOptions)`。没有使用纯内存 fake 替代宿主机恢复路径。
- **官方持久化写入**：fixture 通过官方 `ctx.sessionData.create(sessionId, meta, { seed })` → `data.flush()` → `data.close()` 写入 JSONL；`restore` 前读取的持久化事件与 seed 逐事件相同；恢复通过 `ctx.sessionData.open(id,{mode:'write'})` → Native Driver `createFromData(mode:'restore')`。
- **setup/preset 挂载顺序**：timeline 为 `session:created → setup:start → setup:end → agent:created`；setup 中注册 persona prompt section 与 scoped `s1_marker_tool`；恢复后请求包含 persona marker 与预设工具；`header.agentPreset` 保留为 `s1-spike-preset`。
- **历史投影一致**：5 个 fixture 恢复后 `deriveMessages()` 与 fixture surface 投影 deep-equal；`session.surface.nodes` 与 fixture append surface seq 列表一致；restore 没有追加任何 surface/message 事件（仅追加非 surface 的 `session/end-seed`）。`agent/created` 的 `source` 为 `resume`。
- **续聊与日志不变**：每个 fixture 新增一个用户 turn 后均产生 1 次 mock Provider 请求，请求先包含完整恢复历史，再包含新系统/上下文/用户消息；只新增 1 条真实用户 user 消息（另 1 条 `runtime-context` 是真实 DSH loop 的正常上下文消息），无伪造历史消息；新 assistant reply 与 `turn/end completed` 正常追加；`assertLogAppendOnly` 通过，原始 fixture 前缀逐事件不变，原始 surface 事件顺序/内容不变。
- **turn/seq/resume 细节**：
  - restore 后事件 seq 连续，`session/end-seed`（非 inherited）作为普通 resume marker 追加；turn boundary `lastTurn` 保持 fixture 最后 turn，`openTurnStartSeq:null`。
  - 新 turn `turn/start.turn = fixtureLastTurn + 1`，结束后 `openTurnStartSeq:null`、`lastTurn` 正确递增。
  - **重要发现**：外部 1.1.0 日志无 `request/header`，因此恢复后的首个 Native 请求追加的 `request/header.reason` 为 **`initial`**（无 baseline header），而不是 `resume`；resume 语义由 `session/end-seed` 与 `agent/created source:'resume'` 体现。该行为是真实 DSH `buildRequest` 逻辑，S4/Phase 2 测试不应强制首 header reason 为 `resume`。

### 3.2 Historical Message Compatibility Adapter（纯原型）

- 快路径：已知目标工具 + 配对 + 支持 block → 输出与输入 deep-equal、`adapted:false`。
- 外部工具降级：Claude `Read`/`Bash`/`mcp__docs__search`、OpenCode `shell`/`mcp__dsh__lookup` 的成对调用/结果转为带 source driver、callId、参数、status、result 的历史文本 blocks；**不丢消息、不重排、不合并 turn**（`messagesOut === messagesIn`）。
- **Provider-valid 角色处理**：降级后的历史 tool result 消息从 `tool` 角色转为 `user` 角色的历史文本消息（保留原位置/顺序/数量）；原因是对目标 Provider 而言，失去匹配 `tool_use` 的 `tool` 角色会被官方 `dsh-llm-deepseek/src/serialize.ts` 以 `INVALID_REQUEST` 拒绝。原生已知且配对的目标工具仍保留 `tool-call`/`tool` 形态。
- reasoning/thinking 在所有角色中移除（`reasoningStripped` 统计）；仅 reasoning 的 assistant 消息用可见文本占位保留 turn，避免空 assistant 被 provider 序列化跳过而丢 turn。
- 未知 block 转为带类型与可读文本的文本占位；非 JSON 参数转为 JSON 字符串；参数和结果按 profile 上限确定性截断并带 `originalChars` 标记；孤立 call/result、连续调用、malformed/空消息均保留占位并计数。
- 确定性：同输入/同 profile 两次 deep-equal；冻结输入未被修改；目标工具目录更大时外部工具保持在原生形态（stats/输出变化）；参数 key 顺序归一化稳定。

### 3.3 Provider Request Seam 调查结论（重点）

**结论：`Provider Request Seam: AVAILABLE`（公共 API 路径可用，但不是 frozen loop request 的直接原地改写接缝）**。

#### 真实 DSH 0.3.0-rc.5 代码证据

1. **Native loop 构造 frozen request**：`dsh-agent-loop/src/agent.ts`
   - `agent/pre-step`（源文件约 299–305 行）只接收/替换本轮从 inbox claim 的新 `UserMessage[]`；这些消息随后在 `step()`（约 446–451 行）通过 `session.append('user/message', message, { surfaceOp:'append' })` 写日志，不能用于改写既有历史。
   - `agent/request`（约 600–632 行）是 deprecated 的仅配置 waterfall；类型文档明确 "this waterfall cannot mutate messages"（`dsh-agent/src/runtime-types.ts` 约 353–374 行）。
   - `buildRequest()`（约 710–719 行）调用 `session.deriveMessages()`，对消息/数组 `deepFreeze`/`Object.freeze`，再用 `markAgentLoopRequest(...)` 包装为 frozen request；`step()`（约 472 行）通过 `preparedCall?.stream(request) ?? ctx.llm.stream(request)` 发出请求。
2. **公共 `llm/stream` waterfall**：`dsh-llm/src/index.ts`
   - 事件文档（约 66–78 行）明确：`llm/stream` 包裹每次模型调用；LOOP-built request 带 process-local marker 且 deep-frozen（mutation throws），listener "read it, never rewrite it"；listener 可以 yield 自己的 chunks 来 short-circuit。
   - `stream()` → `streamWithRegistration()`（约 1165–1178 行）通过 `ctx.waterfall(this, 'llm/stream', options, () => adapterStream(options, prepared))` 分发；`preparedCall.stream`（约 994–1012 行）同样进入该 waterfall。
   - `markAgentLoopRequest` / `isAgentLoopRequest` 是公开导出（`dsh-llm/src/call-config.ts` 约 8、76–88 行）。
   - 既有 DSH 插件已使用 `llm/stream`（如 `dsh-session-checkpoint-policy/src/index.ts:64`、`dsh-session-title/src/index.ts:405`），但当前仅观察/包装 `next()`。
3. **Session message projection 不能改写既有历史**：`dsh-session/src/surface.ts` 的 `SessionMessageProjection`（约 34–47 行）只解释 plugin-owned event 类型；`dsh-session/src/session.ts:223` 的 `deriveMessages()` 从 surface 事件派生消息。
4. **Provider 序列化约束**：官方 `dsh-llm-deepseek/src/serialize.ts` 对 reasoning 输出为 thinking，对未知 assistant/user block 抛 `UNSUPPORTED_CONTENT`，并对无匹配 call 的 tool_result、未解决 tool call 抛 `INVALID_REQUEST`。这验证了 compat adapter 必须成对处理/降级而非只改工具名。

#### Prototype 机制与运行证据

- 原型在真实 host 中注册公开 `ctx.on('llm/stream', (options, next) => ...)`：仅当 `isAgentLoopRequest(options) === true` 且 `options.sessionId` 匹配目标会话时，调用纯 `inspectAndAdapt`，创建**新的、未标记的 in-memory request** `{ ...options, messages: adaptedMessages }`，通过公开 `ctx.llm.stream(adaptedRequest)` 重派发。新的请求再次进入 `llm/stream` 时 `isAgentLoopRequest === false`，listener 直接 `next()`，最终到达 adapter。未修改/不会进入 DSH 日志。
- 实测（`S1-SEAM-01-REQUEST-VIEW`）：
  - 外层 loop 请求：`isAgentLoopRequest:true`、options/messages 均 frozen；对冻结 messages 的 `push` 尝试抛 `TypeError`；原请求 digest 适配前后不变，仍保留原 reasoning/tool-call/unknown 内容。
  - 内层适配请求：`isAgentLoopRequest:false`；Mock Provider 收到 12 条适配消息（全部文本 blocks，共 20 text blocks；无 reasoning/thinking/tool-call/未知内容块），包含 Claude/OpenCode source driver、callId、args、result；`adaptedDigest` 与 provider 收到消息 digest 一致；2 个 reasoning/unknown 被处理（stats: reasoningStripped=2、unknownBlocks=2、foreignToolCalls=5、pairedToolCalls=5、messagesIn=12/messagesOut=12）。
  - DSH Session Log 28→41 事件，前缀 digest `51936e…158d` 完全相同，`appendOnly:true`；`deriveMessages()` 仍是原始持久视图（仍含 reasoning/tool-call blocks）。
  - 官方 DSH 包源码 digest 前后相同（8 个文件），无 monkey patch、无官方包修改。
- **限制/风险（必须在报告中保留）**：该接缝依赖公共 waterfall 的 short-circuit + 公开 `ctx.llm.stream()` 重派发；它重跑了 adapter 的 exact-model/config preparation（丢失外层 `preparedCall` 的 registration generation/retryPolicy 复用）。调用参数必须保持 `provider/model/控件` 一致；如未来要求零重准备或严格 generation pinning，应推动 DSH 官方增加 direct request-view hook。若没有该公共 seam 或 runner 不接受重派发方案，则 Phase 2/3 必须对不兼容历史 fail-closed：`evaluateHistoryPreparation` 契约模拟已验证无接缝时返回 `HANDOFF_HISTORY_INCOMPATIBLE`，有接缝时才允许继续。
- 未发现必须修改 RFC D1–D9 的问题；该 seam 需要在 RFC §7.3/Phase 2 设计中明确接受并加入防护（`isAgentLoopRequest`+`sessionId` 过滤、禁止修改冻结请求、配置一致性检查、只对目标 Native 会话生效、避免递归）。

### 3.4 原始历史前后 digest

| Fixture | 原始 seed 事件数 | restore 后事件数 | 原始日志前缀 digest（restore+新 turn 后） | 结果 |
|---|---|---|---|---|
| Claude | 11 | 12 | `sha256:24a5516d5d13926cc4dc86b6056924dd0f25832ac6f5f79d71275a7b267bccb4`（前后相同） | PASS |
| OpenCode | 11 | 12 | `sha256:3bbfc682aabec653e443f094861e8e57c6eb734647ad2646e6f6933dcd0294ac`（前后相同） | PASS |
| Mixed | 19 | 20 | `sha256:7d22420bdfbb4893459ad428e93b2af389b74038ab0cf26bf257b3dde31afb4b`（前后相同） | PASS |
| Legacy 1.1.0 | 12 | 13 | `sha256:719b3f69813d4596e12fe5103ccceba66780a6dcc78826259ee138f6cfd565bc`（前后相同） | PASS |
| Complex | 28 | 29 | `sha256:51936e324a464c4b1af8341ee6c340e808348e715a6ec00b42bfc06b8993158d`（前后相同） | PASS |

所有 fixture 在 restore 前持久化事件与 seed 逐事件相同；restore 仅追加 `session/end-seed`（非 surface）；新 turn 仅追加正常事件（`agent/inbox/spliced`、`turn/start`、`step/start`、`system/message`、`user/message`×2 [1 runtime-context + 1 real prompt]、`request/header`、`request/context`、`assistant/message`、`step/end`、`turn/end`），原始前缀/表面事件没有任何修改、删除或重排。

## 4. 安全与兼容断言

- **`assertLogAppendOnly`：PASS**。fixture 追加通过；修改/删除历史被 `LOG_APPEND_ONLY_VIOLATION` 拒绝；5 个 restore 用例与 3 个 provider mock 用例日志均 append-only；seam 用例 DSH 日志前缀不变。
- **`assertNoSecretsOrHistory`（canary）：PASS**。植入 secret/history/fact/reasoning/unknown 5 类违规均被检出且错误不回显 canary；fixture 中确认植入 fact/reasoning/unknown/history 标记；扫描 prior cases=17、节点 1113；最终 summary gate 扫描 1231 节点；summary/report 不含真实 home 路径或任何 canary/fixture 正文；证据中 canary 值 0。
- **`assertNoProductionTouch`：PASS**。隔离临时根内路径通过；生产 `~/.dsh` 与 repo `src` 路径均被拒绝；生产 `src/**`+`client.js` 65 文件 digest 前后相同 `sha256:784a241920d1aacc050216e5495a95a3560288bb822b1cfe89e0d94b7e1cc701`；官方 DSH 8 个接缝源文件 digest 前后相同 `sha256:d290b65b83b1285be99176e33b1729a07cdcfd02f04ee769eaa1ca1bf1b10e96`；扫描 64 个生产 src 文件无 `experiments/1.2`/`shared/harness`/`s1-native-history-restore` 引用，`package.json` exports 无实验路径；无生产数据触碰。
- **安全门（runner 输出）**：`GATE-CANARY PASS`（1231 nodes）、`GATE-PRODUCTION-DIGEST PASS`、`GATE-OFFICIAL-DSH-READONLY-DIGEST PASS`（8 files）、`GATE-NO-PRODUCTION-TOUCH PASS`、`GATE-TEMP-CLEANUP PASS`、`GATE-FINAL-SUMMARY-CANARY PASS`。
- **1.1.0 兼容**：`S1-RESTORE-LEGACY` 使用旧外部日志形状（无 `request/header`、无 `model/selection`，含旧 Link/Binding 插件记录）恢复成功；旧记录保留且原始日志前缀不变；`deriveMessages()`/surface 一致；新 turn 用 mock 默认路由 `s1-mock/s1-mock-model` 正常续聊。
- **DSH 持久化严格校验发现**：
  - 真实 DSH JSONL/SessionData 读取验证会拒绝 `request/header` 位于 open turn 之外（共享 S3 `mixedHistoryFixture` 的尾部 header 顺序在 S1 外部 fixture 中已移除/规范化，之后才能持久化恢复）。
  - `step/end` 会拒绝未解决 tool call（`step/end leaves unresolved tool call ...`）；因此 S1 持久化 complex fixture 保持所有 tool call 配对，孤立调用/结果改由纯 compat adapter 用例覆盖。S2/S4 若生成可持久化的 fixture/handoff 日志，必须通过真实 DSH surface 校验。

## 5. 偏差、限制与未验证项

- **真实 Provider Smoke 未运行（唯一 BLOCKED 项）**：本次没有显式提供 `S1_REAL_SMOKE_API_KEY`，两个真实 smoke 用例如实 `BLOCKED (credential unavailable)`，未读取生产 profile/DB/Secret，未伪造通过。按 OpenSpec S1 design D-5/task 6.2，S1 门槛结论为 **CONDITIONAL（非 PASS）**；提供临时凭据补跑两例后才能转为 PASS。真实 smoke 代码路径已实现（隔离 host + 官方 `DeepSeekAdapter` + 显式 ephemeral key + 历史 fact 复用断言），但本次未做真实模型请求，属于未验证路径。
- **未启动 Claude Agent SDK / OpenCode CLI**：S1 目标是 Native 接管外部 Driver 写入 DSH 的历史；Claude/OpenCode 历史通过真实 1.1.0 外部事件形状 fixture 覆盖。外部首次 handoff 注入属于 S2。
- **请求视图接缝的局限**：见 §3.3。它是公共 `llm/stream` short-circuit + `ctx.llm.stream()` 重派发，不是可直接改写 frozen loop request 的 in-place hook；会重跑 adapter preparation。若产品/后续 DSH 版本要求不重跑，需要官方 request-view hook 或重新评估；无接缝时已提供 `HANDOFF_HISTORY_INCOMPATIBLE` fail-closed 契约。
- **未实现/未验证 S2/S4/Phase 1 范围**：未实现 Handoff Injection、RuntimeSwitchTransaction、崩溃恢复、turn guard、外部 Runtime 切回 Native 的完整事务、UI/API 或生产 `src/` 代码；未运行 D5 Binding commit（S3 已独立验证）。
- **Fixture 限制**：complex fixture 中孤立 tool call/result 不能通过真实 DSH 持久化校验，故持久化 fixture 全部配对；孤立/畸形投影只在纯 adapter 用例中验证。真实 Provider 的少数流式/tool 行为仅通过代码路径设计检查（冒烟 blocked），未做真实网络验证。
- **DSH 版本限制**：只验证 DSH `0.3.0-rc.5`；其他版本 fail-closed/未测试。

## 6. Go / No-Go 与最终结论

### 6.1 RFC §15 S1 门槛逐条对照

| RFC §15 S1 要求 | 结果 | 证据 |
|---|---|---|
| 1. Fixture 覆盖 Claude/OpenCode 投影事件、工具/结果/reasoning/未知 block、无 request/header、混合切换历史 | PASS | `S1-RESTORE-CLAUDE/OPENCODE/MIXED/LEGACY/COMPLEX`、共享/S1 fixtures |
| 2. `deriveMessages()`/surface 一致、turn/seq/resume 无错位、Native `createFromData(restore, setup)` 成功且 preset 挂载 | PASS | 5 个 restore 用例 timeline/derive/surface/turnBoundary/header/resume marker 断言 |
| 3. Historical Message Compatibility Adapter 配对、外部工具名、未知 block、降级视图、日志不改 | PASS | 5 个 `S1-COMPAT-*` 用例、5 个 restore append-only digest |
| 4. Provider 接受性：本地 mock + 真实 Provider smoke（Claude→Native、OpenCode→Native） | CONDITIONAL（本地 mock PASS；真实 smoke BLOCKED credential unavailable） | `S1-PROVIDER-MOCK-*` PASS；`S1-REAL-SMOKE-*` BLOCKED |
| 5. 请求视图接缝可行性与 fail-closed 结论 | PASS（接缝 AVAILABLE，公共 API 原型通过；fail-closed 契约模拟通过；含重派发 trade-off 说明） | `S1-SEAM-01-REQUEST-VIEW`、`S1-SEAM-02-FAIL-CLOSED-CONTRACT` |

### 6.2 最终明确结论

- **S1：CONDITIONAL**（19/21 PASS，0 FAIL，2 BLOCKED；唯一阻塞为真实 Provider smoke 无显式临时凭据；不是技术失败，但按 OpenSpec design D-5 不标 PASS）。
- **真实 Native Restore：PASS**（真实 DSH 宿主/持久化/AgentRegistry/AgentLoop + 生产 Native Driver，5 类历史全部恢复并续聊，日志 append-only）。
- **Provider Request Seam：AVAILABLE**（通过公共 `llm/stream` waterfall short-circuit + 公开 `ctx.llm.stream()` 重派发新请求；无官方包修改/无 monkey patch；不是 frozen request 原地改写，存在重跑 adapter preparation 的 trade-off，已在 §3.3 明确）。
- **真实 Provider Smoke：BLOCKED（credential unavailable）**（`S1_REAL_SMOKE_API_KEY` 未提供；未读取生产凭据；未伪造 PASS）。
- **是否允许进入 S2：允许（CONDITIONAL 放行）**。S2 是外部 handoff 注入的独立 P1 实验，不依赖未完成的真实 smoke；但其真实模型 smoke 同样必须使用显式临时凭据。若要求 S1 先达到无条件 PASS，则需先提供 `S1_REAL_SMOKE_API_KEY` 补跑两例真实 smoke。
- **是否存在阻止 S4 的架构问题：否**。未发现阻止 S4 的架构阻塞；S4 必须承接以下 S1 结论：
  1. Native restore 会追加非 surface 的 `session/end-seed`，restore/提交点计数/回滚对账必须将其视为合法追加；
  2. 外部无 `request/header` 的会话在 Native 首轮追加 `request/header reason:'initial'`（不是 `'resume'`）；
  3. 若目标 Native 会话历史包含外部工具/reasoning/未知 block，请求视图接缝必须在任何新 turn 前可用；无接缝时在 prepare 阶段 fail-closed `HANDOFF_HISTORY_INCOMPATIBLE`，不能进入 commit；
  4. 公共 seam 重派发需要保持调用配置一致并做 per-session 过滤/递归防护；
  5. 自定义/手写日志必须通过真实 DSH surface 校验（request/header 位于 open turn 内、tool call 配对完整）。
- **对 S2 的影响**：S2 可复用 compat adapter 的工具配对/状态/推理排除规则与“历史正文不落 DSH 日志”的原则；外部首轮 prompt 注入时需注意 provider 对孤立 tool result/未知 block 的拒绝；S2 真实 smoke 必须显式临时凭据并如实 BLOCKED。
- **对 RFC/OpenSpec 的修改建议（非阻塞，建议后续修订）**：
  1. RFC §7.3 补充 S1 实测接缝机制（`llm/stream` waterfall short-circuit + `ctx.llm.stream()` 重派发）及其 trade-off；明确是否接受该公共 API 形态，或安排 DSH 官方 direct request-view hook 作为 Phase 3/4 前置改进。
  2. RFC §7.3/§7.4 与 S1 design D-3 明确：降级历史 tool result 使用 `user` 角色文本消息（保留位置/顺序/数量）而非保留 `tool` 角色，以兼容 Provider 的 `tool_result` 配对校验；避免“roles preserved”歧义。
  3. RFC §4.1/§7 或 S4 design 记录：外部无 header 的 1.1.0 会话恢复 Native 后首个 `request/header` reason 为 `initial`，resume marker 由 `session/end-seed` + `agent/created source:'resume'` 表达。
  4. S1 OpenSpec tasks/spec 的最终结论枚举与报告模板统一包含 `CONDITIONAL`（当前 design D-5/report template 已有，task 6.2 可明确写 `PASS/CONDITIONAL/FAIL` 并列出凭据 BLOCKED 的补跑条件）。
  5. 共享 fixtures 后续若用于真实 DSH 持久化（S2/S4），建议提供 DSH-valid 版本：`request/header` 置于 open turn 内、持久化日志中 tool call 全部配对；S1 已在 loader 中做规范化并记录该发现。

## 7. 变更文件清单（本轮新增）

S1 实验代码：

- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/README.md`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/restore-host.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/compat-adapter-spike.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/request-seam-spike.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/production-guard.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/run-cases.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/cases/fixtures.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/cases/case-utils.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/cases/restore-cases.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/cases/compat-cases.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/cases/seam-cases.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/cases/provider-cases.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/cases/real-smoke.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/cases/safety-cases.mjs`

报告：

- `docs/1.2/spikes/s1-native-history-restore-report.md`

生成产物（gitignored，不提交）：

- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/logs/s1-summary.json`
- `dsh-agent-runtime-dock/experiments/1.2/s1-native-history-restore/logs/s1-summary.sha256`

生产代码/official 包未改动：`dsh-agent-runtime-dock/src/`、`dsh-agent-runtime-dock/client.js`、`dsh-agent-runtime-dock/package.json`；共享 S3 模块仅消费未改动；未启动 S2/S4/Phase 1；未 commit/push/publish。
