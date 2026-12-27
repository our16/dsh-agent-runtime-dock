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
async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return predicate()
}

dshTest('Claude tool use projects DSH-valid tool/call + tool/result cards with command arguments and output', async () => {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const toolGate = Promise.withResolvers()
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
      await toolGate.promise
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
    assert.ok(await waitFor(() => handle.agent.session.snapshotEvents().some((event) => event.type === 'tool/call')), 'tool/call appears while the turn is still running')
    const midEvents = handle.agent.session.snapshotEvents()
    assert.ok(midEvents.some((event) => event.type === 'assistant/message'))
    assert.equal(midEvents.some((event) => event.type === 'tool/result'), false, 'result not yet arrived')
    assert.equal(midEvents.some((event) => event.type === 'turn/end'), false, 'turn is still live')
    assert.equal(midEvents.some((event) => event.type === 'step/end'), false, 'current step still open')
    toolGate.resolve()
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
    const assistant = events.find((event) => event.type === 'assistant/message'
      && event.data.message.content.some((block) => block.type === 'tool-call'))
    assert.ok(assistant, 'the assistant message for the tool-call response advertises its tool-call block')
    assert.ok(assistant.data.message.content.some((block) => block.type === 'tool-call'
      && block.id === 'claude_toolu_display_1' && block.name === 'Bash' && block.arguments === calls[0].data.arguments))
    assert.ok(assistant.seq < calls[0].seq && calls[0].seq < results[0].seq)
    assert.equal(events.filter((event) => event.type === 'assistant/message').length, 2, 'one assistant message per SDK response/DSH step')
    const stepStarts = events.filter((event) => event.type === 'step/start')
    assert.deepEqual(stepStarts.map((event) => event.data.step), [1, 2], 'each SDK assistant response gets its own DSH step')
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

dshTest('Claude streaming: per-block assistant events sharing one message id stay one step with all tool calls', async () => {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const toolGate = Promise.withResolvers()
  const sdk = createFakeClaudeSdk({
    autoRespond: false,
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      call.streamToolUse({ id: 'toolu_multi_1', name: 'Bash', input: { command: 'echo one' }, index: 0 })
      call.streamToolUse({ id: 'toolu_multi_2', name: 'Bash', input: { command: 'echo two' }, index: 1 })
      // Real Claude Code with includePartialMessages emits one `assistant` event
      // per content block of the same API message; stop_reason stays null.
      call.pushAssistant([{ type: 'tool_use', id: 'toolu_multi_1', name: 'Bash', input: { command: 'echo one' } }], { stopReason: null, messageId: 'msg_multi_response' })
      call.pushAssistant([{ type: 'tool_use', id: 'toolu_multi_2', name: 'Bash', input: { command: 'echo two' } }], { stopReason: null, messageId: 'msg_multi_response' })
      call.push({ type: 'stream_event', event: { type: 'message_stop' } })
      await toolGate.promise
      call.pushUserToolResult({ toolUseId: 'toolu_multi_1', content: 'one\n', isError: false })
      call.pushUserToolResult({ toolUseId: 'toolu_multi_2', content: 'two\n', isError: false })
      call.streamText('Both done.')
      call.pushAssistant('Both done.')
      call.pushResult({ result: 'Both done.' })
    },
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-claude-multi-tool-'))
  const mounted = await host.mountPlugin({
    claude: { sdk },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  let handle
  try {
    const dock = host.ctx.get('agentRuntimeDock')
    dock.selectDriver('sess-claude-multi-tool', 'claude')
    handle = await host.ctx.agents.create({ sessionId: 'sess-claude-multi-tool', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    handle.agent.followup(host.userMessage('run two tools'))
    assert.ok(await waitFor(() => handle.agent.session.snapshotEvents().filter((event) => event.type === 'tool/call').length === 2), 'both tool cards appear while the turn is still running')
    const midEvents = handle.agent.session.snapshotEvents()
    assert.equal(midEvents.some((event) => event.type === 'tool/result'), false, 'tool results are still pending')
    const assistantMid = midEvents.filter((event) => event.type === 'assistant/message')
    assert.equal(assistantMid.length, 1, 'per-block assistant events of one response are committed once')
    assert.equal(assistantMid[0].data.message.content.filter((block) => block.type === 'tool-call').length, 2, 'one assistant message advertises both tool calls')
    assert.equal(JSON.stringify(midEvents).includes('did not produce a result'), false, 'no false tool failure is projected')
    toolGate.resolve()
    await handle.agent.whenIdle()
    const events = handle.agent.session.snapshotEvents()
    assert.equal(events.filter((event) => event.type === 'assistant/message').length, 2, 'one assistant message per API response')
    assert.deepEqual(events.filter((event) => event.type === 'step/start').map((event) => event.data.step), [1, 2])
    const calls = events.filter((event) => event.type === 'tool/call')
    const results = events.filter((event) => event.type === 'tool/result')
    assert.deepEqual(calls.map((event) => event.data.callId).sort(), ['claude_toolu_multi_1', 'claude_toolu_multi_2'])
    assert.deepEqual(results.map((event) => event.data.message.toolCallId).sort(), ['claude_toolu_multi_1', 'claude_toolu_multi_2'])
    assert.equal(results.some((event) => event.data.message.isError === true), false, 'both real tool results are recorded as successes')
    assert.equal(JSON.stringify(events).includes('did not produce a result'), false, 'no false tool failure is persisted')
    const knownEventTypes = new Set(events.map((event) => event.type).filter((type) => !type.startsWith('plugin:')))
    assert.doesNotThrow(() => format.assertReleasedV4Relationships({
      header: { id: 'sess-claude-multi-tool' },
      events,
      inheritedEventCount: 0,
    }, knownEventTypes))
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
