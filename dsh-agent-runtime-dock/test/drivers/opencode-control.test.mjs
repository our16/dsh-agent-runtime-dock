import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } = await import('../../test-support/opencode.mjs')
const { mapOpenCodeEvent, OpenCodeEventAdapter, DshEventProjection, OPENCODE_CONTROL_RECORD_TYPE } = await import('../../src/drivers/opencode/event-adapter.mjs')

const available = hasDshPackages() && hasOpenCode()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 not available' }, fn)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function twoStepScript(p, body) {
  const text = JSON.stringify(body?.messages ?? [])
  const toolResults = (body?.messages ?? []).flatMap((m) => m?.role === 'user' && Array.isArray(m.content) ? m.content : []).filter((c) => c?.type === 'tool_result').length
  if (text.includes('M3B21_SLOW') && toolResults < 4) return { deltas: [], tools: [{ id: 'toolu_b21_' + toolResults, name: 'shell', input: { command: 'echo b21' } }], delayMs: 1500 }
  return { deltas: ['B21_', 'OK'], tools: [], delayMs: 800 }
}

async function setupHost(mockUrl) {
  const host = await createTestHost()
  host.ctx.llm.registerConfigurableProviders([{ provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mockUrl }])
  host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'm1-ping', model: 'ping' }) })
  host.ctx.provide('settings', { describe: () => [{ ns: 'llm-m1-test', revision: 1, value: { apiKeyEnv: 'M1_DSH_KEY' } }] })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
    resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m3b21-'))
  const mounted = await host.mountPlugin({ management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } } })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  await manager.detectRuntime('opencode')
  return { host, dock, manager, driver: dock.getDriver('opencode') }
}

async function createSession(host, dock, id) {
  dock.selectDriver(id, 'opencode')
  return host.ctx.agents.create({ sessionId: id, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
}
function eventsOf(agent, type) { return agent.session.snapshotEvents().filter((e) => e.type === type) }
function canonicalOf(contextOrAdapter, type) { return (contextOrAdapter.adapter ?? contextOrAdapter).canonicalEvents.filter((e) => e.type === type) }
async function waitMockPrompt(mock, needle, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) { if (mock.requests.some((r) => r.promptSnippet.includes(needle))) return true; await sleep(50) }
  return false
}

test('B2.1 canonical: input.steered, execution.interrupted and duplicate turn.completed suppression', () => {
  const log = []
  const session = { id: 's', append(type, data, opts) { const e = { type, data, seq: log.length, ...opts }; log.push(e); return e } }
  const projection = new DshEventProjection({ session, appendRecord: (type, data) => log.push({ type, data, ignorable: true }) })
  const adapter = new OpenCodeEventAdapter({ sessionId: 's', driverId: 'opencode', nativeSessionId: 'ses_1', projection })
  adapter.beginTurn(1)
  adapter.trackSteer('msg_steer_1', { id: 'steer_dsh_s_1_1', text: 'steer text', delivery: 'steer', ordinal: 1, turn: 1 })
  assert.deepEqual(mapOpenCodeEvent({ type: 'session.inbox.delivered', id: 'e1', data: { sessionID: 'ses_1', inboxID: 'msg_steer_1' } }, { turn: 1, step: 1, trackedSteers: adapter.trackedSteers }).map((x) => x.type), ['input.steered'])
  assert.deepEqual(mapOpenCodeEvent({ type: 'session.execution.interrupted', id: 'e2', data: { sessionID: 'ses_1', reason: 'user' } }, { turn: 1, step: 1 }).map((x) => x.type), ['execution.interrupted', 'turn.completed'])
  projection.beginTurn(1, { role: 'user', content: [] })
  adapter.ingest({ type: 'session.inbox.delivered', id: 'e1', data: { sessionID: 'ses_1', inboxID: 'msg_steer_1' } })
  adapter.ingest({ type: 'session.execution.interrupted', id: 'e2', data: { sessionID: 'ses_1', reason: 'user' } })
  adapter.ingest({ type: 'session.execution.succeeded', id: 'e3', data: { sessionID: 'ses_1' } })
  assert.deepEqual(canonicalOf(adapter, 'input.steered').map((e) => e.payload), [{ turnId: '1', steerSeq: 1, mode: 'steer', status: 'acknowledged', inboxId: 'msg_steer_1', text: 'steer text', delivery: 'steer', ordinal: 1, turn: 1 }])
  assert.equal(canonicalOf(adapter, 'execution.interrupted').length, 1)
  assert.equal(canonicalOf(adapter, 'turn.completed').length, 1)
  assert.equal(log.filter((e) => e.type === 'step/start').length, 1, 'steer must not forge a DSH step boundary')
  assert.equal(log.filter((e) => e.type === 'turn/end').length, 1)
  assert.ok(log.some((e) => e.type === OPENCODE_CONTROL_RECORD_TYPE))
})

dshTest('B2.1 steer: multiple ordered inputs during active turn, no forged step boundary', async () => {
  const mock = await createMockLlm({ script: twoStepScript })
  const { host, dock, driver } = await setupHost(mock.url)
  let handle
  try {
    handle = await createSession(host, dock, 'b21-steer-order')
    const beforeSteps = eventsOf(handle.agent, 'step/start').length
    handle.agent.followup(host.userMessage('M3B21_SLOW start'))
    assert.ok(await waitMockPrompt(mock, 'M3B21_SLOW start'))
    assert.equal(handle.agent.status, 'running')
    for (let i = 1; i <= 3; i += 1) handle.agent.steer(host.userMessage('M3B21_STEER_' + i + ' instruction'))
    await handle.agent.whenIdle()
    // Inspect canonical events through the runtime context adapter
    const ctx = driver.inspect().sessions.find((s) => s.dshSessionId === 'b21-steer-order')
    assert.ok(ctx)
    const steers = []
    for (const item of handle.agent.session.snapshotEvents()) {
      if (item.type === OPENCODE_CONTROL_RECORD_TYPE && item.data?.canonical === 'input.steered') steers.push(item.data.payload.text)
    }
    assert.deepEqual(steers, ['M3B21_STEER_1 instruction', 'M3B21_STEER_2 instruction', 'M3B21_STEER_3 instruction'])
    const nativeSteps = handle.runtime.ctx.stream.events.filter((e) => e.type === 'session.step.started').length
    assert.ok(nativeSteps > 1, 'native OpenCode used several model steps in this turn')
    assert.equal(eventsOf(handle.agent, 'step/start').length - beforeSteps, nativeSteps, 'DSH steps mirror native OpenCode steps; steer adds none')
    assert.equal(handle.agent.status, 'idle')
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((e) => e.data.reason), [{ kind: 'completed' }])
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.1 steer: prompt idempotency key and receipt failure', async () => {
  const mock = await createMockLlm({ script: (p) => p.includes('M3B21_SLOW') ? { deltas: ['B21_', 'OK'], tools: [], delayMs: 6000 } : { deltas: ['B21_', 'OK'], tools: [] } })
  const { host, dock, driver } = await setupHost(mock.url)
  let handle
  try {
    handle = await createSession(host, dock, 'b21-steer-idempotency')
    const ctx = (() => { const s = driver.inspect().sessions.find((x) => x.dshSessionId === 'b21-steer-idempotency'); return s })()
    assert.ok(ctx)
    const nativeClient = handle.runtime.ctx.client
    const sid = handle.link.nativeSessionId
    const id = 'msg_dsh_steer_idempotency_test_1'
    const [r1, r2] = await Promise.all([nativeClient.prompt(sid, { id, text: 'M3B21_IDEMPOTENT', delivery: 'steer' }), nativeClient.prompt(sid, { id, text: 'M3B21_IDEMPOTENT', delivery: 'steer' })])
    assert.equal(r1.json?.data?.id, r2.json?.data?.id, 'same idempotency key returns the same inbox item')
    await handle.dispose()
    handle = undefined
    // Receipt failure: steering against a dead runtime reports explicit error.
    const h2 = await createSession(host, dock, 'b21-steer-receipt-fail')
    handle = h2
    h2.agent.followup(host.userMessage('M3B21_SLOW receipt-fail'))
    assert.ok(await waitMockPrompt(mock, 'receipt-fail'))
    const { spawnSync } = await import('node:child_process')
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(h2.link.extra.serverPid), '/T', '/F'], { stdio: 'ignore' })
    else process.kill(h2.link.extra.serverPid, 'SIGKILL')
    const errorsBefore = host.agentErrors.length
    h2.agent.steer(host.userMessage('M3B21_STEER_AFTER_DEATH'))
    await h2.agent.whenIdle()
    assert.ok(host.agentErrors.length > errorsBefore, 'steer failure must be reported, never faked as success')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.1 interrupt: single-flight, state reconciliation, no permanent running', async () => {
  const mock = await createMockLlm({ script: (p) => p.includes('M3B21_SLOW') ? { deltas: ['B21_', 'OK'], tools: [], delayMs: 8000 } : { deltas: ['B21_', 'OK'], tools: [] } })
  const { host, dock, driver } = await setupHost(mock.url)
  let handle
  try {
    handle = await createSession(host, dock, 'b21-interrupt')
    const nativeClient = handle.runtime.ctx.client
    const sid = handle.link.nativeSessionId
    handle.agent.followup(host.userMessage('M3B21_SLOW interrupt target'))
    assert.ok(await waitMockPrompt(mock, 'interrupt target'))
    const started = Date.now()
    const [r1, r2, r3] = await Promise.all([handle.runtime.interrupt(), handle.runtime.interrupt(), handle.runtime.interrupt()])
    const elapsed = Date.now() - started
    await handle.agent.whenIdle()
    const active = await nativeClient.activeSessions()
    const reasons = eventsOf(handle.agent, 'turn/end').map((e) => e.data.reason)
    const interrupts = handle.agent.session.snapshotEvents().filter((e) => e.type === OPENCODE_CONTROL_RECORD_TYPE && e.data?.canonical === 'execution.interrupted')
    assert.equal(handle.agent.status, 'idle')
    assert.ok(elapsed < 5000)
    assert.equal(Object.hasOwn(active.json?.data ?? {}, sid), false, 'native execution must be stopped')
    assert.equal(reasons.length, 1)
    assert.equal(reasons[0].kind, 'aborted')
    assert.ok(interrupts.length >= 1, 'execution.interrupted canonical must be recorded')
    assert.equal(r1.interrupted, true)
    assert.equal(r2.interrupted, true)
    assert.equal(r3.interrupted, true)
    assert.equal(driver.inspect().activeSessions, 1)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.1 interrupt: HTTP success but native still active must fail; HTTP error but native stopped must pass', async () => {
  const mock = await createMockLlm({ script: (p) => p.includes('M3B21_SLOW') ? { deltas: ['B21_', 'OK'], tools: [], delayMs: 8000 } : { deltas: ['B21_', 'OK'], tools: [] } })
  const { host, dock } = await setupHost(mock.url)
  const handles = []
  try {
    // Case 1: fake HTTP success without stopping native execution -> must fail reconciliation.
    const h1 = await createSession(host, dock, 'b21-interrupt-fake-http')
    handles.push(h1)
    h1.agent.followup(host.userMessage('M3B21_SLOW fake-interrupt'))
    assert.ok(await waitMockPrompt(mock, 'fake-interrupt'))
    h1.runtime.ctx.client.interrupt = async () => ({ status: 200, json: { interrupted: true } })
    await assert.rejects(() => h1.runtime.interrupt(), /did not stop OpenCode native execution/)

    // Case 2: HTTP error after native execution actually ended -> must pass via active reconciliation.
    const h2 = await createSession(host, dock, 'b21-interrupt-http-error')
    handles.push(h2)
    h2.agent.followup(host.userMessage('M3B21_OK short turn'))
    await h2.agent.whenIdle()
    const client2 = h2.runtime.ctx.client
    client2.interrupt = async () => { throw new Error('simulated HTTP failure') }
    const result = await h2.runtime.interrupt()
    assert.equal(result.interrupted, true)
    assert.equal(h2.agent.status, 'idle')
    assert.deepEqual(eventsOf(h2.agent, 'turn/end').map((e) => e.data.reason), [{ kind: 'completed' }])
  } finally {
    for (const h of handles) await h.dispose().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
dshTest('B2.1 cancel: causes, idempotency, cancel/dispose concurrency', async () => {
  const mock = await createMockLlm({ script: (p) => p.includes('M3B21_SLOW') ? { deltas: ['B21_', 'OK'], tools: [], delayMs: 8000 } : { deltas: ['B21_', 'OK'], tools: [] } })
  const { host, dock } = await setupHost(mock.url)
  const handles = []
  try {
    for (const [id, cause] of [
      ['b21-cancel-user', { kind: 'user' }],
      ['b21-cancel-parent', { kind: 'parent' }],
      ['b21-cancel-hook', { kind: 'hook', reason: 'policy' }],
    ]) {
      const h = await createSession(host, dock, id)
      handles.push(h)
      h.agent.followup(host.userMessage('M3B21_SLOW cancel ' + id))
      assert.ok(await waitMockPrompt(mock, 'cancel ' + id))
      await Promise.all([h.runtime.cancel(cause), h.runtime.cancel(cause)])
      await h.agent.whenIdle()
      const reason = eventsOf(h.agent, 'turn/end').map((e) => e.data.reason)
      assert.equal(reason.length, 1)
      assert.equal(reason[0].kind, 'aborted')
      assert.deepEqual(reason[0].reason, cause)
      assert.equal(h.agent.status, 'idle')
    }
    // cancel + dispose concurrency: disposed wins, no completed, single turn/end
    const hd = await createSession(host, dock, 'b21-cancel-dispose')
    handles.push(hd)
    hd.agent.followup(host.userMessage('M3B21_SLOW cancel+dispose'))
    assert.ok(await waitMockPrompt(mock, 'cancel+dispose'))
    await Promise.all([hd.runtime.cancel({ kind: 'user' }), hd.dispose()])
    const reasons = eventsOf(hd.agent, 'turn/end').map((e) => e.data.reason)
    assert.equal(reasons.length, 1)
    assert.notEqual(reasons[0].kind, 'completed')
  } finally {
    for (const h of handles) await h.dispose().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.1 multi-session concurrent steer isolation', async () => {
  const mock = await createMockLlm({ script: twoStepScript })
  const { host, dock } = await setupHost(mock.url)
  const [a, b] = await Promise.all([createSession(host, dock, 'b21-multi-a'), createSession(host, dock, 'b21-multi-b')])
  try {
    a.agent.followup(host.userMessage('M3B21_SLOW multi-a'))
    b.agent.followup(host.userMessage('M3B21_SLOW multi-b'))
    await Promise.all([waitMockPrompt(mock, 'multi-a'), waitMockPrompt(mock, 'multi-b')])
    a.agent.steer(host.userMessage('M3B21_STEER_A'))
    b.agent.steer(host.userMessage('M3B21_STEER_B'))
    await Promise.all([a.agent.whenIdle(), b.agent.whenIdle()])
    const steers = (h) => h.agent.session.snapshotEvents().filter((e) => e.type === OPENCODE_CONTROL_RECORD_TYPE && e.data?.canonical === 'input.steered').map((e) => e.data.payload.text)
    assert.deepEqual(steers(a), ['M3B21_STEER_A'])
    assert.deepEqual(steers(b), ['M3B21_STEER_B'])
    assert.equal(eventsOf(a.agent, 'turn/end').length, 1)
    assert.equal(eventsOf(b.agent, 'turn/end').length, 1)
  } finally {
    await a.dispose().catch(() => {})
    await b.dispose().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})