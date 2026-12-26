import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()

const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const format = hasDshPackages() ? await import('@deepseek-ai/dsh-session-format-v3-to-v4') : undefined

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)

dshTest('Claude tool use projects DSH-valid tool/call + tool/result cards with command arguments and output', async () => {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk({
    autoRespond: false,
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      call.streamText('Checking the repo.')
      call.streamToolUse({ id: 'toolu_display_1', name: 'Bash', input: { command: 'echo hi' }, index: 1 })
      call.pushAssistant([
        { type: 'text', text: 'Checking the repo.' },
        { type: 'tool_use', id: 'toolu_display_1', name: 'Bash', input: { command: 'echo hi' } },
      ], { stopReason: 'tool_use' })
      call.pushUserToolResult({ toolUseId: 'toolu_display_1', content: 'hi\n', isError: false })
      call.streamText('All done.')
      call.pushAssistant('All done.')
      call.pushResult({ result: 'All done.' })
    },
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-claude-tool-display-'))
  const mounted = await host.mountPlugin({
    claude: { sdk },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  let handle
  try {
    const dock = host.ctx.get('agentRuntimeDock')
    dock.selectDriver('sess-claude-tool-display', 'claude')
    handle = await host.ctx.agents.create({ sessionId: 'sess-claude-tool-display', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    handle.agent.followup(host.userMessage('run echo hi'))
    await handle.agent.whenIdle()
    const events = handle.agent.session.snapshotEvents()
    const calls = events.filter((event) => event.type === 'tool/call')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].data.callId, 'claude_toolu_display_1')
    assert.equal(calls[0].data.name, 'Bash')
    assert.deepEqual(JSON.parse(calls[0].data.arguments), { command: 'echo hi' })
    const results = events.filter((event) => event.type === 'tool/result')
    assert.equal(results.length, 1)
    assert.equal(results[0].data.message.toolCallId, 'claude_toolu_display_1')
    assert.equal(results[0].data.message.role, 'tool')
    assert.equal(results[0].data.message.isError, false)
    assert.match(JSON.stringify(results[0].data.message.content), /hi/)
    const assistant = events.filter((event) => event.type === 'assistant/message').at(-1)
    assert.ok(assistant.data.message.content.some((block) => block.type === 'tool-call'
      && block.id === 'claude_toolu_display_1' && block.name === 'Bash' && block.arguments === calls[0].data.arguments))
    assert.ok(assistant.seq < calls[0].seq && calls[0].seq < results[0].seq)
    const stepEnd = events.find((event) => event.type === 'step/end')
    assert.ok(results[0].seq < stepEnd.seq)
    const knownEventTypes = new Set(events.map((event) => event.type).filter((type) => !type.startsWith('plugin:')))
    assert.doesNotThrow(() => format.assertReleasedV4Relationships({
      header: { id: 'sess-claude-tool-display' },
      events,
      inheritedEventCount: 0,
    }, knownEventTypes))
    const text = events.filter((event) => event.type === 'assistant/message')
      .flatMap((event) => event.data.message.content.filter((block) => block.type === 'text').map((block) => block.text)).join('\n')
    assert.match(text, /Checking the repo\./)
    assert.match(text, /All done\./)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
