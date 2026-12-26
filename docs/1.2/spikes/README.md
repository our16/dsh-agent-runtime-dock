# 1.2 Spike 报告模板与证据规则

> 适用：`S1 Native Restore`、`S2 Provider Compatibility`（本轮 NEXT）、`S3 Request Lifecycle`、`S4 Native Integration`；以及延后的 `S2-H Handoff Injection`、`S3-MB Model Binding`（已完成）、`S4-T Transaction`。
> 依据：[`docs/09-1.2-session-runtime-migration-rfc.md`](../09-1.2-session-runtime-migration-rfc.md) §7.3、§15、[`docs/1.2/execution-plan.md`](../execution-plan.md)、[`docs/1.2/fault-injection-matrix.md`](../fault-injection-matrix.md)。
> 本文件定义后续 Spike 实施轮次必须遵守的报告格式、证据和安全规则。执行顺序（2026-12-26 验收修订）：S2 Provider Compatibility → S3 Request Lifecycle → S4 Native Integration。

## 1. 强制安全规则

1. **隔离环境**：所有 Spike 必须使用共享 harness 创建的隔离临时 `DSH_HOME`（每场景新目录或显式克隆 fixture）。严禁读取、写入或指向生产 `~/.dsh`、DSH Desktop profile、会话数据库或已持久化的 Secret。
2. **凭据**：真实模型 smoke 仅在显式提供临时环境凭据时运行；凭据值不得打印、写入报告、记录、截图或错误消息；不得从生产 profile/DB 读取凭据。无凭据时如实记录 `BLOCKED (credential unavailable)`，不得伪造通过。
3. **快照只驻留内存**：`SessionHandoffSnapshot`/`HandoffPacket` 不写入 Link、Binding、事务记录、日志、错误或报告；报告只能包含 digest、条目数、截断统计等元数据。
4. **Canary 断言**：使用共享 `assertNoSecretsOrHistory`（Secret 与唯一历史标记 canary）、`assertLogAppendOnly`、`assertNoProductionTouch`；断言失败即该 Spike Gate 不通过。
5. **无生产代码改动**：Spike 代码只放在 `dsh-agent-runtime-dock/experiments/1.2/<spike>/`；不得修改 `src/`、`client.js`、官方 DSH 包或包导出；不得新增 npm 依赖。
6. **无 Git 操作**：Spike 轮次不 commit/push/publish，除非用户明确授权；临时产物不进入仓库。
7. **诚实结论**：任何未运行/阻塞/条件通过的项必须显式标记，结论只能是 `PASS`、`CONDITIONAL`、`FAIL`、`BLOCKED`，不得用模糊措辞掩盖。

## 2. 报告路径与命名

| Spike | 报告 |
|---|---|
| S1 | `docs/1.2/spikes/s1-native-history-restore-report.md` |
| S2 Provider Compatibility（本轮 NEXT） | `docs/1.2/spikes/s2-provider-compatibility-report.md` |
| S3 Request Lifecycle（AFTER S2） | `docs/1.2/spikes/s3-request-lifecycle-report.md` |
| S4 Native Integration（AFTER S3） | `docs/1.2/spikes/s4-native-integration-report.md` |
| S2-H Handoff Injection（原 S2，延后） | `docs/1.2/spikes/s2-external-handoff-injection-report.md` |
| S3-MB Model Binding（独立，已完成） | `docs/1.2/spikes/s3-model-binding-report.md` |
| S4-T Transaction（原 S4，延后） | `docs/1.2/spikes/s4-runtime-switch-transaction-report.md` |

## 3. 报告模板

```markdown
# S<N> Spike 报告：<名称>

> 日期：YYYY-MM-DD
> 结论：PASS | CONDITIONAL | FAIL | BLOCKED
> 设计基线：`docs/09-1.2-session-runtime-migration-rfc.md`（Approved）
> OpenSpec：`openspec/changes/spike-s<N>-.../`

## 1. 环境与可复现性

- 工作区 HEAD / 工作树状态（如 `git status --short` 摘要；不含敏感信息）
- Node 版本、DSH 包版本与路径（`0.3.0-rc.5`）、Claude Agent SDK 版本（`0.3.358`）、OpenCode 版本（`2.6.7`）
- 隔离 `DSH_HOME` 策略与临时根目录模式（不记录真实用户路径/数据）
- 复现命令（单命令运行全部用例）
- 是否使用真实凭据：`否` / `是（临时环境变量，值不记录）`

## 2. 用例结果

| Case ID | 描述 | 模式 | 结果（PASS/FAIL/BLOCKED） | 证据（摘要/digest/输出文件） |
|---|---|---|---|---|

（Case ID 必须与对应 OpenSpec `spec.md` 及 `tasks.md` 验收项可映射。）

## 3. 关键发现

- （如 S1：请求视图接缝可行/不可行及代码证据；S2 Provider Compatibility：Request View 隔离、Provider wire 合法性、fail-closed 证据；S3 Request Lifecycle：重派发/一致性/隔离/取消超时结论；S4 Native Integration：端到端与日志完整性结论；S2-H：`canPrepareSession` 结论；S3-MB：D5 默认分支；S4-T：turn guard 可行性与崩溃现场 1.1.0 读取行为）

## 4. 安全与兼容断言

- `assertLogAppendOnly`：PASS/FAIL（说明）
- `assertNoSecretsOrHistory`（canary）：PASS/FAIL
- `assertNoProductionTouch`：PASS/FAIL
- 1.1.0 兼容读取/校验（适用时）：PASS/FAIL

## 5. 偏差、限制与未验证项

- 与 RFC 的偏差（如有；不静默修改契约）
- 未运行/被阻塞项及原因（如真实 smoke 缺凭据）
- 对 Phase 2–4 的启示或 RFC 修改建议（如有）

## 6. Go / No-Go

- 对应 RFC §15 门槛逐条对照结果
- 明确结论：`GO` / `NO-GO` / `CONDITIONAL`（列出前置条件）
- 后续动作（进入下一阶段或需先修复/修改设计）
```

## 4. 证据存放规则

- 运行产物（小型日志摘要、机器可读 JSON 摘要）可放在 `dsh-agent-runtime-dock/experiments/1.2/<spike>/logs/` 或 `evidence/`；内容不得包含 Secret、完整会话正文或真实用户路径。
- 大型临时数据只留在 OS 临时目录，报告记录其生成方式与清理策略，不复制进仓库。
- 报告中的证据引用优先使用相对路径 + SHA-256 digest 或统计计数，不粘贴完整历史文本与请求正文。

## 5. Gate 判定原则

1. 对应 `spec.md` 中所有 MUST/SHALL 场景必须有 PASS 证据（`BLOCKED` 仅在 RFC 明确允许如实标记的场景，如真实凭据不可用，且结论必须为 `CONDITIONAL`，不能是 `PASS`）。
2. 任一安全断言失败 → 结论 `FAIL`。
3. 发现需修改 RFC 契约的情况 → 先记录为 blocking 问题并在报告中提出，不得在 Spike 内偷偷改契约；由 RFC 决策后再继续。
4. 只有报告明确为 `PASS`（或经批准的 `CONDITIONAL` 且未验证项已列明并接受）后，对应 Phase 才可进入实施。
