# M3 OpenCode Driver · 技术债与完整能力路线（最小可靠验收后）

> 状态日期：2026-12-25。本文记录 M3 最小可靠阶段完成后**仍未完成的能力**；它们不阻塞 M4 Claude Driver，但不得从正式 Roadmap 删除。每项都有归属阶段、依赖和验收标准。
> M3 最小可靠验收见 `m3-acceptance-report.md`；当前 `compatLevel` L1，Native 默认 Driver 未变。

## 1. 五项完整能力（必须保留）

| 能力 | 当前状态 | 归属阶段 | 依赖 | 下一步 / 验收标准 |
|---|---|---|---|---|
| 1. 完整 callId 原生关联 | **未实现**；接受限制，禁止伪关联。当前 `ocCallId:null/unavailable`，`interactionId`/`dshCallId` Bridge 独立生成，`mcpRequestId` 为 JSON-RPC id。 | **M3-E1**（M3 后置增强）+ 通用能力路线 | OpenCode 提供可靠字段/MCP 映射；协议升级后再评估 | 不靠 FIFO/name/timing；若官方增加可靠字段，新增 capability 标记并只在字段存在时关联；旧环境保持明确 unavailable；H 测试覆盖多工具并发/取消/重试。 |
| 2. Image / File ContentBlock | **v1 仅 text**；image/file/未知块显式 `isError` 文本占位与诊断，不静默丢弃，不带 attachment 数据；不引入未验证 attachment 服务依赖。 | **M6 Attachment / Multimodal Bridge**（在 M4/M5 后） | DSH attachment service 读字节/元数据；OpenCode MCP 返回格式与 `session.tool.success` 投影；大小/类型/安全策略 | 支持 DSH `ImageBlock`/`FileBlock` → MCP/OpenCode 无损映射或明确拒绝策略；测试 mime/size/空/超大/不可解码/附件缺失；无静默丢失/无 base64 泄漏；v1 文本路径不退化。 |
| 3. 完整 Canonical Transcript 对齐 | **核心事件可用，未完全对齐**：turn/assistant 文本、tool started/completed/failed、审批、Host Tool raw records 已投影；no-log 策略未写 DSH `tool/call`/`tool/result`；OpenCode/DSH 事件数量不等是预期。 | **M3-E2**（OpenCode 对齐）+ **M6 Canonical Event**（统一化） | 稳定事件映射矩阵、UI replay/surface 验证、DSH 原生 transcript schema、各 Driver 语义对齐 | 产出逐事件映射表（native→canonical→DSH projection），核心事件不丢失/不错序；unknown 事件入 `driver.raw`；宿主 UI replay 可用；不要求逐事件计数相等；建立回归 fixture。 |
| 4. 动态工具更新零中断 | **未实现**；v1 是受控 `disconnect`+`connect`，active turn/在途调用期间推迟到安全边界；不取消合法执行。 | **M3-E3**（热更新）；之后通用 Host Tool Bridge 能力 | OpenCode 真正支持 tools/list_changed 或连接池；跨连接请求隔离；Host Tool capability 协商 | `tools/change` 后下一模型请求看到新列表，无需断旧连接、不取消在途调用、不重复注册/重复执行；失败显式回滚；压力/并发/取消测试；若上游仍不支持，保留当前受控 reconnect 并记录。 |
| 5. 所有边缘事件完全兼容 | **未完成**：核心已覆盖；Question/form、usage/status 等多为 raw/partial，P2/P3 事件不阻塞。 | **M3-E4 / M6 Compatibility Matrix**（持续） | OpenCode 版本升级、DSH canonical schema、各 Driver 事件样本库 | 每版本产出 native 事件清单：mapped / raw / unsupported 及原因；P0/P1 清零；P2/P3 有 owner/验收；未知事件不造成状态错误或崩溃。 |

## 2. 其他已知限制 / 技术债

| ID | 严重度 | 状态/归属 | 说明与验收 |
|---|---|---|---|
| TD-AP-01 Host Tool approval timeout | P2 | 后续（M3-E / Approval 增强） | DSH ApprovalService.request 没有独立默认计时器；当前 Host Tool pre-execute ask 可由 DSH ApprovalService 的 answerer 结算、由 interrupt/cancel/dispose signal 取消，但无固定 timeout。B2.2.1 的 OpenCode permission 审批 timeout 已验证；若要具备 Host Tool 审批超时，应由 ApprovalService/上层 policy 统一提供 deadline 并验证 `approval/decided(cancelled)` 与 body 不执行。 |
| TD-SIG-01 non-cooperative tool body | P2 | Host Tool 合同约束 | 工具体必须观察 `exec.signal` 并 quiesce；若永久忽略 abort，bridge bounded wait 15s 后记录 `quiescenceTimeouts` 并显式失败/诊断，无法强杀。验收：工具合同检查/文档 + 超时诊断；不接受半回滚取消代码。 |
| TD-Q-01 OpenCode Question / form | P2 | 原 M3-B2.4，未进入最小闭环 | `form.created` 可投影为 user.question.required raw/record，但没有 DSH Question 服务完整回答回传；如产品要求交互问答，单独实现 Question Bridge（对照 Approval Bridge 的 turn 顺序、超时、取消、并发）。 |
| TD-RESUME-01 OpenCode 跨进程恢复 | P2 | 原 M3-C，未进入最小闭环 | 当前 resume/createFromData restore 对原生 OpenCode session 明确 deferred；需要 session link + DSH SessionStore + OpenCode 原生 session 恢复验证。Claude Driver 可能有原生 resume 能力，但不能假设 OpenCode 已支持。 |
| TD-MODEL-01 model binding freshness / `maxParallelToolCalls` | P2 | 后续 model/scheduling | 当前 M2 Model Resolver/Binding 路径已运行；OpenCode Host scheduler 复用 Dock config `maxParallelToolCalls`。后续需评估 per-Session/per-tool override、原生 OpenCode 工具与 Host Tool 的统一并发策略。 |
| TD-CLI-01 real DSH CLI profile script not CI | P3 | 测试基础设施 | B2.3.4 的 `experiments/m3-b2.3/run.mjs` 是 19/19 可复现实验，但依赖本机真实 DSH CLI + OpenCode 2.6.7 + Windows 路径；应把它纳入固定的 nightly/pre-release gate，并加入 Linux 路径适配/环境跳过原因，而不是用 mock 冒充真实。 |
| TD-UI-01 native settings UI | P3 | 原 M3-D / 管理台 | 管理控制台 HTTP/API 已实现；DSH 原生设置页 client slot 仍未做（M3.1），不影响 Driver 核心闭环。 |
| TD-EDGE-02 edge events | P3 | 持续 | `session.tool.progress`、usage、status 等边缘事件目前 driver.raw/partial；按 M3-E4 矩阵逐项提高。 |

## 3. 阶段归属与里程碑优先级

1. **现在 → M4 Claude Driver**：从最小可靠边界进入；五项完整能力不阻塞 M4，不在 M4 重新做 OpenCode 边缘兼容。
2. **M4 期间仅做 Claude Driver 必需能力**：若 Claude SDK 已提供 image/原生工具/审批/会话恢复，应按 M4 自己的 capability matrix 验证，不把它们与 OpenCode 的 TD 混为前置。
3. **M5 Pi Driver**：前提是 Claude Driver 有可运行最小可靠实现；保持同一 Driver 契约，尽量复用 ExternalAgentFacade/Bridge 模式。
4. **M6 统一能力**：Attachment/Multimodal、Canonical Event、Transcript、Runtime Capability、Driver Capability Matrix、生命周期/恢复。
5. **M3-E1..E4 后置增强**：按用户/产品优先级排期；每个增强独立小步提交，不回退最小可靠验收。

## 4. 关闭条件与回滚原则

- 每个 TD 项关闭必须有：契约更新、单元 + 真实集成测试、故障/边界用例、报告与 rollback；不以“看起来支持”关闭。
- 任一完整能力实现必须保持：Native 隔离、scope 隔离、唯一审批权威、无重复执行/错配、正确 turn/approval/tool 顺序、资源释放。
- 当前最小可靠 M3 的回滚点：`d9b55a3`（B2.3.3/4）→ `4a71c49`（B2.3.2 docs）→ `ae19238`（B2.3.2）→ `d1c8820`（契约修订）。回滚任一实现提交后跑全量 149 或其基线，并检查无遗留进程/端口。
