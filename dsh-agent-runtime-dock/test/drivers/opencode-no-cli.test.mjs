/**
 * OpenCode Driver must work with the bundled embedded SDK even when no
 * external `opencode` CLI is installed (PATH/global bin dirs empty).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'
import { createMockLlm, FAKE_SECRET } from '../../test-support/opencode.mjs'

const available = hasDshPackages()
if (hasDshPackages()) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH 0.4 packages not found (set DSH_NODE_MODULES)' }, fn)

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}
function assistantText(agent) {
  return eventsOf(agent, 'assistant/message').map((event) => event.data.message.content.filter((c) => c.type === 'text').map((c) => c.text).join('')).join('')
}

async function setupHost(mockUrl) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-opencode-no-cli-'))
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
  // Simulate a machine on which no external CLI is installed.
  manager.env = { PATH: '', APPDATA: '', LOCALAPPDATA: '', USERPROFILE: '' }
  manager.recentDetections.clear()
  manager.cache.clear()
  const detail = await manager.detectRuntime('opencode', { runProbe: false })
  assert.equal(detail.cli.installed, false)
  assert.equal(detail.version, undefined)
  return { host, manager, dock: host.ctx.get('agentRuntimeDock'), root }
}

dshTest('OpenCode Driver: starts the embedded SDK without any external CLI installed', async () => {
  const mock = await createMockLlm()
  const { host, dock, root } = await setupHost(mock.url)
  let handle
  try {
    const sessionId = 'sess-opencode-no-cli'
    dock.selectDriver(sessionId, 'opencode')
    handle = await host.ctx.agents.create({
      sessionId,
      meta: { cwd: root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    assert.equal(handle.driverId, 'opencode')
    assert.match(handle.link.nativeSessionId, /^ses_/)
    assert.equal(handle.runtime.ctx.runtimeVersion, '2.6.7')
    handle.agent.followup(host.userMessage('NO_CLI_EMBEDDED_SDK'))
    await handle.agent.whenIdle()
    assert.deepEqual(host.agentErrors, [])
    assert.equal(assistantText(handle.agent), 'M3B1_DSH_OK')
    assert.equal(mock.requests.length >= 1, true)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
