import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } = await import('../../test-support/opencode.mjs')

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

dshTest('real OpenCode Core runs as a subagent_core target for a native parent', async () => {
  const mock = await createMockLlm()
  const host = await createTestHost()
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-opencode-target-'))
    host.ctx.llm.registerConfigurableProviders([
      { provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mock.url },
    ])
    host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'm1-ping', model: 'ping' }) })
    host.ctx.provide('settings', { describe: () => [{ ns: 'llm-m1-test', revision: 1, value: { apiKeyEnv: 'M1_DSH_KEY' } }] })
    host.ctx.provide('credentials', {
      describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
      resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
    })
    host.ctx.provide('workingDirectory', {
      async ensure() { return host.root },
      get() { return host.root },
    })
    const { default: SubagentRuntime } = await import('@deepseek-ai/dsh-subagent')
    await host.ctx.plugin(SubagentRuntime, { maxDepth: 1, maxActiveSubagents: 8 })
    const mounted = await host.mountPlugin({
      openCode: {
        driverId: 'opencode',
        subagent: {
          enabled: true,
          provider: 'core.opencode',
          description: 'OpenCode implementation core.',
          whenToUse: ['embedded SDK implementation'],
          avoidWhen: ['direct review only'],
          allowedParentCores: ['native'],
        },
      },
      management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
    })
    assert.equal(mounted.error, undefined, String(mounted.error?.stack ?? mounted.error))
    const manager = host.ctx.get('agentRuntimeManagement')
    manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
    const detail = await manager.detectRuntime('opencode')
    assert.equal(detail.version, '2.6.7')
    const subagents = host.ctx.subagents
    assert.equal(await waitFor(() => subagents.getProvider('core.opencode') !== undefined), true)
    const tool = host.ctx.tools.get('subagent_core')
    assert.ok(tool)
    assert.match(tool.description, /Recommended when: embedded SDK implementation/)
    assert.match(tool.description, /Avoid when: direct review only/)

    const parent = await host.ctx.agents.create({
      sessionId: 'parent-native-opencode-target',
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    const agentsBefore = new Set(host.agentEvents.map((event) => event.id))
    const ended = new Promise((resolve) => host.ctx.on('subagent/end', (info) => resolve(info)))
    const activation = await tool.execute({
      description: 'opencode target delegation',
      prompt: 'Delegate this to OpenCode',
      core: 'opencode',
    }, {
      agent: parent.agent,
      signal: new AbortController().signal,
    })
    assert.equal(activation.kind, 'activation')
    const end = await Promise.race([
      ended,
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve('timeout'), 20000)
        timer.unref?.()
      }),
    ])
    assert.notEqual(end, 'timeout')
    assert.equal(end.provider, 'core.opencode')
    assert.equal(end.parentSessionId, 'parent-native-opencode-target')
    assert.equal(end.stopReason, 'completed')
    assert.deepEqual(end.lastAssistantMessage, [{ type: 'text', text: 'M3B1_DSH_OK' }])
    assert.equal(mock.requests.some((request) => request.promptSnippet.includes('Delegate this to OpenCode')), true)
    assert.equal(host.llmCalls.length, 0, 'official DSH AgentLoop must stay idle')
    const childIds = host.agentEvents
      .filter((event) => event.type === 'agent/created' && !agentsBefore.has(event.id))
      .map((event) => event.id)
    assert.equal(childIds.length, 1)
    assert.equal(await waitFor(() => host.ctx.agents.get(childIds[0]) === undefined), true)
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await mock.close()
    await host.dispose()
  }
})
