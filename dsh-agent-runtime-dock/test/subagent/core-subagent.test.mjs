import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeSubagentProfile } from '../../src/subagent/profile.mjs'
import { normalizeSubagentProfiles } from '../../src/subagent/profile.mjs'
import { createCoreSubagentProvider, normalizeSubagentResult } from '../../src/subagent/provider.mjs'
import { createCoreSelectorTool, selectorProfiles, selectorDescription, resolveCoreSelection } from '../../src/subagent/selector.mjs'
import { attachSubagentCoreSelection } from '../../src/subagent/registration.mjs'

function profile(coreId, extra = {}) {
  return normalizeSubagentProfile({
    enabled: true,
    description: `Use ${coreId}.`,
    allowedParentCores: ['claude-sdk'],
    ...extra,
  }, { id: coreId, displayName: coreId })
}

function fakeAdapter(overrides = {}) {
  const calls = []
  return {
    calls,
    adapter: {
      async run(input) {
        calls.push(input)
        const result = typeof overrides.result === 'function'
          ? overrides.result(input)
          : (overrides.result ?? { output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' })
        return {
          id: overrides.id ?? 'run-1',
          result: Promise.resolve(result),
          dispose: async () => { calls.push({ disposed: true }) },
        }
      },
    },
  }
}

function fakeSubagents(initial = []) {
  const providers = new Map()
  for (const provider of initial) providers.set(provider.name, provider)
  const activations = []
  return {
    providers,
    activations,
    getProvider(name) { return providers.get(name) },
    registerProvider(provider) {
      if (providers.has(provider.name)) throw new Error('duplicate provider')
      providers.set(provider.name, provider)
      return () => { providers.delete(provider.name) }
    },
    async startActivation(spec) {
      activations.push(spec)
      return { name: 'agent-1' }
    },
  }
}

test('generic SubagentProfile normalizes defaults, model and validation', () => {
  const p = normalizeSubagentProfile({ enabled: true, description: 'Review.' }, { id: 'core.test', displayName: 'Test' })
  assert.equal(p.enabled, true)
  assert.equal(p.provider, 'core.core.test')
  assert.equal(p.permission, 'inherit')
  assert.deepEqual(p.allowedParentCores, ['native'])
  assert.equal(p.selectorVisible, true)
  assert.equal(normalizeSubagentProfile({ enabled: true, model: 'fast-model' }, { id: 'core.test' }).model, 'fast-model')
  assert.throws(() => normalizeSubagentProfile({ enabled: true, permission: 'always' }, { id: 'core.test' }), /permission/)
  assert.equal(normalizeSubagentProfile(false, { id: 'core.test' }).enabled, false)
  assert.equal(normalizeSubagentProfile(undefined, { id: 'core.test' }).enabled, false)
})

test('normalizeSubagentProfiles rejects duplicate core ids and duplicate provider names', () => {
  const catalog = normalizeSubagentProfiles([
    { coreId: 'core.a', profile: profile('core.a') },
    { coreId: 'core.b', profile: profile('core.b') },
  ])
  assert.deepEqual(catalog.list().map((item) => item.coreId), ['core.a', 'core.b'])
  assert.equal(catalog.get('core.a').provider, 'core.core.a')
  assert.equal(catalog.has('missing'), false)
  assert.deepEqual(catalog.providerNames().sort(), ['core.core.a', 'core.core.b'])
  assert.throws(() => normalizeSubagentProfiles([
    { coreId: 'core.a', profile: profile('core.a') },
    { coreId: 'core.a', profile: profile('core.a', { provider: 'other' }) },
  ]), /duplicate subagent core/)
  assert.throws(() => normalizeSubagentProfiles([
    { coreId: 'core.a', profile: profile('core.a') },
    { coreId: 'core.b', profile: profile('core.b', { provider: 'core.core.a' }) },
  ]), /duplicate subagent provider/)
})

test('generic CoreSubagentProvider exposes one-shot capabilities and delegates to the injected adapter', async () => {
  const p = profile('core.alpha', { provider: 'core.alpha' })
  const { adapter, calls } = fakeAdapter()
  const provider = createCoreSubagentProvider({
    profile: p,
    adapter,
    resolveParentCore: () => 'claude-sdk',
  })
  assert.equal(provider.name, 'core.alpha')
  assert.equal(provider.inheritsParentContext, false)
  assert.equal(provider.continuable, undefined)
  assert.deepEqual(provider.capabilities, { agentOptions: false, agentPreset: false, depthLimit: false })
  const request = {
    prompt: [{ type: 'text', text: 'do work' }],
    cwd: process.cwd(),
    signal: new AbortController().signal,
    parent: { id: 'parent-session' },
  }
  const run = await provider.start(request)
  assert.equal(run.id, 'run-1')
  assert.deepEqual(await run.result, { output: [{ type: 'text', text: 'ok' }], stopReason: 'completed' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].request, request)
  assert.equal(calls[0].parentCore, 'claude-sdk')
  await run.dispose()
  await run.dispose()
  assert.equal(calls.filter((item) => item.disposed === true).length, 1, 'dispose must be idempotent')
})

test('generic CoreSubagentProvider enforces parent allowlist and wildcard before adapter invocation', async () => {
  const calls = []
  const adapter = { async run() { calls.push('called'); return { result: Promise.resolve({ output: [], stopReason: 'completed' }) } } }
  const denied = createCoreSubagentProvider({
    profile: profile('core.alpha', { provider: 'core.alpha', allowedParentCores: ['claude-sdk'] }),
    adapter,
    resolveParentCore: () => 'opencode-sdk',
  })
  await assert.rejects(() => denied.start({
    prompt: [{ type: 'text', text: 'x' }], cwd: process.cwd(), signal: new AbortController().signal, parent: { id: 'p' },
  }), (error) => {
    assert.equal(error.code, 'SUBAGENT_NOT_ALLOWED')
    return true
  })
  assert.equal(calls.length, 0)
  const wildcard = createCoreSubagentProvider({
    profile: profile('core.beta', { provider: 'core.beta', allowedParentCores: ['*'] }),
    adapter,
    resolveParentCore: () => 'anything',
  })
  await wildcard.start({
    prompt: [{ type: 'text', text: 'x' }], cwd: process.cwd(), signal: new AbortController().signal, parent: { id: 'p' },
  })
  assert.deepEqual(calls, ['called'])
})

test('generic result normalization accepts official stop reasons and maps unknown reasons to error', () => {
  assert.deepEqual(normalizeSubagentResult({ output: [], stopReason: 'completed' }), { output: [], stopReason: 'completed' })
  assert.deepEqual(normalizeSubagentResult({ output: [], stopReason: 'max-tokens' }), { output: [], stopReason: 'max-tokens' })
  assert.deepEqual(normalizeSubagentResult({ output: [], stopReason: 'aborted' }), { output: [], stopReason: 'aborted' })
  assert.deepEqual(normalizeSubagentResult({ output: [], stopReason: 'refusal' }), { output: [], stopReason: 'refusal' })
  assert.deepEqual(normalizeSubagentResult({ output: [], stopReason: 'blocked', diagnostic: 'limit' }), {
    output: [], stopReason: 'error', diagnostic: 'limit',
  })
  assert.equal(normalizeSubagentResult({ output: [], stopReason: 'error', diagnostic: 'x'.repeat(5000) }).diagnostic.length, 4096)
})

test('selector tool calls official startActivation with the chosen provider and enforces parent policy', async () => {
  const p = profile('core.test', { description: 'Review and analysis.' })
  const subagents = fakeSubagents([{ name: p.provider }])
  const tool = createCoreSelectorTool({
    profiles: [p],
    subagents,
    defineTool: (options) => options,
    resolveParentCore: () => 'claude-sdk',
    toolName: 'subagent_core',
  })
  assert.ok(tool)
  assert.equal(tool.name, 'subagent_core')
  assert.deepEqual(tool.parameters.core.enum, ['core.test'])
  assert.match(tool.description, /Review and analysis/)
  const controller = new AbortController()
  const result = await tool.execute(
    { description: 'code review', prompt: 'review this', core: 'core.test', name: 'rev' },
    { agent: { id: 'parent-session' }, signal: controller.signal },
  )
  assert.deepEqual(result, { kind: 'activation', name: 'agent-1' })
  assert.equal(subagents.activations.length, 1)
  assert.equal(subagents.activations[0].provider, p.provider)
  assert.equal(subagents.activations[0].name, 'rev')
  assert.equal(subagents.activations[0].delivery, 'parent')
  assert.deepEqual(subagents.activations[0].prompt, [{ type: 'text', text: 'review this' }])
  assert.equal(subagents.activations[0].signal, controller.signal)
})

test('selector filters unavailable/disabled/hidden profiles and rejects unknown or disallowed cores', async () => {
  const visible = profile('core.a', { provider: 'core.a' })
  const hidden = profile('core.b', { provider: 'core.b', selectorVisible: false })
  const disabled = profile('core.c', { provider: 'core.c', enabled: false })
  const missingProvider = profile('core.d', { provider: 'core.d' })
  const profiles = selectorProfiles([visible, hidden, disabled, missingProvider], (name) => name !== 'core.d')
  assert.deepEqual(profiles.map((item) => item.coreId), ['core.a'])
  const subagents = fakeSubagents([{ name: 'core.a' }])
  const tool = createCoreSelectorTool({
    profiles: [visible, hidden], subagents, defineTool: (options) => options,
    resolveParentCore: () => 'claude-sdk', toolName: 'subagent_core',
  })
  await assert.rejects(() => tool.execute({ description: 'x', prompt: 'x', core: 'unknown' }, {
    agent: { id: 'p' }, signal: new AbortController().signal,
  }), (error) => error.code === 'SUBAGENT_NOT_ALLOWED')
  await assert.rejects(async () => resolveCoreSelection({ core: 'core.a' }, [visible], 'opencode-sdk'), (error) => {
    assert.equal(error.code, 'SUBAGENT_NOT_ALLOWED')
    return true
  })
  assert.equal(createCoreSelectorTool({
    profiles: [], subagents, defineTool: (options) => options, resolveParentCore: () => 'native',
  }), undefined)
})

test('attachSubagentCoreSelection registers enabled providers and one selector without overwriting existing providers', () => {
  const pA = profile('core.a', { provider: 'core.a' })
  const pB = profile('core.b', { provider: 'core.b', enabled: false })
  const pExisting = profile('core.existing', { provider: 'core.existing' })
  const existing = { name: 'core.existing' }
  const subagents = fakeSubagents([existing])
  const toolsList = []
  const tools = { register(definition) { toolsList.push(definition); return () => {} } }
  const labels = []
  const report = attachSubagentCoreSelection({
    entries: [
      { coreId: 'core.a', profile: pA, adapter: fakeAdapter().adapter },
      { coreId: 'core.b', profile: pB, adapter: fakeAdapter().adapter },
      { coreId: 'core.existing', profile: pExisting, adapter: fakeAdapter().adapter },
    ],
    subagents,
    tools,
    defineTool: (options) => options,
    resolveParentCore: () => 'claude-sdk',
    toolName: 'subagent_core',
    effectFor: (callback, label) => { labels.push(label); return callback() },
  })
  assert.deepEqual(report.providers, ['core.a'])
  assert.equal(report.selector, true)
  assert.deepEqual(report.skipped.map((item) => `${item.coreId}:${item.reason}`).sort(), ['core.b:disabled', 'core.existing:provider_exists'])
  assert.equal(subagents.providers.get('core.existing'), existing)
  assert.equal(subagents.providers.get('core.a').name, 'core.a')
  assert.equal(toolsList.length, 1)
  assert.deepEqual(toolsList[0].parameters.core.enum, ['core.a', 'core.existing'])
  assert.ok(labels.includes('coreSubagentProvider(core.a)'))
  assert.ok(labels.includes('coreSubagentSelector'))
})

test('generic provider rejects invalid adapter, missing cwd and propagates adapter infrastructure rejection', async () => {
  const p = profile('core.alpha', { provider: 'core.alpha' })
  assert.throws(() => createCoreSubagentProvider({ profile: p, adapter: {} }), (error) => {
    assert.equal(error.code, 'SUBAGENT_ADAPTER_INVALID')
    return true
  })
  const { adapter } = fakeAdapter()
  const provider = createCoreSubagentProvider({ profile: p, adapter, resolveParentCore: () => 'claude-sdk' })
  await assert.rejects(() => provider.start({
    prompt: [{ type: 'text', text: 'x' }], cwd: '', signal: new AbortController().signal, parent: { id: 'p' },
  }), /absolute cwd/)
  const broken = createCoreSubagentProvider({
    profile: p,
    adapter: {
      async run() {
        return {
          id: 'broken',
          result: Promise.reject(new Error('infrastructure fault')),
          dispose: async () => {},
        }
      },
    },
    resolveParentCore: () => 'claude-sdk',
  })
  const run = await broken.start({
    prompt: [{ type: 'text', text: 'x' }], cwd: process.cwd(), signal: new AbortController().signal, parent: { id: 'p' },
  })
  await assert.rejects(() => run.result, /infrastructure fault/)
})

test('attachSubagentCoreSelection reports adapter and provider registration failures without breaking other Cores', () => {
  const ok = profile('core.ok', { provider: 'core.ok' })
  const badAdapter = profile('core.bad', { provider: 'core.bad' })
  const duplicate = profile('core.dup', { provider: 'core.ok' })
  const failing = profile('core.fail', { provider: 'core.fail' })
  const subagents = {
    providers: new Map(),
    getProvider(name) { return this.providers.get(name) },
    registerProvider(provider) {
      if (provider.name === 'core.ok') this.providers.set(provider.name, provider)
      if (provider.name === 'core.fail') throw new Error('registration fault')
      return () => {}
    },
    async startActivation() { return { name: 'agent-1' } },
  }
  const errors = []
  const report = attachSubagentCoreSelection({
    entries: [
      { coreId: 'core.ok', profile: ok, adapter: fakeAdapter().adapter },
      { coreId: 'core.bad', profile: badAdapter },
      { coreId: 'core.dup', profile: duplicate, adapter: fakeAdapter().adapter },
      { coreId: 'core.fail', profile: failing, adapter: fakeAdapter().adapter },
    ],
    adapterFor: () => { throw new Error('adapter factory failed') },
    subagents,
    tools: undefined,
    defineTool: undefined,
    resolveParentCore: () => 'claude-sdk',
    effectFor: (callback) => { callback() },
    onError: (error, context) => errors.push({ message: error.message, stage: context.stage }),
  })
  assert.deepEqual(report.providers, ['core.ok'])
  assert.equal(report.selector, false)
  assert.ok(report.errors.some((item) => item.stage === 'adapter'))
  assert.ok(report.errors.some((item) => item.stage === 'register'))
  assert.ok(report.skipped.some((item) => item.coreId === 'core.dup' && item.reason === 'provider_exists'))
  assert.equal(errors.length >= 2, true)
  assert.equal(subagents.providers.get('core.ok').name, 'core.ok')
})

test('attachSubagentCoreSelection registers the selector only when tools and defineTool are available', () => {
  const p = profile('core.a', { provider: 'core.a' })
  const subagents = fakeSubagents()
  const toolsList = []
  const report = attachSubagentCoreSelection({
    entries: [{ coreId: 'core.a', profile: p, adapter: fakeAdapter().adapter }],
    subagents,
    tools: { register(definition) { toolsList.push(definition); return () => {} } },
    defineTool: undefined,
    resolveParentCore: () => 'native',
    effectFor: (callback) => { callback() },
  })
  assert.deepEqual(report.providers, ['core.a'])
  assert.equal(report.selector, false)
  assert.equal(toolsList.length, 0)
})

test('selector rejects missing calling agent and missing provider at execution time', async () => {
  const p = profile('core.a', { provider: 'core.a' })
  const subagents = fakeSubagents([{ name: 'core.a' }])
  const tool = createCoreSelectorTool({
    profiles: [p], subagents, defineTool: (options) => options, resolveParentCore: () => 'claude-sdk',
  })
  await assert.rejects(() => tool.execute({ description: 'x', prompt: 'x', core: 'core.a' }, {}), (error) => {
    assert.equal(error.code, 'SUBAGENT_NOT_ALLOWED')
    return true
  })
  subagents.providers.clear()
  await assert.rejects(() => tool.execute({ description: 'x', prompt: 'x', core: 'core.a' }, {
    agent: { id: 'p' }, signal: new AbortController().signal,
  }), /not registered/)
})

test('SubagentProfile normalizes custom provider, toolName, tags, hidden visibility and wildcard parents', () => {
  const p = normalizeSubagentProfile({
    enabled: true,
    provider: 'custom.provider',
    toolName: 'my_subagent',
    tags: ['review', 'review', 'analysis'],
    selectorVisible: false,
    allowedParentCores: ['*'],
    maxDepth: 2,
  }, { id: 'core.x', displayName: 'X' })
  assert.equal(p.provider, 'custom.provider')
  assert.equal(p.toolName, 'my_subagent')
  assert.deepEqual(p.tags, ['review', 'analysis'])
  assert.equal(p.selectorVisible, false)
  assert.deepEqual(p.allowedParentCores, ['*'])
  assert.equal(p.maxDepth, 2)
  assert.equal(p.description, 'Delegate a task to X.')
})


test('selector description exposes clear Recommended when / Avoid when guidance per core', () => {
  const guided = profile('core.review', {
    description: 'Code review core.',
    whenToUse: ['a change needs independent review', 'security-sensitive diff'],
    avoidWhen: ['the task requires editing files'],
  })
  const fallback = profile('core.generic', { description: 'Generic fallback core.' })
  const text = selectorDescription([guided, fallback])
  assert.match(text, /Recommended when: a change needs independent review; security-sensitive diff/)
  assert.match(text, /Avoid when: the task requires editing files/)
  assert.match(text, /core\.review \(core\.review\): Code review core\./)
  assert.match(text, /core\.generic \(core\.generic\): Generic fallback core\./)
})

test('SubagentProfile accepts recommendedFor/recommendedFor aliases and validates guidance', () => {
  const p = normalizeSubagentProfile({
    enabled: true,
    description: 'Review.',
    recommendedFor: 'reviewing code changes',
    avoidWhen: ['writing code'],
  }, { id: 'core.x' })
  assert.deepEqual(p.whenToUse, ['reviewing code changes'])
  assert.deepEqual(p.avoidWhen, ['writing code'])
  assert.throws(() => normalizeSubagentProfile({ enabled: true, whenToUse: [] }, { id: 'core.x' }), /whenToUse/)
  assert.throws(() => normalizeSubagentProfile({ enabled: true, avoidWhen: [''] }, { id: 'core.x' }), /avoidWhen/)
})

test('attachSubagentCoreSelection runtime toggle removes and restores provider and selector', () => {
  const p = profile('core.toggle', { provider: 'core.toggle', description: 'Toggle core.' })
  const subagents = fakeSubagents()
  const toolList = []
  const tools = {
    register(definition) {
      toolList.push(definition)
      return () => {
        const index = toolList.indexOf(definition)
        if (index >= 0) toolList.splice(index, 1)
      }
    },
  }
  const report = attachSubagentCoreSelection({
    entries: [{ coreId: 'core.toggle', profile: p, adapter: fakeAdapter().adapter }],
    subagents,
    tools,
    defineTool: (options) => options,
    resolveParentCore: () => 'native',
    toolName: 'subagent_core',
    effectFor: (callback) => callback(),
  })
  assert.deepEqual(report.supportedCoreIds(), ['core.toggle'])
  assert.equal(subagents.providers.has('core.toggle'), true)
  assert.equal(toolList.length, 1)
  assert.deepEqual(toolList[0].parameters.core.enum, ['core.toggle'])
  assert.equal(report.isEnabled('core.toggle'), true)

  report.setEnabled('core.toggle', false)
  assert.equal(subagents.providers.has('core.toggle'), false)
  assert.equal(toolList.length, 0)
  assert.equal(report.selector, false)
  assert.equal(report.isEnabled('core.toggle'), false)
  assert.equal(report.skipped.some((item) => item.coreId === 'core.toggle' && item.reason === 'subagent_disabled'), true)

  report.setEnabled('core.toggle', true)
  assert.equal(subagents.providers.has('core.toggle'), true)
  assert.equal(toolList.length, 1)
  assert.deepEqual(toolList[0].parameters.core.enum, ['core.toggle'])
  assert.equal(report.selector, true)
  report.dispose()
  assert.equal(subagents.providers.has('core.toggle'), false)
  assert.equal(toolList.length, 0)
})
