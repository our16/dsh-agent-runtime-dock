import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspect } from 'node:util'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()

const { createTestHost } = await import('../../test-support/l1-host.mjs')
const {
  createFakeClaudeSdk,
  installClaudeTestModelServices,
  CLAUDE_TEST_MODEL_SECRET,
  CLAUDE_TEST_MODEL_SECRET_REF,
} = await import('../../test-support/claude.mjs')
const { MODEL_BINDING_RECORD_TYPE, assertModelBinding, buildModelBinding } = await import('../../src/management/model-binding.mjs')
const { SessionModelBindingStore } = await import('../../src/management/session-model-binding-store.mjs')
const { claudeModelAdapter } = await import('../../src/management/model-adapters.mjs')
const { ClaudeSdkClient } = await import('../../src/drivers/claude/sdk-client.mjs')
const {
  assertClaudeModelConfigInputs,
  buildClaudeChildEnv,
  normalizeClaudeSelection,
} = await import('../../src/drivers/claude/model-binding.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)

async function setupHost({ fakeOptions = {}, pluginClaude = {}, modelOptions = {} } = {}) {
  const host = await createTestHost()
  const modelState = await installClaudeTestModelServices(host, modelOptions)
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-l22-p1-'))
  const mounted = await host.mountPlugin({
    claude: { sdk, ...pluginClaude },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  return {
    host,
    root,
    sdk,
    modelState,
    dock: host.ctx.get('agentRuntimeDock'),
    manager: host.ctx.get('agentRuntimeManagement'),
  }
}

async function createSession(host, dock, id, agentOptions = { provider: 'm1-ping', model: 'ping' }) {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions,
  })
}

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}

test('MB00 adapter contract: invalid maxTokens values are rejected by compatibility and SDK mapping', () => {
  const base = {
    providerId: 'm1-ping',
    modelId: 'ping',
    endpoint: 'https://api.deepseek.com/anthropic',
    credentials: { source: 'dsh', secretRef: 'M4_CLAUDE_TEST_KEY', configured: true },
    source: { configId: 'llm-m1-test:$', revision: 'r-test' },
  }
  for (const maxTokens of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '8192']) {
    const compat = claudeModelAdapter.checkCompatibility({ ...base, parameters: { maxTokens } })
    assert.equal(compat.compatible, false, `maxTokens ${String(maxTokens)} must be incompatible`)
    assert.ok(compat.reasons.some((reason) => reason.code === 'CHECK_PARAMETERS'))
    assert.throws(
      () => claudeModelAdapter.buildSdkConfig({ ...base, parameters: { maxTokens } }, { secretValue: 'x' }),
      (error) => error?.code === 'MODEL_INCOMPATIBLE',
    )
  }
  const ok = claudeModelAdapter.buildSdkConfig({ ...base, parameters: { maxTokens: 8192 } }, { secretValue: 'x' })
  assert.equal(ok.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '8192')
})

test('MB00 env builder: preserves process base env (PATH/HOME), adds extra, adapter overrides model/auth keys', () => {
  const env = buildClaudeChildEnv({
    baseEnv: {
      PATH: '/usr/bin',
      HOME: '/home/tester',
      KEEP_ME: 'base',
      ANTHROPIC_BASE_URL: 'https://ambient.invalid',
      ANTHROPIC_AUTH_TOKEN: 'ambient-token',
    },
    extraEnv: { EXTRA_ONLY: 'yes', ANTHROPIC_API_KEY: 'extra-key' },
    adapterEnv: {
      ANTHROPIC_BASE_URL: 'https://dsh.example/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'dsh-token',
      ANTHROPIC_API_KEY: 'dsh-key',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096',
    },
  })
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HOME, '/home/tester')
  assert.equal(env.KEEP_ME, 'base')
  assert.equal(env.EXTRA_ONLY, 'yes')
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://dsh.example/anthropic')
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'dsh-token')
  assert.equal(env.ANTHROPIC_API_KEY, 'dsh-key')
  assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '4096')
})

test('MB00 config conflict validation: driver/queryOptions overrides, reserved env and maxTokens are explicit errors', () => {
  const expectConflict = (input, field) => {
    assert.throws(
      () => assertClaudeModelConfigInputs(input),
      (error) => error?.code === 'CLAUDE_MODEL_BINDING_FAILED'
        && error?.details?.causeCode === 'MODEL_CONFIG_CONFLICT'
        && error?.details?.field === field,
    )
  }
  expectConflict({ driverModel: 'override' }, 'options.model')
  expectConflict({ queryOptions: { model: 'override' } }, 'queryOptions.model')
  expectConflict({ queryOptions: { effort: 'high' } }, 'queryOptions.effort')
  expectConflict({ queryOptions: { thinking: { type: 'disabled' } } }, 'queryOptions.thinking')
  expectConflict({ queryOptions: { env: { ANTHROPIC_BASE_URL: 'https://override.invalid' } } }, 'queryOptions.env.ANTHROPIC_BASE_URL')
  expectConflict({ queryOptions: { env: { ANTHROPIC_AUTH_TOKEN: 'x' } } }, 'queryOptions.env.ANTHROPIC_AUTH_TOKEN')
  expectConflict({ queryOptions: { env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '1' } } }, 'queryOptions.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS')
  expectConflict({ queryOptions: { env: { anthropic_base_url: 'https://lower.invalid' } } }, 'queryOptions.env.anthropic_base_url')
  expectConflict({ queryOptions: { env: { claude_code_max_output_tokens: '1' } } }, 'queryOptions.env.claude_code_max_output_tokens')
  expectConflict({ agentOptions: { provider: 'p', model: 'm', maxTokens: 12 } }, 'agentOptions.maxTokens')

  assert.doesNotThrow(() => assertClaudeModelConfigInputs({
    queryOptions: { maxTurns: 2, tools: [], env: { PATH: '/usr/bin', CUSTOM_FLAG: '1' } },
    agentOptions: { provider: 'p', model: 'm' },
  }))
  assert.throws(
    () => normalizeClaudeSelection({ provider: 'only-provider' }),
    (error) => error?.code === 'CLAUDE_MODEL_BINDING_FAILED' && error?.details?.causeCode === 'MODEL_SELECTION_INVALID',
  )
  assert.equal(normalizeClaudeSelection({ provider: 'p', model: 'm', reasoningEffort: 'high' }).reasoningEffort, 'high')
})

dshTest('MB01 create binds DSH model, maps SDK model/env, flushes versioned binding and keeps secrets out of durable/log data', async () => {
  const markerKey = 'M4_CLAUDE_P1_BASE_ENV'
  process.env[markerKey] = 'keep-me'
  const endpoint = 'https://dsh.example.test/anthropic'
  const { host, sdk, dock, manager } = await setupHost({
    modelOptions: { endpoint, maxTokens: 4096 },
  })
  let handle
  try {
    handle = await createSession(host, dock, 'sess-mb01', {})

    assert.deepEqual(handle.link.extra.modelBinding, {
      providerId: 'm1-ping',
      modelId: 'ping',
      revision: handle.link.extra.modelBinding.revision,
    })
    assert.match(handle.link.extra.modelBinding.revision, /^r[0-9a-f]+$/)
    assert.deepEqual(handle.runtime.snapshot().modelBinding, handle.link.extra.modelBinding)

    const binding = await manager.getModelBinding('sess-mb01')
    assert.equal(binding.version, 1)
    assert.equal(binding.bindingMode, 'created')
    assert.equal(binding.model.providerId, 'm1-ping')
    assert.equal(binding.model.modelId, 'ping')
    assert.equal(binding.model.endpoint, endpoint)
    assert.equal(binding.model.parameters.maxTokens, 4096)
    assert.equal(binding.model.credentials.secretRef, CLAUDE_TEST_MODEL_SECRET_REF)
    assert.throws(
      () => assertModelBinding({ ...binding, version: 999 }),
      (error) => error?.code === 'MODEL_BINDING_MISSING',
    )

    const records = handle.agent.session.snapshotEvents().filter((event) => event.type === MODEL_BINDING_RECORD_TYPE)
    assert.equal(records.length, 1)
    assert.equal(records[0].data.version, 1)
    assert.equal(records[0].data.bindingMode, 'created')
    assert.equal(records[0].data.model.modelId, 'ping')

    handle.agent.followup(host.userMessage('MB01 hello'))
    await handle.agent.whenIdle()
    assert.equal(host.llmCalls.length, 0)
    assert.equal(sdk.calls.length, 1)
    const options = sdk.calls[0].options
    assert.equal(options.model, 'ping')
    assert.equal(options.effort, undefined)
    assert.equal(options.thinking, undefined)
    assert.equal(options.env.ANTHROPIC_BASE_URL, endpoint)
    assert.equal(options.env.ANTHROPIC_AUTH_TOKEN, CLAUDE_TEST_MODEL_SECRET)
    assert.equal(options.env.ANTHROPIC_API_KEY, CLAUDE_TEST_MODEL_SECRET)
    assert.equal(options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '4096')
    assert.equal(options.env[markerKey], 'keep-me')
    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path')
    assert.equal(options.env[pathKey], process.env[pathKey])
    assert.equal(JSON.stringify(handle.link).includes(CLAUDE_TEST_MODEL_SECRET), false)
    assert.equal(JSON.stringify(handle.runtime.snapshot()).includes(CLAUDE_TEST_MODEL_SECRET), false)
    assert.equal(JSON.stringify(handle.agent.session.snapshotEvents()).includes(CLAUDE_TEST_MODEL_SECRET), false)
    assert.equal(JSON.stringify(binding).includes(CLAUDE_TEST_MODEL_SECRET), false)
    assert.equal(JSON.stringify(host.agentErrors).includes(CLAUDE_TEST_MODEL_SECRET), false)
    assert.equal(JSON.stringify(handle.runtime.ctx.sdkClient.stderrLog).includes(CLAUDE_TEST_MODEL_SECRET), false)
  } finally {
    delete process.env[markerKey]
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('MB02 explicit agentOptions selection overrides DSH default for that Session', async () => {
  const { host, sdk, dock, manager } = await setupHost({
    modelOptions: { selection: { provider: 'm1-ping', model: 'default-model' } },
  })
  let handle
  try {
    handle = await createSession(host, dock, 'sess-mb02', { provider: 'm1-ping', model: 'explicit-model' })
    const binding = await manager.getModelBinding('sess-mb02')
    assert.equal(binding.model.modelId, 'explicit-model')
    handle.agent.followup(host.userMessage('MB02 hello'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.model, 'explicit-model')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('MB03 no DSH model config: fail closed, never fall back to SDK default/auth, start no query', async () => {
  const host = await createTestHost()
  const sdk = createFakeClaudeSdk()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-l22-p1-nosvc-'))
  try {
    const mounted = await host.mountPlugin({
      claude: { sdk },
      management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
    })
    assert.equal(mounted.error, undefined)
    const dock = host.ctx.get('agentRuntimeDock')
    const manager = host.ctx.get('agentRuntimeManagement')
    dock.selectDriver('sess-mb03', 'claude')
    await assert.rejects(
      () => host.ctx.agents.create({ sessionId: 'sess-mb03', meta: { cwd: host.root }, agentOptions: {} }),
      (error) => error?.code === 'CLAUDE_MODEL_BINDING_FAILED'
        && error?.details?.causeCode === 'MODEL_CONFIG_UNAVAILABLE',
    )
    assert.equal(sdk.calls.length, 0)
    assert.equal(host.ctx.agents.get('sess-mb03'), undefined)
    assert.equal(dock.getDriver('claude').inspect().activeSessions, 0)
    assert.equal(await manager.getModelBinding('sess-mb03'), undefined)
  } finally {
    await host.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

dshTest('MB04 missing/invalid credential and incompatible endpoint fail closed before SDK or Agent creation', async () => {
  // Configured=false -> adapter compatibility fails on credential.
  {
    const { host, sdk, dock, manager } = await setupHost({ modelOptions: { configured: false } })
    try {
      dock.selectDriver('sess-mb04-nocred', 'claude')
      await assert.rejects(
        () => host.ctx.agents.create({
          sessionId: 'sess-mb04-nocred',
          meta: { cwd: host.root },
          agentOptions: { provider: 'm1-ping', model: 'ping' },
        }),
        (error) => error?.code === 'CLAUDE_MODEL_BINDING_FAILED'
          && error?.details?.causeCode === 'MODEL_INCOMPATIBLE'
          && Array.isArray(error?.details?.reasons)
          && error.details.reasons.includes('CHECK_CREDENTIAL'),
      )
      assert.equal(sdk.calls.length, 0)
      assert.equal(host.ctx.agents.get('sess-mb04-nocred'), undefined)
      assert.equal(await manager.getModelBinding('sess-mb04-nocred'), undefined)
    } finally {
      await host.dispose()
    }
  }

  // Status says configured but resolveSecret returns undefined -> explicit secret error.
  {
    const { host, sdk, dock, manager } = await setupHost({ modelOptions: { resolveSecret: false } })
    try {
      dock.selectDriver('sess-mb04-unresolved', 'claude')
      await assert.rejects(
        () => host.ctx.agents.create({
          sessionId: 'sess-mb04-unresolved',
          meta: { cwd: host.root },
          agentOptions: { provider: 'm1-ping', model: 'ping' },
        }),
        (error) => error?.code === 'CLAUDE_MODEL_BINDING_FAILED'
          && error?.details?.causeCode === 'MODEL_SECRET_UNAVAILABLE',
      )
      assert.equal(sdk.calls.length, 0)
      assert.equal(host.ctx.agents.get('sess-mb04-unresolved'), undefined)
      assert.equal(await manager.getModelBinding('sess-mb04-unresolved'), undefined)
    } finally {
      await host.dispose()
    }
  }

  // Non-Anthropic endpoint -> adapter incompatibility; unsupported effort remains fail-closed.
  {
    const { host, sdk, dock, manager, modelState } = await setupHost({
      modelOptions: { endpoint: 'http://127.0.0.1:11434/v1' },
    })
    try {
      dock.selectDriver('sess-mb04-endpoint', 'claude')
      await assert.rejects(
        () => host.ctx.agents.create({
          sessionId: 'sess-mb04-endpoint',
          meta: { cwd: host.root },
          agentOptions: { provider: 'm1-ping', model: 'ping' },
        }),
        (error) => error?.code === 'CLAUDE_MODEL_BINDING_FAILED'
          && error?.details?.causeCode === 'MODEL_INCOMPATIBLE'
          && error?.details?.reasons?.includes('CHECK_ENDPOINT'),
      )
      assert.equal(sdk.calls.length, 0)
      assert.equal(host.ctx.agents.get('sess-mb04-endpoint'), undefined)
      assert.equal(await manager.getModelBinding('sess-mb04-endpoint'), undefined)

      modelState.endpoint = 'https://dsh.example.test/anthropic'
      dock.selectDriver('sess-mb04-effort', 'claude')
      await assert.rejects(
        () => host.ctx.agents.create({
          sessionId: 'sess-mb04-effort',
          meta: { cwd: host.root },
          agentOptions: { provider: 'm1-ping', model: 'ping', reasoningEffort: 'ultra' },
        }),
        (error) => error?.code === 'CLAUDE_MODEL_BINDING_FAILED'
          && error?.details?.causeCode === 'MODEL_INCOMPATIBLE'
          && error?.details?.reasons?.includes('CHECK_REASONING_EFFORT'),
      )
      assert.equal(sdk.calls.length, 0)
      assert.equal(await manager.getModelBinding('sess-mb04-effort'), undefined)
    } finally {
      await host.dispose()
    }
  }
})

dshTest('MB05 integration conflicts: agentOptions.maxTokens and driver/queryOptions overrides are rejected explicitly', async () => {
  {
    const { host, sdk, dock, manager } = await setupHost()
    try {
      dock.selectDriver('sess-mb05-max-tokens', 'claude')
      await assert.rejects(
        () => host.ctx.agents.create({
          sessionId: 'sess-mb05-max-tokens',
          meta: { cwd: host.root },
          agentOptions: { provider: 'm1-ping', model: 'ping', maxTokens: 128 },
        }),
        (error) => error?.code === 'CLAUDE_MODEL_BINDING_FAILED'
          && error?.details?.causeCode === 'MODEL_CONFIG_CONFLICT'
          && error?.details?.field === 'agentOptions.maxTokens',
      )
      assert.equal(sdk.calls.length, 0)
      assert.equal(host.ctx.agents.get('sess-mb05-max-tokens'), undefined)
      assert.equal(await manager.getModelBinding('sess-mb05-max-tokens'), undefined)
    } finally {
      await host.dispose()
    }
  }

  {
    const { host, sdk, dock, manager } = await setupHost({
      pluginClaude: { queryOptions: { env: { ANTHROPIC_BASE_URL: 'https://override.invalid' } } },
    })
    try {
      dock.selectDriver('sess-mb05-env', 'claude')
      await assert.rejects(
        () => host.ctx.agents.create({
          sessionId: 'sess-mb05-env',
          meta: { cwd: host.root },
          agentOptions: { provider: 'm1-ping', model: 'ping' },
        }),
        (error) => error?.code === 'CLAUDE_MODEL_BINDING_FAILED'
          && error?.details?.causeCode === 'MODEL_CONFIG_CONFLICT'
          && error?.details?.field === 'queryOptions.env.ANTHROPIC_BASE_URL',
      )
      assert.equal(sdk.calls.length, 0)
      assert.equal(await manager.getModelBinding('sess-mb05-env'), undefined)
    } finally {
      await host.dispose()
    }
  }

  {
    const { host, sdk, dock, manager } = await setupHost({
      pluginClaude: { model: 'driver-override' },
    })
    try {
      dock.selectDriver('sess-mb05-driver-model', 'claude')
      await assert.rejects(
        () => host.ctx.agents.create({
          sessionId: 'sess-mb05-driver-model',
          meta: { cwd: host.root },
          agentOptions: { provider: 'm1-ping', model: 'ping' },
        }),
        (error) => error?.code === 'CLAUDE_MODEL_BINDING_FAILED'
          && error?.details?.causeCode === 'MODEL_CONFIG_CONFLICT'
          && error?.details?.field === 'options.model',
      )
      assert.equal(sdk.calls.length, 0)
      assert.equal(await manager.getModelBinding('sess-mb05-driver-model'), undefined)
    } finally {
      await host.dispose()
    }
  }
})

dshTest('MB06 SDK start failure and binding persistence failure clean up resources and pending binding', async () => {
  // SDK start failure after preflight/binding commit must discard pending binding.
  {
    const host = await createTestHost()
    await installClaudeTestModelServices(host)
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-l22-p1-sdkfail-'))
    try {
      const mounted = await host.mountPlugin({
        claude: { sdk: {} },
        management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
      })
      assert.equal(mounted.error, undefined)
      const dock = host.ctx.get('agentRuntimeDock')
      const manager = host.ctx.get('agentRuntimeManagement')
      dock.selectDriver('sess-mb06-sdk', 'claude')
      await assert.rejects(
        () => host.ctx.agents.create({
          sessionId: 'sess-mb06-sdk',
          meta: { cwd: host.root },
          agentOptions: { provider: 'm1-ping', model: 'ping' },
        }),
        (error) => error?.code === 'CLAUDE_SDK_UNAVAILABLE',
      )
      assert.equal(host.ctx.agents.get('sess-mb06-sdk'), undefined)
      assert.equal(dock.getDriver('claude').inspect().activeSessions, 0)
      assert.equal(await manager.getModelBinding('sess-mb06-sdk'), undefined)
    } finally {
      await host.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }

  // Session persistence flush failure must dispose the handle and discard pending binding.
  {
    const { host, sdk, dock, manager } = await setupHost()
    try {
      manager.bindingStore.flush = () => { throw new Error('simulated model binding persistence failure') }
      dock.selectDriver('sess-mb06-flush', 'claude')
      await assert.rejects(
        () => host.ctx.agents.create({
          sessionId: 'sess-mb06-flush',
          meta: { cwd: host.root },
          agentOptions: { provider: 'm1-ping', model: 'ping' },
        }),
        (error) => error?.code === 'CLAUDE_MODEL_BINDING_FAILED'
          && error?.details?.causeCode === 'MODEL_BINDING_PERSIST_FAILED',
      )
      assert.equal(host.ctx.agents.get('sess-mb06-flush'), undefined)
      assert.equal(dock.getDriver('claude').inspect().activeSessions, 0)
      assert.equal(sdk.calls.length, 0)
      assert.equal(await manager.getModelBinding('sess-mb06-flush'), undefined)
    } finally {
      await host.dispose()
    }
  }

  // A false flush result (nothing persisted) must be treated exactly like a failure.
  {
    const { host, sdk, dock, manager } = await setupHost()
    try {
      manager.flushModelBinding = () => false
      dock.selectDriver('sess-mb06-flush-false', 'claude')
      await assert.rejects(
        () => host.ctx.agents.create({
          sessionId: 'sess-mb06-flush-false',
          meta: { cwd: host.root },
          agentOptions: { provider: 'm1-ping', model: 'ping' },
        }),
        (error) => error?.code === 'CLAUDE_MODEL_BINDING_FAILED'
          && error?.details?.causeCode === 'MODEL_BINDING_PERSIST_FAILED',
      )
      assert.equal(host.ctx.agents.get('sess-mb06-flush-false'), undefined)
      assert.equal(dock.getDriver('claude').inspect().activeSessions, 0)
      assert.equal(sdk.calls.length, 0)
      assert.equal(await manager.getModelBinding('sess-mb06-flush-false'), undefined)
    } finally {
      await host.dispose()
    }
  }
})

dshTest('MB07 credential is resolved per turn; a later credential failure fails the turn before SDK query and preserves binding', async () => {
  const { host, sdk, dock, manager, modelState } = await setupHost()
  let handle
  try {
    handle = await createSession(host, dock, 'sess-mb07', { provider: 'm1-ping', model: 'ping' })
    modelState.resolve = false
    handle.agent.followup(host.userMessage('MB07 should fail before query'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 0)
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'error')
    assert.equal(ends[0].data.reason.error.code, 'CLAUDE_MODEL_BINDING_FAILED')
    assert.match(host.agentErrors.at(-1).message, /DSH credential is not configured/)
    assert.equal(await manager.getModelBinding('sess-mb07') !== undefined, true)
    assert.equal(JSON.stringify(handle.agent.session.snapshotEvents()).includes(CLAUDE_TEST_MODEL_SECRET), false)

    modelState.resolve = true
    handle.agent.followup(host.userMessage('MB07 recover'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    assert.equal(JSON.stringify(handle.agent.session.snapshotEvents()).includes(CLAUDE_TEST_MODEL_SECRET), false)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('MB10 flush is idempotent: repeated flush never duplicates the binding plugin record', async () => {
  const { host, dock, manager } = await setupHost()
  let handle
  try {
    handle = await createSession(host, dock, 'sess-mb10', { provider: 'm1-ping', model: 'ping' })
    const count = () => handle.agent.session.snapshotEvents().filter((event) => event.type === MODEL_BINDING_RECORD_TYPE).length
    assert.equal(count(), 1)
    assert.equal(manager.flushModelBinding(handle.agent), true)
    assert.equal(manager.flushModelBinding(handle.agent), true)
    assert.equal(count(), 1)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

test('MB09 binding store write failure keeps pending/memory state unchanged (no memory-ahead-of-persistence)', async () => {
  const makeConfig = (modelId) => ({
    providerId: 'm1-ping',
    modelId,
    endpoint: 'https://dsh.example/anthropic',
    credentials: { source: 'dsh', secretRef: 'M4_CLAUDE_TEST_KEY' },
    parameters: { maxTokens: 4096 },
    source: { configId: 'llm-m1-test:$', revision: 'r-old' },
  })
  const oldBinding = buildModelBinding({
    sessionId: 'sess-mb09', runtimeId: 'claude-code', driverId: 'claude', modelConfig: makeConfig('old-model'), now: 100,
  })
  const newBinding = buildModelBinding({
    sessionId: 'sess-mb09', runtimeId: 'claude-code', driverId: 'claude', modelConfig: makeConfig('new-model'), now: 200,
  })
  let liveAgent
  const store = new SessionModelBindingStore({ ctx: { get: () => undefined }, getAgent: () => liveAgent })
  await store.write(oldBinding)
  liveAgent = {
    id: 'sess-mb09',
    session: {
      snapshotEvents: () => [],
      append() { throw new Error('simulated Session log append failure') },
    },
  }
  await assert.rejects(() => store.write(newBinding))
  const read = await store.read('sess-mb09')
  assert.equal(read.model.modelId, 'old-model', 'failed persistence must not leave the new binding ahead in memory')
  assert.equal(read.model.modelId === 'new-model', false)
  assert.equal(store.discard('sess-mb09'), true)
  assert.equal(await store.read('sess-mb09'), undefined)
})

test('MB08 SDK diagnostic options/stderr/errors redact exact secret values while SDK receives the real child env', async () => {
  const secret = 'plain-unit-secret-42'
  const captured = []
  const stderrChunks = []
  const failingSdk = {
    query(input) {
      captured.push(input)
      input.options.stderr?.(`stderr warning token=${secret}`)
      throw new Error(`start failed with token=${secret}`)
    },
  }
  const client = new ClaudeSdkClient({ sdk: failingSdk, onStderr: (chunk) => stderrChunks.push(chunk) })
  await client.start()
  await assert.rejects(
    () => client.startQuery({
      text: 'hi',
      turn: 1,
      model: 'bound-model',
      env: { ANTHROPIC_AUTH_TOKEN: secret, ANTHROPIC_API_KEY: secret, PATH: '/usr/bin' },
    }),
    (error) => {
      assert.equal(error.code, 'CLAUDE_START_FAILED')
      assert.equal(String(error.message).includes(secret), false)
      assert.equal(String(error.cause?.message ?? '').includes(secret), false)
      assert.equal(inspect(error, { depth: 6 }).includes(secret), false)
      return true
    },
  )
  assert.equal(stderrChunks.length, 1)
  assert.equal(stderrChunks[0].includes(secret), false)
  assert.equal(stderrChunks[0].includes('[REDACTED]'), true)
  assert.equal(client.stderrLog.includes(secret), false)

  const capturedSuccess = []
  const successSdk = {
    query(input) {
      capturedSuccess.push(input)
      return Object.assign((async function* () {})(), {
        close() {},
        async interrupt() { return { still_queued: [] } },
      })
    },
  }
  const client2 = new ClaudeSdkClient({ sdk: successSdk })
  await client2.start()
  const record = await client2.startQuery({
    text: 'hi',
    turn: 2,
    model: 'bound-model-2',
    env: { ANTHROPIC_AUTH_TOKEN: secret, ANTHROPIC_API_KEY: secret, PATH: '/usr/bin' },
  })
  assert.equal(capturedSuccess.length, 1)
  assert.equal(capturedSuccess[0].options.model, 'bound-model-2')
  assert.equal(capturedSuccess[0].options.env.ANTHROPIC_AUTH_TOKEN, secret)
  assert.equal(capturedSuccess[0].options.env.PATH, '/usr/bin')
  assert.equal(record.options.env.ANTHROPIC_AUTH_TOKEN, '[REDACTED]')
  assert.equal(record.options.env.ANTHROPIC_API_KEY, '[REDACTED]')
  assert.equal(JSON.stringify(record.options).includes(secret), false)
  assert.equal(JSON.stringify(record).includes(secret), false)
  await client2.close()
})
