/**
 * Blank-session rebind regression: a failing target driver must roll the
 * session back to its bound driver with a live Agent and no leaked SessionData
 * write lease, so the composer can still send messages.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { hasDshPackages, registerDshResolver } from '../test-support/dsh.mjs'
import { createTestHost } from '../test-support/l1-host.mjs'
import { makeCapabilities, makeDriver } from '../test-support/fixtures.mjs'

const dshAvailable = hasDshPackages()
if (dshAvailable) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: dshAvailable ? false : 'DSH 0.3 packages not found (set DSH_NODE_MODULES)' }, fn)

async function postSessionDriver(handler, sessionId, driverId) {
  const body = Buffer.from(JSON.stringify({ sessionId, driverId }))
  const req = Readable.from([body])
  req.method = 'POST'
  req.url = '/agent-runtime-dock/api/session-driver'
  return await new Promise((resolve) => {
    const res = {
      status: 0,
      writeHead(status) { this.status = status },
      end(text) { resolve({ status: this.status, body: JSON.parse(String(text)) }) },
    }
    Promise.resolve(handler(req, res)).catch((error) => resolve({ status: 500, error }))
  })
}

dshTest('plugin rebind failure rolls back to the bound driver with a live agent and no leaked write lease', async () => {
  const host = await createTestHost()
  try {
    let uiHandler
    host.ctx.provide('webServer', {
      register(options) { uiHandler = options.handler; return () => {} },
    })
    const mounted = await host.mountPlugin({ management: { persist: false } })
    assert.equal(mounted.error, undefined)
    const dock = host.ctx.get('agentRuntimeDock')
    assert.ok(dock)

    let throwCalls = 0
    dock.registerDriver(makeDriver({
      id: 'boom',
      displayName: 'Failing Driver',
      capabilities: makeCapabilities(),
      methods: {
        async createFromData() {
          throwCalls += 1
          // Simulates an external driver rejecting during preflight before it
          // has taken ownership of the SessionData write handle.
          throw Object.assign(new Error('boom preflight'), { code: 'DRIVER_CREATE_FAILED' })
        },
      },
    }))
    let invalidCalls = 0
    dock.registerDriver(makeDriver({
      id: 'invalid-handle',
      displayName: 'Invalid Handle Driver',
      capabilities: makeCapabilities(),
      methods: {
        async createFromData() {
          invalidCalls += 1
          return { agent: {} }
        },
      },
    }))

    const sessionId = 'sess-plugin-rebind'
    const agentOptions = { provider: 'm1-ping', model: 'ping' }
    const created = await host.ctx.agents.create({
      sessionId,
      meta: { cwd: host.root },
      agentOptions,
    })
    assert.equal(created.driverId, 'native')
    assert.equal(dock.getBinding(sessionId), 'native')
    host.sessionEvents.length = 0

    const failed = await postSessionDriver(uiHandler, sessionId, 'boom')
    assert.notEqual(failed.status, 200)
    assert.equal(failed.body.error.code, 'DRIVER_CREATE_FAILED')
    assert.equal(throwCalls, 1)
    assert.equal(dock.getBinding(sessionId), 'native')
    assert.equal(dock.getSelectedDriver(sessionId), undefined)
    assert.ok(dock.liveHandles.has(sessionId))
    const afterFail = host.ctx.agents.get(sessionId)
    assert.ok(afterFail, 'rollback must restore a live native agent')
    // The disposed attempt emits session/disposed (client marks the session
    // removed -> “会话不可用”); rollback must announce it again so the client
    // clears that flag.
    const lifecycle = host.sessionEvents.filter((event) => event.id === sessionId).map((event) => event.type)
    assert.ok(lifecycle.includes('session/disposed'))
    assert.equal(lifecycle.at(-1), 'session/created')
    assert.equal(lifecycle.filter((type) => type === 'session/created').length, 1)

    // Second failure from a driver that also fails to close the handed-over
    // data: the defensive close in createFromData must keep rollback possible.
    const failed2 = await postSessionDriver(uiHandler, sessionId, 'invalid-handle')
    assert.notEqual(failed2.status, 200)
    assert.equal(invalidCalls, 1)
    assert.equal(dock.getBinding(sessionId), 'native')
    assert.ok(host.ctx.agents.get(sessionId))

    // Switching the blank session to its own bound driver succeeds.
    const native = await postSessionDriver(uiHandler, sessionId, 'native')
    assert.equal(native.status, 200)
    assert.ok(host.ctx.agents.get(sessionId))

    // The recovered session can still send and finish a turn.
    const agent = host.ctx.agents.get(sessionId)
    agent.followup(host.userMessage('after failed switches'))
    await agent.whenIdle()
    assert.equal(agent.session.snapshotEvents().some((event) => event.type === 'turn/start'), true)
    assert.equal(agent.session.snapshotEvents().some((event) => event.type === 'turn/end'), true)
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})
