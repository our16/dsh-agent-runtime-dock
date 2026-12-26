# M4-L2.2 · Claude Model Binding 最终验收报告（P1–P5）

> **结论：M4-L2.2 PASS（P1–P5 完成，P1 初查问题已修复复验；人工最终验收通过，2026-12-26）。**
> 日期：2026-12-25。基线：`main` @ `3d88790`（M4-L2.1 已验收并推送；L1 发布分支 `release/m4-l1-claude-driver` @ `a1fc063` 不变）。
> 能力声明：`models.selection: true`、`models.effort: true`、`models.dynamicDirectory: false`；`compatLevel` 保持 **L1**；L2.1 能力不变。所有提交仅在本地 `main`，**未 push**。

## 1. 交付摘要

| 阶段 | 内容 | 结果 |
|---|---|---|
| 设计 | [`m4-l2-model-binding-design.md`](./m4-l2-model-binding-design.md)（`39bbafc`）五项决策已确认 | PASS |
| P1 | Session create DSH 模型绑定、version:1 快照持久化/flush、SDK model/env 映射、Secret 按需解析/脱敏、fail-closed、冲突与 maxTokens 拒绝 | PASS（初查 CONDITIONAL → 修复后复验 PASS，见 [`m4-l2-model-binding-p1-acceptance.md`](./m4-l2-model-binding-p1-acceptance.md) §8） |
| P2 | `ExternalAgentFacade` 可选 model controller、`agent.model.select()` 同步记录 `model/selection`、下一 turn preflight/switch、旧绑定保留、活动 turn 不切换、Session 隔离 | PASS |
| P3 | reasoningEffort 映射：`low/medium/high/xhigh/max → SDK effort`，`off → thinking.disabled`，未知值 fail-closed | PASS |
| P4 | 真实官方 SDK + 本地 Anthropic-compatible mock endpoint 验证（零付费）；能力声明更新 | PASS |
| P5 | 最终验收报告与文档同步 | 本报告 |

## 2. 最终能力声明

```js
capabilities.tools = {
  hostBridge: 'full',
  nativeTools: true,
  parallelCalls: false,
  additionalContexts: false,
}
capabilities.models = {
  selection: true,
  dynamicDirectory: false,
  effort: true,
}
manifest.compatLevel = 'L1'
```

边界说明：

- `selection: true` 表示支持 DSH Session 模型选择与下一 turn 切换；**不支持 mid-turn 切换**。
- `effort: true` 表示已验证 `low/medium/high/xhigh/max` 与 `off` 的 SDK 映射；未知 effort 显式拒绝。
- `dynamicDirectory: false`：不提供 Claude 运行时模型目录，目录仍由 DSH 提供。
- `compatLevel` 仍为 L1（`permissions.userQuestions` 仍为 false）；不因 Model Binding 升级 L2。
- L2.1 Host Tool Bridge / Approval / 取消行为未改动；OpenCode/Native 生产实现未改动。
- 尚未实现（不在 L2.2）：M4-L2.3 跨进程恢复、Question/Image/File、Transcript/活动投影、原生 hooks/MCP/plugins、steer/inject、UI settings、Pi/M5。

## 3. 关键实现

### 3.1 P1（create 绑定与凭证隔离）

- `preflightClaudeModelBinding()` 顺序：`resolver.resolveCurrent(selection)` → adapter compatibility → `resolveSecret` → `buildSdkConfig`/child env → `resolveModelForSession({ currentConfig })` 提交 binding。
- 绑定 `version:1`、`bindingMode:'created'` 写 `plugin:agent-runtime-dock/model-binding`；handle live 后 `manager.flushModelBinding(agent)` 必须返回 `true`，否则 `MODEL_BINDING_PERSIST_FAILED` 并 dispose/discard。
- `SessionModelBindingStore.write()` 先持久化后更新内存 pending；`flush()` 幂等（检查 live Session 已存在同记录），`discard()` 清理 pending。
- 每个 turn 在 SDK query 前重新 `resolveSecret`，构造临时 child env；env = `{ ...process.env, ...nonReservedExtraEnv, ...adapterEnv }`，合并不丢失 PATH/HOME。
- Secret 不进入 binding/link/snapshot/log/args；`record.options.env` 置 `[REDACTED]`；stderr、同步/异步异常、cause、stack 使用 regex + exact-secret 脱敏。
- 配置不可用/不兼容/凭证缺失/冲突/`agentOptions.maxTokens`/不完整 selection 全部 fail-closed；无模型服务时不回退 SDK 默认或本机认证。
- 初查 5 项问题已修复：flush false fail-closed、flush 幂等、adapter maxTokens 正安全整数校验、cleanup 失败附件诊断、保留 env 键大小写不敏感。

### 3.2 P2（Session 选择与下一 turn 切换）

- `ExternalAgentFacade` 新增可选 `modelController`：
  - 未传入时保持原行为（`current()` 取 `agentOptions`，`select()` 抛 `DRIVER_CAPABILITY_UNSUPPORTED`）；OpenCode/Native 不受影响。
- `ClaudeModelSelectionController`：
  - 初始 selection 来自绑定快照；
  - `current()` 读取最新 `model/selection` 事件，否则初始绑定；
  - `select()` 同步结构校验并追加 `model/selection`（相同记录 no-op），不做异步校验。
- 每 turn 在 `createModelLaunch()` 中检查 `facade.model.current()` 与当前 binding：
  - 不同则 `switchClaudeModelBinding()`：DSH resolve → adapter compatibility → resolve secret → build SDK launch → `manager.switchSessionModel({ currentConfig })`；
  - 成功更新 context binding/link/projection/snapshot；失败保留旧绑定、turn 以 `CLAUDE_MODEL_BINDING_FAILED` 结束，不启动 SDK query/Host Tool。
- 活动 turn 期间 select 只记录事件，当前 query 保持原模型；下一 turn 才切换。
- Session 隔离：controller/context/binding/SDK client 按 Session 独立；同进程 reattach 保留绑定与选择。

### 3.3 P3（reasoningEffort 映射）

- `claudeModelAdapter.parameters.reasoningEffort` 为 `mapped`：
  - `low/medium/high/xhigh/max` → SDK `options.effort`；
  - `off` → SDK `options.thinking = { type:'disabled' }`；
  - 其他值 → `CHECK_REASONING_EFFORT` / `MODEL_INCOMPATIBLE`。
- CLI `buildLaunchConfig` 同步映射 `--effort` / `--thinking=disabled`；SDK 映射通过 `options.effort` / `options.thinking` 传递，`buildClaudeTurnLaunch` 校验 adapter 返回字段。

### 3.4 P4 真实官方 SDK 本地 Mock 验证

脚本：`experiments/m4-claude/l2-model-binding-mock.mjs`  
证据（ignored）：`experiments/m4-claude/logs/l2-model-binding-mock.json`  
方式：**真实 `@anthropic-ai/claude-agent-sdk@0.3.358`（无 fake SDK、无付费调用）** + 真实 DSH Host + 本地 Anthropic-compatible mock endpoint；凭证为本地 mock secretRef，非真实凭证。

实际观测（全部 checks PASS）：

| Turn | 选择/绑定 | Mock 请求观测 |
|---|---|---|
| 1 | `mock-model`, effort `high` | `model:'mock-model'`、`max_tokens:4096`、`output_config.effort:'high'`、`thinking.type:'adaptive'`、Bearer 与 x-api-key 均匹配注入 env |
| 2 | select `mock-model-2`, effort `low`（下一 turn 生效） | `model:'mock-model-2'`、`max_tokens:4096`、`output_config.effort:'low'`、`thinking.type:'adaptive'`；binding 写入 `switched` |
| 3 | select 同模型 effort `off` | `model:'mock-model-2'`、`max_tokens:4096`、`thinking` 字段缺失（非 adaptive）；binding 写入 `switched` |

补充事实与限制：

- Turn 3 中 Claude Code 仍带默认 `output_config.effort:'high'`，同时不发送 `thinking` 字段；这反映 SDK `thinking:{type:'disabled'}` 的真实出站行为，记录为已知观测，不宣称对任意真实 Anthropic 兼容网关的 `off` 语义已做付费验证。
- 本地 mock 验证了 model 映射、maxTokens、双认证 env、high/low effort、off→thinking disabled、选择下一 turn 生效、绑定 switched、link/snapshot 更新、secret 不出现在持久化数据、无 DSH LLM 调用、dispose 后无残留 Session。
- 未执行真实付费模型调用；真实第三方网关认证头优先级等仍属后续真实 smoke 可验证项。

## 4. 测试结果

| 范围 | 结果 |
|---|---|
| M4-L2.2 P1 专项 (`claude-model-binding.test.mjs`) | **13/13 PASS** |
| M4-L2.2 P2 专项 (`claude-model-selection.test.mjs`) | **6/6 PASS** |
| M4-L2.2 P3 专项 (`claude-model-effort.test.mjs`) | **4/4 PASS** |
| Claude 合计（L1 24 + L2.1 61 + L2.2 23） | **108/108 PASS** |
| OpenCode / Native / Facade 回归 | **46/46 PASS** |
| 全量 `node --test` | **257/257 PASS**（0 fail / 0 skipped / 0 cancelled） |
| 真实 SDK 本地 mock 验证 | **PASS**（见 §3.4） |

> 说明：测试通过不替代代码审查；P1 独立审查发现问题均已修复并有对应回归用例。P2–P4 已通过人工最终验收确认（2026-12-26）。

## 5. 提交记录（本地，均未 push）

- 设计：`39bbafc docs(m4): add L2.2 Claude model binding architecture design proposal`
- P1 实现/测试/文档：`ea501db`、`9d5d17c`、`7ecf6e6`
- P1 审查修复：`c341851`（生产）、`3c3f8b5`（测试）
- P2：`b6839f8`（生产）、`4069d4e`（测试）
- P3：`dc29443`（生产）、`c8a6e2d`（测试）
- P4：`2bcc499`（能力声明）、`f159a70`（真实 SDK mock 验证脚本与测试）
- P5：本报告与文档同步提交

## 6. 结论与后续

- **M4-L2.2：PASS**（人工最终验收通过，2026-12-26）。能力声明与实现一致：`models.selection: true`、`models.effort: true`、`models.dynamicDirectory: false`，`compatLevel: L1`。
- 不 push、不合并发布分支；人工最终验收已确认（2026-12-26）。
- 按人工批准的连续实施顺序，下一阶段为 **M4-L2.3 Cross-process Native Session Resume**（另行独立设计/实现/验证），随后继续其余列出的能力。
