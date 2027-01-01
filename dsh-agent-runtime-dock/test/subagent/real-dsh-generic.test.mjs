import test from 'node:test'
import assert from 'node:assert/strict'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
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

dshTest('real official ctx.subagents activation runs generic selector and provider without ACP', async () => {
  const host = await createTestHost()
  try {
    const mounted = await host.mountPlugin({ acp: { cores: [] } })
    assert.equal(mounted.error, undefined, String(mounted.error?.stack ?? mounted.error))
    host.ctx.provide('workingDirectory', {
      async ensure() { return host.root },
      get() { return host.root },
    })
    const { default: SubagentRuntime } = await import('@deepseek-ai/dsh-subagent')
    await host.ctx.plugin(SubagentRuntime, { maxDepth: 1, maxActiveSubagents: 8 })

    const profile = normalizeSubagentProfile({
      enabled: true,
      provider: 'core.generic.echo',
      description: 'Generic independent review core.',
      whenToUse: ['code review'],
      avoidWhen: ['direct implementation'],
      allowedParentCores: ['native'],
    }, { id: 'core.generic.echo', displayName: 'Generic Echo' })

    const runs = []
    const adapter = {
      async run({ request }) {
        runs.push(request)
        return {
          id: 'generic-run-1',
          result: Promise.resolve({
            output: [{ type: 'text', text: 'GENERIC_OK' }],
            stopReason: 'completed',
          }),
          dispose: async () => {},
        }
      },
    }

    const report = attachSubagentCoreSelection({
      entries: [{ coreId: profile.coreId, profile, adapter }],
      subagents: host.ctx.subagents,
      tools: host.ctx.tools,
      defineTool: dshTools.defineTool,
      resolveParentCore: () => 'native',
      toolName: 'subagent_core',
      effectFor: (callback) => callback(),
    })
    assert.deepEqual(report.providers, ['core.generic.echo'])
    assert.equal(report.selector, true)
    assert.deepEqual(report.errors, [])

    const tool = host.ctx.tools.get('subagent_core')
    assert.ok(tool, 'selector tool registered on the real DSH tool registry')
    assert.match(tool.description, /Recommended when: code review/)
    assert.match(tool.description, /Avoid when: direct implementation/)

    const parentHandle = await host.ctx.agents.create({
      sessionId: 'parent-generic-subagent',
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    const ended = new Promise((resolve) => host.ctx.on('subagent/end', (info) => resolve(info)))
    const result = await tool.execute({
      description: 'review the patch',
      prompt: 'generic prompt',
      core: 'core.generic.echo',
    }, {
      agent: parentHandle.agent,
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
    assert.equal(end.provider, 'core.generic.echo')
    assert.equal(end.parentSessionId, 'parent-generic-subagent')
    assert.equal(end.stopReason, 'completed')
    assert.deepEqual(end.lastAssistantMessage, [{ type: 'text', text: 'GENERIC_OK' }])
    assert.equal(runs.length, 1)
    assert.equal(runs[0].cwd, host.root)
    assert.deepEqual(runs[0].prompt, [{ type: 'text', text: 'generic prompt' }])
    assert.deepEqual(host.agentErrors, [])
  } finally {
    await host.dispose()
  }
})
