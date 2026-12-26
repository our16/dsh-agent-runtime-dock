import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'
import { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } from '../../test-support/opencode.mjs'

const available = hasDshPackages() && hasOpenCode()
if (hasDshPackages()) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 not available' }, fn)
function eventsOf(agent, type) { return agent.session.snapshotEvents().filter((event) => event.type === type) }
function assistantText(agent) {
  return eventsOf(agent, 'assistant/message').map((event) => event.data.message.content.filter((c) => c.type === 'text').map((c) => c.text).join('')).join('')
}
async function setupHost(mockUrl) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-oc-reattach-host-'))
  const host = await createTestHost()
  host.ctx.llm.registerConfigurableProviders([
    { provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mockUrl },
  ])
  host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'm1-ping', model: 'ping' }) })
  host.ctx.provide('settings', { describe: () => [{ ns: 'llm-m1-test', revision: 1, value: { apiKeyEnv: 'M1_DSH_KEY' } }] })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
    resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
  })
  const mounted = await host.mountPlugin({ management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } } })
  assert.equal(mounted.error, undefined)
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  await manager.detectRuntime('opencode')
  return { host, dock: host.ctx.get('agentRuntimeDock'), root }
}

dshTest('OpenCode in-process detach -> resume reattaches the same native session without creating a new one', async () => {
  const mock = await createMockLlm({ script: (prompt) => ({ deltas: [prompt.includes('AFTER_REATTACH') ? 'AFTER_OK' : 'FIRST_OK'], tools: [] }) })
  const { host, dock } = await setupHost(mock.url)
  let handle
  let resumed
  try {
    const sessionId = 'sess-oc-reattach'
    dock.selectDriver(sessionId, 'opencode')
    handle = await host.ctx.agents.create({ sessionId, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    const driver = dock.getDriver('opencode')
    const nativeSessionId = handle.link.nativeSessionId
    handle.agent.followup(host.userMessage('FIRST'))
    await handle.agent.whenIdle()
    assert.equal(assistantText(handle.agent), 'FIRST_OK')
    assert.equal(handle.link.extra.runtimeMode, 'sdk')
    assert.equal(handle.link.extra.sdkVersion, '2.6.7')
    assert.equal(typeof handle.link.extra.runtimeDataDir, 'string')
    assert.equal(handle.link.extra.projectDirectory, host.root)
    const ctx = handle.runtime.ctx

    const result = await driver.detachSession(sessionId)
    assert.equal(result.detached, true)
    assert.equal(host.ctx.agents.get(sessionId), undefined, 'DSH facade removed on detach')
    assert.equal(driver.inspect().activeSessions, 0)
    assert.equal(driver.inspect().detachedSessions, 1)
    const check = await ctx.client.getSession(nativeSessionId)
    assert.equal(check.json?.data?.id, nativeSessionId, 'server and native session stay alive after detach')

    resumed = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.ok(resumed.agent)
    assert.equal(resumed.link.nativeSessionId, nativeSessionId, 'reattach never creates a new native session')
    assert.equal(resumed.link.extra.runtimeMode, 'sdk')
    assert.equal(resumed.runtime.ctx.sdk, ctx.sdk, 'reattach keeps the same embedded SDK host')
    assert.equal(host.ctx.agents.get(sessionId), resumed.agent)
    assert.equal(driver.inspect().activeSessions, 1)
    assert.equal(driver.inspect().detachedSessions, 0)
    assert.equal(dock.getDriver('opencode').inspect().sessions.filter((s) => s.nativeSessionId === nativeSessionId).length, 1)
    resumed.agent.followup(host.userMessage('AFTER_REATTACH'))
    await resumed.agent.whenIdle()
    assert.equal(assistantText(resumed.agent).includes('AFTER_OK'), true)
    assert.equal(resumed.link.nativeSessionId, nativeSessionId)
  } finally {
    await resumed?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('OpenCode detach: refuses while a turn is active and resume without a detached context still fails explicitly', async () => {
  const mock = await createMockLlm({ script: (prompt) => ({ deltas: ['SLOW_OK'], tools: [], delayMs: prompt.includes('SLOW_TURN') ? 500 : 0 }) })
  const { host, dock } = await setupHost(mock.url)
  let handle
  try {
    const sessionId = 'sess-oc-detach-guard'
    dock.selectDriver(sessionId, 'opencode')
    handle = await host.ctx.agents.create({ sessionId, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    const driver = dock.getDriver('opencode')
    handle.agent.followup(host.userMessage('SLOW_TURN'))
    await new Promise((resolve) => setTimeout(resolve, 100))
    await assert.rejects(() => driver.detachSession(sessionId), (error) => error?.code === 'OPENCODE_SESSION_BUSY')
    await handle.agent.whenIdle()
    await assert.rejects(() => driver.resume(host.ctx, { resumeSessionId: 'sess-never-existed' }, { link: { driverId: 'opencode' } }), (error) => error?.code === 'DRIVER_RESUME_FAILED')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('OpenCode detach: native session missing (identity mismatch) makes resume fail explicitly', async () => {
  const mock = await createMockLlm()
  const { host, dock } = await setupHost(mock.url)
  let handle
  try {
    const sessionId = 'sess-oc-detach-missing'
    dock.selectDriver(sessionId, 'opencode')
    handle = await host.ctx.agents.create({ sessionId, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    const driver = dock.getDriver('opencode')
    await driver.detachSession(sessionId)
    const ctx = handle.runtime.ctx
    // Simulate a vanished native session by pointing the live client to an id that does not exist.
    const original = ctx.nativeSessionId
    ctx.nativeSessionId = 'ses_does_not_exist'
    await assert.rejects(() => driver.resume(host.ctx, { resumeSessionId: sessionId }, { link: handle.link }), (error) => error?.code === 'DRIVER_RESUME_FAILED')
    ctx.nativeSessionId = original
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('OpenCode cross-process-style restore: dispose -> dock.resume starts a fresh SDK host from durable state and reuses the same native session', async () => {
  const mock = await createMockLlm({ script: (prompt) => ({ deltas: [prompt.includes('AFTER_RESTORE') ? 'RESTORED_OK' : 'BEFORE_OK'], tools: [] }) })
  const { host, dock } = await setupHost(mock.url)
  let handle
  let resumed
  try {
    const sessionId = 'sess-oc-cross-process'
    dock.selectDriver(sessionId, 'opencode')
    handle = await host.ctx.agents.create({ sessionId, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    const driver = dock.getDriver('opencode')
    const nativeSessionId = handle.link.nativeSessionId
    const stateDir = handle.runtime.ctx.stateDir
    handle.agent.followup(host.userMessage('BEFORE_RESTORE'))
    await handle.agent.whenIdle()
    assert.equal(assistantText(handle.agent), 'BEFORE_OK')
    assert.equal(eventsOf(handle.agent, 'plugin:agent-runtime-dock/model-binding').at(-1)?.data?.driverId, 'opencode', 'opencode model binding is flushed to the session log')
    assert.ok(typeof stateDir === 'string' && fs.existsSync(path.join(stateDir, 'opencode.db')), 'durable OpenCode state exists after the turn')
    await handle.dispose()
    handle = undefined
    assert.equal(driver.inspect().activeSessions, 0)
    resumed = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.equal(resumed.link.nativeSessionId, nativeSessionId, 'same native OpenCode session restored')
    assert.equal(resumed.link.extra.runtimeMode, 'sdk')
    assert.equal(resumed.link.extra.sdkVersion, '2.6.7')
    resumed.agent.followup(host.userMessage('AFTER_RESTORE'))
    await resumed.agent.whenIdle()
    assert.equal(assistantText(resumed.agent).includes('RESTORED_OK'), true)
    assert.equal(dock.getDriver('opencode').inspect().activeSessions, 1)
  } finally {
    await resumed?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('OpenCode restore recovers a stale claude model binding after a blank-session driver rebind', async () => {
  const mock = await createMockLlm({ script: () => ({ deltas: ['STALE_OK'], tools: [] }) })
  const { host, dock } = await setupHost(mock.url)
  let handle
  let resumed
  try {
    const sessionId = 'sess-oc-stale-binding'
    dock.selectDriver(sessionId, 'opencode')
    handle = await host.ctx.agents.create({ sessionId, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    const nativeSessionId = handle.link.nativeSessionId
    handle.agent.followup(host.userMessage('HELLO_STALE'))
    await handle.agent.whenIdle()
    assert.equal(assistantText(handle.agent), 'STALE_OK')
    // Simulate the pre-fix state: the newest persisted model binding names claude
    // while the link (and driver selection) already says opencode.
    const manager = host.ctx.get('agentRuntimeManagement')
    const current = await manager.getModelBinding(sessionId)
    await manager.bindingStore.write({ ...current, runtimeId: 'claude-code', driverId: 'claude' })
    assert.equal(eventsOf(handle.agent, 'plugin:agent-runtime-dock/model-binding').at(-1)?.data?.driverId, 'claude')
    await handle.dispose()
    handle = undefined
    resumed = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.equal(resumed.link.nativeSessionId, nativeSessionId)
    assert.equal(eventsOf(resumed.agent, 'plugin:agent-runtime-dock/model-binding').at(-1)?.data?.driverId, 'opencode', 'recovery re-binds the session log to opencode')
    assert.equal(eventsOf(resumed.agent, 'plugin:agent-runtime-dock/model-binding').at(-1)?.data?.runtimeId, 'opencode')
  } finally {
    await resumed?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('OpenCode restore: a blank draft whose durable state is missing recovers with a fresh native session', async () => {
  const mock = await createMockLlm({ script: () => ({ deltas: ['RECOVERED_OK'], tools: [] }) })
  const { host, dock } = await setupHost(mock.url)
  let handle
  let resumed
  try {
    const sessionId = 'sess-oc-blank-no-state'
    dock.selectDriver(sessionId, 'opencode')
    handle = await host.ctx.agents.create({ sessionId, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    const oldNativeSessionId = handle.link.nativeSessionId
    const stateDir = handle.runtime.ctx.stateDir
    await handle.dispose()
    handle = undefined
    assert.ok(fs.existsSync(stateDir), 'dispose persisted a state dir for the blank draft')
    fs.rmSync(stateDir, { recursive: true, force: true })
    assert.equal(fs.existsSync(stateDir), false)
    resumed = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.notEqual(resumed.link.nativeSessionId, oldNativeSessionId, 'blank draft starts a fresh native session')
    resumed.agent.followup(host.userMessage('BLANK_RECOVERED'))
    await resumed.agent.whenIdle()
    assert.equal(assistantText(resumed.agent).includes('RECOVERED_OK'), true)
  } finally {
    await resumed?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
