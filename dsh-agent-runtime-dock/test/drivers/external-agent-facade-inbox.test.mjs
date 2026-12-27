import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

const available = hasDshPackages()
if (available) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createExternalAgentHandle, AgentBusyError } = available
  ? await import('../../src/runtime/external-agent-facade.mjs')
  : {}
const { foldInboxEvent, createInboxState } = await import('../../src/runtime/durable-inbox.mjs')
const { DriverCapabilityUnsupportedError } = await import('../../src/errors.mjs')

const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH 0.4 packages not found' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function idsOf(list) { return list.map((message) => message.id) }
function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('') : ''
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(5)
  }
  return predicate()
}

async function setup() {
  const host = await createTestHost()
  const mounted = await host.mountPlugin({
    management: { stateFile: path.join(host.root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  return host
}

function inboxEvents(host, id) {
  const events = []
  for (const type of ['agent/inbox/inserted', 'agent/inbox/claimed', 'agent/inbox/discarded']) {
    host.ctx.on(type, (payload) => {
      if (payload?.agent?.id !== id) return
      events.push({ type, messageId: payload.message?.id, turn: payload.turn })
    })
  }
  return events
}

function createControlledRuntime(options = {}) {
  const calls = []
  const gates = []
  const cancelCalls = []
  let activeTurn = null
  let turn = 0
  let disposeCalls = 0
  const runtime = {
    calls,
    gates,
    cancelCalls,
    get disposeCalls() { return disposeCalls },
    get activeTurn() { return activeTurn },
    async send(input) {
      calls.push({ kind: 'send', text: input.text, id: input.message?.id })
      if (options.sendReturns === true) return
      turn += 1
      activeTurn = turn
      await new Promise((resolve) => gates.push(resolve))
      if (activeTurn === turn) activeTurn = null
    },
    async steer(input) { calls.push({ kind: 'steer', text: input.text, id: input.message?.id }) },
    async inject(input) { calls.push({ kind: 'inject', text: input.text, id: input.message?.id }) },
    async cancel(cause, cancelOptions) {
      cancelCalls.push({ cause, options: cancelOptions })
      activeTurn = null
      for (const resolve of gates.splice(0)) resolve()
    },
    async dispose() {
      disposeCalls += 1
      activeTurn = null
      for (const resolve of gates.splice(0)) resolve()
    },
    snapshot() {
      if (options.notReady === true) return { activeTurnId: null }
      return { activeTurnId: activeTurn, queryActive: activeTurn !== null }
    },
  }
  if (options.withoutSteer === true) delete runtime.steer
  if (options.withoutInject === true) delete runtime.inject
  return runtime
}

function makeHandle(host, id, runtime, extra = {}) {
  return createExternalAgentHandle({
    loopCtx: host.ctx,
    ownerCtx: host.ctx,
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model: 'ping' },
    driverRuntime: runtime,
    driverId: 'fake-external',
    link: { runtimeKind: 'fake-external', nativeSessionId: 'native-' + id },
    ...extra,
  })
}

dshTest('T-F1 inbox command API: durable splices, events, official projection agreement, duplicate/out-of-range guards', async () => {
  const host = await setup()
  let handle
  try {
    const runtime = createControlledRuntime({ notReady: true })
    handle = await makeHandle(host, 'sess-inbox-api', runtime)
    const facade = handle.agent
    const events = inboxEvents(host, 'sess-inbox-api')
    const a = host.userMessage('A')
    const b = host.userMessage('B')
    const c = host.userMessage('C')
    const d = host.userMessage('D')
    const c2 = host.userMessage('C2')
    const e = host.userMessage('E')
    const f = host.userMessage('F')

    assert.deepEqual(facade.inbox.nextTurn, [])
    assert.deepEqual(facade.inbox.nextStep, [])
    assert.equal(facade.status, 'idle')

    // append + prepend + splice + replace + remove
    facade.inbox.append('next-turn', a)
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [a.id])
    assert.equal(Object.isFrozen(facade.inbox.nextTurn), true, 'nextTurn is a read-only snapshot')
    assert.throws(() => { facade.inbox.nextTurn.push(a) }, TypeError)
    facade.inbox.prepend('next-turn', b)
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [b.id, a.id])
    const removed = facade.inbox.splice('next-turn', 1, 1, [c, d])
    assert.deepEqual(idsOf(removed), [a.id])
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [b.id, c.id, d.id])
    assert.equal(facade.inbox.replace(c.id, c2), true)
    assert.equal(facade.inbox.replace('missing', c2), false)
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [b.id, c2.id, d.id])
    assert.equal(facade.inbox.remove(b.id), true)
    assert.equal(facade.inbox.remove(b.id), false)
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [c2.id, d.id])

    // Standard splice normalization: negative offset, out-of-range start/deleteCount.
    facade.inbox.splice('next-turn', -1, 0, [e])
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [c2.id, e.id, d.id])
    facade.inbox.splice('next-turn', 999, 100, [f])
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [c2.id, e.id, d.id, f.id])
    facade.inbox.splice('next-turn', 1, 999, [])
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [c2.id])

    // Duplicate identities are rejected before anything enters the log.
    const before = facade.session.snapshotEvents().length
    assert.throws(() => facade.inbox.append('next-turn', c2), (error) => error?.code === 'INBOX_MESSAGE_DUPLICATE')
    assert.throws(() => facade.inbox.prepend('next-step', c2), (error) => error?.code === 'INBOX_MESSAGE_DUPLICATE')
    assert.throws(() => facade.inbox.splice('next-turn', 0, 0, [c2]), (error) => error?.code === 'INBOX_MESSAGE_DUPLICATE')
    assert.equal(facade.session.snapshotEvents().length, before, 'duplicate rejection writes no event')
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [c2.id])
    assert.throws(() => facade.inbox.append('bogus', a), (error) => error?.code === 'INBOX_TARGET_INVALID')

    // clear() removes next-step before next-turn and emits discarded for each message.
    const ctx = host.userMessage('ctx')
    const t2 = host.userMessage('t2')
    facade.inbox.append('next-step', ctx)
    facade.inbox.append('next-turn', t2)
    events.length = 0
    facade.inbox.clear()
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [])
    assert.deepEqual(idsOf(facade.inbox.nextStep), [])
    assert.deepEqual(events.map((e) => [e.type, e.messageId]), [
      ['agent/inbox/discarded', ctx.id],
      ['agent/inbox/discarded', c2.id],
      ['agent/inbox/discarded', t2.id],
    ])

    // The durable log only uses the known agent/inbox/spliced event with the official shape.
    const splices = facade.session.snapshotEvents().filter((event) => event.type === 'agent/inbox/spliced')
    assert.ok(splices.length > 0)
    for (const event of splices) {
      assert.equal(event.type, 'agent/inbox/spliced')
      assert.ok(event.data.target === 'next-turn' || event.data.target === 'next-step')
      assert.ok(Number.isSafeInteger(event.data.start) && event.data.start >= 0)
      assert.ok(Array.isArray(event.data.inserted))
      if (event.data.outcome !== undefined) assert.equal(event.data.outcome, 'canceled')
    }
    assert.deepEqual(splices[0].data.target, 'next-turn')
    assert.equal(splices[0].data.start, 0)
    assert.equal(splices[0].data.inserted[0].id, a.id)

    // The host-registered inbox projection folds the same log without error and agrees.
    const finalA = host.userMessage('final-a')
    const finalB = host.userMessage('final-b')
    facade.inbox.append('next-turn', finalA)
    facade.inbox.append('next-step', finalB)
    const projection = host.ctx.sessionProjections.getProjections(facade.session, ['inbox'])
    assert.equal(projection.meta.inbox?.error, false, 'official inbox projection folded every splice')
    assert.deepEqual(projection.values.inbox['next-turn'].map((m) => m.id), idsOf(facade.inbox.nextTurn))
    assert.deepEqual(projection.values.inbox['next-step'].map((m) => m.id), idsOf(facade.inbox.nextStep))
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [finalA.id])
    assert.deepEqual(idsOf(facade.inbox.nextStep), [finalB.id])
    assert.equal(facade.status, 'idle', 'inbox mutations without wake never start a turn')
    assert.equal(runtime.calls.length, 0)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('T-F1 stale client steer: restored next-step user prompt with rpcId is discarded, not injected into a later turn', async () => {
  const host = await setup()
  let handle
  try {
    const id = 'sess-inbox-stale-steer'
    const events = inboxEvents(host, id)
    const runtime1 = createControlledRuntime()
    handle = await makeHandle(host, id, runtime1)
    const stale = { ...host.userMessage('stale-opencode-request'), id: 'msg_stale_steer', source: { kind: 'user', rpcId: 'rpc-stale-steer', clientTimeZone: 'Asia/Shanghai' } }
    const context = host.userMessage('parked-inject-context')
    handle.agent.inbox.append('next-step', stale)
    handle.agent.inbox.append('next-step', context)
    await handle.dispose()
    handle = undefined
    events.length = 0

    const data = await host.ctx.sessionData.open(id, { mode: 'write' })
    const runtime2 = createControlledRuntime()
    handle = await makeHandle(host, id, runtime2, { data, prepareMode: 'restore' })
    assert.deepEqual(idsOf(handle.agent.inbox.nextStep), [context.id], 'stale client steer is discarded; non-client next-step context stays parked')
    assert.deepEqual(events.filter((e) => e.type === 'agent/inbox/discarded').map((e) => e.messageId), [stale.id])
    assert.equal(runtime2.calls.length, 0, 'discarding a restored steer never wakes a turn')

    handle.agent.followup(host.userMessage('new question'))
    assert.deepEqual(runtime2.calls.slice(0, 1).map((c) => [c.kind, c.text]), [['send', 'new question']])
    assert.ok(await waitFor(() => runtime2.calls.some((c) => c.kind === 'inject' && c.text === 'parked-inject-context')))
    assert.equal(runtime2.calls.some((c) => c.text === 'stale-opencode-request'), false, 'the stale user steer is never delivered into the new turn')
    runtime2.gates.shift()?.()
    await handle.agent.whenIdle()
    await handle.dispose()
    handle = undefined
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('T-F2 stale steer: a failed in-turn steer is not replayed into a later user turn after auto-continue fails', async () => {
  const host = await setup()
  let handle
  try {
    const id = 'sess-inbox-stale-steer-live'
    const runtime = createControlledRuntime()
    const originalSend = runtime.send
    runtime.send = async (input) => {
      if (input.text === 'stale-primary') throw new Error('stale auto-continue could not start')
      return originalSend(input)
    }
    runtime.steer = async (input) => {
      runtime.calls.push({ kind: 'steer-failed', text: input.text, id: input.message?.id })
      throw new Error('steer delivery failed')
    }
    handle = await makeHandle(host, id, runtime)
    const events = inboxEvents(host, id)
    const primary = { ...host.userMessage('stale-primary'), id: 'msg_stale_primary', source: { kind: 'user', rpcId: 'rpc-stale-primary' } }
    const secondary = { ...host.userMessage('stale-secondary'), id: 'msg_stale_secondary', source: { kind: 'user', rpcId: 'rpc-stale-secondary' } }
    handle.agent.followup(host.userMessage('first'))
    handle.agent.steer(primary)
    handle.agent.steer(secondary)
    assert.ok(await waitFor(() => runtime.calls.some((c) => c.kind === 'steer-failed' && c.text === 'stale-primary')))
    runtime.gates.shift()?.()
    assert.ok(await waitFor(() => handle.agent.status === 'idle'))
    assert.deepEqual(idsOf(handle.agent.inbox.nextStep), [secondary.id], 'secondary remains parked after the failed auto-continue')
    events.length = 0

    handle.agent.followup(host.userMessage('fresh'))
    assert.deepEqual(runtime.calls.filter((c) => c.kind === 'send').map((c) => c.text), ['first', 'fresh'])
    assert.equal(runtime.calls.some((c) => c.text === 'stale-secondary'), false, 'the parked steer is not replayed into the fresh turn')
    assert.deepEqual(events.filter((e) => e.type === 'agent/inbox/discarded').map((e) => e.messageId), [secondary.id])
    assert.deepEqual(idsOf(handle.agent.inbox.nextStep), [])
    runtime.gates.shift()?.()
    await handle.agent.whenIdle()
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

test('T-F1 inbox fold: malformed persisted splices are rejected and claim states settle on turn boundaries', () => {
  const base = createInboxState()
  const msg = (id) => ({ id, role: 'user', content: [{ type: 'text', text: id }], source: { kind: 'user' } })
  assert.throws(() => foldInboxEvent(base, { type: 'agent/inbox/spliced', seq: 3, data: { target: 'next-turn', start: 2, inserted: [msg('x')] } }), /invalid persisted inbox splice at session seq 3/)
  assert.throws(() => foldInboxEvent(base, { type: 'agent/inbox/spliced', seq: 4, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } }), /invalid persisted inbox splice at session seq 4/)
  const x = msg('x')
  const y = msg('y')
  let state = foldInboxEvent(base, { type: 'agent/inbox/spliced', seq: 0, data: { target: 'next-turn', start: 0, inserted: [x] } })
  assert.throws(() => foldInboxEvent(state, { type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-step', start: 0, inserted: [{ ...y, id: 'x' }] } }), /invalid persisted inbox splice/)
  assert.equal(state.queues['next-turn'].length, 1, 'failed fold leaves the prefix untouched')
  // Claim without outcome, then interrupted turn end -> claim moves to interrupted.
  state = foldInboxEvent(state, { type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } })
  assert.deepEqual(state.claim.pending.map((m) => m.id), ['x'])
  state = foldInboxEvent(state, { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } })
  assert.deepEqual(state.claim.pending, [])
  assert.deepEqual(state.claim.interrupted.map((m) => m.id), ['x'])
  // step/start clears pending claims; completed turn end clears interrupted claims.
  let state2 = foldInboxEvent(base, { type: 'agent/inbox/spliced', seq: 0, data: { target: 'next-step', start: 0, inserted: [y] } })
  state2 = foldInboxEvent(state2, { type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } })
  state2 = foldInboxEvent(state2, { type: 'step/start', data: { turn: 1, step: 1 } })
  assert.deepEqual(state2.claim.pending, [])
  // Canceled removal never records a claim.
  let state3 = foldInboxEvent(base, { type: 'agent/inbox/spliced', seq: 0, data: { target: 'next-turn', start: 0, inserted: [x] } })
  state3 = foldInboxEvent(state3, { type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } })
  assert.deepEqual(state3.claim.pending, [])
})

dshTest('T-F1 persistence: queued inbox survives dispose/reopen; interrupted claims return to next-turn', async () => {
  const host = await setup()
  let handle
  try {
    const id = 'sess-inbox-restart'
    const runtime1 = createControlledRuntime({ notReady: true })
    handle = await makeHandle(host, id, runtime1)
    const queuedTurn = host.userMessage('queued-turn')
    const queuedStep = host.userMessage('queued-step')
    handle.agent.inbox.append('next-turn', queuedTurn)
    handle.agent.inbox.append('next-step', queuedStep)
    assert.equal(handle.agent.status, 'idle')
    await handle.dispose()
    handle = undefined

    const data = await host.ctx.sessionData.open(id, { mode: 'write' })
    const runtime2 = createControlledRuntime()
    handle = await makeHandle(host, id, runtime2, { data, prepareMode: 'restore' })
    assert.deepEqual(idsOf(handle.agent.inbox.nextTurn), [queuedTurn.id])
    assert.deepEqual(idsOf(handle.agent.inbox.nextStep), [queuedStep.id])
    assert.equal(handle.agent.status, 'idle')
    assert.equal(runtime2.calls.length, 0, 'restored inbox does not auto-wake a new turn')

    // A later follow-up wakes the restored queues; the next-turn item runs first.
    const wake = host.userMessage('wake-after-restart')
    handle.agent.followup(wake)
    assert.deepEqual(runtime2.calls.slice(0, 1).map((c) => [c.kind, c.text]), [['send', 'queued-turn']])
    await waitFor(() => runtime2.calls.some((c) => c.kind === 'inject' && c.text === 'queued-step'))
    assert.ok(runtime2.calls.some((c) => c.kind === 'inject' && c.text === 'queued-step'), 'restored next-step input is consumed by the woken turn')
    runtime2.gates.shift()?.()
    await waitFor(() => runtime2.calls.filter((c) => c.kind === 'send').length === 2)
    assert.deepEqual(runtime2.calls.filter((c) => c.kind === 'send').map((c) => c.text), ['queued-turn', 'wake-after-restart'])
    runtime2.gates.shift()?.()
    await handle.agent.whenIdle()
    assert.equal(handle.agent.status, 'idle')
    assert.deepEqual(idsOf(handle.agent.inbox.nextTurn), [])
    assert.deepEqual(idsOf(handle.agent.inbox.nextStep), [])
    await handle.dispose()
    handle = undefined

    // Crash-orphaned claims: a claim removed from next-turn with no step/start,
    // closed by an interrupted turn end, is returned to next-turn on the next open.
    const id2 = 'sess-inbox-interrupted'
    const runtime3 = createControlledRuntime({ notReady: true })
    handle = await makeHandle(host, id2, runtime3)
    const orphan = host.userMessage('orphan-claim')
    handle.agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [orphan] })
    handle.agent.session.append('turn/start', { turn: 1 })
    handle.agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    handle.agent.session.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
    assert.deepEqual(idsOf(handle.agent.inbox.nextTurn), [])
    await handle.dispose()
    handle = undefined
    const data2 = await host.ctx.sessionData.open(id2, { mode: 'write' })
    handle = await makeHandle(host, id2, createControlledRuntime({ notReady: true }), { data: data2, prepareMode: 'restore' })
    assert.deepEqual(idsOf(handle.agent.inbox.nextTurn), [orphan.id], 'interrupted claim is restored to the next-turn head')
    assert.deepEqual(idsOf(handle.agent.inbox.nextStep), [])
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
