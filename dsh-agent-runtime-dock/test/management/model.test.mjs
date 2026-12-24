import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  DshModelSource,
  RuntimeModelResolver,
  describeModelConfig,
} from '../../src/management/model-resolver.mjs'
import {
  BUILTIN_MODEL_ADAPTERS,
  ModelAdapterRegistry,
  claudeModelAdapter,
  openCodeModelAdapter,
  piModelAdapter,
} from '../../src/management/model-adapters.mjs'
import {
  MODEL_BINDING_RECORD_TYPE,
  MemoryModelBindingStore,
  ModelBindingService,
  assertModelBinding,
  buildModelBinding,
  sessionModelBindingFromEvents,
} from '../../src/management/model-binding.mjs'
import { RuntimeManagementError } from '../../src/management/errors.mjs'

function makeResolved(overrides = {}) {
  return Object.freeze({
    version: 1,
    providerId: 'deepseek-official',
    modelId: 'deepseek-flash',
    endpoint: 'https://api.deepseek.com/anthropic',
    credentials: { source: 'dsh', secretRef: 'DEEPSEEK_API_KEY', configured: true },
    parameters: { maxTokens: 8192, contextWindow: 128000 },
    source: { configId: 'llm-deepseek:$', revision: 'r-aaa', settingsRevision: 1 },
    metadata: { modelName: 'DeepSeek Flash', providerName: 'DeepSeek API', inputModalities: ['text'] },
    ...overrides,
  })
}

function makeFakeSource(overrides = {}) {
  const state = {
    selection: { provider: 'deepseek-official', model: 'deepseek-flash' },
    modelInfo: { provider: 'deepseek-official', id: 'deepseek-flash', name: 'DeepSeek Flash', context: { contextWindow: 128000 }, defaultMaxTokens: 8192, inputModalities: ['text'] },
    providers: [{ provider: 'deepseek-official', displayName: 'DeepSeek API', settingsNs: 'llm-deepseek', settingsPath: [], defaultBaseURL: 'https://api.deepseek.com/anthropic' }],
    settings: [{ ns: 'llm-deepseek', revision: 1, value: { apiKeyEnv: 'DEEPSEEK_API_KEY' } }],
    credentialStatus: async (ref) => ({ secretRef: ref, configured: ref === 'DEEPSEEK_API_KEY', source: 'store' }),
    secret: 'sk-test-secret-value-123456',
  }
  const source = {
    async readSelection() { return state.selection },
    async resolveModelInfo(provider, model) { return state.modelInfo ? { ...state.modelInfo, provider, id: model } : undefined },
    listConfigurableProviders() { return state.providers },
    describeSettings() { return state.settings },
    getLaunchEnv(name) { return name === 'DEEPSEEK_BASE_URL' ? 'https://env.deepseek.example/anthropic' : undefined },
    async credentialStatus(ref) { return state.credentialStatus(ref) },
    async resolveSecret(ref) { return ref === 'DEEPSEEK_API_KEY' ? state.secret : undefined },
    ...overrides,
  }
  return { source, state }
}

test('RuntimeModelResolver: resolves DSH selection, model metadata, endpoint and credential reference without secret', async () => {
  const { source, state } = makeFakeSource()
  const resolver = new RuntimeModelResolver({ source, now: () => 1000 })
  const config = await resolver.resolveCurrent()
  assert.equal(config.version, 1)
  assert.equal(config.providerId, 'deepseek-official')
  assert.equal(config.modelId, 'deepseek-flash')
  assert.equal(config.endpoint, 'https://api.deepseek.com/anthropic')
  assert.deepEqual(config.credentials, { source: 'dsh', secretRef: 'DEEPSEEK_API_KEY', configured: true, providerSource: 'store' })
  assert.deepEqual(config.parameters, { maxTokens: 8192, contextWindow: 128000 })
  assert.equal(config.source.configId, 'llm-deepseek:$')
  assert.match(config.source.revision, /^r[0-9a-f]{16}$/)
  assert.equal(config.source.settingsRevision, 1)
  assert.equal(config.metadata.modelName, 'DeepSeek Flash')
  assert.equal(config.metadata.providerName, 'DeepSeek API')
  assert.equal(JSON.stringify(config).includes(state.secret), false, 'resolved config must not contain the secret value')
  assert.equal(describeModelConfig(config).credentials.secretRef, 'DEEPSEEK_API_KEY')
  assert.equal('secret' in describeModelConfig(config).credentials, false)
  const secret = await resolver.resolveSecret(config.credentials.secretRef)
  assert.equal(secret, state.secret)

  // Profile overrides defaultBaseURL; missing profile falls back to default; env fallback for baseURLEnv.
  state.settings = [{ ns: 'llm-deepseek', revision: 2, value: { baseURL: 'http://127.0.0.1:8080/anthropic', apiKeyEnv: 'LOCAL_KEY' } }]
  state.credentialStatus = async (ref) => ({ secretRef: ref, configured: ref === 'LOCAL_KEY' })
  const custom = await resolver.resolveCurrent()
  assert.equal(custom.endpoint, 'http://127.0.0.1:8080/anthropic')
  assert.equal(custom.credentials.secretRef, 'LOCAL_KEY')
  assert.notEqual(custom.source.revision, config.source.revision, 'config change must change source revision')

  state.providers = [{ provider: 'deepseek-official', displayName: 'DeepSeek API', settingsNs: 'llm-deepseek', settingsPath: [], baseURLEnv: ['DEEPSEEK_BASE_URL'] }]
  state.settings = []
  const envEndpoint = await resolver.resolveCurrent()
  assert.equal(envEndpoint.endpoint, 'https://env.deepseek.example/anthropic')

  // Selection change changes revision and model.
  state.selection = { provider: 'deepseek-official', model: 'deepseek-pro', reasoningEffort: 'high' }
  state.modelInfo = { provider: 'deepseek-official', id: 'deepseek-pro', name: 'DeepSeek Pro', context: { contextWindow: 200000 }, defaultMaxTokens: 16384 }
  const pro = await resolver.resolveCurrent()
  assert.equal(pro.modelId, 'deepseek-pro')
  assert.equal(pro.parameters.reasoningEffort, 'high')
  assert.equal(pro.parameters.contextWindow, 200000)
  assert.notEqual(pro.source.revision, envEndpoint.source.revision)
})

test('RuntimeModelResolver: deepseek-official endpoint falls back to DSH PUBLIC_BASE_URL and honors DEEPSEEK_BASE_URL', async () => {
  const { source, state } = makeFakeSource()
  state.providers = [{ provider: 'deepseek-official', displayName: 'DeepSeek API', settingsNs: 'llm-deepseek', settingsPath: [] }]
  state.settings = []
  state.credentialStatus = async () => ({ configured: true, source: 'store' })
  const noEnvSource = makeFakeSource({ getLaunchEnv: () => undefined })
  noEnvSource.state.providers = [{ provider: 'deepseek-official', displayName: 'DeepSeek API', settingsNs: 'llm-deepseek', settingsPath: [] }]
  noEnvSource.state.settings = []
  noEnvSource.state.credentialStatus = async () => ({ configured: true, source: 'store' })
  const official = await new RuntimeModelResolver({ source: noEnvSource.source }).resolveCurrent()
  assert.equal(official.endpoint, 'https://api.deepseek.com/anthropic')
  const envSource = makeFakeSource({ getLaunchEnv: (name) => name === 'DEEPSEEK_BASE_URL' ? 'https://env.deepseek.example/anthropic' : undefined })
  envSource.state.providers = [{ provider: 'deepseek-official', displayName: 'DeepSeek API', settingsNs: 'llm-deepseek', settingsPath: [] }]
  envSource.state.settings = []
  envSource.state.credentialStatus = async () => ({ configured: true, source: 'store' })
  const fromEnv = await new RuntimeModelResolver({ source: envSource.source }).resolveCurrent()
  assert.equal(fromEnv.endpoint, 'https://env.deepseek.example/anthropic')
})

test('RuntimeModelResolver: missing selection/metadata produce MODEL_CONFIG_UNAVAILABLE', async () => {
  const source = {
    async readSelection() { throw new Error('no service') },
    async resolveModelInfo() { throw new Error('nope') },
    listConfigurableProviders() { return [] },
    describeSettings() { return [] },
    async credentialStatus() { return { configured: false } },
  }
  const resolver = new RuntimeModelResolver({ source })
  await assert.rejects(() => resolver.resolveCurrent(), (e) => e instanceof RuntimeManagementError && e.code === 'MODEL_CONFIG_UNAVAILABLE')
  const resolver2 = new RuntimeModelResolver({
    source: { ...source, async readSelection() { return { provider: 'p', model: 'm' } } },
  })
  await assert.rejects(() => resolver2.resolveCurrent(), (e) => e.code === 'MODEL_CONFIG_UNAVAILABLE')
})

test('DshModelSource reads real service shapes and never returns secret values from describe/status', async () => {
  const services = new Map([
    ['agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) }],
    ['llm', {
      resolveModelInfo: async (provider, model) => ({ provider, id: model, name: 'M' }),
      listConfigurableProviders: () => [{ provider: 'p', displayName: 'P', settingsNs: 'row', settingsPath: ['providers', 'p'], defaultBaseURL: 'http://default' }],
    }],
    ['settings', { describe: ({ redactSecrets }) => { assert.equal(redactSecrets, true); return [{ ns: 'row', revision: 3, value: { providers: { p: { baseURL: 'http://custom:1234/v1', apiKeyEnv: 'P_KEY' } } } }] } }],
    ['credentials', {
      describe: async (ref) => ({ configured: true, source: 'file', masked: '****' }),
      resolve: async (ref) => ({ value: 'sk-real-secret', source: 'file' }),
    }],
    ['launchEnvironment', { get: (name) => name === 'ENV_ONLY' ? { value: 'yes' } : undefined }],
  ])
  const ctx = { get: (name) => services.get(name) }
  const resolver = new RuntimeModelResolver({ source: new DshModelSource(ctx, { env: {} }) })
  const config = await resolver.resolveCurrent()
  assert.equal(config.endpoint, 'http://custom:1234/v1')
  assert.deepEqual(config.credentials, { source: 'dsh', secretRef: 'P_KEY', configured: true, providerSource: 'file' })
  assert.equal(config.source.configId, 'row:providers.p')
  assert.equal(JSON.stringify(config).includes('sk-real-secret'), false)
  assert.equal(await resolver.resolveSecret('P_KEY'), 'sk-real-secret')
  assert.equal(describeModelConfig(config).credentials.secretRef, 'P_KEY')
})

test('Claude adapter: Anthropic endpoint rule, env/arg mapping, unsupported parameters and credential checks', () => {
  const registry = new ModelAdapterRegistry()
  const config = makeResolved()
  const compat = registry.checkCompatibility('claude', config)
  assert.equal(compat.compatible, true, JSON.stringify(compat))
  assert.equal(compat.adapterVerified, true)
  assert.deepEqual(compat.unsupportedParameters, [])

  const launch = claudeModelAdapter.buildLaunchConfig(config, { secretValue: 'sk-secret-value' })
  assert.deepEqual(launch.args, ['--model', 'deepseek-flash'])
  assert.equal(launch.env.ANTHROPIC_BASE_URL, 'https://api.deepseek.com/anthropic')
  assert.equal(launch.env.ANTHROPIC_AUTH_TOKEN, 'sk-secret-value')
  assert.equal(launch.env.ANTHROPIC_API_KEY, 'sk-secret-value')
  assert.equal(launch.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '8192')
  assert.equal(JSON.stringify(launch.args).includes('sk-secret-value'), false)
  assert.equal(launch.appliedParameters.map((p) => p.name).sort().join(','), 'contextWindow,maxTokens')
  assert.equal(launch.compatibility.compatible, true)

  // Anthropic host without /anthropic path is allowed; arbitrary OpenAI /v1 endpoint is not.
  assert.equal(registry.checkCompatibility('claude', { ...config, endpoint: 'https://api.anthropic.com/v1/messages' }).compatible, true)
  assert.equal(registry.checkCompatibility('claude', { ...config, endpoint: 'https://api.anthropic.com' }).compatible, true)
  const openai = registry.checkCompatibility('claude', { ...config, endpoint: 'http://127.0.0.1:11434/v1' })
  assert.equal(openai.compatible, false)
  assert.ok(openai.reasons.some((r) => r.code === 'CHECK_ENDPOINT'))

  // Credential missing / not configured blocks.
  assert.equal(registry.checkCompatibility('claude', { ...config, credentials: { source: 'dsh', secretRef: 'DEEPSEEK_API_KEY', configured: false } }).compatible, false)
  assert.equal(registry.checkCompatibility('claude', { ...config, credentials: { source: 'dsh', configured: false } }).compatible, false)

  // Unsupported parameter must be reported and block (no silent ignore).
  const withTemp = registry.checkCompatibility('claude', { ...config, parameters: { ...config.parameters, temperature: 0.2 } })
  assert.equal(withTemp.compatible, false)
  assert.deepEqual(withTemp.unsupportedParameters, ['temperature'])
  assert.ok(withTemp.reasons.some((r) => r.code === 'CHECK_PARAMETERS'))
  assert.throws(() => claudeModelAdapter.buildLaunchConfig({ ...config, parameters: { ...config.parameters, temperature: 0.2 } }, {}), (e) => e.code === 'MODEL_INCOMPATIBLE')

  // Provider list: custom provider accepted only with an Anthropic-compatible endpoint.
  assert.equal(registry.checkCompatibility('claude', { ...config, providerId: 'local-custom' }).compatible, true)
  assert.equal(registry.checkCompatibility('claude', { ...config, providerId: 'local-custom', endpoint: 'http://localhost:1234/v1' }).compatible, false)
})

test('OpenCode adapter: documented config shape, isolated temp file/env handoff, unverified fail-closed, no secret in config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m2-opencode-'))
  try {
    const registry = new ModelAdapterRegistry()
    const config = makeResolved({ endpoint: 'http://127.0.0.1:4000/v1', credentials: { source: 'dsh', secretRef: 'LOCAL_KEY', configured: true } })
    const compat = registry.checkCompatibility('opencode', config)
    assert.equal(compat.compatible, true)
    assert.equal(compat.adapterVerified, false)
    assert.match(compat.unverifiedReason, /version has not been checked/)
    // Version-gated verification: OpenCode 2.6.7 verified in M3-A; other versions fail closed.
    assert.equal(registry.checkCompatibility('opencode', config, { runtimeVersion: '2.6.7' }).adapterVerified, true)
    assert.equal(registry.checkCompatibility('opencode', config, { runtimeVersion: '2.7.0' }).adapterVerified, false)
    assert.match(registry.checkCompatibility('opencode', config, { runtimeVersion: '2.7.0' }).unverifiedReason, /not in verified versions/)

    const generated = openCodeModelAdapter.ensureConfig(config, { credentialConfigured: true })
    assert.equal(generated.$schema, 'https://opencode.ai/config.json')
    assert.equal(generated.model, 'dsh-deepseek-official/deepseek-flash')
    const provider = generated.providers['dsh-deepseek-official']
    assert.equal(provider.name, 'DSH · DeepSeek API')
    assert.equal(provider.package, '@opencode/ai/providers/openai-compatible')
    assert.equal(provider.settings.baseURL, 'http://127.0.0.1:4000/v1')
    assert.deepEqual(provider.env, ['DSH_RUNTIME_MODEL_KEY'])
    assert.deepEqual(provider.models['deepseek-flash'].limit, { context: 128000, output: 8192 })
    assert.equal(JSON.stringify(generated).includes('sk-'), false)

    // Anthropic-compatible endpoint selects the Anthropic provider package.
    const anthropic = openCodeModelAdapter.ensureConfig(makeResolved(), {})
    assert.equal(anthropic.providers['dsh-deepseek-official'].package, '@opencode/ai/providers/anthropic-compatible')

    // No runtime version (or an untested version) fails closed...
    assert.throws(() => openCodeModelAdapter.buildLaunchConfig(config, { tempDir: dir, secretValue: 'sk-secret-value' }), (e) => e.code === 'MODEL_ADAPTER_UNVERIFIED')
    assert.throws(() => openCodeModelAdapter.buildLaunchConfig(config, { tempDir: dir, secretValue: 'sk-secret-value', runtimeVersion: '2.7.0' }), (e) => e.code === 'MODEL_ADAPTER_UNVERIFIED')
    // ...verified version 2.6.7 works via the normal path, and spike override still generates config.
    const verifiedLaunch = openCodeModelAdapter.buildLaunchConfig(config, { tempDir: dir, secretValue: 'sk-secret-value', runtimeVersion: '2.6.7' })
    assert.equal(verifiedLaunch.compatibility.adapterVerified, true)
    assert.equal(verifiedLaunch.warnings.length, 0)
    const launch = openCodeModelAdapter.buildLaunchConfig(config, { tempDir: dir, secretValue: 'sk-secret-value', allowUnverified: true })
    assert.equal(launch.args.length, 0)
    assert.equal(launch.files.length, 1)
    assert.equal(launch.files[0].path, path.join(dir, 'opencode.json'))
    assert.equal(launch.env.OPENCODE_CONFIG, path.join(dir, 'opencode.json'))
    assert.match(launch.env.OPENCODE_CONFIG_CONTENT, /"dsh-deepseek-official"/)
    assert.equal(launch.env.OPENCODE_CONFIG_DIR, path.join(dir, 'config'))
    assert.equal(launch.env.OPENCODE_DB, path.join(dir, 'data', 'opencode.db'))
    assert.equal(launch.env.XDG_CONFIG_HOME, path.join(dir, 'config'))
    assert.equal(launch.env.XDG_DATA_HOME, path.join(dir, 'data'))
    assert.equal(launch.env.XDG_CACHE_HOME, path.join(dir, 'cache'))
    assert.equal(launch.env.XDG_STATE_HOME, path.join(dir, 'state'))
    assert.equal(launch.env.OPENCODE_DISABLE_MODELS_FETCH, '1')
    assert.equal(launch.env.OPENCODE_DISABLE_AUTOUPDATE, '1')
    assert.deepEqual(launch.directories.sort(), [path.join(dir, 'cache'), path.join(dir, 'config'), path.join(dir, 'data'), path.join(dir, 'state')].sort())
    assert.equal(launch.env.DSH_RUNTIME_MODEL_KEY, 'sk-secret-value')
    assert.equal(launch.files[0].content.includes('sk-secret-value'), false, 'secret must not be written into the config file')
    assert.equal(launch.env.OPENCODE_CONFIG_CONTENT.includes('sk-secret-value'), false)
    assert.equal(launch.warnings.length, 1)

    // Unsupported param blocks.
    const bad = registry.checkCompatibility('opencode', { ...config, parameters: { ...config.parameters, topP: 0.9 } })
    assert.equal(bad.compatible, false)
    assert.deepEqual(bad.unsupportedParameters, ['topP'])

    // Missing credential blocks.
    assert.equal(registry.checkCompatibility('opencode', { ...config, credentials: { source: 'dsh', secretRef: 'LOCAL_KEY', configured: false } }).compatible, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Pi adapter is fail-closed and documents unverified status; adapter registry needs known adapter', () => {
  const registry = new ModelAdapterRegistry()
  const config = makeResolved()
  const pi = registry.checkCompatibility('pi', config)
  assert.equal(pi.compatible, false)
  assert.equal(pi.adapterVerified, false)
  assert.ok(pi.reasons.some((r) => r.code === 'CHECK_PROVIDER'))
  assert.throws(() => piModelAdapter.buildLaunchConfig(config, {}), (e) => e.code === 'MODEL_ADAPTER_UNVERIFIED')
  const unknown = registry.checkCompatibility('unknown-runtime', config)
  assert.equal(unknown.compatible, false)
  assert.equal(unknown.reasons[0].code, 'MODEL_ADAPTER_UNKNOWN')
  assert.equal(BUILTIN_MODEL_ADAPTERS.length, 3)
  assert.deepEqual(registry.describe().map((a) => a.id), ['claude', 'opencode', 'pi'])
})

test('ModelBindingService: create, persistence, resume keeps binding, credential refresh, explicit switch, incompatibility block', async () => {
  const { source, state } = makeFakeSource()
  const resolver = new RuntimeModelResolver({ source })
  const adapters = new ModelAdapterRegistry([claudeModelAdapter])
  const store = new MemoryModelBindingStore()
  let clock = 1000
  const service = new ModelBindingService({ store, resolver, adapters, now: () => clock, credentialStatus: (ref) => source.credentialStatus(ref) })

  // New Session binds current DSH model.
  const created = await service.resolveForSession({ sessionId: 's-1', runtimeId: 'claude-code', driverId: 'claude', mode: 'create' })
  assert.equal(created.source, 'current')
  assert.equal(created.binding.bindingMode, 'created')
  assert.equal(created.binding.model.providerId, 'deepseek-official')
  assert.equal(created.binding.model.modelId, 'deepseek-flash')
  assert.equal(created.binding.model.credentials.secretRef, 'DEEPSEEK_API_KEY')
  assert.equal(created.binding.createdAt, 1000)
  assert.equal(created.binding.updatedAt, 1000)
  assert.equal(JSON.stringify(created.binding).includes(state.secret), false)
  assert.equal(created.compatibility.compatible, true)
  assert.equal(store.writes.length, 1)
  assertModelBinding(created.binding)

  // DSH model changes: resume without explicit switch keeps the bound model.
  clock = 2000
  state.selection = { provider: 'deepseek-official', model: 'deepseek-pro' }
  state.modelInfo = { provider: 'deepseek-official', id: 'deepseek-pro', name: 'DeepSeek Pro', context: { contextWindow: 200000 }, defaultMaxTokens: 16384 }
  const resumed = await service.resolveForSession({ sessionId: 's-1', runtimeId: 'claude-code', driverId: 'claude', mode: 'resume' })
  assert.equal(resumed.source, 'session')
  assert.equal(resumed.switched, false)
  assert.equal(resumed.binding.model.modelId, 'deepseek-flash')
  assert.equal(resumed.binding.bindingMode, 'resumed')
  assert.equal(resumed.binding.createdAt, 1000)
  assert.equal(resumed.binding.updatedAt, 2000)
  assert.equal(store.writes.length, 2)

  // Explicit switch adopts the current DSH model.
  clock = 3000
  const switched = await service.switchModel({ sessionId: 's-1', runtimeId: 'claude-code', driverId: 'claude', reason: 'user chose new model' })
  assert.equal(switched.switched, true)
  assert.equal(switched.binding.model.modelId, 'deepseek-pro')
  assert.equal(switched.binding.bindingMode, 'switched')
  assert.equal(switched.binding.createdAt, 1000)
  assert.equal(switched.binding.updatedAt, 3000)
  assert.equal(switched.switchReason, 'user chose new model')

  // Explicit switch with a different runtime/driver is forbidden.
  await assert.rejects(() => service.switchModel({ sessionId: 's-1', runtimeId: 'opencode', driverId: 'opencode' }), (e) => e.code === 'MODEL_SWITCH_FORBIDDEN')
  await assert.rejects(
    () => service.resolveForSession({ sessionId: 's-1', runtimeId: 'opencode', driverId: 'opencode', mode: 'resume' }),
    (e) => e.code === 'MODEL_SWITCH_FORBIDDEN',
  )

  // Credential reference refresh: same model identity, DSH secretRef rotated.
  clock = 4000
  state.selection = { provider: 'deepseek-official', model: 'deepseek-pro' }
  state.modelInfo = { provider: 'deepseek-official', id: 'deepseek-pro', name: 'DeepSeek Pro', context: { contextWindow: 200000 }, defaultMaxTokens: 16384 }
  state.settings = [{ ns: 'llm-deepseek', revision: 4, value: { apiKeyEnv: 'DEEPSEEK_API_KEY_2' } }]
  state.credentialStatus = async (ref) => ({ secretRef: ref, configured: ref === 'DEEPSEEK_API_KEY_2' })
  const refreshed = await service.resolveForSession({ sessionId: 's-1', runtimeId: 'claude-code', driverId: 'claude', mode: 'resume' })
  assert.equal(refreshed.credentialRefreshed, true)
  assert.equal(refreshed.binding.model.credentials.secretRef, 'DEEPSEEK_API_KEY_2')
  assert.equal(refreshed.binding.model.modelId, 'deepseek-pro')
  assert.equal(refreshed.binding.credentialRefreshedAt, 4000)
  assert.equal(refreshed.binding.createdAt, 1000)

  // Incompatible model on resume is blocked (Claude adapter rejects OpenAI endpoint).
  clock = 5000
  state.settings = [{ ns: 'llm-deepseek', revision: 5, value: { baseURL: 'http://127.0.0.1:1234/v1', apiKeyEnv: 'DEEPSEEK_API_KEY_2' } }]
  state.credentialStatus = async (ref) => ({ secretRef: ref, configured: true })
  await assert.rejects(
    () => service.resolveForSession({ sessionId: 's-1', runtimeId: 'claude-code', driverId: 'claude', mode: 'resume', allowSwitch: true }),
    (e) => e.code === 'MODEL_INCOMPATIBLE',
  )

  // New session with incompatible model is blocked and not persisted.
  const before = store.writes.length
  await assert.rejects(() => service.resolveForSession({ sessionId: 's-new', runtimeId: 'claude-code', driverId: 'claude', mode: 'create' }), (e) => e.code === 'MODEL_INCOMPATIBLE')
  assert.equal(store.writes.length, before)
})

test('model binding pure helpers: validation, plugin record extraction and secret rejection', () => {
  const binding = buildModelBinding({
    sessionId: 's-1', runtimeId: 'claude-code', driverId: 'claude',
    modelConfig: makeResolved(), now: 5,
  })
  assert.equal(binding.version, 1)
  assert.throws(() => assertModelBinding({ ...binding, model: { ...binding.model, credentials: { apiKey: 'sk-bad' } } }), (e) => e.code === 'MODEL_BINDING_MISSING')
  assert.throws(() => assertModelBinding({ ...binding, sessionId: 'other' }, { sessionId: 's-1' }), (e) => e.code === 'MODEL_BINDING_MISSING')
  const events = [
    { type: 'user/message', data: {} },
    { type: MODEL_BINDING_RECORD_TYPE, ignorable: true, data: { ...binding, bindingMode: 'created' } },
    { type: MODEL_BINDING_RECORD_TYPE, ignorable: true, data: { ...binding, bindingMode: 'switched' } },
    { type: MODEL_BINDING_RECORD_TYPE, ignorable: false, data: { ...binding, bindingMode: 'resumed' } },
  ]
  assert.equal(sessionModelBindingFromEvents(events).bindingMode, 'switched')
  assert.equal(sessionModelBindingFromEvents([]), undefined)
})
