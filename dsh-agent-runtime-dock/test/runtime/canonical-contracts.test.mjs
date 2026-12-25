/**
 * Canonical Runtime Contract tests (C1/C2/C3/C4/F6 + tri-state capability schema).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { capabilityState, deriveCompatLevel, validateCapabilities, validateDriverManifest } from '../../src/protocol.mjs'
import { validateCanonicalInput, blocksOf, textOf, attachmentsOf } from '../../src/runtime/input-adapter.mjs'
import { createQuestionBridge, normalizeQuestionRequest, normalizeQuestionAnswer } from '../../src/runtime/question-bridge.mjs'
import { buildTranscriptView, buildActivityView, correlateHostToolAudit } from '../../src/runtime/transcript-projector.mjs'
import { buildCapabilityMatrix, summarizeCapabilityMatrix } from '../../src/runtime/capability-matrix.mjs'
import { DriverCapabilityUnsupportedError } from '../../src/errors.mjs'

const fullCaps = {
  session: { create: true, resume: true, createFromData: true, importNative: false, forkNative: 'unsupported', listNative: false, deleteNative: false },
  events: { canonical: true, persistedPluginRecords: true, nativeToolActivity: true },
  tools: { hostBridge: 'full', nativeTools: true, parallelCalls: false, additionalContexts: false },
  permissions: { approval: true, callIdCorrelation: true, policyMapping: true, userQuestions: true },
  input: { text: true, images: true, attachments: false, mediaTypes: ['image/png', 'image/jpeg'] },
  models: { selection: true, dynamicDirectory: false, effort: false },
  lifecycle: { interrupt: true, steer: true, inject: true, followupQueue: true, maintenance: false, cancelOnDispose: true },
  native: { configSources: false, plugins: false, hooks: false, mcpServers: false, redaction: false, uiActivityProjection: false },
}

test('protocol: optional tri-state capability groups validate and derive capabilityState', () => {
  assert.deepEqual(validateCapabilities(fullCaps), [])
  const caps = {
    ...fullCaps,
    interaction: { steerModes: 'current-turn', questionModes: 'blocking' },
    transcript: { alignment: 'aligned', independentRebuild: true },
    extension: { hostToolBridge: 'full', hooks: 'partial', mcpServers: 'none', plugins: 'none' },
  }
  assert.deepEqual(validateCapabilities(caps), [])
  assert.equal(deriveCompatLevel(caps), 'L2')
  const state = capabilityState(caps, { 'lifecycle.steer': 'partial', 'extension.hooks': 'partial' })
  assert.ok(state.supported.includes('lifecycle.inject'))
  assert.ok(state.partial.includes('lifecycle.steer'))
  assert.ok(state.unsupported.includes('native.mcpServers'))
  assert.deepEqual(validateDriverManifest({
    id: 'contract-test', displayName: 'Contract Test', version: '0.1.0',
    contractVersion: '^0.1.0', compatLevel: 'L2', capabilities: caps,
  }), [])
  const invalid = structuredClone(caps)
  invalid.interaction.steerModes = 'cross-turn-fake'
  assert.ok(validateCapabilities(invalid).some((issue) => issue.path === 'capabilities.interaction.steerModes'))
})

test('C1 Input Contract: ordered multimodal blocks, attachment refs, fail-closed', () => {
  const message = { role: 'user', content: [
    { type: 'text', text: 'Look at this' },
    { type: 'image', attachment: { attachmentId: 'img_1', mediaType: 'image/png', bytes: 12, width: 2, height: 2 } },
    { type: 'text', text: ' and this file' },
    { type: 'file', attachment: { attachmentId: 'file_1', name: 'a.txt', bytes: 3 } },
  ] }
  assert.equal(blocksOf(message).length, 4)
  assert.equal(textOf(message), 'Look at this and this file')
  assert.deepEqual(attachmentsOf(message).map((a) => a.kind), ['image', 'file'])
  const valid = validateCanonicalInput(message, { capabilities: { ...fullCaps, input: { text: true, images: true, attachments: true } } })
  assert.equal(valid.blocks.length, 4)
  assert.equal(valid.attachments.length, 2)
  assert.throws(() => validateCanonicalInput(message, { capabilities: fullCaps }), DriverCapabilityUnsupportedError)
  assert.throws(() => validateCanonicalInput({ content: [{ type: 'image', attachment: { attachmentId: 'x', mediaType: 'image/svg+xml' } }] }, { capabilities: fullCaps }), DriverCapabilityUnsupportedError)
  assert.throws(() => validateCanonicalInput({ content: [] }, { capabilities: fullCaps }), DriverCapabilityUnsupportedError)
})

test('C2 Question Bridge: ID correlation, answer normalization, timeout and cancel', async () => {
  const questions = normalizeQuestionRequest({ questions: [
    { id: 'q1', question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'q2', question: 'Multi', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
  ] })
  assert.equal(questions[0].id, 'q1')
  const answers = normalizeQuestionAnswer({ answers: [{ id: 'q2', selected: ['X', 'Y'] }, { id: 'q1', selected: [], custom: 'C' }] }, questions)
  assert.deepEqual(answers[0], { id: 'q1', selected: [], custom: 'C' })
  assert.deepEqual(answers[1], { id: 'q2', selected: ['X', 'Y'] })
  const emitted = []
  const bridge = createQuestionBridge({
    ctx: { userQuestions: { ask: async ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }) } },
    emit: (event) => emitted.push(event),
    defaultTimeoutMs: 30,
  })
  await assert.rejects(() => bridge.ask({ requestId: 'r1', questions, callId: 'call_1' }), /aborted/)
  assert.equal(emitted[0].type, 'user.question.required')
  assert.equal(emitted[0].payload.callId, 'call_1')
  assert.equal(emitted[1].type, 'user.question.answered')
  assert.equal(emitted[1].payload.outcome, 'timeout')
  assert.equal(bridge.active().length, 0)
})

test('C4 Transcript/Activity independent rebuild + explicit host-tool audit correlation', () => {
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } } },
    { seq: 3, type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: '{}' } },
    { seq: 4, type: 'plugin:agent-driver/claude-raw', data: { dshCallId: 'hostcall_1', status: 'completed', text: 'ok' } },
    { seq: 5, type: 'tool/result', data: { callId: 'c1', result: 'content' } },
    { seq: 6, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } } },
    { seq: 7, type: 'turn/end', data: { turn: 1, reason: 'completed' } },
  ]
  const transcript = buildTranscriptView(events)
  assert.equal(transcript.messages.length, 2)
  assert.equal(transcript.toolCalls.length, 1)
  assert.equal(transcript.toolCalls[0].result, 'content')
  assert.equal(transcript.hostToolAudits.length, 1)
  const activity = buildActivityView(events)
  assert.ok(activity.activities.some((a) => a.type === 'host-tool.audit'))
  assert.equal(correlateHostToolAudit(events, 'hostcall_1').length, 1)
  assert.equal(correlateHostToolAudit(events, 'toolu_123').length, 0, 'no FIFO/name inference')
})

test('F6 tri-state capability matrix from manifests', () => {
  const matrix = buildCapabilityMatrix([{ manifest: { id: 'claude', compatLevel: 'L1', capabilities: fullCaps } }], {
    claude: { 'lifecycle.steer': 'partial', 'input.images': 'partial' },
  })
  assert.ok(matrix.claude.supported.includes('lifecycle.inject'))
  assert.ok(matrix.claude.partial.includes('lifecycle.steer'))
  assert.ok(matrix.claude.unsupported.includes('input.attachments'))
  const summary = summarizeCapabilityMatrix(matrix)
  assert.ok(summary.partial.includes('claude.lifecycle.steer'))
})
