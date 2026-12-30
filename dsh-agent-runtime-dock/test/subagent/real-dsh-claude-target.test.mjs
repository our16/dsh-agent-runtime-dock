import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')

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

dshTest('real Claude Code Core runs as a subagent_core target for a native parent', async () => {
  const host = await createTestHost()
  try {
    await installClaudeTestModelServices(host)
    const sdk = createFakeClaudeSdk({ reply: 'CLAUDE_TARGET_OK' })
    host.ctx.provide('workingDirectory', {
      async ensure() { return host.root },
      get() { return host.root },
    })
    const { default: SubagentRuntime } = await import('@deepseek-ai/dsh-subagent')
    await host.ctx.plugin(SubagentRuntime, { maxDepth: 1, maxActiveSubagents: 8 })
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-claude-target-'))
    const mounted = await host.mountPlugin({
      claude: {
        sdk,
        subagent: {
          enabled: true,
          provider: 'core.claude',
          description: 'Claude Code implementation core.',
          whenToUse: ['code implementation'],
          avoidWhen: ['cheap no-model checks'],
          allowedParentCores: ['native'],
        },
      },
      management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
    })
    assert.equal(mounted.error, undefined, String(mounted.error?.stack ?? mounted.error))
    const subagents = host.ctx.subagents
    assert.equal(await waitFor(() => subagents.getProvider('core.claude') !== undefined), true)
    const tool = host.ctx.tools.get('subagent_core')
    assert.ok(tool)
    assert.match(tool.description, /Recommended when: code implementation/)
    assert.match(tool.description, /Avoid when: cheap no-model checks/)

    const parent = await host.ctx.agents.create({
      sessionId: 'parent-native-claude-target',
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    const agentsBefore = new Set(host.agentEvents.map((event) => event.id))
    const ended = new Promise((resolve) => host.ctx.on('subagent/end', (info) => resolve(info)))
    const activation = await tool.execute({
      description: 'claude target delegation',
      prompt: 'Delegate this to Claude Code',
      core: 'claude',
    }, {
      agent: parent.agent,
      signal: new AbortController().signal,
    })
    assert.equal(activation.kind, 'activation')
    const end = await Promise.race([
      ended,
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve('timeout'), 15000)
        timer.unref?.()
      }),
    ])
    assert.notEqual(end, 'timeout')
    assert.equal(end.provider, 'core.claude')
    assert.equal(end.parentSessionId, 'parent-native-claude-target')
    assert.equal(end.stopReason, 'completed')
    assert.deepEqual(end.lastAssistantMessage, [{ type: 'text', text: 'CLAUDE_TARGET_OK' }])
    assert.equal(sdk.calls.length, 1)
    assert.match(sdk.calls[0].promptText, /Delegate this to Claude Code/)
    const childIds = host.agentEvents
      .filter((event) => event.type === 'agent/created' && !agentsBefore.has(event.id))
      .map((event) => event.id)
    assert.equal(childIds.length, 1)
    assert.equal(await waitFor(() => host.ctx.agents.get(childIds[0]) === undefined), true)
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})
