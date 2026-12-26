# 1.2 执行计划、OpenSpec 拆分与阶段门槛

> **状态**：Approved 执行计划（2026-12-26）
> **设计基线**：[`docs/09-1.2-session-runtime-migration-rfc.md`](../09-1.2-session-runtime-migration-rfc.md)（Approved；D1–D9 正式确认）
> **基线版本**：`dsh-agent-runtime-dock@1.1.0`（commit `17f1c63`，tag `v1.1.0`，全量测试基线 347/347）
> **OpenSpec schema**：`spec-driven`（`openspec/changes/<change-name>/{proposal.md,design.md,tasks.md,specs/<capability>/spec.md}`）
> **本轮边界**：只做 RFC 决策落表、OpenSpec 拆分、Spike 计划与故障注入矩阵；**不修改生产代码、不安装依赖、不执行生产迁移、不修改现有会话数据、不实现 Phase 2–4、不 commit/push/publish**。
>
> **验收修订（2026-12-26，S1 CONDITIONAL 放行后）**：执行顺序按验收指令调整为 **S2 Provider Compatibility（本轮 NEXT）→ S3 Request Lifecycle → S4 Native Integration**；原 S2 Handoff Injection 记作 **S2-H（延后）**，原 S3 Model Binding 记作 **S3-MB（已完成，见 `docs/1.2/spikes/s3-model-binding-report.md`）**，原 S4 Transaction 记作 **S4-T（延后）**。S2 Provider Compatibility 新 OpenSpec 为 `openspec/changes/spike-s2-provider-compatibility/`，报告为 `docs/1.2/spikes/s2-provider-compatibility-report.md`。

---

## 1. 已批准决策摘要

| 决策 | 结论 | 关键约束 |
|---|---|---|
| D1 | 仅 idle 可切换 | 运行中、未关闭 turn、悬挂交互一律锁定；不自动中断 |
| D2 | 保持 Session Model Intent | 不静默换模型；不支持且无显式映射必须拒绝 |
| D3 | 完整 transcript（排除 reasoning） | 确定性压缩；不做 LLM 摘要；工具调用/结果成对并带状态与来源 |
| D4 | 每次跨入新建原生会话 | 旧原生会话保留，不自动删除 |
| D5 | Native Binding 有合法映射则写，否则跳过 | 跳过必须记录诊断；**不得伪造 Native runtimeId**；由 S3 验证两条路径 |
| D6 | 子代理回退不生成对话消息 | 写 `subagent-recovery` 诊断记录；不伪造用户/助手/系统消息 |
| D7 | 外部首轮注入 at-least-once | 使用 snapshot `digest` + `pending`/`consumed` 恢复；**不得把历史已完成副作用描述为待执行** |
| D8 | 旧 Driver 清理失败不影响切换成功 | 只记诊断告警 |
| D9 | 不支持不完整事务降级 | 1.1.0 只能看到旧状态或 fail-closed，不能静默选错 Driver；不为兼容 1.1.0 牺牲 1.2 事务正确性 |

Spike 批准与顺序（RFC §15）：**S3（P0）→ S1（P0）→ S2（P1，可并行 SDK 接缝实验）→ S4（P0，锁步在完整状态机上做故障注入）**。S2 虽为 P1，不得跳过。

---

## 2. OpenSpec 变更清单与文件

所有变更位于仓库根目录 `openspec/`（OpenSpec CLI `@fission-ai/openspec@1.1.1` 初始化，`--tools none`）。当前**没有**预置主规范（`openspec/specs/` 为空），因此各变更的 spec 均为 `ADDED Requirements`。

| 变更目录 | 目的 | 文件 |
|---|---|---|
| `openspec/changes/spike-common-contracts-and-harness/` | S1–S4 公共实验契约与安全 harness（隔离 DSH_HOME、fixtures、崩溃注入、append-only/canary 断言） | `proposal.md`、`design.md`、`tasks.md`、`specs/runtime-migration-spike-harness/spec.md`、`README.md`、`.openspec.yaml` |
| `openspec/changes/spike-s3-model-binding-isolation/` | **S3**：Model Binding 草稿/提交隔离、意图优先级、D5 Native 可选 Binding、1.1.0 校验 | `proposal.md`、`design.md`、`tasks.md`、`specs/runtime-migration-s3-model-binding/spec.md`、`README.md`、`.openspec.yaml` |
| `openspec/changes/spike-s1-native-history-restore/` | **S1**：Native 接管 Claude/OpenCode 历史、历史消息兼容适配器、请求视图接缝 | `proposal.md`、`design.md`、`tasks.md`、`specs/runtime-migration-s1-native-restore/spec.md`、`README.md`、`.openspec.yaml` |
| `openspec/changes/spike-s2-provider-compatibility/` | **S2（本轮 NEXT）**：Native History → Provider Request View 契约、Provider 合法性、tool/reasoning/unknown 降级、隔离与 fail-closed（复用 S1 adapter 规则） | `proposal.md`、`design.md`、`tasks.md`、`specs/runtime-migration-s2-provider-compatibility/spec.md`、`README.md`、`.openspec.yaml` |
| `openspec/changes/spike-s2-external-handoff-injection/` | **S2-H（原 S2，延后）**：Claude/OpenCode 首轮交接注入、历史副作用不重放、pending/consumed 重试、`canPrepareSession` | `proposal.md`、`design.md`、`tasks.md`、`specs/runtime-migration-s2-handoff-injection/spec.md`、`README.md`、`.openspec.yaml` |
| `openspec/changes/spike-s4-runtime-switch-transaction/` | **S4**：完整事务状态机故障注入（throw + 真实进程 exit）、恢复对账、并发门禁、D5/D9/1.1.0 读取验证 | `proposal.md`、`design.md`、`tasks.md`、`specs/runtime-migration-s4-switch-transaction/spec.md`、`README.md`、`.openspec.yaml` |
| `openspec/changes/phase1-driver-setup-and-subagent-native/` | **Phase 1**：preset/setup 透传修复、OpenCode setup/meta 转发、子代理全入口强制 Native、旧外部 Link 回退、Link extra 合并、UI/API 锁定、1.1.0 回归 | `proposal.md`、`design.md`、`tasks.md`、`specs/driver-setup-forwarding/spec.md`、`specs/subagent-native-routing/spec.md`、`README.md`、`.openspec.yaml` |

关联文档（本计划一并建立）：

- `docs/1.2/execution-plan.md`（本文）
- `docs/1.2/fault-injection-matrix.md`（S4 故障注入点与期望状态矩阵）
- `docs/1.2/spikes/README.md`（Spike 报告模板、证据与安全规则）

> 所有 OpenSpec `tasks.md` 任务在本轮均为未勾选状态；只有进入对应实施/Spike 轮次并取得证据后才可勾选。

---

## 3. Spike 独立验收标准与顺序

> 每项 Spike 必须使用隔离临时 `DSH_HOME`/mock 与必要的真实 smoke；不得读取生产会话 DB、不得触碰生产会话数据、不得持久化 Secret。真实模型 smoke 仅在显式提供临时环境凭据时运行，否则报告 `BLOCKED`，不得伪造通过。

### 3.1 推荐执行顺序

```text
S3-MB Model Binding (P0) ─────────────┐
S1 Native Restore (P0) ───────────────┤
                                      ▼
            S2 Provider Compatibility（本轮 NEXT；复用 S1 adapter 规则）
                                      │
                                      ▼
            S3 Request Lifecycle（重派发、一致性与隔离）
                                      │
                                      ▼
            S4 Native Integration（正式接入、端到端、日志完整性）
                                      │
            （延后）S2-H Handoff Injection / S4-T Transaction
```

### 3.2 原 S3-MB — Model Binding（独立验收；已完成，保留）

OpenSpec：`openspec/changes/spike-s3-model-binding-isolation/`

| 验收项 | 通过标准 | 证据 |
|---|---|---|
| S3-A1 无副作用规划 | 五种 plan 结果（兼容/不兼容/无映射/缺凭证/显式映射）下 Binding store 写入次数为 0，最新有效 Binding 不变 | write spy 结果、case 输出 |
| S3-A2 意图优先级 | 最新 `model/selection` → `request/header.header.config` → 最新有效 Binding 快照（含 1.1.0 外部无 request/header）→ DSH 默认，四分支正确；切换不改写 `model/selection` | fixture 事件日志对比、intent cases |
| S3-A3 不静默替换 | 无显式映射时不支持模型返回 `MODEL_UNMAPPED`/`MODEL_INCOMPATIBLE`；显式映射返回 `{from,to,declared:true}` 并可被 preview 展示 | case 结果 |
| S3-A4 提交隔离 | 显式 commit 后才写入目标 Binding（`bindingMode:'switched'`、目标 driver/runtime、旧记录保留）；提交点前失败/写入失败时最新 Binding 仍为源 Driver；Native 回退不被旧外部 Binding 阻塞 | commit cases |
| S3-A5 D5 Native Binding | 存在合法 Native 映射时写合法 v1 Binding；**当前注册表无 Native management runtimeId，默认应走 skip**：返回 `NATIVE_BINDING_MAPPING_UNAVAILABLE` 诊断、不写 Binding、不伪造 runtimeId/adapter、不复用旧源 Driver Binding | native-binding cases、报告 |
| S3-A6 兼容与安全 | 所有产出记录通过 1.1.0 `assertModelBinding`/`assertDriverLink` 规则，无 `apiKey/secret/token`；隔离环境、无生产路径触碰、canary 不泄漏 | compat cases、assertions 输出 |
| S3-A7 报告 | `docs/1.2/spikes/s3-model-binding-report.md` 存在，含可复现命令、用例结果、D5 默认分支证据、`GO/NO-GO/CONDITIONAL` | 报告 |

### 3.3 S1 — Native Restore（独立验收）

OpenSpec：`openspec/changes/spike-s1-native-history-restore/`

| 验收项 | 通过标准 | 证据 |
|---|---|---|
| S1-A1 真实宿主恢复 | Claude/OpenCode/混合历史/1.1.0 外部无 `request/header` fixture 在真实 DSH 宿主（隔离临时 home）经 `createFromData(mode:'restore', setup)` 恢复成功，preset/setup 在 announce 前挂载 | restore cases、日志摘要 |
| S1-A2 续聊与日志不变 | `deriveMessages()`/surface 一致，turn/seq/resume 标记正确；新增一个用户 turn 可经 mock provider 正常续聊；原日志逐事件前后一致（append-only） | request 捕获、append-only 断言 |
| S1-A3 历史兼容适配器 | 纯函数原型覆盖配对完整、外部工具名（带来源 Driver）、参数规范化、未知 block、reasoning 排除、孤立调用/结果、连续调用、连续切换 turn 边界；确定性、不就地修改输入、不丢 turn | compat cases |
| S1-A4 请求视图接缝结论 | 找到可用公共接缝并原型验证（mock provider 收到兼容视图、DSH 日志不变、不改官方包）；或给出 `UNAVAILABLE-seam` 代码证据与 fail-closed `HANDOFF_HISTORY_INCOMPATIBLE` 结论并被接受 | seam cases 或报告结论 |
| S1-A5 Provider 接受性 | 本地 mock 全通过；真实 provider smoke（Claude→Native、OpenCode→Native 各一）在显式临时凭据下通过，或如实标记 `BLOCKED (credential unavailable)`（Gate 则 `CONDITIONAL`，非 PASS） | provider/real-smoke 输出 |
| S1-A6 隔离安全 | 全程隔离 home、无生产路径触碰、无 Secret/历史正文泄漏到记录/日志/错误/报告 | 共享断言结果 |
| S1-A7 报告 | `docs/1.2/spikes/s1-native-history-restore-report.md` 含可复现命令、用例结果、接缝结论、`GO/NO-GO/CONDITIONAL` | 报告 |

### 3.4 S2 — Provider Compatibility（本轮 NEXT）

OpenSpec：`openspec/changes/spike-s2-provider-compatibility/`；报告：`docs/1.2/spikes/s2-provider-compatibility-report.md`

| 验收项 | 通过标准 | 证据 |
|---|---|---|
| S2-A1 Provider 合法性 | 经官方 `DeepSeekAdapter` 真实序列化 + 隔离本地 Messages endpoint，Claude/OpenCode/混合/复杂历史适配后的请求被接受并完成续聊；wire 校验无非法 role/block/配对 | provider wire cases、本地 mock endpoint 记录摘要 |
| S2-A2 Tool 配对与降级 | 已知目标工具保留原生 `tool-call`/`tool` 配对；外部工具成对降级文本（sourceDriver/callId/args/result/status）；孤立调用/结果、连续调用、非 JSON 参数 Provider-valid 且不丢消息 | compat + edge cases |
| S2-A3 Reasoning/未知 block/malformed | 适配视图与 wire 无 reasoning/thinking；未知 block、malformed/空消息、仅 reasoning 消息转文本占位保留 turn；Provider 接受 | compat + edge cases |
| S2-A4 语义/顺序/turn boundary | `messagesOut === messagesIn`；消息顺序、role 数量/turn 边界保持；历史工具语义文本完整 | compat cases |
| S2-A5 Request View 不污染历史 | DSH 日志 append-only、原前缀逐事件不变、`deriveMessages()` 仍为原始视图、适配正文/占位文本不落盘 | history isolation cases、digest |
| S2-A6 Per-session 隔离与配置一致 | 仅目标 session 被适配；其他 session 原样 `next()`；重派发不递归；外层/内层 `provider/model/sessionId/system/tools` 一致，仅 `messages` 变化 | isolation + config cases |
| S2-A7 Fail-closed | 无接缝、adapter 初始化失败、运行期抛错/非法返回 → `HANDOFF_HISTORY_INCOMPATIBLE`，Provider 请求数 0，绝不发送原始历史 | fail-closed cases |
| S2-A8 真实 Provider smoke | 显式 `S2_REAL_SMOKE_API_KEY` 时模型引用历史 fact 续聊并记录模型/请求/响应摘要/token 用量/清理；无凭据时如实 `BLOCKED (credential unavailable)`，Gate `CONDITIONAL` | real-smoke cases、报告 |
| S2-A9 安全与报告 | 隔离环境；无生产路径触碰；官方 DSH/生产代码 digest 不变；canary 不泄漏；报告含可复现命令与明确结论 | gates、报告 |

### 3.4.1 S3 — Request Lifecycle（AFTER S2）

| 验收项 | 通过标准 | 证据 |
|---|---|---|
| S3-A1 请求重派发 | 每次 loop 请求仅重派发一次；内层未标记请求不再适配、不递归；多步/多 turn 正常 | lifecycle cases |
| S3-A2 model/config 一致性 | 重派发请求除 `messages` 外与外层 loop 请求配置完全一致 | config cases |
| S3-A3 Per-session 隔离 | 多会话并发/交错请求互不串扰；各自 profile 生效 | isolation cases |
| S3-A4 取消/异常/超时 | abort 无泄漏/悬挂；adapter/Provider 异常映射正确，`HANDOFF_HISTORY_INCOMPATIBLE` 不混淆；超时无重复请求、不卡死 | fault cases |
| S3-A5 重复请求/幂等与日志完整性 | 同 turn 重试/重复 `followup` 不产生重复适配、重复 Provider 调用或重复日志写入；日志 append-only | idempotency cases |

### 3.4.2 S4 — Native Integration（AFTER S3）

| 验收项 | 通过标准 | 证据 |
|---|---|---|
| S4-A1 正式接入 | 正式 Native Driver 接入 Restore 与 Request View，保留 preset/setup/模型/工具 | integration cases |
| S4-A2 端到端 | Claude/OpenCode/混合/1.1.0→Native 恢复 + 续聊 + 多轮工具调用 | e2e cases |
| S4-A3 日志完整性 | 原前缀不变、仅合法 `session/end-seed`、适配视图不落盘、`deriveMessages()`/surface/transcript 保持原始 | append-only/log cases |
| S4-A4 固定行为 | 无 `request/header` 首轮 `reason=initial`；`session/end-seed` 非用户消息；对账/计数正确 | restore/integration cases |
| S4-A5 失败路径与回归 | fail-closed 不外发原始历史；真实 smoke（显式临时凭据）与 1.1.0 兼容回归、全量测试通过 | regression/fault cases |

### 3.4-H 原 S2 — Handoff Injection（独立验收；延后）

OpenSpec：`openspec/changes/spike-s2-external-handoff-injection/`

| 验收项 | 通过标准 | 证据 |
|---|---|---|
| S2-A1 序列化/压缩确定性 | 同快照+预算→同 packet 文本与 digest；工具条目带 sourceDriver/状态；对副作用工具（文件修改、命令执行等）明确“已由来源 Driver 完成、不要重复执行”；截断标记可见 | serialize/compaction cases |
| S2-A2 双 Runtime 首轮注入 | Claude（SDK 0.3.358 流式输入首块）与 OpenCode（2.6.7 新建会话首 prompt 前缀）均在新建原生会话上注入 packet + 真实输入；DSH 模拟投影仅记录真实 `user/message`，packet 文本不出现在 DSH 日志/transcript/记录 | injection cases、canary 断言 |
| S2-A3 at-least-once 恢复 | send 成功→consumed 不再注入；失败→pending 重注入；发送后 consumed 前崩溃→新进程按日志与 `baseSeq` 重建同 digest 快照重注入，重复 packet 非破坏性（模型正常应答、历史副作用工具未执行、DSH 仅一条真实 user 消息）；digest 不一致走 fail-closed/re-plan | retry cases、crash runner |
| S2-A4 真实模型 smoke | 临时凭据可用时：模型引用历史事实完成下一轮任务，带调用计数的副作用标记工具调用次数为 0；无凭据时如实 `BLOCKED (credential unavailable)`，Gate 记 `CONDITIONAL` | real-smoke 输出、报告 |
| S2-A5 预算/截断 | 超长工具结果与历史按确定性规则截断/裁剪，统计与 digest 可复现，目标 Runtime 在预算内正常响应 | compaction cases |
| S2-A6 `canPrepareSession` | Claude 与 OpenCode 分别给出带证据的结论（Claude 预期默认 `false`；OpenCode 验证 `createSession` 无消息/无模型请求） | 报告 |
| S2-A7 安全与报告 | 隔离环境；packet 文本/canary 不出现在 DSH 日志、记录、错误、报告；报告含可复现命令与 `GO/NO-GO/CONDITIONAL` | assertions、`docs/1.2/spikes/s2-external-handoff-injection-report.md` |

### 3.5 原 S4-T — Transaction（独立验收；延后）

OpenSpec：`openspec/changes/spike-s4-runtime-switch-transaction/`；矩阵见 `docs/1.2/fault-injection-matrix.md`。

| 验收项 | 通过标准 | 证据 |
|---|---|---|
| S4-A1 全故障点恢复 | 矩阵每个点 `throw` 模式 + 持久写边界 `exit` 模式均运行；fresh recovery 后有效 Link/Binding/Driver 唯一且符合矩阵期望，无半切换 | 矩阵结果表、日志摘要 |
| S4-A2 回滚与隔离 | 源恢复成功→`rolled_back` 且会话可用；源恢复失败→`failed(recoveryRequired)`，所有路由/UI 入口返回 `RUNTIME_SWITCH_RECOVERY_REQUIRED`；重试恢复成功 | recovery cases |
| S4-A3 提交点后只前滚 | 提交点后故障用 WAL 草稿补齐 Binding + `committed`；重复/恢复中再崩溃幂等；不追加第二条不同目标 Link | double-fault cases |
| S4-A4 门禁/并发/幂等/取消 | 并发 turn 与并发 switch 拒绝；idle 复核与 CAS 生效；同一 `requestId` 幂等；`committed` 后取消无效；旧/新 Agent 不同时收到 turn | gating cases |
| S4-A5 1.1.0 读取与 D9 | 每个崩溃现场 1.1.0 只能看到旧状态或 fail-closed，不能静默错配；完成后 1.1.0 可正常读取；D5 skip 记录无伪造 runtimeId | compat cases |
| S4-A6 真实宿主生命周期 | 使用真实 DSH `SessionData`/`AgentRegistry`（隔离 home）；记录 `dispose()`/写打开语义；turn guard 可行性结论写入报告 | host cases、报告 |
| S4-A7 零副作用/安全/报告 | 无事务会话零额外写入、尾部对账有界；共享安全断言通过；`docs/1.2/spikes/s4-runtime-switch-transaction-report.md` 含可复现命令与 `GO/NO-GO` | run cases、报告 |

---

## 4. Phase 1 任务依赖图与文件范围

OpenSpec：`openspec/changes/phase1-driver-setup-and-subagent-native/`

### 4.1 依赖图

```text
[1.1 基线 fixtures] ──► [1.2 1.1.0 兼容读取断言]
        │
        ├──► [2.1 捕获 setup/meta] ──► [2.2 header 重建/预设挂载 fallback] ──► [2.3 preset rebind 测试] ──► [2.4 setup 不落盘验证]
        │
        ├──► [3.1 OpenCode create/reattach 转发 setup/meta] ──► [3.2 OpenCode setup 测试] ──► [3.3 blank rebind→OpenCode 回归]
        │
        ├──► [4.1 isSubagent 判定] ──► [4.2 create/resume/restore/rebind 强制 Native] ──► [4.4 路由测试]
        │                                    │
        │                                    └──► [5.1 旧外部 Link 回退 Native + 新 Native Link]
        │                                              │
        │                                              ├──► [5.2 subagent-recovery 诊断记录 + 投影忽略] ──► [5.3 回退测试] ──► [5.4 再次 resume 不重复]
        │                                              │
        │                                              └──► [6.1 Link extra 合并] ──► [6.2 extra 合并测试]
        │
        └──► [7.1 UI 状态 origin/canSwitch/lockReason] ──► [7.2 SUBAGENT_DRIVER_LOCKED 拒绝] ──► [7.3 已开始非子代理仍锁定] ──► [7.4 UI/API 测试]
                                                                                                        │
[全部实现] ─────────────────────────────────────────────────────────────────────────────────────────────┴─► [8.1 1.1.0 兼容回归]
                                                                                                              ├─► [8.2 全量测试 + 隔离真实 preset smoke]
                                                                                                              ├─► [8.3 CHANGELOG/README（按需）]
                                                                                                              └─► [8.4 不提交/不发布约束确认]
                                                                                                                       │
                                                                                                                       ▼
                                                                                                              [Acceptance A1–A7]
```

### 4.2 任务依赖摘要

| 阶段 | 前置任务 | 说明 |
|---|---|---|
| 1 基线 fixtures | — | 先有 1.1.0 数据形状与兼容读取断言 |
| 2 preset/setup rebind | 1.1 | 捕获原 setup/meta；header 重建 fallback；失败回滚；不持久化闭包 |
| 3 OpenCode setup 转发 | 1.1 | 与 Claude 对齐；含测试与 blank rebind 回归 |
| 4 子代理强制 Native | 1.1 | 先实现单一 `isSubagent` 判定，再接全入口与测试 |
| 5 旧外部 Link 回退 | 4.1、4.2 | 追加新 Native Link、保留旧记录、诊断记录、不生成对话消息 |
| 6 Link extra 合并 | 4.1、5.1 | 先合并 helper，再加驱动私有 extra 回归 |
| 7 UI/API 锁定 | 1.1、4.1 | 仅锁定子代理并补基线字段；**不**开放已开始会话切换 |
| 8 回归与文档 | 2–7 | 1.1.0 兼容回归 + 全量测试 + 隔离真实 preset smoke |

### 4.3 文件修改范围（Phase 1 实施轮次）

| 文件 | 变更性质 | 关联任务 |
|---|---|---|
| `dsh-agent-runtime-dock/src/plugin.mjs` | 修改：`rebindBlankSession` 透传/重建 setup/meta；record live handle setup/meta；子代理回退路径；UI API origin 查询 hook | 2.1, 2.2, 4.2, 5.1, 7.1 |
| `dsh-agent-runtime-dock/src/dock.mjs` | 修改：子代理判定与强制 Native（`_selectForCreate`、`_resolveResume`、`createFromData`）；旧外部 Link 回退；Link extra 合并调用；诊断记录追加；不改变非子代理路由 | 4.1–4.4, 5.1–5.4, 6.1 |
| `dsh-agent-runtime-dock/src/drivers/opencode/driver.mjs` | 修改：`createForSession`、`reattachDetached` 转发 `setup`/`meta` | 3.1 |
| `dsh-agent-runtime-dock/src/link.mjs` | 修改：增量 extra 合并 helper；Link v1 字段/枚举不变 | 6.1 |
| `dsh-agent-runtime-dock/src/management/ui-api.mjs` | 修改：origin/canSwitch/lockReason 基线字段；`SUBAGENT_DRIVER_LOCKED`（409）；阻止清理 selection 绕过 | 7.1–7.4 |
| `dsh-agent-runtime-dock/client.js` | 修改：显示子代理锁定原因/状态；不新增开始会话切换 UI | 7.1, 7.3 |
| `dsh-agent-runtime-dock/src/runtime/transcript-projector.mjs` | 修改：将 `plugin:agent-runtime-dock/subagent-recovery` 识别为 ignorable 审计记录、不投影为消息 | 5.2 |
| 测试（`test/dock.test.mjs`、`test/link.test.mjs`、`test/drivers/opencode-reattach.test.mjs`、`test/management/ui-api.test.mjs`、`test/management/console-ui.test.mjs`、`test/runtime/*`、新增 `test/plugin-rebind.test.mjs`、`test-support/phase1-fixtures.mjs` 等） | 新增/扩展测试 | 1.x, 2.3, 3.2, 4.4, 5.3, 6.2, 7.4, 8.1 |
| `docs/CHANGELOG.md`、`dsh-agent-runtime-dock/README.md` / `README.en.md`（仅当用户可见变化） | 文档条目；版本号由发布计划决定，不发布 | 8.3 |

不在 Phase 1 范围：`src/migration/*`、新增 preview/switch/transactions HTTP 端点、新事务记录类型（除 `subagent-recovery` 诊断）、新 `bindingMode`、Link/Binding schema 版本变化、任何外部 handoff。

### 4.4 Phase 1 完成门槛

- A1 blank rebind 保留 preset/persona/tools/model selection；预设挂载失败回滚。
- A2 OpenCode create/reattach 转发 setup/meta，与 Claude 一致。
- A3 子代理全入口 Native，不创建外部 Runtime 会话。
- A4 旧外部 Link 子代理 Native 恢复：追加 Native Link、旧记录保留、诊断记录存在、无伪造对话消息。
- A5 Link extra 增量合并、可被 1.1.0 校验接受。
- A6 UI/API 子代理锁定；已开始非子代理会话仍锁定。
- A7 全量测试与 1.1.0 兼容回归通过；隔离真实 preset smoke 通过。

---

## 5. 1.1.0 兼容性测试清单（跨 Phase 1 与 S1–S4 回归）

| 编号 | 场景 | 数据/输入 | 期望 | 责任变更/阶段 |
|---|---|---|---|---|
| C01 | 1.1.0 Native Link/Binding 读取 | 1.1.0 Link v1（`created`/`resumed`/`imported`）+ Binding v1（`created`/`resumed`/`switched`） | 校验通过，无迁移要求 | Phase 1（1.2, 8.1） |
| C02 | 1.1.0 Claude/OpenCode 会话恢复 | 外部 Link + nativeSessionId + Binding | 既有 resume 行为不变 | Phase 1（8.1） |
| C03 | Link extra 后向兼容 | Phase 1 新写 Link（含 origin/parentSession/agentPreset + 驱动私有 extra） | 1.1.0 规则校验通过，驱动 extra 字段保留 | Phase 1（6.2, 8.1） |
| C04 | 旧外部 Link 子代理 | 1.1.0 子代理 header `origin:'subagent'` + 最新外部 Link/Binding | 1.2 强制 Native 恢复；旧记录保留；追加 Native Link + 诊断；无伪造消息 | Phase 1（5.3） |
| C05 | 子代理 UI/API 锁定 | 子代理（空白/已绑定） | `SUBAGENT_DRIVER_LOCKED` 409；无副作用；解除 selection 仍 Native | Phase 1（7.4） |
| C06 | 已开始非子代理会话 | 1.1.0 已开始 Native/外部会话 | 仍锁定，无迁移路径 | Phase 1（7.4） |
| C07 | 无 `request/header` 外部会话 | 1.1.0 Claude/OpenCode 日志 | S1 Native restore 成功；S3 意图回退到 Binding 快照 | S1、S3 |
| C08 | 1.1.0 校验器接受新 Binding | S3 commit 的 `bindingMode:'switched'` 目标 Binding | 1.1.0 `assertModelBinding` 通过；无 secret 字段 | S3（6.1） |
| C09 | D5 skip 不产生伪 runtimeId | Native 目标无合法映射 | 无 Binding 写入、诊断记录存在；1.1.0 读取不到伪造记录 | S3（5.3）、S4（6.2） |
| C10 | 1.2 提交完成状态被 1.1.0 读取 | 目标 Link + Binding（`switched`）+ 未知 `ignorable` 事务记录 | 1.1.0 正常读取目标 Link/Binding，忽略未知插件记录 | S4（6.1） |
| C11 | 1.2 `prepared` 窗口被 1.1.0 读取 | `runtime-switch prepared`，无有效记录变化 | 1.1.0 读取旧 Link/Binding，正常源状态 | S4（6.1） |
| C12 | 1.2 `committing` 未达提交点被 1.1.0 读取 | `committing`，无目标 Link | 1.1.0 读取旧 Link/Binding（源状态） | S4（6.1） |
| C13 | 提交点后缺 Binding 窗口被 1.1.0 读取 | 目标 Link 已写、目标 Binding 未写 | 1.1.0 **fail-closed**（`MODEL_SWITCH_FORBIDDEN`/`DRIVER_RESUME_FAILED`），不静默使用源/错误 Driver | S4（6.1） |
| C14 | `failed(recoveryRequired)` 被 1.1.0 读取 | 源 Link/Binding 未变或按安全矩阵 | 不出现源/目标 Link 与 Binding 矛盾；1.2 全入口 `RUNTIME_SWITCH_RECOVERY_REQUIRED` | S4（6.1） |
| C15 | 未知新插件记录被投影/transcript 忽略 | `runtime-switch`、`handoff-state`、`subagent-recovery` | 不产生 surface 事件/对话消息，仅诊断可查 | Phase 1（5.2）、S1–S4 |
| C16 | 1.1.0 数据 fixture 不回归 | 全部 1.1.0 fixtures 在 1.2 读取 | 无字段/枚举/行为破坏 | Phase 1、S3、S4 |

---

## 6. Phase 2–4 前置门槛

| 阶段 | 进入门槛（全部满足） | 退出/交付门槛 |
|---|---|---|
| **Phase 2 — Session Runtime 解耦基础设施** | ① S3 PASS；② S4 PASS；③ S1 至少已有请求视图接缝结论（不要求真实 smoke 完成）；④ Phase 1 A1–A7 完成；⑤ RFC 实施期间无未解决 blocking 设计问题 | `SessionCommandGate`、`RuntimeSwitchTransaction`、transaction store/recovery、`SessionHandoffService`（snapshot/compaction/digest）、`ModelCompatibilityResolver` 草稿/提交、`RoutePolicy`、Driver `RuntimeMigrationAdapter` 框架落地（外部 handoff 此时不启用）；S4 故障矩阵进入正式测试；UI/API preview/switch/transactions 与确认弹窗（可按 feature flag/能力声明延后到 Phase 4 启用）；无事务会话零副作用回归；不破坏 1.1.0 |
| **Phase 3 — Native 接管历史** | Phase 2 完成；**S1 PASS**（或已接受的 fail-closed 限定范围）；接缝方案定稿（若 `UNAVAILABLE-seam`，仅实现 fail-closed `HANDOFF_HISTORY_INCOMPATIBLE` 与兼容历史范围） | Claude→DSH、OpenCode→DSH、Native→外部→Native 接管；历史消息兼容适配器与请求视图接缝/失败关闭；Native restore preset/模型恢复；连续切换回归；原始历史事件不改写；各方向真实 smoke 或限界说明；1.1.0 兼容回归 |
| **Phase 4 — 外部 Runtime Handoff 与端到端** | Phase 3 完成；**S2-H PASS**（原 S2；真实 smoke 仅可 `CONDITIONAL` 于凭据不可用，但明文列出未验证项并由负责人接受；结构/mock/crash 用例必须全过） | DSH→Claude、DSH→OpenCode、Claude→OpenCode、OpenCode→Claude；首轮注入 + `handoff-state` pending/consumed + digest 恢复；长历史压缩；每次跨入新建/旧会话保留；不静默换模型/D5 Native skip 诊断；确认弹窗与错误映射；真实模型多序列端到端（`dsh→claude→claude→opencode→dsh`）；S2-H 用例全部落地；崩溃恢复演练；全量测试与 1.1.0 兼容矩阵；CHANGELOG/契约/README 更新；发布独立授权 |

> 注（2026-12-26 验收修订）：上表进入门槛中的 S3/S4 指原 S3-MB Model Binding 与原 S4-T Transaction（延后）；新增的 **S3 Request Lifecycle** 与 **S4 Native Integration** 门槛见 §3.4.1 / §3.4.2，正式 Native 接入（Phase 3 实现）以它们通过为前提，S2 Provider Compatibility 的 CONDITIONAL 放行与残留真实 smoke 依赖同样适用。
>
> 任何阶段不得跳过 Spike 门槛：S3/S1/S2/S4 的 FAIL 必须先在实验层解决或明确修改 RFC；不得为赶进度把未通过项带入生产代码。

---

## 7. 未解决风险与需进一步验证的技术问题

| # | 风险/问题 | 归属 | 处理方式 |
|---|---|---|---|
| R1 | DSH 0.3.0-rc.5 Native loop 是否存在公共请求视图接缝（不改官方包） | S1 | 若不存在，走 `UNAVAILABLE-seam` + fail-closed `HANDOFF_HISTORY_INCOMPATIBLE` 结论，并由负责人决定是否向 DSH 提出扩展需求 |
| R2 | 真实 Provider 是否接受以历史文本呈现的外部工具调用/结果并正确续聊 | S1/S2 | mock 结构测试 + 临时凭据真实 smoke；无凭据则如实标记 BLOCKED/CONDITIONAL |
| R3 | Claude SDK 0.3.358 是否支持不发起模型请求的零轮会话准备 | S2 | 探针实验；默认 `canPrepareSession:false`，prepare 仅做离线校验，首个真实 turn 惰性创建 |
| R4 | 外部首轮重复注入是否对模型行为有破坏性 | S2 | at-least-once 重复 packet 测试；若破坏性，需提出幂等状态协议并修改 RFC |
| R5 | 已持有旧 Agent 引用的外部 turn 投递如何可靠拦截 | S4/RFC §8.1 | 验证 wrapper guard 可行性；不可行则依赖锁内 idle 复核 + dispose 语义并记录残余风险 |
| R6 | 提交点后目标 Link 已写、Binding 未写时 1.1.0 的真实读取行为 | S4 | 1.1.0 兼容读取器逐窗口断言；若出现静默错配则作为 blocking 问题调整 Phase 2 顺序（不修改 1.1.0，不牺牲 1.2 正确性） |
| R7 | D5 Native Binding 合法映射当前可能不存在 | S3 | 默认走 skip + 诊断，不伪造 runtimeId；若未来新增 Native model adapter/runtimeId 则重跑 S3 D5-A |
| R8 | 真实 DSH 宿主下实验 driver handle 的注册/生命周期保真度 | S4 | 使用真实 AgentRegistry/SessionData；若官方 factory 限制注册实验 handle，记录偏差并在 Phase 2 用真实 facade 补测 |
| R9 | `setup` 闭包跨 rebind 复用是否捕获原上下文状态 | Phase 1 | 捕获复用 + header 重建 fallback + 失败回滚；测试覆盖自定义 preset/persona/tools/model selection；不持久化闭包 |
| R10 | 1.1.0 降级窗口语义 | S4/D9 | 仅保证 fail-closed 不静默错配；文档明确“切换过程中不要回退版本”，不向 1.1.0 回填恢复能力 |
| R11 | 生产会话/凭据隔离 | 全部 | 共享 harness 强制隔离临时 `DSH_HOME`；生产路径守卫；canary 断言；真实凭据仅限临时环境变量 |
| R12 | 依赖/环境约束 | 全部 | 不安装新依赖；复用已有 DSH 0.3.0-rc.5 解包包、Claude Agent SDK 0.3.358、OpenCode 2.6.7；环境缺失时报告 BLOCKED 而非伪造结果 |

---

## 8. 本轮执行边界报告

- **未修改生产代码**（`dsh-agent-runtime-dock/src/**`、`client.js` 未改动）。
- **未安装依赖**。
- **未运行测试套件**（本轮为设计/规划；OpenSpec 结构校验见交付说明）。
- **未修改现有会话数据/生产环境**。
- **未实现 Phase 2–4 事项**。
- **未 commit、未 push、未 publish**。
- 本轮新增/更新的非生产文件：RFC 状态与 D1–D9 落表、`README.md`/`README.zh-CN.md` RFC 链接、`openspec/**`、`docs/1.2/**`。
