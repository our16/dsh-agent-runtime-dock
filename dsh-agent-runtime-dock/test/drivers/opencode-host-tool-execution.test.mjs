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
async function waitFor(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(20)
  }
  return predicate()
}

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m3b233-'))
  const mounted = await host.mountPlugin({
    ...(options.maxParallelToolCalls === undefined ? {} : { maxParallelToolCalls: options.maxParallelToolCalls }),
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  await manager.detectRuntime('opencode')
  return { host, dock }
}
async function createSession(host, dock, id) {
  dock.selectDriver(id, 'opencode')
  return host.ctx.agents.create({ sessionId: id, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
}
function defineTool(name, options = {}) {
  const calls = []
  const definition = dshTools.defineTool({
    name,
    description: 'B2.3.3 ' + name,
    parameters: { text: { type: 'string' } },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: options.render ?? ((args, value) => [{ type: 'text', text: JSON.stringify(value) }]),
    },
    ...(options.safe === true ? { isConcurrencySafe: () => true } : {}),
    execute: async (args, exec) => {
      const record = { name, args, callId: exec.callId, agent: exec.agent, hasSignal: exec.signal instanceof AbortSignal, startedAt: Date.now() }
      calls.push(record)
      if (options.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, options.delayMs))
      record.endedAt = Date.now()
      if (options.fail === true) throw new Error(options.failMessage ?? ('B233 tool failure: ' + name))
      if (options.execute !== undefined) return options.execute(args, exec, record)
      return { ok: true, echo: args?.text ?? '', name }
    },
  })
  return { definition, calls }
}
function eventsOf(agent, type) { return agent.session.snapshotEvents().filter((e) => e.type === type) }
function rawHas(agent, needle) { return eventsOf(agent, 'plugin:agent-driver/opencode-raw').some((e) => JSON.stringify(e.data ?? '').includes(needle)) }
function hasToolResult(body) {
  return JSON.stringify(body?.messages ?? []).includes('"type":"tool_result"')
}

dshTest('B2.3.3 real: model calls dsh_<name> → MCP tools/call → ctx.tools.execute → text result → next model step', async () => {
  const mock = await createMockLlm({
    script: (prompt, body) => hasToolResult(body)
      ? { deltas: ['B233_ECHO_DONE'], tools: [] }
      : { deltas: [], tools: [{ id: 'toolu_b233_echo', name: 'dsh_b233_echo', input: { text: 'hello-host' } }] },
  })
  const { host, dock } = await setupHost(mock.url)
  let handle; let unreg; const observedResults = []
  try {
    const t = defineTool('b233_echo', { render: (args, value) => [{ type: 'text', text: 'ECHO_TEXT:' + value.echo }] })
    unreg = host.ctx.tools.register(t.definition)
    handle = await createSession(host, dock, 'b233-echo')
    handle.hostUserMessage = host.userMessage.bind(host)
    host.ctx.on('tools/result', (exec, result) => { if (exec.name === 'b233_echo') observedResults.push({ callId: exec.callId, isError: result.isError }) })
    handle.agent.followup(handle.hostUserMessage('B233_ECHO please call the echo host tool'))
    await handle.agent.whenIdle()
    assert.equal(t.calls.length, 1, 'DSH host tool body runs exactly once')
    assert.deepEqual(t.calls[0].args, { text: 'hello-host' })
    assert.match(t.calls[0].callId, /^hostcall_/)
    assert.equal(t.calls[0].agent, handle.agent, 'ctx.tools.execute receives the exact facade identity')
    assert.equal(t.calls[0].hasSignal, true)
    assert.equal(observedResults.length, 1)
    assert.equal(observedResults[0].callId, t.calls[0].callId)
    assert.equal(observedResults[0].isError, false)
    const bridge = handle.runtime.ctx.hostToolBridge
    const rec = bridge.snapshot().interactions.recent.at(-1)
    assert.equal(rec.dshCallId, t.calls[0].callId)
    assert.equal(rec.dshToolName, 'b233_echo')
    assert.equal(rec.exposedName, 'dsh_b233_echo')
    assert.equal(rec.ocCallId, null)
    assert.equal(rec.ocCallIdBinding, 'unavailable')
    assert.equal(typeof rec.mcpRequestId, 'number')
    assert.notEqual(rec.interactionId, rec.dshCallId)
    assert.equal(rec.status, 'completed')
    assert.equal(bridge.snapshot().stats.toolCallsCompleted, 1)
    assert.equal(bridge.snapshot().stats.toolCallsErrored, 0)
    assert.equal(bridge.snapshot().inFlightCalls, 0)
    const sse = handle.runtime.ctx.stream.events
    const successes = sse.filter((e) => e.type === 'session.tool.success')
    const failures = sse.filter((e) => e.type === 'session.tool.failed')
    assert.equal(successes.length, 1)
    assert.equal(failures.length, 0)
    assert.equal(successes[0].data.content.some((b) => b.type === 'text' && b.text === 'ECHO_TEXT:hello-host'), true)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((e) => e.data.reason), [{ kind: 'completed' }])
    const projectedCalls = eventsOf(handle.agent, 'tool/call')
    assert.equal(projectedCalls.length, 1, 'the OpenCode host tool appears as a DSH chat tool card')
    assert.equal(projectedCalls[0].data.callId, 'toolu_b233_echo')
    assert.equal(projectedCalls[0].data.name, 'dsh_b233_echo')
    const projectedResults = eventsOf(handle.agent, 'tool/result')
    assert.equal(projectedResults.length, 1)
    assert.equal(projectedResults[0].data.message.toolCallId, 'toolu_b233_echo')
    assert.match(JSON.stringify(projectedResults[0].data.message.content), /ECHO_TEXT:hello-host/)
    const format = await import('@deepseek-ai/dsh-session-format-v3-to-v4')
    const allEvents = handle.agent.session.snapshotEvents()
    assert.doesNotThrow(() => format.assertReleasedV4Relationships({
      header: { id: handle.agent.session.id },
      events: allEvents,
      inheritedEventCount: 0,
    }, new Set(allEvents.map((event) => event.type).filter((type) => !type.startsWith('plugin:')))))
    const toolRecords = eventsOf(handle.agent, 'plugin:agent-driver/opencode-tool')
    const startedRecords = toolRecords.filter((e) => e.data?.canonical === 'tool.started')
    const completedRecords = toolRecords.filter((e) => e.data?.canonical === 'tool.completed')
    assert.equal(startedRecords.length, 1, 'one canonical tool.started per OpenCode tool call, not duplicated input.ended/called starts')
    assert.equal(completedRecords.length, 1)
    assert.equal(startedRecords[0].data.payload.toolName, 'dsh_b233_echo')
    assert.equal(completedRecords[0].data.payload.toolName, 'dsh_b233_echo')
    assert.equal(startedRecords[0].data.payload.callId, 'toolu_b233_echo')
    assert.equal(completedRecords[0].data.payload.callId, 'toolu_b233_echo')
    assert.notEqual(startedRecords[0].data.payload.callId, t.calls[0].callId, 'OpenCode callId and DSH callId stay separate')
    assert.equal(rawHas(handle.agent, 'host-tool.call.completed'), true)
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.3.3 real: DSH tool failure becomes MCP isError and OpenCode session.tool.failed, not false success', async () => {
  const mock = await createMockLlm({
    script: (prompt, body) => hasToolResult(body)
      ? { deltas: ['B233_FAIL_DONE'], tools: [] }
      : { deltas: [], tools: [{ id: 'toolu_b233_fail', name: 'dsh_b233_fail', input: {} }] },
  })
  const { host, dock } = await setupHost(mock.url)
  let handle; let unreg; const observed = []
  try {
    const t = defineTool('b233_fail', { fail: true, failMessage: 'B233 expected failure' })
    unreg = host.ctx.tools.register(t.definition)
    handle = await createSession(host, dock, 'b233-fail')
    handle.hostUserMessage = host.userMessage.bind(host)
    host.ctx.on('tools/result', (exec, result) => observed.push(result))
    handle.agent.followup(handle.hostUserMessage('B233_FAIL please call the failing host tool'))
    await handle.agent.whenIdle()
    assert.equal(t.calls.length, 1)
    assert.equal(observed.length, 1)
    assert.equal(observed[0].isError, true)
    const bridge = handle.runtime.ctx.hostToolBridge
    const rec = bridge.snapshot().interactions.recent.at(-1)
    assert.equal(rec.status, 'error')
    assert.equal(rec.dshResultIsError, true)
    assert.equal(rec.mappedIsError, true)
    const sse = handle.runtime.ctx.stream.events
    const failed = sse.filter((e) => e.type === 'session.tool.failed')
    assert.equal(failed.length, 1)
    assert.equal(sse.some((e) => e.type === 'session.tool.success'), false)
    assert.equal(JSON.stringify(failed[0].data).includes('B233 expected failure'), true)
    const turns = eventsOf(handle.agent, 'turn/end')
    assert.equal(turns.length, 1, 'model can recover from a tool failure and finish the turn')
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.3.3 real: approval is single DSH authority; host MCP permission auto-allow and pre-execute ask happen once', async () => {
  const mock = await createMockLlm({
    script: (prompt, body) => hasToolResult(body)
      ? { deltas: ['B233_APPROVAL_DONE'], tools: [] }
      : { deltas: [], tools: [{ id: 'toolu_b233_approval', name: 'dsh_b233_approval', input: { text: 'approved' } }] },
  })
  const { host, dock } = await setupHost(mock.url)
  let handle; let unreg; const approvals = []; let asked = 0
  try {
    const t = defineTool('b233_approval', { safe: false, render: (args, value) => [{ type: 'text', text: 'APPROVED_RESULT:' + value.echo }] })
    unreg = host.ctx.tools.register(t.definition)
    host.ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === 'b233_approval') { asked += 1; return { kind: 'ask', reason: 'B233_APPROVAL_REQUIRED' } }
      return next()
    })
    host.ctx.on('approval/request', (req) => { approvals.push({ toolName: req.toolName, callId: req.callId }); return 'allowed-once' })
    handle = await createSession(host, dock, 'b233-approval')
    handle.hostUserMessage = host.userMessage.bind(host)
    await handle.runtime.ctx.client.request('PATCH', '/api/session/' + encodeURIComponent(handle.link.nativeSessionId), { permissions: [{ action: '*', resource: '*', effect: 'ask' }] })
    handle.agent.followup(handle.hostUserMessage('B233_APPROVAL ask on host and OpenCode sides'))
    await handle.agent.whenIdle()
    assert.equal(asked, 1)
    assert.equal(approvals.length, 1, 'only DSH pre-execute asks; OpenCode host namespace is transport-level once')
    assert.equal(approvals[0].toolName, 'b233_approval', 'DSH approval sees the raw DSH toolName')
    assert.equal(approvals[0].callId, t.calls[0].callId)
    const askedEvents = eventsOf(handle.agent, 'approval/asked')
    const decidedEvents = eventsOf(handle.agent, 'approval/decided')
    assert.equal(askedEvents.length, 1)
    assert.equal(decidedEvents.length, 1)
    assert.equal(decidedEvents[0].data.outcome, 'allowed-once')
    assert.equal(askedEvents[0].data.toolName, 'b233_approval')
    assert.equal(t.calls.length, 1)
    const bridge = handle.runtime.ctx.hostToolBridge
    assert.equal(bridge.snapshot().interactions.recent.at(-1).status, 'completed')
    const auto = handle.runtime.ctx.approvalBridge.snapshot().autoAllowedHostPermissions
    assert.equal(auto.length, 1)
    assert.equal(auto[0].toolName, 'dsh_b233_approval')
    assert.equal(auto[0].decision, 'once')
    const askedSeq = askedEvents[0].seq; const decidedSeq = decidedEvents[0].seq
    assert.ok(askedSeq < decidedSeq)
    const result = eventsOf(handle.agent, 'plugin:agent-driver/opencode-raw').find((e) => JSON.stringify(e.data ?? '').includes('host-tool.call.completed'))
    assert.ok(result !== undefined, 'host tool completion record exists')
    assert.ok(decidedSeq < result.seq, 'DSH approval decision is recorded before host tool completion')
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
    const failed = handle.runtime.ctx.stream.events.filter((e) => e.type === 'session.tool.failed')
    assert.equal(failed.length, 0)
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.3.3 real: rejected DSH approval does not execute host tool body and fails the MCP call', async () => {
  const mock = await createMockLlm({
    script: (prompt, body) => hasToolResult(body)
      ? { deltas: ['B233_REJECT_DONE'], tools: [] }
      : { deltas: [], tools: [{ id: 'toolu_b233_reject', name: 'dsh_b233_reject', input: {} }] },
  })
  const { host, dock } = await setupHost(mock.url)
  let handle; let unreg; const approvals = []
  try {
    const t = defineTool('b233_reject', { safe: false })
    unreg = host.ctx.tools.register(t.definition)
    host.ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'b233_reject' ? { kind: 'ask', reason: 'B233_REJECT_REQUIRED' } : next())
    host.ctx.on('approval/request', (req) => { approvals.push(req.toolName); return 'rejected' })
    handle = await createSession(host, dock, 'b233-reject')
    handle.hostUserMessage = host.userMessage.bind(host)
    handle.agent.followup(handle.hostUserMessage('B233_REJECT call it'))
    await handle.agent.whenIdle()
    assert.deepEqual(approvals, ['b233_reject'])
    assert.equal(eventsOf(handle.agent, 'approval/decided')[0].data.outcome, 'rejected')
    assert.equal(t.calls.length, 0, 'rejected tool body must not run')
    const bridge = handle.runtime.ctx.hostToolBridge
    const rec = bridge.snapshot().interactions.recent.at(-1)
    assert.equal(rec.status, 'error')
    assert.equal(rec.dshResultIsError, true)
    assert.equal(rec.errorCode, 'APPROVAL_REJECTED', 'DSH approval rejection reason is preserved')
    const failed = handle.runtime.ctx.stream.events.filter((e) => e.type === 'session.tool.failed')
    assert.equal(failed.length, 1)
    assert.equal(JSON.stringify(failed[0].data).includes('APPROVAL_REJECTED'), true)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
dshTest('B2.3.3 real: three MCP tool calls in one assistant message — safe calls overlap, unsafe is exclusive, results stay per-call', async () => {
  const mock = await createMockLlm({
    script: (prompt, body) => {
      const text = JSON.stringify(body?.messages ?? [])
      const resultCount = (text.match(/\"type\":\"tool_result\"/g) ?? []).length
      if (resultCount >= 3) return { deltas: ['B233_CONCURRENT_DONE'], tools: [] }
      return { deltas: [], tools: [
        { id: 'toolu_b233_ca', name: 'dsh_b233_safe_a', input: { text: 'a' } },
        { id: 'toolu_b233_cb', name: 'dsh_b233_safe_b', input: { text: 'b' } },
        { id: 'toolu_b233_cc', name: 'dsh_b233_unsafe_c', input: { text: 'c' } },
      ] }
    },
  })
  const { host, dock } = await setupHost(mock.url, { maxParallelToolCalls: 2 })
  let handle; let unregA; let unregB; let unregC
  try {
    const a = defineTool('b233_safe_a', { safe: true, delayMs: 300, render: (args, value) => [{ type: 'text', text: 'SAFE_A:' + value.echo }] })
    const b = defineTool('b233_safe_b', { safe: true, delayMs: 300, render: (args, value) => [{ type: 'text', text: 'SAFE_B:' + value.echo }] })
    const c = defineTool('b233_unsafe_c', { safe: false, delayMs: 120, render: (args, value) => [{ type: 'text', text: 'UNSAFE_C:' + value.echo }] })
    unregA = host.ctx.tools.register(a.definition); unregB = host.ctx.tools.register(b.definition); unregC = host.ctx.tools.register(c.definition)
    handle = await createSession(host, dock, 'b233-concurrent')
    handle.hostUserMessage = host.userMessage.bind(host)
    handle.agent.followup(handle.hostUserMessage('B233_CONCURRENT run all three'))
    await handle.agent.whenIdle()
    assert.equal(a.calls.length, 1); assert.equal(b.calls.length, 1); assert.equal(c.calls.length, 1)
    const ca = a.calls[0]; const cb = b.calls[0]; const cc = c.calls[0]
    assert.equal(Math.max(ca.startedAt, cb.startedAt) < Math.min(ca.endedAt, cb.endedAt), true, 'two concurrency-safe calls must overlap in real OpenCode execution')
    assert.equal(cc.startedAt >= Math.max(ca.endedAt, cb.endedAt), true, 'unsafe call must wait until both running calls settle')
    const points = [ca, cb, cc].flatMap((call) => [{ t: call.startedAt, d: 1 }, { t: call.endedAt, d: -1 }]).sort((x, y) => x.t - y.t || x.d - y.d)
    let active = 0; let peak = 0; for (const p of points) { active += p.d; peak = Math.max(peak, active) }
    assert.equal(peak, 2, 'never three simultaneous host tool bodies with maxParallelToolCalls=2')
    const bridge = handle.runtime.ctx.hostToolBridge
    assert.equal(bridge.snapshot().stats.toolCallsCompleted, 3)
    assert.equal(bridge.snapshot().interactions.recent.length, 3)
    const ids = bridge.snapshot().interactions.recent.map((r) => r.dshCallId)
    assert.equal(new Set(ids).size, 3)
    assert.deepEqual(bridge.snapshot().interactions.recent.map((r) => r.dshToolName).sort(), ['b233_safe_a', 'b233_safe_b', 'b233_unsafe_c'])
    const sse = handle.runtime.ctx.stream.events
    assert.equal(sse.filter((e) => e.type === 'session.tool.success').length, 3)
    assert.equal(sse.filter((e) => e.type === 'session.tool.failed').length, 0)
    const successText = JSON.stringify(sse.filter((e) => e.type === 'session.tool.success').map((e) => e.data.content))
    assert.equal(successText.includes('SAFE_A:a'), true)
    assert.equal(successText.includes('SAFE_B:b'), true)
    assert.equal(successText.includes('UNSAFE_C:c'), true)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((e) => e.data.reason), [{ kind: 'completed' }])
  } finally {
    try { unregA?.() } catch { /* ignore */ }
    try { unregB?.() } catch { /* ignore */ }
    try { unregC?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.3.3 real live: assistant/message + tool/call appear while the host tool is still running, tool/result only afterwards', async () => {
  const mock = await createMockLlm({
    script: (prompt, body) => hasToolResult(body)
      ? { deltas: ['LIVE_TOOL_DONE'], tools: [] }
      : { deltas: ['Working...'], tools: [{ id: 'toolu_live_1', name: 'dsh_b233_live', input: { text: 'live' } }] },
  })
  const { host, dock } = await setupHost(mock.url)
  const gate = Promise.withResolvers()
  let handle; let unreg
  try {
    const t = defineTool('b233_live', { execute: async (args) => { await gate.promise; return { ok: true, echo: args?.text ?? '', name: 'b233_live' } } })
    unreg = host.ctx.tools.register(t.definition)
    handle = await createSession(host, dock, 'b233-live-card')
    handle.agent.followup(host.userMessage('B233_LIVE run the host tool'))
    assert.equal(await waitFor(() => t.calls.length === 1), true, 'host tool body started')
    assert.equal(await waitFor(() => eventsOf(handle.agent, 'tool/call').length === 1), true, 'tool/call is appended before the turn ends')
    const mid = eventsOf(handle.agent, 'tool/call')
    assert.equal(mid.length, 1, 'tool/call is appended before the turn ends')
    assert.equal(mid[0].data.name, 'dsh_b233_live')
    assert.ok(eventsOf(handle.agent, 'assistant/message').some((e) => e.data.message.content.some((b) => b.type === 'tool-call' && b.id === mid[0].data.callId)))
    assert.equal(eventsOf(handle.agent, 'tool/result').length, 0, 'tool is still running: no result yet')
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 0, 'turn is still live')
    gate.resolve()
    await handle.agent.whenIdle()
    const results = eventsOf(handle.agent, 'tool/result')
    assert.equal(results.length, 1)
    assert.equal(results[0].data.message.toolCallId, mid[0].data.callId)
    assert.deepEqual(eventsOf(handle.agent, 'step/start').map((e) => e.data.step), [1, 2])
    const all = handle.agent.session.snapshotEvents()
    const format = await import('@deepseek-ai/dsh-session-format-v3-to-v4')
    assert.doesNotThrow(() => format.assertReleasedV4Relationships({
      header: { id: handle.agent.session.id },
      events: all,
      inheritedEventCount: 0,
    }, new Set(all.map((event) => event.type).filter((type) => !type.startsWith('plugin:')))))
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    gate.resolve()
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
