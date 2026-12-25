import test from 'node:test'
import assert from 'node:assert/strict'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'

const available = hasDshPackages()
if (available) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH 0.3 packages not found' }, fn)

dshTest('ExternalAgentFacade: real DSH publication, capabilities, status, teardown', async () => {
  const host = await createTestHost()
  try {
    const mounted = await host.mountPlugin()
    assert.equal(mounted.error, undefined)
    const { createExternalAgentHandle } = await import('../../src/runtime/external-agent-facade.mjs')
    const { DriverCapabilityUnsupportedError } = await import('../../src/errors.mjs')
    const calls = { send: 0, steer: 0, inject: 0, dispose: 0, texts: [] }
    let facade
    const runtime = {
      async send(input) { calls.send += 1; calls.texts.push(input.text); facade.emitStatus('running'); facade.emitStatus('idle') },
      async steer(input) { calls.steer += 1; calls.texts.push('steer:' + input.text) },
      async inject(input) { calls.inject += 1; calls.texts.push('inject:' + input.text) },
      async dispose() { calls.dispose += 1 },
    }
    const handle = await createExternalAgentHandle({
      loopCtx: host.ctx,
      ownerCtx: host.ctx,
      sessionId: 'sess-facade',
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
      driverRuntime: runtime,
      driverId: 'fake-external',
      link: { runtimeKind: 'fake-external', nativeSessionId: 'native-fake' },
    })
    facade = handle.agent
    assert.equal(host.ctx.agents.get('sess-facade'), facade)
    assert.equal(host.ctx.sessions.get('sess-facade'), facade.session)
    assert.equal(facade.status, 'idle')
    assert.equal(facade.id, 'sess-facade')
    assert.equal(host.llmCalls.length, 0)
    assert.ok(facade.ctx && facade.scope)
    // B2.1: steer/inject are implemented by control-capable drivers (no longer blanket-refused).
    assert.doesNotThrow(() => facade.steer(host.userMessage('x')))
    assert.doesNotThrow(() => facade.inject(host.userMessage('y')))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(calls.inject, 1)
    assert.ok(calls.texts.includes('inject:y'))
    assert.ok(calls.texts.includes('x'), 'steer on idle degenerates to followup')
    assert.throws(() => facade.runMaintenance(async () => {}), DriverCapabilityUnsupportedError)
    // P1 regression: a driver that does not opt into a model controller keeps
    // the exact legacy model behavior (current from agentOptions, select refused).
    assert.deepEqual(facade.model.current(), { provider: 'm1-ping', model: 'ping' })
    assert.throws(() => facade.model.select({ provider: 'm1-ping', model: 'ping' }), DriverCapabilityUnsupportedError)
    assert.deepEqual(facade.model.current(), { provider: 'm1-ping', model: 'ping' })
    calls.texts.length = 0
    facade.followup(host.userMessage('hello external'))
    await facade.whenIdle()
    assert.deepEqual(calls.texts, ['hello external'])
    assert.equal(facade.status, 'idle')
    assert.deepEqual(host.agentEvents.filter((e) => e.type === 'agent/created').map((e) => e.id), ['sess-facade'])
    assert.ok(host.trace.some((e) => e.name === 'event:session/created' && e.detail?.id === 'sess-facade'))
    assert.ok(host.trace.some((e) => e.name === 'event:agent/created' && e.detail?.id === 'sess-facade'))
    await handle.dispose()
    assert.equal(calls.dispose, 1)
    assert.equal(host.ctx.agents.get('sess-facade'), undefined)
    assert.ok(host.agentEvents.some((e) => e.type === 'agent/disposed' && e.id === 'sess-facade'))
  } finally {
    await host.dispose()
  }
})