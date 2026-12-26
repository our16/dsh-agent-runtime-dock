import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()

const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices, CLAUDE_TEST_MODEL_SECRET, CLAUDE_TEST_MODEL_SECRET_REF } = await import('../../test-support/claude.mjs')
const { MODEL_BINDING_RECORD_TYPE } = await import('../../src/management/model-binding.mjs')
const { RuntimeManagementError } = await import('../../src/management/errors.mjs')
const { buildModelBinding } = await import('../../src/management/model-binding.mjs')
const { preflightClaudeModelBinding, switchClaudeModelBinding } = await import('../../src/drivers/claude/model-binding.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)

async function setupHost({ fakeOptions = {}, modelOptions = {} } = {}) {
  const host = await createTestHost()
  const modelState = await installClaudeTestModelServices(host, modelOptions)
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-claude-recovery-'))
  const mounted = await host.mountPlugin({
    claude: { sdk },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  return { host, root, sdk, modelState, dock: host.ctx.get('agentRuntimeDock'), manager: host.ctx.get('agentRuntimeManagement') }
}

async function createSession(host, dock, id, model = 'ping') {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model },
  })
}

async function runTurn(handle, host, text) {
  handle.agent.followup(host.userMessage(text))
  await handle.agent.whenIdle()
}

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}

function makeConfig(overrides = {}) {
  return {
    providerId: 'p',
    modelId: 'm1',
    endpoint: 'https://api.deepseek.com/anthropic',
    credentials: { source: 'dsh', secretRef: 'P_KEY', configured: true },
    parameters: { maxTokens: 4096 },
    source: { configId: 'llm:test:$', revision: 'r-old' },
    ...overrides,
  }
}

function makeSharedSwitchHarness(overrides = {}) {
  const order = []
  const config = makeConfig()
  let committed = false
  const binding = buildModelBinding({
    sessionId: 's-wrap', runtimeId: 'claude-code', driverId: 'claude', modelConfig: config, now: 100, bindingMode: 'switched',
  })
  const manager = {
    resolver: {
      async resolveCurrent() {
        order.push('preview:resolve')
        if (overrides.resolveError !== undefined) throw overrides.resolveError
        return config
      },
      async resolveSecret(secretRef) {
        order.push('credential:resolve')
        if (overrides.credential !== undefined) return overrides.credential(secretRef)
        return 'plain-switch-secret-value'
      },
    },
    adapters: {
      checkCompatibility() {
        order.push('preview:compat')
        if (overrides.compat !== undefined) return overrides.compat()
        return { compatible: true, adapterVerified: true, reasons: [] }
      },
      buildSdkConfig() {
        order.push('launch:build')
        return { model: 'm1', env: { ANTHROPIC_AUTH_TOKEN: 'plain-switch-secret-value' } }
      },
    },
    async resolveModelForSession() {
      order.push('commit:create')
      committed = true
      return { binding }
    },
    async switchSessionModel() {
      order.push('commit:switch')
      if (overrides.commitError !== undefined) throw overrides.commitError
      committed = true
      return { binding, switched: true }
    },
  }
  return { manager, order, binding, isCommitted: () => committed }
}

test('Claude O4: creation preflight and switch run shared preview -> credential -> launch -> commit and preserve MODEL_* causeCode', async () => {
  {
    const { manager, order, isCommitted } = makeSharedSwitchHarness()
    const result = await switchClaudeModelBinding({
      manager, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-wrap', selection: { provider: 'p', model: 'm1' },
    })
    assert.deepEqual(order, ['preview:resolve', 'preview:compat', 'credential:resolve', 'launch:build', 'commit:switch'])
    assert.equal(result.binding.bindingMode, 'switched')
    assert.equal(result.switched, true)
    assert.equal(result.launch.model, 'm1')
    assert.equal(isCommitted(), true)
  }
  {
    const { manager, order } = makeSharedSwitchHarness()
    const result = await preflightClaudeModelBinding({
      manager, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-wrap', selection: { provider: 'p', model: 'm1' },
    })
    assert.deepEqual(order, ['preview:resolve', 'preview:compat', 'credential:resolve', 'launch:build', 'commit:create'])
    assert.equal(result.binding.bindingMode, 'switched')
    assert.equal(result.source, 'session')
  }

  // Config resolution failure keeps the driver prefix and MODEL_* causeCode.
  {
    const failure = Object.assign(new RuntimeManagementError('MODEL_CONFIG_UNAVAILABLE', 'resolver unavailable'), {})
    const { manager, isCommitted } = makeSharedSwitchHarness({ resolveError: failure })
    await assert.rejects(
      () => switchClaudeModelBinding({ manager, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-wrap', selection: { provider: 'p', model: 'm1' } }),
      (error) => error.code === 'CLAUDE_MODEL_BINDING_FAILED'
        && error.details.causeCode === 'MODEL_CONFIG_UNAVAILABLE'
        && /could not resolve DSH model config/i.test(error.message),
    )
    assert.equal(isCommitted(), false)
  }
  // Compatibility rejection keeps reasons and causeCode.
  {
    const { manager, isCommitted } = makeSharedSwitchHarness({
      compat: () => ({ compatible: false, adapterVerified: true, reasons: [{ code: 'CHECK_ENDPOINT' }] }),
    })
    await assert.rejects(
      () => switchClaudeModelBinding({ manager, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-wrap', selection: { provider: 'p', model: 'm1' } }),
      (error) => error.code === 'CLAUDE_MODEL_BINDING_FAILED'
        && error.details.causeCode === 'MODEL_INCOMPATIBLE'
        && error.details.reasons.includes('CHECK_ENDPOINT'),
    )
    assert.equal(isCommitted(), false)
  }
  // Missing credential fails after preview but before launch/commit.
  {
    const { manager, order, isCommitted } = makeSharedSwitchHarness({ credential: () => undefined })
    await assert.rejects(
      () => switchClaudeModelBinding({ manager, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-wrap', selection: { provider: 'p', model: 'm1' } }),
      (error) => error.code === 'CLAUDE_MODEL_BINDING_FAILED'
        && error.details.causeCode === 'MODEL_SECRET_UNAVAILABLE'
        && /credential is not configured/i.test(error.message),
    )
    assert.deepEqual(order, ['preview:resolve', 'preview:compat', 'credential:resolve'])
    assert.equal(isCommitted(), false)
  }
  // Commit failure keeps causeCode and does not leak secrets.
  {
    const { manager, binding } = makeSharedSwitchHarness({
      commitError: new RuntimeManagementError('MODEL_SWITCH_FORBIDDEN', 'simulated commit refusal', { details: { sessionId: 's-wrap' } }),
    })
    await assert.rejects(
      () => switchClaudeModelBinding({ manager, runtimeId: 'claude-code', driverId: 'claude', sessionId: 's-wrap', selection: { provider: 'p', model: 'm1' } }),
      (error) => error.code === 'CLAUDE_MODEL_BINDING_FAILED'
        && error.details.causeCode === 'MODEL_SWITCH_FORBIDDEN'
        && JSON.stringify(error).includes('plain-switch-secret-value') === false,
    )
    assert.equal(binding.bindingMode, 'switched')
  }
})

dshTest('O1/O2 Claude restore ignores uncommitted/failed selection, uses Binding when DSH default config is unavailable, and retries only in-process', async () => {
  const { host, sdk, dock, manager, modelState } = await setupHost()
  let handle
  let resumed
  let resumed2
  try {
    const sessionId = 'sess-claude-recovery-o1'
    handle = await createSession(host, dock, sessionId)
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'other-model' })
    await handle.dispose()
    handle = undefined

    // Uncommitted selection must not be retried by a fresh runtime.
    resumed = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.deepEqual(resumed.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
    assert.equal(resumed.runtime.snapshot().ignoredPendingSelection, true)
    await runTurn(resumed, host, 'after uncommitted select')
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.model, 'ping')
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')
    assert.equal((await manager.getModelBinding(sessionId)).bindingMode, 'resumed')

    // A failed switch in the same process stays live so the next turn retries.
    resumed.agent.model.select({ provider: 'm1-ping', model: 'other-model', reasoningEffort: 'ultra' })
    await runTurn(resumed, host, 'switch makes the turn fail')
    assert.equal(sdk.calls.length, 1, 'failed switch must not query the SDK')
    assert.equal(eventsOf(resumed.agent, 'turn/end').at(-1).data.reason.kind, 'error')
    assert.match(host.agentErrors.at(-1).message, /not compatible|reasoning/i)
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')
    assert.equal(resumed.link.extra.modelBinding.modelId, 'ping')
    // The live controller still reports the in-process selection.
    assert.deepEqual(resumed.agent.model.current(), { provider: 'm1-ping', model: 'other-model', reasoningEffort: 'ultra' })
    await resumed.dispose()
    resumed = undefined

    // A fresh process ignores the failed selection and resumes the old binding.
    resumed2 = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.deepEqual(resumed2.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
    assert.equal(resumed2.runtime.snapshot().ignoredPendingSelection, true)
    await runTurn(resumed2, host, 'fresh process resumes bound model')
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.model, 'ping')
    const end = eventsOf(resumed2.agent, 'turn/end').at(-1)
    assert.equal(end.data.reason.kind, 'completed')
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')

    // In the new process a brand-new select() is required and commits on the next turn.
    resumed2.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    assert.deepEqual(eventsOf(resumed2.agent, 'model/selection').map((event) => event.data), [
      { provider: 'm1-ping', model: 'other-model' },
      { provider: 'm1-ping', model: 'other-model', reasoningEffort: 'ultra' },
      { provider: 'm1-ping', model: 'other-model' },
    ])
    await runTurn(resumed2, host, 'new process explicit select')
    assert.equal(sdk.calls.length, 3)
    assert.equal(sdk.calls[2].options.model, 'other-model')
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'other-model')
    assert.equal((await manager.getModelBinding(sessionId)).bindingMode, 'switched')
    assert.deepEqual(resumed2.agent.model.current(), { provider: 'm1-ping', model: 'other-model' })
  } finally {
    await resumed2?.dispose?.().catch(() => {})
    await resumed?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('O2 Claude Binding-first resume survives unavailable/changed DSH default, refreshes rotated secretRef only, and fails closed on missing credential', async () => {
  const { host, sdk, dock, manager, modelState } = await setupHost()
  let handle
  let resumed
  try {
    const sessionId = 'sess-claude-binding-first'
    handle = await createSession(host, dock, sessionId)
    await runTurn(handle, host, 'baseline')
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.model, 'ping')
    const originalBinding = await manager.getModelBinding(sessionId)
    await handle.dispose()
    handle = undefined

    // DSH default now points at a different model; resume keeps the bound model.
    modelState.selection = { provider: 'm1-ping', model: 'other-model' }
    resumed = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.deepEqual(resumed.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
    await runTurn(resumed, host, 'default changed')
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.model, 'ping')
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')
    await resumed.dispose()
    resumed = undefined

    // Current DSH config is entirely unresolvable: resume still succeeds and the turn runs.
    const originalResolveCurrent = manager.resolver.resolveCurrent.bind(manager.resolver)
    manager.resolver.resolveCurrent = async () => {
      throw new RuntimeManagementError('MODEL_CONFIG_UNAVAILABLE', 'simulated current DSH config unavailable')
    }
    try {
      const resolution = await manager.resolveModelForSession({ sessionId, runtimeId: 'claude-code', driverId: 'claude', mode: 'resume' })
      assert.equal(resolution.credentialRefresh, 'unavailable')
      assert.equal(resolution.binding.model.modelId, 'ping')
      resumed = await dock.resume(host.ctx, { resumeSessionId: sessionId })
      assert.deepEqual(resumed.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
      await runTurn(resumed, host, 'default config unavailable')
      assert.equal(sdk.calls.length, 3)
      assert.equal(sdk.calls[2].options.model, 'ping')
      assert.equal(eventsOf(resumed.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    } finally {
      manager.resolver.resolveCurrent = originalResolveCurrent
    }
    await resumed.dispose()
    resumed = undefined

    // Rotated DSH credential alias with the same model identity refreshes only the ref.
    modelState.selection = { provider: 'm1-ping', model: 'ping' }
    modelState.secretRef = 'M4_CLAUDE_TEST_KEY_2'
    const beforeRefresh = await manager.getModelBinding(sessionId)
    assert.equal(beforeRefresh.model.credentials.secretRef, CLAUDE_TEST_MODEL_SECRET_REF)
    const resolution = await manager.resolveModelForSession({ sessionId, runtimeId: 'claude-code', driverId: 'claude', mode: 'resume' })
    assert.equal(resolution.credentialRefresh, 'refreshed')
    assert.equal(resolution.credentialRefreshed, true)
    assert.equal(resolution.binding.model.credentials.secretRef, 'M4_CLAUDE_TEST_KEY_2')
    assert.equal(resolution.binding.model.endpoint, beforeRefresh.model.endpoint)
    assert.equal(resolution.binding.model.parameters.maxTokens, beforeRefresh.model.parameters.maxTokens)
    resumed = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.equal((await manager.getModelBinding(sessionId)).model.credentials.secretRef, 'M4_CLAUDE_TEST_KEY_2')
    await runTurn(resumed, host, 'rotated credential ref')
    assert.equal(sdk.calls.length, 4)
    assert.equal(sdk.calls[3].options.env.ANTHROPIC_AUTH_TOKEN, CLAUDE_TEST_MODEL_SECRET)
    await resumed.dispose()
    resumed = undefined

    // Missing bound credential still fails closed at resume and starts no query.
    modelState.configured = false
    await assert.rejects(
      () => dock.resume(host.ctx, { resumeSessionId: sessionId }),
      (error) => error?.code === 'DRIVER_RESUME_FAILED' && /not compatible|credential/i.test(error.message),
    )
    assert.equal(host.ctx.agents.get(sessionId), undefined)
    assert.equal(sdk.calls.length, 4)
    assert.equal((await manager.getModelBinding(sessionId)).model.credentials.secretRef, 'M4_CLAUDE_TEST_KEY_2')
  } finally {
    await resumed?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('O4 Claude switch failure injection keeps old binding/runtime and retries in-process for preview, credential, SDK prepare and commit failures', async () => {
  const { host, sdk, dock, manager } = await setupHost()
  let handle
  try {
    const sessionId = 'sess-claude-switch-failures'
    handle = await createSession(host, dock, sessionId)
    await runTurn(handle, host, 'baseline')
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.model, 'ping')
    const initialBinding = await manager.getModelBinding(sessionId)
    const bindingRevision = async () => (await manager.getModelBinding(sessionId)).updatedAt
    const originalResolveCurrent = manager.resolver.resolveCurrent.bind(manager.resolver)
    const originalResolveSecret = manager.resolver.resolveSecret.bind(manager.resolver)
    const originalSwitch = manager.switchSessionModel.bind(manager)
    const originalBuildSdkConfig = manager.adapters.buildSdkConfig.bind(manager.adapters)

    // 1) Preview/config resolution failure.
    manager.resolver.resolveCurrent = async (selection, ...rest) => {
      if (selection?.model === 'other-model') throw new RuntimeManagementError('MODEL_CONFIG_UNAVAILABLE', 'simulated switch config failure')
      return originalResolveCurrent(selection, ...rest)
    }
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    const beforeFail = await bindingRevision()
    await runTurn(handle, host, 'preview failure')
    assert.equal(sdk.calls.length, 1)
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'error')
    assert.match(host.agentErrors.at(-1).message, /switch preflight failed.*could not resolve DSH model config/i)
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')
    assert.equal(await bindingRevision(), beforeFail)
    assert.equal(handle.link.extra.modelBinding.modelId, 'ping')
    assert.equal(handle.runtime.snapshot().modelBinding.modelId, 'ping')
    manager.resolver.resolveCurrent = originalResolveCurrent
    // Same live selection retries on the next turn without a new select().
    await runTurn(handle, host, 'preview retry')
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.model, 'other-model')
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'other-model')
    assert.equal(handle.link.extra.modelBinding.modelId, 'other-model')

    // 2) Credential resolution failure when switching back to the original model.
    handle.agent.model.select({ provider: 'm1-ping', model: 'ping' })
    manager.resolver.resolveSecret = async (ref) => undefined
    const beforeCredFail = await bindingRevision()
    await runTurn(handle, host, 'credential failure')
    assert.equal(sdk.calls.length, 2)
    assert.match(host.agentErrors.at(-1).message, /credential is not configured/i)
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'other-model')
    assert.equal(await bindingRevision(), beforeCredFail)
    assert.deepEqual(handle.runtime.snapshot().modelBinding, handle.link.extra.modelBinding)
    manager.resolver.resolveSecret = originalResolveSecret
    await runTurn(handle, host, 'credential retry')
    assert.equal(sdk.calls.length, 3)
    assert.equal(sdk.calls[2].options.model, 'ping')
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')

    // 3) Target SDK launch preparation failure (after preview/credential, before commit).
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    manager.adapters.buildSdkConfig = (runtimeIdArg, config, ...rest) => {
      if (config?.modelId === 'other-model') throw new RuntimeManagementError('MODEL_INCOMPATIBLE', 'simulated SDK mapping failure')
      return originalBuildSdkConfig(runtimeIdArg, config, ...rest)
    }
    const beforePrepareFail = await bindingRevision()
    await runTurn(handle, host, 'SDK prepare failure')
    assert.equal(sdk.calls.length, 3)
    assert.match(host.agentErrors.at(-1).message, /simulated SDK mapping failure/i)
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'ping')
    assert.equal(await bindingRevision(), beforePrepareFail)
    assert.equal(handle.link.extra.modelBinding.modelId, 'ping')
    manager.adapters.buildSdkConfig = originalBuildSdkConfig
    await runTurn(handle, host, 'SDK prepare retry')
    assert.equal(sdk.calls.length, 4)
    assert.equal(sdk.calls[3].options.model, 'other-model')
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'other-model')

    // 4) Commit failure after a successful launch build; Launch is rebuilt on retry.
    handle.agent.model.select({ provider: 'm1-ping', model: 'ping' })
    manager.switchSessionModel = async () => {
      throw new RuntimeManagementError('MODEL_BINDING_COMMIT_FAILED', 'simulated commit failure')
    }
    const beforeCommitFail = await bindingRevision()
    await runTurn(handle, host, 'commit failure')
    assert.equal(sdk.calls.length, 4)
    assert.match(host.agentErrors.at(-1).message, /could not be switched.*simulated commit failure/i)
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'other-model')
    assert.equal(await bindingRevision(), beforeCommitFail)
    assert.equal(handle.link.extra.modelBinding.modelId, 'other-model')
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
    manager.switchSessionModel = originalSwitch
    await runTurn(handle, host, 'commit retry')
    assert.equal(sdk.calls.length, 5)
    assert.equal(sdk.calls[4].options.model, 'ping')
    const finalBinding = await manager.getModelBinding(sessionId)
    assert.equal(finalBinding.model.modelId, 'ping')
    assert.equal(finalBinding.bindingMode, 'switched')
    assert.equal(finalBinding.createdAt, initialBinding.createdAt)
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('O7 Claude explicit refresh updates endpoint/parameters on the next turn while default resume stays frozen', async () => {
  const { host, sdk, dock, manager, modelState } = await setupHost()
  let handle
  try {
    const sessionId = 'sess-claude-refresh'
    const originalEndpoint = modelState.endpoint
    handle = await createSession(host, dock, sessionId)
    await runTurn(handle, host, 'before refresh')
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.env.ANTHROPIC_BASE_URL, originalEndpoint)
    assert.equal(sdk.calls[0].options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '8192')
    const originalBinding = await manager.getModelBinding(sessionId)
    assert.equal(originalBinding.bindingMode, 'created')

    // DSH config changes; default turn/resume keeps the frozen binding.
    const newEndpoint = 'https://refresh.example.test/anthropic'
    modelState.endpoint = newEndpoint
    modelState.maxTokens = 2048
    modelState.settingsRevision += 1
    const frozenBeforeRefresh = await manager.getModelBinding(sessionId)
    await runTurn(handle, host, 'before explicit refresh')
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.env.ANTHROPIC_BASE_URL, originalEndpoint)
    assert.equal(sdk.calls[1].options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '8192')
    assert.deepEqual(await manager.getModelBinding(sessionId), frozenBeforeRefresh, 'a normal turn must not rewrite the binding')

    // Cross-model refresh is rejected and leaves the binding untouched.
    await assert.rejects(
      () => manager.refreshSessionModelBinding({ sessionId, runtimeId: 'claude-code', driverId: 'claude', selection: { provider: 'm1-ping', model: 'other-model' } }),
      (error) => error.code === 'MODEL_SWITCH_FORBIDDEN' && /explicit model switch/i.test(error.message),
    )
    assert.deepEqual(await manager.getModelBinding(sessionId), frozenBeforeRefresh)

    const refreshed = await manager.refreshSessionModelBinding({ sessionId, runtimeId: 'claude-code', driverId: 'claude' })
    assert.equal(refreshed.refreshReason, 'explicit-config-refresh')
    assert.equal(refreshed.binding.bindingMode, 'switched')
    assert.equal(refreshed.binding.refreshReason, 'explicit-config-refresh')
    assert.equal(refreshed.binding.createdAt, originalBinding.createdAt)
    assert.equal(refreshed.binding.model.endpoint, newEndpoint)
    assert.equal(refreshed.binding.model.parameters.maxTokens, 2048)
    assert.notEqual(refreshed.binding.model.source.revision, originalBinding.model.source.revision)

    // Next turn applies the refreshed snapshot without restarting the runtime.
    await runTurn(handle, host, 'after refresh')
    assert.equal(sdk.calls.length, 3)
    assert.equal(sdk.calls[2].options.model, 'ping')
    assert.equal(sdk.calls[2].options.env.ANTHROPIC_BASE_URL, newEndpoint)
    assert.equal(sdk.calls[2].options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '2048')
    assert.equal(handle.runtime.snapshot().modelBinding.revision, refreshed.binding.model.source.revision)
    assert.equal(handle.link.extra.modelBinding.revision, refreshed.binding.model.source.revision)
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
    const afterTurn = await manager.getModelBinding(sessionId)
    assert.equal(afterTurn.refreshReason, 'explicit-config-refresh', 'normal turn must not overwrite the refresh binding record')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
