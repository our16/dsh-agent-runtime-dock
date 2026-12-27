import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const { buildTranscriptView, buildActivityView, correlateHostToolAudit } = await import('../../src/runtime/transcript-projector.mjs')
const { CLAUDE_CONTROL_RECORD_TYPE, CLAUDE_TOOL_RECORD_TYPE, CLAUDE_QUESTION_RECORD_TYPE } = await import('../../src/drivers/claude/event-adapter.mjs')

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
  questions: [{
    question: 'Which branch?',
    header: 'Branch',
    options: [{ label: 'main', description: 'main branch' }, { label: 'dev', description: 'dev branch' }],
    multiSelect: false,
  }],
}

dshTest('B5 Transcript/Activity: durable canonical + plugin records rebuild independently, edge events stay compatible', async () => {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  host.ctx.provide('userQuestions', {
    ask: async ({ questions }) => ({ answers: [{ id: questions[0].id, selected: ['main'] }] }),
  })
  const gate = Promise.withResolvers()
  const sdk = createFakeClaudeSdk({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      call.streamText('B5_START')
      await gate.promise
      // Native tool call + result projected solely as origin:native canonical records.
      call.pushAssistant([{ type: 'tool_use', id: 'toolu_b5_native', name: 'Bash', input: { command: 'echo hi' } }], { stopReason: 'tool_use' })
      call.pushUserToolResult({ toolUseId: 'toolu_b5_native', content: 'hi' })
      await call.askPermission('AskUserQuestion', ASK_INPUT, { toolUseID: 'toolu_b5_question' })
      call.pushAssistant('B5_DONE')
      call.push({ type: 'future_sdk_frame', uuid: 'future-1', details: { shape: 'new' } })
      call.pushResult({ result: 'B5_DONE' })
      call.end()
    },
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-claude-proj-'))
  const mounted = await host.mountPlugin({
    claude: { sdk },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  const id = 'sess-claude-b5-projection'
  dock.selectDriver(id, 'claude')
  let handle
  try {
    handle = await host.ctx.agents.create({
      sessionId: id,
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    handle.agent.followup(host.userMessage('B5 run everything'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && handle.runtime.snapshot().queryActive === true))
    handle.agent.steer(host.userMessage('B5 steer context'))
    assert.ok(await waitFor(() => sdk.calls[0].prompts.length === 2))
    gate.resolve()
    await handle.agent.whenIdle()
    assert.equal(handle.agent.status, 'idle')
    assert.equal(host.agentErrors.length, 0, 'future SDK edge frames must not error the turn')
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
    assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.kind, 'completed')
    const durableEvents = JSON.parse(JSON.stringify(handle.agent.session.snapshotEvents()))
    // Independent rebuild uses only durable events: UI state / live adapter is not consulted.
    const transcriptBefore = buildTranscriptView(durableEvents)
    const activityBefore = buildActivityView(durableEvents)
    assert.equal(transcriptBefore.messages.filter((m) => m.role === 'user').length, 2, 'primary prompt + steered message are both durable user/message events')
    assert.equal(transcriptBefore.messages.filter((m) => m.role === 'assistant').length, 2, 'one assistant message per SDK response/DSH step')
    const transcriptJson = JSON.stringify(transcriptBefore.messages)
    assert.match(transcriptJson, /B5_DONE|B5_START|B5 steer context/)
    assert.match(transcriptJson, /B5 steer context/, 'steered input is visible in the DSH transcript')
    // Native tool lifecycle is rebuildable from the plugin audit records without forging tool/call.
    const toolRecords = durableEvents.filter((e) => e.type === CLAUDE_TOOL_RECORD_TYPE).map((e) => e.data.canonical)
    assert.ok(toolRecords.includes('tool.started'))
    assert.ok(toolRecords.includes('tool.completed'))
    const projectedCall = durableEvents.find((e) => e.type === 'tool/call')
    assert.ok(projectedCall, 'native tool calls are projected as DSH tool/call for visible chat tool cards')
    assert.equal(projectedCall.data.callId, 'claude_toolu_b5_native')
    assert.equal(projectedCall.data.name, 'Bash')
    assert.equal(JSON.parse(projectedCall.data.arguments).command, 'echo hi')
    const projectedResult = durableEvents.find((e) => e.type === 'tool/result' && e.data.message.toolCallId === 'claude_toolu_b5_native')
    assert.ok(projectedResult)
    assert.equal(projectedResult.data.message.content[0].text, 'hi')
    const startedRecord = transcriptBefore.hostToolAudits.find((r) => r.data.canonical === 'tool.started')
    const completedRecord = transcriptBefore.hostToolAudits.find((r) => r.data.canonical === 'tool.completed')
    assert.equal(startedRecord.data.payload.callId, 'claude_toolu_b5_native')
    assert.equal(startedRecord.data.payload.origin, 'native')
    assert.equal(completedRecord.data.payload.callId, 'claude_toolu_b5_native')
    // A native Claude toolu_* id must never be inferred into a DSH Host Tool audit correlation.
    assert.deepEqual(correlateHostToolAudit(durableEvents, 'toolu_b5_native'), [])
    assert.deepEqual(correlateHostToolAudit(durableEvents, 'claude_toolu_b5_native'), [])
    // Question lifecycle is rebuilt from plugin:agent-driver/question records.
    const questionRecords = durableEvents.filter((e) => e.type === CLAUDE_QUESTION_RECORD_TYPE).map((e) => e.data)
    assert.equal(questionRecords.length, 2)
    const required = questionRecords.find((q) => q.kind === 'user.question.required')
    const answered = questionRecords.find((q) => q.kind === 'user.question.answered')
    assert.equal(required.requestId, answered.requestId)
    assert.equal(required.callId, 'toolu_b5_question')
    assert.equal(required.questions[0].id, 'q_0')
    assert.equal(answered.outcome, 'answered')
    assert.deepEqual(answered.answers, [{ id: 'q_0', selected: ['main'] }])
    assert.equal(transcriptBefore.questions.length, 2)
    // Steer delivery is durable as plugin:agent-driver/control (canonical input.steered).
    const steerControls = durableEvents.filter((e) =>
      e.type === CLAUDE_CONTROL_RECORD_TYPE && e.data.canonical === 'input.steered')
    assert.equal(steerControls.length, 1)
    assert.equal(steerControls[0].data.payload.mode, 'steer')
    // Activity timeline rebuild: turn lifecycle, native tools, question, steer and audit records.
    const activityTypes = activityBefore.activities.map((a) => a.type)
    assert.ok(activityTypes.includes('turn/start'))
    assert.ok(activityTypes.includes('turn/end'))
    assert.ok(activityTypes.includes('host-tool.audit'))
    assert.ok(activityBefore.activities.some((a) => a.type === 'plugin:agent-driver/control' && a.data?.canonical === 'input.steered'))
    assert.ok(activityBefore.activities.some((a) => a.type === 'plugin:agent-driver/control' && a.data?.canonical === 'tool.started'))
    assert.ok(activityBefore.activities.some((a) => a.type === 'plugin:agent-driver/control' && a.data?.canonical === 'tool.completed'))
    assert.ok(activityBefore.activities.some((a) => a.type === 'plugin:agent-driver/control' && a.data?.canonical === 'user.question.required'))
    assert.ok(activityBefore.activities.some((a) => a.type === 'plugin:agent-driver/control' && a.data?.canonical === 'user.question.answered'))
    // Edge event preserved losslessly as driver.raw canonical + plugin claude-raw record.
    const rawFuture = handle.runtime.ctx.adapter.canonicalEvents.filter((e) => e.type === 'driver.raw' && e.native?.type === 'future_sdk_frame')
    assert.equal(rawFuture.length, 1)
    assert.equal(JSON.stringify(rawFuture[0].payload).includes('future_sdk_frame'), true)
    const rawRecords = durableEvents.filter((e) => e.type === 'plugin:agent-driver/claude-raw' && e.data?.type === 'future_sdk_frame')
    assert.equal(rawRecords.length, 1)
    // Rebuild after disposal from the persisted snapshot alone is identical (no live state dependency).
    await handle.dispose()
    handle = undefined
    const transcriptAfter = buildTranscriptView(durableEvents)
    const activityAfter = buildActivityView(durableEvents)
    assert.deepEqual(transcriptAfter, transcriptBefore)
    assert.deepEqual(activityAfter, activityBefore)
    assert.equal(activityAfter.eventCount, durableEvents.length)
  } finally {
    gate.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
