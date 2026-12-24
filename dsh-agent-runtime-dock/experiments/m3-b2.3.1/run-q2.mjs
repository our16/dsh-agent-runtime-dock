import path from 'node:path'; import { fileURLToPath } from 'node:url'
import { createSpikeLlm, createSpikeHost, createSpikeSession, createSpikeMcpServer, registerMcpWithOpenCode, writeLog, sleep } from './spike-lib.mjs'
const HERE = path.dirname(fileURLToPath(import.meta.url)); const LOGS = path.join(HERE, 'logs')
const llm = await createSpikeLlm(({ allText, toolResultCount }) => {
  if (allText.includes('SPIKE_Q2')) { if (toolResultCount === 0) return { deltas: [], tools: [{ id: 'toolu_q2', name: 'dsh_spike_ping', input: { text: 'q2' } }] }; return { deltas: ['Q2_DONE'], tools: [] } }
  return { deltas: ['PLAIN'], tools: [] }
})
const { host, dock } = await createSpikeHost(llm.url)
let mcp; const handles = []
try {
  const answerer = []
  host.ctx.on('approval/request', (req) => { answerer.push({ toolName: req.toolName, callId: req.callId, reason: req.reason }); return 'allowed-once' })
  mcp = await createSpikeMcpServer({ tools: [{ name: 'spike_ping', description: 'spike ping', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false } }], onCall: async () => ({ content: [{ type: 'text', text: 'MCP_Q2_OK' }], isError: false }) })
  const run = async (id, wildcardAsk) => {
    const h = await createSpikeSession(host, dock, id); handles.push(h)
    const ctx = h.runtime.ctx
    const reg = await registerMcpWithOpenCode(h, mcp.url)
    if (wildcardAsk) await ctx.client.request('PATCH', '/api/session/' + encodeURIComponent(h.link.nativeSessionId), { permissions: [{ action: '*', resource: '*', effect: 'ask' }] })
    await sleep(300)
    const since = ctx.stream.events.length; const evSince = h.agent.session.snapshotEvents().length
    h.agent.followup(host.userMessage('SPIKE_Q2 ' + id + ' call dsh_spike_ping'))
    await h.agent.whenIdle()
    return { reg, permissionEvents: ctx.stream.events.slice(since).filter((e) => e.type.startsWith('permission.')), approvalAudit: h.agent.session.snapshotEvents().slice(evSince).filter((e) => e.type.startsWith('approval/')).map(e => ({type:e.type,data:e.data})), toolsEvents: ctx.stream.events.slice(since).filter((e) => e.type.startsWith('session.tool') || e.type.startsWith('session.execution')).map(e=>e.type), mcpCalls: mcp.logs.filter((x) => x.kind === 'tools-call').length, status: h.agent.status }
  }
  const defaultScenario = await run('spike-q2-default', false)
  const wildcardScenario = await run('spike-q2-wildcard', true)
  const ev = { llmRequests: llm.requests, defaultScenario, wildcardScenario, answerer, mcpLogs: mcp.logs }
  writeLog(LOGS, 'q2-permission.json', ev)
  console.log('Q2 default permissionEvents', JSON.stringify(defaultScenario.permissionEvents.map(e=>({type:e.type,data:e.data}))))
  console.log('Q2 default audit', JSON.stringify(defaultScenario.approvalAudit))
  console.log('Q2 wildcard permissionEvents', JSON.stringify(wildcardScenario.permissionEvents.map(e=>({type:e.type,data:e.data}))))
  console.log('Q2 wildcard audit', JSON.stringify(wildcardScenario.approvalAudit))
  console.log('Q2 answerer', JSON.stringify(answerer))
  console.log('Q2 mcpCalls total', mcp.logs.filter((x) => x.kind === 'tools-call').length)
} finally { for (const h of handles) await h.dispose().catch(()=>{}); await mcp?.close?.().catch(()=>{}); await llm.close(); await host.dispose() }