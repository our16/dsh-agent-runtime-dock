import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, extractPromptText, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const {
  CLAUDE_LIFECYCLE_RECORD_TYPE,
  CLAUDE_RAW_RECORD_TYPE,
} = await import('../../src/drivers/claude/event-adapter.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  return predicate()
}

async function setupHost(fakeOptions) {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4claude-task-notice-'))
  const mounted = await host.mountPlugin({
    claude: { sdk },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  return { host, sdk, dock: host.ctx.get('agentRuntimeDock') }
}

async function createClaudeSession(host, dock, id) {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model: 'ping' },
  })
}

dshTest('B2 resume: task-notification result does not end the DSH turn before the queued prompt completes', async () => {
  const { host, sdk, dock } = await setupHost({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      if (sdk.calls.length === 1) {
        call.streamText('FIRST_TURN_REPLY')
        call.pushAssistant('FIRST_TURN_REPLY')
        call.pushResult({ result: 'FIRST_TURN_REPLY' })
        call.end()
        return
      }
      // Resumed query: Claude Code first drains unfinished background task
      // notifications as its own system turn and emits a zero-turn result.
      call.push({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task-bg-1',
        tool_use_id: 'call_bg_1',
        status: 'stopped',
        reason: 'unfinished_at_resume',
        summary: "Background shell command didn't finish before the previous session ended",
        uuid: 'task-notification-1',
        session_id: call.sessionId,
      })
      call.push({
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: 50,
        duration_api_ms: 0,
        num_turns: 0,
        result: '',
        stop_reason: null,
        total_cost_usd: 13.79,
        usage: { input_tokens: 0, output_tokens: 0 },
        modelUsage: {},
        permission_denials: [],
        origin: { kind: 'task-notification' },
        queued_turn_count: 0,
        result_index: 0,
        uuid: 'task-notification-result-1',
        session_id: call.sessionId,
      })
      // The user's queued prompt runs next in this same query.
      call.streamText('RESUMED_AFTER_NOTIFICATION')
      call.pushAssistant('RESUMED_AFTER_NOTIFICATION', { messageId: 'msg_real_after_notification' })
      call.pushResult({ result: 'RESUMED_AFTER_NOTIFICATION', num_turns: 1, result_index: 1 })
      call.end()
    },
  })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-task-notification-turn')
    handle.agent.followup(host.userMessage('first task'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)

    handle.agent.followup(host.userMessage('继续任务'))
    await handle.agent.whenIdle()

    assert.equal(sdk.calls.length, 2, 'the queued prompt must be served by the same resumed query, not dropped')
    const turnEnds = eventsOf(handle.agent, 'turn/end')
    assert.deepEqual(turnEnds.map((event) => event.data.turn), [1, 2])
    assert.deepEqual(turnEnds[1].data.reason, { kind: 'completed' })
    const assistant = eventsOf(handle.agent, 'assistant/message').filter((event) => event.data.turn === 2)
    assert.equal(assistant.length, 1, 'the reply to the queued prompt must be projected once')
    assert.deepEqual(assistant[0].data.message.content.map((block) => block.type), ['text'])
    assert.equal(assistant[0].data.message.content[0].text, 'RESUMED_AFTER_NOTIFICATION')
    assert.equal(
      eventsOf(handle.agent, CLAUDE_LIFECYCLE_RECORD_TYPE).filter((event) => event.data?.kind === 'turn.completed').length,
      2,
      'only the real user-prompt results may close a DSH turn',
    )
    const rawRecords = eventsOf(handle.agent, CLAUDE_RAW_RECORD_TYPE)
    const internalResult = rawRecords.find((event) => {
      if (event.data?.type !== 'result.success') return false
      try { return JSON.parse(event.data.data).origin?.kind === 'task-notification' } catch { return false }
    })
    assert.ok(internalResult, 'the internal result is retained as a diagnostic raw record')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('B2 steer: a queued-turn result keeps the DSH turn and query open until the steered prompt replies', async () => {
  const steerGate = Promise.withResolvers()
  const { host, sdk, dock } = await setupHost({
    onPrompt: async (message, call) => {
      if (message.priority !== 'now') return
      // Priority-now steer aborts the in-flight response: Claude Code emits a
      // result with the steered prompt still queued, then runs it in the same
      // query and emits a second result.
      call.pushResult({
        result: '',
        num_turns: 1,
        stop_reason: 'tool_use',
        terminal_reason: 'aborted_streaming',
        queued_turn_count: 1,
        result_index: 0,
      })
      call.streamText('STEERED_REPLY')
      call.pushAssistant('STEERED_REPLY', { messageId: 'msg_after_steer' })
      call.pushResult({ result: 'STEERED_REPLY', num_turns: 2, queued_turn_count: 0, result_index: 1 })
      steerGate.resolve()
    },
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      await steerGate.promise
      if (!call.closed) call.end()
    },
  })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-steer-queued-turn')
    handle.agent.followup(host.userMessage('B2_STEER initial'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && sdk.calls[0].prompts.length === 1))
    const receipt = await handle.runtime.steer({ message: host.userMessage('先看模拟器再继续'), deadlineMs: 2000 })
    assert.equal(receipt.delivered, true)
    await handle.agent.whenIdle()

    assert.equal(sdk.calls.length, 1, 'the steered prompt must run in the same query, not a second query')
    assert.equal(extractPromptText(sdk.calls[0].prompts[1]), '先看模拟器再继续')
    const turnEnds = eventsOf(handle.agent, 'turn/end')
    assert.equal(turnEnds.length, 1)
    assert.deepEqual(turnEnds[0].data.reason, { kind: 'completed' })
    const assistant = eventsOf(handle.agent, 'assistant/message')
    assert.equal(assistant.length, 1, 'the reply to the steered prompt must be projected once')
    assert.equal(assistant[0].data.message.content.map((block) => block.type === 'text' ? block.text : block.type).join(''), 'STEERED_REPLY')
    assert.equal(
      eventsOf(handle.agent, CLAUDE_LIFECYCLE_RECORD_TYPE).filter((event) => event.data?.kind === 'turn.completed').length,
      1,
      'the intermediate queued-turn result must not close the DSH turn',
    )
    const intermediate = eventsOf(handle.agent, CLAUDE_RAW_RECORD_TYPE).find((event) => {
      if (event.data?.type !== 'result.success') return false
      try {
        const data = JSON.parse(event.data.data)
        return data.queued_turn_count === 1 && data.terminal_reason === 'aborted_streaming'
      } catch { return false }
    })
    assert.ok(intermediate, 'the intermediate result is retained as a diagnostic raw record')
  } finally {
    steerGate.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('B2 steer: consecutive priority-now pushes survive the intermediate error_during_execution queued result', async () => {
  const finished = Promise.withResolvers()
  const steers = []
  const { host, sdk, dock } = await setupHost({
    onPrompt: async (message, call) => {
      if (message.priority !== 'now') return
      steers.push(extractPromptText(message))
      if (steers.length === 1) {
        // First priority-now steer aborts the in-flight stream; Claude Code
        // leaves the steered prompt queued and emits a success result with
        // queued_turn_count 1 before re-initializing the stream.
        call.pushResult({
          result: '',
          num_turns: 1,
          stop_reason: 'tool_use',
          terminal_reason: 'aborted_streaming',
          queued_turn_count: 1,
          result_index: 0,
        })
        call.pushInit()
        return
      }
      // A second priority-now steer arrives while the CLI is between the
      // aborted stream and the queued human prompt: it emits an intermediate
      // error_during_execution result whose queued_turn_count is still 1 and
      // whose origin is the human steer, then runs the queued prompt.
      call.pushErrorResult({
        errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'],
        stop_reason: null,
        terminal_reason: 'aborted_streaming',
        queued_turn_count: 1,
        origin: { kind: 'human' },
        result_index: 1,
      })
      call.streamText('AFTER_TWO_STEERS')
      call.pushAssistant('AFTER_TWO_STEERS', { messageId: 'msg_after_two_steers' })
      call.pushResult({
        result: 'AFTER_TWO_STEERS',
        num_turns: 2,
        queued_turn_count: 0,
        result_index: 2,
      })
      finished.resolve()
    },
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      await finished.promise
      if (!call.closed) call.end()
    },
  })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-two-steers')
    handle.agent.followup(host.userMessage('TWO_STEERS initial'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && sdk.calls[0].prompts.length === 1))

    const first = await handle.runtime.steer({ message: host.userMessage('FIRST_STEER'), deadlineMs: 2000 })
    assert.equal(first.delivered, true)
    assert.ok(await waitFor(() => sdk.calls[0].prompts.length === 2))
    const second = await handle.runtime.steer({ message: host.userMessage('SECOND_STEER'), deadlineMs: 2000 })
    assert.equal(second.delivered, true)
    await handle.agent.whenIdle()

    assert.equal(sdk.calls.length, 1, 'both steers stay inside the same SDK query')
    assert.deepEqual(steers, ['FIRST_STEER', 'SECOND_STEER'])
    const turnEnds = eventsOf(handle.agent, 'turn/end')
    assert.equal(turnEnds.length, 1)
    assert.deepEqual(turnEnds[0].data.reason, { kind: 'completed' })
    const assistant = eventsOf(handle.agent, 'assistant/message')
    assert.equal(assistant.length, 1)
    assert.equal(
      assistant[0].data.message.content.map((block) => block.type === 'text' ? block.text : block.type).join(''),
      'AFTER_TWO_STEERS',
    )
    const lifecycle = eventsOf(handle.agent, CLAUDE_LIFECYCLE_RECORD_TYPE)
    assert.equal(
      lifecycle.filter((event) => event.data?.kind === 'turn.completed').length,
      1,
      'intermediate results must not close the DSH turn with an error',
    )
    const raw = eventsOf(handle.agent, CLAUDE_RAW_RECORD_TYPE)
    const intermediate = raw.find((event) => {
      if (event.data?.type !== 'result.error_during_execution') return false
      try {
        const data = JSON.parse(event.data.data)
        return data.queued_turn_count === 1 && data.errors?.[0]?.includes('[ede_diagnostic]')
      } catch { return false }
    })
    assert.ok(intermediate, 'the intermediate error result is retained as a diagnostic raw record')
  } finally {
    finished.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
