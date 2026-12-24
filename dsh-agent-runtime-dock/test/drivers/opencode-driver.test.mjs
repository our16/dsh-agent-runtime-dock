import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'
import { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } from '../../test-support/opencode.mjs'
import { SESSION_LINK_RECORD_TYPE } from '../../src/link.mjs'

const available = hasDshPackages() && hasOpenCode()
if (hasDshPackages()) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 not available' }, fn)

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

dshTest('M3-B1 OpenCode Driver: explicit routing, real private serve, SSE streaming, DSH transcript, disposal', async () => {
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
    assert.equal(dock.getDriver('opencode').manifest.compatLevel, 'L1')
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
    assert.ok(Number.isInteger(handle.link.extra.serverPid) && handle.link.extra.serverPid > 0)
    assert.ok(Number.isInteger(handle.link.extra.port) && handle.link.extra.port > 0)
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
    const serverPid = handle.link.extra.serverPid
    await handle.dispose()
    assert.equal(fs.existsSync(tempDir), false)
    assert.equal(host.ctx.agents.get(sessionId), undefined)
    assert.equal(dock.getDriver('opencode').inspect().activeSessions, 0)
    if (process.platform === 'win32') {
      const { spawnSync } = await import('node:child_process')
      const check = spawnSync('tasklist', ['/FI', 'PID eq ' + serverPid], { encoding: 'utf8' })
      assert.equal(String(check.stdout ?? '').includes(String(serverPid)), false, 'OpenCode server process should be gone')
    }
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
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
    assert.equal(new Set([a.link.extra.port, b.link.extra.port, failed.link.extra.port]).size, 3)
    assert.equal(new Set([a.link.extra.tempDir, b.link.extra.tempDir, failed.link.extra.tempDir]).size, 3)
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
    b.agent.model.select && assert.throws(() => b.agent.model.select({ provider: 'm1-ping', model: 'ping' }))
    // B2.1: steer/inject supported; maintenance and dynamic model selection still refused.
    assert.doesNotThrow(() => b.agent.steer(host.userMessage('steer after idle degenerates to followup')))
    assert.doesNotThrow(() => b.agent.inject(host.userMessage('inject context')))
    assert.throws(() => b.agent.runMaintenance(async () => {}))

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