# M4-L2.2 P1 独立代码验收报告

> **总体结论：初查 CONDITIONAL PASS → 修复后复验 PASS（见 §8；§1–§7 保留为初次审查记录）。**
> 审查日期：2026-12-25。审查范围：`ea501db`（P1 生产代码）、`9d5d17c`（P1 测试）、`7ecf6e6`（P1 文档）。
> 对照契约：`39bbafc`（`m4-l2-model-binding-design.md`，五项决策已确认）。实施报告：`docs/m4/m4-l2-model-binding-p1-report.md`。
> 审查方式：只读代码审查 + 只读测试；**未修改任何生产代码、测试代码或既有文档；未创建提交；未 push；未改变分支状态。** 本报告为新增未跟踪文件，待人工验收。

## 1. 总体结论

**CONDITIONAL PASS。** P1 的主体实现与设计契约一致：Session create 走 DSH 模型绑定、版本化快照持久化、SDK model/env 映射、Secret 按需解析与脱敏、无绑定 fail-closed、OpenCode/Native 隔离和能力边界均通过代码审查；全量测试复跑 **245/245 PASS**。

但独立代码审查发现以下需要处理的问题，其中 **1 项高严重度契约缺口（P1-AC-01）** 未解决：

- **P1-AC-01（HIGH）**：Driver 未检查 `manager.flushModelBinding()` 的布尔返回值，`flush` 返回 `false`（未实际落盘）时仍视为成功，可产生“live Session 无 binding plugin record，但内存 pending 仍能读出 binding”的状态，违反事务/fail-closed 要求。
- **P1-AC-02（MEDIUM）**：`SessionModelBindingStore.flush()` 成功后保留 pending，重复 flush 会重复追加 `plugin:agent-runtime-dock/model-binding` 记录。
- **P1-AC-03（MEDIUM）**：Claude adapter 未校验 `maxTokens` 取值合法性，非法值可直接进入 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`（真实 DSH LLM 归一化路径通常会拦截，但 adapter 自身契约不完整）。
- **P1-AC-04（MEDIUM/风险未验证）**：Create 失败清理中的 `handle.dispose()` 异常被吞掉，若 dispose 自身失败，存在孤儿 Session/注册项风险且无诊断。
- **P1-AC-05（LOW）**：`queryOptions.env` 模型/认证保留键检查是大小写敏感的；Windows 下小写 `anthropic_*` 可绕过冲突检查，可能产生大小写重复 env 键。

上述问题不否定 P1 主体设计，但在修复 P1-AC-01 并复验前，不满足“五项风险没有未解决的高严重度问题”的放行标准。**暂不允许进入 P2、push 或合并到发布分支。**

## 2. 审查依据与验证执行

### 2.1 Git 状态

- HEAD：`7ecf6e6 docs(m4): add L2.2 P1 implementation report and sync status`
- 本地未 push 提交：`39bbafc`、`ea501db`、`9d5d17c`、`7ecf6e6`
- 审查开始时工作区 clean；`origin/main` @ `3d88790`；分支 `main` 未变。
- 修改范围核对：`git diff --name-only 3d88790..HEAD` 未包含 OpenCode Driver、Native Driver、`capabilities.mjs`、Host Tool Bridge/Approval 生产文件；`ExternalAgentFacade` 生产文件未修改，仅测试增加默认行为回归断言。

### 2.2 只读测试复跑

- `node --test`（`dsh-agent-runtime-dock`）：**245/245 PASS**，0 fail / 0 skipped / 0 cancelled（约 41.2s）。
- 测试通过不等于代码审查通过；以下发现均来自代码审查与只读边界验证，不通过修改实现/测试规避。

### 2.3 只读边界验证（临时脚本，位于仓库外，不提交）

使用真实 DSH test host + fake Claude SDK，对以下边界做只读验证：

| 验证项 | 观察结果 |
|---|---|
| 重复 flush | 首次 create 后 binding 记录数 `1`；再次调用 `manager.flushModelBinding(agent)` 返回 `true`，记录数变为 `2` |
| flush 返回 false | 替换 `manager.flushModelBinding = () => false` 后 create 成功，Session 中 binding 记录数 `0`，但 `manager.getModelBinding()` 仍从内存 pending 返回 `ping` |
| 非法 maxTokens | `claudeModelAdapter.checkCompatibility({ parameters:{ maxTokens:-5 } })` 返回 `compatible:true`；`buildSdkConfig` 输出 `CLAUDE_CODE_MAX_OUTPUT_TOKENS="-5"` |
| 凭证轮换 | create 后修改测试 credentials 返回的新 secret，下一 turn fake SDK env 使用新值 |
| dispose 后持久化读回 | Claude handle dispose 后，`manager.getModelBinding(sessionId)` 从持久化 Session log 读回 `version:1`、`model:"ping"` |

## 3. 生产代码审查结果

### 3.1 审查范围

生产变更集中在 commit `ea501db`：

- `src/drivers/claude/model-binding.mjs`（新增）
- `src/drivers/claude/driver.mjs`
- `src/drivers/claude/session.mjs`
- `src/drivers/claude/sdk-client.mjs`
- `src/drivers/claude/errors.mjs`
- `src/management/model-adapters.mjs`
- `src/management/manager.mjs`
- `src/management/session-model-binding-store.mjs`

### 3.2 调用链核对

**Create 路径（`driver.mjs`）：**

1. `assertClaudeModelConfigInputs()` 拒绝 `agentOptions.maxTokens`、driver `model`、`queryOptions.model/effort/thinking` 与保留 env 键（`driver.mjs:203`；`model-binding.mjs:77-112`）。
2. `normalizeClaudeSelection()` 处理显式/缺省 selection；不完整 selection 显式报错（`model-binding.mjs:59-75`）。
3. `preflightClaudeModelBinding()`（`driver.mjs:217`；`model-binding.mjs:321-369`）：
   - `resolver.resolveCurrent(selection)`；
   - `adapters.checkCompatibility('claude-code', config)`；
   - `resolveCredential()`（`resolver.resolveSecret`）；
   - `buildSdkConfig()` + `buildClaudeChildEnv()`；
   - `manager.resolveModelForSession({ ..., currentConfig: config })` 提交绑定。
4. 仅 preflight 成功后创建 SDK client / context / `createExternalAgentHandle()`。
5. handle live 后调用 `manager.flushModelBinding(handle.agent)` 写 plugin record（`driver.mjs:285`）。
6. 任何 create 异常进入 catch（`driver.mjs:302-313`）：dispose handle 或 context、关闭 inputData、若未 flush 则 `discardModelBinding(sessionId)`。

**Per-turn 路径（`session.mjs`）：**

1. `send()` 在 `ctx.createModelLaunch()` 之后才 `_createHostToolTurn()` / `hostToolTurn.start()` / `startQuery()`（`session.mjs:279-295`）。凭证/兼容性失败时不会启动 Host Tool 或 SDK query。
2. `createModelLaunch()` 调用 `buildClaudeTurnLaunch()`（`driver.mjs:104-112`；`model-binding.mjs:284-316`），从冻结的 `ctx.modelConfig` 重新检查 adapter 兼容性、调用 `resolveSecret`、构造当次 child env。
3. `startQuery` 把 `modelLaunch.model` / `modelLaunch.env` 传入 SDK options；`record.options` 脱敏，stderr/异常使用 exact-secret 脱敏器（`sdk-client.mjs:163-200`）。

**持久化路径（`session-model-binding-store.mjs`）：**

- `write()` 在 live Session 时先 `appendPluginRecord` 成功，再更新 `pending`（`session-model-binding-store.mjs:63-73`）——内存领先持久化的问题已修复。
- `flush()` 仅从 `pending` 取记录并 `appendPluginRecord`，返回 boolean（`:78-84`）。
- `discard()` 仅删除未 flush 的 pending（`:87-89`）。

**结论：** 主体调用链与设计一致；问题集中在 flush 返回值处理、flush 幂等性、adapter 参数值校验和 cleanup 异常处理，见 §4。

## 4. 五项重点风险审查结果

### A. Binding Transaction

| 检查点 | 结论 | 依据 |
|---|---|---|
| flush 抛异常时是否彻底清理 Session | **PASS（正常路径）** | `driver.mjs:287-313` 抛错 → `handle.dispose()` → `discardModelBinding`；MB06 验证 handle dispose、activeSessions 0、binding undefined；`createExternalAgentHandle` teardown 会继续尝试 detachAgent/detachSession |
| flush 失败返回 `false` 时是否清理/拒绝 | **FAIL（P1-AC-01）** | `driver.mjs:285` 忽略返回值，直接 `bindingFlushed = true`；只读验证显示 records=0 但 create 成功、内存仍可读 binding |
| 清理失败是否留下孤儿 Session | **UNVERIFIED / 风险（P1-AC-04）** | `driver.mjs:304` `try { await handle.dispose() } catch { /* ignore */ }` 吞掉清理异常；未注入 dispose 失败测试。`createExternalAgentHandle` 即使部分步骤失败也会继续 detach，但若 detach 自身抛错，调用方无感知、无重试 |
| flush 重试是否重复 plugin record | **FAIL（P1-AC-02）** | `session-model-binding-store.mjs:78-84` 成功后不清 pending、无已 flush 标志；只读验证第二次 flush 使记录 1→2 |
| 持久化失败是否保证内存与磁盘一致 | **PASS（write 抛错）/ FAIL（flush 返回 false）** | `write()` 已先持久化后更新 pending（MB09 验证）；但 `flush` 返回 false 路径 driver 未处理（P1-AC-01） |
| 重启恢复是否正确 | **部分实现 / 超出 P1 范围（P1-AC-06）** | Session log 持久化后 `manager.getModelBinding()` 可读回 `version:1`（只读验证 + 现有 `dsh-integration.test.mjs`）；Claude Driver 跨进程 `resume`/`createFromData(restore)` 仍统一 `DRIVER_RESUME_FAILED`（L2.3 范围），无法验证 Driver 级重启恢复 |

### B. Secret Isolation

| 检查点 | 结论 | 依据 |
|---|---|---|
| `resolveSecret` 调用位置与次数 | **PASS** | Create preflight 调用 1 次（`model-binding.mjs:336`）；每次 turn 在 `buildClaudeTurnLaunch` 调用 1 次（`:311`）；无其他调用点 |
| Secret 是否仅在当次 SDK child env | **PASS（持久化/诊断）** | 不存入 binding/link/snapshot/log；`record.options.env` 值置 `[REDACTED]`；secret 仍存在于当次 query 的真实 options.env 与局部变量中（SDK 需要），随 turn 结束释放 |
| ambient env 是否泄漏到其他 Driver | **PASS** | `buildClaudeChildEnv` 新建对象，不修改 `process.env`；adapter env 覆盖 ambient `ANTHROPIC_*` / `CLAUDE_CODE_MAX_OUTPUT_TOKENS`；MB00 验证 |
| AUTH_TOKEN / API_KEY 优先级 | **UNVERIFIED（真实 SDK）** | Adapter 将二者设为**同一个** DSH secret，覆盖 ambient，二者不存在值冲突；但 Claude Code 内部对 `ANTHROPIC_AUTH_TOKEN` vs `ANTHROPIC_API_KEY` 的实际优先级未做真实 SDK 验证（P1 无真实付费调用） |
| 所有错误路径脱敏 | **PASS（代码审查）/ 部分测试** | 同步 `sdk.query()` 异常：message + sanitized cause（`sdk-client.mjs:174-176`）；stderr/onStderr/stderrLog：`:163-168`；异步 pump/外层 catch/interrupt 错误：`session.mjs` 使用 `record.redactText`/`sanitizeCause`；`sanitizeClaudeCause` 只保留脱敏 message+code（`errors.mjs:53-62`）。MB08 覆盖同步路径，异步路径无独立 secret 泄漏测试（见 §6） |
| 凭证刷新下一 turn 是否用新值 | **PASS（只读验证）** | 每 turn 重新 `resolveSecret(secretRef)`；修改测试 credentials 值后下一 turn fake SDK 收到新 secret；现有测试仅覆盖失效→恢复（MB07），无轮换断言（见 §6） |

### C. Binding Recovery

| 检查点 | 结论 | 依据 |
|---|---|---|
| Session 重启后恢复 `version:1` | **持久化读回 PASS；Driver 重启恢复 UNVERIFIED/延后** | dispose 后 `manager.getModelBinding()` 可读回 `version:1`；Driver 级 restart 未实现（L2.3），见 P1-AC-06 |
| 非法版本是否拒绝恢复 | **代码/单元 PASS；恢复集成 UNVERIFIED** | `ModelBindingService.getBinding()` 调用 `assertModelBinding()` 校验 `version===1`（`model-binding.mjs:60-75`, `:158-161`）；MB01 验证 `version:999` 抛 `MODEL_BINDING_MISSING`；但无持久化 Session 上非法版本恢复测试（且 Driver 跨进程恢复未实现） |
| 历史 Session 无 binding record 是否安全失败 | **PASS（安全失败）** | 历史 Session 跨进程恢复当前统一抛 `DRIVER_RESUME_FAILED`，不会回退 SDK 默认/本机认证；新 create 无 binding 服务则 `CLAUDE_MODEL_BINDING_FAILED`（MB03）。但“有记录/无记录的恢复差异”因 L2.3 未实现而无法验证 |
| Store 与 Session 不一致是否 fail-closed | **部分 FAIL（P1-AC-01）** | `SessionModelBindingStore.read` 在 live Session 无记录时会回退到内存 `pending`（`session-model-binding-store.mjs:45-61`）；配合 driver 忽略 flush 返回 false，可读出 Session 中没有持久化记录的 binding |
| 恢复后是否意外回退 SDK 默认模型 | **PASS（在已实现路径内）** | create/同进程 reattach 使用绑定模型；跨进程 restore 显式失败，不存在静默回退。P1 无“重启后自动恢复并复用绑定”的实现 |

### D. Turn Lifecycle

| 检查点 | 结论 | 依据 |
|---|---|---|
| 每个 turn 的 SDK query 前置检查 | **PASS** | `send()` 先 `createModelLaunch()`（兼容性+凭证），再创建/启动 Host Tool turn 和 `startQuery()`（`session.mjs:279-295`） |
| 凭证失效时 Host Tool 是否提前启动 | **PASS（代码顺序）/ 无独立集成测试** | `hostToolTurn` 创建和 `start()` 都在 `createModelLaunch()` 之后；MB07 验证 SDK `calls===0`，但未注册 Host Tool 断言 body 不执行（见 §6） |
| 失败是否污染 Session | **PASS** | 失败只关闭当前 turn，reason error 带 `CLAUDE_MODEL_BINDING_FAILED`；不改写 binding；不删除历史事件；MB07 验证 binding 保留 |
| 已有历史消息是否保持完整 | **PASS（代码审查）/ 无专项测试** | 错误路径不删除 Session 历史；但 MB07 未断言失败前已有 assistant 消息仍存在（见 §6） |
| 恢复凭证后是否继续使用原 Binding | **PASS** | MB07 验证恢复凭证后下一 turn 使用原 binding 成功（`sdk.calls === 1`） |

### E. Adapter Contract

| 检查点 | 结论 | 依据 |
|---|---|---|
| `modelId` 完整性校验 | **PASS** | `safeModelId()` 要求非空字符串且无空白/控制字符/引号/反斜杠（`model-adapters.mjs:38-40`）；`checkBase` 做 `modelId` 检查（`:83`） |
| `endpoint` 完整性校验 | **PASS** | `parseEndpoint` 要求 http/https URL；`claudeEndpointCheck` 要求 `api.anthropic.com` 或 Anthropic Messages 路径；异常 endpoint fail-closed（`:42-51, 162-173`） |
| `maxTokens` 完整性校验 | **FAIL（P1-AC-03）** | `checkBase` 只检查 support 标记，不校验数值；`buildClaudeModelEnv` 直接 `String(maxTokens)`（`:182`）。只读验证 `-5` 被接受并输出 `"-5"`；真实 DSH `normalizeModelInfo` 会拒绝非正安全整数，但 adapter 自身/注入源路径缺少 fail-closed 校验 |
| 不兼容 endpoint fail-closed | **PASS** | MB04 验证非 Anthropic endpoint 返回 `MODEL_INCOMPATIBLE` + `CHECK_ENDPOINT`，不创建 Agent/SDK query |
| env 映射是否歧义 | **PASS（值层面）/ LOW 边界** | endpoint/auth/maxTokens 键固定，adapter env 最后覆盖 ambient；`AUTH_TOKEN`/`API_KEY` 同值。`isReservedClaudeModelEnvKey` 大小写敏感，Windows 下小写 `anthropic_*` 可绕过冲突预检（P1-AC-05） |
| `agentOptions` / `queryOptions` 冲突是否全部拒绝 | **基本 PASS / 大小写边界** | MB00/MB05 覆盖 `agentOptions.maxTokens`、driver `model`、`queryOptions.model/effort/thinking`、`ANTHROPIC_*` 保留键；不完整 selection 拒绝；`queryOptions.env` 小写保留键未覆盖（P1-AC-05） |

### F. Regression Isolation

| 检查点 | 结论 | 依据 |
|---|---|---|
| OpenCode 生产文件未修改 | **PASS** | `git diff --name-only 3d88790..HEAD` 无 `src/drivers/opencode/*` |
| Native 生产文件未修改 | **PASS** | 无 `src/native-driver.mjs` / Native 生产文件变更 |
| ExternalAgentFacade 默认行为未变 | **PASS** | 生产文件未修改；`external-agent-facade.test.mjs` 断言 `model.current()` 仍来自 `agentOptions`、`model.select()` 仍抛 `DRIVER_CAPABILITY_UNSUPPORTED` |
| capability 声明未提前开放 | **PASS** | `capabilities.mjs` 未修改；`models.selection:false`、`models.dynamicDirectory:false`、`models.effort:false`；`compatLevel:L1` |

## 5. 发现的问题及严重程度

| ID | 严重度 | 问题 | 代码位置/证据 | 影响 | 修复建议 |
|---|---|---|---|---|---|
| **P1-AC-01** | **HIGH** | Driver 不检查 `flushModelBinding()` 返回值；返回 `false` 时仍把 `bindingFlushed` 置 true 并创建成功 | `driver.mjs:285`（`await manager?.flushModelBinding?.(handle.agent); bindingFlushed = true`）；`session-model-binding-store.mjs:78-84` 可返回 false；只读验证：records=0、create 成功、内存 `getModelBinding()` 仍返回 binding | 违反“持久化失败 fail-closed / 内存与持久化一致”；可产生无 plugin record 的 live Session，重启后绑定丢失；Store/Session 不一致时未 fail-closed | Driver 必须检查 flush 结果：对 Session 持久化期望场景，`false` 视为 `MODEL_BINDING_PERSIST_FAILED` 并执行既有清理/discard；或让 `flush` 在无 pending 时抛错/明确契约。增加测试：flush 返回 false 时 create 失败、无 Agent、binding 被丢弃 |
| **P1-AC-02** | **MEDIUM** | `SessionModelBindingStore.flush()` 非幂等；成功后 pending 仍保留，重复 flush 重复 append plugin record | `session-model-binding-store.mjs:78-84`；只读验证记录数 1→2 | 重试/重复调用会造成重复审计记录；后续 `read` 取最后一条，当前值相同但记录数量膨胀 | 成功 flush 后清除 pending 或记录已 flush 状态；重复 flush 应 no-op 返回 true；增加重复 flush 测试断言记录数不变 |
| **P1-AC-03** | **MEDIUM** | Claude adapter 未校验 `maxTokens` 值合法性（仅检查参数 support 标记） | `model-adapters.mjs:53-118` 无 maxTokens 值校验；`buildClaudeModelEnv` `:182` 直接 `String()`；只读验证 `-5` 被接受并产出 env `-5` | 通过直接 adapter 调用或自定义/注入 ModelSource 可把非法值传给 SDK child env；真实 DSH normalize 路径会拦截，但 Adapter 契约不完整 | 在 `checkCompatibility`/`checkBase` 增加 `maxTokens` 安全正整数校验（`Number.isSafeInteger && >0`），不合法返回 `CHECK_PARAMETERS`/兼容失败；`buildSdkConfig` 保留二次校验；增加测试 |
| **P1-AC-04** | **MEDIUM（未验证风险）** | Create 失败清理吞掉 `handle.dispose()` 异常，无日志/无重试 | `driver.mjs:304` `try { await handle.dispose() } catch { /* ignore */ }`；`createExternalAgentHandle` teardown 内部若 detachAgent/detachSession 失败会拒绝 | 若 handle dispose 自身失败，可能在 Agent/Session registry 留下不可见孤儿，且调用方只看到原始 create 错误，无法诊断 | 捕获并记录/附加清理失败信息（不吞掉）；考虑对 detach 做 bounded 重试/显式诊断；增加注入 dispose 失败的测试，确认无孤儿或明确标记 |
| **P1-AC-05** | **LOW** | 模型/认证保留 env 键检查大小写敏感 | `model-binding.mjs:42-45, 102-112`；Windows env 不区分大小写，小写 `anthropic_*` 不在 `startsWith('ANTHROPIC_')` 中 | Windows 下 `queryOptions.env` 可携带小写保留键，与 adapter 大写键并存，最终生效值依赖平台/顺序，冲突策略不一致 | 保留键比较统一 `key.toUpperCase()`（或平台感知）；增加小写键冲突测试 |
| **P1-AC-06** | **INFO / UNVERIFIED** | Driver 级跨进程重启恢复未实现（按设计属 L2.3）；P1 只验证绑定持久化读回 | `driver.mjs` `reattach` 对非 live session 抛 `DRIVER_RESUME_FAILED`；只读验证 dispose 后 manager 可读回 `version:1` | 重启后当前无法恢复 Claude Session 与 binding；不等于静默回退，但正式放行标准中的“Session 恢复路径”需明确按 P1 范围还是 L2.3 验收 | 保持 L2.3 独立设计/验收；若要求 P1 内交付 Driver 重启恢复测试，则需调整范围（不建议在本轮提前实现 L2.3） |
| **P1-AC-07** | **INFO / UNVERIFIED** | 真实 Claude Code 对 `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY` 的优先级及真实 endpoint 行为未验证 | P1 无真实付费调用；两键同值；真实 SDK 验证安排在 P4 | 不影响 fake/单测，但真实网关可能出现与预期不同的认证头选择 | 在 P4 用本地 mock/获批真实 smoke 记录实际请求头/认证键；P1 不宣称真实链路已验证 |

## 6. 测试覆盖缺口

| 缺口 | 风险 | 建议测试用例 |
|---|---|---|
| `flushModelBinding()` 返回 `false` 时 Driver 行为 | **HIGH** | 注入 `flushModelBinding = () => false`，断言 create 失败（`MODEL_BINDING_PERSIST_FAILED`）、无 Agent、binding 被丢弃、record 不存在 |
| 重复 flush / flush 幂等 | MEDIUM | create 后连续调用 `manager.flushModelBinding(agent)` 两次，断言 plugin record 数仍为 1 |
| Adapter 非法 maxTokens | MEDIUM | `checkCompatibility` / `buildSdkConfig` 对 `0`、负数、非整数、NaN、字符串返回 `MODEL_INCOMPATIBLE` / `CHECK_PARAMETERS` |
| handle.dispose 失败时的清理/孤儿检测 | MEDIUM | 注入 handle dispose 或 detach 失败，断言错误被报告且无非预期 registry 残留，或明确标记清理失败 |
| 持久化 Session 的 version:1 读回与非法版本恢复 | MEDIUM | Claude create → dispose → 重新打开/经 manager 读取绑定；构造 version:999 持久化记录，断言恢复/读取拒绝且不回退 SDK 默认 |
| 历史无 binding Session 的恢复行为 | MEDIUM | 构造无 binding 记录的历史 Session，调用 resume/createFromData(restore)，断言安全失败、无 SDK query、无默认回退；与 L2.3 范围对应 |
| 失败 turn 不启动 Host Tool | MEDIUM | 注册真实 host tool；create 后令凭证失效；followup → turn error；断言 tool body 调用次数 0、无 SDK query、binding 保持、历史 assistant 消息完整 |
| 凭证轮换后下一 turn 使用新 secret | MEDIUM | create 后改变 credential 值（同 secretRef），下一 turn fake SDK env 使用新值，旧值不残留 |
| 异步 query 迭代器抛错含 secret 的脱敏 | MEDIUM | fake SDK 异步 iterator 抛 `Error(secret)`，断言 turn error/cause/plugin records/snapshot 均不含 secret |
| 小写保留 env 键冲突（Windows） | LOW | `queryOptions.env = { anthropic_base_url: ... }` 应被拒绝或统一规范化 |
| 真实 SDK 认证键/网关行为 | INFO（P4） | 本地 mock Anthropic endpoint 记录请求头/路径；获批后再评估真实付费 smoke |

## 7. 放行建议

| 项目 | 结论 |
|---|---|
| 是否允许进入 P2 | **否（暂不允许）**。先修复 P1-AC-01（必须）并复验；建议同时修复 P1-AC-02 / P1-AC-03 / P1-AC-04 / P1-AC-05；未重新独立验收前不进入 P2 |
| 是否允许 push | **否（暂不允许）**。当前保留本地提交，不 push；39bbafc 不合并到发布分支 |
| 是否允许合并到发布分支 | **否（暂不允许）**。待 P1 修复 + 独立复验 PASS 后再评估 |

**审查结论：P1 主体实现质量良好、245/245 回归通过，但独立代码验收发现 1 项高严重度 fail-closed 缺口（P1-AC-01）和若干中低严重度问题；因此结论为 CONDITIONAL PASS，不满足正式放行条件。** 按要求停止，等待人工验收/决定。

## 8. 修复后复验（2026-12-25）

人工批准按顺序连续实施后，针对初次审查发现完成以下修复并复验：

- 生产修复 commit：`c341851 fix(claude): fail closed on unpersisted binding and harden P1 model binding`
- 测试补充 commit：`3c3f8b5 test(claude): cover P1 flush failure, idempotency, maxTokens and env case regressions`

| ID | 初查严重度 | 复验状态 | 修复/证据 |
|---|---|---|---|
| P1-AC-01 | HIGH | **已解决** | `driver.mjs` 检查 `flushModelBinding()` 必须返回 `true`，否则 `MODEL_BINDING_PERSIST_FAILED`、dispose handle、discard pending；MB06 新增 false 返回用例，验证无 Agent、无 SDK query、binding undefined |
| P1-AC-02 | MEDIUM | **已解决** | `SessionModelBindingStore.flush()` 检查 live Session 是否已存在相同 binding record，重复 flush 幂等；MB10 验证连续 flush 后 plugin record 仍为 1 |
| P1-AC-03 | MEDIUM | **已解决** | `checkBase` 校验 `maxTokens` 为正安全整数；MB00 adapter contract 用例覆盖 `0/-5/1.5/NaN/Infinity/'8192'` 全部 `CHECK_PARAMETERS`/`MODEL_INCOMPATIBLE` |
| P1-AC-04 | MEDIUM | **已解决（可诊断）** | Create 失败清理不再静默吞掉 dispose/context/data close 异常；清理失败会附加安全 `error.cleanupError` 与 `details.cleanupFailed/cleanupCauseCode`（不泄露 secret）；正常路径由既有 MB06 覆盖 |
| P1-AC-05 | LOW | **已解决** | 保留 env 键判断统一转大写（`ANTHROPIC_*`、`CLAUDE_CODE_*`），MB00 覆盖小写 `anthropic_base_url` / `claude_code_max_output_tokens` 冲突 |
| P1-AC-06 | INFO | 保持说明 | Driver 级跨进程恢复仍按设计属 M4-L2.3；P1 持久化读回已由现有测试与只读验证覆盖 |
| P1-AC-07 | INFO | P4 已验证（本地 mock） | 真实官方 SDK + 本地 Anthropic-compatible mock 请求显示 Bearer/auth key 均来自注入 env，`models`/`effort` 映射到达请求体；无付费调用 |

复验测试：P1 专项 **13/13 PASS**；全量在修复时点 **247/247 PASS**。之后按连续实施完成 P2–P4（L2.2 最终全量 **257/257 PASS**），详见 [`m4-l2-model-binding-acceptance-report.md`](./m4-l2-model-binding-acceptance-report.md)。

**复验结论：P1 PASS（允许进入 P2；后续 P2–P4 已按批准连续实施并完成）。** 仍保持本地提交、不 push、不合并发布分支。
