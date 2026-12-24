import test from 'node:test'
import assert from 'node:assert/strict'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

const available = hasDshPackages()
if (available) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH 0.3 packages not found' }, fn)

dshTest('OpenCode event adapter: native → canonical → DSH projection layers', async () => {
  const { mapOpenCodeEvent, OpenCodeEventAdapter, DshEventProjection, OPENCODE_RAW_RECORD_TYPE, OPENCODE_TOOL_RECORD_TYPE } = await import('../../src/drivers/opencode/event-adapter.mjs')
  const { validateCanonicalEvent } = await import('../../src/protocol.mjs')
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm')

  const log = []
  const streamFrames = []
  const agentEvents = []
  const session = {
    id: 'sess-unit',
    append(type, data, opts) { const event = { type, data, seq: log.length, ...opts }; log.push(event); return event },
  }
  const dispatch = { emit(name, payload) { agentEvents.push({ name, payload }); if (name === 'agent/assistant-stream') streamFrames.push(payload.frame) } }
  const projection = new DshEventProjection({ session, dispatch, provider: 'm1-ping', model: 'ping', appendRecord: (type, data) => log.push({ type, data, ignorable: true }) })
  const adapter = new OpenCodeEventAdapter({ sessionId: 'sess-unit', driverId: 'opencode', nativeSessionId: 'ses_native', projection })

  const input = mapOpenCodeEvent({ type: 'session.text.delta', id: 'e1', data: { sessionID: 'ses_native', assistantMessageID: 'm1', delta: 'Hi ' } }, { turn: 1, step: 1 })
  assert.equal(input.length, 1)
  assert.equal(input[0].type, 'agent.message.delta')
  assert.equal(input[0].native.runtime, 'opencode')

  projection.beginTurn(1, createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }))
  const events = [
    { type: 'session.text.delta', id: 'e1', data: { sessionID: 'ses_native', assistantMessageID: 'm1', delta: 'Hi ' } },
    { type: 'session.text.delta', id: 'e2', data: { sessionID: 'ses_native', assistantMessageID: 'm1', delta: 'DSH' } },
    { type: 'session.text.ended', id: 'e3', data: { sessionID: 'ses_native', assistantMessageID: 'm1', text: 'Hi DSH' } },
    { type: 'session.tool.called', id: 'e4', data: { sessionID: 'ses_native', id: 'call_1', input: { command: 'echo ok' } } },
    { type: 'session.tool.success', id: 'e5', data: { sessionID: 'ses_native', id: 'call_1', content: [{ type: 'text', text: 'ok' }] } },
    { type: 'totally.unknown.native.event', id: 'e6', data: { sessionID: 'ses_native', secret: 'sk-should-be-redacted-abcdefgh' } },
    { type: 'session.execution.succeeded', id: 'e7', data: { sessionID: 'ses_native' } },
    { type: 'session.text.delta', id: 'e8', data: { sessionID: 'ses_other', delta: 'CROSS_TALK' } },
  ]
  for (const event of events) {
    for (const canonical of adapter.ingest(event)) assert.equal(validateCanonicalEvent(canonical).ok, true)
  }
  assert.deepEqual(adapter.canonicalEvents.map((e) => e.type), [
    'agent.message.delta', 'agent.message.delta', 'agent.message.completed',
    'tool.started', 'tool.completed', 'driver.raw', 'turn.completed',
  ])
  assert.deepEqual(log.filter((e) => e.type === 'turn/start').map((e) => e.data), [{ turn: 1 }])
  assert.deepEqual(log.filter((e) => e.type === 'assistant/message').map((e) => e.data.message.content[0].text), ['Hi DSH'])
  assert.equal(log.filter((e) => e.type === 'turn/end').length, 1)
  assert.equal(JSON.stringify(log.filter((e) => e.type === OPENCODE_RAW_RECORD_TYPE)).includes('sk-should-be-redacted-abcdefgh'), false)
  assert.ok(log.some((e) => e.type === OPENCODE_TOOL_RECORD_TYPE))
  assert.deepEqual(streamFrames.map((f) => f.type), ['start', 'chunk', 'chunk', 'end'])
  assert.equal(agentEvents.filter((e) => e.name === 'agent/assistant-stream').length, 4)
})