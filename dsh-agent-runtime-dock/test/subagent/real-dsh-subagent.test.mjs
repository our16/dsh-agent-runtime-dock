import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const FAKE_AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../test-support/fake-acp-agent.mjs')

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return predicate()
}

dshTest('real official ctx.subagents activation runs through selector -> ACP provider -> DSH host tool bridge', async () => {
  const host = await createTestHost()
  try {
    host.ctx.provide('workingDirectory', {
      async ensure() { return host.root },
      get() { return host.root },
    })
    const { default: SubagentRuntime } = await import('@deepseek-ai/dsh-subagent')
    await host.ctx.plugin(SubagentRuntime, { maxDepth: 1, maxActiveSubagents: 8 })
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-real-subagent-'))
    const mounted = await host.mountPlugin({
      acp: {
        cores: [{
          id: 'acp.test',
          displayName: 'Fake ACP',
          command: process.execPath,
          args: [FAKE_AGENT],
          subagent: {
            enabled: true,
            provider: 'core.acp.test',
            description: 'Independent code review core.',
            whenToUse: ['code review', 'security audit'],
            avoidWhen: ['direct implementation'],
            allowedParentCores: ['native'],
          },
        }],
      },
      management: {
        stateFile: path.join(root, 'runtimes.json'),
        autoDetectOnStart: false,
        console: { enabled: false },
      },
    })
    assert.equal(mounted.error, undefined, String(mounted.error?.stack ?? mounted.error))
    const subagents = host.ctx.get('subagents')
    assert.equal(await waitFor(() => subagents.getProvider('core.acp.test') !== undefined), true)
    const tool = host.ctx.tools.get('subagent_core')
    assert.ok(tool, 'selector tool registered on the real DSH tool registry')
    assert.match(tool.description, /Recommended when: code review; security audit/)
    assert.match(tool.description, /Avoid when: direct implementation/)

    const parentHandle = await host.ctx.agents.create({
      sessionId: 'parent-native-subagent',
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    const ended = new Promise((resolve) => host.ctx.on('subagent/end', (info) => resolve(info)))
    const result = await tool.execute({
      description: 'review the patch',
      prompt: 'tool please',
      core: 'acp.test',
    }, {
      agent: parentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(result.kind, 'activation')
    assert.equal(result.name, 'agent-1')
    const timeout = new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 10000)
      timer.unref?.()
    })
    const end = await Promise.race([ended, timeout])
    assert.notEqual(end, 'timeout')
    assert.equal(end.provider, 'core.acp.test')
    assert.equal(end.parentSessionId, 'parent-native-subagent')
    assert.equal(end.local, false)
    assert.equal(end.stopReason, 'completed')
    assert.deepEqual(end.lastAssistantMessage, [{ type: 'text', text: 'Hello world' }])
    const catalog = parentHandle.agent.session.snapshotEvents().find((event) => event.type === 'subagent/catalog')
    assert.ok(catalog)
    assert.equal(catalog.data.mode, 'external')
    assert.equal(catalog.data.childId, end.id)
    assert.equal(catalog.data.name, 'agent-1')
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})
