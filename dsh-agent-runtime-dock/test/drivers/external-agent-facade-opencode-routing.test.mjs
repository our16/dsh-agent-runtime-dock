import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } = await import('../../test-support/opencode.mjs')

const available = hasDshPackages() && hasOpenCode()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 not available' }, fn)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(20)
  }
  return predicate()
}

async function setupHost(mockUrl) {
  const host = await createTestHost()
  host.ctx.llm.registerConfigurableProviders([{ provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mockUrl }])
  host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'm1-ping', model: 'ping' }) })
  host.ctx.provide('settings', { describe: () => [{ ns: 'llm-m1-test', revision: 1, value: { apiKeyEnv: 'M1_DSH_KEY' } }] })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
    resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-facade-oc-routing-'))
  const mounted = await host.mountPlugin({ management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } } })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  await manager.detectRuntime('opencode')
  return { host, dock, manager }
}

dshTest('OpenCode routing: idle inject is consumed in the follow-up turn; mid-turn steer/inject stays ordered', async () => {
  const mock = await createMockLlm({ script: (p) => ({ deltas: ['OC_', 'OK'], tools: [], delayMs: 900 }) })
  const { host, dock } = await setupHost(mock.url)
  let handle
  try {
    dock.selectDriver('oc-route', 'opencode')
    handle = await host.ctx.agents.create({ sessionId: 'oc-route', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    handle.agent.inject(host.userMessage('IDLE_INJECT_CTX'))
    assert.equal(handle.agent.status, 'idle')
    assert.equal(handle.agent.inbox.nextStep.length, 1)
    handle.agent.followup(host.userMessage('OC_PRIMARY_TURN'))
    assert.equal(handle.agent.status, 'running')
    assert.ok(await waitFor(() => mock.requests.some((r) => r.promptSnippet.includes('OC_PRIMARY_TURN'))), 'primary turn reached the mock LLM')
    handle.agent.steer(host.userMessage('OC_STEER_ONE'))
    handle.agent.inject(host.userMessage('OC_INJECT_TWO'))
    await handle.agent.whenIdle()
    assert.equal(handle.agent.status, 'idle')
    assert.equal(handle.agent.inbox.hasPending, false)
    const snippets = mock.requests.map((r) => r.promptSnippet)
    assert.ok(snippets.some((s) => s.includes('OC_PRIMARY_TURN')))
    assert.ok(snippets.some((s) => s.includes('IDLE_INJECT_CTX')), 'idle inject reached the model')
    assert.ok(snippets.findIndex((s) => s.includes('OC_STEER_ONE')) >= snippets.findIndex((s) => s.includes('OC_PRIMARY_TURN')), 'steer follows the primary request')
    const turns = handle.agent.session.snapshotEvents().filter((e) => e.type === 'turn/start')
    assert.equal(turns.length, 1, 'idle inject must not open a turn of its own')
    const ends = handle.agent.session.snapshotEvents().filter((e) => e.type === 'turn/end')
    assert.deepEqual(ends.map((e) => e.data.reason), [{ kind: 'completed' }])
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
