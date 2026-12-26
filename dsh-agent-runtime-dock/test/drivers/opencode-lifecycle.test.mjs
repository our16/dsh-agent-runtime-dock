import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'
import { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } from '../../test-support/opencode.mjs'
import { DriverResumeFailedError } from '../../src/errors.mjs'

const available = hasDshPackages() && hasOpenCode()
if (hasDshPackages()) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 not available' }, fn)

async function setupHost(mockUrl) {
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m3b1-lifecycle-'))
  const mounted = await host.mountPlugin({
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  const manager = host.ctx.get('agentRuntimeManagement')
  return { host, dock, manager }
}

dshTest('M3-B1: startup failure cleans temp dirs and never falls back to Native', async () => {
  const mock = await createMockLlm()
  const { host, dock, manager } = await setupHost(mock.url)
  try {
    manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
    await manager.detectRuntime('opencode')
    const originalBuildSdkConfig = manager.adapters.buildSdkConfig
    manager.adapters.buildSdkConfig = () => { throw new Error('simulated embedded SDK start failure') }
    dock.selectDriver('sess-start-fail', 'opencode')
    try {
      await assert.rejects(
        () => host.ctx.agents.create({ sessionId: 'sess-start-fail', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } }),
        (error) => error?.code === 'OPENCODE_START_FAILED' || error?.code === 'OPENCODE_MODEL_BINDING_FAILED',
      )
    } finally {
      manager.adapters.buildSdkConfig = originalBuildSdkConfig
    }
    assert.equal(host.ctx.agents.get('sess-start-fail'), undefined)
    assert.equal(host.llmCalls.length, 0)
    assert.equal(dock.getBinding('sess-start-fail'), undefined)
    assert.equal(manager.launcher.tempDirs.size, 0)
    assert.equal(dock.getDriver('opencode').inspect().activeSessions, 0)
  } finally {
    await mock.close()
    await host.dispose()
  }
})

dshTest('M3-B1: embedded event-stream disconnect detected, cross-process resume explicitly deferred', async () => {
  const mock = await createMockLlm()
  const { host, dock, manager } = await setupHost(mock.url)
  let handle
  try {
    manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
    await manager.detectRuntime('opencode')
    dock.selectDriver('sess-disconnect', 'opencode')
    handle = await host.ctx.agents.create({ sessionId: 'sess-disconnect', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    const opencodeDriver = dock.getDriver('opencode')
    await assert.rejects(
      () => opencodeDriver.resume(host.ctx, { resumeSessionId: 'sess-cross-process-absent' }, { driverId: 'opencode', link: handle.link }),
      DriverResumeFailedError,
    )
    handle.runtime.ctx.stream.simulateDisconnect('transport-lost')
    const deadline = Date.now() + 10000
    while (opencodeDriver.inspect().sessions[0]?.sseStatus !== 'disconnected' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.equal(opencodeDriver.inspect().sessions[0]?.sseStatus, 'disconnected')
    handle.agent.followup(host.userMessage('after disconnect'))
    await handle.agent.whenIdle()
    assert.equal(handle.agent.status, 'idle')
    assert.equal(host.llmCalls.length, 0)
    assert.ok(host.agentErrors.length > 0)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})