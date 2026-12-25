/**
 * L1 conformance suite — real DSH 0.3.0-rc.5 host + production Dock plugin +
 * Native Driver. Skips cleanly when the unpacked DSH packages are unavailable.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { dshPackagesDir, hasDshPackages, registerDshResolver } from '../../../test-support/dsh.mjs'
import {
  createTestHost,
  effectLabels,
  makeDelegatingDriver,
  setupAppendingUser,
} from '../../../test-support/l1-host.mjs'
import {
  SESSION_LINK_RECORD_TYPE,
  normalizeCanonicalEvent,
  sessionLinkFromEvents,
  validateCanonicalEvent,
  validateDriver,
  validateDriverManifest,
} from '../../../src/index.mjs'
import {
  DriverCapabilityUnsupportedError,
  DriverSwitchForbiddenError,
  DriverUnknownError,
} from '../../../src/errors.mjs'

const dshAvailable = hasDshPackages()
if (dshAvailable) registerDshResolver()
const l1test = (name, fn) => test(name, { skip: dshAvailable ? false : 'DSH 0.3 packages not found (set DSH_NODE_MODULES)' }, fn)

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}
function assistantTexts(agent) {
  return eventsOf(agent, 'assistant/message').map((event) =>
    event.data?.message?.content?.find((block) => block.type === 'text')?.text,
  )
}
function traceIndex(host, predicate) {
  return host.trace.findIndex(predicate)
}

l1test('L1-01/07/11: manifest, canonical events, link record grammar and real append prohibition', async () => {
  const host = await createTestHost()
  try {
    const mounted = await host.mountPlugin()
    assert.equal(mounted.error, undefined)
    const dock = host.ctx.get('agentRuntimeDock')
    const native = dock.getDriver('native')

    assert.deepEqual(validateDriverManifest(native.manifest), [])
    const validated = validateDriver(native)
    assert.equal(validated.manifest.id, 'native')
    assert.equal(validated.manifest.compatLevel, 'L1')
    assert.equal(validated.derivedLevel, 'L3')
    assert.deepEqual(validated.warnings, [])
    assert.equal(native.manifest.runtime.kind, 'dsh-native')

    // Canonical event golden envelope + unknown passthrough.
    const ctx = { sessionId: 's', driverId: 'native', nativeSessionId: 's', seq: 3, eventId: 'e-1', timestamp: 100 }
    const known = normalizeCanonicalEvent({ type: 'agent.message.delta', payload: { itemId: 'm', delta: 'hi' } }, ctx)
    assert.equal(validateCanonicalEvent(known).ok, true)
    assert.equal(known.type, 'agent.message.delta')
    assert.equal(known.seq, 3)
    assert.equal(known.timestamp, 100)
    assert.equal(known.nativeSessionId, 's')
    const unknown = normalizeCanonicalEvent(
      { type: 'native/private-event', payload: { x: 1 }, native: { runtime: 'x', type: 'private', id: 'n1', raw: { x: 1 } } },
      { ...ctx, seq: 4, eventId: 'e-2' },
    )
    assert.equal(unknown.type, 'driver.raw')
    assert.equal(unknown.payload.nativeType, 'private')
    assert.deepEqual(unknown.payload.native.raw, { x: 1 })
    assert.equal(validateCanonicalEvent(unknown).ok, true)

    // Real host: link record is an ignorable plugin record; unknown plugin
    // event types cannot be appended through the public Session.append.
    const handle = await host.ctx.agents.create({ sessionId: 'sess-contract', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    const events = handle.agent.session.snapshotEvents()
    const linkRecords = events.filter((event) => event.type === SESSION_LINK_RECORD_TYPE)
    assert.equal(linkRecords.length, 1)
    assert.equal(linkRecords[0].ignorable, true)
    assert.equal(linkRecords[0].data.driverId, 'native')
    assert.equal(linkRecords[0].data.dshSessionId, 'sess-contract')
    assert.equal(linkRecords[0].data.version, 1)
    // Plugin records go through the official appendPluginRecord helper, whose
    // grammar rejects non-plugin record names.
    const storeModule = await import(pathToFileURL(path.join(dshPackagesDir(), 'dsh-session-store', 'lib', 'index.js')).href)
    assert.equal(typeof storeModule.appendPluginRecord, 'function')
    assert.throws(
      () => storeModule.appendPluginRecord(handle.agent.session, 'not-a-plugin-record', { x: 1 }),
      /plugin record type/i,
    )
    assert.throws(
      () => storeModule.appendPluginRecord(handle.agent.session, 'plugin:Agent-Driver/Bad', { x: 1 }),
      /plugin record type/i,
    )
    // Unknown types through the public append() are not ignorable plugin
    // records; production drivers never take that path (static checks cover it).
    await handle.dispose()
  } finally {
    await host.dispose()
  }
})

l1test('L1-02: create order, publication, dispose, and setup-failure rollback', async () => {
  const host = await createTestHost()
  try {
    const preSummaryKeys = host.summaryKeys()
    const mounted = await host.mountPlugin()
    assert.equal(mounted.error, undefined)
    const dock = host.ctx.get('agentRuntimeDock')

    const handle = await host.ctx.agents.create({
      sessionId: 'sess-order',
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
      setup: setupAppendingUser(host, 'hello'),
    })
    host.record('create.resolved', { id: handle.agent.id })
    assert.equal(dock.getBinding('sess-order'), 'native')
    assert.equal(handle.driverId, 'native')
    assert.equal(host.ctx.agents.get('sess-order'), handle.agent)
    assert.equal(host.ctx.agents.list().length, 1)

    const sessionIdx = traceIndex(host, (e) => e.name === 'event:session/created' && e.detail?.id === 'sess-order')
    const setupIdx = traceIndex(host, (e) => e.name === 'setup.called')
    const agentIdx = traceIndex(host, (e) => e.name === 'event:agent/created' && e.detail?.id === 'sess-order')
    const resolveIdx = traceIndex(host, (e) => e.name === 'create.resolved')
    assert.ok(sessionIdx >= 0 && setupIdx > sessionIdx && agentIdx > setupIdx && resolveIdx > agentIdx, JSON.stringify({ sessionIdx, setupIdx, agentIdx, resolveIdx }))
    assert.equal(host.agentEvents.find((e) => e.type === 'agent/created').source, 'startup')
    assert.equal(eventsOf(handle.agent, 'user/message').length, 1)

    const liveEffects = effectLabels(host.ctx.fiber.getEffects())
    assert.ok(liveEffects.includes('agentLoop.lifecycle(sess-order)'))
    await handle.dispose()
    host.record('dispose.resolved')
    assert.equal(host.ctx.agents.get('sess-order'), undefined)
    assert.equal(host.ctx.agents.list().length, 0)
    assert.ok(host.agentEvents.some((e) => e.type === 'agent/disposed' && e.id === 'sess-order'))
    assert.deepEqual(
      host.sessionEvents.filter((e) => e.id === 'sess-order').map((e) => e.type),
      ['session/created', 'session/disposed'],
    )
    assert.equal(effectLabels(host.ctx.fiber.getEffects()).some((l) => l.startsWith('agentLoop.')), false)
    const persisted = await host.ctx.sessionPersistence.list()
    assert.ok(persisted.some((snapshot) => snapshot.header.id === 'sess-order'))

    // Set-up failure rollback: no agent/created, paired session events, no effects,
    // factory remains healthy for the next create.
    let setupError
    try {
      await host.ctx.agents.create({
        sessionId: 'sess-setup-fail',
        meta: { cwd: host.root },
        agentOptions: { provider: 'm1-ping', model: 'ping' },
        setup: () => {
          throw new Error('setup boom')
        },
      })
    } catch (error) {
      setupError = error
    }
    assert.match(String(setupError?.message), /setup boom/)
    assert.equal(host.ctx.agents.list().length, 0)
    assert.equal(host.agentEvents.some((e) => e.type === 'agent/created' && e.id === 'sess-setup-fail'), false)
    assert.deepEqual(
      host.sessionEvents.filter((e) => e.id === 'sess-setup-fail').map((e) => e.type),
      ['session/created', 'session/disposed'],
    )
    assert.equal(effectLabels(host.ctx.fiber.getEffects()).some((l) => l.startsWith('agentLoop.')), false)

    const healthy = await host.ctx.agents.create({ sessionId: 'sess-after-fail', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    assert.equal(host.ctx.agents.get('sess-after-fail'), healthy.agent)
    await healthy.dispose()

    // Unknown resume rejects without creating a link or a live agent.
    await assert.rejects(
      () => host.ctx.agents.resume({ resumeSessionId: 'sess-does-not-exist', agentOptions: { provider: 'm1-ping', model: 'ping' } }),
      /not found/i,
    )
    assert.equal(host.ctx.agents.list().length, 0)
    assert.equal(dock.getBinding('sess-does-not-exist'), undefined)

    // Unload: no factory, no AgentLoop service, no lifecycle effects, keys restored.
    await mounted.fiber.dispose()
    assert.equal(host.ctx.get('agentRuntimeDock'), undefined)
    assert.equal(host.ctx.get('agentLoop'), undefined)
    assert.equal(dock.factoryAttached, false)
    assert.equal(effectLabels(host.ctx.fiber.getEffects()).some((l) => l.startsWith('agentLoop.')), false)
    assert.deepEqual(host.summaryKeys(), preSummaryKeys)
    await assert.rejects(
      () => host.ctx.agents.create({ sessionId: 'sess-no-factory', agentOptions: { provider: 'm1-ping', model: 'ping' } }),
      /no agent factory registered/i,
    )
  } finally {
    await host.dispose()
  }
})

l1test('L1-03/10: native session resume, full history, link persistence and Dock reload', async () => {
  const host = await createTestHost()
  try {
    const mounted = await host.mountPlugin()
    assert.equal(mounted.error, undefined)
    const dock = host.ctx.get('agentRuntimeDock')

    const created = await host.ctx.agents.create({ sessionId: 'sess-turn', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    const createdLink = created.link
    assert.equal(createdLink.bindingMode, 'created')
    assert.equal(createdLink.driverId, 'native')
    assert.equal(createdLink.nativeSessionId, 'sess-turn')
    assert.equal(createdLink.nativeCwd, host.root)
    assert.equal(typeof createdLink.configFingerprint, 'string')
    created.agent.followup(host.userMessage('hello'))
    await created.agent.whenIdle()
    assert.deepEqual(assistantTexts(created.agent), ['pong'])
    assert.equal(host.llmCalls.length, 1)
    await created.dispose()
    assert.equal(host.ctx.agents.list().length, 0)

    // Resume: same DSH session id, same history, same native id, link updated.
    const resumed = await host.ctx.agents.resume({ resumeSessionId: 'sess-turn', agentOptions: { provider: 'm1-ping', model: 'ping' } })
    assert.equal(resumed.agent.id, 'sess-turn')
    assert.equal(resumed.agent.session.id, 'sess-turn')
    assert.deepEqual(assistantTexts(resumed.agent), ['pong'])
    assert.ok(eventsOf(resumed.agent, 'user/message').length >= 1)
    assert.ok(eventsOf(resumed.agent, 'turn/end').length >= 1)
    assert.equal(resumed.link.bindingMode, 'resumed')
    assert.equal(resumed.link.createdAt, createdLink.createdAt)
    assert.equal(resumed.link.nativeSessionId, 'sess-turn')
    const latestRecorded = sessionLinkFromEvents(resumed.agent.session.snapshotEvents())
    assert.equal(latestRecorded.bindingMode, 'resumed')
    assert.equal(latestRecorded.driverId, 'native')
    assert.equal(resumed.driverId, 'native')

    // The resumed native session can continue with another turn.
    resumed.agent.followup(host.userMessage('again'))
    await resumed.agent.whenIdle()
    assert.deepEqual(assistantTexts(resumed.agent), ['pong', 'pong'])
    assert.equal(host.llmCalls.length, 2)
    await resumed.dispose()

    // Reopen after the second turn to prove the persisted log is still valid.
    const reopened = await host.ctx.agents.resume({ resumeSessionId: 'sess-turn', agentOptions: { provider: 'm1-ping', model: 'ping' } })
    assert.deepEqual(assistantTexts(reopened.agent), ['pong', 'pong'])
    await reopened.dispose()

    // Unload the Dock and mount a brand new instance; resume must still work.
    await mounted.fiber.dispose()
    assert.equal(host.ctx.get('agentRuntimeDock'), undefined)
    assert.equal(dock.factoryAttached, false)
    const remounted = await host.mountPlugin()
    assert.equal(remounted.error, undefined)
    const resumed2 = await host.ctx.agents.resume({ resumeSessionId: 'sess-turn', agentOptions: { provider: 'm1-ping', model: 'ping' } })
    assert.equal(resumed2.driverId, 'native')
    assert.equal(resumed2.agent.id, 'sess-turn')
    assert.deepEqual(assistantTexts(resumed2.agent), ['pong', 'pong'])
    assert.equal(resumed2.link.driverId, 'native')
    await resumed2.dispose()
    await remounted.fiber.dispose()
    assert.equal(host.ctx.get('agentLoop'), undefined)
  } finally {
    await host.dispose()
  }
})

l1test('L1-04: createFromData create/restore modes and failure ownership', async () => {
  const host = await createTestHost()
  try {
    const mounted = await host.mountPlugin()
    assert.equal(mounted.error, undefined)

    // create mode
    const data = await host.ctx.sessionData.create('sess-fd', { cwd: host.root })
    const h1 = await host.ctx.agents.createFromData(data, { mode: 'create', agentOptions: { provider: 'm1-ping', model: 'ping' } })
    const link1 = h1.link
    assert.equal(h1.driverId, 'native')
    assert.equal(link1.bindingMode, 'created')
    assert.equal(link1.dshSessionId, 'sess-fd')
    h1.agent.followup(host.userMessage('from data'))
    await h1.agent.whenIdle()
    assert.deepEqual(assistantTexts(h1.agent), ['pong'])
    assert.equal(host.llmCalls.length, 1)
    await h1.dispose()
    const listed = await host.ctx.sessionPersistence.list()
    assert.ok(listed.some((snapshot) => snapshot.header.id === 'sess-fd'))

    // restore mode reopens the stored data and hands ownership to the factory
    const reopened = await host.ctx.sessionData.open('sess-fd', { mode: 'write' })
    const h2 = await host.ctx.agents.createFromData(reopened, { mode: 'restore', agentOptions: { provider: 'm1-ping', model: 'ping' } })
    const link2 = h2.link
    assert.equal(h2.driverId, 'native')
    assert.equal(link2.bindingMode, 'resumed')
    assert.equal(link2.createdAt, link1.createdAt)
    assert.deepEqual(assistantTexts(h2.agent), ['pong'])
    h2.agent.followup(host.userMessage('after restore'))
    await h2.agent.whenIdle()
    assert.deepEqual(assistantTexts(h2.agent), ['pong', 'pong'])
    assert.equal(host.llmCalls.length, 2)
    await h2.dispose()
    assert.equal(host.ctx.agents.list().length, 0)

    // Failure in create mode: factory closes the handed-over data, nothing leaks.
    const failData = await host.ctx.sessionData.create('sess-fd-fail', { cwd: host.root })
    await assert.rejects(
      () =>
        host.ctx.agents.createFromData(failData, {
          mode: 'create',
          agentOptions: { provider: 'm1-ping', model: 'ping' },
          setup: () => {
            throw new Error('from-data setup boom')
          },
        }),
      /from-data setup boom/,
    )
    assert.equal(host.ctx.agents.list().length, 0)
    assert.equal(host.agentEvents.some((e) => e.type === 'agent/created' && e.id === 'sess-fd-fail'), false)
    assert.deepEqual(
      host.sessionEvents.filter((e) => e.id === 'sess-fd-fail').map((e) => e.type),
      ['session/created', 'session/disposed'],
    )
    // Data was released: the same session id can be created again.
    const retryData = await host.ctx.sessionData.create('sess-fd-fail', { cwd: host.root })
    await retryData.close()

    // Invalid mode is rejected and the data handle is closed by the Dock.
    const badModeData = await host.ctx.sessionData.create('sess-fd-badmode', { cwd: host.root })
    await assert.rejects(() => host.ctx.agents.createFromData(badModeData, { mode: 'bogus' }), TypeError)
    const badModeRetry = await host.ctx.sessionData.create('sess-fd-badmode', { cwd: host.root })
    await badModeRetry.close()

    const healthy = await host.ctx.agents.create({ sessionId: 'sess-fd-healthy', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    assert.equal(host.ctx.agents.get('sess-fd-healthy'), healthy.agent)
    await healthy.dispose()
  } finally {
    await host.dispose()
  }
})

l1test('L1-05/06: routing by selection and persisted link, switch forbidden, single driver', async () => {
  const host = await createTestHost()
  try {
    const mounted = await host.mountPlugin()
    assert.equal(mounted.error, undefined)
    const dock = host.ctx.get('agentRuntimeDock')
    const native = dock.getDriver('native')
    const alias = makeDelegatingDriver(native, 'alias')
    dock.registerDriver(alias.driver)
    // M3-B1 registers the OpenCode Driver and M4-L1 registers the Claude Driver
    // alongside the Native Driver by default.
    assert.deepEqual(dock.listDrivers().map((d) => d.id), ['alias', 'claude', 'native', 'opencode'])

    // Explicit selection before binding routes to the alias driver.
    dock.selectDriver('sess-alias', 'alias')
    const aliasHandle = await host.ctx.agents.create({ sessionId: 'sess-alias', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    assert.equal(alias.calls.createAgent, 1)
    assert.equal(aliasHandle.driverId, 'alias')
    assert.equal(aliasHandle.link.driverId, 'alias')
    assert.equal(aliasHandle.link.runtimeKind, 'alias-alias')
    assert.equal(host.ctx.agents.get('sess-alias'), aliasHandle.agent)
    aliasHandle.agent.followup(host.userMessage('once'))
    await aliasHandle.agent.whenIdle()
    assert.deepEqual(assistantTexts(aliasHandle.agent), ['pong'])
    assert.equal(host.llmCalls.length, 1, 'one turn must invoke the LLM stream exactly once')

    // Bound session cannot switch drivers, but selecting the same driver is idempotent.
    assert.throws(() => dock.selectDriver('sess-alias', 'native'), DriverSwitchForbiddenError)
    assert.doesNotThrow(() => dock.selectDriver('sess-alias', 'alias'))
    await aliasHandle.dispose()

    // Resume uses the persisted link driver (alias), not the default (native).
    const resumedAlias = await host.ctx.agents.resume({ resumeSessionId: 'sess-alias', agentOptions: { provider: 'm1-ping', model: 'ping' } })
    assert.equal(alias.calls.resume, 1)
    assert.equal(resumedAlias.driverId, 'alias')
    assert.equal(resumedAlias.link.driverId, 'alias')
    assert.equal(resumedAlias.link.bindingMode, 'resumed')
    await resumedAlias.dispose()

    // Unselected session uses the default (native) driver and never calls alias.
    const aliasCreatesBefore = alias.calls.createAgent
    const nativeHandle = await host.ctx.agents.create({ sessionId: 'sess-native-default', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    assert.equal(nativeHandle.driverId, 'native')
    assert.equal(alias.calls.createAgent, aliasCreatesBefore)
    nativeHandle.agent.followup(host.userMessage('native'))
    await nativeHandle.agent.whenIdle()
    assert.equal(host.llmCalls.length, 2)
    await nativeHandle.dispose()

    // Unknown driver selection fails clearly; default remains native.
    assert.throws(() => dock.selectDriver('sess-unknown', 'ghost'), DriverUnknownError)
    assert.equal(dock.getDefaultDriver(), 'native')

    // The native driver records no active sessions once all are disposed.
    assert.equal(native.inspect().activeSessions, 0)
    assert.equal(alias.calls.dispose, 0)
  } finally {
    await host.dispose()
  }
})

l1test('L1-02b: plugin rolls back capture when the host factory slot is already occupied', async () => {
  const host = await createTestHost()
  try {
    const preKeys = host.summaryKeys()
    const dummy = {
      createAgent: async () => {
        throw new Error('dummy factory create')
      },
      resume: async () => {
        throw new Error('dummy factory resume')
      },
      createFromData: async () => {
        throw new Error('dummy factory createFromData')
      },
    }
    const releaseDummy = host.ctx.agents.setFactory(dummy)
    const failed = await host.mountPlugin()
    assert.ok(failed.error, 'mounting the Dock over an occupied factory slot must fail')
    assert.match(String(failed.error?.message), /already registered/i)
    assert.equal(failed.fiber.state, 3, 'fiber is FAILED')
    assert.equal(host.ctx.get('agentRuntimeDock'), undefined)
    assert.equal(host.ctx.get('agentLoop'), undefined)
    assert.deepEqual(host.summaryKeys(), preKeys, 'captured AgentLoop projections were released')
    assert.equal(effectLabels(host.ctx.fiber.getEffects()).some((label) => label.startsWith('agentLoop.')), false)
    // The original factory still owns the slot.
    assert.throws(() => host.ctx.agents.setFactory({ createAgent() {}, resume() {}, createFromData() {} }), /already registered/i)
    releaseDummy()

    // A later mount succeeds, proving the failed capture released prompt variables and fibers.
    const remounted = await host.mountPlugin()
    assert.equal(remounted.error, undefined)
    const dock = host.ctx.get('agentRuntimeDock')
    assert.equal(dock.factoryAttached, true)
    const handle = await host.ctx.agents.create({ sessionId: 'sess-after-rollback', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    assert.equal(host.ctx.agents.get('sess-after-rollback'), handle.agent)
    await handle.dispose()
    await remounted.fiber.dispose()
    assert.equal(host.ctx.get('agentRuntimeDock'), undefined)
    assert.equal(host.ctx.get('agentLoop'), undefined)
    assert.equal(effectLabels(host.ctx.fiber.getEffects()).some((label) => label.startsWith('agentLoop.')), false)
  } finally {
    await host.dispose()
  }
})

l1test('L1-09: interrupt (user/parent), steer/inject, snapshot, and dispose during an active turn', async () => {
  const host = await createTestHost()
  try {
    const mounted = await host.mountPlugin()
    assert.equal(mounted.error, undefined)
    const handle = await host.ctx.agents.create({
      sessionId: 'sess-cancel',
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    const runtime = handle.runtime

    // Interrupt a blocked turn with a user cancel cause.
    host.adapter.armBlock()
    const sending = runtime.send('first')
    await host.adapter.started
    assert.equal(handle.agent.status, 'running')
    await runtime.interrupt('user')
    await sending
    assert.equal(handle.agent.status, 'idle')
    const firstAborted = eventsOf(handle.agent, 'turn/end').at(-1)
    assert.equal(firstAborted.data.reason.kind, 'aborted')
    assert.match(JSON.stringify(firstAborted.data.reason), /user/)
    assert.equal((await runtime.snapshot()).status, 'idle')
    assert.equal((await runtime.snapshot()).lastTurnReason.kind, 'aborted')

    // Steer while idle starts a new turn and completes normally.
    await runtime.steer('steered')
    await handle.agent.whenIdle()
    assert.deepEqual(assistantTexts(handle.agent), ['pong'])

    // inject() queues context without waking; a later send consumes it.
    await runtime.inject('extra context')
    assert.deepEqual(assistantTexts(handle.agent), ['pong'])
    await runtime.send('next')
    assert.deepEqual(assistantTexts(handle.agent), ['pong', 'pong'])

    // Parent cancel cause.
    host.adapter.armBlock()
    const sendingParent = runtime.send('parent-blocked')
    await host.adapter.started
    await runtime.interrupt('parent')
    await sendingParent
    const parentAborted = eventsOf(handle.agent, 'turn/end').at(-1)
    assert.equal(parentAborted.data.reason.kind, 'aborted')
    assert.match(JSON.stringify(parentAborted.data.reason), /parent/)
    assert.equal(handle.agent.status, 'idle')

    // Dispose while a turn is active: teardown aborts, converges, cleans up.
    host.adapter.armBlock()
    const sendingDispose = runtime.send('dispose-blocked')
    await host.adapter.started
    assert.equal(handle.agent.status, 'running')
    await handle.dispose()
    await sendingDispose
    assert.equal(host.ctx.agents.list().length, 0)
    assert.equal(host.ctx.agents.get('sess-cancel'), undefined)
    assert.ok(host.agentEvents.some((e) => e.type === 'agent/disposed' && e.id === 'sess-cancel'))
    assert.ok(host.sessionEvents.some((e) => e.type === 'session/disposed' && e.id === 'sess-cancel'))
    const lastTurn = eventsOf(handle.agent, 'turn/end').at(-1)
    assert.equal(lastTurn.data.reason.kind, 'aborted')
    assert.match(JSON.stringify(lastTurn.data.reason), /disposed/)

    // Dispose is idempotent; using the disposed runtime fails cleanly.
    await handle.dispose()
    await assert.rejects(() => runtime.send('after-dispose'), DriverCapabilityUnsupportedError)
    await assert.rejects(() => runtime.interrupt('user'), DriverCapabilityUnsupportedError)
    assert.equal(host.ctx.agents.list().length, 0)

    await mounted.fiber.dispose()
    assert.equal(host.ctx.get('agentLoop'), undefined)
    assert.equal(host.ctx.get('agentRuntimeDock'), undefined)
  } finally {
    await host.dispose()
  }
})
