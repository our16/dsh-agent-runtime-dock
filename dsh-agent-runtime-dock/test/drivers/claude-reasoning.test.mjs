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

dshTest('Claude thinking blocks are projected as DSH reasoning stream chunks and assistant/message reasoning content', async () => {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const THINKING = 'Let me think carefully.'
  const sdk = createFakeClaudeSdk({
    autoRespond: false,
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      const ev = (event) => call.push({ type: 'stream_event', event })
      ev({ type: 'message_start', message: { id: 'msg_think', type: 'message', role: 'assistant', model: call.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me ' } })
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'think carefully.' } })
      ev({ type: 'content_block_stop', index: 0 })
      ev({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })
      ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'VISIBLE_OK' } })
      ev({ type: 'content_block_stop', index: 1 })
      ev({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } })
      ev({ type: 'message_stop' })
      call.pushAssistant([{ type: 'thinking', thinking: THINKING }, { type: 'text', text: 'VISIBLE_OK' }])
      call.pushResult({ result: 'VISIBLE_OK' })
    },
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-claude-reasoning-'))
  const mounted = await host.mountPlugin({
    claude: { sdk },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  let handle
  try {
    const dock = host.ctx.get('agentRuntimeDock')
    dock.selectDriver('sess-claude-reasoning', 'claude')
    handle = await host.ctx.agents.create({ sessionId: 'sess-claude-reasoning', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    handle.agent.followup(host.userMessage('show me your thinking'))
    await handle.agent.whenIdle()
    const assistant = handle.agent.session.snapshotEvents().filter((event) => event.type === 'assistant/message')
    assert.equal(assistant.length, 1)
    assert.deepEqual(assistant[0].data.message.content, [
      { type: 'reasoning', text: THINKING },
      { type: 'text', text: 'VISIBLE_OK' },
    ])
    const stream = assistant[0].data.stream
    assert.ok(Array.isArray(stream) && stream.some((record) => record.type === 'reasoning-chunks' && record.texts.join('') === THINKING))
    assert.ok(stream.some((record) => record.type === 'text-chunks' && record.texts.join('') === 'VISIBLE_OK'))
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
