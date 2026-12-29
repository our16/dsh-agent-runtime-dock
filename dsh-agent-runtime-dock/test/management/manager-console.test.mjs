import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { RuntimeRegistry } from '../../src/management/runtime-registry.mjs'
import { RuntimeModelResolver } from '../../src/management/model-resolver.mjs'
import { ModelAdapterRegistry, claudeModelAdapter } from '../../src/management/model-adapters.mjs'
import { AgentRuntimeManager } from '../../src/management/manager.mjs'
import { createManagementConsole } from '../../src/management/console-server.mjs'
import { MemoryModelBindingStore } from '../../src/management/model-binding.mjs'

const SECRET = 'sk-manager-secret-1234567890'

function makeFakeCli(dir, name, version = '2.1.0') {
  const script = path.join(dir, `${name}.mjs`)
  fs.writeFileSync(script, `
    const args = process.argv.slice(2)
    if (args.includes('--version')) {
      console.log('${name} ${version} ' + (process.env.ANTHROPIC_AUTH_TOKEN ?? ''))
      process.exit(0)
    }
    console.log(JSON.stringify({ args, hasSecret: Boolean(process.env.ANTHROPIC_AUTH_TOKEN), model: process.env.ANTHROPIC_MODEL ?? null }))
  `)
  if (process.platform === 'win32') {
    const shim = path.join(dir, `${name}.cmd`)
    fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
    return shim
  }
  const shim = path.join(dir, name)
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 })
  return shim
}

function makeManager(dir, options = {}) {
  const state = {
    selection: { provider: 'deepseek-official', model: 'deepseek-flash' },
    modelInfo: { provider: 'deepseek-official', id: 'deepseek-flash', name: 'DeepSeek Flash', context: { contextWindow: 128000 }, defaultMaxTokens: 8192 },
    endpoint: 'https://api.deepseek.com/anthropic',
    secretRef: 'DEEPSEEK_API_KEY',
    credentialConfigured: true,
  }
  const source = {
    async readSelection() { return state.selection },
    async resolveModelInfo(provider, model) { return { ...state.modelInfo, provider, id: model } },
    listConfigurableProviders() {
      return [{ provider: 'deepseek-official', displayName: 'DeepSeek API', settingsNs: 'llm-deepseek', settingsPath: [], defaultBaseURL: state.endpoint }]
    },
    describeSettings() { return [{ ns: 'llm-deepseek', revision: 1, value: { apiKeyEnv: state.secretRef } }] },
    getLaunchEnv() { return undefined },
    async credentialStatus(ref) { return { secretRef: ref, configured: state.credentialConfigured, source: 'store' } },
    async resolveSecret(ref) { return ref === state.secretRef && state.credentialConfigured ? SECRET : undefined },
  }
  const resolver = new RuntimeModelResolver({ source, now: () => 1000 })
  const registry = new RuntimeRegistry()
  const adapters = new ModelAdapterRegistry(options.adapters ?? [claudeModelAdapter])
  const bindingStore = new MemoryModelBindingStore()
  const manager = new AgentRuntimeManager({
    registry,
    resolver,
    adapters,
    bindingStore,
    listRegisteredDrivers: options.listRegisteredDrivers ?? (() => ['claude']),
    authProbe: options.authProbe ?? (() => ({ status: 'authenticated' })),
    env: {
      PATH: options.binDir,
      APPDATA: path.join(dir, 'no-appdata'),
      LOCALAPPDATA: path.join(dir, 'no-localappdata'),
      USERPROFILE: path.join(dir, 'no-home'),
    },
    platform: process.platform,
    tempRoot: path.join(dir, 'launch-tmp'),
    now: () => 5000,
    allowUnverifiedAdapters: options.allowUnverifiedAdapters === true,
  })
  return { manager, state, registry, source, bindingStore }
}

test('AgentRuntimeManager: detectAll state machine, model status, config updates, auth failure and test connection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m2-manager-'))
  try {
    const binDir = path.join(dir, 'bin')
    fs.mkdirSync(binDir, { recursive: true })
    const cli = makeFakeCli(binDir, 'claude')
    const { manager, state, registry } = makeManager(dir, { binDir })
    manager.registry.updateConfig('claude-code', { customPath: cli })
    const all = await manager.detectAll()
    assert.equal(all.summary.runtimes, 3)
    const byId = Object.fromEntries(all.runtimes.map((r) => [r.id, r]))
    assert.equal(byId['claude-code'].status, 'ready')
    assert.equal(byId['claude-code'].ready, true)
    assert.equal(byId['claude-code'].version, '2.1.0')
    assert.equal(byId['claude-code'].driver.registered, true)
    assert.equal(byId['claude-code'].cli.executablePath, path.resolve(cli))
    assert.equal(byId['claude-code'].cli.source, 'custom')
    assert.equal(byId['claude-code'].model.compatibility.compatible, true)
    assert.equal(byId['claude-code'].model.compatibility.adapterVerified, true)
    assert.equal(byId['opencode'].status, 'not_installed')
    assert.equal(byId['pi'].status, 'not_installed')
    assert.equal(manager.isRuntimeInstalled('claude-code'), true)
    assert.equal(manager.isRuntimeInstalled('opencode'), false)
    assert.equal(manager.isRuntimeInstalled('pi'), false)
    assert.equal(all.summary.available, 1)
    assert.equal(byId['claude-code'].authentication.status, 'authenticated')
    assert.equal(JSON.stringify(all).includes(SECRET), false, 'management snapshot must not contain secret values')
    assert.equal(JSON.stringify(byId['claude-code'].model.config).includes(SECRET), false)
    assert.equal(byId['claude-code'].model.config.credentials.secretRef, 'DEEPSEEK_API_KEY')
    assert.ok(byId['claude-code'].diagnostics.logs.length >= 1)

    // Model status is safe and reflects DSH config.
    const model = await manager.getModelStatus()
    assert.equal(model.available, true)
    assert.equal(model.source, 'dsh')
    assert.equal(model.config.providerId, 'deepseek-official')
    assert.equal(model.config.credentials.secretRef, 'DEEPSEEK_API_KEY')
    assert.equal(model.runtimeCompatibility['claude-code'].compatible, true)
    assert.equal(JSON.stringify(model).includes(SECRET), false)
    assert.equal(model.adapters.find((a) => a.id === 'claude').verified, true)

    // Model config change produces a new source revision; endpoint incompatibility flips status.
    state.selection = { provider: 'deepseek-official', model: 'deepseek-pro' }
    state.modelInfo = { provider: 'deepseek-official', id: 'deepseek-pro', name: 'DeepSeek Pro', context: { contextWindow: 200000 }, defaultMaxTokens: 16384 }
    const changed = await manager.getModelStatus()
    assert.equal(changed.config.modelId, 'deepseek-pro')
    assert.notEqual(changed.config.source.revision, model.config.source.revision)
    const detectedChanged = await manager.detectRuntime('claude-code')
    assert.equal(detectedChanged.model.config.modelId, 'deepseek-pro')

    state.endpoint = 'ftp://127.0.0.1:1234/v1'
    const detailEndpoint = await manager.detectRuntime('claude-code')
    assert.equal(detailEndpoint.status, 'model_incompatible')
    assert.equal(detailEndpoint.ready, false)
    assert.ok(detailEndpoint.model.compatibility.reasons.some((r) => r.code === 'CHECK_ENDPOINT'))
    state.endpoint = 'https://api.deepseek.com/anthropic'

    // Missing DSH model service => model pending / detected (not ready).
    const modelUnavailable = makeManager(dir, { binDir })
    modelUnavailable.source.readSelection = async () => { throw new Error('agentDefaultModel missing') }
    const unavailableDetail = await modelUnavailable.manager.detectRuntime('claude-code')
    assert.equal(unavailableDetail.model.available, false)
    assert.equal(unavailableDetail.model.compatibility.status, 'pending')
    assert.equal(unavailableDetail.status, 'detected')
    modelUnavailable.manager.dispose()

    // Authentication unknown / required: never reported ready.
    const unknownMgr = makeManager(dir, { binDir, authProbe: () => ({ status: 'unknown' }) })
    unknownMgr.manager.registry.updateConfig('claude-code', { customPath: cli })
    assert.equal((await unknownMgr.manager.detectRuntime('claude-code')).status, 'authentication_unknown')
    unknownMgr.manager.dispose()
    const requiredMgr = makeManager(dir, { binDir, authProbe: () => ({ status: 'required' }) })
    requiredMgr.manager.registry.updateConfig('claude-code', { customPath: cli })
    assert.equal((await requiredMgr.manager.detectRuntime('claude-code')).status, 'authentication_required')
    requiredMgr.manager.dispose()

    // Unregistered driver prevents ready.
    const noDriverMgr = makeManager(dir, { binDir, listRegisteredDrivers: () => [] })
    noDriverMgr.manager.registry.updateConfig('claude-code', { customPath: cli })
    const noDriver = await noDriverMgr.manager.detectRuntime('claude-code')
    assert.equal(noDriver.status, 'detected')
    assert.ok(noDriver.health.reasons.some((r) => r.code === 'DRIVER_NOT_REGISTERED'))
    noDriverMgr.manager.dispose()

    // Config update / disable / forbidden model fields.
    const updated = manager.updateRuntimeConfig('claude-code', { timeoutMs: 8000 })
    assert.equal(updated.config.timeoutMs, 8000)
    assert.throws(() => manager.updateRuntimeConfig('claude-code', { model: 'x' }), (e) => e.code === 'RUNTIME_CONFIG_FORBIDDEN')
    manager.setEnabled('claude-code', false)
    const disabled = await manager.detectRuntime('claude-code')
    assert.equal(disabled.enabled, false)
    assert.equal(disabled.ready, false)
    assert.ok(disabled.health.reasons.some((r) => r.code === 'RUNTIME_DISABLED'))
    assert.equal((await manager.testConnection('claude-code')).ok, false)
    manager.setEnabled('claude-code', true)

    // Test connection launches CLI with DSH model env injected and redacts secret in output.
    const tested = await manager.testConnection('claude-code')
    assert.equal(tested.ok, true, JSON.stringify(tested))
    assert.equal(tested.stage, 'runtime')
    assert.equal(tested.exitCode, 0)
    assert.match(tested.stdout, /fake-claude|claude 2\.1\.0|\[REDACTED\]/)
    assert.equal(tested.stdout.includes(SECRET), false)
    assert.equal(tested.stderr.includes(SECRET), false)
    assert.equal(tested.note.includes('does not make a model API request'), true)

    // Missing CLI failure path: a fresh manager whose PATH has no runtime.
    const noCli = makeManager(dir, { binDir: path.join(dir, 'empty-bin') })
    const missingTest = await noCli.manager.testConnection('claude-code')
    assert.equal(missingTest.ok, false)
    assert.equal(missingTest.stage, 'cli')
    noCli.manager.dispose()

    // Model incompatibility is also reported as a failed connection preparation.
    state.endpoint = 'ftp://127.0.0.1:1234/v1'
    const incompatibleTest = await manager.testConnection('claude-code')
    assert.equal(incompatibleTest.ok, false)
    assert.equal(incompatibleTest.stage, 'model')
    assert.ok(incompatibleTest.error.code === 'MODEL_INCOMPATIBLE')
    state.endpoint = 'https://api.deepseek.com/anthropic'
    manager.dispose()
    assert.equal(registry.getConfig('claude-code').enabled, true)
  } finally {
    // manager may already be disposed
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('AgentRuntimeManager: model binding through manager and launch with verified adapter (no secret in snapshots)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m2-manager2-'))
  try {
    const binDir = path.join(dir, 'bin')
    fs.mkdirSync(binDir, { recursive: true })
    const cli = makeFakeCli(binDir, 'claude')
    const { manager } = makeManager(dir, { binDir })
    manager.updateRuntimeConfig('claude-code', { customPath: cli })
    const created = await manager.resolveModelForSession({ sessionId: 's-bind', runtimeId: 'claude-code', driverId: 'claude', mode: 'create' })
    assert.equal(created.binding.bindingMode, 'created')
    assert.equal(created.binding.model.modelId, 'deepseek-flash')
    assert.equal(JSON.stringify(created).includes(SECRET), false)
    const stored = await manager.getModelBinding('s-bind')
    assert.equal(stored.driverId, 'claude')
    const resumed = await manager.resolveModelForSession({ sessionId: 's-bind', runtimeId: 'claude-code', driverId: 'claude', mode: 'resume' })
    assert.equal(resumed.source, 'session')
    assert.equal(resumed.binding.model.modelId, 'deepseek-flash')

    // Launch through manager (internal API) returns a handle without env/secret fields.
    const handle = await manager.launchRuntime('claude-code', { timeoutMs: 8000 })
    assert.equal(typeof handle.pid, 'number')
    assert.equal('env' in handle, false)
    assert.equal('spec' in handle, false)
    const result = await handle.exited
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(JSON.stringify(result).includes(SECRET), false)
    assert.equal(result.stdout.includes(SECRET), false)
    manager.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('AgentRuntimeManager: CLI version is informational and a newer version stays usable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m2-manager-version-'))
  const binDir = path.join(dir, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const cli = makeFakeCli(binDir, 'claude', '2.2.0')
  const { manager } = makeManager(dir, { binDir })
  try {
    manager.registry.updateConfig('claude-code', { customPath: cli })
    const detail = await manager.detectRuntime('claude-code')
    assert.equal(detail.version, '2.2.0')
    assert.equal(detail.status, 'ready')
    assert.equal(detail.ready, true)
    assert.equal(detail.versionSupport.range, '>=0.0.0')
    assert.equal(detail.versionCompatibility.status, 'compatible')
    assert.equal(detail.health.reasons.some((reason) => reason.code === 'VERSION_INCOMPATIBLE'), false)

    const all = await manager.detectAll()
    const detected = all.runtimes.find((runtime) => runtime.id === 'claude-code')
    assert.equal(detected.status, 'ready')
    assert.equal(detected.versionCompatibility.status, 'compatible')
    assert.equal(detected.versionSupport.range, '>=0.0.0')
  } finally {
    manager.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Management console HTTP server: serves UI and real API, token protected, never leaks secrets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m2-console-'))
  let consoleHandle
  let manager
  try {
    const binDir = path.join(dir, 'bin')
    fs.mkdirSync(binDir, { recursive: true })
    const cli = makeFakeCli(binDir, 'claude')
    const made = makeManager(dir, { binDir })
    manager = made.manager
    manager.updateRuntimeConfig('claude-code', { customPath: cli })
    const token = 'test-management-token'
    consoleHandle = await createManagementConsole({ manager, host: '127.0.0.1', port: 0, token })
    assert.equal(consoleHandle.url.startsWith('http://127.0.0.1:'), true)

    const page = await fetch(consoleHandle.url)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.match(html, /Agent Runtime/)
    assert.match(html, /管理中心/)
    assert.match(html, /\/api\/management\/runtimes/)

    const unauthorized = await fetch(`${consoleHandle.url}api/management/runtimes`)
    assert.equal(unauthorized.status, 401)
    assert.equal((await unauthorized.json()).error.code, 'CONSOLE_UNAUTHORIZED')

    const headers = { 'x-management-token': token }
    const listRes = await fetch(`${consoleHandle.url}api/management/runtimes?refresh=1`, { headers })
    assert.equal(listRes.status, 200)
    const list = await listRes.json()
    assert.equal(list.summary.runtimes, 3)
    assert.equal(list.runtimes.find((r) => r.id === 'claude-code').status, 'ready')
    assert.equal(JSON.stringify(list).includes(SECRET), false)

    const detailRes = await fetch(`${consoleHandle.url}api/management/runtimes/claude-code`, { headers })
    assert.equal(detailRes.status, 200)
    const detail = await detailRes.json()
    assert.equal(detail.status, 'ready')
    assert.equal(JSON.stringify(detail).includes(SECRET), false)

    const modelRes = await fetch(`${consoleHandle.url}api/management/model`, { headers })
    const model = await modelRes.json()
    assert.equal(model.available, true)
    assert.equal(JSON.stringify(model).includes(SECRET), false)

    const patchRes = await fetch(`${consoleHandle.url}api/management/runtimes/claude-code/config`, {
      method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ timeoutMs: 9000, envOverrides: { HTTP_PROXY: 'http://127.0.0.1:7890' } }),
    })
    assert.equal(patchRes.status, 200)
    const patched = await patchRes.json()
    assert.equal(patched.config.timeoutMs, 9000)

    const forbiddenRes = await fetch(`${consoleHandle.url}api/management/runtimes/claude-code/config`, {
      method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'hijack' }),
    })
    assert.equal(forbiddenRes.status, 400)
    assert.equal((await forbiddenRes.json()).error.code, 'RUNTIME_CONFIG_FORBIDDEN')

    const disableRes = await fetch(`${consoleHandle.url}api/management/runtimes/claude-code/enable`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }),
    })
    assert.equal(disableRes.status, 200)
    assert.equal((await disableRes.json()).enabled, false)
    const enableRes = await fetch(`${consoleHandle.url}api/management/runtimes/claude-code/enable`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }),
    })
    assert.equal(enableRes.status, 200)

    const probeRes = await fetch(`${consoleHandle.url}api/management/runtimes/claude-code/probe`, { method: 'POST', headers })
    assert.equal(probeRes.status, 200)
    assert.equal((await probeRes.json()).status, 'ready')

    const testRes = await fetch(`${consoleHandle.url}api/management/runtimes/claude-code/test-connection`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({}),
    })
    assert.equal(testRes.status, 200)
    const tested = await testRes.json()
    assert.equal(tested.ok, true, JSON.stringify(tested))
    assert.equal(JSON.stringify(tested).includes(SECRET), false)

    const logsRes = await fetch(`${consoleHandle.url}api/management/runtimes/claude-code/logs`, { headers })
    const logsText = await logsRes.text()
    assert.equal(logsText.includes(SECRET), false)
    assert.match(logsText, /detected/)

    // The lazy secret-bearing prepareLaunch() is intentionally not an HTTP endpoint.
    const prepareRes = await fetch(`${consoleHandle.url}api/management/prepare-launch`, { method: 'POST', headers })
    assert.equal(prepareRes.status, 404)

    const unknownRes = await fetch(`${consoleHandle.url}api/management/runtimes/nope`, { headers })
    assert.equal(unknownRes.status, 404)
    assert.equal((await unknownRes.json()).error.code, 'RUNTIME_UNKNOWN')

    await consoleHandle.close()
    consoleHandle = undefined
    manager.dispose()
    manager = undefined
  } finally {
    if (consoleHandle) await consoleHandle.close()
    manager?.dispose()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
