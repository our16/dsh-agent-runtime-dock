# S4 故障注入矩阵（RuntimeSwitchTransaction）

> **依据**：[`docs/09-1.2-session-runtime-migration-rfc.md`](../09-1.2-session-runtime-migration-rfc.md) §8（状态机、提交点、恢复对账）与 §15 S4。
> **OpenSpec**：`openspec/changes/spike-s4-runtime-switch-transaction/`
> **状态**：Approved 计划（2026-12-26）；由 S4 实施轮次填充实际结果与证据，本轮未执行。

## 1. 约定

- **记录类型**：`runtime-switch`（WAL，`plugin:agent-runtime-dock/runtime-switch`）、`session-link`（`plugin:agent-driver/session-link`）、`model-binding`（`plugin:agent-runtime-dock/model-binding`）。
- **提交点（commit point）**：目标 `session-link` 记录成功追加到 DSH Session Log。
- **模式**：
  - `throw`：在进程内故障点抛出/返回错误，走正常失败/回滚代码路径；
  - `exit`：通过共享 `crash-runner` 子进程在故障点立即退出，不执行清理；随后启动新的恢复进程对同一临时 `DSH_HOME` 对账。
- **有效状态期望**：`源` = 最新有效 Link/Binding 属于源 Driver，会话可（经恢复）使用；`目标` = 最新有效 Link/Binding 属于目标 Driver；`隔离` = 路由拒绝 `RUNTIME_SWITCH_RECOVERY_REQUIRED`。
- **1.1.0 读取期望**：旧状态用 `源` 表示；不静默错配用 `fail-closed` 表示。
- **恢复触发**：任何路由/状态入口（resume、restore、createFromData、switch、GET state）先惰性对账；新进程恢复必须只依赖持久记录。

## 2. 事务故障点矩阵

| ID | 故障点（hook 名） | 阶段/步骤 | 模式 | 故障时持久现场 | 恢复动作 | 期望终态 | 有效状态 | 1.1.0 读取 |
|---|---|---|---|---|---|---|---|---|
| FP-01 | `afterPrepareValidation` | Prepare 校验完成，prepared 记录尚未追加 | throw, exit | 无新记录；旧 Link/Binding | 无需恢复（noop）；临时目标资源 best-effort 清理 | 无事务记录/旧状态 | 源 | 源 |
| FP-02 | `afterPreparedAppend` | 已追加 `prepared`（含 draft Binding/handoff 元数据），未停旧 Agent | throw, exit | 最新事务记录 `prepared`；有效 Link/Binding 未变 | 清理临时目标；追加 `rolled_back`/诊断终态（不改变 Link/Binding） | `rolled_back`（或仅诊断终结） | 源 | 源 |
| FP-03 | `afterIdleRecheck`（冲突/取消路径） | Prepare 完成、Commit 前二次 idle/CAS 检查失败或用户在 prepared 取消 | throw | `prepared` 记录存在；无 `committing` | 清理临时目标；追加 `rolled_back`；不写任何正式记录 | `rolled_back` | 源 | 源 |
| FP-04 | `afterCommittingAppend` | 已追加 `committing`，尚未 dispose 旧 Agent | throw, exit | 最新 `committing`；无目标 Link | 对账：未达提交点 → `rolling_back` → 清理目标（无）→ 恢复源（旧 Agent/SessionData 重新打开）→ `rolled_back` | `rolled_back` | 源 | 源 |
| FP-05 | `afterOldDispose` | 旧 Agent 已 dispose，SessionData 写权释放/待重开 | throw, exit | `committing`；无目标 Link | 对账：重开 SessionData(write)，按旧 Link/Binding 恢复源 Agent → `rolled_back` | `rolled_back` | 源 | 源 |
| FP-06 | `sessionDataOpenFailure` | dispose 后 `sessionData.open(sessionId,{mode:'write'})` 失败 | throw | `committing`；无目标 Link | 对账回滚：重试打开（或下次恢复进程重试）；仍失败 → `failed(recoveryRequired)` | `rolled_back`；打不开时 `failed(recoveryRequired)` | 源 / 隔离 | 源 / fail-closed |
| FP-07 | `afterTargetCreated` | 目标 Agent/句柄已创建并可能进入 AgentRegistry，尚未写 Link | throw, exit | `committing`；无目标 Link；目标 Agent 残留（新进程不可见内存句柄） | 清理/隔离目标（不可达则记录残留诊断）；恢复源 → `rolled_back` | `rolled_back` | 源 | 源 |
| FP-08 | `afterTargetReadyCheck`（就绪校验失败） | 目标 Agent 创建后，就绪校验（预设/模型/handoff pending/idle）失败 | throw | `committing`；无目标 Link | 清理目标；恢复源 → `rolled_back` | `rolled_back` | 源 | 源 |
| FP-09 | `beforeTargetLinkAppend` | 目标就绪，即将追加目标 Link（提交点前最后一刻） | throw, exit | `committing`；无目标 Link | 清理目标；恢复源 → `rolled_back` | `rolled_back` | 源 | 源 |
| FP-10 | `targetLinkAppendFailure` | 目标 Link 追加失败（未持久化/写入错误） | throw | `committing`；无匹配目标 Link | 视为提交点未达：回滚清理目标、恢复源 → `rolled_back`；若剩余写错误持续 → `failed(recoveryRequired)`，下次重试回滚 | `rolled_back` / `failed(recoveryRequired)` | 源 / 隔离 | 源 / fail-closed |
| FP-11 | `afterTargetLinkAppend` | **提交点已达**：目标 Link 已持久化，目标 Binding 未写 | throw, exit | 最新 Link = 目标（`extra.migration.transactionId` 匹配）；最新 Binding = 源 | 只前滚：用 WAL `target.binding` 草稿追加目标 Binding（`switched`）；若 D5 skip 则写诊断标记；追加 `committed` | `committed` | 目标 | fail-closed（缺目标 Binding 窗口）→ 前滚后目标 |
| FP-12 | `bindingAppendFailure` | 提交点后目标 Binding 追加失败 | throw（可配合 exit 于后续重试） | 目标 Link 已持久化；目标 Binding 缺失/写入失败 | 前滚重试追加目标 Binding；仍失败 → `failed(recoveryRequired)`（目标 Link 仍有效但拒绝新 turn，直到 Binding 补齐）；下次恢复继续前滚 | `committed` / 临时 `failed(recoveryRequired)` | 目标（补齐后）/ 隔离 | fail-closed |
| FP-13 | `afterBindingAppend` | 目标 Link + Binding 已写，`committed` 未写 | throw, exit | 目标 Link + 目标 Binding 均最新；最新事务记录 `committing` | 幂等检查已有匹配目标 Binding（跳过重复追加）→ 追加 `committed` | `committed` | 目标 | 目标（Binding 完整） |
| FP-14 | `beforeCommittedAppend` / `afterCommittedAppend` | `committed` 追加前/后，内存路由与门禁尚未释放 | throw, exit | `committed` 未写或已写；目标 Link/Binding 完整 | 写前：同 FP-13 前滚；写后：noop，仅重建内存路由/释放门禁 | `committed` | 目标 | 目标 |
| FP-15 | `afterRollingBackAppend` | 回滚已追加 `rolling_back`，源恢复进行中崩溃 | throw, exit | 最新事务记录 `rolling_back`；源 Link/Binding 仍有效（从未修改） | 重试恢复源 Agent（按旧 Link/Binding，不重新 resolve 模型）；成功 → `rolled_back`，失败 → `failed(recoveryRequired)` | `rolled_back` / `failed(recoveryRequired)` | 源 / 隔离 | 源 / fail-closed |
| FP-16 | `sourceRestoreFailure` | 回滚阶段恢复源 Agent 失败（如旧外部 native 会话暂不可用） | throw | `rolling_back`；旧 Link/Binding 仍最新 | 追加 `failed(recoveryRequired)`；所有路由/UI 入口返回 `RUNTIME_SWITCH_RECOVERY_REQUIRED`；下次恢复重试源恢复，成功 → `rolled_back` | `failed` → 重试后 `rolled_back` | 隔离 → 源 | 源（旧状态，不被覆盖） |
| FP-17 | `duringRecoveryAfterDecision`（双故障） | 恢复进程本身在决策后/追加记录后（如再追加 `rolling_back` 后，或前滚写入 Binding 后但 `committed` 前）退出 | exit | 非终态记录 + 部分恢复记录，如 `rolling_back` 或 `committing` + 目标 Link + 目标 Binding | 新进程再次对账；幂等完成：回滚不重复写 Link，前滚不重复追加不同 Link/Binding | `rolled_back` 或 `committed`（与首次决策一致） | 源 或 目标 | 按对应位置 fail-closed / 终态 |
| FP-18 | `afterCommittedAppend` 后的旧资源清理失败（D8） | 提交完成，旧外部 runtime 清理/dispose 失败 | throw | 事务 `committed`；目标 Link/Binding 完整；诊断记录清理失败 | 不回滚；仅追加诊断告警 | `committed`（成功） | 目标 | 目标 |
| FP-19 | 目标 Link 匹配损坏（`committing` + 存在 Link 但字段/事务标识不匹配） | 对账异常分支 | 注入损坏记录（非故障点） | `committing`；存在看似目标但 `transactionId`/字段不匹配的 Link | 不猜 Driver：追加 `failed(recoveryRequired)`；保留现场供诊断 | `failed(recoveryRequired)` | 隔离 | fail-closed（不得静默选源/目标） |

> 说明：`afterCommittedAppend` 之后的普通成功清理不在事务路径内；异常只影响诊断（D8）。`preparing` 为纯内存状态，崩溃视同 FP-01/FP-02 之前：无 DSH 记录变更，可能遗留未提交的临时外部原生会话（允许保留或清理）。

## 3. 控制/并发/边界用例

| ID | 场景 | 模式 | 期望 |
|---|---|---|---|
| CT-01 | idle 检查通过后、`committing` 前到达用户 turn | throw（模拟 race） | 门禁拒绝 turn，或 commit 前复核不通过 → `RUNTIME_SWITCH_CONFLICT`/`RUNTIME_SWITCH_NOT_IDLE`，未写 `committing`，旧状态不变；turn 不被投递给旧/新 Agent 双方 |
| CT-02 | 会话已有活动事务时到达第二个切换请求（不同 `requestId`） | throw | 返回 `RUNTIME_SWITCH_IN_PROGRESS`，不启动第二事务 |
| CT-03 | prepare 与 commit 之间外部修改有效 Link/Binding（CAS 冲突） | throw | commit 第一步复核失败 → `RUNTIME_SWITCH_CONFLICT`，无目标记录；清理 prepared 资源并终结 |
| CT-04 | 同一 `requestId` 重复提交 | throw | 返回当前事务状态，不重复创建事务/记录 |
| CT-05 | `prepared` 阶段取消 | throw | 清理目标临时资源；追加 `rolled_back`；旧状态不变 |
| CT-06 | `committing` 之后请求取消 | throw | 拒绝/忽略（不执行回滚）；继续前滚或按失败路径处理 |
| CT-07 | 门禁释放前尝试向目标/旧 Agent 投递 turn | throw | 被 guard 拒绝（`RUNTIME_SWITCH_IN_PROGRESS`）；不产生 surface 事件 |
| CT-08 | 无事务记录的普通会话 resume/create | 正常 | 零额外写入；尾部对账开销有界 |
| CT-09 | D5 Native 目标无合法映射 | 正常/throw | 事务记录 `bindingSkipped` 诊断原因；不写 Binding、不伪造 runtimeId、不复用源 Binding |
| CT-10 | D5 Native 目标存在合法映射（注入测试映射） | 正常 | 写合法 v1 Native Binding（`bindingMode:'switched'`）；1.1.0 校验通过（若真实映射出现则重跑 S3） |
| CT-11 | 每个终态/窗口用 1.1.0 兼容读取器读取 | 只读 | 见 §2 最后一列；任何静默错配记为 blocking |

## 4. 执行记录模板（S4 轮次填写）

| 列 | 含义 |
|---|---|
| Case | FP/CT 编号 + 模式（throw/exit） |
| 时间/环境 | 版本、DSH 包路径、提交/工作区状态（不含 Secret） |
| 结果 | PASS / FAIL / BLOCKED |
| 观察到的持久记录摘要 | 事务 status、Link driver、Binding driver（无正文） |
| 证据 | 日志/digest/报告章节路径 |
| 备注 | 偏差、RFC 修改建议 |

完整结果与 `GO/NO-GO` 结论写入 `docs/1.2/spikes/s4-runtime-switch-transaction-report.md`。
