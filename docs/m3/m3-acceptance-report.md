# M3 OpenCode Driver · 最小可靠验收报告

> **结论：PASS — M3 OpenCode 最小可靠阶段完成，正式进入 M4 Claude Driver。** P0/P1 未解决项：**0**。
> 日期：2026-12-25。验证基线实现：`d9b55a3`（B2.3.3/B2.3.4）；docs/acceptance 随本报告 commit；分支 `main`；`compatLevel` 保持 **L1**；Native 仍为默认 Driver，未修改 Native 工具链。

## A. 实际完成情况

| 工作项 | 状态 | 证据 |
|---|---|---|
| B2.3.1 Host Tool Bridge 协议 Spike | **PASS（已完成）** | `11d7414`；`docs/m3/m3-b2.3.1-host-tool-bridge-spike.md`；Q1/Q6 FAIL 作为架构约束、Q8 PARTIAL 限制已接受 |
| B2.3.0 契约按实测修订 | **PASS** | `d1c8820`；`docs/m3/m3-b2.3-host-tool-bridge-contract.md` |
| B2.3.2 Discovery | **PASS** | `ae19238`；报告 `m3-b2.3.2-host-tool-discovery.md`；18 单元 + 4 真实集成，OpenCode 历史回归 22/22 |
| B2.3.3 Execution / Result | **PASS** | 报告 `m3-b2.3.3-host-tool-execution-result.md`；真实 echo/error/approval/concurrency 5/5；单元 16 |
| B2.3.4 Lifecycle & Verification | **PASS** | 报告 `m3-b2.3.4-host-tool-lifecycle.md`；timeout/interrupt/cancel/dispose/HTTP drop/approval cancel 真实 6/6；CLI profile 19/19 |
| M3 最小可靠验收 | **PASS（本文）** | 见下方验收矩阵 |
| 五项完整能力 | **PARTIAL / 保留后续** | 见 `m3-technical-debt.md`；均不阻塞 M4 |
| M4 Claude Driver 启动准备 | **PASS（计划落盘，无生产骨架）** | `docs/m4/m4-claude-driver-implementation-plan.md`；入口 `docs/m4/README.md` |

已完成的核心闭环：独立私有 OpenCode 2.6.7 Runtime；send/steer/interrupt/cancel；Approval allow/reject/timeout；Host Tool Discovery + 执行 + 结果；并发/exclusive barrier；工具超时/取消；Native 隔离；资源释放；核心 Canonical 事件与 Host Tool 诊断；真实 DSH CLI Profile。

## B. 最小可靠验收矩阵

| 门槛 | 状态 | 依据 |
|---|---|---|
| 核心对话闭环 | **PASS** | 真实 DSH CLI Profile 19/19（含 Native 正常、OpenCode Host Tool 两个 turn）；B1/B1.1/B2.1 既有真实 OpenCode 测试；全量回归 |
| Send / Steer / Interrupt / Cancel | **PASS** | B2.1 自动化+真实 profile 10/10；B2.3.4 Host Tool in-flight interrupt/cancel；全量回归 |
| Approval 完整闭环 | **PASS** | B2.2.1 自动化 12/12 场景 + CLI profile 12/12；B2.3.3 Host Tool allow/reject；B2.3.4 approval pending cancel；唯一 DSH ApprovalService、无双重审批 |
| Host Tool 发现、执行、结果返回 | **PASS** | B2.3.2 真实 discovery 4/4；B2.3.3 真实 execution 5/5；CLI profile 19/19；text-only 边界显式 |
| 工具超时和取消 | **PASS** | B2.3.4 真实 DSH timeoutMs→TOOL_TIMEOUT、interrupt/cancel/dispose signal+quiesce、HTTP close、notifications/cancelled 单元；B2.3.1 Q4/Q5 超时/取消实测 |
| Native 隔离 | **PASS** | 全量 Native 回归；B2.3.2 真实双 Runtime 隔离/dispose 不互相影响；CLI profile `native-unaffected`；无全局工具表/执行 hook 修改 |
| 资源释放 | **PASS** | B2.3.2 真实 dispose 移除 MCP 注册/端口关闭；B2.3.4 真实 in-flight dispose abort+drain、`activeSessionsAfterDispose=0`、state disposed |
| Canonical Transcript 核心事件 | **PASS** | 真实 Host Tool `tool.started/completed/failed` 有正确 `dsh_*` name；tool failure 不伪装成功；approval/ask/decision 顺序；turn/end 不早于 Host Tool 结算；raw host-tool records 落盘；完整逐事件对齐见 TD |
| P0/P1 缺陷清零 | **PASS（当前范围）** | 无已知 P0/P1 未解决；见 §C |
| 真实 OpenCode Runtime 验证 | **PASS** | 所有新增真实集成使用真实 OpenCode 2.6.7 进程 + 真实 DSH 0.3.0-rc.5 服务；B2.3.4 另有真实 DSH CLI Profile 19/19 |
| 相关历史回归 | **PASS** | 全量 `node --test` 149/149；0 fail/skip/cancelled |

## C. 测试汇总结论

- **全量自动化：149 tests / 149 pass / 0 fail / 0 skipped / 0 cancelled**，`node --test` exit 0（2026-12-25，约 39.6s）。
- **真实 DSH CLI Profile：19/19 PASS**，`experiments/m3-b2.3/run.mjs`（真实 `DeepSeek Harness.exe` CLI + 真实 OpenCode v2.6.7 + 本地 Anthropic-compatible mock；隔离临时 DSH_HOME/profile）。
- 真实集成（DSH 0.3.0-rc.5 Host + 真实 OpenCode 2.6.7）：B2.3.2 Discovery 4/4、B2.3.3 Execution/Result 5/5、B2.3.4 Lifecycle 6/6；另有 B2.1/B2.2.1 历史真实集成保持通过。
- 单元/并发/故障注入重点：scheduler 5/5；result 5/5；bridge execution 6/6；MCP server 8/8（含取消/HTTP abort/session abort/duplicate id）；B2.3.4 真实 timeout/interrupt/cancel/dispose/HTTP drop/approval cancel 6/6。
- **未执行/未覆盖（不得当作通过）**：
  - 真实付费 LLM/Claude 云调用未用于本轮 B2.3 闭环（模型用本地 Anthropic-compatible mock，但 OpenCode、DSH、CLI Profile 进程均为真实）；真实 DeepSeek API 早前 M3-A/B1.1 已验证，但不作为本轮新增断言的替代。
  - Host Tool 的 DSH ApprovalService pending 没有独立定时器；只验证了 answer/reject/signal cancel，**未验证 Host Tool approval timer timeout**（原 B2.2.1 OpenCode permission timeout 已验证）。
  - Image/File 无传递（明确 text-only 失败/占位）；完整 Canonical 逐事件对齐/UI replay 未做；dynamic zero-interruption 热更新未做；Question Bridge、M3-C OpenCode 跨进程 resume、原生设置页未做。
  - 极端非协作工具 body 永久忽略 signal：bounded wait + timeout 诊断，不等同强制终止。

## D. 技术债

五项完整能力全部保留在正式路线 `m3-technical-debt.md`：原生 callId 关联（M3-E1）、Image/File（M6）、完整 Canonical Transcript（M3-E2+M6）、动态工具更新零中断（M3-E3）、边缘事件（M3-E4/M6）。另记录 approval timeout、non-cooperative quiescence、Question Bridge、OpenCode 跨进程恢复、CLI 自动化、settings UI 等 P2/P3。**五项不阻塞 M4**。

## E. M3 验收结论

- **M3 是否达到最小可靠标准？YES。** 真实 OpenCode Runtime + DSH 0.3.0-rc.5 的核心闭环、隔离、审批、Host Tool、取消/超时、资源和历史回归均有真实/自动化证据。
- **P0/P1：无未解决项。** P2/P3 已登记，有归属/依赖/验收标准。
- **是否允许进入 M4？YES。M3 OpenCode 最小可靠阶段完成，下一阶段正式进入 M4 Claude Driver。**
- 边界声明：这不是“OpenCode 完整兼容完成”，而是**最小可靠替换循环完成**；正式 Roadmap 保留完整能力增强，不会因进入 M4 而删除。

## F. M4 Claude Driver 入口

- 入口文档：[`docs/m4/README.md`](../m4/README.md)；实施计划：[`docs/m4/m4-claude-driver-implementation-plan.md`](../m4/m4-claude-driver-implementation-plan.md)。
- 建议首先改：`src/drivers/claude/`（新增 SDK session + driver）、`src/plugin.mjs`（注册 claude Driver）、`src/management/runtime-registry.mjs` 已有 `claude-code` descriptor（复核）。
- 实施顺序：fake SDK contract 测试 → Driver 骨架/ExternalAgentFacade → send/output/interrupt/dispose → approval → DSH tools via SDK tools → resume/model/images → 真实 CLI/回归。
- 首批测试：capabilities/manifest/L1 routing；fake SDK 的 send → canonical 文本/工具事件；interrupt/cancel/dispose 单飞与 pending permission；approval allow/reject/cancel；tool bridge；native isolation；真实 Claude CLI smoke。
- 已知风险：现有 `relay-dsh-plugin-claude` 是旧 DSH 0.1.x 的 LLM adapter 插件，**不能直接当 Driver 用**；SDK 未安装；需按 DSH 0.3.0-rc.5 契约适配。
- 第一项可执行任务：按计划新增 fake Claude SDK + `ClaudeDriver` 骨架与 L1 contract test，不先改 M1/M2 稳定契约。

## G. 回滚与基线

- 最小可靠验收实现基线：`d9b55a3`。之前：`4a71c49`（B2.3.2 report）、`ae19238`（B2.3.2）、`d1c8820`（contract）。回滚 `d9b55a3` 回到无 Host Execution；之后可按序回滚。
- 无 schema/持久化格式变更；MCP 注册为内存临时资源，dispose 删除。
- 回滚后期望基线：至少恢复 B2.3.2 的 119 tests（或当前历史相应基线），并确认无遗留 DSH/OpenCode 进程、127.0.0.1 listener。未执行 git reset/clean 等破坏性操作。
- 本轮 commit 未自动 push；最终交付前检查远端/协作状态后再决定。
