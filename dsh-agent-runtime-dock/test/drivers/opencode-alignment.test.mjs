import test from 'node:test'
import assert from 'node:assert/strict'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

const available = hasDshPackages()
if (available) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH 0.3 packages not found' }, fn)

dshTest('OpenCode alignment: reasoning, text, tool cards, questions and raw filtering share Claude-equivalent DSH projection', async () => {
  const {
    OpenCodeEventAdapter,
    DshEventProjection,
    OPENCODE_RAW_RECORD_TYPE,
    OPENCODE_TOOL_RECORD_TYPE,
    OPENCODE_QUESTION_RECORD_TYPE,
    OPENCODE_CONTROL_RECORD_TYPE,
  } = await import('../../src/drivers/opencode/event-adapter.mjs')
  const { buildTranscriptView, buildActivityView } = await import('../../src/runtime/transcript-projector.mjs')
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
  const { validateCanonicalEvent } = await import('../../src/protocol.mjs')

  const log = []
  const streamFrames = []
  const session = {
    id: 'sess-align',
    append(type, data, opts) { const event = { type, data, seq: log.length, ...opts }; log.push(event); return event },
  }
  const dispatch = { emit(name, payload) { if (name === 'agent/assistant-stream') streamFrames.push(payload.frame) } }
  const projection = new DshEventProjection({
    session,
    dispatch,
    provider: 'm1-ping',
    model: 'ping',
    appendRecord: (type, data) => log.push({ type, data, ignorable: true, seq: log.length }),
  })
  const adapter = new OpenCodeEventAdapter({
    sessionId: 'sess-align',
    driverId: 'opencode',
    nativeSessionId: 'ses_native',
    projection,
  })
  projection.beginTurn(1, createUserMessage({ content: [{ type: 'text', text: 'align' }], source: { kind: 'user' } }))

  // Global/foreign events must not leak into this Session's durable log.
  assert.deepEqual(adapter.ingest({ type: 'model.updated', id: 'g1', data: {} }), [])
  assert.deepEqual(adapter.ingest({ type: 'session.text.delta', id: 'x1', data: { sessionID: 'ses_other', delta: 'NO' } }), [])
  assert.equal(log.some((event) => event.type === OPENCODE_RAW_RECORD_TYPE), false)

  const events = [
    { type: 'session.reasoning.delta', id: 'r1', data: { sessionID: 'ses_native', assistantMessageID: 'm1', ordinal: 0, delta: 'Think ' } },
    { type: 'session.reasoning.delta', id: 'r2', data: { sessionID: 'ses_native', assistantMessageID: 'm1', ordinal: 0, delta: 'hard' } },
    { type: 'session.reasoning.ended', id: 'r3', data: { sessionID: 'ses_native', assistantMessageID: 'm1', ordinal: 0, text: 'Think hard' } },
    { type: 'session.text.delta', id: 't1', data: { sessionID: 'ses_native', assistantMessageID: 'm1', delta: 'Answer' } },
    { type: 'session.text.ended', id: 't2', data: { sessionID: 'ses_native', assistantMessageID: 'm1', text: 'Answer' } },
    { type: 'session.tool.called', id: 'c1', data: { sessionID: 'ses_native', id: 'call_1', name: 'read', input: { path: 'a.txt' } } },
    // A tool result arriving before the step is committed must be retained and ordered after tool/call.
    { type: 'session.tool.success', id: 'c2', data: { sessionID: 'ses_native', id: 'call_1', content: [{ type: 'text', text: 'file-content' }] } },
    {
      type: 'form.created', id: 'q1',
      data: { form: { id: 'form_1', sessionID: 'ses_native', fields: [{ key: 'q_0', type: 'single', title: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }] } },
    },
    { type: 'session.execution.succeeded', id: 'e1', data: { sessionID: 'ses_native' } },
  ]
  for (const event of events) {
    for (const canonical of adapter.ingest(event)) {
      assert.equal(validateCanonicalEvent(canonical).ok, true, canonical.type)
    }
  }
  adapter.emitCanonical('user.question.answered', {
    requestId: 'form_1',
    answers: { answers: [{ id: 'q_0', selected: ['A'] }] },
    outcome: 'answered',
  })

  const assistant = log.filter((event) => event.type === 'assistant/message')
  assert.equal(assistant.length, 1)
  const content = assistant[0].data.message.content
  assert.deepEqual(content.map((block) => block.type), ['reasoning', 'text', 'tool-call'])
  assert.equal(content[0].text, 'Think hard')
  assert.equal(content[1].text, 'Answer')
  assert.equal(content[2].id, 'call_1')
  assert.equal(content[2].name, 'read')
  assert.deepEqual(JSON.parse(content[2].arguments), { path: 'a.txt' })

  const callIndex = log.findIndex((event) => event.type === 'tool/call')
  const resultIndex = log.findIndex((event) => event.type === 'tool/result')
  assert.ok(callIndex > 0 && callIndex < resultIndex, 'tool/call precedes tool/result')
  assert.equal(log[resultIndex].data.message.toolCallId, 'call_1')
  assert.match(JSON.stringify(log[resultIndex].data.message.content), /file-content/)

  // Question lifecycle is durable in the same shared record shape as Claude.
  const questionRecords = log.filter((event) => event.type === OPENCODE_QUESTION_RECORD_TYPE).map((event) => event.data)
  assert.equal(questionRecords.length, 2)
  assert.equal(questionRecords[0].kind, 'user.question.required')
  assert.equal(questionRecords[1].kind, 'user.question.answered')
  assert.equal(questionRecords[0].requestId, 'form_1')
  assert.deepEqual(questionRecords[1].answers, { answers: [{ id: 'q_0', selected: ['A'] }] })
  assert.ok(log.some((event) => event.type === OPENCODE_CONTROL_RECORD_TYPE && event.data?.canonical === 'user.question.required'))
  assert.ok(log.some((event) => event.type === OPENCODE_CONTROL_RECORD_TYPE && event.data?.canonical === 'user.question.answered'))
  assert.ok(log.some((event) => event.type === OPENCODE_TOOL_RECORD_TYPE && event.data?.payload?.callId === 'call_1'))

  const transcript = buildTranscriptView(log)
  assert.equal(transcript.messages.length, 2)
  assert.equal(transcript.toolCalls.length, 1)
  assert.equal(transcript.toolCalls[0].name, 'read')
  assert.equal(transcript.questions.length, 2)
  assert.ok(transcript.hostToolAudits.some((record) => record.type === OPENCODE_TOOL_RECORD_TYPE))
  const activity = buildActivityView(log)
  assert.ok(activity.activities.some((item) => item.type === 'host-tool.audit' && item.recordType === OPENCODE_TOOL_RECORD_TYPE))
  assert.deepEqual([...new Set(streamFrames.map((frame) => frame.type))], ['start', 'chunk', 'end'])
})
