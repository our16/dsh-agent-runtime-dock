import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'
import { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } from '../../test-support/opencode.mjs'
import { MODEL_BINDING_RECORD_TYPE, sessionModelBindingFromEvents } from '../../src/management/model-binding.mjs'
import { RuntimeManagementError } from '../../src/management/errors.mjs'
import { modelConfigFingerprint } from '../../src/management/model-switch.mjs'

const available = hasDshPackages() && hasOpenCode()
if (hasDshPackages()) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 not available' }, fn)

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}

async function setupHost(mock) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-oc-recovery-'))
  const host = await createTestHost()
  const state = {
    selection: { provider: 'm1-ping', model: 'ping' },
    endpoint: mock.url,
    settingsRevision: 1,
    maxTokens: 8192,
    secretRef: 'M1_DSH_KEY',
    configured: true,
    resolve: true,
  }
  host.adapter.resolveModel = async (provider, model) => ({
    provider,
    id: model,
    name: 'M1 Mock Model',
    context: { contextWindow: 128000 },
    defaultMaxTokens: state.maxTokens,
  })
  host.ctx.llm.registerConfigurableProviders([
    { provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mock.url },
  ])
  host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ ...state.selection }) })
  host.ctx.provide('settings', {
    describe: () => [{ ns: 'llm-m1-test', revision: state.settingsRevision, value: { apiKeyEnv: state.secretRef, baseURL: state.endpoint } }],
  })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({ configured: ref === state.secretRef && state.configured === true, source: 'file', writable: true, masked: '****' }),
    resolve: async (ref) => {
      if (ref !== state.secretRef) return undefined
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
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions,
  })
}

async function runTurn(handle, host, text) {
  handle.agent.followup(host.userMessage(text))
  await handle.agent.whenIdle()
}

dshTest('O1/O2 OpenCode restore ignores uncommitted/failed selection, survives unavailable default config, and fails closed on missing credential', async () => {
  const mock = await createMockLlm()
  const { host, state, manager, dock } = await setupHost(mock)
  let handle
  let resumed
  let resumed2
  let resumed3
  try {
    const sessionId = 'sess-oc-recovery-o1'
    handle = await createSession(host, dock, sessionId)
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    await handle.dispose()
    handle = undefined

    // Uncommitted selection is ignored by a fresh runtime; no request for other-model.
    resumed = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.deepEqual(resumed.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
    assert.equal(resumed.runtime.snapshot().ignoredPendingSelection, true)
    await runTurn(resumed, host, 'after uncommitted select')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping'])
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')
    assert.equal(eventsOf(resumed.agent, 'turn/end').at(-1).data.reason.kind, 'completed')

    // Failed switch stays live in-process but is never retried after a restart.
    resumed.agent.model.select({ provider: 'm1-ping', model: 'other-model', reasoningEffort: 'ultra' })
    await runTurn(resumed, host, 'failed switch')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping'], 'failed switch must not issue a model request')
    assert.equal(eventsOf(resumed.agent, 'turn/end').at(-1).data.reason.kind, 'error')
    assert.ok(host.agentErrors.some((error) => /incompatible|not compatible|unsupported|reasoning/i.test(error.message)))
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')
    assert.equal(resumed.link.extra.modelBinding.modelId, 'ping')
    assert.equal(resumed.runtime.ctx.projection.model, 'ping')
    assert.deepEqual(resumed.agent.model.current(), { provider: 'm1-ping', model: 'other-model', reasoningEffort: 'ultra' })
    await resumed.dispose()
    resumed = undefined

    resumed2 = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.deepEqual(resumed2.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
    assert.equal(resumed2.runtime.snapshot().ignoredPendingSelection, true)
    await runTurn(resumed2, host, 'fresh process bound model')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'ping'])
    assert.equal(eventsOf(resumed2.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')
    await resumed2.dispose()
    resumed2 = undefined

    // Current DSH default config is completely unresolvable: Binding-first resume still works.
    const originalResolveCurrent = manager.resolver.resolveCurrent.bind(manager.resolver)
    manager.resolver.resolveCurrent = async () => {
      throw new RuntimeManagementError('MODEL_CONFIG_UNAVAILABLE', 'simulated current DSH config unavailable')
    }
    try {
      const resolution = await manager.resolveModelForSession({ sessionId, runtimeId: 'opencode', driverId: 'opencode', mode: 'resume' })
      assert.equal(resolution.credentialRefresh, 'unavailable')
      assert.equal(resolution.binding.model.modelId, 'ping')
      resumed3 = await dock.resume(host.ctx, { resumeSessionId: sessionId })
      assert.deepEqual(resumed3.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
      await runTurn(resumed3, host, 'default config unavailable')
      assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'ping', 'ping'])
      assert.equal(eventsOf(resumed3.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    } finally {
      manager.resolver.resolveCurrent = originalResolveCurrent
    }

    // New-process explicit select appends a new intent and switches on the next turn.
    resumed3.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    await runTurn(resumed3, host, 'new process explicit select')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'ping', 'ping', 'other-model'])
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'other-model')
    assert.equal((await manager.getModelBinding(sessionId)).bindingMode, 'switched')
    assert.deepEqual(resumed3.agent.model.current(), { provider: 'm1-ping', model: 'other-model' })
    assert.equal(sessionModelBindingFromEvents(resumed3.agent.session.snapshotEvents()).model.modelId, 'other-model')
    await resumed3.dispose()
    resumed3 = undefined

    // Missing credential at resume fails closed without starting a host or request.
    state.resolve = false
    await assert.rejects(
      () => dock.resume(host.ctx, { resumeSessionId: sessionId }),
      (error) => error?.code === 'DRIVER_RESUME_FAILED' && /credential is not configured|credential/i.test(error.message),
    )
    assert.equal(host.ctx.agents.get(sessionId), undefined)
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'ping', 'ping', 'other-model'])
    state.resolve = true
  } finally {
    await resumed3?.dispose?.().catch(() => {})
    await resumed2?.dispose?.().catch(() => {})
    await resumed?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('O4 OpenCode switch failures keep old host/binding and retry in-process; O7 refresh rebuilds the host for the same selection', async () => {
  const mock = await createMockLlm()
  const { host, state, manager, dock } = await setupHost(mock)
  let handle
  let resumed
  try {
    const sessionId = 'sess-oc-switch-refresh'
    handle = await createSession(host, dock, sessionId)
    await runTurn(handle, host, 'baseline')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping'])
    const initialSdk = handle.runtime.ctx.sdk
    const initialBinding = await manager.getModelBinding(sessionId)
    const originalResolveSecret = manager.resolver.resolveSecret.bind(manager.resolver)
    const originalSwitch = manager.switchSessionModel.bind(manager)
    const originalBuildSdkConfig = manager.adapters.buildSdkConfig.bind(manager.adapters)
    const tempCount = () => manager.launcher.tempDirs?.size ?? manager.launcher.tempDirs?.length ?? -1
    const beforeTemp = tempCount()

    // 1) Credential failure: old host/binding/link stay intact, no request is issued.
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    manager.resolver.resolveSecret = async () => undefined
    await assert.rejects(
      () => handle.runtime.prepareTurn({ effectiveSelection: handle.agent.model.current() }),
      (error) => error.code === 'OPENCODE_MODEL_BINDING_FAILED' && error.details?.causeCode === 'MODEL_SECRET_UNAVAILABLE',
    )
    assert.equal(handle.runtime.ctx.sdk, initialSdk)
    await runTurn(handle, host, 'credential failure')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping'])
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'error')
    assert.match(host.agentErrors.at(-1).message, /credential is not configured/i)
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')
    assert.equal(handle.link.extra.modelBinding.modelId, 'ping')
    assert.equal(handle.runtime.ctx.sdk, initialSdk)
    assert.equal(tempCount(), beforeTemp)
    // The still-live selection retries on the next turn without a new select().
    manager.resolver.resolveSecret = originalResolveSecret
    await runTurn(handle, host, 'credential retry')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'other-model'])
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'other-model')
    assert.equal(handle.link.extra.modelBinding.modelId, 'other-model')
    assert.notEqual(handle.runtime.ctx.sdk, initialSdk)
    const otherModelSdk = handle.runtime.ctx.sdk
    assert.equal(tempCount(), beforeTemp)

    // 2) Host preparation failure after preview: new host resources are released before commit.
    handle.agent.model.select({ provider: 'm1-ping', model: 'ping' })
    manager.adapters.buildSdkConfig = (runtimeIdArg, config, ...rest) => {
      if (config?.modelId === 'ping') throw new RuntimeManagementError('MODEL_INCOMPATIBLE', 'simulated OpenCode SDK config failure')
      return originalBuildSdkConfig(runtimeIdArg, config, ...rest)
    }
    await assert.rejects(
      () => handle.runtime.prepareTurn({ effectiveSelection: handle.agent.model.current() }),
      (error) => error.code === 'OPENCODE_MODEL_BINDING_FAILED'
        && error.details?.causeCode === 'MODEL_INCOMPATIBLE'
        && /simulated OpenCode SDK config failure/i.test(error.message),
    )
    await runTurn(handle, host, 'host prepare failure')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'other-model'])
    assert.match(host.agentErrors.at(-1).message, /simulated OpenCode SDK config failure/i)
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'other-model')
    assert.equal(handle.link.extra.modelBinding.modelId, 'other-model')
    assert.equal(handle.runtime.ctx.sdk, otherModelSdk)
    assert.equal(tempCount(), beforeTemp)
    manager.adapters.buildSdkConfig = originalBuildSdkConfig
    await runTurn(handle, host, 'host prepare retry')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'other-model', 'ping'])
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')
    assert.equal(handle.link.extra.modelBinding.modelId, 'ping')
    assert.notEqual(handle.runtime.ctx.sdk, otherModelSdk)
    const pingSdk = handle.runtime.ctx.sdk

    // 3) Commit failure after a ready new host: old host/binding stay, new host is cleaned up.
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    manager.switchSessionModel = async () => {
      throw new RuntimeManagementError('MODEL_BINDING_COMMIT_FAILED', 'simulated OpenCode commit failure')
    }
    await assert.rejects(
      () => handle.runtime.prepareTurn({ effectiveSelection: handle.agent.model.current() }),
      (error) => error.code === 'OPENCODE_MODEL_BINDING_FAILED'
        && error.details?.causeCode === 'MODEL_BINDING_COMMIT_FAILED'
        && /could not be switched/i.test(error.message),
    )
    await runTurn(handle, host, 'commit failure')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'other-model', 'ping'])
    assert.match(host.agentErrors.at(-1).message, /could not be switched.*simulated OpenCode commit failure/i)
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')
    assert.equal(handle.link.extra.modelBinding.modelId, 'ping')
    assert.equal(handle.runtime.ctx.sdk, pingSdk)
    assert.equal(tempCount(), beforeTemp)
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'other-model' })
    manager.switchSessionModel = originalSwitch
    await runTurn(handle, host, 'commit retry')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'other-model', 'ping', 'other-model'])
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'other-model')
    assert.equal(handle.link.extra.modelBinding.modelId, 'other-model')
    assert.notEqual(handle.runtime.ctx.sdk, pingSdk)
    const switchedSdk = handle.runtime.ctx.sdk
    const beforeRefreshSummary = { ...handle.link.extra.modelBinding }
    assert.equal(typeof beforeRefreshSummary.configFingerprint, 'string')

    // 4) O7: changing DSH config alone does not rebuild the host until explicit refresh.
    const refreshedEndpoint = mock.url + '-v2'
    state.endpoint = refreshedEndpoint
    state.maxTokens = 2048
    state.settingsRevision = 2
    await runTurn(handle, host, 'after dsh config change without refresh')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'other-model', 'ping', 'other-model', 'other-model'])
    assert.equal(handle.runtime.ctx.sdk, switchedSdk)
    assert.equal(handle.link.extra.modelBinding.revision, beforeRefreshSummary.revision)
    assert.equal(mock.requests.at(-1).url.includes('/anthropic-v2/'), false)

    // Cross-model refresh is rejected; a failed refresh leaves the binding untouched.
    await assert.rejects(
      () => manager.refreshSessionModelBinding({ sessionId, runtimeId: 'opencode', driverId: 'opencode', selection: { provider: 'm1-ping', model: 'ping' }, runtimeVersion: '2.6.7' }),
      (error) => error.code === 'MODEL_SWITCH_FORBIDDEN' && /explicit model switch/i.test(error.message),
    )
    const beforeRefreshBinding = await manager.getModelBinding(sessionId)
    manager.resolver.resolveSecret = async () => undefined
    await assert.rejects(
      () => manager.refreshSessionModelBinding({ sessionId, runtimeId: 'opencode', driverId: 'opencode', runtimeVersion: '2.6.7' }),
      (error) => error.code === 'MODEL_SECRET_UNAVAILABLE',
    )
    manager.resolver.resolveSecret = originalResolveSecret
    assert.deepEqual(await manager.getModelBinding(sessionId), beforeRefreshBinding)
    assert.equal(handle.link.extra.modelBinding.revision, beforeRefreshSummary.revision)

    const refreshed = await manager.refreshSessionModelBinding({ sessionId, runtimeId: 'opencode', driverId: 'opencode', runtimeVersion: '2.6.7' })
    assert.equal(refreshed.refreshReason, 'explicit-config-refresh')
    assert.equal(refreshed.binding.bindingMode, 'switched')
    assert.equal(refreshed.binding.model.endpoint, refreshedEndpoint)
    assert.equal(refreshed.binding.model.parameters.maxTokens, 2048)
    assert.equal(refreshed.binding.createdAt, initialBinding.createdAt)
    assert.notEqual(refreshed.binding.model.source.revision, beforeRefreshBinding.model.source.revision)
    const refreshedFingerprint = modelConfigFingerprint(refreshed.binding)
    assert.notEqual(refreshedFingerprint, beforeRefreshSummary.configFingerprint)

    // Next turn detects the committed config change (same selection) and rebuilds the host.
    await runTurn(handle, host, 'after explicit refresh')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'other-model', 'ping', 'other-model', 'other-model', 'other-model'])
    assert.equal(mock.requests.at(-1).url.includes('/anthropic-v2/'), true, 'request must use refreshed endpoint: ' + mock.requests.at(-1).url)
    assert.notEqual(handle.runtime.ctx.sdk, switchedSdk)
    assert.equal(handle.link.extra.modelBinding.revision, refreshed.binding.model.source.revision)
    assert.equal(handle.link.extra.modelBinding.configFingerprint, refreshedFingerprint)
    assert.equal(handle.runtime.snapshot().modelBinding.configFingerprint, refreshedFingerprint)
    const afterRefreshBinding = await manager.getModelBinding(sessionId)
    assert.equal(afterRefreshBinding.refreshReason, 'explicit-config-refresh')
    assert.equal(afterRefreshBinding.bindingMode, 'switched')
    assert.equal(afterRefreshBinding.model.endpoint, refreshedEndpoint)
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'other-model' })
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(tempCount(), beforeTemp)

    // 5) Default resume keeps the refreshed binding frozen even after another DSH config change.
    state.endpoint = mock.url + '-v3'
    state.maxTokens = 4096
    state.settingsRevision = 3
    await handle.dispose()
    handle = undefined
    resumed = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.equal((await manager.getModelBinding(sessionId)).model.endpoint, refreshedEndpoint)
    assert.deepEqual(resumed.agent.model.current(), { provider: 'm1-ping', model: 'other-model' })
    await runTurn(resumed, host, 'resume after refresh')
    assert.equal(mock.requests.at(-1).model, 'other-model')
    assert.equal(mock.requests.at(-1).url.includes('/anthropic-v2/'), true)
    assert.equal(mock.requests.at(-1).url.includes('/anthropic-v3/'), false)
    assert.equal(eventsOf(resumed.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
  } finally {
    await resumed?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('O6 OpenCode effort maps to model variants on create/switch and survives restore', async () => {
  const mock = await createMockLlm()
  const { host, manager, dock } = await setupHost(mock)
  let handle
  let resumed
  try {
    const sessionId = 'sess-oc-effort-variant'
    handle = await createSession(host, dock, sessionId, { provider: 'm1-ping', model: 'ping', reasoningEffort: 'high' })
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'ping', reasoningEffort: 'high' })
    let binding = await manager.getModelBinding(sessionId)
    assert.equal(binding.model.parameters.reasoningEffort, 'high')
    assert.equal(handle.link.extra.modelBinding.reasoningEffort, 'high')
    await runTurn(handle, host, 'effort high turn')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(mock.requests.length, 1)
    const highBody = mock.requests[0].body
    const highEffort = highBody?.effort ?? highBody?.reasoning_effort ?? highBody?.output_config?.effort
    assert.equal(highEffort, 'high', 'first request must carry the high effort variant: ' + JSON.stringify(highBody))

    // Effort-only selection change rebuilds the host and applies the max variant.
    handle.agent.model.select({ provider: 'm1-ping', model: 'ping', reasoningEffort: 'max' })
    await runTurn(handle, host, 'effort max turn')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(mock.requests.length, 2)
    const maxBody = mock.requests[1].body
    const maxEffort = maxBody?.effort ?? maxBody?.reasoning_effort ?? maxBody?.output_config?.effort
    assert.equal(maxEffort, 'max', 'switched request must carry the max effort variant: ' + JSON.stringify(maxBody))
    binding = await manager.getModelBinding(sessionId)
    assert.equal(binding.bindingMode, 'switched')
    assert.equal(binding.model.parameters.reasoningEffort, 'max')
    assert.equal(handle.link.extra.modelBinding.reasoningEffort, 'max')

    // Restore keeps the max variant (resume must not reset it to default).
    await handle.dispose()
    handle = undefined
    resumed = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.deepEqual(resumed.agent.model.current(), { provider: 'm1-ping', model: 'ping', reasoningEffort: 'max' })
    await runTurn(resumed, host, 'effort max after restore')
    assert.equal(eventsOf(resumed.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.equal(mock.requests.length, 3)
    const restoredBody = mock.requests[2].body
    const restoredEffort = restoredBody?.effort ?? restoredBody?.reasoning_effort ?? restoredBody?.output_config?.effort
    assert.equal(restoredEffort, 'max', 'restored request must keep max effort: ' + JSON.stringify(restoredBody))
    assert.equal((await manager.getModelBinding(sessionId)).model.parameters.reasoningEffort, 'max')
  } finally {
    await resumed?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
