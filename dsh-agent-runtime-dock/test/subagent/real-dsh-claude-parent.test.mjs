import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const dshTools = hasDshPackages() ? await import('@deepseek-ai/dsh-tools') : undefined
const { normalizeSubagentProfile } = await import('../../src/subagent/profile.mjs')
const { attachSubagentCoreSelection } = await import('../../src/subagent/registration.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return predicate()
}

async function setup() {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-claude-parent-'))
  const mounted = await host.mountPlugin({
    claude: { sdk },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined, String(mounted.error?.stack ?? mounted.error))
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
  return { host, dock, root, resolveParentCore }
}

function registerGenericProvider(host, resolveParentCore, { allowedParentCores, resultText = 'CLAUDE_PARENT_SUBAGENT_OK' } = {}) {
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
        id: 'generic-claude-parent-run',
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

async function createClaudeParent(host, dock, sessionId) {
  dock.selectDriver(sessionId, 'claude')
  const handle = await host.ctx.agents.create({
    sessionId,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model: 'ping' },
  })
  assert.equal(handle.driverId, 'claude')
  assert.equal(dock.getBinding(sessionId), 'claude')
  return handle
}

dshTest('real Claude Code parent Core resolves through dock binding and can select a subagent Core', async () => {
  const { host, dock, resolveParentCore } = await setup()
  try {
    const { runs, resultText } = registerGenericProvider(host, resolveParentCore, {
      allowedParentCores: ['claude'],
    })
    const parent = await createClaudeParent(host, dock, 'parent-claude-subagent')
    const tool = host.ctx.tools.get('subagent_core')
    assert.ok(tool)
    const ended = new Promise((resolve) => host.ctx.on('subagent/end', (info) => resolve(info)))
    const result = await tool.execute({
      description: 'claude parent delegation',
      prompt: 'delegate from claude',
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
    assert.equal(end.parentSessionId, 'parent-claude-subagent')
    assert.equal(end.stopReason, 'completed')
    assert.deepEqual(end.lastAssistantMessage, [{ type: 'text', text: resultText }])
    assert.equal(runs.length, 1)
    assert.equal(runs[0].cwd, host.root)
  } finally {
    await host.dispose()
  }
})

dshTest('real Claude Code parent Core is denied when not in allowedParentCores', async () => {
  const { host, dock, resolveParentCore } = await setup()
  try {
    const { runs } = registerGenericProvider(host, resolveParentCore, {
      allowedParentCores: ['native'],
    })
    const parent = await createClaudeParent(host, dock, 'parent-claude-denied')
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
    await host.dispose()
  }
})
