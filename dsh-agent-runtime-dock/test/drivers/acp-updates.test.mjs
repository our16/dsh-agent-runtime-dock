import test from 'node:test'
import assert from 'node:assert/strict'
import { mapAcpUpdate, acpTextOutput, toCanonicalBlocksFromToolContent } from '../../src/drivers/acp/updates.mjs'

test('maps ACP agent text and thought chunks to canonical deltas', () => {
  const state = { turn: 3, step: 1, messageId: 'm1', reasoningId: 'r1', toolCalls: new Map() }
  const message = mapAcpUpdate({
    sessionId: 's1',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
  }, state)
  assert.equal(message.length, 1)
  assert.equal(message[0].type, 'agent.message.delta')
  assert.equal(message[0].payload.delta, 'hello')
  assert.equal(message[0].payload.itemId, 'm1')
  assert.equal(message[0].payload.turn, 3)

  const thought = mapAcpUpdate({
    sessionId: 's1',
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
  }, state)
  assert.equal(thought[0].type, 'agent.reasoning.delta')
  assert.equal(thought[0].payload.delta, 'thinking')
})

test('maps ACP tool_call and tool_call_update to started/completed/failed', () => {
  const state = { turn: 1, step: 1, toolCalls: new Map() }
  const started = mapAcpUpdate({
    sessionId: 's1',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-1',
      title: 'read_file',
      kind: 'read',
      rawInput: { path: 'a.txt' },
    },
  }, state)
  assert.equal(started[0].type, 'tool.started')
  assert.equal(started[0].payload.toolName, 'read_file')
  assert.equal(started[0].payload.arguments.path, 'a.txt')
  assert.equal(state.toolCalls.get('tool-1'), 'read_file')

  const completed = mapAcpUpdate({
    sessionId: 's1',
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'done' } }],
    },
  }, state)
  assert.equal(completed[0].type, 'tool.completed')
  assert.equal(completed[0].payload.content[0].text, 'done')

  const failed = mapAcpUpdate({
    sessionId: 's1',
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tool-2',
      status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: 'denied' } }],
    },
  }, state)
  assert.equal(failed[0].type, 'tool.started')
  assert.equal(failed[1].type, 'tool.failed')
  assert.equal(failed[1].payload.error.message, 'denied')
})

test('unknown ACP updates and plans are preserved as driver.raw', () => {
  const state = { turn: 1, step: 1, toolCalls: new Map() }
  const events = mapAcpUpdate({
    sessionId: 's1',
    update: { sessionUpdate: 'plan', entries: [{ content: 'step one', priority: 'high', status: 'pending' }] },
  }, state)
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'driver.raw')
  assert.equal(events[0].native.type, 'plan')
  assert.equal(events[0].native.raw.entries[0].content, 'step one')
})

test('converts ACP tool content including diffs to canonical text blocks', () => {
  const blocks = toCanonicalBlocksFromToolContent([
    { type: 'content', content: { type: 'text', text: 'ok' } },
    { type: 'diff', path: 'src/a.js', newText: 'new' },
    { type: 'terminal', terminalId: 't1' },
  ])
  assert.equal(blocks.length, 3)
  assert.match(blocks[0].text, /^ok$/)
  assert.match(blocks[1].text, /File diff: src\/a\.js/)
  assert.match(blocks[2].text, /terminal t1/)
})

test('acpTextOutput joins chunks and returns ContentBlock[]', () => {
  assert.deepEqual(acpTextOutput(['a', '', 'b']), [{ type: 'text', text: 'ab' }])
  assert.deepEqual(acpTextOutput([]), [])
})
