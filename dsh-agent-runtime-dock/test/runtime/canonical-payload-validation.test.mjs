import test from 'node:test'
import assert from 'node:assert/strict'
import { validateCanonicalEvent, normalizeCanonicalEvent, assertCanonicalEvent } from '../../src/protocol.mjs'
import { DriverInvalidError } from '../../src/errors.mjs'
import { normalizeMessageCompleted, normalizeToolEvent, normalizeQuestionEvent, OpenCodeEventAdapter } from '../../src/drivers/opencode/event-adapter.mjs'

const ctx = { sessionId: 's1', driverId: 'opencode', nativeSessionId: 'ses_1', seq: 0 }
function envelope(type, payload) { return normalizeCanonicalEvent({ type, payload }, ctx) }

test('validateCanonicalEvent: strict payload validation for the canonical events used by both drivers', () => {
  const cases = [
    ['agent.message.completed', { itemId: 'm1', text: 'hi' }, 'payload.content'],
    ['tool.completed', { origin: 'native', callId: 'c1', toolName: 'read', result: 'ok' }, 'payload.isError'],
    ['tool.failed', { origin: 'native', callId: 'c1', toolName: 'read' }, 'payload.error'],
    ['input.steered', { inboxId: 'i1', text: 'x' }, 'payload.turnId'],
    ['execution.interrupted', { reason: 'user' }, 'payload.turnId'],
    ['user.question.required', { requestId: 'f1', questions: [{ key: 'k', type: 'string' }] }, 'payload.questions[0].question'],
    ['tool.approval.resolved', { requestId: 'r1', origin: 'native' }, 'payload.outcome'],
    ['tool.approval.required', { requestId: 'r1', toolName: 'bash' }, 'payload.origin'],
    ['tool.started', { origin: 'native', callId: 'c1' }, 'payload.toolName'],
    ['turn.completed', { turn: 1 }, 'payload.reason'],
  ]
  for (const [type, payload, expectedPath] of cases) {
    const result = validateCanonicalEvent(envelope(type, payload))
    assert.equal(result.ok, false, type)
    assert.equal(result.code, 'CANONICAL_EVENT_INVALID')
    assert.equal(result.eventType, type)
    assert.ok(Array.isArray(result.validationErrors))
    assert.ok(result.validationErrors.some((issue) => issue.path === expectedPath), type + ' → ' + expectedPath)
  }
})

test('validateCanonicalEvent: valid payloads pass and success shape stays {ok,issues}', () => {
  const valid = [
    envelope('agent.message.completed', { itemId: 'm1', content: [{ type: 'text', text: 'hi' }] }),
    envelope('tool.started', { origin: 'native', callId: 'c1', toolName: 'read', arguments: {} }),
    envelope('tool.completed', { origin: 'native', callId: 'c1', toolName: 'read', isError: false, content: [{ type: 'text', text: 'ok' }] }),
    envelope('tool.failed', { origin: 'native', callId: 'c1', toolName: 'read', error: { message: 'boom' } }),
    envelope('input.steered', { turnId: '1', steerSeq: 1, mode: 'steer', status: 'acknowledged' }),
    envelope('execution.interrupted', { turnId: '1', reason: 'user' }),
    envelope('user.question.required', { requestId: 'f1', questions: [{ id: 'k', question: 'Pick?', options: [{ label: 'A' }], multiSelect: false }] }),
    envelope('tool.approval.required', { requestId: 'r1', origin: 'native', toolName: 'bash' }),
    envelope('tool.approval.resolved', { requestId: 'r1', origin: 'native', outcome: 'allowed-once' }),
    envelope('turn.completed', { turn: 1, reason: { kind: 'completed' } }),
  ]
  for (const item of valid) assert.deepEqual(validateCanonicalEvent(item), { ok: true, issues: [] })
  const invalid = envelope('tool.completed', { origin: 'native' })
  assert.throws(() => assertCanonicalEvent(invalid), (error) => error instanceof DriverInvalidError && error.code === 'DRIVER_INVALID')
})

test('OpenCode normalizers: message/tool/question payloads use canonical field names', () => {
  const message = normalizeMessageCompleted({ type: 'session.text.ended', data: { text: 'hello' } }, { turn: 1, step: 1 })
  assert.deepEqual(message.payload.content, [{ type: 'text', text: 'hello' }])
  assert.equal(message.payload.text, undefined)
  assert.equal(typeof message.payload.itemId, 'string')
  const started = normalizeToolEvent({ type: 'session.tool.called', data: { id: 'c1', input: { x: 1 } } }, { turn: 1, step: 1 })
  assert.equal(started.type, 'tool.started')
  assert.deepEqual(started.payload.arguments, { x: 1 })
  assert.equal(started.payload.input, undefined)
  const completed = normalizeToolEvent({ type: 'session.tool.success', data: { id: 'c1', content: [{ type: 'text', text: 'ok' }] } }, { turn: 1, step: 1, toolNames: new Map([['c1', 'read']]) })
  assert.equal(completed.payload.isError, false)
  assert.deepEqual(completed.payload.content, [{ type: 'text', text: 'ok' }])
  assert.equal(completed.payload.toolName, 'read')
  const question = normalizeQuestionEvent({ type: 'form.created', data: { form: { id: 'f1', fields: [{ key: 'letter', type: 'string', title: 'Pick', options: [{ value: 'a', label: 'Alpha' }] }] } } }, { turn: 1 })
  assert.equal(question.payload.requestId, 'f1')
  assert.equal(question.payload.questions[0].id, 'letter')
  assert.equal(question.payload.questions[0].question, 'Pick')
  assert.deepEqual(question.payload.questions[0].options, [{ label: 'Alpha' }])
  assert.equal(question.payload.questions[0].key, undefined)
})

test('OpenCode adapter records invalid canonical events instead of silently dropping them', () => {
  const adapter = new OpenCodeEventAdapter({ sessionId: 's1', driverId: 'opencode', nativeSessionId: 'ses_1' })
  const invalid = adapter.emitCanonical('turn.completed', { turn: 1 })
  assert.equal(invalid, undefined)
  assert.equal(adapter.canonicalEvents.length, 0)
  assert.equal(adapter.invalidCanonicalEvents.length, 1)
  assert.equal(adapter.invalidCanonicalEvents[0].code, 'CANONICAL_EVENT_INVALID')
  assert.equal(adapter.invalidCanonicalEvents[0].eventType, 'turn.completed')
  assert.ok(adapter.invalidCanonicalEvents[0].validationErrors.some((issue) => issue.path === 'payload.reason'))
  const good = adapter.emitCanonical('turn.completed', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(good.type, 'turn.completed')
})
