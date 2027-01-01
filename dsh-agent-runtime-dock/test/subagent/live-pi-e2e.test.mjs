import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')

const piAcpEntry = process.env.PI_ACP_ENTRY
  ?? (process.env.APPDATA === undefined
    ? undefined
    : path.join(process.env.APPDATA, 'npm', 'node_modules', 'pi-acp', 'dist', 'index.js'))
const live = hasDshPackages()
  && process.env.DSH_LIVE_PI_E2E === '1'
  && typeof piAcpEntry === 'string'
  && fs.existsSync(piAcpEntry)
  && typeof process.env.ANTHROPIC_AUTH_TOKEN === 'string'
  && process.env.ANTHROPIC_AUTH_TOKEN.length > 0
  && typeof process.env.ANTHROPIC_BASE_URL === 'string'
  && process.env.ANTHROPIC_BASE_URL.length > 0

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return predicate()
}

test('live Pi ACP Core: official subagent selector -> real pi-acp -> real Pi model turn', { skip: !live ? 'Set DSH_LIVE_PI_E2E=1, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL and install pi-acp/Pi' : false }, async () => {
  const host = await createTestHost()
  const piAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-live-pi-agent-'))
  const originalPath = process.env.PATH
  try {
    const modelId = process.env.PI_LIVE_MODEL ?? process.env.ANTHROPIC_MODEL ?? 'deepseek-v4.1-flash'
    const sessionId = randomUUID()
    fs.writeFileSync(path.join(piAgentDir, 'models.json'), JSON.stringify({
      providers: {
        anthropic: {
          baseUrl: process.env.ANTHROPIC_BASE_URL.replace(/\/+$/, ''),
          headers: { 'x-opencode-session': sessionId },
          models: [{ id: modelId, name: modelId, reasoning: true, contextWindow: 1000000, maxTokens: 128000 }],
        },
      },
    }, null, 2), 'utf8')
    fs.writeFileSync(path.join(piAgentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'anthropic',
      defaultModel: modelId,
      quietStartup: true,
    }, null, 2), 'utf8')
    const npmBin = process.env.APPDATA === undefined ? undefined : path.join(process.env.APPDATA, 'npm')
    if (npmBin !== undefined && fs.existsSync(npmBin)) {
      process.env.PATH = npmBin + path.delimiter + (originalPath ?? '')
    }
    host.ctx.provide('workingDirectory', {
      async ensure() { return host.root },
      get() { return host.root },
    })
    const { default: SubagentRuntime } = await import('@deepseek-ai/dsh-subagent')
    await host.ctx.plugin(SubagentRuntime, { maxDepth: 1, maxActiveSubagents: 8 })
    const mounted = await host.mountPlugin({
      acp: {
        cores: [{
          id: 'acp.pi-live',
          displayName: 'Pi (ACP)',
          command: process.execPath,
          args: [piAcpEntry],
          env: { PI_CODING_AGENT_DIR: piAgentDir },
          timeouts: { initializeMs: 30000, requestMs: 60000, executionMs: 120000 },
          subagent: {
            enabled: true,
            provider: 'core.acp.pi-live',
            description: 'Pi coding agent through pi-acp.',
            whenToUse: ['live end-to-end validation'],
            allowedParentCores: ['native'],
          },
        }],
      },
      management: {
        stateFile: path.join(host.root, 'runtimes.json'),
        autoDetectOnStart: false,
        console: { enabled: false },
      },
    })
    assert.equal(mounted.error, undefined, String(mounted.error?.stack ?? mounted.error))
    const subagents = host.ctx.get('subagents')
    assert.equal(await waitFor(() => subagents.getProvider('core.acp.pi-live') !== undefined), true)
    const tool = host.ctx.tools.get('subagent_core')
    assert.ok(tool)
    const parentHandle = await host.ctx.agents.create({
      sessionId: 'parent-live-pi',
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    const ended = new Promise((resolve) => host.ctx.on('subagent/end', (info) => resolve(info)))
    const activation = await tool.execute({
      description: 'live pi turn',
      prompt: 'Reply with exactly: PI_LIVE_OK',
      core: 'acp.pi-live',
    }, {
      agent: parentHandle.agent,
      signal: new AbortController().signal,
    })
    assert.equal(activation.kind, 'activation')
    const timeout = new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 150000)
      timer.unref?.()
    })
    const end = await Promise.race([ended, timeout])
    assert.notEqual(end, 'timeout')
    assert.equal(end.provider, 'core.acp.pi-live')
    assert.equal(end.stopReason, 'completed')
    assert.equal(end.local, false)
    const text = (end.lastAssistantMessage ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('')
    assert.match(text, /PI_LIVE_OK/)
  } finally {
    process.env.PATH = originalPath
    await host.dispose()
    fs.rmSync(piAgentDir, { recursive: true, force: true })
  }
})
