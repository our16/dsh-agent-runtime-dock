import test from 'node:test'
import assert from 'node:assert/strict'
import { OpenCodeQuestionBridge, mapOpenCodeFormFields, mapDshAnswerToOpenCode } from '../../src/drivers/opencode/question-bridge.mjs'
import { OpenCodeApiClient } from '../../src/drivers/opencode/api-client.mjs'
import { openCodeCapabilities } from '../../src/drivers/opencode/capabilities.mjs'

const fields = [
  { key: 'choice', type: 'string', title: 'Choose one', description: 'Pick', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
  { key: 'many', type: 'multiselect', title: 'Choose many', options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }] },
]

test('OpenCode form field whitelist: string/multiselect with options map; other shapes fail closed', () => {
  const mapped = mapOpenCodeFormFields(fields)
  assert.equal(mapped.length, 2)
  assert.equal(mapped[0].id, 'choice')
  assert.equal(mapped[0].multiSelect, false)
  assert.equal(mapped[1].multiSelect, true)
  assert.equal(mapOpenCodeFormFields([{ key: 'n', type: 'number', title: 'N' }]), undefined)
  assert.equal(mapOpenCodeFormFields([{ key: 's', type: 'string', title: 'No options' }]), undefined)
})

test('OpenCode answer mapping: single select custom overrides, multiselect is string[]', () => {
  const mapped = mapOpenCodeFormFields(fields)
  const answer = mapDshAnswerToOpenCode([
    { id: 'choice', selected: [], custom: 'Other' },
    { id: 'many', selected: ['X', 'Y'], custom: undefined },
  ], mapped)
  assert.deepEqual(answer, { choice: 'Other', many: ['X', 'Y'] })
})

test('OpenCode Question Bridge: form.created -> ctx.userQuestions.ask -> form.reply + canonical answered', async () => {
  const calls = { reply: [], cancel: [], asked: [] }
  const emitted = []
  const bridge = new OpenCodeQuestionBridge({
    client: {
      async replyForm(sessionID, formID, answer) { calls.reply.push({ sessionID, formID, answer }) },
      async cancelForm(sessionID, formID, message) { calls.cancel.push({ sessionID, formID, message }) },
    },
    adapter: { emitCanonical: (type, payload) => emitted.push({ type, payload }) },
    userQuestions: { ask: async (request) => { calls.asked.push(request); return { answers: [{ id: 'choice', selected: ['A'] }, { id: 'many', selected: ['X'] }] } } },
    facade: { id: 's1' },
    dshSessionId: 's1', nativeSessionId: 'ses_1',
    timeoutMs: 5000,
  })
  const result = await bridge.handleQuestionRequired({
    payload: { requestId: 'form_1', questions: fields },
    native: { raw: { data: { form: { id: 'form_1', title: 'T', fields } } } },
  })
  assert.deepEqual(result, { choice: 'A', many: ['X'] })
  assert.equal(calls.asked.length, 1)
  assert.equal(calls.asked[0].questions.length, 2)
  assert.equal(calls.reply.length, 1)
  assert.equal(calls.reply[0].formID, 'form_1')
  assert.equal(emitted[0].type, 'user.question.answered')
  await bridge.dispose()
})

test('OpenCode Question Bridge: unsupported field cancels form fail-closed without asking DSH; answer failure cancels', async () => {
  const calls = { ask: 0, cancel: [] }
  const bridge = new OpenCodeQuestionBridge({
    client: {
      async replyForm() { throw new Error('reply failed') },
      async cancelForm(sessionID, formID, message) { calls.cancel.push({ formID, message }) },
    },
    adapter: { emitCanonical: () => {} },
    userQuestions: { ask: async () => { calls.ask += 1; return { answers: [] } } },
    facade: {}, dshSessionId: 's1', nativeSessionId: 'ses_1', timeoutMs: 5000,
  })
  await bridge.handleQuestionRequired({ payload: { requestId: 'form_bad', questions: [{ key: 'n', type: 'number', title: 'N' }] } })
  assert.equal(calls.ask, 0)
  assert.equal(calls.cancel[0].formID, 'form_bad')
  await bridge.handleQuestionRequired({ payload: { requestId: 'form_ok', questions: fields.slice(0, 1) } })
  assert.equal(calls.ask, 1)
  assert.ok(calls.cancel.some((c) => c.formID === 'form_ok'))
  await bridge.dispose()
})

test('OpenCode capabilities + API: userQuestions declared, form reply/cancel endpoints exist', () => {
  const caps = openCodeCapabilities()
  assert.equal(caps.permissions.userQuestions, true)
  assert.equal(caps.interaction.questionModes, 'blocking')
  assert.equal(caps.tools.hostBridge, 'full')
  const client = new OpenCodeApiClient({ baseUrl: 'http://127.0.0.1:1', password: 'x' })
  assert.equal(typeof client.replyForm, 'function')
  assert.equal(typeof client.cancelForm, 'function')
  client.close()
})
