import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeAcpCoreConfig, normalizeSubagentProfile } from '../../src/drivers/acp/profile.mjs'
import { AcpCoreManager } from '../../src/drivers/acp/manager.mjs'
import { createCoreSubagentProvider, mapManagerResult } from '../../src/subagent/provider.mjs'
import { createCoreSelectorTool, selectorProfiles } from '../../src/subagent/selector.mjs'

const FAKE_AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../test-support/fake-acp-agent.mjs')

function core(overrides = {}) {
  return normalizeAcpCoreConfig({
    id: 'acp.test',
    command: process.execPath,
    args: [FAKE_AGENT],
    subagent: {
      enabled: true,
      provider: 'core.acp.test',
      description: 'Review and analysis.',
      allowedParentCores: ['claude-sdk'],
      ...(overrides.subagent ?? {}),
    },
    ...overrides,
  })
}

test('subagent profile normalizes defaults and rejects invalid permission modes', () => {
  const profile = normalizeSubagentProfile({ enabled: true, description: 'Review.' }, { id: 'acp.test', displayName: 'Test' })
  assert.equal(profile.enabled, true)
  assert.equal(profile.provider, 'core.acp.test')
  assert.equal(profile.permission, 'inherit')
  assert.deepEqual(profile.allowedParentCores, ['native'])
  assert.equal(profile.selectorVisible, true)
  assert.equal(normalizeSubagentProfile({ enabled: true, model: 'fast-model' }, { id: 'acp.test' }).model, 'fast-model')
  assert.throws(() => normalizeSubagentProfile({ enabled: true, permission: 'always' }, { id: 'acp.test' }), /permission/)
  assert.equal(normalizeSubagentProfile(false, { id: 'acp.test' }).enabled, false)
})

test('CoreSubagentProvider exposes official one-shot capabilities and returns an official-shaped result', async () => {
  const descriptor = core()
  const manager = new AcpCoreManager(descriptor)
  const provider = createCoreSubagentProvider({
    profile: descriptor.subagent,
    manager,
    dshCtx: undefined,
    resolveParentCore: () => 'claude-sdk',
  })
  try {
    assert.equal(provider.name, 'core.acp.test')
    assert.equal(provider.inheritsParentContext, false)
    assert.equal(provider.continuable, undefined)
    assert.deepEqual(provider.capabilities, {
      agentOptions: false,
      agentPreset: false,
      depthLimit: false,
    })
    const run = await provider.start({
      prompt: [{ type: 'text', text: 'tool please' }],
      cwd: process.cwd(),
      signal: new AbortController().signal,
      parent: { id: 'parent-session' },
    })
    assert.match(run.id, /^acp-subagent-/)
    const result = await run.result
    assert.equal(result.stopReason, 'completed')
    assert.deepEqual(result.output, [{ type: 'text', text: 'Hello world' }])
    await run.dispose()
  } finally {
    await manager.dispose()
  }
})

test('CoreSubagentProvider enforces the parent Core allowlist before starting a process', async () => {
  const descriptor = core()
  const manager = new AcpCoreManager(descriptor)
  const provider = createCoreSubagentProvider({
    profile: descriptor.subagent,
    manager,
    resolveParentCore: () => 'opencode-sdk',
  })
  try {
    await assert.rejects(
      () => provider.start({
        prompt: [{ type: 'text', text: 'hello' }],
        cwd: process.cwd(),
        signal: new AbortController().signal,
        parent: { id: 'parent-session' },
      }),
      (error) => {
        assert.equal(error.code, 'ACP_SUBAGENT_NOT_ALLOWED')
        return true
      },
    )
    assert.equal(manager.connection, undefined, 'denied parent must not spawn the ACP process')
  } finally {
    await manager.dispose()
  }
})

test('provider maps manager stop reasons to the official subagent vocabulary', () => {
  assert.equal(mapManagerResult({ output: [], stopReason: 'completed' }).stopReason, 'completed')
  assert.equal(mapManagerResult({ output: [], stopReason: 'max-tokens' }).stopReason, 'max-tokens')
  assert.equal(mapManagerResult({ output: [], stopReason: 'aborted' }).stopReason, 'aborted')
  assert.equal(mapManagerResult({ output: [], stopReason: 'refusal' }).stopReason, 'refusal')
  assert.equal(mapManagerResult({ output: [], stopReason: 'blocked', diagnostic: 'limit' }).stopReason, 'error')
  assert.equal(mapManagerResult({ output: [], stopReason: 'blocked', diagnostic: 'limit' }).diagnostic, 'limit')
})

test('selector tool calls official startActivation with the chosen provider and never adds its own lifecycle', async () => {
  const descriptor = core()
  const calls = []
  const subagents = {
    getProvider(name) { return name === descriptor.subagent.provider ? { name } : undefined },
    async startActivation(spec) {
      calls.push(spec)
      return { name: 'agent-1' }
    },
  }
  const tool = createCoreSelectorTool({
    profiles: [descriptor.subagent],
    subagents,
    defineTool: (options) => options,
    resolveParentCore: () => 'claude-sdk',
    toolName: 'subagent_core',
  })
  assert.ok(tool)
  assert.equal(tool.name, 'subagent_core')
  assert.equal(tool.parameters.core.enum[0], 'acp.test')
  assert.match(tool.description, /Review and analysis/)
  const controller = new AbortController()
  const result = await tool.execute(
    { description: 'code review', prompt: 'review this', core: 'acp.test' },
    { agent: { id: 'parent-session' }, signal: controller.signal },
  )
  assert.deepEqual(result, { kind: 'activation', name: 'agent-1' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'core.acp.test')
  assert.equal(calls[0].delivery, 'parent')
  assert.deepEqual(calls[0].prompt, [{ type: 'text', text: 'review this' }])
  assert.equal(calls[0].signal, controller.signal)
})

test('selector rejects disallowed parents and hides disabled or unavailable profiles', async () => {
  const descriptor = core()
  const subagents = {
    getProvider(name) { return name === descriptor.subagent.provider ? { name } : undefined },
    async startActivation() { throw new Error('must not start') },
  }
  const tool = createCoreSelectorTool({
    profiles: [descriptor.subagent],
    subagents,
    defineTool: (options) => options,
    resolveParentCore: () => 'opencode-sdk',
    toolName: 'subagent_core',
  })
  await assert.rejects(
    () => tool.execute({ description: 'review', prompt: 'review', core: 'acp.test' }, {
      agent: { id: 'parent' }, signal: new AbortController().signal,
    }),
    (error) => {
      assert.equal(error.code, 'ACP_SUBAGENT_NOT_ALLOWED')
      return true
    },
  )
  const hidden = selectorProfiles([
    { ...descriptor.subagent, enabled: false },
    { ...descriptor.subagent, selectorVisible: false },
    descriptor.subagent,
  ], (name) => name === descriptor.subagent.provider)
  assert.equal(hidden.length, 1)
  assert.equal(hidden[0].coreId, 'acp.test')
})
