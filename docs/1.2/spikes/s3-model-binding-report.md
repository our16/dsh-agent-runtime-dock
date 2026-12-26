# S3 Spike 报告：Model Binding Isolation

> 日期：2026-12-26  
> 结论：**PASS**  
> 设计基线：`docs/09-1.2-session-runtime-migration-rfc.md`（Approved）  
> OpenSpec：`openspec/changes/spike-s3-model-binding-isolation/`（共享依赖子集：`spike-common-contracts-and-harness/` tasks 1.3、2.1、3.1–3.2、5.1）

## 1. 环境与可复现性

- 工作区：`main`，HEAD `17f1c63`（`v1.1.0`）。工作树仅包含既有文档/OpenSpec 变更与本轮新增 `dsh-agent-runtime-dock/experiments/1.2/`、本报告；`dsh-agent-runtime-dock/src/`、`client.js`、`package.json` 无改动。未安装依赖，未 commit/push/publish。
- Node：`v25.1.0`（win32）。
- DSH：`0.3.0-rc.5` 包可用（`hasDshPackages() === true`，从本地解包的临时测试支持位置只读导入）；真实 DSH 包版本取自 `dsh-session/package.json`。
- 未在 S3 中启动 Claude Agent SDK / OpenCode CLI / 任何真实模型请求；fixture 中的 `sdkVersion` / `cliVersion` 仅作为 1.1.0 Link fixture 字段，不表示本轮启动了对应运行时。
- 隔离 `DSH_HOME`：每个 runner 通过共享 harness 创建唯一临时根 `<os-tmp>/dsh-spike-1.2-*/dsh-home`，子进程环境只通过 env 对象传递（不修改父进程 `process.env`），`finally` 清理并验证临时数据已删除。不读取/写入真实 `~/.dsh`、Desktop profile、会话数据库或持久化 Secret。
- 模型配置与凭据状态：全部来自合成注入 source/credential flag；不访问网络，不读取真实凭据。报告与日志不记录真实用户路径、Secret 值或完整历史正文。
- 复现命令（在 `dsh-agent-runtime-dock/` 下）：

```powershell
& 'C:\Program Files\nodejs\node.exe' experiments/1.2/s3-model-binding/run-cases.mjs
```

- 机器可读产物（`.gitignore` 的 `**/logs/` 忽略，不复制临时会话数据）：
  - `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/logs/s3-summary.json`
  - `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/logs/s3-summary.sha256`
  - 本次运行摘要 SHA-256：`sha256:b9f12a64f5eb8a0c6196fd6046d450f950e6aa5a81d41505fd995cf6bbbc0fb3`
- 是否使用真实凭据：**否**（synthetic injected credential flags / synthetic canary only）。

## 2. 用例结果

运行结果：**27/27 PASS，failed=0，blocked=0**。所有 Case ID 可与 OpenSpec `spec.md`/`tasks.md` 验收项映射。

| Case ID | 描述 | 模式 | 结果 | 证据摘要 |
|---|---|---|---|---|
| `S3-SEAM-DSH-MODEL-EVENTS` | 真实 DSH `model/selection`、`request/header` 校验与投影语义 | 真实 DSH 0.3.0-rc.5 包只读导入 | PASS | 两事件类型均在校验白名单；`validateSessionEventData` 接受两 fixture；真实 projector 验证 pending/lastUsed 折叠；`dshSessionVersion=0.3.0-rc.5` |
| `S3-BASE-MODEL-BINDING-SERVICE` | 现有 `ModelBindingService` 基线：create 写入、跨 driver resume/switch 禁止 | 真实 production service + 合成 source + `MemoryModelBindingStore` | PASS | create 后写入 1 次，`bindingMode:'created'`；跨 driver resume 与 `switchModel` 均返回 `MODEL_SWITCH_FORBIDDEN`，写入数保持 1；无 Secret canary |
| `S3-PLAN-COMPATIBLE` | 兼容同模型 plan | 真实 resolver/adapters/registry/builder + write-spy 追加日志 store | PASS | `ok:true`、目标 `claude-code/claude`、`bindingMode:'switched'`、无 mapping、`writeCalls=0`、latest/history 前后相同 |
| `S3-PLAN-INCOMPATIBLE` | 目标 adapter 拒绝非 Anthropic endpoint | 真实 Claude adapter + 合成非 Anthropic endpoint fixture | PASS | `MODEL_INCOMPATIBLE`，endpoint check failed，无 draft/mapping，`writeCalls=0`，源 Binding 不变 |
| `S3-PLAN-UNMAPPED` | 无原生 provider/model 支持且默认映射为空 | 真实 production Pi adapter fail-closed + 空 mapping table | PASS | `MODEL_UNMAPPED`，`mappingDeclared:false`，默认映射长度 0，无 draft，`writeCalls=0` |
| `S3-PLAN-CREDENTIAL-MISSING` | 其余兼容但凭据未配置 | 真实 resolver credential flag + Claude adapter + 注入 credential status | PASS | `CREDENTIAL_MISSING`，仅 credential check failed，`secretRef` 只含引用名，无 draft，`writeCalls=0` |
| `S3-PLAN-EXPLICIT-MAPPING` | 无 mapping 拒绝，显式声明 mapping 才替换目标模型 | 真实 resolver/adapter + 显式 experiment mapping table | PASS | 无 mapping：`MODEL_INCOMPATIBLE` 且无 draft；有 mapping：`ok:true`、`mapping:{from:{legacy-official/legacy-chat},to:{deepseek-official/deepseek-flash},declared:true}`、draft 模型为目标映射模型、`writeCalls=0` |
| `S3-INTENT-SELECTION` | 最新 `model/selection` 优先于旧 selection、后续 header、binding、default | 共享 fixture + 真实 intent/plan/resolver/adapter | PASS | intent 为 `deepseek-official/deepseek-pro, high`；plan 目标 `claude-code`；事件数 13→13、`model/selection` 2→2、事件 digest 前后相同 |
| `S3-INTENT-REQUEST-HEADER` | 无 selection 时最新 `request/header.header.config` 优先 | 共享 fixture + 真实 intent/plan | PASS | intent 为 `deepseek-official/deepseek-pro, high`；事件数 12→12、selection 0→0、digest 不变 |
| `S3-INTENT-BINDING-LEGACY-1.1.0` | 1.1.0 外部会话无 selection/request-header 时回退有效 Binding | 共享外部 fixture + 1.1.0 Binding fixture + 真实 plan | PASS | intent 来源 `binding`、模型 `deepseek-flash`、endpoint 取 Binding；DSH 当前默认是 `deepseek-pro` + 非 Anthropic endpoint，未被采用；事件数 10→10、digest 不变；`writeCalls=0` |
| `S3-INTENT-DEFAULT` | 无 session 来源时使用 DSH 默认模型 | 共享外部 fixture + 真实 resolver default config | PASS | intent 来源 `dsh-default`、默认 `deepseek-official/deepseek-flash`；事件数 10→10、digest 不变；`writeCalls=0` |
| `S3-INTENT-EVENT-LOG-IMMUTABLE` | plan + 显式 commit 均不写/改 `model/selection` | 共享 mixed history + 真实 plan/commit + 追加日志 store | PASS | 事件数 21→21、selection 2→2、digest 不变；Binding log 2 条（旧记录保留），目标 `switched`，`writeCalls=1` |
| `S3-COMMIT-SUCCESS` | 显式 commit 写入目标 Binding、保留旧记录 | 真实 plan/validator + append-only store | PASS | commit 前 `writeCalls=0`，commit 后 1；latest 从 `opencode/resumed` → `claude-code/claude/switched`；history=2 且旧记录相同；`assertModelBinding` + 共享校验通过；无 Secret 字段/canary |
| `S3-COMMIT-PLAN-FAILURE` | plan 失败不提交 | 真实 plan + 不兼容 fixture | PASS | `MODEL_INCOMPATIBLE`，无 draft；latest 仍 `opencode/resumed`，history=1，`writeCalls=0`，无目标记录 |
| `S3-COMMIT-NOT-CALLED` | plan 成功但未调用 commit | 真实 plan + append-only store | PASS | draft 存在但 `explicitCommitCalled:false`；latest 仍 `opencode/resumed`，history=1，`writeCalls=0` |
| `S3-COMMIT-WRITE-FAILURE` | 提交写入在持久追加前失败 | 故障注入 append-only store | PASS | 失败码 `SIMULATED_BINDING_WRITE_FAILURE`；attempted=1、successful=0、failed=1；latest 仍源 Binding，history=1，无半写入目标记录 |
| `S3-NATIVE-FALLBACK` | 旧外部 Binding 不阻塞 Native restore/resume | 真实 `createNativeDriver` + fake official factory handle + read/write spy store | PASS | `createFromData(mode:'restore')` 与 `resume` 均成功；未抛 `MODEL_SWITCH_FORBIDDEN`；Binding store readCalls=0/writeCalls=0；旧外部 Binding 保留；dispose=2 |
| `S3-D5-REGISTRY` | 检查真实 registry 是否有合法 Native mapping | 真实 `RuntimeRegistry` + `ModelAdapterRegistry` + Native 常量 | PASS | runtime 仅 `claude-code/opencode/pi`，adapter 仅 `claude/opencode/pi`；Native candidates 为空；`nativeMappingAvailable:false`；默认分支 `skip` |
| `S3-D5-A-LEGAL-MAPPING` | 注入 experiment-only 合法 Native mapping，验证 write 分支 | 真实 plan/commit/validator + 注入 test registry/adapter | PASS | 注入 mapping 可用；plan `kind:'write'` 不写入；commit 后 latest `native/native/switched`，history=2 旧记录保留；production registry 前后完全不变；1.1.0 校验通过 |
| `S3-D5-B-DEFAULT-SKIP` | 生产默认无合法 Native mapping 时 skip + 诊断 | 真实 production registry/adapters + append-only store | PASS | `kind:'skip'`、`bindingSkipped:'native-mapping-unavailable'`、诊断 `NATIVE_BINDING_MAPPING_UNAVAILABLE`；无 `draftBinding`/`runtimeId`；`writeCalls=0`；旧外部 Binding 未变成 Native Binding |
| `S3-COMPAT-1.1.0-FIXTURES` | 1.1.0 Link/Binding fixture 兼容 | 真实 `assertDriverLink`/`assertModelBinding` + 共享 wrapper | PASS | 3 个 Link（含 legacy external-link subagent）与 3 个 Binding（`created`/`resumed`/`switched`）全部通过；factory 深拷贝隔离通过 |
| `S3-COMPAT-PRODUCED-RECORDS` | 所有已产出 Binding 记录逐条校验 | 真实 validator + 共享安全校验 + canary 扫描 | PASS | 共 11 条 produced Binding 记录全部通过 `assertModelBinding`、共享 v1 校验与 canary 扫描；无 Secret 字段/历史泄漏 |
| `S3-COMPAT-NEGATIVE` | 负向校验（缺字段/非法枚举/Secret 字段） | 真实 validator + 共享深扫描 guard | PASS | 缺 `runtimeId`、版本 2、错误 `bindingMode`、`model.credentials.apiKey`、Link 缺 fingerprint/错误 mode 均被拒绝；深层 `apiKey`/`token` 被共享 guard 拒绝 |
| `S3-SAFETY-ISOLATION` | 隔离临时 `DSH_HOME`、生产路径拒绝、清理 | 共享 isolated harness | PASS | 路径模式 `<temp-root>/dsh-home`；3 个生产 `~/.dsh` 路径被 `DSH_HOME_NOT_ISOLATED` 拒绝；`process.env.DSH_HOME` 未变；throwaway cleanup 验证已删除 |
| `S3-SAFETY-CANARY` | Secret/历史 canary 检测与缺失 | 共享 `assertNoSecretsOrHistory` + 合成 canary fixture | PASS | 2 个植入违规均被检出且错误消息不含 canary；fixture 中已植入 canary；扫描 prior cases=23、produced bindings=11、节点 4835；无泄漏 |
| `S3-SAFETY-APPEND-ONLY` | append-only 断言有效且能发现历史篡改 | 共享 `assertLogAppendOnly` | PASS | fixture events 追加通过；修改/删除历史记录均被拒绝；Binding log 追加通过、历史篡改被拒绝 |
| `S3-SAFETY-NO-PRODUCTION-TOUCH` | 生产文件/路径未触碰、无实验引用 | 只读生产 digest/import/export 扫描 + 共享 guard | PASS | 生产 `src/**`+`client.js` 65 文件 digest 前后相同 `sha256:784a241920d1aacc050216e5495a95a3560288bb822b1cfe89e0d94b7e1cc701`；生产 `.dsh` 与 repo `src` 路径均被拒绝；扫描 64 个 src 文件无实验引用；`package.json` exports 无实验路径 |

## 3. 关键发现

### 3.1 真实 DSH / Link / Binding / 模型选择接缝已实测

- **真实 DSH 0.3.0-rc.5 包**：
  - `KNOWN_SESSION_EVENT_TYPES` 包含 `model/selection` 与 `request/header`。
  - 真实 `validateSessionEventData` 接受本轮 fixture 的 `model/selection` 与 `request/header` 数据。
  - 真实 `modelSelectionProjectionDefinition` 折叠结果与 RFC §4.1 语义一致：初始 `{lastUsed:null,pending:null}`；`model/selection` 进入 `pending`；匹配的 `request/header` 将其提升为 `lastUsed` 并清空 `pending`；不匹配的 `request/header` 只更新 `lastUsed` 而保留 `pending`（真实代码验证，不是 mock 投影）。
- **真实 production 1.1.0 Binding/Link**：
  - 直接使用真实 `ModelBindingService` 基线确认：create 写一次；跨 driver resume 与 `switchModel` 均抛 `MODEL_SWITCH_FORBIDDEN`。
  - 直接导入真实 `assertModelBinding`、`assertDriverLink`、`buildModelBinding` 作为校验/构造 oracle，未复制/替换生产 validator；共享安全 wrapper 只在其上追加时间戳有限性与深度 Secret 字段扫描。
- **真实 resolver / adapter / registry / Native Driver**：
  - `RuntimeModelResolver`、`ModelAdapterRegistry`、`RuntimeRegistry`、`createNativeDriver` 均只读复用，未修改 `src/`。
  - Native fallback 使用真实 `createNativeDriver`（fake official factory handle）确认 Native restore/resume 路径不读也不写 model Binding store，旧外部 Binding 不会导致 `MODEL_SWITCH_FORBIDDEN`。
- **D5 默认分支（重要）**：
  - 生产默认 runtime 注册表只有 `claude-code`、`opencode`、`pi`；adapter 表只有 `claude`、`opencode`、`pi`；不存在 Native management runtimeId 或 Native model adapter。
  - 因此当前代码库默认走 **skip** 分支：返回 `{kind:'skip', bindingSkipped:'native-mapping-unavailable', diagnostic:{code:'NATIVE_BINDING_MAPPING_UNAVAILABLE', ...}}`，不写 Binding、不伪造 runtimeId/adapter、不复用旧外部 Binding 作为 Native Binding。
  - D5-A 仅通过 experiment-only 注入 registry/test adapter 验证 write 分支 plumbing；生产默认 registry 前后保持不变，D5-A **不是**“生产已存在合法 Native 映射”的证据。
- **真实 adapter 兼容性 nuance**：
  - 当前 `claudeModelAdapter` 接受 `deepseek-official` + Anthropic-compatible `/anthropic` endpoint + 已配置 credential，即使没有显式 mapping 也可能 `compatible:true`。因此 RFC §15 S3 验收第 5 条举例的“DSH DeepSeek → Claude 无映射”并非对当前 adapter 必然拒绝；本轮用真实规则验证了：
    - 非 Anthropic endpoint → `MODEL_INCOMPATIBLE`；
    - 目标无 provider/model 路由支持（`pi`）→ `MODEL_UNMAPPED`；
    - credential 未配置 → `CREDENTIAL_MISSING`。
  - 这不改变 D2（无 mapping 不替换模型）：不兼容/不支持时无 draft；显式 mapping 才产生目标模型替换并返回 `{from,to,declared:true}`。
- **1.1.0 深层 Secret 字段校验差异**：
  - 真实 `assertModelBinding` 只在 `model.credentials` 内拒绝 `apiKey`/`secret`/`token`；本轮共享 `assertModelBindingV1` 额外递归扫描所有字段，已用于 11 条 produced records 全部通过且负向深层 Secret 字段被拒绝。Phase 2 实现时应保留等价深度安全校验。

### 3.2 Before / After Binding 快照

以下为 `logs/s3-summary.json` 中安全证据的摘要（无 Secret 值/历史正文）：

| 场景 | Before 最新有效 Binding | After / 结果 | 写次数 | 历史记录 |
|---|---|---|---|---|
| `S3-PLAN-COMPATIBLE` | `opencode/opencode`, `resumed`, model `deepseek-official/deepseek-flash`, createdAt `1700000000000` | 最新仍为源 Binding；内存草稿 `claude-code/claude`, `switched`, createdAt 保持 `1700000000000`, updatedAt `1700001000000` | 0 | 1 条，未变 |
| `S3-PLAN-EXPLICIT-MAPPING`（有 mapping） | 同上 | 最新仍为源 Binding；草稿 `claude-code/claude`, `switched`, model `deepseek-flash`, mapping `from legacy-official/legacy-chat → to deepseek-official/deepseek-flash, declared:true` | 0 | 1 条，未变 |
| `S3-COMMIT-SUCCESS` | `opencode/opencode`, `resumed`, createdAt `1700000000000`, updatedAt `1700000006000` | 最新 `claude-code/claude`, `switched`, model `deepseek-flash`, createdAt `1700000000000`, updatedAt `1700003000000` | commit 前 0 → commit 后 1 | 2 条（旧 `opencode` 记录保留且逐字段相同） |
| `S3-COMMIT-PLAN-FAILURE` | 同上 | latest 仍 `opencode/opencode`, `resumed` | 0 | 1 条，未变 |
| `S3-COMMIT-NOT-CALLED` | 同上 | latest 仍 `opencode/opencode`, `resumed`；draft 仅存在内存 | 0 | 1 条，未变 |
| `S3-COMMIT-WRITE-FAILURE` | 同上 | latest 仍 `opencode/opencode`, `resumed`；无半写入目标记录 | attempted=1 / successful=0 / failed=1 | 1 条，未变 |
| `S3-D5-B-DEFAULT-SKIP` | 旧外部 `claude-code/claude`, `created`, model `deepseek-flash` | skip 诊断；latest 仍旧外部 Binding（未变成 Native）；无 draft/runtimeId | 0 | 1 条，未变 |
| `S3-D5-A-LEGAL-MAPPING`（注入测试映射） | 旧外部 `claude-code/claude`, `created` | latest 变为 `native/native`, `switched`（experiment-only 注入映射） | commit 前 0 → 1 | 2 条（旧记录保留） |

失败路径证据：`S3-COMMIT-PLAN-FAILURE`（`MODEL_INCOMPATIBLE`）、`S3-COMMIT-NOT-CALLED`（未调用 commit）、`S3-COMMIT-WRITE-FAILURE`（`SIMULATED_BINDING_WRITE_FAILURE`，追加前抛错）均保持源 Binding 为最新有效 Binding，且无部分目标记录。

### 3.3 Intent / 事件日志不可变证据

- Selection：13→13 事件，`model/selection` 2→2，digest 前后 `f9dab2…e437` 相同。
- Request/header：12→12 事件，`model/selection` 0→0，digest 前后 `c2ad7b…d10d` 相同。
- Binding fallback（1.1.0 外部）：10→10 事件，0 selection，digest 前后 `a8c09a…6f18` 相同；意图模型/endpoint 取 Binding 而非当前 DSH default。
- DSH default：10→10 事件，digest 同上不变；来源 `dsh-default`。
- Plan + commit mixed history：21→21 事件，selection 2→2，digest 前后 `3ce4b4…9bf9` 相同。

## 4. 安全与兼容断言

- **`assertLogAppendOnly`：PASS**。fixture 事件追加通过；修改/删除历史事件被 `LOG_APPEND_ONLY_VIOLATION` 拒绝；Binding 追加日志通过、旧记录修改被拒绝。
- **`assertNoSecretsOrHistory`（canary）：PASS**。植入 Secret/历史 canary 的违规样本均被检测（且错误消息不回显 canary）；fixture 中确认已植入 canary；扫描 prior cases=23、produced bindings=11、共 4927 个节点（最终 summary 及前序结果扫描）无泄漏；最终 summary 文件不包含真实 home 路径或 canary 字符串。
- **`assertNoProductionTouch`：PASS**。隔离临时根内路径通过；生产 `~/.dsh` 路径与 repo `src` 路径均被拒绝；生产 `src/**` + `client.js` 65 文件 digest 前后一致 `sha256:784a241920d1aacc050216e5495a95a3560288bb822b1cfe89e0d94b7e1cc701`；扫描 64 个生产 `src` 文件无 `experiments/1.2`/`shared/harness`/`s3-model-binding` 引用，`package.json` exports 无实验路径。
- **1.1.0 兼容读取/校验：PASS**。
  - 3 个 1.1.0 Link v1 fixture（Claude `created`、OpenCode `resumed`、legacy external-link subagent `created`）通过真实 `assertDriverLink` 与共享 wrapper。
  - 3 个 1.1.0 Binding v1 fixture（`created`、`resumed`、`switched`）通过真实 `assertModelBinding` 与共享 wrapper。
  - 11 条 S3 产出 Binding 记录全部通过真实 `assertModelBinding`、共享 v1 安全校验、无 Secret 字段扫描与 canary 扫描。
  - 负向：缺字段、版本错误、非法 `bindingMode`、credential 内 Secret 字段、Link 缺字段/非法 mode 均被真实 validator 拒绝；Binding/Link 深层 Secret 字段被共享 guard 拒绝。
- **安全门（runner 输出）**：`GATE-CANARY PASS`（4927 nodes）、`GATE-PRODUCTION-DIGEST PASS`、`GATE-NO-PRODUCTION-TOUCH PASS`、`GATE-TEMP-CLEANUP PASS`、`GATE-FINAL-SUMMARY-CANARY PASS`。

## 5. 偏差、限制与未验证项

### 5.1 与 RFC 的偏差 / 待澄清

无阻塞性契约偏差；D1–D9 决策未被改变。建议 Phase 2 / RFC 文案澄清（非阻塞）：

1. **`MODEL_UNMAPPED` vs `MODEL_INCOMPATIBLE` 分类细化**：RFC §9 给出三个错误码但未写明 adapter check 的精确归类；本轮实验按真实 adapter 失败语义实现（adapter 无该 provider/route → `MODEL_UNMAPPED`；endpoint/参数/能力不兼容 → `MODEL_INCOMPATIBLE`；仅 credential check 失败 → `CREDENTIAL_MISSING`）。Phase 2 应固定该分类规则。
2. **RFC §15 S3-5 的示例需限定**：当前 Claude adapter 接受 Anthropic-compatible DeepSeek endpoint，因此不能仅凭 provider 名断言“DSH DeepSeek → Claude 必无映射拒绝”；应按真实 adapter 兼容性/凭据/明确映射规则拒绝或接受。
3. **D5 skip 标记文案统一**：本轮按共享契约返回 `bindingSkipped:'native-mapping-unavailable'`；RFC §11.1 行文提到 `bindingSkipped:'native'`。建议统一为带原因的值（或明确两者关系），避免 S4/Phase 2 记录字段歧义。

### 5.2 限制与未验证项

- 本轮 S3 不启动真实 DSH host 的完整 Session/AgentRegistry 生命周期；真实 DSH 代码接缝覆盖模型选择投影/事件校验（直接导入真实包），Native 路径验证使用真实 `createNativeDriver` + fake official factory handle。完整 DSH `createFromData(restore)` / Provider 请求 / 续聊属于 **S1**，不由 S3 宣称通过。
- 未发起真实外部 SDK/CLI/模型 API 请求；模型配置/凭据来自合成注入 source；没有使用真实凭据或生产数据。真实 provider smoke 不属于 S3 门槛。
- D5-A 是 experiment-only 注入 registry/adapter 的 write 分支验证，不是生产存在合法 Native mapping 的证据；当前生产默认预期且实测为 D5-B skip。若产品后续提供正式 Native management runtime/model adapter，应重跑 D5-A 并替换注入 registry。
- S3 只验证 plan/commit 边界与提交点前失败（plan 失败、未调用、写入失败）；未实现完整 `prepared`/`committing` WAL、崩溃恢复与事务状态机，这部分属于 **S4**。
- S3 的 `commitBinding` 写模型 Binding 记录，不写 `session-link` / DSH 事件；完整切换事务的 Link commit point 行为属于 **S4**。
- 没有真实用户会话数据/完整历史被写入报告或日志；日志摘要仅保留安全元数据、digest 与 synthetic 标识符。

### 5.3 对 S1/S2/S4 的影响

- **S1（Native Restore）**：S3 已证明 Native Driver restore/resume 不读取/不依赖旧外部 Binding，旧外部 Binding 不会触发 `MODEL_SWITCH_FORBIDDEN`。S1 可继续验证真实 DSH `SessionData → createFromData(restore) → AgentRegistry → deriveMessages → Provider 请求 → 续聊` 接缝；Native 切换到 Native 时不应清理旧外部 Binding 历史记录，仍需 Phase 1 的 RoutePolicy 保证子代理强制 Native 选路。
- **S2（External Handoff Injection）**：跨入外部 Driver 时只能在显式 commit 后写目标 Binding，且不得静默替换模型；S2 的外部兼容矩阵应使用真实 adapter 兼容性规则（含 DeepSeek/Claude Anthropic endpoint nuance）并在首轮注入/重试中保持无 Secret/历史泄漏。
- **S4（Runtime Switch Transaction）**：必须实现并验证 D5 skip 诊断（当前默认无 Native 映射）、不伪造 runtimeId、不复用源 Binding；提交点前故障（prepared/committing 各写入点）保持源 Binding；提交点后失败按 RFC 前滚补写目标 Binding。S3 的 append-only 日志/源 Binding 隔离行为和 pre-commit 失败证据可作为 S4 前置契约，但不能替代 S4 的真实 host 生命周期与崩溃故障注入矩阵。

## 6. Go / No-Go

### 6.1 RFC §15 S3 门槛逐条对照

| RFC §15 S3 用例 | 结果 | 对应 Case / 证据 |
|---|---|---|
| 1. `planForMigration` 五种结果正确且不写 Binding store，最新有效 Binding 不变 | PASS | `S3-PLAN-COMPATIBLE` / `INCOMPATIBLE` / `UNMAPPED` / `CREDENTIAL-MISSING` / `EXPLICIT-MAPPING`：`writeCalls=0`，before/after latest+history 相同 |
| 2. 提交成功：最新 Binding 为目标 Driver、`bindingMode:'switched'`；旧记录保留；1.1.0 `assertModelBinding` 通过 | PASS | `S3-COMMIT-SUCCESS`、`S3-INTENT-EVENT-LOG-IMMUTABLE`、`S3-COMPAT-PRODUCED-RECORDS` |
| 3. 提交点前失败：最新 Binding 仍为源 Driver；Native 回退不被旧外部 Binding 阻塞 | PASS | `S3-COMMIT-PLAN-FAILURE` / `NOT-CALLED` / `WRITE-FAILURE`、`S3-NATIVE-FALLBACK` |
| 4. Session 模型意图优先级各分支（含 1.1.0 外部无 selection） | PASS | `S3-INTENT-SELECTION` / `REQUEST-HEADER` / `BINDING-LEGACY-1.1.0` / `DEFAULT` / `EVENT-LOG-IMMUTABLE` |
| 5. 目标 Driver 不支持 Session 模型时拒绝并让 preview 展示原因 | PASS | `S3-PLAN-INCOMPATIBLE`（`MODEL_INCOMPATIBLE` + endpoint reason）、`S3-PLAN-UNMAPPED`（`MODEL_UNMAPPED`）、`S3-PLAN-CREDENTIAL-MISSING`、`S3-PLAN-EXPLICIT-MAPPING`；见 §3.1 真实 adapter 兼容性说明 |

### 6.2 最终结论

- **S3 结论：PASS**（27/27 用例通过，所有安全门通过；见摘要 digest `sha256:b9f12a64f5eb8a0c6196fd6046d450f950e6aa5a81d41505fd995cf6bbbc0fb3`）。
- **是否已验证真实 DSH 代码接缝：是**。已验证真实 DSH 0.3.0-rc.5 `model/selection`/`request/header` 校验与模型选择投影、真实 1.1.0 `assertModelBinding`/`assertDriverLink`、真实 `ModelBindingService` 基线、真实 `RuntimeModelResolver`/`ModelAdapterRegistry`/`RuntimeRegistry`、真实 `createNativeDriver` 的 Binding 隔离行为；Fake 仅用于模型 source/credential flags 与 Native official factory handle，不冒充真实 host smoke。
- **是否需要修改 RFC/OpenSpec：不需要阻塞性修改**。建议后续 Phase 2 / RFC 文案做 3 项非阻塞澄清（错误码分类规则、DeepSeek→Claude 兼容性示例限定、`bindingSkipped` 值统一），见 §5.1。
- **S1 是否可以开始：是（待用户授权后）**。S3 未发现阻塞 S1 的 Binding 假设；S1 仍需独立验证真实 DSH Native restore/续聊接缝，且本轮未启动 S1/S2/S4/Phase 1、未修改生产代码、未 commit/push/publish。

## 7. 变更文件清单（本轮新增）

共享依赖子集（仅 S3 消费）：

- `dsh-agent-runtime-dock/experiments/1.2/shared/contracts/model-binding.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/shared/harness/isolated-dsh-home.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/shared/harness/fixtures.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/shared/harness/assertions.mjs`

S3 实验代码：

- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/README.md`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/plan-spike.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/intent.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/commit-spike.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/model-source-fixture.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/production-guard.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/run-cases.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/cases/baseline.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/cases/case-utils.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/cases/commit-cases.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/cases/compat-cases.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/cases/intent-cases.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/cases/native-binding.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/cases/native-fallback.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/cases/plan-cases.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/cases/safety-cases.mjs`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/cases/seam.mjs`

报告：

- `docs/1.2/spikes/s3-model-binding-report.md`

生成产物（gitignored，不提交）：

- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/logs/s3-summary.json`
- `dsh-agent-runtime-dock/experiments/1.2/s3-model-binding/logs/s3-summary.sha256`

生产代码未改动：`dsh-agent-runtime-dock/src/`、`dsh-agent-runtime-dock/client.js`、`dsh-agent-runtime-dock/package.json`。
