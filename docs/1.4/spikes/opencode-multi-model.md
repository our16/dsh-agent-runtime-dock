# OpenCode 多模型复用 Spike（O5，Phase 0）

> 状态：**GO** — 2026-12-26；本地 mock LLM + 嵌入式 `@opencode/sdk@2.6.7`，12/12 检查通过。
> 脚本：[o5-multi-model-spike.mjs](../../../dsh-agent-runtime-dock/experiments/1.4/o5-multi-model-spike.mjs)；共享 helper：[spike-support.mjs](../../../dsh-agent-runtime-dock/experiments/1.4/spike-support.mjs)；原始结果：[o5-multi-model-spike.json](../../../dsh-agent-runtime-dock/experiments/1.4/results/o5-multi-model-spike.json)。
> 隔离：临时目录位于 `os.tmpdir()/dsh-o5-*`，仅访问 `127.0.0.1` mock 服务；未调用真实 Provider、未访问生产 DSH 数据。

## 1. 结论

**同一 provider / endpoint / 凭证 / provider package 下，一个嵌入式 SDK host 的 config 可同时预置多个模型；`sessions.switchModel` 在 host 内切换后，mock LLM 实际收到目标 model 与目标 variant，历史上下文完整保留，无需重建 host、无需复制 SQLite。**

实测链路（同一个 host，`hostCreations=1`、`sqliteCopies=0`、`switchModelCalls=2`、`prompts=3`）：

| 步骤 | 调用 | mock LLM 收到 | 结果 |
|---|---|---|---|
| 1 | create session `model:{providerID:'dsh-opencode-go', id:'deepseek-v4.1-flash', variant:'high'}` | `model:'deepseek-v4.1-flash'`, `reasoning_effort:'high'` | succeeded |
| 2 | `switchModel({model:{providerID, id:'deepseek-v4.1-pro', variant:'max'}})` 后 prompt | `model:'deepseek-v4.1-pro'`, `reasoning_effort:'max'` | succeeded；Session model 更新为 model-b/max |
| 3 | `switchModel({model:{providerID, id:'deepseek-v4.1-flash', variant:'high'}})` 后 prompt | `model:'deepseek-v4.1-flash'`, `reasoning_effort:'high'` | succeeded |

历史连续性：第 2 次 prompt 的 `messages` 包含第 1 次 prompt 的用户文本（roles：`system,user,assistant,user`）；第 3 次 prompt 的 `messages` 包含第 2 次 prompt 文本。即切换模型不会丢会话历史。

## 2. 计数与耗时（warm-up 后重复 5 次的中位数）

| 指标 | 复用（1 host 预置 model-a + model-b） | 重建基线（每次切换新建 host + 复制 data dir） |
|---|---|---|
| host 创建次数（3 prompts / 2 switches） | **1** | **3** |
| SQLite data dir 复制次数 | **0** | **2** |
| host 创建累计耗时中位数 | 32.99 ms | 75.47 ms |
| SQLite 复制累计耗时中位数 | 0 ms | 6.57 ms |
| 流程总耗时中位数（含 3 次 prompt 的 mock LLM 往返） | **302.91 ms** | **735.29 ms** |
| 5 次总耗时样本 | 314.88 / 302.91 / 287.98 / 283.54 / 303.46 ms | 771.79 / 735.29 / 729.24 / 722.12 / 774.09 ms |

- 基线是按当前 `src/drivers/opencode/driver.mjs` `_switchModel` 行为做的等价模拟：从 live dataDir `fs.cpSync` 到新目录、新建 SDK host、只配置目标模型、`switchModel` 后 prompt。基线功能也通过（model-b/max → model-a/high 均正确），说明重建路径仍可安全保留。
- 冷启动前首次运行的相反结果（reuse 909.7ms vs rebuild 846.4ms）来自模块加载/JIT 噪声；上表为 warm-up 后 5 次中位数，且未设严格 CI 时间阈值。总耗时中约 150-200ms 为 mock SSE prompt 往返，实际收益主要来自省去 host 初始化与 SQLite 复制；远程 Provider 下差异会被网络耗时稀释，但**消除重建窗口与复制不一致风险**是更重要的收益。

## 3. 最小实现建议

### 3.1 Adapter：`modelCatalog` 入口（`src/management/model-adapters.mjs`）

让 OpenCode adapter 能在生成 SDK config 时为一个 provider 写入多个模型条目，并返回实际写入的目录用于复用判断：

```js
// ensureConfig(config, { modelCatalog } = {})
// modelCatalog: Array<{ modelId, metadata?, parameters? }>  // 与当前 config 同 provider/endpoint/secretRef/package
// 生成 providers[providerKey].models = { [current]: entry(current), ...每个 catalog 模型: entry(model) }
// entry = { name, limit, variants? }，与 O6 的 modelEntry 构造共用同一函数
```

- `buildSdkConfig(config, options)` 透传 `modelCatalog`，并在返回值增加 `catalogModelIds`（或 `catalog: [{ modelId, variantIds }]`），不含任何 secret。
- 仅允许 catalog 中与当前 `config` **同一 providerKey、同一 endpoint、同一 secretRef、同一 provider package** 的模型进入；凭证仍只有 `settings.apiKey` 一个来源，不增加额外凭证或环境变量。
- 默认不传 `modelCatalog` 时行为不变（只写当前模型），保持旧调用方与测试兼容。
- O6 variants 与 catalog 组合：每个 catalog 模型条目都带同一组 allowlist variants（`low/high/max`），因此“模型切换”与“effort 切换”都可走复用路径。

### 3.2 Driver：复用路径（`src/drivers/opencode/driver.mjs`，由 model-core 实施）

1. 创建 host 时，Driver 从 `manager` 获取同 provider 的可选目录（若 manager 暂不提供目录，则 catalog 仅含当前模型，自动退回重建路径）；调用 `buildSdkConfig(..., { modelCatalog })` 并把 `ctx.hostCatalog = { providerKey, endpoint, secretRef, variantIds, catalogModelIds }` 存在 RuntimeContext（不落盘、不写 Link）。
2. `_switchModel(selection)` 在准备重建前先做复用判定，全部满足才复用：
   - 目标 `config.providerId` 映射出的 `providerKey` 等于当前 host 的 providerKey；
   - 目标 `config.endpoint` 与当前一致（currentConfig 与 binding snapshot 比较）；
   - 目标凭证 `secretRef` 与当前一致（同一 secret 来源；解析出的 secretValue 不写入任何持久化结构）；
   - 目标 `modelId` 在当前 `ctx.hostCatalog.catalogModelIds` 中，目标 effort 映射出的 variant 在 `variantIds` 中（无 effort 时 `variant='default'`）。
3. 复用路径：先校验 effort allowlist（O6，见下），再 `await ctx.client.switchModel(ctx.nativeSessionId, { providerID, id, ...(variant ? { variant } : {}) })`；然后调用 `manager.switchSessionModel({...})` 提交 Binding；成功后更新 `ctx.modelBinding`、`ctx.projection.provider/model`、`ctx.link.extra.modelBinding`（安全摘要），**不创建新 tempDir、不复制 SQLite、不新建 SDK host**。若提交失败，用旧 `nativeModel` 再 `switchModel` 回滚原生会话模型（best-effort），保证不把未提交模型留在后续 turn。
4. 跨 provider / endpoint / 凭证 / package，或目标模型/effort 不在当前 host catalog → 继续走现有安全重建路径（本次 spike 的重建基线证明其功能正确）。
5. 安全边界不变：多模型配置只包含模型条目（name/limit/variants），不新增凭证来源；config 字符串仅在内存传递并在 host 创建后清空；Link/Binding/日志不出现 secret。

### 3.3 实施顺序与验证建议

- 先做 adapter `modelCatalog` + Driver 复用分支，保留重建 fallback；新增 mock LLM 回归：同一 host 模型切换后请求 `model`/`reasoning_effort` 正确、host 创建计数 1、`fs.cpSync` 调用 0、历史保留；跨 provider/endpoint/凭证与未预置模型仍触发重建且请求正确。
- 多模型复用路径必须断言 host 创建次数减少（例如注入计数或 mock `OpenCode.create`）且 mock LLM 收到正确模型。
- 注意：仅在 DSH Session 空闲（无 active turn）时切换；与现有 `_switchModel` 并发约束保持一致。

## 4. 复现

```powershell
$node = 'C:\Users\mongezheng\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
Set-Location D:\project\dsh-agent-loop\dsh-agent-runtime-dock
& $node experiments/1.4/o5-multi-model-spike.mjs
```

输出 12 项 `PASS` 与 `SUMMARY {"ok":true,"passed":12,"total":12,...}`，并刷新 `experiments/1.4/results/o5-multi-model-spike.json`。

## 5. 边界与未验证项

- 仅本地 mock（OpenAI-compatible / chat completions），未验证真实 opencode-go 的多模型上游行为；但 OpenCode 侧路由按 `providerKey/modelId` 选择，mock 已确认请求 `model` 字段正确。
- 未实测跨 provider package（anthropic-compatible ↔ openai-compatible）复用；按设计这属于“必须重建”条件，不应复用。
- 未实测不同 `maxTokens/contextWindow` 模型间切换的 limit 合并；catalog 中每个模型独立写 `limit`（与 O6 modelEntry 一致）即可。
- 未验证多会话并发切换；实施时应保持 per-session 串行与现有活跃 turn 限制。
