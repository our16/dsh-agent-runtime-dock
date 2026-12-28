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
import { hostNodeModulesRoots, importPiAiModels } from '../../src/dsh-packages.mjs'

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

test('Claude adapter: explicit trust env/file and metadata protocol accept dual-protocol gateways hot', () => {
  const registry = new ModelAdapterRegistry()
  const gateway = makeResolved({
    providerId: 'claude-gateway',
    modelId: 'glm-5.3-flash-zp',
    endpoint: 'http://172.21.11.82/public/',
    credentials: { source: 'dsh', secretRef: 'GATEWAY_KEY', configured: true },
    metadata: { modelName: 'GLM 5.3 Flash', providerName: 'LiteLLM', protocol: 'openai-completions' },
  })
  const rejected = registry.checkCompatibility('claude', gateway)
  assert.equal(rejected.compatible, false)
  assert.ok(rejected.reasons.some((reason) => reason.code === 'CHECK_ENDPOINT'))
  assert.match(rejected.reasons.find((reason) => reason.code === 'CHECK_ENDPOINT').message, /anthropic-endpoints\.txt/)
  assert.match(rejected.reasons.find((reason) => reason.code === 'CHECK_ENDPOINT').message, /DSH_ANTHROPIC_COMPATIBLE_ENDPOINTS/)

  // Declarative metadata protocol is sufficient for a known Anthropic-compatible endpoint.
  const declared = registry.checkCompatibility('claude', {
    ...gateway,
    metadata: { ...gateway.metadata, protocol: 'anthropic-messages' },
  })
  assert.equal(declared.compatible, true, JSON.stringify(declared))

  // Env and file trust are origin-level and re-read on every check.
  const previousEnv = process.env.DSH_ANTHROPIC_COMPATIBLE_ENDPOINTS
  const previousHome = process.env.DSH_HOME
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-anthropic-trust-'))
  try {
    process.env.DSH_ANTHROPIC_COMPATIBLE_ENDPOINTS = 'http://172.21.11.82'
    assert.equal(registry.checkCompatibility('claude', gateway).compatible, true)
    assert.equal(registry.checkCompatibility('claude', { ...gateway, endpoint: 'http://172.21.11.82:8443/public/' }).compatible, false)
    delete process.env.DSH_ANTHROPIC_COMPATIBLE_ENDPOINTS

    process.env.DSH_HOME = tempHome
    const trustDir = path.join(tempHome, 'agent-runtime-dock')
    fs.mkdirSync(trustDir, { recursive: true })
    const trustFile = path.join(trustDir, 'anthropic-endpoints.txt')
    fs.writeFileSync(trustFile, '# enterprise gateway\nhttp://172.21.11.82\n')
    assert.equal(registry.checkCompatibility('claude', gateway).compatible, true)
    fs.writeFileSync(trustFile, 'http://other.example\n')
    assert.equal(registry.checkCompatibility('claude', gateway).compatible, false, 'trust file is read fresh without restart')
  } finally {
    if (previousEnv === undefined) delete process.env.DSH_ANTHROPIC_COMPATIBLE_ENDPOINTS
    else process.env.DSH_ANTHROPIC_COMPATIBLE_ENDPOINTS = previousEnv
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    fs.rmSync(tempHome, { recursive: true, force: true })
  }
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

test('RuntimeModelResolver: pi-ai per-model endpoint/protocol/efforts fallback and graceful degradation', async () => {
  const catalog = {
    'opencode-go': {
      'deepseek-v4.1-flash': { api: 'openai-completions', baseUrl: 'https://opencode.ai/inference/go/openai/v1', provider: 'opencode-go' },
      'minimax-m3': { api: 'anthropic-messages', baseUrl: 'https://opencode.ai/inference/go/anthropic', provider: 'opencode-go' },
    },
  }
  const { source, state } = makeFakeSource()
  state.selection = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }
  state.providers = [{ provider: 'opencode-go', displayName: 'OpenCode Go', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'opencode-go'] }]
  state.settings = [{ ns: 'llm-pi-ai', revision: 7, value: { providers: { 'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' } } } }]
  state.modelInfo = {
    provider: 'opencode-go', id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash',
    context: { contextWindow: 1000000 }, maxTokens: 384000,
    reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
  }
  state.credentialStatus = async (ref) => ({ secretRef: ref, configured: ref === 'OPENCODE_GO_API_KEY', source: 'store' })

  const registry = new ModelAdapterRegistry()
  const resolved = await new RuntimeModelResolver({ source, piAiCatalog: catalog }).resolveCurrent()
  assert.equal(resolved.providerId, 'opencode-go')
  assert.equal(resolved.modelId, 'deepseek-v4.1-flash')
  assert.equal(resolved.endpoint, 'https://opencode.ai/inference/go/openai/v1')
  assert.equal(resolved.metadata.protocol, 'openai-completions')
  assert.deepEqual(resolved.metadata.reasoningEfforts, ['low', 'high', 'max'])
  assert.equal(resolved.parameters.reasoningEffort, 'high')
  assert.equal(resolved.parameters.maxTokens, undefined)
  assert.equal(resolved.credentials.secretRef, 'OPENCODE_GO_API_KEY')
  assert.equal(resolved.credentials.configured, true)
  assert.equal(JSON.stringify(resolved).includes('sk-'), false)
  assert.match(resolved.source.revision, /^r[0-9a-f]{16}$/)

  // Claude Code reaches OpenCode Go's Chat-Completions-native model through the
  // provider's documented Anthropic Messages gateway (Console translates);
  // OpenCode keeps the resolved OpenAI-compatible route.
  const claude = registry.checkCompatibility('claude', resolved)
  assert.equal(claude.compatible, true, JSON.stringify(claude))
  assert.equal(claude.checks.find((check) => check.id === 'endpoint')?.ok, true)
  assert.deepEqual(claude.unsupportedParameters, [])
  const claudeSdk = registry.buildSdkConfig('claude', resolved, { secretValue: 'sk-test-gateway' })
  assert.equal(claudeSdk.model, 'deepseek-v4.1-flash')
  assert.equal(claudeSdk.env.ANTHROPIC_BASE_URL, 'https://opencode.ai/inference/go/anthropic')
  assert.equal(claudeSdk.env.ANTHROPIC_AUTH_TOKEN, 'sk-test-gateway')
  assert.equal(claudeSdk.env.ANTHROPIC_API_KEY, undefined)
  assert.equal(claudeSdk.env.ANTHROPIC_MODEL, 'deepseek-v4.1-flash')
  assert.equal(claudeSdk.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'deepseek-v4.1-flash')
  assert.equal(claudeSdk.env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'deepseek-v4.1-flash')
  assert.equal(claudeSdk.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'deepseek-v4.1-flash')
  assert.equal(claudeSdk.effort, 'high')
  const claudeLaunch = registry.buildLaunchConfig('claude', resolved, { secretValue: 'sk-test-gateway' })
  assert.equal(claudeLaunch.env.ANTHROPIC_BASE_URL, 'https://opencode.ai/inference/go/anthropic')
  assert.deepEqual(claudeLaunch.args, ['--model', 'deepseek-v4.1-flash', '--effort', 'high'])
  // The adapter maps only its launch view; the DSH config snapshot is untouched
  // (binding identity/credential refresh still compare the DSH endpoint).
  assert.equal(resolved.endpoint, 'https://opencode.ai/inference/go/openai/v1')
  assert.equal(resolved.metadata.protocol, 'openai-completions')
  const opencode = registry.checkCompatibility('opencode', resolved, { runtimeVersion: '2.6.7' })
  assert.equal(opencode.compatible, true, JSON.stringify(opencode))
  assert.deepEqual(opencode.unsupportedParameters, [])
  assert.ok(openCodeModelAdapter.supportedProviders.includes('opencode-go'))

  // Without the catalog the endpoint stays undefined and the fingerprint changes.
  const degraded = await new RuntimeModelResolver({ source, loadPiAiCatalog: async () => undefined }).resolveCurrent()
  assert.equal(degraded.endpoint, undefined)
  assert.equal(degraded.metadata.protocol, undefined)
  assert.notEqual(degraded.source.revision, resolved.source.revision)

  // Loader/import failures degrade without throwing.
  const failedLoader = await new RuntimeModelResolver({ source, loadPiAiCatalog: () => { throw new Error('pi-ai import failed') } }).resolveCurrent()
  assert.equal(failedLoader.endpoint, undefined)

  // A profile baseURL still wins over the catalog fallback; catalog protocol/efforts remain metadata.
  state.settings = [{ ns: 'llm-pi-ai', revision: 8, value: { providers: { 'opencode-go': { baseURL: 'http://127.0.0.1:4321/v1', apiKeyEnv: 'OPENCODE_GO_API_KEY' } } } }]
  const overridden = await new RuntimeModelResolver({ source, piAiCatalog: catalog }).resolveCurrent()
  assert.equal(overridden.endpoint, 'http://127.0.0.1:4321/v1')
  assert.equal(overridden.metadata.protocol, 'openai-completions')
  // A user-supplied non-OpenCode endpoint is not routed to the Anthropic
  // gateway: Claude stays fail-closed there and for every other provider.
  const overriddenClaude = registry.checkCompatibility('claude', overridden)
  assert.equal(overriddenClaude.compatible, false)
  assert.ok(overriddenClaude.reasons.some((reason) => reason.code === 'CHECK_ENDPOINT'))
  const foreignProvider = registry.checkCompatibility('claude', { ...resolved, providerId: 'custom-provider' })
  assert.equal(foreignProvider.compatible, false)
  assert.ok(foreignProvider.reasons.some((reason) => reason.code === 'CHECK_ENDPOINT'))

  // Anthropic-protocol opencode-go models resolve the /anthropic endpoint and pass both adapters.
  state.settings = [{ ns: 'llm-pi-ai', revision: 9, value: { providers: { 'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' } } } }]
  state.selection = { provider: 'opencode-go', model: 'minimax-m3', reasoningEffort: 'high' }
  state.modelInfo = { provider: 'opencode-go', id: 'minimax-m3', name: 'MiniMax-M3', context: { contextWindow: 1000000 }, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'medium' }] } }
  const anthropic = await new RuntimeModelResolver({ source, piAiCatalog: catalog }).resolveCurrent()
  assert.equal(anthropic.endpoint, 'https://opencode.ai/inference/go/anthropic')
  assert.equal(anthropic.metadata.protocol, 'anthropic-messages')
  assert.equal(registry.checkCompatibility('claude', anthropic).compatible, true)
  const animeSdk = registry.buildSdkConfig('claude', anthropic, { secretValue: 'sk-minimax' })
  assert.equal(animeSdk.env.ANTHROPIC_BASE_URL, 'https://opencode.ai/inference/go/anthropic')
  assert.equal(animeSdk.env.ANTHROPIC_AUTH_TOKEN, 'sk-minimax')
  assert.equal(animeSdk.env.ANTHROPIC_API_KEY, undefined)
  assert.equal(registry.checkCompatibility('opencode', anthropic, { runtimeVersion: '2.6.7' }).compatible, true)
})

test('OpenCode adapter: opencode-go support, protocol package selection and reasoningEffort variants', () => {
  const registry = new ModelAdapterRegistry()
  const base = makeResolved({
    providerId: 'opencode-go',
    modelId: 'deepseek-v4.1-flash',
    endpoint: 'https://opencode.ai/inference/go/openai/v1',
    credentials: { source: 'dsh', secretRef: 'OPENCODE_GO_API_KEY', configured: true },
    parameters: { maxTokens: 16384, contextWindow: 1000000, reasoningEffort: 'high' },
    metadata: { modelName: 'DeepSeek V4.1 Flash', providerName: 'OpenCode Go', protocol: 'openai-completions', reasoningEfforts: ['low', 'high', 'max'] },
  })
  const compat = registry.checkCompatibility('opencode', base, { runtimeVersion: '2.6.7' })
  assert.equal(compat.compatible, true, JSON.stringify(compat))
  assert.equal(compat.adapterVerified, true)
  assert.deepEqual(compat.unsupportedParameters, [])
  const generated = openCodeModelAdapter.ensureConfig(base, {})
  assert.equal(generated.model, 'dsh-opencode-go/deepseek-v4.1-flash')
  const provider = generated.providers['dsh-opencode-go']
  assert.equal(provider.package, '@opencode/ai/providers/openai-compatible')
  assert.deepEqual(provider.models['deepseek-v4.1-flash'].variants, [
    { id: 'low', settings: { reasoningEffort: 'low' } },
    { id: 'high', settings: { reasoningEffort: 'high' } },
    { id: 'max', settings: { reasoningEffort: 'max' } },
  ])
  const sdk = openCodeModelAdapter.buildSdkConfig(base, { secretValue: 'sk-secret-value-123456', runtimeVersion: '2.6.7' })
  assert.equal(sdk.modelRef, 'dsh-opencode-go/deepseek-v4.1-flash')
  assert.equal(sdk.generatedConfig.providers['dsh-opencode-go'].models['deepseek-v4.1-flash'].variants.length, 3)
  assert.equal(sdk.appliedParameters.map((item) => item.name).sort().join(','), 'contextWindow,maxTokens,reasoningEffort')
  assert.deepEqual(sdk.unsupportedParameters, [])
  assert.equal(JSON.stringify(sdk.generatedConfig).includes('sk-secret-value-123456'), false, 'the safe generated config copy must not carry the secret')
  assert.equal(sdk.content.includes('sk-secret-value-123456'), true, 'only the transient in-memory SDK config carries the injected secret')

  // Measured allowlist only: medium/ultra/off stay fail-closed with CHECK_REASONING_EFFORT.
  for (const effort of ['medium', 'ultra', 'off']) {
    const invalid = registry.checkCompatibility('opencode', { ...base, parameters: { ...base.parameters, reasoningEffort: effort } }, { runtimeVersion: '2.6.7' })
    assert.equal(invalid.compatible, false, effort)
    assert.ok(invalid.reasons.some((reason) => reason.code === 'CHECK_REASONING_EFFORT'), effort)
  }
  assert.throws(() => openCodeModelAdapter.ensureConfig({ ...base, parameters: { ...base.parameters, reasoningEffort: 'medium' } }, {}), (error) => error.code === 'MODEL_INCOMPATIBLE')

  // Without metadata, low/high/max are the measured default allowlist.
  const { metadata: _metadata, ...withoutMetadata } = base
  const fallback = openCodeModelAdapter.ensureConfig({ ...withoutMetadata, parameters: { ...base.parameters, reasoningEffort: 'high' } }, {})
  assert.deepEqual(fallback.providers['dsh-opencode-go'].models['deepseek-v4.1-flash'].variants.map((variant) => variant.id), ['low', 'high', 'max'])
  for (const effort of ['medium', 'off', 'ultra']) {
    const invalid = registry.checkCompatibility('opencode', { ...withoutMetadata, parameters: { ...base.parameters, reasoningEffort: effort } }, { runtimeVersion: '2.6.7' })
    assert.equal(invalid.compatible, false, effort)
    assert.ok(invalid.reasons.some((reason) => reason.code === 'CHECK_REASONING_EFFORT'), effort)
  }

  // Anthropic-protocol opencode-go model: anthropic-compatible package + effort variants.
  const anthropic = {
    ...base,
    modelId: 'minimax-m3',
    endpoint: 'https://opencode.ai/inference/go/anthropic',
    metadata: { modelName: 'MiniMax-M3', providerName: 'OpenCode Go', protocol: 'anthropic-messages', reasoningEfforts: ['low', 'medium', 'high'] },
  }
  const anthropicCompat = registry.checkCompatibility('opencode', anthropic, { runtimeVersion: '2.6.7' })
  assert.equal(anthropicCompat.compatible, true, JSON.stringify(anthropicCompat))
  const anthropicConfig = openCodeModelAdapter.ensureConfig(anthropic, {})
  const anthropicProvider = anthropicConfig.providers['dsh-opencode-go']
  assert.equal(anthropicProvider.package, '@opencode/ai/providers/anthropic-compatible')
  assert.deepEqual(anthropicProvider.models['minimax-m3'].variants, [
    { id: 'low', settings: { effort: 'low' } },
    { id: 'medium', settings: { effort: 'medium' } },
    { id: 'high', settings: { effort: 'high' } },
  ])
  // Catalog protocol selects the package even without an /anthropic URL marker.
  const protocolOnly = { ...base, endpoint: 'https://opencode.ai/inference/go/custom', metadata: { ...base.metadata, protocol: 'anthropic-messages' } }
  assert.equal(openCodeModelAdapter.ensureConfig(protocolOnly, {}).providers['dsh-opencode-go'].package, '@opencode/ai/providers/anthropic-compatible')
})

test('OpenCode adapter: DSH metadata-declared medium effort maps to a variant for opencode-go/deepseek-v4.1-flash', () => {
  const registry = new ModelAdapterRegistry()
  const medium = makeResolved({
    providerId: 'opencode-go',
    modelId: 'deepseek-v4.1-flash',
    endpoint: 'https://opencode.ai/inference/go/openai/v1',
    credentials: { source: 'dsh', secretRef: 'OPENCODE_GO_API_KEY', configured: true },
    parameters: { maxTokens: 16384, contextWindow: 1000000, reasoningEffort: 'medium' },
    metadata: { modelName: 'DeepSeek V4.1 Flash', providerName: 'OpenCode Go', protocol: 'openai-completions', reasoningEfforts: ['low', 'medium', 'high'] },
  })
  const compat = registry.checkCompatibility('opencode', medium, { runtimeVersion: '2.6.7' })
  assert.equal(compat.compatible, true, JSON.stringify(compat))
  assert.equal(compat.adapterVerified, true)
  const generated = openCodeModelAdapter.ensureConfig(medium, {})
  assert.deepEqual(generated.providers['dsh-opencode-go'].models['deepseek-v4.1-flash'].variants, [
    { id: 'low', settings: { reasoningEffort: 'low' } },
    { id: 'medium', settings: { reasoningEffort: 'medium' } },
    { id: 'high', settings: { reasoningEffort: 'high' } },
  ])
  const sdk = openCodeModelAdapter.buildSdkConfig(medium, { secretValue: 'sk-secret-value-123456', runtimeVersion: '2.6.7' })
  assert.equal(sdk.modelRef, 'dsh-opencode-go/deepseek-v4.1-flash')
  assert.deepEqual(sdk.catalog[0].variantIds, ['low', 'medium', 'high'])
})

test('O5 OpenCode adapter: optional modelCatalog writes same-provider models with variants/limits and leaves the default unchanged', () => {
  const base = makeResolved({
    providerId: 'opencode-go',
    modelId: 'deepseek-v4.1-flash',
    endpoint: 'https://opencode.ai/inference/go/openai/v1',
    credentials: { source: 'dsh', secretRef: 'OPENCODE_GO_API_KEY', configured: true },
    parameters: { maxTokens: 16384, contextWindow: 1000000, reasoningEffort: 'high' },
    metadata: { modelName: 'DeepSeek V4.1 Flash', providerName: 'OpenCode Go', protocol: 'openai-completions', reasoningEfforts: ['low', 'high', 'max'] },
  })
  const catalog = [
    { modelId: 'deepseek-v4.1-pro', metadata: { modelName: 'DeepSeek V4.1 Pro' }, parameters: { maxTokens: 32768, contextWindow: 200000 } },
    // duplicates, invalid ids and other provider routes never enter this host config
    { modelId: 'deepseek-v4.1-flash', metadata: { modelName: 'duplicate' } },
    { modelId: 'bad model id' },
    { modelId: 'other-endpoint', endpoint: 'https://other.example/v1' },
    { modelId: 'other-secret', secretRef: 'OTHER_API_KEY' },
    { modelId: 'other-provider', providerId: 'openai' },
    { modelId: 'other-package', package: '@opencode/ai/providers/anthropic-compatible' },
    null,
  ]

  // Default (no modelCatalog): exactly the bound model, byte-for-byte old shape.
  const plain = openCodeModelAdapter.ensureConfig(base, {})
  assert.deepEqual(Object.keys(plain.providers['dsh-opencode-go'].models), ['deepseek-v4.1-flash'])
  const plainSdk = openCodeModelAdapter.buildSdkConfig(base, { secretValue: 'sk-secret-value-123456', runtimeVersion: '2.6.7' })
  assert.deepEqual(plainSdk.catalogModelIds, ['deepseek-v4.1-flash'])
  assert.deepEqual(plainSdk.catalog, [{ modelId: 'deepseek-v4.1-flash', variantIds: ['low', 'high', 'max'] }])

  const generated = openCodeModelAdapter.ensureConfig(base, { modelCatalog: catalog })
  const provider = generated.providers['dsh-opencode-go']
  assert.equal(generated.model, 'dsh-opencode-go/deepseek-v4.1-flash')
  assert.deepEqual(Object.keys(provider.models), ['deepseek-v4.1-flash', 'deepseek-v4.1-pro'])
  assert.deepEqual(provider.models['deepseek-v4.1-flash'].limit, { context: 1000000, output: 16384 })
  assert.equal(provider.models['deepseek-v4.1-pro'].name, 'DeepSeek V4.1 Pro')
  assert.deepEqual(provider.models['deepseek-v4.1-pro'].limit, { context: 200000, output: 32768 })
  // Every catalog model shares the bound model's measured variant allowlist.
  assert.deepEqual(provider.models['deepseek-v4.1-pro'].variants, provider.models['deepseek-v4.1-flash'].variants)
  assert.deepEqual(provider.models['deepseek-v4.1-pro'].variants.map((variant) => variant.id), ['low', 'high', 'max'])
  assert.deepEqual(provider.models['deepseek-v4.1-pro'].variants[0], { id: 'low', settings: { reasoningEffort: 'low' } })

  const sdk = openCodeModelAdapter.buildSdkConfig(base, { secretValue: 'sk-secret-value-123456', runtimeVersion: '2.6.7', modelCatalog: catalog })
  assert.deepEqual(sdk.catalogModelIds, ['deepseek-v4.1-flash', 'deepseek-v4.1-pro'])
  assert.deepEqual(sdk.catalog, [
    { modelId: 'deepseek-v4.1-flash', variantIds: ['low', 'high', 'max'] },
    { modelId: 'deepseek-v4.1-pro', variantIds: ['low', 'high', 'max'] },
  ])
  assert.equal(JSON.stringify(sdk.generatedConfig).includes('sk-secret-value-123456'), false, 'safe generated config/catalog must not carry the secret')
  assert.equal(JSON.stringify(sdk.catalog).includes('sk-secret-value-123456'), false)
  assert.equal(sdk.content.includes('sk-secret-value-123456'), true, 'only the transient SDK config string carries the in-memory credential')
  assert.equal(sdk.content.includes('deepseek-v4.1-pro'), true)

  // Anthropic package keeps the `effort` variant settings key for catalog entries too.
  const anthropic = {
    ...base,
    modelId: 'minimax-m3',
    endpoint: 'https://opencode.ai/inference/go/anthropic',
    metadata: { modelName: 'MiniMax-M3', providerName: 'OpenCode Go', protocol: 'anthropic-messages', reasoningEfforts: ['low', 'high'] },
  }
  const anthropicCatalog = openCodeModelAdapter.ensureConfig(anthropic, { modelCatalog: [{ modelId: 'minimax-m4', parameters: { maxTokens: 4096 } }] })
  const anthropicModels = anthropicCatalog.providers['dsh-opencode-go'].models
  assert.deepEqual(Object.keys(anthropicModels), ['minimax-m3', 'minimax-m4'])
  assert.deepEqual(anthropicModels['minimax-m4'].variants, [
    { id: 'low', settings: { effort: 'low' } },
    { id: 'high', settings: { effort: 'high' } },
  ])
  assert.deepEqual(anthropicModels['minimax-m4'].limit, { output: 4096 })
})

test('importPiAiModels: reads an installed pi-ai catalog fixture and degrades when absent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-piai-catalog-'))
  try {
    const dir = path.join(root, '@earendil-works', 'pi-ai', 'dist')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'models.generated.js'), 'export const MODELS = { "opencode-go": { "deepseek-v4.1-flash": { api: "openai-completions", baseUrl: "https://opencode.ai/inference/go/openai/v1" } } }\n')
    const models = await importPiAiModels({ nodeModulesRoots: [root] })
    assert.equal(models['opencode-go']['deepseek-v4.1-flash'].baseUrl, 'https://opencode.ai/inference/go/openai/v1')
    assert.equal(models['opencode-go']['deepseek-v4.1-flash'].api, 'openai-completions')
    assert.equal(await importPiAiModels({ nodeModulesRoots: [path.join(root, 'missing')] }), undefined)
    assert.ok(hostNodeModulesRoots({ env: { DSH_NODE_MODULES: root } }).includes(root))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
