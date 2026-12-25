import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'
import { MODEL_BINDING_RECORD_TYPE, sessionModelBindingFromEvents } from '../../src/management/model-binding.mjs'

const available = hasDshPackages()
if (available) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH 0.3 packages not found' }, fn)

const SECRET = 'sk-real-host-secret-abcdef'

function createFakeCli(dir) {
  const script = path.join(dir, 'fake-claude.mjs')
  fs.writeFileSync(script, `
    if (process.argv.slice(2).includes('--version')) {
      console.log('fake-claude 2.1.0 ' + (process.env.ANTHROPIC_AUTH_TOKEN ?? ''))
      process.exit(0)
    }
    console.log('ran')
  `)
  if (process.platform === 'win32') {
    const shim = path.join(dir, 'fake-claude.cmd')
    fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
    return shim
  }
  const shim = path.join(dir, 'fake-claude')
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 })
  return shim
}

dshTest('real DSH host: plugin exposes management API + console, resolves DSH model config, redacts secrets, persists session model binding', async () => {
  const host = await createTestHost()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m2-host-'))
  let mounted
  try {
    const fakeCli = createFakeCli(dir)
    const stateFile = path.join(dir, 'runtimes.json')
    // Real host services we can provide without loading the full Web stack:
    // llm already has the m1-ping adapter; add a configurable-provider entry
    // and minimal agentDefaultModel/settings/credentials services so the
    // production DshModelSource reads them through their documented shapes.
    host.ctx.llm.registerConfigurableProviders([
      { provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: 'https://api.deepseek.com/anthropic' },
    ])
    host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'm1-ping', model: 'ping' }) })
    host.ctx.provide('settings', {
      describe: ({ redactSecrets } = {}) => {
        assert.equal(redactSecrets, true)
        return [{ ns: 'llm-m1-test', revision: 2, value: { apiKeyEnv: 'M1_DSH_KEY' } }]
      },
    })
    host.ctx.provide('credentials', {
      describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
      resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: SECRET, source: 'file' } : undefined),
    })

    mounted = await host.mountPlugin({
      management: {
        stateFile,
        autoDetectOnStart: false,
        console: { enabled: true, host: '127.0.0.1', port: 0, token: 'integration-token' },
      },
    })
    assert.equal(mounted.error, undefined)
    const dock = host.ctx.get('agentRuntimeDock')
    const manager = host.ctx.get('agentRuntimeManagement')
    assert.ok(manager)
    assert.equal(dock.management, manager)
    const consoleInfo = host.ctx.get('agentRuntimeConsole')
    assert.ok(consoleInfo)
    assert.match(consoleInfo.url, /^http:\/\/127\.0\.0\.1:\d+\/$/)

    // Real host + console: model status comes from DSH services and contains no secret.
    const model = await manager.getModelStatus()
    assert.equal(model.available, true)
    assert.equal(model.config.providerId, 'm1-ping')
    assert.equal(model.config.modelId, 'ping')
    assert.equal(model.config.endpoint, 'https://api.deepseek.com/anthropic')
    assert.equal(model.config.credentials.source, 'dsh')
    assert.equal(model.config.credentials.secretRef, 'M1_DSH_KEY')
    assert.equal(model.config.credentials.configured, true)
    assert.equal(model.config.credentials.providerSource, 'file')
    assert.equal(JSON.stringify(model).includes(SECRET), false)

    const headers = { 'x-management-token': 'integration-token' }
    const apiModel = await fetch(`${consoleInfo.url}api/management/model`, { headers })
    assert.equal(apiModel.status, 200)
    const apiModelText = await apiModel.text()
    assert.equal(apiModelText.includes(SECRET), false)

    // Configure a fake Claude CLI as custom path and detect through the real host plugin.
    manager.updateRuntimeConfig('claude-code', { customPath: fakeCli })
    const detail = await manager.detectRuntime('claude-code')
    assert.equal(detail.cli.installed, true)
    assert.equal(detail.version, '2.1.0')
    assert.equal(detail.model.available, true)
    assert.equal(detail.model.compatibility.compatible, true, JSON.stringify(detail.model))
    assert.equal(detail.model.compatibility.adapterVerified, true)
    assert.equal(detail.status, 'authentication_unknown', 'auth is unknown without an explicit non-invasive confirmation')
    assert.equal(detail.ready, false)
    // M4-L1 registers the Claude Driver for runtimeId `claude-code` by default.
    assert.equal(detail.driver.registered, true)
    assert.equal(JSON.stringify(detail).includes(SECRET), false)
    assert.equal(fs.existsSync(stateFile), true)

    // Connection test launches the fake CLI with DSH credential injected in env and redacts its output.
    const tested = await manager.testConnection('claude-code')
    assert.equal(tested.ok, true, JSON.stringify(tested))
    assert.equal(tested.stdout.includes(SECRET), false)
    assert.match(tested.stdout, /\[REDACTED\]/)
    assert.equal(JSON.stringify(tested).includes(SECRET), false)

    // Session model binding persisted as an ignorable plugin record in the real Session log.
    const handle = await host.ctx.agents.create({
      sessionId: 'sess-m2-bind', meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    const created = await manager.resolveModelForSession({ sessionId: 'sess-m2-bind', runtimeId: 'claude-code', driverId: 'claude', mode: 'create' })
    assert.equal(created.binding.model.modelId, 'ping')
    assert.equal(created.binding.model.providerId, 'm1-ping')
    const record = handle.agent.session.snapshotEvents().find((event) => event.type === MODEL_BINDING_RECORD_TYPE)
    assert.ok(record, 'model binding record must be appended to the live Session log')
    assert.equal(record.ignorable, true)
    assert.equal(record.data.model.modelId, 'ping')
    assert.equal(JSON.stringify(record.data).includes(SECRET), false)
    await handle.dispose()

    // After dispose, the binding is read back from the persisted Session log.
    const persistedBinding = await manager.getModelBinding('sess-m2-bind')
    assert.equal(persistedBinding.driverId, 'claude')
    assert.equal(persistedBinding.model.modelId, 'ping')
    assert.equal(sessionModelBindingFromEvents([]), undefined)

    // M1 Native flow still works after management integration.
    const native = await host.ctx.agents.create({ sessionId: 'sess-m2-native', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    assert.equal(host.ctx.agents.get('sess-m2-native'), native.agent)
    await native.dispose()

    // Unload: manager and console service disappear with the plugin; Native factory still releases.
    await mounted.fiber.dispose()
    mounted = undefined
    assert.equal(host.ctx.get('agentRuntimeManagement'), undefined)
    assert.equal(host.ctx.get('agentRuntimeConsole'), undefined)
    assert.equal(host.ctx.get('agentLoop'), undefined)
    assert.equal(host.ctx.get('agentRuntimeDock'), undefined)
  } finally {
    if (mounted) await mounted.fiber.dispose().catch(() => {})
    await host.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
