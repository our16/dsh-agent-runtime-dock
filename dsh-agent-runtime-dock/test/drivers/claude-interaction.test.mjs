import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, extractPromptText, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const { ClaudePromptStream, buildClaudeQueryOptions } = await import('../../src/drivers/claude/sdk-client.mjs')
const { CLAUDE_CONTROL_RECORD_TYPE } = await import('../../src/drivers/claude/event-adapter.mjs')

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

async function setupHost(fakeOptions = {}, pluginOptions = {}) {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-claude-int-'))
  const mounted = await host.mountPlugin({
    claude: {
      sdk,
      ...(pluginOptions.queryOptions === undefined ? {} : { queryOptions: pluginOptions.queryOptions }),
    },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  return { host, dock, sdk, root }
}

async function createClaudeSession(host, dock, id) {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model: 'ping' },
  })
}

/* ------------------------------------------------------------------ */
/* SDK prompt-stream unit contract                                    */
/* ------------------------------------------------------------------ */

test('ClaudePromptStream: initial prompt, priority now/later pushes, ack on consumption, close settles pending', async () => {
  const abort = new AbortController()
  const stream = new ClaudePromptStream([{ type: 'text', text: 'initial' }], { signal: abort.signal })
  const first = await stream.next()
  assert.equal(first.done, false)
  assert.equal(extractPromptText(first.value), 'initial')
  assert.equal(first.value.priority, undefined, 'initial prompt keeps SDK default priority')
  const steerAck = stream.push([{ type: 'text', text: 'steer me' }], { priority: 'now', origin: { kind: 'human' }, metadata: { requestId: 'r1', mode: 'steer' } })
  const injectAck = stream.push([{ type: 'text', text: 'inject me' }], { priority: 'later', origin: { kind: 'human' }, metadata: { requestId: 'r2', mode: 'inject' } })
  let acked = false
  void steerAck.then(() => { acked = true })
  await sleep(10)
  assert.equal(acked, false, 'push is acknowledged only when the SDK consumes it')
  const second = await stream.next()
  assert.equal(extractPromptText(second.value), 'steer me')
  assert.equal(second.value.priority, 'now')
  assert.deepEqual(second.value.origin, { kind: 'human' })
  assert.equal((await steerAck).metadata.requestId, 'r1')
  const third = await stream.next()
  assert.equal(extractPromptText(third.value), 'inject me')
  assert.equal(third.value.priority, 'later')
  assert.equal((await injectAck).metadata.mode, 'inject')
  assert.deepEqual(stream.deliveries.map((d) => d.requestId), ['r1', 'r2'])
  const pending = stream.push([{ type: 'text', text: 'never consumed' }], { priority: 'now' })
  stream.close('test-close')
  await assert.rejects(() => pending, /closed/)
  assert.equal((await stream.next()).done, true)
  assert.throws(() => stream.push('x', { priority: 'invalid' }))
  await assert.rejects(() => stream.push('x'), /closed/)
})

test('ClaudePromptStream: cancelPending removes a queued delivery so it cannot reach the SDK late', async () => {
  const stream = new ClaudePromptStream('initial')
  await stream.next()
  const ack = stream.push([{ type: 'text', text: 'late' }], { priority: 'now', metadata: { requestId: 'late-1' } })
  assert.equal(stream.cancelPending((meta) => meta.requestId === 'late-1'), 1)
  await assert.rejects(() => ack, /cancelled/)
  const never = stream.push([{ type: 'text', text: 'kept' }], { priority: 'later', metadata: { requestId: 'kept-1' } })
  assert.equal(stream.cancelPending((meta) => meta.requestId === 'missing'), 0)
  const next = await stream.next()
  assert.equal(extractPromptText(next.value), 'kept')
  await never
});

test('buildClaudeQueryOptions: keeps settingSources [] and rejects unwhitelisted extension shapes', () => {
  assert.deepEqual(buildClaudeQueryOptions({}).settingSources, [])
  assert.throws(() => buildClaudeQueryOptions({ settingSources: ['user'] }), (error) => error?.code === 'CLAUDE_EXTENSION_FORBIDDEN')
  assert.throws(() => buildClaudeQueryOptions({ hooks: { PreToolUse: [{ hooks: [() => {}] }] } }), (error) => error?.code === 'CLAUDE_EXTENSION_FORBIDDEN')
})

/* ------------------------------------------------------------------ */
/* Real DSH host + fake SDK: deadlines and settled interactions       */
/* ------------------------------------------------------------------ */

dshTest('B2 steer deadline: unacknowledged push times out, is cancelled from the queue and never reaches the SDK late', async () => {
  const promptGate = Promise.withResolvers()
  const turnGate = Promise.withResolvers()
  const { host, dock, sdk } = await setupHost({
    // The fake SDK does not pull the next prompt while onPrompt is pending, so a
    // pushed steer cannot be acknowledged until promptGate resolves.
    onPrompt: async (message) => {
      if (extractPromptText(message) === 'B2_SLOW initial') await promptGate.promise
    },
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      call.streamText('SLOW_')
      await turnGate.promise
      call.streamText('DONE', { index: 1 })
      call.pushAssistant('SLOW_DONE')
      call.pushResult({ result: 'SLOW_DONE' })
      call.end()
    },
  }, { queryOptions: { steerTimeoutMs: 80 } })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-b2-timeout')
    handle.agent.followup(host.userMessage('B2_SLOW initial'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && handle.runtime.snapshot().queryActive === true))
    const started = Date.now()
    await assert.rejects(
      () => handle.runtime.steer({ message: host.userMessage('too late'), deadlineMs: 80 }),
      (error) => error?.code === 'CLAUDE_STEER_TIMEOUT' && error.details?.deadlineMs === 80,
    )
    assert.ok(Date.now() - started < 1500)
    assert.equal(handle.runtime.snapshot().interactions[0].status, 'timed-out')
    assert.equal(handle.agent.status, 'running', 'a timed-out steer must not abort the active turn')
    const settled = handle.agent.session.snapshotEvents().filter((e) =>
      e.type === 'plugin:agent-driver/claude-raw' && e.data?.type === 'driver.interaction.settled')
    assert.equal(settled.length, 1)
    const settledPayload = JSON.parse(settled[0].data.data)
    assert.equal(settledPayload.status, 'timed-out')
    assert.equal(settledPayload.requestId, handle.runtime.snapshot().interactions[0].requestId)
    // Release the prompt consumer: the cancelled delivery must not be pulled late.
    promptGate.resolve()
    await sleep(40)
    assert.equal(sdk.calls[0].prompts.length, 1, 'timed-out steer must never reach the SDK after its deadline')
    turnGate.resolve()
    await handle.agent.whenIdle()
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end')[0].data.reason, { kind: 'completed' })
    assert.equal(handle.runtime.ctx.adapter.canonicalEvents.filter((e) => e.type === 'input.steered').length, 0)
  } finally {
    promptGate.resolve()
    turnGate.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('B2 interrupt settles pending steer/inject as cancelled before turn/end and rejects their promises', async () => {
  const promptGate = Promise.withResolvers()
  const turnGate = Promise.withResolvers()
  const { host, dock, sdk } = await setupHost({
    onPrompt: async (message) => {
      if (extractPromptText(message) === 'B2_BLOCK initial') await promptGate.promise
    },
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      call.streamText('SLOW_')
      await turnGate.promise
      if (!call.closed) {
        call.pushAssistant('SLOW_DONE')
        call.pushResult({ result: 'SLOW_DONE' })
        call.end()
      }
    },
  })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-b2-settle')
    handle.agent.followup(host.userMessage('B2_BLOCK initial'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && handle.runtime.snapshot().queryActive === true))
    const steer = handle.runtime.steer({ message: host.userMessage('pending steer'), deadlineMs: 5000 })
    const inject = handle.runtime.inject({ message: host.userMessage('pending inject'), deadlineMs: 5000 })
    await sleep(20)
    assert.equal(handle.runtime.snapshot().interactions.length, 2)
    assert.ok(handle.runtime.snapshot().interactions.every((i) => i.status === 'delivering'))
    await handle.runtime.interrupt()
    await assert.rejects(() => steer, (error) => error?.code === 'DRIVER_CAPABILITY_UNSUPPORTED')
    await assert.rejects(() => inject, (error) => error?.code === 'DRIVER_CAPABILITY_UNSUPPORTED')
    await handle.agent.whenIdle()
    assert.ok(handle.runtime.snapshot().interactions.every((i) => i.status === 'cancelled'))
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'aborted')
    assert.equal(handle.runtime.ctx.adapter.canonicalEvents.filter((e) => e.type === 'input.steered').length, 0)
    assert.equal(sdk.calls[0].prompts.length, 1)
    // Turn boundary: a new turn builds a brand new query and prompt stream.
    handle.agent.followup(host.userMessage('B2_AFTER second turn'))
    assert.ok(await waitFor(() => sdk.calls.length === 2))
    turnGate.resolve()
    await handle.agent.whenIdle()
    assert.equal(extractPromptText(sdk.calls[1].prompts[0]), 'B2_AFTER second turn')
    assert.equal(sdk.calls[1].prompts.length, 1)
  } finally {
    promptGate.resolve()
    turnGate.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('B2 scope guards: steer/inject require the exact active turnId and never affect a later turn', async () => {
  const gate = Promise.withResolvers()
  const { host, dock, sdk } = await setupHost({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      call.streamText('RUNNING_')
      await gate.promise
      call.pushAssistant('RUNNING_DONE')
      call.pushResult({ result: 'RUNNING_DONE' })
      call.end()
    },
  })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-b2-guards')
    handle.agent.followup(host.userMessage('B2_GUARD turn one'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && handle.runtime.snapshot().queryActive === true))
    const activeTurnId = handle.runtime.snapshot().activeTurnId
    await assert.rejects(
      () => handle.runtime.steer({ message: host.userMessage('wrong turn'), turnId: activeTurnId + 1 }),
      (error) => error?.code === 'DRIVER_CAPABILITY_UNSUPPORTED' && error.details?.activeTurnId === activeTurnId,
    )
    assert.equal(sdk.calls[0].prompts.length, 1, 'a mismatched turnId is rejected before any push')
    // Facade steer input is { text, message, blocks }; text alone still works.
    const receipt = await handle.runtime.inject({ text: 'text-only inject', turnId: String(activeTurnId), deadlineMs: 1000 })
    assert.equal(receipt.delivered, true)
    assert.equal(receipt.mode, 'inject')
    assert.equal(receipt.priority, 'later')
    assert.equal(receipt.steerSeq, 1)
    assert.ok(await waitFor(() => sdk.calls[0].prompts.length === 2))
    assert.equal(extractPromptText(sdk.calls[0].prompts[1]), 'text-only inject')
    gate.resolve()
    await handle.agent.whenIdle()
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end')[0].data.reason, { kind: 'completed' })
    const steered = handle.runtime.ctx.adapter.canonicalEvents.filter((e) => e.type === 'input.steered')
    assert.equal(steered.length, 1)
    assert.equal(steered[0].payload.turnId, String(activeTurnId))
    assert.equal(steered[0].payload.mode, 'inject')
    const control = handle.agent.session.snapshotEvents().filter((e) =>
      e.type === CLAUDE_CONTROL_RECORD_TYPE && e.data?.canonical === 'input.steered')
    assert.equal(control.length, 1)
    // Next turn is a fresh query + fresh steer sequence; no stale interactions survive.
    handle.agent.followup(host.userMessage('B2_GUARD turn two'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    assert.equal(handle.runtime.snapshot().steerSeq, 0)
    assert.equal(sdk.calls[1].prompts.length, 1)
    assert.equal(extractPromptText(sdk.calls[1].prompts[0]), 'B2_GUARD turn two')
    assert.equal(sdk.calls[1].prompts[0].priority, undefined)
  } finally {
    gate.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
