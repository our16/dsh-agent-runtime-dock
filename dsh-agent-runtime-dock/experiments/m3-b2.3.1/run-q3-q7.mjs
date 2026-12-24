import path from 'node:path'; import { fileURLToPath, pathToFileURL } from 'node:url'
import { createSpikeLlm, createSpikeHost, createSpikeSession, hostTool, writeLog, sleep } from './spike-lib.mjs'
import { dshPackagesDir } from '../../test-support/dsh.mjs'
const sc = await import(pathToFileURL(path.join(dshPackagesDir(), 'dsh-scope', 'lib', 'index.js')).href)
const HERE = path.dirname(fileURLToPath(import.meta.url)); const LOGS = path.join(HERE, 'logs')
const ev = {}
async function withToolCtx(host, fn) {
  let c; const fiber = host.ctx.plugin({ name: 'spike-tools-ctx', inject: ['tools'], apply(ctx) { c = ctx } })
  await fiber; try { return await fn(c) } finally { try { await fiber.dispose?.() } catch {} }
}
// ---------- Q3 scope isolation ----------
const llm3 = await createSpikeLlm(() => ({ deltas: ['OK'], tools: [] }))
{
  const { host, dock } = await createSpikeHost(llm3.url)
  let handle; let scopeA; let scopeB
  try {
    handle = await createSpikeSession(host, dock, 'spike-q3')
    ev.q3 = await withToolCtx(host, async (c) => {
      const g = hostTool('scope_global'); const fa = hostTool('scope_for_facade'); const fo = hostTool('scope_for_other')
      const unregG = c.tools.register(g.tool)
      const otherKey = { name: 'other' }; ev.q3_otherKeyRef = otherKey
      scopeA = sc.createScope(c, handle.agent); scopeB = sc.createScope(c, otherKey)
      const unregFA = scopeA.ctx.tools.register(fa.tool); const unregFO = scopeB.ctx.tools.register(fo.tool)
      const signal = new AbortController().signal
      const call = (name, agent) => c.tools.execute({ calls: [{ type: 'tool-call', id: 'call_' + name, name, arguments: '{}' }], signal, agent })
      const names = { facade: c.tools.getAll(handle.agent).map(t => t.name), other: c.tools.getAll(otherKey).map(t => t.name), unscoped: c.tools.getAll().map(t => t.name) }
      const results = {}
      for (const [tag, name, agent] of [['facade_own','scope_for_facade',handle.agent],['facade_other','scope_for_other',handle.agent],['other_own','scope_for_other',otherKey],['other_facade','scope_for_facade',otherKey]]) {
        try { const r = await call(name, agent); results[tag] = { isError: r.results[0].result.isError, code: r.results[0].result.error?.info?.code, message: r.results[0].result.error?.message } } catch (error) { results[tag] = { threw: String(error?.message ?? error), code: error?.code } }
      }
      unregG(); unregFA(); unregFO()
      return { names, results }
    })
    console.log('Q3 names', JSON.stringify(ev.q3.names))
    console.log('Q3 results', JSON.stringify(ev.q3.results))
  } finally { await scopeA?.dispose?.(); await scopeB?.dispose?.(); await handle?.dispose?.().catch(()=>{}); await host.dispose() }
}
await llm3.close()
// ---------- Q7 log vs no-log transcript ----------
{
  const llm = await createSpikeLlm(({ allText }) => { if (allText.includes('SPIKE_Q7_SLOW')) return { deltas: ['Q7_DONE'], tools: [], delayMs: 2500 }; return { deltas: ['OK'], tools: [] } })
  const { host, dock } = await createSpikeHost(llm.url)
  const observerResults = []
  let toolCtx; const fiber = host.ctx.plugin({ name: 'spike-q7-tools', inject: ['tools'], apply(ctx) { toolCtx = ctx } }); await fiber
  const handles = []
  try {
    await new Promise((resolve) => { let arrived = false; host.ctx.on('tools/result', (exec, result) => { observerResults.push({ name: exec.name, callId: exec.callId, isError: result.isError }); if (!arrived) { arrived = true; } }); resolve() })
    const run = async (id, useLog) => {
      const t = hostTool('spike_log_tool'); const unreg = toolCtx.tools.register(t.tool)
      const h = await createSpikeSession(host, dock, id); handles.push(h)
      const ctx = h.runtime.ctx
      const before = h.agent.session.snapshotEvents().length
      h.agent.followup(host.userMessage('SPIKE_Q7_SLOW wait'))
      const deadline = Date.now() + 5000; while (Date.now() < deadline && ctx.projection.openTurn === null) await sleep(30)
      const call = { type: 'tool-call', id: 'call_' + id, name: 'spike_log_tool', arguments: '{}' }
      let result, error
      try { result = await toolCtx.tools.execute({ calls: [call], signal: new AbortController().signal, agent: h.agent, ...(useLog ? { log: { turn: ctx.projection.turn, step: 1 } } : {}) }) } catch (e) { error = { message: String(e?.message ?? e), code: e?.code } }
      await Promise.race([h.agent.whenIdle(), sleep(8000)])
      const events = h.agent.session.snapshotEvents().slice(before)
      const out = { useLog, error, resultSummary: result ? { isError: result.results[0].result.isError } : undefined, eventTypes: events.map(e => e.type), appended: events.filter(e => e.type === 'tool/call' || e.type === 'tool/result').map(e => ({ type: e.type, data: e.data })), status: h.agent.status, turnEnd: events.filter(e => e.type === 'turn/end').map(e => e.data.reason) }
      unreg(); await h.dispose(); handles.pop(); return out
    }
    const withLog = await run('spike-q7-log', true)
    const withoutLog = await run('spike-q7-nolog', false)
    ev.q7 = { withLog, withoutLog, observerResults }
    console.log('Q7 withLog', JSON.stringify({ error: withLog.error, types: withLog.eventTypes, appended: withLog.appended.slice(0,4), status: withLog.status, turnEnd: withLog.turnEnd }))
    console.log('Q7 withoutLog', JSON.stringify({ error: withoutLog.error, types: withoutLog.eventTypes.filter(t=>t.startsWith('tool')), status: withoutLog.status, turnEnd: withoutLog.turnEnd }))
    console.log('Q7 observer', JSON.stringify(observerResults))
  } finally { for (const h of handles) await h.dispose().catch(()=>{}); await fiber.dispose?.().catch?.(()=>{}); await llm.close(); await host.dispose() }
}
writeLog(LOGS, 'q3-q7-scope-log.json', ev)