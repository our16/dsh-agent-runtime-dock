import path from 'node:path'; import { fileURLToPath } from 'node:url'
import { createSpikeLlm, createSpikeHost, createSpikeSession, createSpikeMcpServer, registerMcpWithOpenCode, writeLog, sleep } from './spike-lib.mjs'
const HERE = path.dirname(fileURLToPath(import.meta.url)); const LOGS = path.join(HERE, 'logs')
const llm = await createSpikeLlm(({ allText, toolResultCount }) => {
  if (allText.includes('SPIKE_Q4')) { if (toolResultCount === 0) return { deltas: [], tools: [{ id: 'toolu_q4', name: 'dsh_spike_wait', input: { mode: 'x' } }] }; return { deltas: ['Q4_DONE'], tools: [] } }
  return { deltas: ['PLAIN'], tools: [] }
})
const { host, dock } = await createSpikeHost(llm.url)
const handles = []
let mcp
try {
  const state = { pending: undefined, controller: undefined, abortedBy: [], dropped: 0 }
  mcp = await createSpikeMcpServer({
    enableGetSse: true,
    tools: [{ name: 'spike_wait', description: 'spike wait tool', inputSchema: { type: 'object', properties: { mode: { type: 'string' } }, additionalProperties: false } }],
    onCancelled: (params) => { state.abortedBy.push({ via: 'notifications/cancelled', at: Date.now(), params }); try { state.controller?.abort() } catch {} },
    onCall: async (msg, { res }) => {
      if (msg.params?.name !== 'spike_wait') return { content: [{ type: 'text', text: 'OTHER' }], isError: false }
      const local = Promise.withResolvers(); state.pending = local; state.controller = new AbortController(); state.controller.signal.addEventListener('abort', () => local.resolve('aborted'))
      res.on('close', () => { if (!res.writableEnded) { state.abortedBy.push({ via: 'response-close', at: Date.now(), writableEnded: res.writableEnded }); try { state.controller?.abort() } catch {} } })
      state.lastRes = res; state.lastMsg = msg
      return await local.promise
    },
  })
  const run = async (id, mode) => {
    const h = await createSpikeSession(host, dock, id); handles.push(h)
    const ctx = h.runtime.ctx
    const reg = await registerMcpWithOpenCode(h, mcp.url)
    await sleep(300)
    const since = ctx.stream.events.length; const evSince = h.agent.session.snapshotEvents().length
    const baseCallCount = mcp.logs.filter((x) => x.kind === 'tools-call').length
    h.agent.followup(host.userMessage('SPIKE_Q4 ' + id + ' call dsh_spike_wait'))
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && mcp.logs.filter((x) => x.kind === 'tools-call').length <= baseCallCount) await sleep(50)
    const callSeen = mcp.logs.filter((x) => x.kind === 'tools-call').length > baseCallCount
    const startedAt = Date.now()
    let idleResolved = false; let idleWaited = 0
    if (mode === 'cancel') {
      h.agent.cancel({ kind: 'user' })
      idleResolved = await Promise.race([h.agent.whenIdle().then(() => true), sleep(5000).then(() => false)])
      idleWaited = Date.now() - startedAt
    } else if (mode === 'drop') {
      try { state.lastRes?.destroy() } catch (e) { console.log('destroy err', e.message) }
      idleResolved = await Promise.race([h.agent.whenIdle().then(() => true), sleep(5000).then(() => false)])
      idleWaited = Date.now() - startedAt
    } else if (mode === 'interrupt') {
      await h.runtime.interrupt()
      idleResolved = await Promise.race([h.agent.whenIdle().then(() => true), sleep(5000).then(() => false)])
      idleWaited = Date.now() - startedAt
    }
    const out = { id, mode, reg, callSeen, idleResolved, idleWaited, status: h.agent.status, streamEvents: ctx.stream.events.slice(since).filter((e) => e.type.startsWith('session.tool') || e.type.startsWith('session.execution') || e.type.startsWith('permission')).map((e) => ({ type: e.type, data: e.data })), sessionEvents: h.agent.session.snapshotEvents().slice(evSince).map((e) => ({ type: e.type, data: e.data })) }
    try { state.pending?.resolve({ content: [{ type: 'text', text: 'LATE_RESPONSE' }], isError: false }) } catch {}
    return out
  }
  const cancelScenario = await run('spike-q4-cancel', 'cancel')
  const dropScenario = await run('spike-q4-drop', 'drop')
  const ev = { llmRequests: llm.requests, mcpLogs: mcp.logs.map((x) => x.kind === 'request' ? { kind: x.kind, httpMethod: x.httpMethod, url: x.url, raw: x.raw?.slice(0, 2000), headers: { 'mcp-session-id': x.headers?.['mcp-session-id'], 'user-agent': x.headers?.['user-agent'] } } : x), cancelScenario, dropScenario, state: { abortedBy: state.abortedBy } }
  writeLog(LOGS, 'q4-cancel.json', ev)
  console.log('Q4 cancel:', JSON.stringify({ callSeen: cancelScenario.callSeen, idleResolved: cancelScenario.idleResolved, idleWaited: cancelScenario.idleWaited, status: cancelScenario.status, types: cancelScenario.streamEvents.map(e=>e.type) }))
  console.log('Q4 drop:', JSON.stringify({ callSeen: dropScenario.callSeen, idleResolved: dropScenario.idleResolved, idleWaited: dropScenario.idleWaited, status: dropScenario.status, types: dropScenario.streamEvents.map(e=>e.type) }))
  console.log('Q4 cancelled log kinds:', JSON.stringify(mcp.logs.filter(x=>['client-cancelled','response-close','req-aborted'].includes(x.kind))))
  console.log('Q4 abortedBy:', JSON.stringify(state.abortedBy))
  console.log('Q4 drop event details:', JSON.stringify(dropScenario.streamEvents.filter(e=>e.type.startsWith('session.tool')||e.type.startsWith('session.execution')).map(e=>({type:e.type, data: e.data?.error ?? e.data?.error?.message ?? undefined}))))
} finally { for (const h of handles) await h.dispose().catch(()=>{}); await mcp?.close?.().catch(()=>{}); await llm.close(); await host.dispose() }