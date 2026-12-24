import path from 'node:path'; import { fileURLToPath } from 'node:url'
import { createSpikeLlm, createSpikeHost, createSpikeSession, createSpikeMcpServer, registerMcpWithOpenCode, writeLog, sleep } from './spike-lib.mjs'
const HERE = path.dirname(fileURLToPath(import.meta.url)); const LOGS = path.join(HERE, 'logs')
const llm = await createSpikeLlm(({ prompt }) => {
  if (prompt.includes('SPIKE_Q6_A')) return { deltas: [], tools: [{ id: 'toolu_q6_a', name: 'dsh_spike_alpha', input: {} }] }
  if (prompt.includes('SPIKE_Q6_B')) return { deltas: [], tools: [{ id: 'toolu_q6_b', name: 'dsh_spike_beta', input: {} }] }
  if (prompt.includes('SPIKE_Q6_C')) return { deltas: [], tools: [{ id: 'toolu_q6_c', name: 'dsh_spike_beta', input: {} }] }
  return { deltas: ['Q6_DONE'], tools: [] }
})
const { host, dock } = await createSpikeHost(llm.url)
let handle; let mcp
try {
  const tools = [{ name: 'spike_alpha', description: 'alpha', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }]
  mcp = await createSpikeMcpServer({ enableGetSse: true, tools: () => tools.slice(), onCall: async (msg) => ({ content: [{ type: 'text', text: 'Q6_OK:' + msg.params?.name }], isError: false }) })
  handle = await createSpikeSession(host, dock, 'spike-q6')
  const ctx = handle.runtime.ctx
  console.log('REG', JSON.stringify(await registerMcpWithOpenCode(handle, mcp.url)))
  await sleep(500)
  const perTurn = async (prompt) => { const s = ctx.stream.events.length; handle.agent.followup(host.userMessage(prompt)); await handle.agent.whenIdle(); return ctx.stream.events.slice(s).filter(e => e.type.startsWith('session.tool') || e.type.startsWith('session.execution')).map(e => ({ type: e.type, name: e.data?.name, id: e.data?.id, error: e.data?.error?.message })) }
  const aEvents = await perTurn('SPIKE_Q6_A call alpha')
  tools.push({ name: 'spike_beta', description: 'beta', inputSchema: { type: 'object', properties: {}, additionalProperties: false } })
  const broadcast = mcp.broadcast('notifications/tools/list_changed', {})
  await sleep(500)
  const bEvents = await perTurn('SPIKE_Q6_B call beta')
  const bcalls = mcp.logs.filter(x => x.kind === 'tools-call').map(x => x.params?.name)
  let fallback; let cEvents
  if (!bcalls.includes('spike_beta')) {
    const dc = await ctx.client.request('POST', '/api/experimental/mcp/dsh/disconnect')
    const cn = await ctx.client.request('POST', '/api/experimental/mcp/dsh/connect')
    await sleep(500)
    cEvents = await perTurn('SPIKE_Q6_C call beta after reconnect')
    fallback = { dcStatus: dc.status, connectStatus: cn.status }
  }
  const ev = { llmRequests: llm.requests, eventsA: aEvents, eventsB: bEvents, broadcastSent: broadcast, sseClients: mcp.sseClients.size, mcpLogs: mcp.logs.map(x => x.kind === 'request' ? { kind: x.kind, httpMethod: x.httpMethod, raw: x.raw?.slice(0, 600) } : x), fallback, eventsC: cEvents, mcpCalls: mcp.logs.filter(x => x.kind === 'tools-call').map(x => x.params?.name) }
  writeLog(LOGS, 'q6-list-changed.json', ev)
  console.log('Q6 A', JSON.stringify(aEvents)); console.log('Q6 B', JSON.stringify(bEvents)); console.log('Q6 broadcastSent', broadcast, 'sseClients', mcp.sseClients.size); console.log('Q6 calls', JSON.stringify(ev.mcpCalls)); console.log('Q6 fallback', JSON.stringify(fallback)); console.log('Q6 C', JSON.stringify(cEvents))
} finally { await handle?.dispose?.().catch(()=>{}); await mcp?.close?.().catch(()=>{}); await llm.close(); await host.dispose() }