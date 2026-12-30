import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } = await import('../../test-support/opencode.mjs')
const dshTools = hasDshPackages() ? await import('@deepseek-ai/dsh-tools') : undefined
const { normalizeSubagentProfile } = await import('../../src/subagent/profile.mjs')
const { attachSubagentCoreSelection } = await import('../../src/subagent/registration.mjs')

const available = hasDshPackages() && hasOpenCode()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 not available' }, fn)

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return predicate()
}

async function setup() {
  const mock = await createMockLlm()
  const host = await createTestHost()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-opencode-parent-'))
  host.ctx.llm.registerConfigurableProviders([
    { provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mock.url },
  ])
  host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'm1-ping', model: 'ping' }) })
  host.ctx.provide('settings', { describe: () => [{ ns: 'llm-m1-test', revision: 1, value: { apiKeyEnv: 'M1_DSH_KEY' } }] })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
    resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
  })
  const mounted = await host.mountPlugin({
    openCode: { driverId: 'opencode' },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined, String(mounted.error?.stack ?? mounted.error))
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  const detail = await manager.detectRuntime('opencode')
  assert.equal(detail.version, '2.6.7')
  host.ctx.provide('workingDirectory', {
    async ensure() { return host.root },
    get() { return host.root },
  })
  const { default: SubagentRuntime } = await import('@deepseek-ai/dsh-subagent')
  await host.ctx.plugin(SubagentRuntime, { maxDepth: 1, maxActiveSubagents: 8 })
  const dock = host.ctx.get('agentRuntimeDock')
  const resolveParentCore = (parent) => {
    const id = parent?.id ?? parent?.session?.id
    if (typeof id === 'string' && id.length > 0) {
      const binding = dock.getBinding(id)
      if (typeof binding === 'string' && binding.length > 0) return binding === 'native' ? 'native' : binding
    }
    if (typeof parent?.driverId === 'string' && parent.driverId.length > 0) {
      return parent.driverId === 'native' ? 'native' : parent.driverId
    }
    return undefined
  }
  return { host, dock, resolveParentCore, mock }
}

function registerGenericProvider(host, resolveParentCore, { allowedParentCores, resultText = 'OPENCODE_PARENT_SUBAGENT_OK' } = {}) {
  const profile = normalizeSubagentProfile({
    enabled: true,
    provider: 'core.generic.child',
    description: 'Generic child core.',
    allowedParentCores,
  }, { id: 'core.generic.child', displayName: 'Generic Child' })
  const runs = []
  const adapter = {
    async run({ request }) {
      runs.push(request)
      return {
        id: 'generic-opencode-parent-run',
        result: Promise.resolve({ output: [{ type: 'text', text: resultText }], stopReason: 'completed' }),
        dispose: async () => {},
      }
    },
  }
  const report = attachSubagentCoreSelection({
    entries: [{ coreId: profile.coreId, profile, adapter }],
    subagents: host.ctx.subagents,
    tools: host.ctx.tools,
    defineTool: dshTools.defineTool,
    resolveParentCore,
    toolName: 'subagent_core',
    effectFor: (callback) => callback(),
  })
  assert.deepEqual(report.providers, ['core.generic.child'])
  assert.equal(report.selector, true)
  return { runs, resultText }
}

async function createOpenCodeParent(host, dock, sessionId) {
  dock.selectDriver(sessionId, 'opencode')
  const handle = await host.ctx.agents.create({
    sessionId,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model: 'ping' },
  })
  assert.equal(handle.driverId, 'opencode')
  assert.equal(dock.getBinding(sessionId), 'opencode')
  return handle
}

dshTest('real OpenCode parent Core resolves through dock binding and can select a subagent Core', async () => {
  const { host, dock, resolveParentCore, mock } = await setup()
  try {
    const { runs, resultText } = registerGenericProvider(host, resolveParentCore, {
      allowedParentCores: ['opencode'],
    })
    const parent = await createOpenCodeParent(host, dock, 'parent-opencode-subagent')
    const tool = host.ctx.tools.get('subagent_core')
    assert.ok(tool)
    const ended = new Promise((resolve) => host.ctx.on('subagent/end', (info) => resolve(info)))
    const result = await tool.execute({
      description: 'opencode parent delegation',
      prompt: 'delegate from opencode',
      core: 'core.generic.child',
    }, {
      agent: parent.agent,
      signal: new AbortController().signal,
    })
    assert.equal(result.kind, 'activation')
    const end = await Promise.race([
      ended,
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve('timeout'), 10000)
        timer.unref?.()
      }),
    ])
    assert.notEqual(end, 'timeout')
    assert.equal(end.provider, 'core.generic.child')
    assert.equal(end.parentSessionId, 'parent-opencode-subagent')
    assert.equal(end.stopReason, 'completed')
    assert.deepEqual(end.lastAssistantMessage, [{ type: 'text', text: resultText }])
    assert.equal(runs.length, 1)
    assert.equal(runs[0].cwd, host.root)
    assert.equal(host.llmCalls.length, 0, 'official DSH AgentLoop must stay idle')
  } finally {
    await mock.close()
    await host.dispose()
  }
})

dshTest('real OpenCode parent Core is denied when not in allowedParentCores', async () => {
  const { host, dock, resolveParentCore, mock } = await setup()
  try {
    const { runs } = registerGenericProvider(host, resolveParentCore, {
      allowedParentCores: ['claude'],
    })
    const parent = await createOpenCodeParent(host, dock, 'parent-opencode-denied')
    const tool = host.ctx.tools.get('subagent_core')
    await assert.rejects(() => tool.execute({
      description: 'denied delegation',
      prompt: 'should not run',
      core: 'core.generic.child',
    }, {
      agent: parent.agent,
      signal: new AbortController().signal,
    }), (error) => {
      assert.equal(error.code, 'SUBAGENT_NOT_ALLOWED')
      return true
    })
    assert.equal(runs.length, 0)
    assert.equal(await waitFor(() => runs.length === 0), true)
  } finally {
    await mock.close()
    await host.dispose()
  }
})
