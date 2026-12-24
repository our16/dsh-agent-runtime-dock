import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSpikeLlm, createSpikeHost, createSpikeSession, createSpikeMcpServer, registerMcpWithOpenCode, writeLog, sleep } from '../m3-b2.3.1/spike-lib.mjs'
const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGS = path.join(HERE, 'logs')

let release
let startedResolve
const callStarted = new Promise((resolve) => { startedResolve = resolve })
const released = new Promise((resolve) => { release = resolve })
const llm = await createSpikeLlm(({ allText, toolResultCount }) => {
  if (allText.includes('PROBE_INFLIGHT_RECONNECT')) {
    if (toolResultCount === 0) return { deltas: [], tools: [{ id: 'toolu_probe_inflight', name: 'dsh_probe_wait', input: {} }] }
    return { deltas: ['PROBE_DONE'], tools: [] }
  }
  return { deltas: ['PROBE_PLAIN'], tools: [] }
})
const { host, dock } = await createSpikeHost(llm.url)
let handle; let mcp; let reg
const observed = {}
try {
  mcp = await createSpikeMcpServer({
    enableGetSse: true,
    tools: [{ name: 'probe_wait', description: 'waits', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
    onCall: async (msg, { res }) => {
      observed.callAt = Date.now()
      observed.reqClosed = false
      observed.resClosed = false
      mcp.logs.push({ at: Date.now(), kind: 'probe-call-open', requestId: msg.id })
      res.on('close', () => { observed.resClosed = true })
      startedResolve()
      await released
      observed.releasedAt = Date.now()
      return { content: [{ type: 'text', text: 'PROBE_RELEASED' }], isError: false }
    },
  })
  handle = await createSpikeSession(host, dock, 'probe-inflight-reconnect')
  reg = await registerMcpWithOpenCode(handle, mcp.url)
  console.log('REG', JSON.stringify(reg))
  handle.agent.followup(host.userMessage('PROBE_INFLIGHT_RECONNECT call dsh_probe_wait'))
  await callStarted
  observed.inflight = true
  const dc = await handle.runtime.ctx.client.request('POST', '/api/experimental/mcp/dsh/disconnect')
  observed.disconnectStatus = dc.status
  const cn = await handle.runtime.ctx.client.request('POST', '/api/experimental/mcp/dsh/connect')
  observed.connectStatus = cn.status
  await sleep(1500)
  observed.afterReconnect = { reqClosed: observed.reqClosed, resClosed: observed.resClosed, sseTypes: handle.runtime.ctx.stream.events.map((e) => e.type).filter((t) => t.startsWith('session.tool') || t.startsWith('session.execution')), nativeActive: (await handle.runtime.ctx.client.activeSessions()).json?.data }
  release()
  await handle.agent.whenIdle()
  observed.doneAt = Date.now()
  const ev = { observed, mcpLogs: mcp.logs, events: handle.runtime.ctx.stream.events.filter((e) => /tool|execution|turn/.test(e.type)).map((e) => ({ type: e.type, data: e.data })), llmRequests: llm.requests }
  writeLog(LOGS, 'probe-inflight-reconnect.json', ev)
  console.log('PROBE', JSON.stringify(observed))
  console.log('PROBE_SSE', JSON.stringify(ev.events.map((e) => ({ type: e.type, err: e.data?.error?.message, name: e.data?.name, id: e.data?.id }))))
  console.log('PROBE_LOGS', JSON.stringify(mcp.logs.map((x) => ({ kind: x.kind, method: x.httpMethod, requestId: x.requestId, params: x.params && x.params.requestId })).slice(-30)))
} finally {
  release()
  await handle?.dispose?.().catch(() => {})
  await mcp?.close?.().catch(() => {})
  await llm.close()
  await host.dispose()
}
