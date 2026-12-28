import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildModelBinding,
  MemoryModelBindingStore,
} from '../../src/management/model-binding.mjs'
import {
  commitModelSwitch,
  modelConfigFingerprint,
  modelSelectionFromBinding,
  normalizeModelSwitchSelection,
  previewModelSwitch,
  resolveModelSwitchCredential,
  summarizeModelBinding,
} from '../../src/management/model-switch.mjs'
import { RuntimeManagementError } from '../../src/management/errors.mjs'
import { RuntimeModelResolver } from '../../src/management/model-resolver.mjs'
import { ModelAdapterRegistry, claudeModelAdapter } from '../../src/management/model-adapters.mjs'
import { AgentRuntimeManager } from '../../src/management/manager.mjs'

function makeConfig(overrides = {}) {
  return {
    version: 1,
    providerId: 'p',
    modelId: 'm1',
    endpoint: 'https://one.example.test/anthropic',
    credentials: { source: 'dsh', secretRef: 'P_KEY', configured: true },
    parameters: { maxTokens: 8192, contextWindow: 128000 },
    source: { configId: 'row:$', revision: 'r-old', settingsRevision: 1 },
    metadata: { modelName: 'Model One' },
    ...overrides,
  }
}

function makeHarness(overrides = {}) {
  const calls = { resolveCurrent: [], checkCompatibility: [], resolveSecret: [] }
  const config = overrides.config ?? makeConfig()
  const manager = {
    resolver: {
      async resolveCurrent(selection) {
        calls.resolveCurrent.push(selection)
        if (overrides.resolveCurrentError !== undefined) throw overrides.resolveCurrentError
        if (typeof overrides.resolveCurrent === 'function') return overrides.resolveCurrent(selection)
        return config
      },
      async resolveSecret(secretRef) {
        calls.resolveSecret.push(secretRef)
        if (overrides.resolveSecretError !== undefined) throw overrides.resolveSecretError
        if (typeof overrides.resolveSecret === 'function') return overrides.resolveSecret(secretRef)
        return 'sk-shared-switch-secret-value'
      },
    },
    adapters: {
      checkCompatibility(runtimeId, resolvedConfig, options) {
        calls.checkCompatibility.push({ runtimeId, config: resolvedConfig, options })
        if (typeof overrides.checkCompatibility === 'function') return overrides.checkCompatibility(runtimeId, resolvedConfig, options)
        return { compatible: true, adapterVerified: true, reasons: [] }
      },
    },
  }
  return { manager, calls, config }
}

test('previewModelSwitch resolves config/compatibility/secretRef without writing or resolving a secret', async () => {
  const { manager, calls } = makeHarness()
  const target = await previewModelSwitch({
    manager, runtimeId: 'claude-code', driverId: 'claude', selection: { provider: 'p', model: 'm1', reasoningEffort: 'high' },
  })
  assert.deepEqual(target.selection, { provider: 'p', model: 'm1', reasoningEffort: 'high' })
  assert.equal(target.secretRef, 'P_KEY')
  assert.equal(target.config.providerId, 'p')
  assert.equal(target.compatibility.compatible, true)
  assert.deepEqual(calls.resolveCurrent, [{ provider: 'p', model: 'm1', reasoningEffort: 'high' }])
  assert.equal(calls.checkCompatibility.length, 1)
  assert.equal(calls.checkCompatibility[0].runtimeId, 'claude-code')
  assert.deepEqual(calls.checkCompatibility[0].options, {})
  assert.equal(calls.resolveSecret.length, 0, 'preview must never resolve a secret value')
  assert.equal(JSON.stringify(target).includes('sk-shared-switch-secret-value'), false)

  // Default selection (undefined) is derived from the resolved config for diagnostics.
  const defaulted = await previewModelSwitch({ manager, runtimeId: 'claude-code', driverId: 'claude' })
  assert.deepEqual(defaulted.selection, { provider: 'p', model: 'm1' })
  assert.equal(calls.resolveCurrent[1], undefined)
  assert.equal(calls.resolveSecret.length, 0)
})

test('previewModelSwitch validates selection/config and preserves stable failure codes', async () => {
  const { manager, calls } = makeHarness()
  await assert.rejects(
    () => previewModelSwitch({ manager, runtimeId: 'claude-code', driverId: 'claude', selection: { provider: 'p' } }),
    (error) => error instanceof RuntimeManagementError && error.code === 'MODEL_SELECTION_INVALID',
  )
  assert.equal(calls.resolveCurrent.length, 0)

  const missingResolver = { resolver: {}, adapters: {} }
  await assert.rejects(
    () => previewModelSwitch({ manager: missingResolver, runtimeId: 'claude-code', driverId: 'claude', selection: { provider: 'p', model: 'm1' } }),
    (error) => error.code === 'MODEL_CONFIG_UNAVAILABLE',
  )

  const failing = makeHarness({ resolveCurrentError: Object.assign(new Error('resolver exploded for p/m1'), { code: 'MODEL_CONFIG_UNAVAILABLE' }) })
  await assert.rejects(
    () => previewModelSwitch({ manager: failing.manager, runtimeId: 'claude-code', driverId: 'claude', selection: { provider: 'p', model: 'm1' } }),
    (error) => error.code === 'MODEL_CONFIG_UNAVAILABLE'
      && /model switch could not resolve DSH model config/i.test(error.message)
      && error.details.providerId === 'p' && error.details.modelId === 'm1',
  )

  const invalidConfig = makeHarness({ resolveCurrent: () => ({ providerId: 'p' }) })
  await assert.rejects(
    () => previewModelSwitch({ manager: invalidConfig.manager, runtimeId: 'claude-code', driverId: 'claude', selection: { provider: 'p', model: 'm1' } }),
    (error) => error.code === 'MODEL_CONFIG_UNAVAILABLE',
  )
})

test('previewModelSwitch rejects incompatible, unverified and missing-secretRef targets', async () => {
  const incompatible = makeHarness({
    checkCompatibility: () => ({ compatible: false, adapterVerified: false, reasons: [{ code: 'CHECK_ENDPOINT' }, {}] }),
  })
  await assert.rejects(
    () => previewModelSwitch({ manager: incompatible.manager, runtimeId: 'claude-code', driverId: 'claude', selection: { provider: 'p', model: 'm1' } }),
    (error) => error.code === 'MODEL_INCOMPATIBLE'
      && error.details.providerId === 'p' && error.details.modelId === 'm1'
      && assert.deepEqual(error.details.reasons, ['CHECK_ENDPOINT', 'CHECK_FAILED']) === undefined,
  )

  const unverified = makeHarness({
    checkCompatibility: () => ({ compatible: true, adapterVerified: false, unverifiedReason: 'version not checked', reasons: [] }),
  })
  // Without requireVerified the preview succeeds; the Driver can then apply its own runtime version gate.
  const target = await previewModelSwitch({ manager: unverified.manager, runtimeId: 'opencode', driverId: 'opencode', selection: { provider: 'p', model: 'm1' } })
  assert.equal(target.compatibility.adapterVerified, false)
  await assert.rejects(
    () => previewModelSwitch({ manager: unverified.manager, runtimeId: 'opencode', driverId: 'opencode', selection: { provider: 'p', model: 'm1' }, requireVerified: true }),
    (error) => error.code === 'MODEL_ADAPTER_UNVERIFIED' && error.details.unverifiedReason === 'version not checked',
  )

  const missingRef = makeHarness({ config: makeConfig({ credentials: { source: 'dsh', configured: true } }) })
  await assert.rejects(
    () => previewModelSwitch({ manager: missingRef.manager, runtimeId: 'claude-code', driverId: 'claude', selection: { provider: 'p', model: 'm1' } }),
    (error) => error.code === 'MODEL_SECRET_UNAVAILABLE' && /credential reference is missing/i.test(error.message),
  )

  const compatThrows = makeHarness({ checkCompatibility: () => { throw Object.assign(new Error('compat exploded'), { code: 'MODEL_INCOMPATIBLE' }) } })
  await assert.rejects(
    () => previewModelSwitch({ manager: compatThrows.manager, runtimeId: 'claude-code', driverId: 'claude', selection: { provider: 'p', model: 'm1' } }),
    (error) => error.code === 'MODEL_INCOMPATIBLE' && /compatibility check failed/i.test(error.message),
  )
})

test('resolveModelSwitchCredential resolves transiently and fails closed without leaking secrets', async () => {
  const { manager, calls, config } = makeHarness()
  const target = { selection: { provider: 'p', model: 'm1' }, config, secretRef: 'P_KEY' }
  const secret = await resolveModelSwitchCredential({ manager, target })
  assert.equal(secret, 'sk-shared-switch-secret-value')
  assert.deepEqual(calls.resolveSecret, ['P_KEY'])

  const unavailable = makeHarness({ resolveSecret: () => undefined })
  await assert.rejects(
    () => resolveModelSwitchCredential({ manager: unavailable.manager, target }),
    (error) => error.code === 'MODEL_SECRET_UNAVAILABLE' && /credential is not configured/i.test(error.message) && error.details.secretRef === 'P_KEY',
  )

  const throwing = makeHarness({ resolveSecretError: new Error('secret sk-leaked-in-resolver-message') })
  await assert.rejects(
    () => resolveModelSwitchCredential({ manager: throwing.manager, target }),
    (error) => error.code === 'MODEL_SECRET_UNAVAILABLE'
      && error.message.includes('sk-leaked') === false
      && JSON.stringify(error).includes('sk-leaked') === false,
  )

  const noResolver = { resolver: {} }
  await assert.rejects(
    () => resolveModelSwitchCredential({ manager: noResolver, target }),
    (error) => error.code === 'MODEL_SECRET_UNAVAILABLE',
  )
  await assert.rejects(
    () => resolveModelSwitchCredential({ manager, target: { config: { ...config, credentials: { source: 'dsh' } } } }),
    (error) => error.code === 'MODEL_SECRET_UNAVAILABLE' && /credential reference is missing/i.test(error.message),
  )
  await assert.rejects(
    () => resolveModelSwitchCredential({ manager }),
    (error) => error.code === 'MODEL_BINDING_MISSING',
  )
})

test('commitModelSwitch delegates create/switch commits and validates the versioned binding', async () => {
  const config = makeConfig()
  const binding = buildModelBinding({ sessionId: 's-1', runtimeId: 'claude-code', driverId: 'claude', modelConfig: config, now: 10 })
  const calls = { create: [], switch: [] }
  const manager = {
    async resolveModelForSession(input) { calls.create.push(input); return { binding } },
    async switchSessionModel(input) { calls.switch.push(input); return { binding: { ...binding, bindingMode: 'switched' } } },
  }
  const created = await commitModelSwitch({
    manager, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-1',
    selection: { provider: 'p', model: 'm1' }, config, mode: 'create',
  })
  assert.equal(created.bindingMode, 'created')
  assert.deepEqual(calls.create[0], {
    sessionId: 's-1', runtimeId: 'claude-code', driverId: 'claude', mode: 'create',
    selection: { provider: 'p', model: 'm1' }, currentConfig: config,
  })

  const switched = await commitModelSwitch({
    manager, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-1',
    selection: { provider: 'p', model: 'm2' }, config, reason: 'session-model-selection',
  })
  assert.equal(switched.bindingMode, 'switched')
  assert.deepEqual(calls.switch[0], {
    sessionId: 's-1', runtimeId: 'claude-code', driverId: 'claude',
    selection: { provider: 'p', model: 'm2' }, currentConfig: config, reason: 'session-model-selection',
  })

  // Default mode is switch and default reason is stable.
  await commitModelSwitch({ manager, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-1', selection: { provider: 'p', model: 'm2' }, config })
  assert.equal(calls.switch[1].reason, 'session-model-selection')

  // Failure paths.
  const missingMethod = {}
  await assert.rejects(
    () => commitModelSwitch({ manager: missingMethod, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-1', selection: { provider: 'p', model: 'm1' }, config, mode: 'create' }),
    (error) => error.code === 'MODEL_CONFIG_UNAVAILABLE',
  )
  await assert.rejects(
    () => commitModelSwitch({ manager: missingMethod, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-1', selection: { provider: 'p', model: 'm1' }, config }),
    (error) => error.code === 'MODEL_CONFIG_UNAVAILABLE',
  )

  const forbidden = new RuntimeManagementError('MODEL_SWITCH_FORBIDDEN', 'nope', { details: { sessionId: 's-1' } })
  const rejecting = { async switchSessionModel() { throw forbidden } }
  await assert.rejects(
    () => commitModelSwitch({ manager: rejecting, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-1', selection: { provider: 'p', model: 'm1' }, config }),
    (error) => error === forbidden && error.code === 'MODEL_SWITCH_FORBIDDEN',
  )
  const generic = { async switchSessionModel() { throw new Error('store exploded') } }
  await assert.rejects(
    () => commitModelSwitch({ manager: generic, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-1', selection: { provider: 'p', model: 'm1' }, config }),
    (error) => error.code === 'MODEL_BINDING_COMMIT_FAILED' && /store exploded/.test(error.message),
  )

  for (const bad of [undefined, { ...binding, sessionId: 'other' }, { ...binding, version: 99 }, { ...binding, runtimeId: 'opencode' }]) {
    const badManager = { async switchSessionModel() { return { binding: bad } } }
    await assert.rejects(
      () => commitModelSwitch({ manager: badManager, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-1', selection: { provider: 'p', model: 'm1' }, config }),
      (error) => error.code === 'MODEL_BINDING_COMMIT_FAILED',
    )
  }
})

test('summarizeModelBinding and modelConfigFingerprint are safe, deterministic config summaries', () => {
  const binding = buildModelBinding({
    sessionId: 's-1', runtimeId: 'opencode', driverId: 'opencode',
    modelConfig: makeConfig({
      parameters: { maxTokens: 8192, contextWindow: 128000, reasoningEffort: 'high' },
      credentials: { source: 'dsh', secretRef: 'P_KEY' },
    }),
    now: 20,
  })
  const fingerprint = modelConfigFingerprint(binding)
  assert.match(fingerprint, /^cfg_[0-9a-f]{16}$/)
  assert.equal(modelConfigFingerprint(binding.model), fingerprint)
  assert.equal(modelConfigFingerprint({ model: { ...binding.model, parameters: { reasoningEffort: 'high', contextWindow: 128000, maxTokens: 8192 } } }), fingerprint, 'parameter key order must not change the fingerprint')
  assert.notEqual(modelConfigFingerprint({ model: { ...binding.model, endpoint: 'https://two.example.test/anthropic' } }), fingerprint)
  assert.notEqual(modelConfigFingerprint({ model: { ...binding.model, parameters: { ...binding.model.parameters, maxTokens: 1024 } } }), fingerprint)
  assert.notEqual(modelConfigFingerprint({ model: { ...binding.model, source: { ...binding.model.source, revision: 'r-new' } } }), fingerprint)
  assert.equal(modelConfigFingerprint({}), undefined)

  const summary = summarizeModelBinding(binding)
  assert.deepEqual(summary, {
    providerId: 'p',
    modelId: 'm1',
    reasoningEffort: 'high',
    revision: 'r-old',
    configFingerprint: fingerprint,
    secretRef: 'P_KEY',
  })
  const serialized = JSON.stringify(summary)
  assert.equal(serialized.includes('sk-'), false)
  assert.equal(serialized.includes('one.example.test'), false, 'summary must not expose the raw endpoint')
  assert.deepEqual(summarizeModelBinding(binding, { includeSecretRef: false, includeConfigFingerprint: false }), {
    providerId: 'p', modelId: 'm1', reasoningEffort: 'high', revision: 'r-old',
  })
  assert.deepEqual(modelSelectionFromBinding(binding), { provider: 'p', model: 'm1', reasoningEffort: 'high' })
  assert.deepEqual(modelSelectionFromBinding(binding.model), { provider: 'p', model: 'm1', reasoningEffort: 'high' })
  assert.equal(modelSelectionFromBinding({}), undefined)
  assert.equal(summarizeModelBinding(null), undefined)
  assert.deepEqual(normalizeModelSwitchSelection({ provider: 'p', model: 'm1', reasoningEffort: 'low', extra: 'ignored' }), { provider: 'p', model: 'm1', reasoningEffort: 'low' })
  assert.equal(normalizeModelSwitchSelection(undefined), undefined)
  assert.throws(() => normalizeModelSwitchSelection({ provider: 'p', model: 'm1', reasoningEffort: '' }), (error) => error.code === 'MODEL_SELECTION_INVALID')
})

function makeRefreshEnv() {
  const state = {
    selection: { provider: 'p', model: 'm1' },
    endpoint: 'https://one.example.test/anthropic',
    settingsRevision: 1,
    maxTokens: 8192,
    secretRef: 'P_KEY',
    configured: true,
    resolve: true,
  }
  const source = {
    async readSelection() { return { ...state.selection } },
    async resolveModelInfo(provider, model) {
      return { provider, id: model, name: 'Model ' + model, context: { contextWindow: 128000 }, defaultMaxTokens: state.maxTokens }
    },
    listConfigurableProviders() {
      return [{ provider: 'p', displayName: 'P', settingsNs: 'row', settingsPath: [], defaultBaseURL: state.endpoint }]
    },
    describeSettings() {
      return [{ ns: 'row', revision: state.settingsRevision, value: { apiKeyEnv: state.secretRef, baseURL: state.endpoint } }]
    },
    getLaunchEnv() { return undefined },
    async credentialStatus(ref) { return { secretRef: ref, configured: state.configured && ref === state.secretRef, source: 'store' } },
    async resolveSecret(ref) {
      if (state.resolve !== true || ref !== state.secretRef || state.configured !== true) return undefined
      return 'sk-refresh-test-secret-value'
    },
  }
  const resolver = new RuntimeModelResolver({ source })
  const adapters = new ModelAdapterRegistry([claudeModelAdapter])
  const store = new MemoryModelBindingStore()
  let clock = 1000
  const manager = new AgentRuntimeManager({ resolver, adapters, bindingStore: store, now: () => clock, env: {} })
  return { manager, store, state, setClock: (value) => { clock = value } }
}

test('O7 refreshSessionModelBinding updates same-model config explicitly and default resume stays frozen', async () => {
  const { manager, store, state, setClock } = makeRefreshEnv()
  const created = await manager.resolveModelForSession({ sessionId: 's-refresh', runtimeId: 'claude-code', driverId: 'claude', mode: 'create' })
  assert.equal(created.binding.model.endpoint, 'https://one.example.test/anthropic')
  assert.equal(store.writes.length, 1)

  // Same identity + rotated credential reference: default resume refreshes only the ref.
  state.secretRef = 'P_KEY_2'
  setClock(2000)
  const refreshedRef = await manager.resolveModelForSession({ sessionId: 's-refresh', runtimeId: 'claude-code', driverId: 'claude', mode: 'resume' })
  assert.equal(refreshedRef.binding.model.endpoint, 'https://one.example.test/anthropic')
  assert.equal(refreshedRef.binding.model.credentials.secretRef, 'P_KEY_2', 'same-identity credential ref refresh still applies on resume')
  assert.equal(refreshedRef.credentialRefresh, 'refreshed')
  assert.equal(refreshedRef.credentialRefreshed, true)
  assert.equal(refreshedRef.binding.model.parameters.maxTokens, 8192)

  // Endpoint/parameters change in DSH: default resume must stay frozen.
  state.endpoint = 'https://two.example.test/anthropic'
  state.maxTokens = 2048
  state.settingsRevision = 2
  setClock(2500)
  const frozen = await manager.resolveModelForSession({ sessionId: 's-refresh', runtimeId: 'claude-code', driverId: 'claude', mode: 'resume' })
  assert.equal(frozen.binding.model.endpoint, 'https://one.example.test/anthropic', 'default resume must not auto-refresh endpoint')
  assert.equal(frozen.binding.model.parameters.maxTokens, 8192)
  assert.equal(frozen.binding.model.credentials.secretRef, 'P_KEY_2')
  assert.equal(frozen.credentialRefresh, 'skipped')
  assert.equal(frozen.credentialRefreshed, false)

  // Explicit refresh adopts endpoint/params/ref and records refreshReason while keeping createdAt.
  setClock(3000)
  const refreshed = await manager.refreshSessionModelBinding({ sessionId: 's-refresh', runtimeId: 'claude-code', driverId: 'claude' })
  assert.equal(refreshed.source, 'refresh')
  assert.equal(refreshed.refreshReason, 'explicit-config-refresh')
  assert.equal(refreshed.binding.bindingMode, 'switched')
  assert.equal(refreshed.binding.refreshReason, 'explicit-config-refresh')
  assert.equal(refreshed.binding.createdAt, created.binding.createdAt)
  assert.equal(refreshed.binding.updatedAt, 3000)
  assert.equal(refreshed.binding.model.endpoint, 'https://two.example.test/anthropic')
  assert.equal(refreshed.binding.model.parameters.maxTokens, 2048)
  assert.equal(refreshed.binding.model.credentials.secretRef, 'P_KEY_2')
  assert.notEqual(refreshed.binding.model.source.revision, frozen.binding.model.source.revision)
  assert.equal(refreshed.previousRevision, frozen.binding.model.source.revision)
  assert.deepEqual(await manager.getModelBinding('s-refresh'), refreshed.binding)
  assert.equal(store.writes.at(-1).refreshReason, 'explicit-config-refresh')

  // A later default resume keeps the refreshed snapshot (no auto refresh).
  state.endpoint = 'https://three.example.test/anthropic'
  setClock(4000)
  const resumed = await manager.resolveModelForSession({ sessionId: 's-refresh', runtimeId: 'claude-code', driverId: 'claude', mode: 'resume' })
  assert.equal(resumed.binding.model.endpoint, 'https://two.example.test/anthropic')
  assert.equal(resumed.binding.model.parameters.maxTokens, 2048)
  assert.equal(resumed.credentialRefresh, 'skipped')

  // explicit same-model selection may be supplied; identity mismatch is rejected with a switch hint.
  setClock(5000)
  const writesBefore = store.writes.length
  await assert.rejects(
    () => manager.refreshSessionModelBinding({ sessionId: 's-refresh', runtimeId: 'claude-code', driverId: 'claude', selection: { provider: 'p', model: 'm2' } }),
    (error) => error.code === 'MODEL_SWITCH_FORBIDDEN' && /explicit model switch/i.test(error.message),
  )
  assert.equal(store.writes.length, writesBefore)
  assert.equal((await manager.getModelBinding('s-refresh')).model.modelId, 'm1')

  await assert.rejects(
    () => manager.refreshSessionModelBinding({ sessionId: 's-absent', runtimeId: 'claude-code', driverId: 'claude' }),
    (error) => error.code === 'MODEL_BINDING_MISSING',
  )
  await assert.rejects(
    () => manager.refreshSessionModelBinding({ sessionId: 's-refresh', runtimeId: 'opencode', driverId: 'opencode' }),
    (error) => error.code === 'MODEL_SWITCH_FORBIDDEN',
  )
})

test('O7 refreshSessionModelBinding fails closed on credential/compatibility errors without writing a Binding', async () => {
  const { manager, store, state, setClock } = makeRefreshEnv()
  await manager.resolveModelForSession({ sessionId: 's-fail', runtimeId: 'claude-code', driverId: 'claude', mode: 'create' })
  const before = await manager.getModelBinding('s-fail')
  const writesBefore = store.writes.length

  // Resolvable config but secret resolution fails -> no binding write.
  state.endpoint = 'https://two.example.test/anthropic'
  state.resolve = false
  setClock(2000)
  await assert.rejects(
    () => manager.refreshSessionModelBinding({ sessionId: 's-fail', runtimeId: 'claude-code', driverId: 'claude' }),
    (error) => error.code === 'MODEL_SECRET_UNAVAILABLE',
  )
  assert.deepEqual(await manager.getModelBinding('s-fail'), before)
  assert.equal(store.writes.length, writesBefore)
  state.resolve = true

  // Invalid non-http endpoint -> adapter compatibility fails, old binding stays.
  state.endpoint = 'ftp://127.0.0.1:11434/v1'
  setClock(3000)
  await assert.rejects(
    () => manager.refreshSessionModelBinding({ sessionId: 's-fail', runtimeId: 'claude-code', driverId: 'claude' }),
    (error) => error.code === 'MODEL_INCOMPATIBLE' && error.details.reasons.includes('CHECK_ENDPOINT'),
  )
  assert.deepEqual(await manager.getModelBinding('s-fail'), before)
  assert.equal(store.writes.length, writesBefore)

  // Unconfigured credential -> preview compatibility fails closed.
  state.endpoint = 'https://two.example.test/anthropic'
  state.configured = false
  setClock(4000)
  await assert.rejects(
    () => manager.refreshSessionModelBinding({ sessionId: 's-fail', runtimeId: 'claude-code', driverId: 'claude' }),
    (error) => error.code === 'MODEL_INCOMPATIBLE' && error.details.reasons.includes('CHECK_CREDENTIAL'),
  )
  assert.deepEqual(await manager.getModelBinding('s-fail'), before)
  assert.equal(store.writes.length, writesBefore)
})

test('ModelBindingService create mode never reads or adopts an existing Session binding', async () => {
  const { manager, store, state, setClock } = makeRefreshEnv()
  await manager.resolveModelForSession({ sessionId: 's-create-ignore', runtimeId: 'claude-code', driverId: 'claude', mode: 'create' })
  const oldBinding = await manager.getModelBinding('s-create-ignore')
  assert.equal(oldBinding.model.modelId, 'm1')
  // Pretend an old binding (e.g. another model) exists in the store for the same session id.
  const stale = buildModelBinding({
    sessionId: 's-create-ignore', runtimeId: 'claude-code', driverId: 'claude',
    modelConfig: makeConfig({ modelId: 'stale-model', endpoint: 'https://stale.example.test/anthropic', source: { configId: 'row:$', revision: 'r-stale' } }),
    now: 10,
  })
  await store.write(stale)
  state.selection = { provider: 'p', model: 'm2' }
  setClock(2000)
  const created = await manager.resolveModelForSession({ sessionId: 's-create-ignore', runtimeId: 'claude-code', driverId: 'claude', mode: 'create' })
  assert.equal(created.source, 'current')
  assert.equal(created.binding.bindingMode, 'created')
  assert.equal(created.binding.model.modelId, 'm2')
  assert.equal(created.binding.updatedAt, 2000)
  assert.equal(created.credentialRefresh, undefined, 'create mode performs no resume credential-refresh diagnostic')
})
