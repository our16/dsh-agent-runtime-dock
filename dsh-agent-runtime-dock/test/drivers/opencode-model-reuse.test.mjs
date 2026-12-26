import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'
import { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } from '../../test-support/opencode.mjs'
import { RuntimeManagementError } from '../../src/management/errors.mjs'
import { modelConfigFingerprint } from '../../src/management/model-switch.mjs'
import { loadOpenCodeSdk } from '../../src/drivers/opencode/sdk-client.mjs'

const available = hasDshPackages() && hasOpenCode()
if (hasDshPackages()) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 not available' }, fn)

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}
function effortOf(body) {
  return body?.effort ?? body?.reasoning_effort ?? body?.output_config?.effort
}

/** Count embedded SDK host creations via the shared OpenCode.create static. */
async function createHostCounter() {
  const OpenCode = await loadOpenCodeSdk()
  const descriptor = Object.getOwnPropertyDescriptor(OpenCode, 'create')
  const originalCreate = OpenCode.create
  let count = 0
  Object.defineProperty(OpenCode, 'create', {
    configurable: true,
    writable: true,
    value: async (...args) => { count += 1; return originalCreate.apply(OpenCode, args) },
  })
  return {
    get count() { return count },
    async restore() { Object.defineProperty(OpenCode, 'create', descriptor) },
  }
}

async function setupHost(mock, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-oc-reuse-'))
  const host = await createTestHost()
  const state = {
    selection: { provider: 'm1-ping', model: 'ping' },
    endpoint: mock.url,
    settingsRevision: 1,
    maxTokens: 8192,
    secretRef: 'M1_DSH_KEY',
    configured: true,
    resolve: true,
    catalog: [],
  }
  const secretRefs = () => new Set([state.secretRef, 'M2_DSH_KEY'])
  host.adapter.resolveModel = async (provider, model) => ({
    provider,
    id: model,
    name: 'Model ' + model,
    context: { contextWindow: 128000 },
    defaultMaxTokens: state.maxTokens,
  })
  host.adapter.listModels = async (provider) => state.catalog.filter((item) => item.provider === provider)
  const providers = [
    { provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mock.url },
  ]
  if (options.secondEndpoint !== undefined) {
    host.ctx.llm.registerAdapter(['m2-ping'], host.adapter)
    providers.push({ provider: 'm2-ping', displayName: 'M2 Mock', settingsNs: 'llm-m2-test', settingsPath: [], defaultBaseURL: options.secondEndpoint })
  }
  host.ctx.llm.registerConfigurableProviders(providers)
  host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ ...state.selection }) })
  // Describe settings dynamically so state.endpoint/state.secretRef changes model the DSH config changing.
  host.ctx.provide('settings', {
    describe: () => [
      { ns: 'llm-m1-test', revision: state.settingsRevision, value: { apiKeyEnv: state.secretRef, baseURL: state.endpoint } },
      ...(options.secondEndpoint === undefined ? [] : [{ ns: 'llm-m2-test', revision: 1, value: { apiKeyEnv: 'M2_DSH_KEY', baseURL: options.secondEndpoint } }]),
    ],
  })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({ configured: secretRefs().has(ref) && state.configured === true, source: 'file', writable: true, masked: '****' }),
    resolve: async (ref) => {
      if (!secretRefs().has(ref)) return undefined
      if (state.resolve === false) return undefined
      return { value: FAKE_SECRET, source: 'file' }
    },
  })
  const mounted = await host.mountPlugin({
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  const detail = await manager.detectRuntime('opencode')
  assert.equal(detail.version, '2.6.7')
  return { host, root, state, manager, dock: host.ctx.get('agentRuntimeDock') }
}

async function createSession(host, dock, id, agentOptions = { provider: 'm1-ping', model: 'ping' }) {
  dock.selectDriver(id, 'opencode')
  return host.ctx.agents.create({ sessionId: id, meta: { cwd: host.root }, agentOptions })
}

async function runTurn(handle, host, text) {
  handle.agent.followup(host.userMessage(text))
  await handle.agent.whenIdle()
}

dshTest('O5 OpenCode reuse: same-provider catalog models switch inside one host, apply model+variant and keep history', async () => {
  const mock = await createMockLlm()
  const { host, state, manager, dock } = await setupHost(mock)
  state.catalog = [
    { provider: 'm1-ping', id: 'ping', name: 'Ping' },
    { provider: 'm1-ping', id: 'other-model', name: 'Other Model' },
    { provider: 'm1-ping', id: 'third-model', name: 'Third Model' },
  ]
  const counter = await createHostCounter()
  const originalCpSync = fs.cpSync
  const copies = []
  fs.cpSync = (from, to, opts) => { copies.push({ from: String(from), to: String(to) }); return originalCpSync(from, to, opts) }
  let handle
  try {
    const sessionId = 'sess-oc-reuse-one-host'
    handle = await createSession(host, dock, sessionId, { provider: 'm1-ping', model: 'ping', reasoningEffort: 'high' })
    assert.equal(counter.count, 1, 'initial session creates exactly one embedded host')
    const catalogSummary = handle.runtime.snapshot().hostCatalog
    assert.deepEqual(catalogSummary.catalogModelIds, ['ping', 'other-model', 'third-model'])
    assert.deepEqual(catalogSummary.models.find((m) => m.modelId === 'other-model').variantIds, ['low', 'high', 'max'])
    assert.equal(catalogSummary.secretFingerprint, undefined, 'snapshot must never expose the secret fingerprint')
    assert.equal(JSON.stringify(handle.link).includes('secretFingerprint'), false)
    await runTurn(handle, host, 'O5_TURN_ONE')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(mock.requests.length, 1)
    assert.equal(mock.requests[0].model, 'ping')
    assert.equal(effortOf(mock.requests[0].body), 'high')

    const initialSdk = handle.runtime.ctx.sdk
    const initialTempDir = handle.runtime.ctx.spec.tempDir
    const initialDataDir = handle.runtime.ctx.dataDir
    const initialNativeSessionId = handle.runtime.ctx.nativeSessionId
    const stateDir = handle.runtime.ctx.stateDir
    const initialBinding = await manager.getModelBinding(sessionId)
    copies.length = 0

    // Model + effort switch within the preloaded catalog: same host, same files.
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model', reasoningEffort: 'max' })
    await runTurn(handle, host, 'O5_TURN_TWO')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(mock.requests.length, 2)
    assert.equal(mock.requests[1].model, 'other-model')
    assert.equal(effortOf(mock.requests[1].body), 'max', 'reused host must apply the target variant')
    assert.match(JSON.stringify(mock.requests[1].body.messages), /O5_TURN_ONE/, 'reused host must keep prior conversation history')
    assert.equal(counter.count, 1, 'reuse must not create another embedded SDK host')
    assert.equal(handle.runtime.ctx.sdk, initialSdk)
    assert.equal(handle.runtime.ctx.spec.tempDir, initialTempDir)
    assert.equal(handle.runtime.ctx.dataDir, initialDataDir)
    assert.equal(handle.runtime.ctx.nativeSessionId, initialNativeSessionId)
    assert.equal(copies.filter((copy) => !copy.to.startsWith(stateDir)).length, 0, 'reuse must not copy SQLite into a new data dir')
    const binding2 = await manager.getModelBinding(sessionId)
    assert.equal(binding2.bindingMode, 'switched')
    assert.equal(binding2.model.modelId, 'other-model')
    assert.equal(binding2.model.parameters.reasoningEffort, 'max')
    assert.equal(handle.link.extra.modelBinding.modelId, 'other-model')
    assert.equal(handle.link.extra.modelBinding.reasoningEffort, 'max')
    assert.equal(handle.link.extra.modelBinding.configFingerprint, modelConfigFingerprint(binding2))
    assert.equal(handle.runtime.snapshot().modelBinding.configFingerprint, modelConfigFingerprint(binding2))
    assert.equal(handle.runtime.ctx.projection.model, 'other-model')
    assert.equal(handle.runtime.ctx.projection.provider, 'm1-ping')
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'other-model', reasoningEffort: 'max' })
    assert.notEqual(binding2.model.source.revision, initialBinding.model.source.revision)

    // Switching back to the original (also preloaded) model stays in the same host.
    copies.length = 0
    handle.agent.model.select({ provider: 'm1-ping', model: 'ping', reasoningEffort: 'low' })
    await runTurn(handle, host, 'O5_TURN_THREE')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(mock.requests[2].model, 'ping')
    assert.equal(effortOf(mock.requests[2].body), 'low')
    assert.match(JSON.stringify(mock.requests[2].body.messages), /O5_TURN_TWO/, 'history from the previous model stays in the reused host')
    assert.equal(counter.count, 1)
    assert.equal(handle.runtime.ctx.sdk, initialSdk)
    assert.equal(copies.filter((copy) => !copy.to.startsWith(stateDir)).length, 0)
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')
    assert.equal(handle.link.extra.modelBinding.modelId, 'ping')

    // Effort-only selection on the same model also reuses (variant in allowlist).
    handle.agent.model.select({ provider: 'm1-ping', model: 'ping', reasoningEffort: 'high' })
    await runTurn(handle, host, 'O5_TURN_FOUR')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(mock.requests[3].model, 'ping')
    assert.equal(effortOf(mock.requests[3].body), 'high')
    assert.equal(counter.count, 1)
    assert.equal(handle.runtime.ctx.sdk, initialSdk)
    assert.equal((await manager.getModelBinding(sessionId)).model.parameters.reasoningEffort, 'high')
  } finally {
    fs.cpSync = originalCpSync
    await counter.restore()
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('O5 OpenCode fallback: a model outside the host catalog rebuilds (copies SQLite) and the rebuilt host can reuse afterwards', async () => {
  const mock = await createMockLlm()
  const { host, state, manager, dock } = await setupHost(mock)
  state.catalog = [
    { provider: 'm1-ping', id: 'ping', name: 'Ping' },
    { provider: 'm1-ping', id: 'other-model', name: 'Other Model' },
  ]
  const counter = await createHostCounter()
  const originalCpSync = fs.cpSync
  const copies = []
  fs.cpSync = (from, to, opts) => { copies.push({ from: String(from), to: String(to) }); return originalCpSync(from, to, opts) }
  let handle
  try {
    const sessionId = 'sess-oc-reuse-fallback'
    handle = await createSession(host, dock, sessionId)
    assert.equal(counter.count, 1)
    await runTurn(handle, host, 'O5_FALLBACK_ONE')
    assert.equal(mock.requests.map((r) => r.model).join(','), 'ping')
    const initialSdk = handle.runtime.ctx.sdk
    const initialTempDir = handle.runtime.ctx.spec.tempDir
    const stateDir = handle.runtime.ctx.stateDir
    copies.length = 0

    // Not listed by DSH for this provider -> not preloaded -> safe rebuild path.
    handle.agent.model.select({ provider: 'm1-ping', model: 'unlisted-model' })
    await runTurn(handle, host, 'O5_FALLBACK_TWO')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(mock.requests.at(-1).model, 'unlisted-model')
    assert.equal(counter.count, 2, 'uncataloged target must rebuild the host')
    assert.notEqual(handle.runtime.ctx.sdk, initialSdk)
    assert.notEqual(handle.runtime.ctx.spec.tempDir, initialTempDir)
    assert.equal(copies.filter((copy) => !copy.to.startsWith(stateDir)).length > 0, true, 'rebuild copies the SQLite state into the new data dir')
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'unlisted-model')
    assert.equal(handle.link.extra.modelBinding.modelId, 'unlisted-model')
    const rebuiltSdk = handle.runtime.ctx.sdk
    assert.ok(handle.runtime.snapshot().hostCatalog.catalogModelIds.includes('other-model'), 'rebuilt host preloads the provider catalog')

    // The rebuilt host can reuse a listed model without another host creation.
    copies.length = 0
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    await runTurn(handle, host, 'O5_FALLBACK_THREE')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(mock.requests.at(-1).model, 'other-model')
    assert.equal(counter.count, 2, 'listed model reuses the rebuilt host')
    assert.equal(handle.runtime.ctx.sdk, rebuiltSdk)
    assert.equal(copies.filter((copy) => !copy.to.startsWith(stateDir)).length, 0, 'no SQLite copy when reusing the rebuilt host')
  } finally {
    fs.cpSync = originalCpSync
    await counter.restore()
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('O5 OpenCode fallback: cross-provider, changed endpoint and changed secretRef all force a rebuild', async () => {
  const mock = await createMockLlm()
  const mock2 = await createMockLlm()
  const { host, state, manager, dock } = await setupHost(mock, { secondEndpoint: mock2.url })
  state.catalog = [
    { provider: 'm1-ping', id: 'ping', name: 'Ping' },
    { provider: 'm1-ping', id: 'other-model', name: 'Other Model' },
    { provider: 'm2-ping', id: 'ping2', name: 'Ping 2' },
    { provider: 'm2-ping', id: 'other2', name: 'Other 2' },
  ]
  const counter = await createHostCounter()
  let handle
  try {
    const sessionId = 'sess-oc-reuse-fallback-routes'
    handle = await createSession(host, dock, sessionId)
    await runTurn(handle, host, 'O5_ROUTE_ZERO')
    assert.equal(counter.count, 1)
    assert.equal(mock.requests.length, 1)
    const m1Sdk = handle.runtime.ctx.sdk

    // Cross-provider target: different provider/endpoint/secretRef -> rebuild.
    handle.agent.model.select({ provider: 'm2-ping', model: 'ping2' })
    await runTurn(handle, host, 'O5_ROUTE_ONE')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed', JSON.stringify(host.agentErrors))
    assert.equal(counter.count, 2, 'cross-provider switch rebuilds')
    assert.notEqual(handle.runtime.ctx.sdk, m1Sdk)
    assert.equal(mock2.requests.length, 1)
    assert.equal(mock2.requests[0].model, 'ping2')
    assert.equal(mock.requests.length, 1, 'the old endpoint must not receive the new model request')
    assert.equal((await manager.getModelBinding(sessionId)).model.providerId, 'm2-ping')
    assert.equal(handle.runtime.snapshot().hostCatalog.providerId, 'm2-ping')
    assert.deepEqual(handle.runtime.snapshot().hostCatalog.catalogModelIds, ['ping2', 'other2'])
    const m2Sdk = handle.runtime.ctx.sdk

    // Back to m1: the m2 host cannot serve m1 models -> rebuild again.
    handle.agent.model.select({ provider: 'm1-ping', model: 'ping' })
    await runTurn(handle, host, 'O5_ROUTE_TWO')
    assert.equal(counter.count, 3)
    assert.notEqual(handle.runtime.ctx.sdk, m2Sdk)
    assert.equal(mock.requests.length, 2)
    assert.equal(mock.requests.at(-1).model, 'ping')
    const m1AgainSdk = handle.runtime.ctx.sdk

    // Endpoint changed in DSH config: same provider/model name, different route -> rebuild.
    state.endpoint = mock.url + '-v2'
    state.settingsRevision = 2
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    await runTurn(handle, host, 'O5_ROUTE_THREE')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(counter.count, 4, 'changed endpoint must rebuild')
    assert.notEqual(handle.runtime.ctx.sdk, m1AgainSdk)
    assert.equal(mock.requests.at(-1).model, 'other-model')
    assert.equal(mock.requests.at(-1).url.includes('/anthropic-v2/'), true, 'rebuild must use the new endpoint: ' + mock.requests.at(-1).url)
    assert.equal(handle.runtime.snapshot().hostCatalog.endpoint, state.endpoint)
    const v2Sdk = handle.runtime.ctx.sdk

    // Credential reference changed for the same provider/model: rebuild picks the new secret ref.
    state.secretRef = 'M1_DSH_KEY_2'
    state.settingsRevision = 3
    handle.agent.model.select({ provider: 'm1-ping', model: 'ping' })
    await runTurn(handle, host, 'O5_ROUTE_FOUR')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(counter.count, 5, 'changed secretRef must rebuild')
    assert.notEqual(handle.runtime.ctx.sdk, v2Sdk)
    assert.equal(mock.requests.at(-1).model, 'ping')
    assert.equal(mock.requests.at(-1).credentialMatchesFake, true)
    assert.equal(handle.runtime.snapshot().hostCatalog.secretRef, 'M1_DSH_KEY_2')
    assert.equal((await manager.getModelBinding(sessionId)).model.credentials.secretRef, 'M1_DSH_KEY_2')
    assert.equal(handle.link.extra.modelBinding.secretRef, 'M1_DSH_KEY_2')
  } finally {
    await counter.restore()
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await mock2.close()
    await host.dispose()
  }
})

dshTest('O5 OpenCode reuse failure: Binding commit failure rolls back the native model and keeps the old host usable', async () => {
  const mock = await createMockLlm()
  const { host, state, manager, dock } = await setupHost(mock)
  state.catalog = [
    { provider: 'm1-ping', id: 'ping', name: 'Ping' },
    { provider: 'm1-ping', id: 'other-model', name: 'Other Model' },
  ]
  const counter = await createHostCounter()
  let handle
  try {
    const sessionId = 'sess-oc-reuse-rollback'
    handle = await createSession(host, dock, sessionId)
    await runTurn(handle, host, 'O5_ROLLBACK_ZERO')
    assert.equal(counter.count, 1)
    assert.equal(mock.requests.length, 1)
    const initialSdk = handle.runtime.ctx.sdk
    const initialTempDir = handle.runtime.ctx.spec.tempDir
    const ctx = handle.runtime.ctx
    const switchCalls = []
    const originalSwitchModel = ctx.client.switchModel.bind(ctx.client)
    ctx.client.switchModel = async (...args) => { switchCalls.push(args[1]); return originalSwitchModel(...args) }
    const originalSwitch = manager.switchSessionModel.bind(manager)

    // 1) Commit failure after the native switch succeeded: rollback + old state intact.
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    manager.switchSessionModel = async () => {
      throw new RuntimeManagementError('MODEL_BINDING_COMMIT_FAILED', 'simulated OpenCode commit failure')
    }
    await runTurn(handle, host, 'O5_ROLLBACK_ONE')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'error')
    assert.match(host.agentErrors.at(-1).message, /could not be switched.*simulated OpenCode commit failure/i)
    assert.equal(mock.requests.length, 1, 'failed commit must not issue a model request')
    assert.equal(counter.count, 1)
    assert.equal(ctx.sdk, initialSdk, 'old host stays live')
    assert.equal(ctx.spec.tempDir, initialTempDir)
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping', 'old binding stays committed')
    assert.equal(handle.link.extra.modelBinding.modelId, 'ping')
    assert.equal(ctx.projection.model, 'ping')
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'other-model' }, 'failed selection stays pending for retry')
    assert.equal(switchCalls.length, 2, 'native switch + rollback')
    assert.deepEqual(switchCalls[0], { providerID: 'dsh-m1-ping', id: 'other-model' })
    assert.deepEqual(switchCalls[1], { providerID: 'dsh-m1-ping', id: 'ping' }, 'rollback restores the previous native model')
    assert.equal(handle.runtime.snapshot().hostCatalog != null, true)

    // Retry after commit recovers: still the same host, native switch applies cleanly.
    manager.switchSessionModel = originalSwitch
    switchCalls.length = 0
    await runTurn(handle, host, 'O5_ROLLBACK_TWO')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(mock.requests.length, 2)
    assert.equal(mock.requests[1].model, 'other-model')
    assert.equal(counter.count, 1, 'retry after rollback reuses the same host')
    assert.equal(ctx.sdk, initialSdk)
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'other-model')
    assert.equal(handle.link.extra.modelBinding.modelId, 'other-model')
    assert.equal(ctx.projection.model, 'other-model')
    assert.deepEqual(switchCalls, [{ providerID: 'dsh-m1-ping', id: 'other-model' }])

    // 2) Native switch failure: old host/binding remain, rollback is best-effort; retry works.
    handle.agent.model.select({ provider: 'm1-ping', model: 'ping' })
    let failNextSwitch = true
    ctx.client.switchModel = async (...args) => {
      switchCalls.push(args[1])
      if (failNextSwitch) { failNextSwitch = false; throw new Error('simulated native switch failure') }
      return originalSwitchModel(...args)
    }
    switchCalls.length = 0
    await runTurn(handle, host, 'O5_ROLLBACK_THREE')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'error')
    assert.match(host.agentErrors.at(-1).message, /native session could not switch model.*simulated native switch failure/i)
    assert.equal(mock.requests.length, 2, 'failed native switch must not issue a model request')
    assert.equal(counter.count, 1)
    assert.equal(ctx.sdk, initialSdk)
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'other-model', 'old binding stays committed')
    assert.equal(handle.link.extra.modelBinding.modelId, 'other-model')
    assert.equal(ctx.projection.model, 'other-model')
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
    assert.equal(switchCalls.length, 2, 'failed native switch + rollback attempt to the bound model')
    assert.deepEqual(switchCalls[0], { providerID: 'dsh-m1-ping', id: 'ping' })
    assert.deepEqual(switchCalls[1], { providerID: 'dsh-m1-ping', id: 'other-model' })

    ctx.client.switchModel = originalSwitchModel
    switchCalls.length = 0
    await runTurn(handle, host, 'O5_ROLLBACK_FOUR')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(mock.requests.length, 3)
    assert.equal(mock.requests[2].model, 'ping')
    assert.equal(counter.count, 1, 'retry after native failure still reuses the host')
    assert.equal(ctx.sdk, initialSdk)
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')
    assert.equal(handle.link.extra.modelBinding.modelId, 'ping')
    assert.equal(ctx.projection.model, 'ping')
  } finally {
    await counter.restore()
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('O5/O7 OpenCode refresh with the same effective config reuses the host while updating binding/link revision', async () => {
  const mock = await createMockLlm()
  const { host, state, manager, dock } = await setupHost(mock)
  state.catalog = [
    { provider: 'm1-ping', id: 'ping', name: 'Ping' },
    { provider: 'm1-ping', id: 'other-model', name: 'Other Model' },
  ]
  const counter = await createHostCounter()
  let handle
  try {
    const sessionId = 'sess-oc-reuse-refresh-same-config'
    handle = await createSession(host, dock, sessionId)
    await runTurn(handle, host, 'O5_REFRESH_ZERO')
    assert.equal(counter.count, 1)
    const initialSdk = handle.runtime.ctx.sdk
    const before = await manager.getModelBinding(sessionId)
    // Only the DSH settings revision changes; endpoint/parameters/model stay the same.
    state.settingsRevision = 2
    const refreshed = await manager.refreshSessionModelBinding({ sessionId, runtimeId: 'opencode', driverId: 'opencode', runtimeVersion: '2.6.7' })
    assert.equal(refreshed.refreshReason, 'explicit-config-refresh')
    assert.notEqual(refreshed.binding.model.source.revision, before.model.source.revision)
    assert.equal(refreshed.binding.model.endpoint, before.model.endpoint)
    // Next turn observes the committed refresh and reuses the host (effective config unchanged).
    await runTurn(handle, host, 'O5_REFRESH_ONE')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(counter.count, 1, 'same effective config refresh reuses the existing host')
    assert.equal(handle.runtime.ctx.sdk, initialSdk)
    assert.equal(mock.requests.at(-1).model, 'ping')
    assert.equal(handle.link.extra.modelBinding.revision, refreshed.binding.model.source.revision)
    assert.equal(handle.link.extra.modelBinding.configFingerprint, modelConfigFingerprint(refreshed.binding))
    assert.equal(handle.runtime.snapshot().modelBinding.configFingerprint, modelConfigFingerprint(refreshed.binding))
    const after = await manager.getModelBinding(sessionId)
    assert.equal(after.refreshReason, 'explicit-config-refresh')
    assert.equal(after.bindingMode, 'switched')
    assert.equal(after.model.source.revision, refreshed.binding.model.source.revision)
    assert.equal(after.createdAt, before.createdAt)
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
  } finally {
    await counter.restore()
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
