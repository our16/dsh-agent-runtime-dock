import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

const available = hasDshPackages()
if (available) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createExternalAgentHandle, AgentBusyError } = available
  ? await import('../../src/runtime/external-agent-facade.mjs')
  : {}
const { DriverCapabilityUnsupportedError } = await import('../../src/errors.mjs')

const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH 0.4 packages not found' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function idsOf(list) { return list.map((message) => message.id) }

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
    boundMaxTokens() {
      const source = runtime.ctx?.modelConfig ?? runtime.ctx?.modelBinding
      if (source === null || typeof source !== 'object') return undefined
      const model = source.model !== null && typeof source.model === 'object' ? source.model : source
      const value = model?.parameters?.maxTokens
      return Number.isSafeInteger(value) && value > 0 ? value : undefined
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

dshTest('T-F2 routing: followup FIFO, steer/inject delivery, idle inject parked until wake, whenIdle tracks replacement turns', async () => {
  const host = await setup()
  let handle
  try {
    const runtime = createControlledRuntime()
    handle = await makeHandle(host, 'sess-routing', runtime)
    const facade = handle.agent
    const events = inboxEvents(host, 'sess-routing')
    const ctx1 = host.userMessage('ctx-1')
    const first = host.userMessage('first')
    const second = host.userMessage('second')
    const steer1 = host.userMessage('steer-1')
    const ctx2 = host.userMessage('ctx-2')

    // Idle inject: durable next-step input, no wake, no runtime call.
    facade.inject(ctx1)
    assert.equal(facade.status, 'idle')
    assert.equal(runtime.calls.length, 0)
    assert.deepEqual(idsOf(facade.inbox.nextStep), [ctx1.id])
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [])
    assert.deepEqual(events.map((e) => [e.type, e.messageId]), [['agent/inbox/inserted', ctx1.id]])

    // followup opens turn 1 with the next-turn head and consumes parked next-step input.
    facade.followup(first)
    assert.equal(facade.status, 'running')
    assert.deepEqual(runtime.calls[0] && [runtime.calls[0].kind, runtime.calls[0].text], ['send', 'first'], 'the waking primary is delivered through send first')
    assert.ok(await waitFor(() => runtime.calls.some((c) => c.kind === 'inject' && c.text === 'ctx-1')))
    assert.deepEqual(runtime.calls.map((c) => [c.kind, c.text]), [['send', 'first'], ['inject', 'ctx-1']])
    assert.deepEqual(idsOf(facade.inbox.nextStep), [])
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [])
    assert.ok(await waitFor(() => events.filter((e) => e.type === 'agent/inbox/claimed').length === 2))
    assert.deepEqual(events.filter((e) => e.type === 'agent/inbox/claimed').map((e) => [e.messageId, e.turn]), [[first.id, 1], [ctx1.id, 1]])

    // followup while running queues; it does not start a concurrent send.
    facade.followup(second)
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [second.id])
    assert.equal(runtime.calls.filter((c) => c.kind === 'send').length, 1)

    // steer while running is delivered into the live turn; inject likewise (without waking).
    facade.steer(steer1)
    assert.ok(await waitFor(() => runtime.calls.some((c) => c.kind === 'steer' && c.text === 'steer-1')))
    facade.inject(ctx2)
    assert.ok(await waitFor(() => runtime.calls.some((c) => c.kind === 'inject' && c.text === 'ctx-2')))
    assert.deepEqual(runtime.calls.map((c) => [c.kind, c.text]), [['send', 'first'], ['inject', 'ctx-1'], ['steer', 'steer-1'], ['inject', 'ctx-2']])
    assert.deepEqual(idsOf(facade.inbox.nextStep), [])
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [second.id])
    // Next-step deliveries are claimed and recorded as user/message for the
    // transcript (mirrors AgentLoop.step). The primary send() message is owned
    // by each Driver's beginTurn projection, not the fake runtime used here.
    assert.deepEqual(
      facade.session.snapshotEvents().filter((e) => e.type === 'user/message').map((e) => e.data.id),
      [ctx1.id, steer1.id, ctx2.id],
    )

    // whenIdle does not settle while the queued follow-up is still pending/running.
    let idleResolved = false
    const idlePromise = facade.whenIdle().then(() => { idleResolved = true })
    await sleep(20)
    assert.equal(idleResolved, false)
    runtime.gates.shift()?.()
    assert.ok(await waitFor(() => runtime.calls.filter((c) => c.kind === 'send').length === 2))
    assert.deepEqual(runtime.calls.filter((c) => c.kind === 'send').map((c) => c.text), ['first', 'second'])
    assert.equal(facade.status, 'running')
    assert.equal(idleResolved, false)
    assert.ok(await waitFor(() => events.some((e) => e.type === 'agent/inbox/claimed' && e.messageId === second.id)))
    assert.equal(events.find((e) => e.type === 'agent/inbox/claimed' && e.messageId === second.id).turn, 2)
    runtime.gates.shift()?.()
    await idlePromise
    assert.equal(facade.status, 'idle')
    assert.equal(idleResolved, true)
    assert.equal(runtime.gates.length, 0)
    assert.equal(facade.inbox.hasPending, false)
    assert.deepEqual(
      facade.session.snapshotEvents().filter((e) => e.type === 'user/message').map((e) => e.data.id),
      [ctx1.id, steer1.id, ctx2.id],
      'steer/inject messages are recorded exactly once across the turn',
    )
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('T-F2 send matrix: legal (target, wakeup) combinations, invalid combinations, step-capability refusal', async () => {
  const host = await setup()
  let handle
  try {
    const runtime = createControlledRuntime()
    handle = await makeHandle(host, 'sess-send-matrix', runtime)
    const facade = handle.agent
    const bad = host.userMessage('bad')
    assert.throws(() => facade.send(bad, 'bogus', true), (e) => e instanceof DriverCapabilityUnsupportedError)
    assert.throws(() => facade.send(bad, 'next-turn', 'yes'), (e) => e instanceof DriverCapabilityUnsupportedError)
    assert.throws(() => facade.send(bad, 'next-step', undefined), (e) => e instanceof DriverCapabilityUnsupportedError)
    assert.deepEqual(facade.inbox.nextTurn, [])
    assert.deepEqual(facade.inbox.nextStep, [])
    // Legacy plain messages without an id are accepted on a synthesized copy.
    const legacy = { role: 'user', content: [{ type: 'text', text: 'no-id' }], source: { kind: 'user' } }
    facade.inject(legacy)
    assert.equal('id' in legacy, false, 'caller message is not mutated')
    assert.equal(facade.inbox.nextStep.length, 1)
    assert.match(facade.inbox.nextStep[0].id, /^msg_ext_/)
    facade.inbox.clear()

    // next-turn + no wake: queues without starting a turn.
    const nt = host.userMessage('nt')
    facade.send(nt, 'next-turn', false)
    assert.equal(facade.status, 'idle')
    assert.equal(runtime.calls.length, 0)
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [nt.id])
    // next-step + no wake == inject: queues, never starts a turn.
    const ns = host.userMessage('ns')
    facade.send(ns, 'next-step', false)
    assert.equal(facade.status, 'idle')
    assert.equal(runtime.calls.length, 0)
    assert.deepEqual(idsOf(facade.inbox.nextStep), [ns.id])
    // next-turn + wake == followup: opens a turn; FIFO primary is the older nt, then ns is injected.
    const wake = host.userMessage('wake')
    facade.send(wake, 'next-turn', true)
    assert.equal(facade.status, 'running')
    assert.deepEqual(runtime.calls.slice(0, 1).map((c) => [c.kind, c.text]), [['send', 'nt']])
    assert.ok(await waitFor(() => runtime.calls.some((c) => c.kind === 'inject' && c.text === 'ns')))
    assert.deepEqual(runtime.calls.map((c) => [c.kind, c.text]), [['send', 'nt'], ['inject', 'ns']])
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [wake.id])
    runtime.gates.shift()?.()
    assert.ok(await waitFor(() => runtime.calls.filter((c) => c.kind === 'send').length === 2))
    assert.equal(runtime.calls.filter((c) => c.kind === 'send').at(-1).text, 'wake')
    runtime.gates.shift()?.()
    await facade.whenIdle()
    assert.equal(facade.status, 'idle')

    // next-step + wake == steer: on idle it opens a turn with that message as primary.
    const st = host.userMessage('steer-idle')
    facade.send(st, 'next-step', true)
    assert.equal(facade.status, 'running')
    assert.equal(runtime.calls.filter((c) => c.kind === 'send').at(-1).text, 'steer-idle')
    runtime.gates.shift()?.()
    await facade.whenIdle()
    assert.equal(facade.status, 'idle')

    // Capability refusal: no inject -> reject; no steer while running -> reject, never rewrite to followup.
    const runtime2 = createControlledRuntime({ withoutInject: true, withoutSteer: true })
    const handle2 = await makeHandle(host, 'sess-send-refuse', runtime2)
    try {
      const f2 = handle2.agent
      assert.throws(() => f2.inject(host.userMessage('no-inject')), (e) => e instanceof DriverCapabilityUnsupportedError && e.details?.capability === 'lifecycle.inject')
      assert.throws(() => f2.send(host.userMessage('no-inject-send'), 'next-step', false), (e) => e instanceof DriverCapabilityUnsupportedError)
      f2.followup(host.userMessage('active'))
      assert.equal(f2.status, 'running')
      assert.throws(() => f2.steer(host.userMessage('no-steer')), (e) => e instanceof DriverCapabilityUnsupportedError && e.details?.capability === 'lifecycle.steer')
      assert.equal(f2.inbox.nextStep.length, 0)
      runtime2.gates.shift()?.()
      await f2.whenIdle()
    } finally {
      await handle2.dispose().catch(() => {})
    }
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('T-F2 cancel: default clears next-step then next-turn, first cause wins, keepInbox preserves, idle cancel does not arm later work', async () => {
  const host = await setup()
  let handle
  try {
    const runtime = createControlledRuntime({ notReady: true })
    handle = await makeHandle(host, 'sess-cancel-default', runtime)
    const facade = handle.agent
    const events = inboxEvents(host, 'sess-cancel-default')
    const t1 = host.userMessage('t1')
    const t2 = host.userMessage('t2')
    const s1 = host.userMessage('s1')
    const inj = host.userMessage('inj')
    facade.followup(t1)
    assert.equal(facade.status, 'running')
    facade.steer(s1)
    facade.inject(inj)
    facade.followup(t2)
    await sleep(15)
    assert.deepEqual(idsOf(facade.inbox.nextStep), [s1.id, inj.id])
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [t2.id])
    events.length = 0
    facade.cancel({ kind: 'user' })
    assert.deepEqual(facade.inbox.nextStep, [])
    assert.deepEqual(facade.inbox.nextTurn, [])
    assert.deepEqual(events.map((e) => [e.type, e.messageId]), [
      ['agent/inbox/discarded', s1.id],
      ['agent/inbox/discarded', inj.id],
      ['agent/inbox/discarded', t2.id],
    ])
    assert.equal(runtime.cancelCalls.length, 1)
    assert.deepEqual(runtime.cancelCalls[0].cause, { kind: 'user' })
    assert.deepEqual(facade._phase.abort.signal.reason, { kind: 'user' })
    // First cause wins for the active activity; a later cancel cannot reclassify it.
    facade.cancel({ kind: 'parent' })
    assert.deepEqual(facade._phase.abort.signal.reason, { kind: 'user' })
    await facade.whenIdle()
    assert.equal(facade.status, 'idle')
    await handle.dispose()
    handle = undefined

    // keepInbox: abort active work but preserve both queues and emit no discarded.
    const runtimeKeep = createControlledRuntime({ notReady: true })
    handle = await makeHandle(host, 'sess-cancel-keep', runtimeKeep)
    const fk = handle.agent
    const evk = inboxEvents(host, 'sess-cancel-keep')
    const k1 = host.userMessage('k1')
    const k2 = host.userMessage('k2')
    const ks = host.userMessage('ks')
    fk.followup(k1)
    await sleep(15)
    fk.followup(k2)
    fk.steer(ks)
    await sleep(15)
    assert.deepEqual(idsOf(fk.inbox.nextTurn), [k2.id])
    assert.deepEqual(idsOf(fk.inbox.nextStep), [ks.id])
    evk.length = 0
    fk.cancel({ kind: 'user' }, { keepInbox: true })
    assert.equal(runtimeKeep.cancelCalls.length, 1)
    assert.deepEqual(runtimeKeep.cancelCalls[0].options, { keepInbox: true })
    assert.deepEqual(idsOf(fk.inbox.nextTurn), [k2.id])
    assert.deepEqual(idsOf(fk.inbox.nextStep), [ks.id])
    assert.equal(evk.filter((e) => e.type === 'agent/inbox/discarded').length, 0)
    await fk.whenIdle()
    assert.equal(fk.status, 'idle')
    await handle.dispose()
    handle = undefined

    // No active activity: no runtime cancel, later work is not armed/cancelled.
    const runtimeIdle = createControlledRuntime({ notReady: true })
    handle = await makeHandle(host, 'sess-cancel-idle', runtimeIdle)
    const fi = handle.agent
    fi.inject(host.userMessage('park-ctx'))
    fi.send(host.userMessage('park-turn'), 'next-turn', false)
    assert.equal(fi.inbox.nextStep.length, 1)
    assert.equal(fi.inbox.nextTurn.length, 1)
    fi.cancel({ kind: 'user' })
    assert.equal(runtimeIdle.cancelCalls.length, 0)
    assert.equal(fi.status, 'idle')
    await fi.whenIdle()
    assert.equal(await fi.runMaintenance(async (signal) => { assert.equal(signal.aborted, false); return 'ok' }), 'ok')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('T-F2 cancel: waking input submitted after abort is queued for the next turn and runs once activity converges', async () => {
  const host = await setup()
  let handle
  try {
    const runtime = createControlledRuntime({ notReady: true })
    handle = await makeHandle(host, 'sess-cancel-wake-after', runtime)
    const facade = handle.agent
    facade.followup(host.userMessage('aborted-turn'))
    assert.equal(facade.status, 'running')
    facade.cancel({ kind: 'user' })
    const late = host.userMessage('late-followup')
    // Submitted after the abort, before the aborted activity has converged.
    facade.followup(late)
    assert.ok(await waitFor(() => runtime.calls.some((c) => c.kind === 'send' && c.text === 'late-followup')))
    assert.deepEqual(runtime.calls.filter((c) => c.kind === 'send').map((c) => c.text), ['aborted-turn', 'late-followup'])
    assert.equal(facade.status, 'running')
    runtime.gates.shift()?.()
    await facade.whenIdle()
    assert.equal(facade.status, 'idle')
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [])
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
dshTest('T-F2 cancel: queue-write failure still aborts active work; disposed cause routes through dispose', async () => {
  const host = await setup()
  let handle
  try {
    const runtime = createControlledRuntime({ notReady: true })
    handle = await makeHandle(host, 'sess-cancel-write-fail', runtime)
    const facade = handle.agent
    facade.followup(host.userMessage('t1'))
    assert.equal(facade.status, 'running')
    facade._inbox.clear = () => { throw new Error('INBOX_WRITE_FAILED') }
    assert.throws(() => facade.cancel({ kind: 'user' }), /INBOX_WRITE_FAILED/)
    assert.equal(runtime.cancelCalls.length, 1, 'runtime abort still runs when queue write fails')
    assert.equal(facade._phase.abort.signal.aborted, true)
    await facade.whenIdle()
    assert.equal(facade.status, 'idle')
    await handle.dispose()
    handle = undefined

    const runtimeDisposed = createControlledRuntime({ notReady: true })
    handle = await makeHandle(host, 'sess-cancel-disposed', runtimeDisposed)
    const fd = handle.agent
    fd.followup(host.userMessage('d1'))
    fd.followup(host.userMessage('d2'))
    await sleep(15)
    fd.cancel({ kind: 'disposed' })
    await fd.whenIdle()
    assert.equal(fd._disposed, true)
    assert.equal(runtimeDisposed.disposeCalls, 1)
    assert.equal(fd.status, 'idle')
    assert.equal(fd.inbox.hasPending, false, 'disposed cancel clears pending input by default')
    await fd.whenIdle()
    await handle.dispose()
    assert.equal(runtimeDisposed.disposeCalls, 1, 'dispose stays idempotent')
    handle = undefined
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('T-F3 runMaintenance: claims true idle synchronously, status stays idle, wake input waits, result/rejection preserved', async () => {
  const host = await setup()
  let handle
  try {
    const runtime = createControlledRuntime()
    handle = await makeHandle(host, 'sess-maint', runtime)
    const facade = handle.agent
    let started = false
    let taskSignal
    const release = Promise.withResolvers()
    const task = facade.runMaintenance(async (signal) => {
      started = true
      taskSignal = signal
      await release.promise
      return { ok: 1 }
    })
    assert.equal(started, true, 'task starts synchronously after the idle phase is claimed')
    assert.equal(facade.status, 'idle')
    assert.equal(taskSignal.aborted, false)
    let busyError
    try { facade.runMaintenance(async () => 'second') } catch (error) { busyError = error }
    assert.ok(busyError instanceof AgentBusyError)
    assert.equal(busyError.code, 'AGENT_BUSY')
    let taskSettled = false
    task.then(() => { taskSettled = true }, () => { taskSettled = true })
    await sleep(10)
    assert.equal(taskSettled, false)

    const wake = host.userMessage('wake-after-maintenance')
    facade.followup(wake)
    assert.equal(facade.status, 'idle', 'status stays idle during maintenance')
    assert.equal(runtime.calls.length, 0, 'waking input stays in the inbox during maintenance')
    assert.deepEqual(idsOf(facade.inbox.nextTurn), [wake.id])
    let idleResolved = false
    const idlePromise = facade.whenIdle().then(() => { idleResolved = true })
    await sleep(15)
    assert.equal(idleResolved, false)

    release.resolve()
    assert.deepEqual(await task, { ok: 1 })
    assert.ok(await waitFor(() => runtime.calls.some((c) => c.kind === 'send' && c.text === 'wake-after-maintenance')))
    assert.equal(facade.status, 'running')
    assert.equal(idleResolved, false)
    runtime.gates.shift()?.()
    await idlePromise
    assert.equal(facade.status, 'idle')
    assert.equal(idleResolved, true)

    // Rejection and synchronous throw are preserved verbatim; idle is released.
    const boom = new Error('maintenance boom')
    await assert.rejects(() => facade.runMaintenance(async () => { throw boom }), (error) => error === boom)
    assert.equal(facade.status, 'idle')
    await assert.rejects(() => facade.runMaintenance(() => { throw new Error('sync boom') }), /sync boom/)
    assert.equal(await facade.runMaintenance(async () => 'again'), 'again')
    assert.equal(facade.status, 'idle')
    await facade.whenIdle()
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('T-F3 maintenance: busy while running, cancel aborts once without arming later tasks, dispose aborts with disposed cause', async () => {
  const host = await setup()
  let handle
  try {
    const runtime = createControlledRuntime()
    handle = await makeHandle(host, 'sess-maint-control', runtime)
    const facade = handle.agent
    assert.equal((await facade.runMaintenance(async () => 'warmup')), 'warmup')

    // Busy while a turn is active; the task is never invoked.
    facade.followup(host.userMessage('busy-turn'))
    let invoked = false
    assert.throws(() => facade.runMaintenance(async () => { invoked = true }), (error) => error instanceof AgentBusyError && error.code === 'AGENT_BUSY')
    assert.equal(invoked, false)
    runtime.gates.shift()?.()
    await facade.whenIdle()
    assert.equal(facade.status, 'idle')

    // Cancel aborts the maintenance signal exactly once with the first cause.
    let abortCount = 0
    let abortReason
    const first = facade.runMaintenance((signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        abortCount += 1
        abortReason = signal.reason
        resolve('aborted-task')
      }, { once: true })
    }))
    assert.equal(facade.status, 'idle')
    facade.cancel({ kind: 'user' })
    assert.equal(abortCount, 1)
    assert.deepEqual(abortReason, { kind: 'user' })
    assert.equal(await first, 'aborted-task')
    await facade.whenIdle()
    assert.equal(facade.status, 'idle')
    facade.cancel({ kind: 'parent' })
    assert.equal(abortCount, 1, 'a later cancel does not re-abort a settled task')

    // Cancel did not arm the next maintenance task: it gets a fresh live signal.
    let secondSignal
    assert.equal(await facade.runMaintenance(async (signal) => { secondSignal = signal; return 'second' }), 'second')
    assert.equal(secondSignal.aborted, false)

    // Dispose aborts active maintenance with the disposed cause and waits for it.
    let disposeSignal
    const disposing = facade.runMaintenance((signal) => new Promise((resolve) => {
      disposeSignal = signal
      signal.addEventListener('abort', () => resolve('disposed-task'), { once: true })
    }))
    await facade.dispose()
    assert.equal(disposeSignal.aborted, true)
    assert.deepEqual(disposeSignal.reason, { kind: 'disposed' })
    assert.equal(await disposing, 'disposed-task')
    assert.equal(facade.status, 'idle')
    assert.equal(runtime.disposeCalls, 1)
    await handle.dispose()
    assert.equal(runtime.disposeCalls, 1, 'dispose is idempotent')
    handle = undefined
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('T-F4 live options: proxy reads model.current() and live Binding maxTokens without leaking secrets', async () => {
  const host = await setup()
  let handle
  try {
    const runtime = createControlledRuntime()
    runtime.ctx = {
      modelConfig: {
        providerId: 'p1',
        modelId: 'm1',
        parameters: { maxTokens: 4096 },
        credentials: { secretRef: 'ref', secret: 'SHOULD_NOT_LEAK' },
      },
    }
    let current = { provider: 'p1', model: 'm1', reasoningEffort: 'high' }
    const controller = {
      current: () => current === undefined ? undefined : { ...current },
      select: (selection) => { current = { ...selection } },
    }
    handle = await makeHandle(host, 'sess-options', runtime, {
      agentOptions: { provider: 'base-p', model: 'base-m', reasoningEffort: 'low', maxTokens: 111 },
      modelController: controller,
    })
    const facade = handle.agent
    const view = facade.options
    assert.equal(facade.options, view, 'options is one stable live view')
    assert.deepEqual(facade.options, { provider: 'p1', model: 'm1', reasoningEffort: 'high', maxTokens: 4096 })
    assert.deepEqual(Object.keys(facade.options).sort(), ['maxTokens', 'model', 'provider', 'reasoningEffort'])
    assert.equal(JSON.stringify(facade.options).includes('SHOULD_NOT_LEAK'), false)
    assert.equal(JSON.stringify(facade.options).includes('secret'), false)
    assert.throws(() => { facade.options.model = 'hacked' }, TypeError)

    controller.select({ provider: 'p2', model: 'm2' })
    assert.deepEqual(facade.options, { provider: 'p2', model: 'm2', maxTokens: 4096 }, 'selection changes update options live and drop old effort')
    assert.equal(view.model, 'm2', 'the stable view reflects the update')

    // Binding maxTokens is live after a committed switch; creation options are the fallback.
    runtime.ctx.modelConfig = { parameters: { maxTokens: 2048 } }
    assert.equal(facade.options.maxTokens, 2048)
    current = undefined
    assert.deepEqual(facade.options, { provider: 'base-p', model: 'base-m', reasoningEffort: 'low', maxTokens: 2048 })
    runtime.ctx.modelConfig = { parameters: {} }
    assert.equal(facade.options.maxTokens, 111)
    // Claude keeps the full binding on ctx.modelBinding and the model config on ctx.modelConfig.
    runtime.ctx.modelConfig = undefined
    runtime.ctx.modelBinding = { model: { parameters: { maxTokens: 3072 } } }
    assert.equal(facade.options.maxTokens, 3072)
    // OpenCode keeps the model config on ctx.modelBinding and updates it after a switch.
    runtime.ctx.modelBinding = { parameters: { maxTokens: 512 } }
    assert.equal(facade.options.maxTokens, 512)
    await handle.dispose()
    handle = undefined

    // Legacy drivers without a model controller keep creation-time options and refuse select.
    const legacy = createControlledRuntime()
    handle = await makeHandle(host, 'sess-options-legacy', legacy)
    const fl = handle.agent
    assert.deepEqual(fl.options, { provider: 'm1-ping', model: 'ping' })
    assert.equal(fl.model.current().model, 'ping')
    assert.throws(() => fl.model.select({ provider: 'm1-ping', model: 'ping' }), (error) => error instanceof DriverCapabilityUnsupportedError)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('T-F4 live options with the real Claude driver: binding-backed options follow a committed switch and ignore DSH default changes', async () => {
  const host = await createTestHost()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-facade-options-'))
  const { createFakeClaudeSdk, installClaudeTestModelServices, CLAUDE_TEST_MODEL_SECRET } = await import('../../test-support/claude.mjs')
  const modelState = await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk()
  let handle
  try {
    const mounted = await host.mountPlugin({
      claude: { sdk },
      management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
    })
    assert.equal(mounted.error, undefined)
    const dock = host.ctx.get('agentRuntimeDock')
    dock.selectDriver('sess-options-claude', 'claude')
    handle = await host.ctx.agents.create({
      sessionId: 'sess-options-claude',
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    assert.equal(handle.agent.options.provider, 'm1-ping')
    assert.equal(handle.agent.options.model, 'ping')
    assert.equal(handle.agent.options.maxTokens, 8192, 'maxTokens comes from the effective binding parameters')
    assert.equal(handle.agent.options.reasoningEffort, undefined)

    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    assert.equal(handle.agent.options.model, 'other-model', 'live selection is reflected before the next turn commits it')
    handle.agent.followup(host.userMessage('options switch turn'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.model, 'other-model')
    assert.equal(handle.agent.options.model, 'other-model')
    assert.equal(handle.agent.options.maxTokens, 8192)

    modelState.selection = { provider: 'm1-ping', model: 'third-model' }
    assert.equal(handle.agent.options.model, 'other-model', 'existing session does not follow DSH default changes')
    handle.agent.followup(host.userMessage('options after default change'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.model, 'other-model')
    assert.equal(handle.agent.options.model, 'other-model')

    assert.equal(JSON.stringify(handle.agent.options).includes(CLAUDE_TEST_MODEL_SECRET), false)
    assert.deepEqual(Object.keys(handle.agent.options).sort(), ['maxTokens', 'model', 'provider'])
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('capabilities: Claude and OpenCode declare lifecycle.maintenance after facade implementation', async () => {
  const { claudeCapabilities, claudeManifest } = await import('../../src/drivers/claude/capabilities.mjs')
  const { openCodeCapabilities, openCodeManifest } = await import('../../src/drivers/opencode/capabilities.mjs')
  const { buildCapabilityMatrix } = await import('../../src/runtime/capability-matrix.mjs')
  assert.equal(claudeCapabilities().lifecycle.maintenance, true)
  assert.equal(claudeCapabilities().lifecycle.steer, true)
  assert.equal(claudeCapabilities().lifecycle.inject, true)
  assert.equal(openCodeCapabilities().lifecycle.maintenance, true)
  assert.equal(openCodeCapabilities().lifecycle.steer, true)
  const matrix = buildCapabilityMatrix([claudeManifest(), openCodeManifest()])
  assert.ok(matrix.claude.supported.includes('lifecycle.maintenance'))
  assert.ok(matrix.opencode.supported.includes('lifecycle.maintenance'))
})
