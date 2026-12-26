import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } = await import('../../test-support/opencode.mjs')
const dshTools = await import('@deepseek-ai/dsh-tools')
const available = hasDshPackages() && hasOpenCode()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 unavailable' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function setupHost(mockUrl, options = {}) {
  const host = await createTestHost()
  host.ctx.llm.registerConfigurableProviders([{ provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mockUrl }])
  host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'm1-ping', model: 'ping' }) })
  host.ctx.provide('settings', { describe: () => [{ ns: 'llm-m1-test', revision: 1, value: { apiKeyEnv: 'M1_DSH_KEY' } }] })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
    resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
  })
  if (options.mountTimeoutPolicy === true) {
    const timeoutPolicy = await import('@deepseek-ai/dsh-tool-call-timeout-policy')
    await host.ctx.plugin(timeoutPolicy)
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m3b234-'))
  const mounted = await host.mountPlugin({ management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } } })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  await manager.detectRuntime('opencode')
  return { host, dock }
}
async function createSession(host, dock, id) {
  dock.selectDriver(id, 'opencode')
  const handle = await host.ctx.agents.create({ sessionId: id, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
  handle.hostUserMessage = host.userMessage.bind(host)
  return handle
}
function eventsOf(agent, type) { return agent.session.snapshotEvents().filter((e) => e.type === type) }
function hasToolResult(body) { return JSON.stringify(body?.messages ?? []).includes('"type":"tool_result"') }
function toolReply(promptTool, id = 'toolu_b234_tool', input = {}) {
  return (prompt, body) => hasToolResult(body)
    ? { deltas: ['B234_DONE'], tools: [] }
    : { deltas: [], tools: [{ id, name: promptTool, input }] }
}

function hangingTool(name, options = {}) {
  const calls = []
  const started = Promise.withResolvers()
  const definition = dshTools.defineTool({
    name,
    description: 'B2.3.4 ' + name,
    parameters: { text: { type: 'string' } },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    output: { schema: { type: 'object', additionalProperties: true }, render: (args, value) => [{ type: 'text', text: 'B234_RESULT:' + (value?.echo ?? 'done') }] },
    execute: async (args, exec) => {
      const record = { name, args, callId: exec.callId, startedAt: Date.now(), abortedAt: undefined, quiescedAt: undefined, aborted: false, fallbackTimeout: false }
      calls.push(record)
      started.resolve(record)
      await new Promise((resolve) => {
        let timer
        const done = () => { if (timer !== undefined) clearTimeout(timer); resolve() }
        timer = setTimeout(() => { record.fallbackTimeout = true; done() }, options.waitMs ?? 6000)
        timer.unref?.()
        if (exec.signal.aborted) return done()
        exec.signal.addEventListener('abort', () => { record.abortedAt = Date.now(); done() }, { once: true })
      })
      record.aborted = exec.signal.aborted
      await sleep(options.quiesceMs ?? 25)
      record.quiescedAt = Date.now()
      return { echo: 'after-' + (record.aborted ? 'abort' : 'wait') }
    },
  })
  return { definition, calls, started: started.promise }
}

dshTest('B2.3.4 real: DSH ToolDefinition.timeoutMs aborts body signal, quiesces, maps TOOL_TIMEOUT and turn recovers', async () => {
  const mock = await createMockLlm({ script: toolReply('dsh_b234_timeout', 'toolu_b234_timeout') })
  const { host, dock } = await setupHost(mock.url, { mountTimeoutPolicy: true })
  let handle; let unreg; let t
  try {
    t = hangingTool('b234_timeout', { timeoutMs: 350, waitMs: 5000, quiesceMs: 40 })
    unreg = host.ctx.tools.register(t.definition)
    handle = await createSession(host, dock, 'b234-timeout')
    const startedAt = Date.now()
    handle.agent.followup(handle.hostUserMessage('B234_TIMEOUT wait'))
    await handle.agent.whenIdle()
    const elapsed = Date.now() - startedAt
    assert.equal(t.calls.length, 1)
    const record = t.calls[0]
    assert.equal(record.aborted, true)
    assert.equal(typeof record.abortedAt, 'number')
    assert.ok(record.abortedAt - record.startedAt >= 250, 'timeout should fire near 350ms: ' + (record.abortedAt - record.startedAt))
    assert.equal(record.fallbackTimeout, false)
    assert.ok(record.quiescedAt >= record.abortedAt + 30, 'body quiescence happens after its signal abort')
    assert.ok(elapsed < 4000, 'turn must not wait for the 5s body timer')
    const bridge = handle.runtime.ctx.hostToolBridge
    const rec = bridge.snapshot().interactions.recent.at(-1)
    assert.equal(rec.status, 'error')
    assert.equal(rec.dshResultIsError, true)
    assert.equal(rec.errorCode, 'TOOL_TIMEOUT')
    const sse = handle.runtime.ctx.stream.events
    const failed = sse.filter((e) => e.type === 'session.tool.failed')
    assert.equal(failed.length, 1)
    assert.equal(JSON.stringify(failed[0].data).includes('TOOL_TIMEOUT'), true)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((e) => e.data.reason), [{ kind: 'completed' }])
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.3.4 real: runtime.interrupt aborts an in-flight Host Tool signal, waits for quiescence and closes the turn aborted', async () => {
  const mock = await createMockLlm({ script: toolReply('dsh_b234_interrupt', 'toolu_b234_interrupt') })
  const { host, dock } = await setupHost(mock.url)
  let handle; let unreg; let t
  try {
    t = hangingTool('b234_interrupt')
    unreg = host.ctx.tools.register(t.definition)
    handle = await createSession(host, dock, 'b234-interrupt')
    handle.agent.followup(handle.hostUserMessage('B234_INTERRUPT wait'))
    const record = await t.started
    const bridge = handle.runtime.ctx.hostToolBridge
    assert.equal(bridge.snapshot().inFlightCalls, 1)
    const before = Date.now()
    const results = await Promise.all([handle.runtime.interrupt(), handle.runtime.interrupt()])
    assert.equal(results.every((r) => r.interrupted === true), true)
    await handle.agent.whenIdle()
    assert.ok(Date.now() - before < 5000)
    assert.equal(record.aborted, true)
    assert.equal(record.fallbackTimeout, false)
    assert.ok(record.quiescedAt >= record.abortedAt)
    assert.equal(bridge.snapshot().inFlightCalls, 0)
    assert.equal(bridge.snapshot().stats.quiescenceTimeouts, 0)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
    assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.kind, 'aborted')
    assert.equal(eventsOf(handle.agent, 'plugin:agent-driver/control').some((e) => e.data?.canonical === 'execution.interrupted'), true)
    const recent = bridge.snapshot().interactions.recent.at(-1)
    assert.equal(recent.dshCallId, record.callId)
    assert.equal(recent.dshResultIsError, true)
    assert.equal(recent.errorCode, 'ABORTED')
    assert.equal(handle.agent.status, 'idle')
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.3.4 real: runtime.cancel aborts in-flight Host Tool, preserves cause, no completed turn', async () => {
  const mock = await createMockLlm({ script: toolReply('dsh_b234_cancel', 'toolu_b234_cancel') })
  const { host, dock } = await setupHost(mock.url)
  let handle; let unreg; let t
  try {
    t = hangingTool('b234_cancel')
    unreg = host.ctx.tools.register(t.definition)
    handle = await createSession(host, dock, 'b234-cancel')
    handle.agent.followup(handle.hostUserMessage('B234_CANCEL wait'))
    const record = await t.started
    const bridge = handle.runtime.ctx.hostToolBridge
    const cause = { kind: 'user' }
    await Promise.all([handle.runtime.cancel(cause), handle.runtime.cancel(cause)])
    await handle.agent.whenIdle()
    assert.equal(record.aborted, true)
    assert.equal(record.fallbackTimeout, false)
    assert.equal(bridge.snapshot().inFlightCalls, 0)
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'aborted')
    assert.deepEqual(ends[0].data.reason.reason, cause)
    assert.equal(eventsOf(handle.agent, 'assistant/message').some((e) => JSON.stringify(e.data).includes('B234_DONE')), false)
    assert.equal(handle.agent.status, 'idle')
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.3.4 real: handle.dispose during in-flight Host Tool aborts/drains, closes MCP listener and preserves non-completed turn', async () => {
  const mock = await createMockLlm({ script: toolReply('dsh_b234_dispose', 'toolu_b234_dispose') })
  const { host, dock } = await setupHost(mock.url)
  let handle; let unreg; let t
  try {
    t = hangingTool('b234_dispose')
    unreg = host.ctx.tools.register(t.definition)
    handle = await createSession(host, dock, 'b234-dispose')
    handle.agent.followup(handle.hostUserMessage('B234_DISPOSE wait'))
    const record = await t.started
    const bridge = handle.runtime.ctx.hostToolBridge
    const port = bridge.snapshot().port
    const started = Date.now()
    await handle.dispose()
    const elapsed = Date.now() - started
    assert.ok(elapsed < 8000, 'dispose waits for cooperative Host Tool quiescence but not indefinitely: ' + elapsed)
    assert.equal(record.aborted, true)
    assert.equal(record.fallbackTimeout, false)
    assert.equal(typeof record.quiescedAt, 'number')
    assert.equal(bridge.snapshot().state, 'disposed')
    assert.equal(bridge.snapshot().mcp.running, false)
    assert.equal(bridge.snapshot().inFlightCalls, 0)
    await assert.rejects(() => fetch('http://127.0.0.1:' + port + '/mcp', { signal: AbortSignal.timeout(1000) }))
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.notEqual(ends[0].data.reason.kind, 'completed')
    handle = undefined
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.3.4 real: abrupt MCP HTTP socket close aborts the matching Host Tool execution and turn continues with a failed tool result', async () => {
  const mock = await createMockLlm({ script: toolReply('dsh_b234_httpdrop', 'toolu_b234_httpdrop') })
  const { host, dock } = await setupHost(mock.url)
  let handle; let unreg; let t
  try {
    t = hangingTool('b234_httpdrop')
    unreg = host.ctx.tools.register(t.definition)
    handle = await createSession(host, dock, 'b234-httpdrop')
    handle.agent.followup(handle.hostUserMessage('B234_HTTPDROP wait'))
    const record = await t.started
    const bridge = handle.runtime.ctx.hostToolBridge
    bridge.mcp.server.closeAllConnections()
    const deadline = Date.now() + 5000
    while (!record.aborted && Date.now() < deadline) await sleep(20)
    assert.equal(record.aborted, true, 'HTTP response close aborts the Host Tool signal')
    assert.equal(record.fallbackTimeout, false)
    await handle.agent.whenIdle()
    assert.ok(record.quiescedAt >= record.abortedAt)
    assert.equal(bridge.snapshot().inFlightCalls, 0)
    assert.equal(bridge.snapshot().mcp.stats.httpAborts >= 1, true)
    const sse = handle.runtime.ctx.stream.events
    const failed = sse.filter((e) => e.type === 'session.tool.failed')
    assert.equal(failed.length, 1)
    assert.match(JSON.stringify(failed[0].data), /ECONNRESET|Connection closed|socket connection was closed|fetch failed/i)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
    assert.equal(bridge.snapshot().interactions.recent.at(-1).errorCode, 'ABORTED')
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
dshTest('B2.3.4 real: cancel while DSH pre-execute approval is pending settles approval/asked→decided(cancelled), never runs body', async () => {
  const mock = await createMockLlm({ script: toolReply('dsh_b234_approval_cancel', 'toolu_b234_approval_cancel') })
  const { host, dock } = await setupHost(mock.url)
  let handle; let unreg; let t
  try {
    t = hangingTool('b234_approval_cancel', { waitMs: 1000 })
    unreg = host.ctx.tools.register(t.definition)
    host.ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'b234_approval_cancel' ? { kind: 'ask', reason: 'B234_APPROVAL_CANCEL' } : next())
    const approvals = []
    let sawAbort = false
    host.ctx.on('approval/request', (req) => new Promise((resolve) => {
      approvals.push(req.toolName)
      if (req.signal?.aborted) { sawAbort = true; resolve('cancelled'); return }
      req.signal?.addEventListener('abort', () => { sawAbort = true; resolve('cancelled') }, { once: true })
    }))
    handle = await createSession(host, dock, 'b234-approval-cancel')
    handle.agent.followup(handle.hostUserMessage('B234_APPROVAL_CANCEL wait'))
    const deadline = Date.now() + 5000
    while (eventsOf(handle.agent, 'approval/asked').length === 0 && Date.now() < deadline) await sleep(20)
    assert.equal(eventsOf(handle.agent, 'approval/asked').length, 1)
    assert.deepEqual(approvals, ['b234_approval_cancel'])
    await handle.runtime.cancel({ kind: 'user' })
    await handle.agent.whenIdle()
    assert.equal(sawAbort, true, 'DSH approval request signal is aborted by host tool cancellation')
    assert.equal(t.calls.length, 0, 'pending approval cancellation must not dispatch the tool body')
    const decided = eventsOf(handle.agent, 'approval/decided')
    assert.equal(decided.length, 1)
    assert.equal(decided[0].data.outcome, 'cancelled')
    const asked = eventsOf(handle.agent, 'approval/asked')
    assert.ok(asked[0].seq < decided[0].seq)
    await sleep(50)
    const bridge = handle.runtime.ctx.hostToolBridge
    assert.equal(bridge.snapshot().inFlightCalls, 0)
    assert.equal(bridge.snapshot().stats.quiescenceTimeouts, 0)
    const rec = bridge.snapshot().interactions.recent.at(-1)
    assert.ok(rec, 'the cancelled host call has a final record')
    assert.equal(rec.dshResultIsError, true)
    // DSH cancellation takes precedence over the cancelled approval outcome:
    // approval/decided is cancelled and the call is ABORTED_BEFORE_DISPATCH.
    assert.equal(rec.errorCode, 'ABORTED_BEFORE_DISPATCH')
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'aborted')
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
