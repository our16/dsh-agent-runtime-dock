import path from 'node:path'; import { fileURLToPath } from 'node:url'
import { OpenCodeServer } from '../m3-b0/harness.mjs'
import { createSpikeLlm, createSpikeHost, createSpikeMcpServer, hostTool, writeLog, sleep } from './spike-lib.mjs'
const HERE = path.dirname(fileURLToPath(import.meta.url)); const LOGS = path.join(HERE, 'logs')
const llm = await createSpikeLlm(({ allText, toolResultCount }) => { if (allText.includes('SPIKE_Q5')) { if (toolResultCount === 0) return { deltas: [], tools: [{ id: 'toolu_q5', name: 'dsh_spike_slow', input: {} }] }; return { deltas: ['Q5_DONE'], tools: [] } } return { deltas: ['PLAIN'], tools: [] } })
const { host } = await createSpikeHost(llm.url, { mountTimeoutPolicy: true })
let toolCtx; const fiber = host.ctx.plugin({ name: 'spike-q5-tools', inject: ['tools'], apply(ctx) { toolCtx = ctx } }); await fiber
const evidence = { scenarios: [] }
const bodyEvents = []
try {
  const toolDef = hostTool('spike_slow', { timeoutMs: 800, description: 'slow spike tool', execute: (args, exec) => new Promise((resolve) => { const t0 = Date.now(); bodyEvents.push({ name: 'spike_slow', phase: 'start', at: t0, callId: exec.callId, aborted: exec.signal.aborted }); const onAbort = () => { bodyEvents.push({ name: 'spike_slow', phase: 'signal-abort', at: Date.now() - t0 }); setTimeout(() => { bodyEvents.push({ name: 'spike_slow', phase: 'quiesced', at: Date.now() - t0 }); resolve({ ok: true, aborted: true }) }, 50) }; if (exec.signal.aborted) onAbort(); else exec.signal.addEventListener('abort', onAbort, { once: true }) }) })
  toolCtx.tools.register(toolDef.tool)
  const runScenario = async (label, timeoutMs, mcpExecutionTimeout) => {
    const server = new OpenCodeServer({ mockUrl: llm.url }); await server.start()
    let mcp;
    try {
      const calls = []
      let activeCtrl;
      mcp = await createSpikeMcpServer({
        enableGetSse: false,
        tools: [{ name: 'spike_slow', description: 'slow spike tool', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
        onCancelled: (params) => { calls.push({ kind: 'mcp-cancelled', at: Date.now(), params }); try { activeCtrl?.abort() } catch {} },
        onCall: async (msg, { res }) => {
          calls.push({ kind: 'tools-call', at: Date.now(), name: msg.params?.name })
          const ctrl = new AbortController(); activeCtrl = ctrl
          res.on('close', () => { if (!res.writableEnded) { calls.push({ kind: 'response-close', at: Date.now() }); try { ctrl.abort() } catch {} } })
          const started = Date.now()
          const result = await toolCtx.tools.execute({ calls: [{ type: 'tool-call', id: 'call_q5_' + label, name: 'spike_slow', arguments: '{}' }], signal: ctrl.signal })
          const r = result.results[0].result
          calls.push({ kind: 'execute-settled', at: Date.now() - started, isError: r.isError, code: r.error?.info?.code, message: r.error?.message })
          return { content: [{ type: 'text', text: 'DSH_RESULT:' + (r.isError ? (r.error?.info?.code ?? 'ERROR') : 'OK') }], isError: r.isError }
        },
      })
      const cfg = { type: 'remote', url: mcp.url, headers: {}, ...(mcpExecutionTimeout === undefined ? {} : { timeout: { execution: mcpExecutionTimeout } }) }
      const add = await server.request('PUT', '/api/experimental/mcp/dsh', { config: cfg })
      const s = await server.request('POST', '/api/session', { title: 'q5-' + label }); const sid = s.json?.data?.id
      const since = server.events.length; const t0 = Date.now()
      await server.request('POST', '/api/session/' + sid + '/prompt', { text: 'SPIKE_Q5 ' + label })
      await sleep(3500)
      const events = server.events.slice(since).filter((e) => e.data?.sessionID === sid || e.type.startsWith('session.tool') || e.type.startsWith('session.execution'))
      evidence.scenarios.push({ label, timeoutMs, mcpExecutionTimeout, addStatus: add.status, elapsed: Date.now() - t0, calls, eventTypes: events.filter(e=>e.data?.sessionID === sid).map(e=>e.type), toolEvents: events.filter(e=>e.data?.sessionID === sid && e.type.startsWith('session.tool')).map(e=>({type:e.type, data:e.data})), events })
      console.log('Q5', label, 'calls', JSON.stringify(calls), 'types', JSON.stringify(events.filter(e=>e.data?.sessionID === sid).map(e=>e.type)))
      await server.request('DELETE', '/api/experimental/mcp/dsh').catch(()=>{})
    } finally { await server.stop?.(); await mcp?.close?.().catch(()=>{}); }
  }
  await runScenario('dsh-timeout-800', 800, undefined)
  await runScenario('mcp-timeout-500', 3000, 500)
  evidence.bodyEvents = bodyEvents
  writeLog(LOGS, 'q5-timeout.json', evidence)
  console.log('Q5 body', JSON.stringify(bodyEvents))
} finally { await fiber.dispose?.().catch?.(()=>{}); await llm.close(); await host.dispose() }
process.exit(0)