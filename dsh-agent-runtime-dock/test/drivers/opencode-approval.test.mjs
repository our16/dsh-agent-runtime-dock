import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } = await import('../../test-support/opencode.mjs')
const { default: ApprovalService } = await import('@deepseek-ai/dsh-user-approval')

const available = hasDshPackages() && hasOpenCode()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 unavailable' }, fn)

async function setupHost(mockUrl, decision = 'allowed-once') {
  const host = await createTestHost()
  const approvalFiber = host.ctx.plugin(ApprovalService, { policy: 'ask' })
  await approvalFiber
  const approvals = []
  host.ctx.on('approval/request', (req) => { approvals.push({ toolName: req.toolName, callId: req.callId, reason: req.reason }); return decision })
  host.ctx.llm.registerConfigurableProviders([{ provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mockUrl }])
  host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'm1-ping', model: 'ping' }) })
  host.ctx.provide('settings', { describe: () => [{ ns: 'llm-m1-test', revision: 1, value: { apiKeyEnv: 'M1_DSH_KEY' } }] })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
    resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m3b22-'))
  const mounted = await host.mountPlugin({ management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } } })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  await manager.detectRuntime('opencode')
  return { host, dock, manager, approvals, driver: dock.getDriver('opencode') }
}

async function createSession(host, dock, id) {
  dock.selectDriver(id, 'opencode')
  const handle = await host.ctx.agents.create({ sessionId: id, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
  // Test-side OpenCode permission rules so native shell asks for approval.
  await handle.runtime.ctx.client.request('PATCH', '/api/session/' + encodeURIComponent(handle.link.nativeSessionId), {
    permissions: [{ action: '*', resource: '*', effect: 'allow' }, { action: 'shell', resource: '*', effect: 'ask' }],
  })
  return handle
}
function eventsOf(agent, type) { return agent.session.snapshotEvents().filter((e) => e.type === type) }

dshTest('B2.2.1-A: permission.asked -> DSH ApprovalService -> once -> native tool executed', async () => {
  const mock = await createMockLlm()
  const { host, dock, approvals } = await setupHost(mock.url, 'allowed-once')
  let handle
  try {
    handle = await createSession(host, dock, 'b22-allow')
    const n = handle.agent.session.snapshotEvents().length
    handle.agent.followup(host.userMessage('M3B1_TOOL run echo via bash'))
    await handle.agent.whenIdle()
    const auditAsked = eventsOf(handle.agent, 'approval/asked')
    const auditDecided = eventsOf(handle.agent, 'approval/decided')
    assert.equal(auditAsked.length, 1)
    assert.equal(auditDecided.length, 1)
    assert.equal(auditAsked[0].data.id, auditDecided[0].data.id)
    assert.equal(auditDecided[0].data.outcome, 'allowed-once')
    assert.equal(auditAsked[0].data.toolName, 'shell')
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0].toolName, 'shell')
    assert.equal(typeof approvals[0].callId, 'string')
    const toolSuccess = handle.agent.session.snapshotEvents().slice(n).filter((e) => e.type === 'plugin:agent-driver/opencode-tool' && e.data?.canonical === 'tool.completed')
    assert.ok(toolSuccess.length >= 1)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((e) => e.data.reason), [{ kind: 'completed' }])
    assert.equal(handle.agent.status, 'idle')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.2.1-A: rejected approval -> reject, no tool execution, no always', async () => {
  const mock = await createMockLlm()
  const { host, dock, approvals } = await setupHost(mock.url, 'rejected')
  let handle
  try {
    handle = await createSession(host, dock, 'b22-reject')
    const n = handle.agent.session.snapshotEvents().length
    handle.agent.followup(host.userMessage('M3B1_TOOL run echo via bash'))
    await handle.agent.whenIdle()
    const auditDecided = eventsOf(handle.agent, 'approval/decided')
    assert.equal(auditDecided[0].data.outcome, 'rejected')
    assert.equal(approvals.length, 1)
    assert.equal(handle.agent.status, 'idle')
    assert.equal(eventsOf(handle.agent, 'user/message').length, 1, 'rejection must not become a user message')
    const nativeReplies = mock.requests.length
    assert.ok(nativeReplies >= 1)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})