# M3 · External Agent Driver（最小可靠阶段完成 · 增强项后置）

> 阶段目标：以 OpenCode 为首个完整外部 Driver，验证“外部 Runtime 接管 DSH Agent Loop”的端到端闭环；M3-B 起才实现 Driver 本体。

## 已完成

- **M3-A OpenCode Runtime 实机验证（2026-12-24）**：**PASS 59/59**
  - OpenCode CLI **v2.6.7** 在独立临时 DSH Profile 中，经 M2 Model Resolver / OpenCode Adapter / Runtime Launcher 使用真实 DSH `deepseek-official/deepseek-flash` 配置 + 真实 `DEEPSEEK_API_KEY` 完成真实模型请求与流式 JSON 输出（`M3A_OK`）；
  - 本地 Anthropic-compatible mock 验证 endpoint 路由（`POST /anthropic/messages`）、`x-api-key` 凭证注入、模型 ID、流式响应；
  - `OPENCODE_CONFIG` / `OPENCODE_CONFIG_CONTENT` 读取与 `OPENCODE_CONFIG_DIR` / `OPENCODE_DB` / `XDG_*` 隔离验证；
  - 异常退出、超时、主动销毁清理全部通过；无密钥进入配置/日志/输出；
  - 修复 M2 代码：Launcher 默认 `stdin:'ignore'`（OpenCode 2.6.7 在打开 stdin pipe 时挂起）、DeepSeek 默认 endpoint fallback、OpenCode Adapter 隔离环境与版本门控（`verified:true`, `testedVersions:['2.6.7']`）。
- 详细报告：[`m3-a-opencode-runtime-verification.md`](./m3-a-opencode-runtime-verification.md)
- 日志：`dsh-agent-runtime-dock/experiments/m3-a/logs/`；完整测试：`experiments/logs/m3-full-tests.log`（73/73）
- **M3-B0 OpenCode Runtime 接口选型与控制能力 Spike（2026-12-24）**：**PASS 38/38**
  - 实机验证 `opencode serve` v2 API（OpenAPI 214 operations、Basic 认证、`GET /api/event` SSE 结构化事件）、`@opencode/client`/`@opencode/sdk` 与 Server API 的关系、`opencode acp` v1 JSON-RPC；
  - 全部能力通过：原生 Session 创建/跨进程重启恢复、结构化事件与流式增量、原生工具事件、中断、运行中 steer 追加输入、外部工具（本地 MCP HTTP + client-mcp token）、权限审批、提问表单、Runtime 独立销毁、独立 DB/配置/缓存、多 Session 并发隔离；
  - **决策**：主接入 `opencode serve` v2 API + SSE；ACP 备选；`@opencode/sdk` 嵌入模式不用于第一版；CLI `run --format json` 仅作兼容后备；Runtime 粒度选**方案 A：每 DSH Session 一个私有 OpenCode Runtime**；
  - 详细报告：[`m3-b0-opencode-runtime-api-spike.md`](./m3-b0-opencode-runtime-api-spike.md)；日志：`dsh-agent-runtime-dock/experiments/m3-b0/logs/m3b0-report.{txt,json}`。
- **M3-B1 External Agent Facade + OpenCode Driver（2026-12-24）**：**完成**
  - 五个模块：`external-agent-facade`、`opencode-driver`、`opencode-api-client`、`opencode-event-stream`、`opencode-event-adapter`；Native Driver 仍为默认，OpenCode 通过 Session Driver 显式绑定；
  - 真实 DSH 0.3.0-rc.5 Host + 真实 OpenCode 2.6.7 验证：创建 Agent、私有 serve、M2 Model Binding 下发、SSE 流式事件、DSH 原生日志投影、状态收敛、独立销毁、双 Session 隔离、失败/断连/启动失败清理；官方 DSH AgentLoop 不发起第二次模型请求；
  - 真实 DSH CLI Profile 端到端 **12/12**；完整自动化测试 **79/79**；M1/M2/M3-A/M3-B0 回归全部通过；
  - 详细报告：[`m3-b1-external-agent-facade-opencode-driver.md`](./m3-b1-external-agent-facade-opencode-driver.md)；日志：`experiments/m3-b1/logs/m3b1-report.{txt,json}`。
- **M3-B1.1 OpenCode Driver 稳定性验证与问题修复（2026-12-24）**：**COMPLETE**
  - 真实 DeepSeek 连续 20 轮（15/15）、双 Session 并发/独立销毁/5 次生命周期（12/12）、真实进程级 F01–F10 故障注入与资源安全检查（16/16）、全量历史回归全绿；
  - 复现并最小修复：并发 dispose 重复清理、超时后原生会话仍运行、销毁中断可能被记为 completed；
  - 详细报告：[`m3-b1.1-stability-report.md`](./m3-b1.1-stability-report.md)；日志：`experiments/m3-b1.1/logs/`。
- **M3-B2.0 Control / Input Bridge 契约审查（2026-12-24）**：**设计完成，待确认后实施**
  - 基于 DSH 0.3.0-rc.5 源码与 OpenCode v2.6.7 OpenAPI 明确 send/steer/interrupt/cancel 语义、Pending Interaction Manager、状态转换与 Canonical Event 增补建议；未修改生产代码；
  - 设计文档：[`m3-b2-control-input-contract.md`](./m3-b2-control-input-contract.md)。
- **M3-B2.1 Input + Interrupt Bridge（2026-12-24）**：**完成**
  - 实现 send/steer/inject/interrupt/cancel、单飞中断、状态对账、`input.steered` 与 `execution.interrupted`；能力声明开启 `lifecycle.{interrupt,steer,followupQueue}`；
  - 86/86 自动化测试、真实 DSH CLI Profile 10/10、M3-B1.1 故障注入 16/16、全量历史回归全绿；
  - 报告：[`m3-b2.1-input-interrupt-bridge.md`](./m3-b2.1-input-interrupt-bridge.md)；实验：`experiments/m3-b2.1/`。
- **M3-B2.2.0 Approval Bridge 契约审查（2026-12-24）**：**已通过（用户确认）**
  - 基于 DSH `ApprovalService` 与 OpenCode `permission.*` 明确三 ID 分离、审批状态机、turn 内调用、并发/幂等、cancel/interrupt/dispose 交互与故障注入矩阵；未修改生产代码；
  - 设计文档：[`m3-b2.2-approval-bridge-contract.md`](./m3-b2.2-approval-bridge-contract.md)。
- **M3-B2.2.1 Approval Bridge 实现（2026-12-25）**：**完成**
  - DSH `ApprovalService` 为唯一审批权威；实现 `permission.asked → approval.request → permission.reply → permission.replied` 全链路、Pending Interaction Manager、三 ID 分离、超时/断连/取消/销毁结算；**绝不产生 `always`**、不写 `approval/asked|decided`；compatLevel 保持 **L1**；
  - 自动化测试 **97 pass / 0 fail**（含 11 项 Approval 测试）；真实 DSH CLI Profile **12/12**；B2.1 真实 Profile 10/10；B1.1 故障注入 16/16；全量历史回归全绿；
  - 报告：[`m3-b2.2.1-approval-bridge.md`](./m3-b2.2.1-approval-bridge.md)；实验：`experiments/m3-b2.2/`。
- **M3-B2.3.0 Host Tool Bridge 契约审查（2026-12-25）**：**已通过（用户确认）**
  - 基于 DSH `dsh-tools`（`register/getAll/execute`、`tools/pre-execute→approval→execute→post-execute→result`、`isConcurrencySafe`、`timeoutMs`）与 OpenCode v2.6.7 MCP（`PUT/GET /api/experimental/mcp/dsh`、`dsh_<toolName>`）明确 Host Tool Bridge 的发现/执行/结果/审批/取消/并发/身份边界与 H01–H16 测试矩阵；未修改生产代码；
  - 设计文档：[`m3-b2.3-host-tool-bridge-contract.md`](./m3-b2.3-host-tool-bridge-contract.md)。
- **M3-B2.3.1 Host Tool Bridge 协议 Spike（2026-12-25）**：**完成**（Q1/Q6 FAIL 已记录，Q8 PARTIAL）
  - 真实 OpenCode 2.6.7 + 真实 DSH 0.3.0-rc.5 + 本地 MCP：验证 ocCallId（无可靠关联）、MCP permission（默认无 ask / wildcard ask 进入 B2.2.1）、ctx.tools scope、MCP cancel/timeout 通知、tools/list_changed（不生效，需 reconnect）、ToolBatchInput.log、image ContentBlock；
  - 关键修正：OpenCode 自动给 MCP 工具加 server 名前缀（MCP 暴露原 toolName → 模型 `dsh_<name>`）；`tools/list_changed` 不生效，`disconnect`+`connect` 可刷新；
  - 报告：[`m3-b2.3.1-host-tool-bridge-spike.md`](./m3-b2.3.1-host-tool-bridge-spike.md)；实验：`experiments/m3-b2.3.1/`；
  - 未修改生产代码，未进入 B2.3.2，`compatLevel` 保持 L1。
- **M3-B2.3.2 Host Tool Bridge Discovery（2026-12-25）**：**完成**
  - 每私有 OpenCode Runtime 独立 `127.0.0.1:0` HTTP MCP Server + bearer token；仅 `ctx.tools.getAll(facade)` 原始 toolName 快照（OpenCode 自动加 `dsh_` 前缀）；`codemode:false` 让模型直接看到 `dsh_<rawName>`；
  - 不可变 snapshotVersion + connectionGeneration + MCP session 固定绑定；`tools/change` → debounce → 安全边界 `disconnect`+`connect`（失败 PUT fallback）；active turn/在途 Host Tool 禁止重连，turn end flush；
  - 探针证明 OpenCode `disconnect` 会立即杀在途 `tools/call`（Connection closed，无 cancelled 通知），因此重连必须推迟；`tools/call` 本阶段明确 `-32601`，不执行 DSH；
  - 新增 18 项单元 + 4 项真实 DSH+OpenCode 集成测试；现有 OpenCode 回归 22/22；`compatLevel` 保持 L1；
  - 报告：[`m3-b2.3.2-host-tool-discovery.md`](./m3-b2.3.2-host-tool-discovery.md)；实现提交 `ae19238`。
- **M3-B2.3.3 Host Tool Bridge Execution / Result（2026-12-25）**：**完成**
  - MCP `tools/call` → 仅 `ctx.tools.execute({agent:facade, signal, maxParallelToolCalls:1})`（no-log，不直接 execute）；text-only 结果映射、DSH error name/code/message、`image`/`file` 显式失败占位；独立 `interactionId`/`dshCallId`/`mcpRequestId`，`ocCallId:null/unavailable`（无伪关联）；
  - per-Runtime scheduler：`isConcurrencySafe(args)===true` 受控并行（`maxParallelToolCalls`），unsafe exclusive barrier；真实 OpenCode 同 turn 3 工具调用验证 safe overlap/unsafe 顺序；
  - OpenCode host namespace `dsh_*` wildcard permission 由 ApprovalBridge 做到 transport-level once，不产生第二份 approval；DSH pre-execute ask 是唯一审批；toolName 从 `input.started` 缓存修正 canonical，driver.raw 无 id 不再丢失；
  - 报告：[`m3-b2.3.3-host-tool-execution-result.md`](./m3-b2.3.3-host-tool-execution-result.md)；提交 `d9b55a3`（与 B2.3.4 同一实现 commit）。
- **M3-B2.3.4 Host Tool Lifecycle & Verification（2026-12-25）**：**完成**
  - `notifications/cancelled` 按 session+requestId 精确 abort；HTTP close/req abort 同一 signal；DELETE/abortAll/dispose；重复 in-flight id -32600；
  - interrupt/cancel/dispose abort Host Tool signal、等待 body/审批结算，stream 在 turn-completing 事件投影前 settle Host Tools；turn/end 不早于工具；真实 timeout/interrupt/cancel/dispose/HTTP drop/approval-pending cancel 6/6；
  - 真实 DSH CLI Profile 19/19（Host echo + result + canonical name + no-log + dynamic reconnect + native unaffected + dispose）；全量 149/149；
  - 报告：[`m3-b2.3.4-host-tool-lifecycle.md`](./m3-b2.3.4-host-tool-lifecycle.md)；实验 `experiments/m3-b2.3/`。
- **M3 OpenCode Driver 最小可靠验收（2026-12-25）**：**PASS — 下一阶段 M4 Claude Driver**
  - 核心闭环/审批/工具/超时取消/Native 隔离/资源释放/Canonical 核心事件全部通过；P0/P1 未解决项 0；五项完整能力与 P2/P3 保留于 [`m3-technical-debt.md`](./m3-technical-debt.md)；
  - 验收报告：[`m3-acceptance-report.md`](./m3-acceptance-report.md)；`compatLevel` 保持 L1；真实 DSH CLI Profile 19/19；全量 149/149；
  - 不是“OpenCode 完整兼容完成”：Question Bridge、跨进程恢复、完整 callId/image/transcript/零中断热更新/边缘事件等为后置增强，不阻塞 M4。

## 未开始 / 后置能力 / 下一步

| 阶段 | 内容 | 状态 |
|---|---|---|
| M3-A | OpenCode Runtime 实机验证（CLI + 模型 handoff） | **已完成（59/59）** |
| M3-B0 | OpenCode Runtime API 选型与控制能力 Spike | **已完成（38/38）**；主方案 Server API + SSE，粒度 A；详见 [`m3-b0-opencode-runtime-api-spike.md`](./m3-b0-opencode-runtime-api-spike.md) |
| M3-B1 | External Agent Facade + OpenCode Driver | **已完成**；详见 [`m3-b1-external-agent-facade-opencode-driver.md`](./m3-b1-external-agent-facade-opencode-driver.md) |
| M3-B1.1 | OpenCode Driver 稳定性验证与问题修复 | **COMPLETE**；详见 [`m3-b1.1-stability-report.md`](./m3-b1.1-stability-report.md) |
| M3-B2.0 | Control / Input Bridge 契约审查 | **设计完成，待确认**；详见 [`m3-b2-control-input-contract.md`](./m3-b2-control-input-contract.md) |
| M3-B2.1 | Input + Interrupt Bridge | **已完成**；详见 [`m3-b2.1-input-interrupt-bridge.md`](./m3-b2.1-input-interrupt-bridge.md) |
| M3-B2.2.0 | Approval Bridge 契约审查 | **已通过**；详见 [`m3-b2.2-approval-bridge-contract.md`](./m3-b2.2-approval-bridge-contract.md) |
| M3-B2.2.1 | Approval Bridge 实现与验证 | **已完成**；详见 [`m3-b2.2.1-approval-bridge.md`](./m3-b2.2.1-approval-bridge.md) |
| M3-B2.3.0 | Host Tool Bridge 契约审查 | **已通过**；详见 [`m3-b2.3-host-tool-bridge-contract.md`](./m3-b2.3-host-tool-bridge-contract.md) |
| M3-B2.3.1 | Host Tool Bridge 协议 Spike | **已完成**；详见 [`m3-b2.3.1-host-tool-bridge-spike.md`](./m3-b2.3.1-host-tool-bridge-spike.md) |
| M3-B2.3.2 | Host Tool Bridge Discovery | **已完成**；详见 [`m3-b2.3.2-host-tool-discovery.md`](./m3-b2.3.2-host-tool-discovery.md) |
| M3-B2.3.3 | Host Tool Bridge Execution/Result | **已完成**；详见 [`m3-b2.3.3-host-tool-execution-result.md`](./m3-b2.3.3-host-tool-execution-result.md) |
| M3-B2.3.4 | Host Tool Bridge Lifecycle & Verification | **已完成**；详见 [`m3-b2.3.4-host-tool-lifecycle.md`](./m3-b2.3.4-host-tool-lifecycle.md) |
| M3 最小可靠验收 | OpenCode minimal reliable driver loop | **PASS**；详见 [`m3-acceptance-report.md`](./m3-acceptance-report.md)；**正式进入 M4** |
| M3-B2.4 | Question Bridge / 集成稳定性 | **后置 P2（不阻塞 M4）**；见 [`m3-technical-debt.md`](./m3-technical-debt.md) |
| M3-C | Session 持久化与跨进程恢复 | **后置 P2（不阻塞 M4）**；OpenCode resume 仍 deferred；见技术债 |
| M3-E1..E4 / M6 | callId / image-file / full transcript / zero-interruption hot update / edge events / attachment | **后置完整能力**；见 [`m3-technical-debt.md`](./m3-technical-debt.md) |
| M4 | Claude Driver | **下一阶段（启动准备完成）**；见 [`../m4/README.md`](../m4/README.md) |
| M5 / M6 | Pi Driver / 统一能力 | 未开始（M4 最小可靠后推进 M5；M6 统一能力） |

## M3 工程约束（沿用）

1. 所有测试使用独立临时 `DSH_HOME` / Profile，不触碰生产 `desktop`；
2. DSH 升级重跑兼容金丝雀 + 全部门禁；
3. 不支持的 Driver 能力明确声明，不静默降级；
4. 同一 Session 的 Runtime 绑定不能自动覆盖；
5. 凭证只在启动阶段按需解析，不落盘/不进日志/不进 argv；
6. 外部 Runtime 崩溃不得拖垮 DSH（Driver 进程/异常边界）；
7. 统一记录 Driver、Session、Turn、Step 与原生事件关联；
8. 卸载 Dock/Driver 后 Native Factory 可恢复。

> 完整 M3 路线与验收见 `docs/m2/m3-roadmap.md`；M3-A 报告为当前最新实机依据。
> 完整 M3 路线与验收见 `docs/m2/m3-roadmap.md`；M3-A 与 M3-B0 报告为当前最新实机依据。