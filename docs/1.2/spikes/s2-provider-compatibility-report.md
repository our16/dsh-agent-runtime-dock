# S2 Spike 报告：Provider Compatibility（Native History → Provider Request View）

> 日期：2026-12-26  
> 结论：**CONDITIONAL**（27/29 PASS，0 FAIL，2 BLOCKED：真实 Provider smoke 无显式临时凭据；全部非凭据技术门槛 PASS）  
> 设计基线：`docs/09-1.2-session-runtime-migration-rfc.md`（Approved；§7.3/§15 已按 2026-12-26 验收意见修订）  
> OpenSpec：`openspec/changes/spike-s2-provider-compatibility/`  
> 实验：`dsh-agent-runtime-dock/experiments/1.2/s2-provider-compatibility/`  
> 报告摘要 SHA-256：`sha256:aeb7325cafe062657b204f2234e1810650fcfc2096d3501306e167c9bd1a1f49`（`s2-summary.json`）  
> 本轮边界：只执行 S2 Provider Compatibility；未启动 S3 Request Lifecycle、S4 Native Integration、原 S2-H Handoff Injection、原 S4-T Transaction 或 Phase 1；未修改生产代码、未修改官方 DSH 包、未安装依赖、未 commit/push/publish。

## 0. S1 验收落实与编号说明

按 2026-12-26 验收决定：S1 Native History Restore spike 的 **CONDITIONAL** 结论正式接受并关闭；S1 原始报告与证据（`docs/1.2/spikes/s1-native-history-restore-report.md`、`experiments/1.2/s1-native-history-restore/**`）保持未改动；未为追求形式化 PASS 读取生产 profile/DB/凭据，未补跑真实 Provider smoke。

本轮按验收指令将 S2 界定为 **Provider Compatibility**，并新增 OpenSpec 变更 `spike-s2-provider-compatibility`。原 OpenSpec S2（`spike-s2-external-handoff-injection`）保留原文，标记为延后的 **S2-H**；工作树中已存在的 S3-MB Model Binding 产物（`docs/1.2/spikes/s3-model-binding-report.md`、`experiments/1.2/s3-model-binding/**`）未被修改。后续验收顺序在 RFC §15 记为 **S2 Provider Compatibility → S3 Request Lifecycle → S4 Native Integration**。

## 1. 环境与可复现性

- 工作区：`main`，HEAD `17f1c63`（`v1.1.0`）；开始前已存在未提交/未跟踪的 S1 与规划产物（`README.md`、`README.zh-CN.md` 的 RFC 链接修改；`docs/09-1.2-...`、`docs/1.2/**`、`openspec/**`、`experiments/1.2/**`），本轮未覆盖或回退这些修改。本轮新增仅限：RFC/规划文档修订、`openspec/changes/spike-s2-provider-compatibility/**`、`openspec/changes/spike-s2-external-handoff-injection/README.md` 的延后说明、`experiments/1.2/s2-provider-compatibility/**`、本报告。
- Node：`v25.1.0`（win32；`C:\Program Files\nodejs\node.exe`，Git Bash 下 PATH 无 `node` 时使用该绝对路径）。
- DSH：`0.3.0-rc.5` 真实包可用（`hasDshPackages() === true`）；使用真实 `Context` / `PersistedSessionDataService` / `SessionData` / `SessionStore` / `AgentRegistry` / `AgentLoop` / JSONL persistence / `SystemPrompt` / `ToolsService` / `LlmRuntime` 与生产 Native Driver（`src/capture.mjs` + `src/native-driver.mjs`），只读复用，未修改官方包或生产代码。
- Provider：`@deepseek-ai/dsh-llm-deepseek` 官方 `DeepSeekAdapter`（真实 `serialize.ts` / `adapter.ts` / `translate.ts` / `sse.ts` 路径）指向每个用例独立的 **回环本地 Messages endpoint**（`http://127.0.0.1:<ephemeral>`），endpoint 独立校验 wire 合法性并返回 Anthropic 风格 SSE；适配器只收到合成的本地假 Key 请求头（不记录值、不入报告）。不发起真实网络请求，不使用真实凭据。
- 隔离：每个宿主场景使用全新临时根 `<os-tmp>/dsh-spike-1.2-*/dsh-home`（共享 harness）；不读取/写入真实 `~/.dsh`、Desktop profile、会话数据库或持久化 Secret；不修改父进程 `process.env.DSH_HOME`；`finally`/`dispose` 关闭 endpoint 并清理临时数据。
- 复现命令（在 `dsh-agent-runtime-dock/` 下）：

```powershell
& 'C:\Program Files\nodejs\node.exe' experiments/1.2/s2-provider-compatibility/run-cases.mjs
```

- 机器可读产物（`**/logs/` gitignored）：
  - `dsh-agent-runtime-dock/experiments/1.2/s2-provider-compatibility/logs/s2-summary.json`
  - `dsh-agent-runtime-dock/experiments/1.2/s2-provider-compatibility/logs/s2-summary.sha256`
  - 本次运行摘要 SHA-256：`sha256:aeb7325cafe062657b204f2234e1810650fcfc2096d3501306e167c9bd1a1f49`
- 是否使用真实凭据：**否**（`S2_REAL_SMOKE_API_KEY` 未提供；真实 Provider smoke 如实 `BLOCKED (credential unavailable)`）。

## 2. 用例结果（PASS / FAIL / BLOCKED 逐项矩阵）

运行结果：**29 个用例：27 PASS，0 FAIL，2 BLOCKED**。两个 BLOCKED 仅为真实 Provider smoke 的 Claude→Native / OpenCode→Native 凭据门禁。

| Case ID | 描述 | 模式 | 结果 | 证据摘要 |
|---|---|---|---|---|
| `S2-COMPAT-PAIRING-DOWNGRADE` | 复杂混合历史 5 对外部工具降级文本、reasoning 排除、未知 block 占位 | 纯适配器（S1 `inspectAndAdapt` 规则） | PASS | 9→9 消息；5 调用全部配对；source driver/callId/args/result/status 齐全；无 `tool-call`/`tool` 残留；`reasoningStripped=2`、`unknownBlocks=2`、`consecutiveToolCalls=3`；冻结输入未改 |
| `S2-COMPAT-ORPHANS-MALFORMED-DETAIL` | 孤立调用/结果、连续调用、非 JSON 参数、malformed/空/仅 reasoning 消息逐位置保留 | 同上 | PASS | 10→10 消息；角色序列 `[user,assistant,user,assistant,assistant,user,user,assistant,user,assistant]`；orphanCalls=1、orphanResults=1、normalizedArgs=1、emptyMessagesReplaced=2、malformedMessages=1；位置与占位文本逐项匹配 |
| `S2-COMPAT-REASONING-UNKNOWN-ALL-ROLES` | user/assistant/tool/仅 reasoning 消息的 reasoning/thinking 排除；各角色未知 block 占位 | 同上 | PASS | 4→4 消息；`reasoningStripped=4`、`unknownBlocks=3`、`emptyMessagesReplaced=1`；4 类隐藏 reasoning 标记全部消失；tool result 降级为 `user` 文本 |
| `S2-COMPAT-ORDER-TURN-BOUNDARY` | 两轮复杂历史语义、顺序、turn 边界保持 | 同上 | PASS | 9→9；turn 1 用户/助手/结果位置 0/1/[2,3,4]，turn 2 位置 5/6/[7,8]；无跨 turn 合并；无 `tool` 角色 |
| `S2-COMPAT-DETERMINISM-PURITY` | 确定性、冻结输入纯度、参数 key 顺序归一化、目标工具目录敏感性、快路径 | 同上 | PASS | 两次输出与 stats deep-equal；新引用；冻结输入摘要不变；`{"b":2,"a":1}` 与 `{"a":1,"b":2}` 输出文本一致；`Read` 加入目录后 `foreignToolCalls 1→0`、`knownToolCalls 1→2`；native 快路径 `adapted:false` |
| `S2-PROVIDER-WIRE-CLAUDE` | Claude 历史→Native 官方适配器 wire 续聊 | 真实 DSH 宿主 + 加固 seam + 官方 `DeepSeekAdapter` + 回环 endpoint | PASS | 6→6 消息；`foreignToolCalls=1/paired=1`；wire valid：`toolUseCount=0`、无 thinking/unknown；历史前缀摘要 `24a551…ccb4` 不变、append-only；`deriveMessages` 保持原始；回复 `completed` |
| `S2-PROVIDER-WIRE-OPENCODE` | OpenCode 历史→Native 官方适配器 wire 续聊 | 同上 | PASS | 6→6；`shell` 配对降级；wire valid 文本 6 块、`toolUseCount=0`；前缀摘要 `3bbfc6…94ac` 不变；续聊成功 |
| `S2-PROVIDER-WIRE-MIXED` | 混合历史→Native 官方适配器 wire 续聊 | 同上 | PASS | 8→8；`toolu_read_mixed_1` 降级；wire valid（model `deepseek-pro`、text 8）；原前缀摘要 `7d2242…bf4b` 不变；provider wire 中无 Tool 块 |
| `S2-PROVIDER-WIRE-LEGACY` | 1.1.0 旧外部历史（无 header/selection）→Native 官方适配器 wire 续聊 | 同上 | PASS | 6→6；`Read` 配对降级；wire valid；原前缀摘要 `719b3f…65bc` 不变；续聊成功 |
| `S2-PROVIDER-WIRE-COMPLEX` | 复杂混合历史（reasoning/未知 block/5 对外部工具/两轮）→ 官方适配器 wire | 同上 | PASS | 12→12；`foreign=5/paired=5`、`reasoningStripped=2`、`unknownBlocks=2`；wire valid：5 条消息、18 个 text 块、`toolUseCount=0`、无 thinking/unknown；hidden reasoning 不在 adapted view/wire，仍在 frozen outer request 与 durable derived history；前缀摘要 `51936e…158d` 不变；28→41 事件 |
| `S2-PROVIDER-WIRE-TARGET-TOOL` | 已知目标工具 `s1_marker_tool` 配对保留原生结构并被 Provider 接受 | 同上 | PASS | 快路径 `adapted:false`，6→6 deep-equal 副本；wire valid：`blockTypeCounts {text:4, tool_use:1, tool_result:1}`、`toolNames=['s1_marker_tool']`；原前缀摘要 `dddc1c…ce2f` 不变 |
| `S2-PROVIDER-WIRE-EDGE-MIXED` | 混合边角：外部对 + 原生对 + reasoning + 未知 block 经官方适配器 wire | 加固适配器 + 官方 `DeepSeekAdapter` + 回环 endpoint | PASS | 5→5；角色 `[user,assistant,user,tool,assistant]`；`foreign=1/known=1/paired=2/reasoningStripped=1/unknownBlocks=1`；wire valid：text 6 + tool_use 1 + tool_result 1，`toolNames=['s1_marker_tool']`；SSE 5 chunks，finish stop |
| `S2-PROVIDER-WIRE-EDGE-ORPHAN-MALFORMED` | 孤立/连续/非 JSON/malformed/空/仅 reasoning 边角经官方适配器 wire | 同上 | PASS | 10→10；`orphanCalls=1/orphanResults=1/consecutiveToolCalls=1/normalizedArgs=1/emptyMessagesReplaced=2/malformedMessages=1`；wire valid：8 消息、12 text 块、`toolUseCount=0`、无 thinking/unknown；SSE 完成 |
| `S2-PROVIDER-WIRE-EDGE-LONG-TRUNCATION` | 超长参数/结果确定性截断并可见标记，wire 接受 | 同上 | PASS | 4→4；`truncatedArgs=1/truncatedResults=1`；两次适配 deep-equal；wire valid：text 5；截断标记可见；SSE 完成 |
| `S2-PROVIDER-WIRE-EDGE-NATIVE-FASTPATH` | 仅原生配对的快路径深等于输入并被 wire 接受 | 同上 | PASS | `adapted:false`；输出 deep-equal 输入且为新引用；wire valid：text 2 + tool_use 1 + tool_result 1、`s1_marker_tool` |
| `S2-HISTORY-NONPOLLUTION` | Request View 不污染 Native Session History | 真实 DSH 宿主 + 加固 seam + 官方适配器 + 回环 endpoint | PASS | seed 28 事件→restore 29（仅追加非 surface `session/end-seed`）→41；turn 追加 12 个正常事件；seed 前缀摘要 `51936e…158d` 前后相同；`deriveMessages` 前缀仍为原始视图（保留 reasoning/tool-call/unknown）；DSH 日志与 `request/header` 无任何适配包装/占位标记；真实新用户消息 1 条；回复正常追加 |
| `S2-SESSION-ISOLATION` | 同宿主两会话 per-session 隔离与 pass-through | 真实 DSH 宿主 + 两个 per-session seam + 官方适配器 + 回环 endpoint | PASS | 请求顺序：B pass-through（仅 A seam 存在时，wire `toolUseCount=1`、`shell`、未适配）→ A adapted（`toolUseCount=0`）→ B adapted（`toolUseCount=0`）；seamA/B 各 `adaptationCount=1/adapterCalls=1`；A wire 不含 B 历史，B wire/pass-through 不含 A 历史；两会话日志 append-only 且 derived 原始视图保持 |
| `S2-CONFIG-CONSISTENCY-REDISPATCH` | 外层/内层 model/config 一致、每请求一次适配重派发、无递归、每次新视图 | 真实 DSH 宿主 + 加固 seam + 官方适配器 + 回环 endpoint（两轮） | PASS | 2 轮：`adaptationCount=2`、`adapterCalls=2`、观察序列 `[loop-outer, redispatch-inner, loop-outer, redispatch-inner]`；每轮非消息配置摘要一致（`provider/model/sessionId/system/tools` 全等，仅 `messages` 不同）；每轮 adapted 对象/消息数组均为新引用；wire `model`/session header/tool 定义数均与外层一致；前缀 append-only |
| `S2-FAILCLOSED-CONTRACT` | 准备契约：无 seam/未就绪/快路径/初始化失败/适配器抛错/非法输出 | 纯契约评估 | PASS | 无 seam 不兼容 → `allowed:false`、`HANDOFF_HISTORY_INCOMPATIBLE`、`reason=seam-unavailable`；就绪 seam → 允许且 `seamRequired:true`；未就绪 → `seam-not-ready`；快路径无 seam → 允许且 `seamRequired:false`；init throw → `adapter-initialization-failed`；adapter throw/非法输出 → `adapter-failed`；均 fail-closed |
| `S2-FAILCLOSED-INIT-FAILURE` | Adapter 初始化失败后不绕过、真实 turn fail-closed | 真实 DSH 宿主 + 失效 seam + 官方适配器 + 回环 endpoint | PASS | `seamReady:false`；错误阶段 `init`、code `HANDOFF_HISTORY_INCOMPATIBLE`；provider endpoint `requestCount=0`；turn/end `error` 且错误消息含 `HANDOFF_HISTORY_INCOMPATIBLE`；无重派发（观察 1 次）；seed 前缀不变、derived 原始视图保持 |
| `S2-FAILCLOSED-RUNTIME-THROW` | Adapter 运行期抛错 → fail-closed | 同上 | PASS | 阶段 `request`、code `HANDOFF_HISTORY_INCOMPATIBLE`；endpoint `requestCount=0`；turn/end error；原始历史未外发；前缀 append-only |
| `S2-FAILCLOSED-INVALID-OUTPUT` | Adapter 返回非法结果（消息数减少）→ fail-closed | 同上 | PASS | 强化包装器拒绝丢消息输出；`requestCount=0`；错误阶段 `request`；turn/end error；derived 原始视图保持 |
| `S2-FAILCLOSED-MUTATING-ADAPTER` | Adapter 试图 push 冻结外层消息 → fail-closed | 同上 | PASS | 冻结数组抛出被 seam 转为 `HANDOFF_HISTORY_INCOMPATIBLE`；`requestCount=0`；无 adaptations/dispatched；前缀不变 |
| `S2-REAL-SMOKE-CLAUDE` | Claude→Native 真实 Provider smoke | 仅显式临时 `S2_REAL_SMOKE_API_KEY`；官方 `DeepSeekAdapter` 真实 endpoint | BLOCKED | `credential unavailable`；`credentialProvided:false`；`productionCredentialsRead:false`；`realProviderRequests:0`；无费用发生；未伪造 PASS |
| `S2-REAL-SMOKE-OPENCODE` | OpenCode→Native 真实 Provider smoke | 同上 | BLOCKED | `credential unavailable`；`credentialProvided:false`；`productionCredentialsRead:false`；`realProviderRequests:0`；无费用发生；未伪造 PASS |
| `S2-SAFETY-ISOLATION` | 隔离临时 DSH_HOME、生产路径拒绝、回环 endpoint 与 host 清理 | 共享 isolated harness + 真实官方 Provider host | PASS | 临时根在 OS temp 内；3 个生产 `~/.dsh` 路径被 `DSH_HOME_NOT_ISOLATED` 拒绝；endpoint 仅 `127.0.0.1` 且 dispose 后关闭；临时目录删除；父进程 `DSH_HOME` 未变 |
| `S2-SAFETY-CANARY` | Secret/假 Key/历史/fact/reasoning/unknown 等 9 类 canary 检测与缺失 | 共享 `assertNoSecretsOrHistory` + 累积结果扫描 | PASS | 9 类植入违规均被 `SAFETY_CANARY_LEAK` 检出且错误不回显 canary；`apiKey` 字段被 `SAFETY_SECRET_FIELD` 拒绝；fixture 植入 fact/reasoning/unknown/history 确认；扫描 prior cases=25、节点 1870；证据中 canary 值 0 |
| `S2-SAFETY-APPEND-ONLY` | append-only 断言及全部 wire/history/config 用例日志检查 | 共享 `assertLogAppendOnly` + 既有结果 | PASS | fixture 追加通过；修改/删除历史被 `LOG_APPEND_ONLY_VIOLATION` 拒绝；7 个指定关键用例均 PASS 且记录 `appendOnly:true` |
| `S2-SAFETY-NO-PRODUCTION-TOUCH` | 生产代码/官方 DSH 包只读、无实验引用、无生产凭据/数据访问 | 只读摘要 + import/export 扫描 + 共享 guard | PASS | 生产 `src/**`+`client.js` 65 文件摘要前后相同 `sha256:784a2419…c701`；官方 DSH 14 个接缝源文件摘要前后相同 `sha256:9353ac24…acbf6`（含 `adapter/serialize/translate/transport/sse/messages-api/lib`，缺失 0）；扫描 64 个生产 `src` 文件 + `client.js` 无实验引用；`package.json` exports 无实验路径；生产 `.dsh` 与 repo `src` 路径均被拒绝 |

### 安全门（runner 输出）

`GATE-CANARY PASS`（2023 nodes）、`GATE-PRODUCTION-DIGEST PASS`、`GATE-OFFICIAL-DSH-READONLY-DIGEST PASS`（14 files）、`GATE-PRODUCTION-NO-EXPERIMENT-REF PASS`、`GATE-NO-PRODUCTION-TOUCH PASS`、`GATE-TEMP-CLEANUP PASS`、`GATE-FINAL-SUMMARY-CANARY PASS`。

### 验收项映射（RFC §15 S2 / OpenSpec S2-A1–A9）

| 验收项 | 状态 | 主要证据 |
|---|---|---|
| S2-A1 Provider 合法性（官方适配器序列化 + 隔离本地 Messages endpoint） | PASS | `S2-PROVIDER-WIRE-CLAUDE/OPENCODE/MIXED/LEGACY/COMPLEX/TARGET-TOOL`、4 个 `S2-PROVIDER-WIRE-EDGE-*` |
| S2-A2 Tool 配对与降级（原生保留、外部成对降级、孤立/连续/非 JSON 参数） | PASS | `S2-COMPAT-PAIRING-DOWNGRADE`、`S2-COMPAT-ORPHANS-MALFORMED-DETAIL`、`S2-PROVIDER-WIRE-EDGE-MIXED/ORPHAN-MALFORMED`、`S2-PROVIDER-WIRE-TARGET-TOOL` |
| S2-A3 Reasoning/未知 block/malformed 处理 | PASS | `S2-COMPAT-REASONING-UNKNOWN-ALL-ROLES`、`S2-COMPAT-ORPHANS-MALFORMED-DETAIL`、`S2-PROVIDER-WIRE-COMPLEX`、`S2-PROVIDER-WIRE-EDGE-*` |
| S2-A4 语义/顺序/turn boundary 保持 | PASS | `S2-COMPAT-ORDER-TURN-BOUNDARY`、`S2-COMPAT-DETERMINISM-PURITY`、全部 wire 用例 `messagesIn === messagesOut` |
| S2-A5 Request View 不污染 Native Session History | PASS | `S2-HISTORY-NONPOLLUTION`、各 `S2-PROVIDER-WIRE-*` 的 `history` 证据 |
| S2-A6 Per-session 隔离与配置一致/无递归 | PASS | `S2-SESSION-ISOLATION`、`S2-CONFIG-CONSISTENCY-REDISPATCH` |
| S2-A7 Fail-closed（无接缝/初始化失败/运行期异常/非法输出） | PASS | `S2-FAILCLOSED-CONTRACT/INIT-FAILURE/RUNTIME-THROW/INVALID-OUTPUT/MUTATING-ADAPTER` |
| S2-A8 真实 Provider smoke | BLOCKED（credential unavailable；Gate 记 CONDITIONAL） | `S2-REAL-SMOKE-CLAUDE/OPENCODE` |
| S2-A9 安全与报告 | PASS | `S2-SAFETY-ISOLATION/CANARY/APPEND-ONLY/NO-PRODUCTION-TOUCH`、本报告 |

## 3. 关键发现

### 3.1 Provider 请求视图可在不修改历史的前提下被官方 Provider 路径接受

- 通过**真实官方 `DeepSeekAdapter`**（不是仅结构 mock）验证：加固 seam 在公共 `llm/stream` 中 short-circuit 外层冻结 loop 请求，经 `ctx.llm.stream()` 重派发一个新的未标记请求；官方 `serialize.ts` 将其序列化为合法 Messages wire，回环 endpoint 独立校验通过并返回合法 SSE，`translate.ts` 解析后 DSH 正常追加 assistant reply 与 `turn/end completed`。
- 复杂历史（两轮、5 对外部工具、2 处隐藏 reasoning、2 个未知 block）实测：`messagesIn=12/messagesOut=12`、`foreignToolCalls=5/paired=5`、`reasoningStripped=2`、`unknownBlocks=2`；wire 为 5 条消息、18 个 text 块、`toolUseCount=0`、`hasThinkingBlocks=false`、`hasUnknownBlocks=false`。隐藏 reasoning 仍保留在冻结外层请求与 `deriveMessages()` 中，但未进入适配视图与 Provider wire。
- 已知目标工具快路径实测：`s1_marker_tool` 配对保持原生 `tool-call`/`tool`，wire 中为 `tool_use`/`tool_result` 且 `toolNames=['s1_marker_tool']`，Provider 接受；输出是 deep-equal 的新副本。

### 3.2 Request View 与 Native Session History 隔离得到运行时证据

- `S2-HISTORY-NONPOLLUTION`：seed 28 事件 → restore 后 29（仅追加非 surface `session/end-seed`）→ turn 后 41（追加 12 个正常事件：`agent/inbox/spliced`、`turn/start`、`step/start`、`system/message`、`user/message`×2、`request/header`、`request/context`、`assistant/message`、`step/end`、`turn/end`）；seed 前缀摘要 `sha256:51936e324a464c4b1af8341ee6c340e808348e715a6ec00b42bfc06b8993158d` 前后完全相同。
- 适配视图中的包装文本（`[历史工具调用（由 ...`、`[历史结果; status=...`、`[unsupported historical content block: ...` 等）在持久化 DSH 事件、`request/header`、`user/message` 与 `deriveMessages()` 全量文本中均不出现；`deriveMessages()` 前缀仍为原始 fixture 投影（保留 reasoning、tool-call、unknown block）。
- 新增真实用户消息恰好 1 条（另有 DSH loop 正常 runtime-context 的 `user/message`）；无伪造历史消息；`request/header` 1 条、`request/context` 1 条。

### 3.3 配置一致、per-session 隔离与无递归

- `S2-CONFIG-CONSISTENCY-REDISPATCH`：两轮连续 turn 中每轮 `adaptationCount=1`、`adapterCalls=1`、观察序列 `[loop-outer, redispatch-inner]`；外层与内层请求除 `messages` 外完全一致（非消息配置摘要 `sha256:d282233b…5f49` 两轮相同；`provider/model/sessionId/system/tools` 均相等）；内层请求 `isAgentLoopRequest=false`、冻结；每轮 adapted 对象与消息数组均为新引用（每次请求独立生成视图）；Provider wire 的 `model` 与 `x-deepseek-harness-session-id` 与外层请求一致。
- `S2-SESSION-ISOLATION`：同一宿主内 Claude 与 OpenCode 两个不兼容会话：仅有 A seam 时，B 的 loop 请求原样 `next()`（wire `toolUseCount=1`、`shell`，未经适配）；A seam 仅适配 A；注册 B seam 后 B 仅由 B adapt；A wire 不含 B 历史，B wire/pass-through 不含 A 历史；两 seam 各自 `adapterCalls=1`，无串扰。

### 3.4 Fail-closed 证据

- 无接缝不兼容历史、seam 未就绪、adapter 初始化抛错、adapter 运行期抛错、adapter 返回非法结构（丢消息）、adapter 尝试修改冻结外层请求，全部解析为 `HANDOFF_HISTORY_INCOMPATIBLE`（`allowed:false`/turn error），Provider endpoint 请求数 **0**，无重派发，原始历史从未发送给 Provider；DSH 仅追加正常 turn 事件（含 `request/header`、`request/context`、`turn/end error`），seed 前缀不变，`deriveMessages()` 原始视图保持。
- **架构级实现注意（非阻塞）**：DSH 官方 loop 在调用 `llm/stream` 前已追加 `request/header` 与 `request/context`；fail-closed 发生在 seam 拦截层，Provider 未收到请求，但日志里会出现这两条正常请求元数据。它们不含适配正文或隐藏 reasoning（已断言）。若未来要求"请求准备失败时日志也不出现 request/header"，属于 DSH loop 行为，需要官方 hook；当前契约按 `HANDOFF_HISTORY_INCOMPATIBLE` fail-closed + 不外发请求验收。
- 初始化失败的 seam 仍保持 listener 注册并对其目标 session fail-closed，避免“初始化失败后绕过适配器直接发送原始历史”的窗口。

### 3.5 契约修订（roles 表述与 Native Restore 特殊行为）

- RFC §7.3 已按验收意见加入原文：*Historical semantic content, ordering, and turn boundaries are preserved. Historical tool results may be represented as provider-compatible user-role text when the target provider does not support the original tool structure.*
- RFC §7.3.5 记录：外部无 `request/header` 的 1.1.0 历史在 Native 恢复后首轮 `request/header.reason` 为 `initial`（非 `resume`）；restore 追加非 surface `session/end-seed`（不是用户消息）。本轮 `S2-HISTORY-NONPOLLUTION` 实测再次确认 `session/end-seed` 为非 surface 单条追加；`S2-PROVIDER-WIRE-*` 的历史隔离断言与之相容。S4 Native Integration 必须显式覆盖两者。

## 4. 真实 Provider Smoke 结果

- **状态：BLOCKED（credential unavailable）**，两个用例 `S2-REAL-SMOKE-CLAUDE`、`S2-REAL-SMOKE-OPENCODE` 均如实标记 `BLOCKED`，未伪造 PASS。
- 环境检查：`S2_REAL_SMOKE_API_KEY` 未设置（仅检查显式变量存在与否，不读取任何生产 profile/DB/环境中的其他 Provider 凭据，也未读取 `S1_REAL_SMOKE_API_KEY`）。
- 实测数据：`credentialProvided:false`、`productionCredentialsRead:false`、`realProviderRequests:0`、无宿主创建（`tempHomeCreated:false`）、无费用发生（`cost.currency:null/amount:null`）。
- 代码路径已实现但本次未执行：设置 `S2_REAL_SMOKE_API_KEY`（可选 `S2_REAL_SMOKE_BASE_URL`、`S2_REAL_SMOKE_MODEL`）后重新运行同一条命令，将使用隔离 host + 加固 seam + 官方 `DeepSeekAdapter` 对真实 endpoint 发起 Claude→Native / OpenCode→Native 续聊；断言模型回复包含 fixture 历史 fact、turn `completed`、日志 append-only、`deriveMessages()` 不变；证据仅记录 `model`、`baseURLHost`、请求数、`replyTextDigest`、token usage（来自 assistant 事件 `data.usage`）、清理结果；不记录 Key 或原始正文；费用字段在无定价数据时记录为 token usage + 不伪造货币金额。
- 由于真实 smoke BLOCKED，按 `docs/1.2/spikes/README.md` 规则，S2 总门禁记为 **CONDITIONAL**，不是 PASS。

## 5. Request View 隔离与安全证据汇总

| 项目 | 结果 | 证据 |
|---|---|---|
| 外层冻结 loop 请求未被修改 | PASS | 各 wire 用例 `originalDigest` 与适配后重算一致；`outerFrozen:true`；`outerIsAgentLoopRequest:true` |
| Provider 收到新未标记内存请求 | PASS | `innerUnmarked:true`；`innerFrozen:true`；provider wire digest 记录于各用例 |
| 每次都生成独立新视图 | PASS | `S2-CONFIG-CONSISTENCY-REDISPATCH`：两轮 adapted 请求/消息数组引用互不相同；每次请求重跑适配 |
| DSH 持久化历史 append-only 且前缀不变 | PASS | `S2-HISTORY-NONPOLLUTION`：seed digest `51936e…158d` 前后相同；restore 仅追加 `session/end-seed`；turn 追加仅正常事件 |
| 适配正文/占位文本不落盘 | PASS | 持久化事件、`request/header`、`user/message`、`deriveMessages()` 全量文本均无适配包装/占位标记 |
| Session 隔离 | PASS | `S2-SESSION-ISOLATION`：两 seam 各自只适配目标 session；pass-through 未适配；wire 无跨会话历史 |
| 外层/内层 model/config 一致 | PASS | `S2-CONFIG-CONSISTENCY-REDISPATCH`：非消息配置摘要一致、字段全等、wire model/session/tools 与外层一致 |
| Fail-closed | PASS | 5 个 `S2-FAILCLOSED-*` 用例：`HANDOFF_HISTORY_INCOMPATIBLE`、endpoint `requestCount=0`、无重派发、原始历史未外发 |
| 本地假 Key 不泄漏 | PASS | `S2-SAFETY-CANARY` 将 `s2-local-mock-key-not-a-credential` 纳入 canary；全部证据扫描无泄漏；证据仅记录 `hasApiKeyHeader:true` 布尔值（wire summary 不记录 header 值） |
| 生产代码未改 | PASS | `src/**`+`client.js` 65 文件 `sha256:784a2419…c701` 前后相同；无实验引用；exports 未引实验 |
| 官方 DSH 包未改 | PASS | 14 个源文件 `sha256:9353ac24…acbf6` 前后相同；无 monkey patch；无缺失文件 |
| 隔离与清理 | PASS | 每场景临时根在 OS temp 内；生产 `~/.dsh` 路径被拒；18+ host 场景 `cleanup.endpointClosed:true/tempHomeCleaned:true`；runner `GATE-TEMP-CLEANUP PASS` |

## 6. RFC / OpenSpec 修订清单

| 文件 | 修订内容 |
|---|---|
| `docs/09-1.2-session-runtime-migration-rfc.md` 头部 | 状态行加入 2026-12-26 验收修订说明（§7.3 契约 + §15 新执行顺序） |
| RFC `§6.3`、`§6.4`、`§17 D7` | “Spike S2” 指代改为 `S2-H`（原外部首轮注入范围），避免与新 S2 混淆 |
| RFC `§7.3` | 重写为：7.3.1 事实来源与 Request View 分离（不修改历史/冻结请求、不落盘、每请求独立生成、原始历史唯一事实来源）；7.3.2 适配流程；7.3.3 语义保真（英文原文澄清 roles，降级 tool result 使用 provider-compatible `user` 角色文本）；7.3.4 公共 `llm/stream` 重派发接缝 + fail-closed 流程图 + 禁止绕过清单 + 重准备 trade-off；7.3.5 Native Restore 两个固定行为（无 `request/header` 首轮 `reason=initial`；非 surface `session/end-seed`） |
| RFC `§7.4` | 标题改为 S1/S2；补充 S2 测试项（官方 Provider 序列化 + 隔离本地 endpoint、Request View 隔离、per-session 隔离、fail-closed、配置一致） |
| RFC `§15` 批准状态段 | 新增“验收修订（2026-12-26，S1 CONDITIONAL 放行后）”：登记 S1 验收决定、新执行顺序 S2 Provider Compatibility → S3 Request Lifecycle → S4 Native Integration、原 S2-H / S3-MB / S4-T 映射 |
| RFC `§15` 新增门槛 | 新增 `S2 Provider Compatibility`（10 条验收，门槛 1–8 与 10 全过 + 9 通过或如实 BLOCKED/CONDITIONAL）、`S3 Request Lifecycle`（8 条）、`S4 Native Integration`（6 条）；原 `S2 Handoff Injection` 改题 `S2-H ...（原 S2，延后）`，原 `S3 Model Binding` 改题 `S3-MB ...（独立 Spike，已完成）`，原 `S4 Transaction` 改题 `S4-T ...（原 S4，延后）`，原文保留 |
| RFC 末尾“批准与下一步” | 追加验收修订记录（§7.3/§15 修订 + OpenSpec 新变更） |
| `docs/1.2/execution-plan.md` | 顶部加入验收修订；§2 变更清单新增 `spike-s2-provider-compatibility` 行并标注原 S2-H；§3.1 执行顺序改为新 S2→S3→S4 图；新增 §3.4 S2 Provider Compatibility、§3.4.1 S3 Request Lifecycle、§3.4.2 S4 Native Integration 验收表；原 3.2/3.4/3.5 标题标注 S3-MB 已完成 / S2-H 延后 / S4-T 延后；Phase 4 前置中的 S2 指明为 S2-H；§6 增加新旧门槛编号说明（正式 Native 接入以 S3 Request Lifecycle / S4 Native Integration 通过为前提） |
| `docs/1.2/spikes/README.md` | 适用范围与报告路径表更新为 S2 Provider Compatibility / S3 Request Lifecycle / S4 Native Integration + 保留 S2-H / S3-MB / S4-T；关键发现提示更新 |
| `openspec/changes/spike-s2-provider-compatibility/`（新增） | `.openspec.yaml`、`README.md`、`proposal.md`、`design.md`、`tasks.md`、`specs/runtime-migration-s2-provider-compatibility/spec.md`（8 个 Requirement 覆盖隔离、Provider 合法性、配对降级、reasoning/unknown/malformed、语义/turn 保持、fail-closed、per-session 与配置一致、真实 smoke、安全与证据） |
| `openspec/changes/spike-s2-external-handoff-injection/README.md` | 顶部标注为延后的 S2-H 并指向新 S2 变更；其余原文未动 |
| `docs/1.2/spikes/s2-provider-compatibility-report.md`（新增） | 本报告 |

未修订项（有意保留）：S1 报告与 S1 实验文件、`openspec/changes/spike-s1-*` / `spike-s3-model-binding-isolation` / `spike-s4-runtime-switch-transaction` / `spike-common-*` / `phase1-*` 原文、原 S2-H 其余文档、`docs/1.2/fault-injection-matrix.md`（S4-T 专属，本轮未启动）。

## 7. S3 / S4 风险与依赖

| # | 风险/依赖 | 归属 | 现状与处理建议 |
|---|---|---|---|
| R1 | 公共 `llm/stream` short-circuit + `ctx.llm.stream()` 重派发会重跑 adapter exact-model/config preparation（丢失外层 `preparedCall` generation/retryPolicy 复用） | S3 Request Lifecycle | 本 S2 已验证单次/两轮重派发配置一致、无递归、无重复适配；S3 必须补取消/abort、Provider 异常、超时、重复请求/重试、并发交错与 `preparedCall` 语义评估；若要求零重准备需官方 direct request-view hook |
| R2 | 请求重派发生命周期（取消/超时/重复请求）未验证 | S3 Request Lifecycle | 本轮只验证每 loop 请求一次重派发；S3 必须验证 abort 后无泄漏迭代器/悬挂 listener、timeout 行为、同 turn 重试与重复 `followup` 不产生重复适配/重复 Provider 调用 |
| R3 | 真实 Provider 行为未验证（BLOCKED：无显式临时凭据） | S2 A8 / S4 验收 | 提供临时 `S2_REAL_SMOKE_API_KEY` 后重跑本 runner 可将 S2 转 PASS；S4 Native Integration 端到端前若仍无凭据，应继续如实 CONDITIONAL 并列出未验证项，不得用生产凭据替代 |
| R4 | 本地 Messages endpoint 只验证协议合法性（官方 serializer/translator 实际运行）与 SSE 形状；真实 Provider 可能存在未文档化软限制/模型行为差异 | S2/S4 | 结构/字段/配对/内容块约束已由官方序列化器 + 独立 wire 校验覆盖；模型语义（引用历史 fact、续聊质量）只能由真实 smoke 证明 |
| R5 | 仲裁/畸形历史（孤立 tool call/result、malformed message）无法通过真实 DSH 持久化校验写入 fixture | S2/S4 | S2 已用纯适配器 + 直连官方 adapter 的 wire probe 验证；S4 若要在真实宿主端到端覆盖，需在请求视图生成前构造合法表面或在测试中直接调用正式 adapter 的请求视图接缝，不得手写非法持久化日志 |
| R6 | `HANDOFF_HISTORY_INCOMPATIBLE` 的传播与错误分类：DSH 官方 loop 将错误包装为 `turn/end reason.kind='error'`、`error.code='UNKNOWN'`，但消息与 `agentErrors` 保留 `HANDOFF_HISTORY_INCOMPATIBLE`；同时 loop 在 `llm/stream` 前追加 `request/header`/`request/context` | S3/S4 | S4 正式接入时在准备阶段（进入 turn 前）调用 `evaluateRequestPreparation` 返回结构化 `HANDOFF_HISTORY_INCOMPATIBLE`，避免依赖 turn 内异常映射；S3 明确错误分类/映射契约（不能与 Provider 错误混淆） |
| R7 | 初始化失败的 seam 必须始终注册失败关闭 listener，不能“创建失败即不注册” | S4 正式集成 | 本 S2 用 `seamReady:false` + 真实 host 验证 initiation failure 不外发请求；正式 Driver 需把同样的失败状态机放入 request-view 安装流程，并与 enable/disable 生命周期配合 |
| R8 | 多会话并发/交错（真并发 `followup`）与共享 seam 生命周期未压测 | S3 Request Lifecycle | S2 只做两会话顺序交错 + per-session seam；S3 需补并发 turn、并发取消、会话销毁时 listener 清理、重复安装/卸载幂等 |
| R9 | `model/selection` 多样性：混合 fixture 最新选择为 `deepseek-pro`；Provider wire 接受并记录，但真实模型兼容性未跑 | S2/S3 | 本轮已按最新 selection 动态配置官方 adapter/endpoint（`S2-PROVIDER-WIRE-MIXED` PASS）；S3/S4 需验证 model/config 一致性覆盖多种模型与推理参数 |
| R10 | DSH 版本限制：仅验证 `0.3.0-rc.5` | 全部 | 其他版本 fail-closed/未测试；官方接缝或序列化变化需重新运行 S2 |
| R11 | 原 `S2-H` 外部 handoff、`S3-MB` 结果与 `S4-T` 事务尚未并入 S3/S4 Native Integration 验收 | 后续阶段 | 按验收指令，S3/S4 先围绕 Native 请求生命周期与正式接入；原 S2-H/S4-T 门槛保留在 RFC，另行排期；`S3-MB` 已完成报告保留，其跨 Runtime Binding 结论不替代本轮 S3 Request Lifecycle |

## 8. Go / No-Go 与最终结论

- **S2 Provider Compatibility：CONDITIONAL**（27/29 PASS，0 FAIL，2 BLOCKED 且 BLOCKED 仅来自真实 Provider smoke 无显式临时凭据）。
- **技术结论：GO**。S2 的全部非凭据门槛（S2-A1–A7、S2-A9）均有可复现 PASS 证据：Request View 与 Native Session History 隔离、官方 Provider 序列化路径接受适配视图、tool/reasoning/unknown/malformed/孤立/连续/非 JSON 参数处理正确、顺序/语义/turn 保持、per-session 隔离与配置一致、无递归、失败关闭且 Provider 请求数为 0、安全门全过。
- **未验证项**：真实 Provider smoke（`S2-REAL-SMOKE-CLAUDE`、`S2-REAL-SMOKE-OPENCODE`）为 `BLOCKED (credential unavailable)`；未读取生产凭据、未伪造 PASS。提供显式临时 `S2_REAL_SMOKE_API_KEY` 后重跑同一条命令即可补跑（同时可验证 token usage 记录与清理）。
- **下一阶段是否允许启动：允许启动 S3 Request Lifecycle（CONDITIONAL 放行，沿用 S1 的 CONDITIONAL 放行先例）**。理由：S2 无 FAIL、无安全门失败、无架构阻塞；剩余 2 项是凭据门禁而非技术失败；S3 围绕已验证的公共接缝生命周期展开，不依赖真实模型语义。**残留前置义务**：S3 启动后不得宣称 S2 为无条件 PASS；真实 Provider smoke 作为显式未验证项带入 S3/S4 验收清单，进入 S4 Native Integration 最终端到端验收前必须补跑或由验收人再次书面接受 CONDITIONAL；不得读取生产 profile/DB/已有凭据。若验收要求 S2 必须先取得无条件 PASS，则请提供临时 `S2_REAL_SMOKE_API_KEY` 后重跑本 runner 并更新本报告。
- **S4 Native Integration 尚不可启动**：须等 S3 Request Lifecycle 完成并验收；S4 必须显式覆盖 `session/end-seed` 非 surface 追加、无 `request/header` 首轮 `reason=initial`、正式 Driver 接入 Restore + Request View、历史 append-only 与日志完整性。
- **本轮变更文件**：文档修订见 §6；实验代码/README 见 `dsh-agent-runtime-dock/experiments/1.2/s2-provider-compatibility/`（共 14 个 `.mjs` 源文件 + README + gitignored logs）；本报告。生产 `src/`、`client.js`、`package.json`、官方 DSH 包、S1 报告/S1 实验、既有 S3-MB 产物均未改动；未安装依赖；未 commit/push/publish。完成 S2，停止并等待验收。
