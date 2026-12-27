import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'
import { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } from '../../test-support/opencode.mjs'
import { SESSION_LINK_RECORD_TYPE, sessionLinkFromEvents } from '../../src/link.mjs'
import { deriveCompatLevel, validateDriverManifest } from '../../src/protocol.mjs'
import { openCodeCapabilities, openCodeManifest } from '../../src/drivers/opencode/capabilities.mjs'

const available = hasDshPackages() && hasOpenCode()
if (hasDshPackages()) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 not available' }, fn)

test('O9 OpenCode capabilities: scoped native callIdCorrelation + effort derive L2; Host Tool correlation stays unavailable', () => {
  const caps = openCodeCapabilities()
  assert.equal(caps.permissions.callIdCorrelation, true)
  assert.equal(caps.models.effort, true)
  assert.equal(caps.tools.hostBridge, 'full')
  assert.equal(caps.lifecycle.maintenance, true)
  assert.equal(caps.lifecycle.inject, true)
  assert.equal(deriveCompatLevel(caps), 'L2')
  const manifest = openCodeManifest()
  assert.equal(manifest.compatLevel, 'L2')
  assert.equal(deriveCompatLevel(manifest.capabilities), 'L2')
  assert.deepEqual(validateDriverManifest(manifest), [])
})

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}
function assistantText(agent) {
  return eventsOf(agent, 'assistant/message').map((event) => event.data.message.content.filter((c) => c.type === 'text').map((c) => c.text).join('')).join('')
}

async function setupHost(mockUrl) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m3b1-host-'))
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
  const mounted = await host.mountPlugin({
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  const detail = await manager.detectRuntime('opencode')
  assert.equal(detail.version, '2.6.7')
  assert.equal(detail.model.compatibility.adapterVerified, true)
  return { host, manager, dock: host.ctx.get('agentRuntimeDock'), root }
}

dshTest('M3-B1 OpenCode Driver: explicit routing, embedded SDK host, streaming, DSH transcript, disposal', async () => {
  const mock = await createMockLlm()
  const { host, manager, dock } = await setupHost(mock.url)
  const dir = fs.mkdtempSync(path.join(host.root, 'opencode-driver-'))
  const streamFrames = []
  const statusEvents = []
  host.ctx.on('agent/assistant-stream', (payload) => streamFrames.push(payload.frame))
  host.ctx.on('agent/status', (payload) => statusEvents.push({ id: payload.agent.id, status: payload.status }))
  let handle
  try {
    assert.equal(dock.getDefaultDriver(), 'native')
    assert.ok(dock.getDriver('opencode'))
    assert.equal(dock.getDriver('opencode').manifest.compatLevel, 'L2')
    assert.equal(dock.getDriver('opencode').manifest.capabilities.permissions.callIdCorrelation, true)
    assert.equal(dock.getDriver('opencode').manifest.capabilities.models.effort, true)
    const sessionId = 'sess-opencode-l1'
    dock.selectDriver(sessionId, 'opencode')
    handle = await host.ctx.agents.create({ sessionId, meta: { cwd: dir }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    assert.equal(handle.driverId, 'opencode')
    assert.equal(host.ctx.agents.get(sessionId), handle.agent)
    assert.equal(handle.agent.status, 'idle')
    assert.equal(host.llmCalls.length, 0, 'official DSH AgentLoop must not issue a model request')
    assert.match(handle.link.nativeSessionId, /^ses_/)
    assert.equal(handle.link.runtimeKind, 'opencode')
    assert.equal(handle.link.extra.dshSessionId, sessionId)
    assert.equal(handle.link.extra.driverId, 'opencode')
    assert.equal(handle.link.extra.nativeSessionId, handle.link.nativeSessionId)
    assert.equal(handle.link.extra.runtimeMode, 'sdk')
    assert.equal(handle.link.extra.sdkVersion, '2.6.7')
    assert.equal(handle.link.extra.serverPid, undefined)
    assert.equal(handle.link.extra.port, undefined)
    assert.ok(handle.link.extra.tempDir && fs.existsSync(handle.link.extra.tempDir))
    assert.equal(handle.link.extra.modelBinding.providerId, 'm1-ping')
    const linkRecords = handle.agent.session.snapshotEvents().filter((event) => event.type === SESSION_LINK_RECORD_TYPE)
    assert.equal(linkRecords.length, 1)
    assert.equal(linkRecords[0].ignorable, true)
    assert.equal(linkRecords[0].data.nativeSessionId, handle.link.nativeSessionId)

    handle.agent.followup(host.userMessage('M3B1_TEXT hello from DSH'))
    await handle.agent.whenIdle()

    assert.equal(host.llmCalls.length, 0, 'native loop must stay idle during an external turn')
    assert.equal(handle.agent.status, 'idle')
    assert.equal(assistantText(handle.agent), 'M3B1_DSH_OK')
    assert.equal(eventsOf(handle.agent, 'turn/start').length, 1)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end')[0].data.reason, { kind: 'completed' })
    assert.equal(eventsOf(handle.agent, 'user/message').length, 1)
    assert.equal(eventsOf(handle.agent, 'assistant/message').length, 1)
    assert.ok(handle.agent.session.snapshotEvents().some((event) => event.type === 'plugin:agent-driver/opencode-lifecycle'))
    assert.deepEqual([...new Set(streamFrames.map((frame) => frame.type))], ['start', 'chunk', 'end'])
    assert.equal(mock.requests.some((r) => r.model === 'ping' && r.credentialMatchesFake && r.promptSnippet.includes('M3B1_TEXT')), true)
    assert.equal(mock.requests.every((r) => r.credentialMatchesFake), true)
    const statuses = statusEvents.filter((e) => e.id === sessionId).map((e) => e.status)
    assert.deepEqual(statuses, ['running', 'idle'])
    assert.equal(manager.getLogs('opencode').some((entry) => JSON.stringify(entry).includes(FAKE_SECRET)), false)

    const tempDir = handle.link.extra.tempDir
    await handle.dispose()
    assert.equal(fs.existsSync(tempDir), false)
    assert.equal(host.ctx.agents.get(sessionId), undefined)
    assert.equal(dock.getDriver('opencode').inspect().activeSessions, 0)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('M3-B1 OpenCode Driver: failed post-publish model binding releases the DSH handle and write lease', async () => {
  const mock = await createMockLlm()
  const { host, manager, dock } = await setupHost(mock.url)
  const dir = fs.mkdtempSync(path.join(host.root, 'opencode-failed-publish-'))
  const sessionId = 'sess-opencode-failed-publish'
  try {
    dock.selectDriver(sessionId, 'opencode')
    const originalFlush = manager.flushModelBinding.bind(manager)
    manager.flushModelBinding = () => false
    await assert.rejects(
      () => host.ctx.agents.create({ sessionId, meta: { cwd: dir }, agentOptions: { provider: 'm1-ping', model: 'ping' } }),
      (error) => error?.code === 'OPENCODE_MODEL_BINDING_FAILED',
    )
    assert.equal(host.ctx.agents.get(sessionId), undefined, 'failed publish must not leave a ghost agent')
    assert.equal(dock.liveHandles.has(sessionId), false)
    const data = await host.ctx.sessionData.open(sessionId, { mode: 'write' })
    await data.close?.()
    manager.flushModelBinding = originalFlush
  } finally {
    await host.dispose()
    await mock.close()
  }
})

dshTest('M3-B1 OpenCode Driver: blank-session rebind is lazy until the first message and then refreshes the link', async () => {
  const mock = await createMockLlm({ script: () => ({ deltas: ['LAZY_OK'], tools: [] }) })
  const { host, manager, dock } = await setupHost(mock.url)
  const sessionId = 'sess-opencode-lazy-rebind'
  try {
    const native = await host.ctx.agents.create({
      sessionId,
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    assert.equal(native.driverId, 'native')
    await dock.rebindBlankSession(sessionId, 'opencode', {
      isBlank: async () => true,
      openData: (id) => host.ctx.sessionData.open(id, { mode: 'write' }),
      recreate: (data, options) => host.ctx.agents.createFromData(data, options),
      isLive: (id) => host.ctx.agents.get(id) !== undefined,
    })
    const agent = host.ctx.agents.get(sessionId)
    assert.ok(agent, 'lazy rebind still publishes an Agent')
    assert.equal(dock.getBinding(sessionId), 'opencode')
    const wrapped = dock.liveHandles.get(sessionId).handle
    const lazySnapshot = wrapped.runtime.snapshot()
    assert.equal(lazySnapshot.lazy, true)
    assert.equal(lazySnapshot.nativeSessionId, null, 'no native session is created before the first message')
    assert.equal(lazySnapshot.sseStatus, 'not_started')
    assert.equal(dock.getDriver('opencode').inspect().activeSessions, 0)
    const lazyLink = sessionLinkFromEvents(agent.session.snapshotEvents())
    assert.equal(lazyLink.extra.lazy, true)
    assert.equal(lazyLink.nativeSessionId, null)
    assert.equal((await manager.getModelBinding(sessionId)).model.providerId, 'm1-ping')
    assert.equal(mock.requests.length, 0)

    agent.followup(host.userMessage('LAZY_FIRST_MESSAGE'))
    await agent.whenIdle()
    assert.deepEqual(host.agentErrors, [])
    assert.equal(assistantText(agent), 'LAZY_OK')
    const startedSnapshot = wrapped.runtime.snapshot()
    assert.match(startedSnapshot.nativeSessionId, /^ses_/)
    assert.equal(startedSnapshot.lazy, undefined)
    const startedLink = sessionLinkFromEvents(agent.session.snapshotEvents())
    assert.match(startedLink.nativeSessionId, /^ses_/)
    assert.equal(startedLink.extra.lazy, undefined)
    assert.equal(startedLink.extra.nativeSessionId, startedLink.nativeSessionId)
    assert.equal(dock.getDriver('opencode').inspect().activeSessions, 1)
    assert.equal(mock.requests.length >= 1, true)
  } finally {
    await host.dispose()
    await mock.close()
  }
})

dshTest('M3-B1 OpenCode Driver: a lazy blank rebind resumes cleanly before its first message', async () => {
  const mock = await createMockLlm({ script: () => ({ deltas: ['RESUME_LAZY_OK'], tools: [] }) })
  const { host, dock } = await setupHost(mock.url)
  const sessionId = 'sess-opencode-lazy-resume'
  let resumed
  try {
    await host.ctx.agents.create({
      sessionId,
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    await dock.rebindBlankSession(sessionId, 'opencode', {
      isBlank: async () => true,
      openData: (id) => host.ctx.sessionData.open(id, { mode: 'write' }),
      recreate: (data, options) => host.ctx.agents.createFromData(data, options),
      isLive: (id) => host.ctx.agents.get(id) !== undefined,
    })
    assert.equal(dock.liveHandles.get(sessionId).handle.runtime.snapshot().lazy, true)
    await dock.liveHandles.get(sessionId).handle.dispose()
    assert.equal(host.ctx.agents.get(sessionId), undefined)
    resumed = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.match(resumed.link.nativeSessionId, /^ses_/)
    assert.equal(sessionLinkFromEvents(resumed.agent.session.snapshotEvents()).extra.lazy, undefined)
    resumed.agent.followup(host.userMessage('LAZY_RESUME_MESSAGE'))
    await resumed.agent.whenIdle()
    assert.deepEqual(host.agentErrors, [])
    assert.equal(assistantText(resumed.agent), 'RESUME_LAZY_OK')
  } finally {
    await resumed?.dispose?.().catch(() => {})
    await host.dispose()
    await mock.close()
  }
})

dshTest('M3-B1 OpenCode Driver: two sessions isolated, failure reported, native driver unaffected', async () => {
  const mock = await createMockLlm({ shouldFail: (prompt) => prompt.includes('M3B1_FAIL') })
  const { host, dock } = await setupHost(mock.url)
  const handles = []
  try {
    const ids = ['sess-opencode-a', 'sess-opencode-b', 'sess-opencode-fail']
    for (const id of ids) dock.selectDriver(id, 'opencode')
    const [a, b, failed] = await Promise.all(ids.map((sessionId) => host.ctx.agents.create({
      sessionId, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' },
    })))
    handles.push(a, b, failed)
    assert.equal(new Set([a.link.extra.tempDir, b.link.extra.tempDir, failed.link.extra.tempDir]).size, 3)
    assert.equal(new Set([a.runtime.ctx.sdk, b.runtime.ctx.sdk, failed.runtime.ctx.sdk]).size, 3)
    assert.equal(new Set([a.link.nativeSessionId, b.link.nativeSessionId, failed.link.nativeSessionId]).size, 3)
    assert.equal(dock.getDriver('opencode').inspect().activeSessions, 3)
    a.agent.followup(host.userMessage('M3B1_TEXT session A'))
    b.agent.followup(host.userMessage('M3B1_TEXT session B'))
    await Promise.all([a.agent.whenIdle(), b.agent.whenIdle()])
    assert.equal(assistantText(a.agent), 'M3B1_DSH_OK')
    assert.equal(assistantText(b.agent), 'M3B1_DSH_OK')
    assert.equal(eventsOf(a.agent, 'assistant/message').length, 1)
    assert.equal(eventsOf(b.agent, 'assistant/message').length, 1)

    failed.agent.followup(host.userMessage('M3B1_FAIL force error'))
    await failed.agent.whenIdle()
    assert.equal(failed.agent.status, 'idle')
    assert.ok(host.agentErrors.some((e) => e.message.includes('OpenCode execution reported an error') || e.message.includes('MOCK_LLM_FAILURE')))
    assert.ok(eventsOf(failed.agent, 'turn/end').some((e) => e.data.reason.kind === 'error'))

    await a.dispose()
    assert.equal(host.ctx.agents.get('sess-opencode-a'), undefined)
    assert.equal(host.ctx.agents.get('sess-opencode-b'), b.agent)
    assert.equal(b.agent.status, 'idle')
    assert.doesNotThrow(() => b.agent.model.select({ provider: 'm1-ping', model: 'other-model' }))
    assert.deepEqual(b.agent.model.current(), { provider: 'm1-ping', model: 'other-model' })
    // B2.1 + 1.4 O3: steer/inject supported; maintenance runs from true idle
    // and refuses synchronously while the idle steer opened a turn.
    assert.doesNotThrow(() => b.agent.steer(host.userMessage('steer after idle becomes a followup turn')))
    assert.doesNotThrow(() => b.agent.inject(host.userMessage('inject context')))
    assert.throws(() => b.agent.runMaintenance(async () => {}), (error) => error?.code === 'AGENT_BUSY')
    await b.agent.whenIdle()
    assert.equal(await b.agent.runMaintenance(async () => 'maintained'), 'maintained')
    assert.equal(b.agent.status, 'idle')

    // Native Driver remains the default and still works after external sessions.
    const native = await host.ctx.agents.create({ sessionId: 'sess-native-still-works', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    handles.push(native)
    assert.equal(native.driverId, 'native')
    native.agent.followup(host.userMessage('native hello'))
    await native.agent.whenIdle()
    assert.equal(assistantText(native.agent), 'pong')
  } finally {
    for (const handle of handles) await handle.dispose().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
