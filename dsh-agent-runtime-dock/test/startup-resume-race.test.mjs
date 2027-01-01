import test from 'node:test'
import assert from 'node:assert/strict'
import { hasDshPackages, registerDshResolver } from '../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../test-support/l1-host.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)

dshTest('plugin installs a boot factory before async capture so early resume waits for Dock', async () => {
  const host = await createTestHost()
  try {
    let early
    const mounting = host.mountPlugin({
      onCaptureEvent: (event) => {
        if (event !== 'loopFiber.created' || early !== undefined) return
        // DSH session auto-resume can call create/resume while plugin capture
        // is still in flight. It must wait for the Dock, not fail with NO_FACTORY.
        early = host.ctx.agents.create({
          sessionId: 'early-before-capture',
          meta: { cwd: host.root },
          agentOptions: { provider: 'm1-ping', model: 'ping' },
        })
      },
    })
    const mounted = await mounting
    assert.equal(mounted.error, undefined, String(mounted.error?.stack ?? mounted.error))
    assert.ok(early, 'capture must start while the plugin is mounting')
    const handle = await early
    assert.equal(handle.agent.id, 'early-before-capture')
    assert.equal(host.ctx.agents.get('early-before-capture'), handle.agent)
    await handle.dispose()
  } finally {
    await host.dispose()
  }
})
