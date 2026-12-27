import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const { mapClaudeQuestionAnswers, ClaudeQuestionBridge } = await import('../../src/drivers/claude/question-bridge.mjs')
const { CLAUDE_CONTROL_RECORD_TYPE, CLAUDE_QUESTION_RECORD_TYPE } = await import('../../src/drivers/claude/event-adapter.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(15)
  }
  return predicate()
}
function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}

const ASK_INPUT = {
  questions: [
    {
      question: 'Choose a letter?',
      header: 'Letter',
      options: [
        { label: 'Alpha', description: 'first' },
        { label: 'Beta', description: 'second' },
      ],
      multiSelect: false,
    },
    {
      question: 'Pick many?',
      header: 'Many',
      options: [
        { label: 'One', description: '1' },
        { label: 'Two', description: '2' },
        { label: 'Three', description: '3' },
      ],
      multiSelect: true,
    },
    {
      question: 'Anything else?',
      header: 'Other',
      options: [
        { label: 'No', description: 'no' },
        { label: 'Yes', description: 'yes' },
      ],
      multiSelect: false,
    },
  ],
}

function answersFor(canonicalQuestions) {
  const ids = canonicalQuestions.map((q) => q.id)
  return {
    answers: [
      { id: ids[2], selected: [], custom: 'My own answer' },
      { id: ids[0], selected: ['Alpha'] },
      { id: ids[1], selected: ['One', 'Three'] },
    ],
  }
}

test('Question Bridge answer mapping: question.id correlation, multi-select join, custom text override', () => {
  const questions = [
    { id: 'q_a', question: 'Choose a letter?', options: [ { label: 'Alpha' }, { label: 'Beta' } ] },
    { id: 'q_b', question: 'Pick many?', options: [{ label: 'One' }, { label: 'Two' }, { label: 'Three' }], multiSelect: true },
    { id: 'q_c', question: 'Anything else?', options: [{ label: 'No' }, { label: 'Yes' }] },
  ]
  // Deliberately out of order: answers correlate by question.id, never by position.
  const mapped = mapClaudeQuestionAnswers(answersFor(questions).answers, questions)
  assert.deepEqual(mapped, {
    'Choose a letter?': 'Alpha',
    'Pick many?': 'One, Three',
    'Anything else?': 'My own answer',
  })
})

async function setupHost(fakeOptions = {}, pluginOptions = {}) {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const askCalls = []
  let onAsk = async (payload) => answersFor(payload.questions)
  const userQuestions = {
    ask: async (payload) => {
      askCalls.push(payload)
      return onAsk(payload)
    },
    askTimed: () => { throw new Error('askTimed must not be used by the blocking Claude bridge') },
  }
  host.ctx.provide('userQuestions', userQuestions)
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-claude-q-'))
  const mounted = await host.mountPlugin({
    claude: {
      sdk,
      ...(pluginOptions.queryOptions === undefined ? {} : { queryOptions: pluginOptions.queryOptions }),
    },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  return { host, dock, sdk, askCalls, setOnAsk: (fn) => { onAsk = fn }, root }
}

async function createClaudeSession(host, dock, id) {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model: 'ping' },
  })
}

dshTest('B3 AskUserQuestion: canUseTool intercepts, DSH ctx.userQuestions.ask answers, SDK gets {behavior:allow, updatedInput:{answers}}', async () => {
  const { host, dock, sdk, askCalls } = await setupHost({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      const tool = await call.runTool({
        name: 'AskUserQuestion',
        input: ASK_INPUT,
        execute: async ({ input }) => JSON.stringify(input.answers),
      })
      call.streamText('QUESTION_DONE')
      call.pushAssistant('QUESTION_DONE')
      call.pushResult({ result: 'QUESTION_DONE' })
      call.end()
      call.questionTool = tool
    },
  })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-q-single')
    handle.agent.followup(host.userMessage('ask me a question'))
    await handle.agent.whenIdle()
    assert.equal(askCalls.length, 1, 'one DSH question request, no double UI')
    const payload = askCalls[0]
    assert.equal(payload.agent, handle.agent, 'the exact live facade is passed as agent')
    assert.ok(payload.signal instanceof AbortSignal)
    assert.equal(payload.timeoutMs, undefined, '0.4 keys the card by tool call instead of a host timeout')
    assert.equal(typeof payload.wait?.callId, 'string')
    assert.ok(payload.wait.callId.length > 0)
    assert.deepEqual(payload.questions.map((q) => q.id), ['q_0', 'q_1', 'q_2'])
    assert.equal(payload.questions[0].question, 'Choose a letter?')
    assert.equal(payload.questions[0].header, 'Letter')
    assert.equal(payload.questions[0].multiSelect, false)
    assert.equal(payload.questions[1].multiSelect, true)
    assert.deepEqual(payload.questions[1].options.map((o) => o.label), ['One', 'Two', 'Three'])
    const call = sdk.calls[0]
    assert.equal(call.permissionCalls.length, 1)
    const permission = call.permissionCalls[0]
    assert.equal(permission.toolName, 'AskUserQuestion')
    assert.equal(permission.result.behavior, 'allow')
    assert.deepEqual(permission.result.updatedInput.answers, {
      'Choose a letter?': 'Alpha',
      'Pick many?': 'One, Three',
      'Anything else?': 'My own answer',
    })
    assert.deepEqual(permission.result.updatedInput.questions, ASK_INPUT.questions, 'original input is preserved')
    assert.equal(permission.result.toolUseID, call.tools[0].id)
    assert.equal(call.tools[0].executed, true, 'the fake SDK runs the tool after allow')
    assert.equal(call.tools[0].output, JSON.stringify(permission.result.updatedInput.answers))
    const adapter = handle.runtime.ctx.adapter
    const required = adapter.canonicalEvents.filter((e) => e.type === 'user.question.required')
    const answered = adapter.canonicalEvents.filter((e) => e.type === 'user.question.answered')
    assert.equal(required.length, 1)
    assert.equal(answered.length, 1)
    assert.equal(typeof required[0].payload.requestId, 'string')
    assert.equal(required[0].payload.callId, call.tools[0].id)
    assert.equal(required[0].payload.questions.length, 3)
    assert.equal(answered[0].payload.requestId, required[0].payload.requestId)
    assert.equal(answered[0].payload.outcome, 'answered')
    const control = eventsOf(handle.agent, CLAUDE_CONTROL_RECORD_TYPE)
    assert.ok(control.some((e) => e.data?.canonical === 'user.question.required'))
    assert.ok(control.some((e) => e.data?.canonical === 'user.question.answered'))
    const questionRecords = eventsOf(handle.agent, CLAUDE_QUESTION_RECORD_TYPE)
    assert.equal(questionRecords.length, 2)
    const requiredRecord = questionRecords.find((e) => e.data.kind === 'user.question.required')
    const answeredRecord = questionRecords.find((e) => e.data.kind === 'user.question.answered')
    assert.deepEqual(requiredRecord.data.questions.map((q) => q.id), ['q_0', 'q_1', 'q_2'])
    assert.equal(answeredRecord.data.outcome, 'answered')
    assert.equal(answeredRecord.data.requestId, requiredRecord.data.requestId)
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'completed')
    assert.equal(handle.runtime.snapshot().approvals.questions.active.length, 0)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('B3 invalid AskUserQuestion shape: fail-closed deny without calling DSH userQuestions', async () => {
  const { host, dock, sdk, askCalls } = await setupHost({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      await call.runTool({ name: 'AskUserQuestion', input: { questions: [] } })
      call.pushAssistant('AFTER_DENY')
      call.pushResult({ result: 'AFTER_DENY' })
      call.end()
    },
  })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-q-invalid')
    handle.agent.followup(host.userMessage('invalid question yes'))
    await handle.agent.whenIdle()
    assert.equal(askCalls.length, 0)
    const permission = sdk.calls[0].permissionCalls[0]
    assert.equal(permission.result.behavior, 'deny')
    assert.match(permission.result.message, /whitelist/)
    assert.equal(sdk.calls[0].tools[0].executed, false)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('B3 timeout: DSH ask times out, SDK receives deny, canonical outcome timeout and turn still completes', async () => {
  const { host, dock, sdk, askCalls, setOnAsk } = await setupHost({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      await call.runTool({ name: 'AskUserQuestion', input: ASK_INPUT })
      call.pushAssistant('TIMEOUT_DONE')
      call.pushResult({ result: 'TIMEOUT_DONE' })
      call.end()
    },
  }, { queryOptions: { questionTimeoutMs: 60 } })
  setOnAsk((payload) => new Promise((resolve, reject) => {
    if (payload.signal.aborted) return reject(new Error('ASK_TIMED_OUT'))
    payload.signal.addEventListener('abort', () => reject(new Error('ASK_TIMED_OUT')), { once: true })
  }))
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-q-timeout')
    handle.agent.followup(host.userMessage('timeout question'))
    await handle.agent.whenIdle()
    assert.equal(askCalls.length, 1)
    const permission = sdk.calls[0].permissionCalls[0]
    assert.equal(permission.result.behavior, 'deny')
    assert.match(permission.result.message, /timed out/)
    const adapter = handle.runtime.ctx.adapter
    const answered = adapter.canonicalEvents.filter((e) => e.type === 'user.question.answered')
    assert.equal(answered.length, 1)
    assert.equal(answered[0].payload.outcome, 'timeout')
    const rejection = adapter.canonicalEvents.find((e) => e.type === 'driver.raw' && e.native?.type === 'ask_user_question.rejected')
    assert.equal(rejection?.native?.raw?.reason, 'timeout')
    assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.kind, 'completed')
    assert.equal(handle.runtime.snapshot().approvals.questions.active.length, 0)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('B3 cancel: interrupt aborts the pending DSH question, denies the SDK and closes the turn before idling', async () => {
  let releaseAsk
  const { host, dock, sdk, askCalls, setOnAsk } = await setupHost({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      call.streamText('WAITING')
      // Simulates the SDK invoking canUseTool(AskUserQuestion) then waiting on it.
      void call.askPermission('AskUserQuestion', ASK_INPUT, { toolUseID: 'toolu_question_cancel' })
      await new Promise((resolve) => { releaseAsk = resolve })
    },
  })
  setOnAsk((payload) => new Promise((resolve, reject) => {
    payload.signal.addEventListener('abort', () => reject(new Error('ASK_CANCELLED')), { once: true })
  }))
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-q-cancel')
    handle.agent.followup(host.userMessage('cancel question'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && askCalls.length === 1))
    assert.equal(handle.runtime.snapshot().approvals.questions.active.length, 1)
    const askSignal = askCalls[0].signal
    assert.equal(askSignal.aborted, false)
    await handle.runtime.interrupt()
    await handle.agent.whenIdle()
    assert.equal(askSignal.aborted, true, 'interrupt cancels the shared question bridge signal')
    assert.equal(handle.runtime.snapshot().approvals.questions.active.length, 0)
    const permission = sdk.calls[0].permissionCalls[0]
    assert.equal(permission.result.behavior, 'deny')
    assert.match(permission.result.message, /cancelled/)
    const answered = handle.runtime.ctx.adapter.canonicalEvents.filter((e) => e.type === 'user.question.answered')
    assert.equal(answered.length, 1)
    assert.equal(answered[0].payload.outcome, 'cancelled')
    const rejection = handle.runtime.ctx.adapter.canonicalEvents.find((e) => e.type === 'driver.raw' && e.native?.type === 'ask_user_question.rejected')
    assert.equal(rejection?.native?.raw?.reason, 'cancelled')
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'aborted')
    assert.ok(eventsOf(handle.agent, CLAUDE_QUESTION_RECORD_TYPE).some((e) => e.data.kind === 'user.question.answered' && e.data.outcome === 'cancelled'))
    releaseAsk?.()
  } finally {
    releaseAsk?.()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('B3 concurrency: two AskUserQuestion calls in one turn stay isolated by requestId/callId', async () => {
  const bothAsked = Promise.withResolvers()
  const pending = []
  const { host, dock, sdk, askCalls, setOnAsk } = await setupHost({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      const q1 = { questions: [{ question: 'First?', header: 'A', options: [{ label: 'a1', description: 'a' }, { label: 'a2', description: 'b' }], multiSelect: false }] }
      const q2 = { questions: [{ question: 'Second?', header: 'B', options: [{ label: 'b1', description: 'a' }, { label: 'b2', description: 'b' }], multiSelect: false }] }
      const first = call.askPermission('AskUserQuestion', q1, { toolUseID: 'toolu_q1', requestId: 'req_q1' })
      const second = call.askPermission('AskUserQuestion', q2, { toolUseID: 'toolu_q2', requestId: 'req_q2' })
      call.questionResults = await Promise.all([first, second])
      call.pushAssistant('BOTH_ANSWERED')
      call.pushResult({ result: 'BOTH_ANSWERED' })
      call.end()
    },
  })
  setOnAsk((payload) => new Promise((resolve) => {
    pending.push({ payload, resolve })
    if (pending.length === 2) bothAsked.resolve()
  }))
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-q-concurrent')
    handle.agent.followup(host.userMessage('two questions'))
    await bothAsked.promise
    assert.equal(askCalls.length, 2, 'both questions are in flight concurrently')
    const requiredSoFar = handle.runtime.ctx.adapter.canonicalEvents.filter((e) => e.type === 'user.question.required')
    assert.equal(requiredSoFar.length, 2)
    assert.notEqual(requiredSoFar[0].payload.requestId, requiredSoFar[1].payload.requestId, 'bridge allocates distinct requestIds')
    assert.deepEqual(askCalls.map((p) => p.questions[0].question).sort(), ['First?', 'Second?'])
    // Answer the second request before the first: correlation must not rely on order.
    const secondEntry = pending.find((entry) => entry.payload.questions[0].question === 'Second?')
    const firstEntry = pending.find((entry) => entry.payload.questions[0].question === 'First?')
    secondEntry.resolve({ answers: [{ id: secondEntry.payload.questions[0].id, selected: ['b2'] }] })
    await sleep(20)
    firstEntry.resolve({ answers: [{ id: firstEntry.payload.questions[0].id, selected: ['a1'] }] })
    await handle.agent.whenIdle()
    const call = sdk.calls[0]
    const q1Result = call.permissionCalls.find((p) => p.toolUseID === 'toolu_q1').result
    const q2Result = call.permissionCalls.find((p) => p.toolUseID === 'toolu_q2').result
    assert.deepEqual(q1Result.updatedInput.answers, { 'First?': 'a1' })
    assert.deepEqual(q2Result.updatedInput.answers, { 'Second?': 'b2' })
    assert.equal(q1Result.toolUseID, 'toolu_q1')
    assert.equal(q2Result.toolUseID, 'toolu_q2')
    const adapter = handle.runtime.ctx.adapter
    const required = adapter.canonicalEvents.filter((e) => e.type === 'user.question.required')
    assert.equal(required.length, 2)
    assert.deepEqual(required.map((e) => e.payload.callId).sort(), ['toolu_q1', 'toolu_q2'])
    assert.equal(new Set(required.map((e) => e.payload.requestId)).size, 2)
    assert.equal(eventsOf(handle.agent, CLAUDE_QUESTION_RECORD_TYPE).length, 4)
    assert.equal(eventsOf(handle.agent, CLAUDE_QUESTION_RECORD_TYPE).filter((e) => e.data.kind === 'user.question.answered').length, 2)
    assert.equal(handle.runtime.snapshot().approvals.questions.active.length, 0)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('B3 pending: an askTimed-style pending result becomes an observable denial, never an answered question', async () => {
  const { host, dock, sdk, askCalls, setOnAsk } = await setupHost({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      await call.runTool({ name: 'AskUserQuestion', input: ASK_INPUT })
      call.pushAssistant('PENDING_DENIED')
      call.pushResult({ result: 'PENDING_DENIED' })
      call.end()
    },
  })
  setOnAsk(() => ({ pending: true }))
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-q-pending')
    handle.agent.followup(host.userMessage('pending question'))
    await handle.agent.whenIdle()
    assert.equal(askCalls.length, 1)
    const permission = sdk.calls[0].permissionCalls[0]
    assert.equal(permission.result.behavior, 'deny')
    assert.match(permission.result.message, /Timed question waits are not supported/)
    assert.equal(sdk.calls[0].tools[0].executed, false)
    const adapter = handle.runtime.ctx.adapter
    const rejection = adapter.canonicalEvents.find((e) => e.type === 'driver.raw' && e.native?.type === 'ask_user_question.rejected')
    assert.equal(rejection?.native?.raw?.reason, 'pending-unsupported')
    const answered = adapter.canonicalEvents.filter((e) => e.type === 'user.question.answered')
    assert.equal(answered.length, 1)
    assert.equal(answered[0].payload.outcome, 'continued')
    assert.equal(handle.runtime.snapshot().approvals.questions.active.length, 0)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('B3 unavailable: NO_PROVIDER is classified as its own internal reason, SDK denied', async () => {
  const { host, dock, sdk, setOnAsk } = await setupHost({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      await call.runTool({ name: 'AskUserQuestion', input: ASK_INPUT })
      call.pushAssistant('UNAVAILABLE_DENIED')
      call.pushResult({ result: 'UNAVAILABLE_DENIED' })
      call.end()
    },
  })
  setOnAsk(() => { throw Object.assign(new Error('no user-questions answerer'), { code: 'NO_PROVIDER' }) })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-q-unavailable')
    handle.agent.followup(host.userMessage('unavailable question'))
    await handle.agent.whenIdle()
    const permission = sdk.calls[0].permissionCalls[0]
    assert.equal(permission.result.behavior, 'deny')
    assert.match(permission.result.message, /unavailable/)
    const adapter = handle.runtime.ctx.adapter
    const rejection = adapter.canonicalEvents.find((e) => e.type === 'driver.raw' && e.native?.type === 'ask_user_question.rejected')
    assert.equal(rejection?.native?.raw?.reason, 'unavailable')
    assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.kind, 'completed')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
