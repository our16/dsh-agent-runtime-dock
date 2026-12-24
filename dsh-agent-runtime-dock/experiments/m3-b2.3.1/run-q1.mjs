import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSpikeLlm, createSpikeHost, createSpikeSession, createSpikeMcpServer, registerMcpWithOpenCode, hostTool, writeLog, sleep } from './spike-lib.mjs'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGS = path.join(HERE, 'logs')

const llm = await createSpikeLlm(({ allText, toolResultCount }) => {
  if (allText.includes('SPIKE_CALL_PING')) {
    if (toolResultCount === 0) return { deltas: [], tools: [{ id: 'toolu_spike_q1', name: 'dsh_spike_ping', input: { text: 'hello-host' } }] }
    return { deltas: ['SPIKE_Q1_DONE'], tools: [] }
  }
  return { deltas: ['SPIKE_PLAIN_OK'], tools: [] }
})
const { host, dock } = await createSpikeHost(llm.url)
let handle
let mcp
let unreg
try {
  const t = hostTool('spike_ping', { execute: async (args) => ({ ok: true, echo: args.text }) })
  unreg = host.ctx.tools.register(t.tool)
  const exposed = host.ctx.tools.getAll().map((x) => x.name)
  const mcpCalls = []
  mcp = await createSpikeMcpServer({
    tools: [{ name: 'spike_ping', description: 'spike ping', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false } }],
    onCall: async (msg) => {
      mcpCalls.push(msg)
      return { content: [{ type: 'text', text: 'MCP_PONG:' + (msg.params?.arguments?.text ?? '') }], isError: false }
    },
  })
  handle = await createSpikeSession(host, dock, 'spike-q1')
  const reg = await registerMcpWithOpenCode(handle, mcp.url)
  console.log('MCP REG', JSON.stringify(reg))
  handle.agent.followup(host.userMessage('SPIKE_CALL_PING please call dsh_spike_ping with text hello-host'))
  await handle.agent.whenIdle()
  const ctx = handle.runtime.ctx
  const sse = ctx.stream.events
  const interesting = sse.filter((e) => /tool/.test(e.type))
  const called = interesting.filter((e) => e.type === 'session.tool.called')
  const success = interesting.filter((e) => e.type === 'session.tool.success')
  const inputEnded = interesting.filter((e) => e.type === 'session.tool.input.ended')
  const evidence = {
    exposedDshTools: exposed,
    llmRequests: llm.requests,
    mcpLogs: mcp.logs,
    sseToolEvents: interesting.map((e) => ({ type: e.type, data: e.data })),
    sessionEvents: handle.agent.session.snapshotEvents().map((e) => ({ type: e.type, data: e.data })),
  }
  writeLog(LOGS, 'q1-correlation.json', evidence)
  const mcpCallRaw = JSON.stringify(mcpCalls[0] ?? {})
  const hasOcIdInMcp = mcpCallRaw.includes('toolu_spike_q1')
  const mcpCall = mcpCalls[0]
  const calledData = called[0]?.data
  console.log('Q1 toolNames offered:', JSON.stringify(llm.requests[0]?.toolNames))
  console.log('Q1 mcp tools/call raw:', JSON.stringify(mcpCall))
  console.log('Q1 session.tool.called data:', JSON.stringify(calledData))
  console.log('Q1 session.tool.input.ended data:', JSON.stringify(inputEnded[0]?.data))
  console.log('Q1 session.tool.success data:', JSON.stringify(success[0]?.data))
  console.log('Q1 ocCallId appears in MCP request?', hasOcIdInMcp)
  console.log('Q1 status:', handle.agent.status, 'turnEnd:', JSON.stringify(handle.agent.session.snapshotEvents().filter((e) => e.type === 'turn/end').map((e) => e.data.reason)))
} finally {
  await handle?.dispose?.().catch(() => {})
  await mcp?.close?.().catch(() => {})
  try { unreg?.() } catch {}
  await llm.close()
  await host.dispose()
}