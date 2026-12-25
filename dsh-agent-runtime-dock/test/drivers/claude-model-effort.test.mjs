import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()

const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const { claudeModelAdapter } = await import('../../src/management/model-adapters.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)

async function setupHost(modelOptions = {}) {
  const host = await createTestHost()
  const modelState = await installClaudeTestModelServices(host, modelOptions)
  const sdk = createFakeClaudeSdk()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-l22-p3-'))
  const mounted = await host.mountPlugin({
    claude: { sdk },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  return { host, root, sdk, modelState, dock: host.ctx.get('agentRuntimeDock'), manager: host.ctx.get('agentRuntimeManagement') }
}

async function createSession(host, dock, id, agentOptions) {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({ sessionId: id, meta: { cwd: host.root }, agentOptions })
}

test('P3 adapter effort mapping: supported efforts map to SDK effort, off maps to thinking.disabled, unknown fails closed', () => {
  const base = {
    providerId: 'm1-ping',
    modelId: 'ping',
    endpoint: 'https://api.deepseek.com/anthropic',
    credentials: { source: 'dsh', secretRef: 'M4_CLAUDE_TEST_KEY', configured: true },
    parameters: {},
    source: { configId: 'llm-m1-test:$', revision: 'r-test' },
  }
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    const config = { ...base, parameters: { reasoningEffort: effort } }
    const compat = claudeModelAdapter.checkCompatibility(config)
    assert.equal(compat.compatible, true, effort)
    const sdk = claudeModelAdapter.buildSdkConfig(config, { secretValue: 'x' })
    assert.equal(sdk.effort, effort)
    assert.equal(sdk.thinking, undefined)
    assert.equal(sdk.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, undefined)
    const launch = claudeModelAdapter.buildLaunchConfig(config, { secretValue: 'x' })
    assert.deepEqual(launch.args, ['--model', 'ping', '--effort', effort])
  }
  const offConfig = { ...base, parameters: { reasoningEffort: 'off' } }
  assert.equal(claudeModelAdapter.checkCompatibility(offConfig).compatible, true)
  const offSdk = claudeModelAdapter.buildSdkConfig(offConfig, { secretValue: 'x' })
  assert.equal(offSdk.effort, undefined)
  assert.deepEqual(offSdk.thinking, { type: 'disabled' })
  assert.deepEqual(claudeModelAdapter.buildLaunchConfig(offConfig, { secretValue: 'x' }).args, ['--model', 'ping', '--thinking=disabled'])

  for (const effort of ['ultra', '', 'HIGH', 123]) {
    const config = { ...base, parameters: { reasoningEffort: effort } }
    const compat = claudeModelAdapter.checkCompatibility(config)
    assert.equal(compat.compatible, false, String(effort))
    assert.ok(compat.reasons.some((reason) => reason.code === 'CHECK_REASONING_EFFORT'))
    assert.throws(
      () => claudeModelAdapter.buildSdkConfig(config, { secretValue: 'x' }),
      (error) => error?.code === 'MODEL_INCOMPATIBLE',
    )
  }
})

dshTest('P3 create: bound reasoningEffort maps to SDK effort and binding/link snapshot', async () => {
  const { host, sdk, dock, manager } = await setupHost()
  let handle
  try {
    handle = await createSession(host, dock, 'sess-p3-create', {
      provider: 'm1-ping', model: 'ping', reasoningEffort: 'high',
    })
    const binding = await manager.getModelBinding('sess-p3-create')
    assert.equal(binding.model.parameters.reasoningEffort, 'high')
    assert.equal(handle.link.extra.modelBinding.reasoningEffort, 'high')
    assert.equal(handle.runtime.snapshot().modelBinding.reasoningEffort, 'high')

    handle.agent.followup(host.userMessage('P3 high effort'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.model, 'ping')
    assert.equal(sdk.calls[0].options.effort, 'high')
    assert.equal(sdk.calls[0].options.thinking, undefined)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('P3 switch: effort-only changes and off/disabled map on the next turn without changing model', async () => {
  const { host, sdk, dock, manager } = await setupHost()
  let handle
  try {
    handle = await createSession(host, dock, 'sess-p3-switch', { provider: 'm1-ping', model: 'ping' })
    handle.agent.model.select({ provider: 'm1-ping', model: 'ping', reasoningEffort: 'off' })
    handle.agent.followup(host.userMessage('P3 off'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.model, 'ping')
    assert.equal(sdk.calls[0].options.effort, undefined)
    assert.deepEqual(sdk.calls[0].options.thinking, { type: 'disabled' })
    let binding = await manager.getModelBinding('sess-p3-switch')
    assert.equal(binding.model.modelId, 'ping')
    assert.equal(binding.model.parameters.reasoningEffort, 'off')
    assert.equal(binding.bindingMode, 'switched')

    handle.agent.model.select({ provider: 'm1-ping', model: 'ping', reasoningEffort: 'low' })
    handle.agent.followup(host.userMessage('P3 low'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.effort, 'low')
    assert.equal(sdk.calls[1].options.thinking, undefined)
    binding = await manager.getModelBinding('sess-p3-switch')
    assert.equal(binding.model.parameters.reasoningEffort, 'low')
    assert.equal(handle.link.extra.modelBinding.reasoningEffort, 'low')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('P3 invalid effort selection: turn fails before SDK query, old binding stays intact, compatible selection recovers', async () => {
  const { host, sdk, dock, manager } = await setupHost()
  let handle
  try {
    handle = await createSession(host, dock, 'sess-p3-invalid', { provider: 'm1-ping', model: 'ping', reasoningEffort: 'high' })
    handle.agent.model.select({ provider: 'm1-ping', model: 'ping', reasoningEffort: 'ultra' })
    handle.agent.followup(host.userMessage('P3 invalid effort'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 0)
    const binding = await manager.getModelBinding('sess-p3-invalid')
    assert.equal(binding.model.parameters.reasoningEffort, 'high')
    assert.equal(handle.runtime.snapshot().modelBinding.reasoningEffort, 'high')

    handle.agent.model.select({ provider: 'm1-ping', model: 'ping', reasoningEffort: 'max' })
    handle.agent.followup(host.userMessage('P3 max effort'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.effort, 'max')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
