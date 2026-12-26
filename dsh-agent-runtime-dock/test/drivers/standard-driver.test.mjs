import test from 'node:test'
import assert from 'node:assert/strict'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import {
  StandardAgentDriver,
  StandardDriverRuntime,
  STANDARD_DRIVER_METHODS,
  isStandardAgentDriver,
} from '../../src/drivers/standard-driver.mjs'

const available = hasDshPackages()
if (available) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not found' }, fn)

const minimalManifest = {
  id: 'probe',
  displayName: 'Probe Driver',
  version: '0.1.0',
  contractVersion: '^0.1.0',
  compatLevel: 'L1',
  capabilities: {
    session: { create: true, resume: true, createFromData: true, importNative: false, forkNative: 'unsupported', listNative: false, deleteNative: false },
    events: { canonical: true, persistedPluginRecords: false, nativeToolActivity: false },
    tools: { hostBridge: 'none', nativeTools: false, parallelCalls: false, additionalContexts: false },
    permissions: { approval: false, callIdCorrelation: false, policyMapping: false, userQuestions: false },
    input: { text: true, images: false, attachments: false },
    models: { selection: false, dynamicDirectory: false, effort: false },
    lifecycle: { interrupt: true, steer: false, followupQueue: false, maintenance: false, cancelOnDispose: true },
    native: { configSources: false, plugins: false, hooks: false, mcpServers: false, redaction: false, uiActivityProjection: false },
  },
}

test('StandardAgentDriver validates manifest and required Driver SPI methods', async () => {
  const calls = []
  const driver = new StandardAgentDriver({
    manifest: minimalManifest,
    implementation: {
      async createAgent(_ctx, options) { calls.push(['create', options]); return { marker: 'create' } },
      async resume(_ctx, options) { calls.push(['resume', options]); return { marker: 'resume' } },
      async createFromData(_ctx, data) { calls.push(['data', data]); return { marker: 'data' } },
      async dispose() { calls.push(['dispose']) },
    },
  })
  assert.equal(driver instanceof StandardAgentDriver, true)
  assert.equal(isStandardAgentDriver(driver), true)
  assert.deepEqual(STANDARD_DRIVER_METHODS, ['createAgent', 'resume', 'createFromData', 'dispose'])
  assert.deepEqual(await driver.createAgent({}, { sessionId: 's' }), { marker: 'create' })
  assert.deepEqual(await driver.resume({}, { resumeSessionId: 's' }, { link: {} }), { marker: 'resume' })
  assert.deepEqual(await driver.createFromData({}, { id: 's' }, { mode: 'create' }), { marker: 'data' })
  await driver.dispose()
  assert.deepEqual(calls.map((item) => item[0]), ['create', 'resume', 'data', 'dispose'])

  assert.throws(
    () => new StandardAgentDriver({ manifest: { ...minimalManifest, id: 'INVALID ID' }, implementation: driver._implementation }),
    (error) => error?.code === 'DRIVER_INVALID',
  )
  assert.throws(
    () => new StandardAgentDriver({ manifest: minimalManifest, implementation: { createAgent() {}, resume() {}, dispose() {} } }),
    /missing createFromData\(\)/,
  )
})

dshTest('ClaudeDriver and OpenCodeDriver inherit the standard driver interface', async () => {
  const { createClaudeDriver, ClaudeDriver } = await import('../../src/drivers/claude/index.mjs')
  const { createOpenCodeDriver, OpenCodeDriver } = await import('../../src/drivers/opencode/index.mjs')
  const { ClaudeSessionRuntime } = await import('../../src/drivers/claude/session.mjs')
  const claude = createClaudeDriver({ loopCtx: {}, manager: {}, sdk: {} })
  const opencode = createOpenCodeDriver({ loopCtx: {}, manager: {} })
  assert.equal(claude instanceof ClaudeDriver, true)
  assert.equal(claude instanceof StandardAgentDriver, true)
  assert.equal(isStandardAgentDriver(claude), true)
  assert.equal(opencode instanceof OpenCodeDriver, true)
  assert.equal(opencode instanceof StandardAgentDriver, true)
  assert.equal(isStandardAgentDriver(opencode), true)
  for (const driver of [claude, opencode]) {
    for (const method of STANDARD_DRIVER_METHODS) assert.equal(typeof driver[method], 'function', `${driver.driverId}.${method}`)
    assert.equal(typeof driver.manifest, 'object')
  }
  assert.equal(ClaudeSessionRuntime.prototype instanceof StandardDriverRuntime, true)
  const baseRuntime = new StandardDriverRuntime({ driverId: 'probe', runtimeId: 'probe', sessionId: 's1' })
  assert.equal(baseRuntime instanceof StandardDriverRuntime, true)
})
