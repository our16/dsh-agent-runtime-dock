# OpenCode `callIdCorrelation` 评估（O9，Phase 0）

> 状态：**GO（限定范围）** — 2026-12-26；本地 mock LLM + 真实嵌入式 `@opencode/sdk@2.6.7` + 真实本地 stdio MCP server，11/11 检查通过。
> 脚本：[o9-callid-spike.mjs](../../../dsh-agent-runtime-dock/experiments/1.4/o9-callid-spike.mjs)；MCP probe：[o9-mcp-server.mjs](../../../dsh-agent-runtime-dock/experiments/1.4/o9-mcp-server.mjs)；原始结果：[o9-callid-spike.json](../../../dsh-agent-runtime-dock/experiments/1.4/results/o9-callid-spike.json)。
> 隔离：仅 `127.0.0.1` mock LLM 与本地 stdio MCP 子进程；未调用真实 Provider，未访问生产 DSH 数据。

## 1. 结论

**OpenCode 2.6.7 原生工具调用链路上的 callId 关联可靠；MCP Host Tool 仍不可可靠关联（与 M3-B2.3.1 Q1 一致）。** 因此：

- **可以**在“原生工具/原生审批”范围内声明 `permissions.callIdCorrelation: true`，沿用 Claude L2 的已接受口径（`docs/m4/m4-l2-host-tool-acceptance-report.md:22,104`：`callIdCorrelation: true` 仅指 native approval 的 `toolUseID → approval.callId`；Host Tool 的 `dshCallId` 独立生成，不宣称关联）。在 OpenCode 现有能力下，`tools.hostBridge='full'`、`permissions.approval/userQuestions/policyMapping=true`，一旦 `callIdCorrelation=true`，`deriveCompatLevel()` 将推导为 **L2**（`src/protocol.mjs:385-393`）。
- **不得**把 Host Tool（MCP `tools/call`）宣称为可关联：MCP payload 没有 native call id，`ocCallId:null / ocCallIdBinding:'unavailable'`、独立 `dshCallId` 与禁止 FIFO/name 配对的现状必须保留，并在能力声明/文档中显式注明该限制。
- 本次为 Phase 0 Spike，**未修改** `capabilities.mjs`、`approval-bridge.mjs`、`event-adapter.mjs`、`host-tool-bridge.mjs` 或测试（不在 task-4 写入边界）；以下为实现与验收建议。

## 2. 原生工具链路证据（真实 SDK mock 路径）

Mock LLM 在 OpenAI-compatible chat 响应中返回 `tool_calls[].id = call_o9_native_1` / `call_o9_native_2`（name=`shell`）；第一调用审批 `once`（执行成功），第二调用审批 `reject`（执行失败）。采集到的 OpenCode 事件：

| 事件 | 关键字段 | 值 |
|---|---|---|
| `session.tool.input.started` | `{ id, name, assistantMessageID }` | `id:'call_o9_native_1', name:'shell', assistantMessageID:'msg_2b275d50d001G2DFZCbnCg5Lr6'`；第二调用对应 `call_o9_native_2` / `msg_2b275d600001gtRedsj7Gbe1OO` |
| `session.tool.called` | `{ id, input, executed, assistantMessageID }` | `id:'call_o9_native_1'`、`id:'call_o9_native_2'`（与 provider tool_call id 完全一致） |
| `session.tool.success` | `{ id, content, executed, assistantMessageID }` | `id:'call_o9_native_1'` |
| `session.tool.failed` | `{ id, error, executed, assistantMessageID }` | `id:'call_o9_native_2'`, `error:{type:'aborted', message:'The user declined this tool call'}` |
| `permission.asked` | `{ id(per_*), action, resources, source:{type:'tool', messageID, id}, metadata? }` | 第一次 `source:{type:'tool', messageID:'msg_2b275d50d001G2DFZCbnCg5Lr6', id:'call_o9_native_1'}`；第二次 `source.id:'call_o9_native_2'`，`messageID` 对应第二个 assistant message |

- `assistantMessageID` 与 `permission.asked.source.messageID`、以及 `message.list` 中 assistant message/part 的 message id 一致；`message.list` 序列化文本包含两个 call id。
- 即：**同一原生长 `id` 贯穿 input.started → tool.called → tool.success/failed；permission.asked.source.id 是同一 id；source.messageID/assistantMessageID 指向所属 assistant message。** 没有发现需要合成或推断的字段。
- 现有映射已基本正确使用它：
  - `event-adapter.mjs:106` `callId = data.id`；`tool.started/completed/failed` 的 `callId` 与 DSH `tool/call`、`tool/result`、`assistant/message` 的 `tool-call.id` 均来自该值（`event-adapter.mjs:419,469,488`）；
  - `approval-bridge.mjs:94` `callId: raw.source?.id`，并由 `:110` 传给 DSH `approval.request` → DSH `approval/asked.callId` 与原生 tool call id 一致；`requestId` 仍是独立 Permission ID `per_*`，用于回复路由，不冒充 callId。

## 3. MCP Host Tool 链路证据（限制仍在）

Mock LLM 调用本地 stdio MCP 工具（server `o9probe`，tool `echo_probe`，模型可见名 `o9probe_echo_probe`，call id `call_o9_mcp_1`）。

OpenCode 事件侧：
- `session.tool.input.started`: `{ id:'call_o9_mcp_1', name:'o9probe_echo_probe', assistantMessageID:'msg_2b275de43001MAnWZYw5NWOwAN' }`
- `session.tool.called` / `session.tool.success`: `id:'call_o9_mcp_1'`
- `permission.asked`: `{ action:'o9probe_echo_probe', metadata:{input:{text:'O9_MCP_HELLO'}}, source:{type:'tool', messageID:'msg_2b275de43001MAnWZYw5NWOwAN', id:'call_o9_mcp_1'} }`

但 MCP server 实际收到的 `tools/call`：
```json
{ "method": "tools/call", "params": { "_meta": { "progressToken": 2, "ai.opencode/sessionID": "ses_d4d8..." }, "name": "echo_probe", "arguments": { "text": "O9_MCP_HELLO" } } }
```
- 只有 raw tool `name`、`arguments`、`_meta.progressToken`、`_meta.ai.opencode/sessionID`；**没有 `call_o9_mcp_1`**（log 全文 376 bytes 不含该字符串）。JSON-RPC 请求 id（`extra.requestId=2`）是 MCP client 自增 id，与原生 call id 不同。
- 源码也证实：`@opencode/core` 的 MCP `callTool` 只传 `{name, args, sessionID}`（`.../core/dist/chunks/identity-a0sn0hnz.js:109`、`.../core/dist/mcp/client.js:689-695`）；`invocation2` 的 `source:{type:'tool', messageID:context.messageID, id:context.id}` 仅经 SSE/permission 事件暴露，不进入 MCP 请求。
- 因此 Host Tool 的 `ocCallId` 仍无协议级可靠来源；按既有设计禁止用 name/FIFO/顺序配对。`host-tool-bridge.mjs:403-417` 的 `ocCallId:null` / `ocCallIdBinding:'unavailable'` 与独立 `dshCallId` 保持不变。

## 4. 提升 L2 的最小实施建议（由 capabilities/测试 owner 执行）

1. `src/drivers/opencode/capabilities.mjs`：将 `permissions.callIdCorrelation` 改为 `true`，并在注释/文档明确：**仅指原生工具调用/原生审批（OpenCode `data.id` / `permission.asked.source.id` → DSH tool/call、assistant tool-call block、approval/asked.callId）；不包含 MCP Host Tool 的 `dshCallId` ↔ 原生 call id 关联**。`compatLevel` 由 `deriveCompatLevel` 自动变为 L2。
2. 文档同步：`docs/protocol/agent-driver-interface.md` 能力矩阵把 OpenCode 从 L1/`false` 更新为 L2（或按发布阶段标注）、注明 Host Tool 限制；`docs/10-standard-agent-driver-interface.md` 如有能力说明一并同步。
3. 回归测试（建议加入 `test/drivers/opencode-approval.test.mjs` 或新文件）：
   - 原生工具：断言 DSH `tool/call.callId`、`tool/result.message.toolCallId`、assistant message `tool-call.id`、`approval/asked.callId` 全部等于 mock provider tool_call id（现有测试 `B2.2.1-C` 仅断言 `source.id` 被用作 approval callId，可补全与 tool/call 的一致性）；
   - 原生工具失败（拒绝/abort）：断言 `tool.failed`/`tool/result isError` 与 `approval/decided` 使用同一 callId；
   - Host Tool：继续断言 `ocCallId === null`、`ocCallIdBinding === 'unavailable'`、`dshCallId` 独立、不按 name/FIFO 配对（已有 `opencode-host-tool-execution.test.mjs:111-112`）；
   - 能力：断言 `openCodeCapabilities().permissions.callIdCorrelation === true` 且 `deriveCompatLevel(openCodeManifest(...).capabilities) === 'L2'`；更新协议/验收文档中 L1 旧描述。
4. 不修改 `approval-bridge.mjs:94` 的逻辑（已正确），不把 `per_*` 当 callId，不改 `event-adapter.mjs` 的 `data.id` 映射；`host-tool-bridge.mjs` 的 `ocCallId:null` 保持不变。

## 5. 复现

```powershell
$node = 'C:\Users\mongezheng\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
Set-Location D:\project\dsh-agent-loop\dsh-agent-runtime-dock
& $node experiments/1.4/o9-callid-spike.mjs
```

输出 11 项 `PASS` 与 `SUMMARY {"ok":true,"passed":11,"total":11,...}`，并刷新 `experiments/1.4/results/o9-callid-spike.json`。

## 6. 边界与未验证项

- Spike 使用 OpenAI-compatible chat 路径（tool_calls id）；M3-B2.3.1 已在 Anthropic 路径验证 `toolu_*` id 同样贯穿 `input.started`/`called`/`permission.asked.source.id`。未额外重跑 Anthropic 路径。
- 未在完整 DSH Host + 生产 Driver 上重跑本次原生工具断言；现有 `opencode-approval.test.mjs` 已在真实 DSH Host 上验证 `approval/asked.callId === raw.source.id`。建议第 4 节回归测试补齐 tool/call ↔ approval ↔ assistant block 一致性。
- 仅验证单会话顺序调用（一成功一失败）；并行工具调用下 id 仍是每调用独立字段，不依赖顺序，但 `tools.parallelCalls:false` 声明不变。
- Host Tool 限制见第 3 节，与本报告结论不冲突；如未来 OpenCode MCP 协议在 `tools/call` 中携带原生 call id，再单独评估升级。
