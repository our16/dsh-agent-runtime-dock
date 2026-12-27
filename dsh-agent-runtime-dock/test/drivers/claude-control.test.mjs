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
  CLAUDE_CONTROL_RECORD_TYPE,
  CLAUDE_RAW_RECORD_TYPE,
} = await import('../../src/drivers/claude/event-adapter.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}
async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(15)
  }
  return predicate()
}

async function setupHost(fakeOptions = {}, pluginOptions = {}) {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4claude-ctl-'))
  const mounted = await host.mountPlugin({
    claude: {
      sdk,
      ...(pluginOptions.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: pluginOptions.approvalTimeoutMs }),
      ...(pluginOptions.executionTimeoutMs === undefined ? {} : { executionTimeoutMs: pluginOptions.executionTimeoutMs }),
    },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  return { host, dock, sdk, root, driver: dock.getDriver('claude') }
}

async function createClaudeSession(host, dock, id) {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model: 'ping' },
  })
}

function slowOrReply(fakeOptions = {}) {
  return async (call) => {
    await call.firstPrompt.promise
    if (call.promptText.includes('C05_NOINIT_SLOW')) {
      // Delay init as well: session is not established yet and the turn must still abort.
      call.streamText('PRETEXT', { deltas: ['PRETEXT'] })
      await fakeOptions.gate.promise
      return
    }
    call.pushInit()
    if (call.promptText.includes('C05_SLOW')) {
      call.streamText('PARTIAL_', { deltas: ['PARTIAL_'] })
      await fakeOptions.gate.promise
      if (!call.closed) {
        call.streamText('END', { deltas: ['END'], index: 1 })
        call.pushAssistant('PARTIAL_END')
        call.pushResult({ result: 'PARTIAL_END' })
        call.end()
      }
      return
    }
    if (call.promptText.includes('C05_HANG')) {
      // Never yields a result; only abort/close ends the query.
      call.streamText('HANG_PARTIAL', { deltas: ['HANG_PARTIAL'] })
      await fakeOptions.gate.promise
      return
    }
    call.streamText('AFTER_OK')
    call.pushAssistant('AFTER_OK')
    call.pushResult({ result: 'AFTER_OK' })
    call.end()
  }
}

dshTest('C05 interrupt: single-flight query.interrupt+abort, pending turn closes aborted, recovers on next turn', async () => {
  const gate = Promise.withResolvers()
  const { host, dock, sdk, driver } = await setupHost({ onCall: slowOrReply({ gate }) })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-c05-interrupt')
    assert.equal(handle.runtime.executionTimeoutMs, 0, 'Claude turn timeout is disabled by default')
    handle.agent.followup(host.userMessage('C05_SLOW interrupt target'))
    assert.ok(await waitFor(() => sdk.calls.length === 1
      && handle.runtime.ctx.adapter.canonicalEvents.some((e) => e.type === 'agent.message.delta')
      && handle.runtime.snapshot().queryActive === true))
    const call = sdk.calls[0]
    const started = Date.now()
    const [r1, r2, r3] = await Promise.all([
      handle.runtime.interrupt(),
      handle.runtime.interrupt(),
      handle.runtime.interrupt(),
    ])
    const elapsed = Date.now() - started
    await handle.agent.whenIdle()

    assert.equal(handle.agent.status, 'idle')
    assert.ok(elapsed < 2500, 'interrupt must settle promptly, got ' + elapsed + 'ms')
    assert.deepEqual([r1.interrupted, r2.interrupted, r3.interrupted], [true, true, true])
    assert.equal(r1, r2, 'concurrent interrupt() calls share one single-flight promise')
    assert.equal(r2, r3)
    assert.equal(call.interruptCount, 1, 'native Query.interrupt() is called once')
    assert.equal(call.interrupted, true)
    assert.equal(call.aborted, true, 'turn AbortSignal must abort the SDK query')
    assert.equal(call.closed, true, 'Query.close() must be invoked')
    const snap = handle.runtime.snapshot()
    assert.equal(snap.activeTurnId, null)
    assert.equal(snap.queryActive, false)
    assert.equal(driver.inspect().sessions[0].activeTurnId, null)

    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'aborted')
    assert.equal(ends.some((e) => e.data.reason.kind === 'completed'), false)
    const adapter = handle.runtime.ctx.adapter
    assert.equal(adapter.canonicalEvents.filter((e) => e.type === 'turn.completed').length, 1)
    assert.equal(adapter.canonicalEvents.filter((e) => e.type === 'execution.interrupted').length, 1)
    assert.equal(adapter.canonicalEvents.filter((e) => e.type === 'turn.completed')[0].payload.reason.kind, 'aborted')
    assert.equal(host.agentErrors.length, 0, 'interrupt must not surface as a synthetic agent error')

    // Interrupting with no active turn is a no-op, never blocks or leaks.
    const idle = await handle.runtime.interrupt()
    assert.equal(idle.interrupted, false)

    // Next turn on the same DSH session and native session works normally.
    handle.agent.followup(host.userMessage('C05_AFTER recover'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.resume, call.options.sessionId)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 2)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end')[1].data.reason, { kind: 'completed' })
    assert.equal(handle.agent.status, 'idle')
    assert.equal(handle.runtime.snapshot().queryActive, false)
  } finally {
    gate.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('C05 interrupt before system/init: no established session still aborts and completes exactly once', async () => {
  const gate = Promise.withResolvers()
  const { host, dock, sdk } = await setupHost({ onCall: slowOrReply({ gate }) })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-c05-noinit')
    handle.agent.followup(host.userMessage('C05_NOINIT_SLOW before init'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && handle.runtime.snapshot().queryActive === true))
    assert.equal(handle.runtime.ctx.sessionEstablished, false)
    const result = await handle.runtime.interrupt()
    await handle.agent.whenIdle()
    assert.equal(result.interrupted, true)
    assert.equal(handle.runtime.ctx.sessionEstablished, false, 'no init must not mark established')
    assert.equal(handle.agent.status, 'idle')
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'aborted')
    assert.equal(eventsOf(handle.agent, 'turn/end').some((e) => e.data.reason.kind === 'completed'), false)
  } finally {
    gate.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('C05 cancel: user/parent causes map to aborted turn; agent.cancel settles and goes idle', async () => {
  for (const [mode, cause, expectedReason] of [
    ['runtime-user', { kind: 'user' }, 'user'],
    ['runtime-parent', { kind: 'parent' }, 'parent'],
    ['agent-user', { kind: 'user' }, 'user'],
  ]) {
    const gate = Promise.withResolvers()
    const { host, dock, sdk } = await setupHost({ onCall: slowOrReply({ gate }) })
    let handle
    try {
      handle = await createClaudeSession(host, dock, 'sess-claude-c05-' + mode)
      handle.agent.followup(host.userMessage('C05_HANG cancel ' + mode))
      assert.ok(await waitFor(() => sdk.calls.length === 1 && handle.runtime.snapshot().queryActive === true))
      const call = sdk.calls[0]
      let cancelResult
      if (mode === 'agent-user') {
        handle.agent.cancel(cause)
      } else {
        cancelResult = await handle.runtime.cancel(cause)
      }
      await handle.agent.whenIdle()
      if (cancelResult !== undefined) {
        assert.equal(cancelResult.cancelled, true)
        assert.equal(cancelResult.cause.kind, expectedReason)
      }
      assert.equal(call.closed, true)
      assert.equal(call.aborted, true)
      assert.equal(handle.agent.status, 'idle')
      const ends = eventsOf(handle.agent, 'turn/end')
      assert.equal(ends.length, 1)
      assert.equal(ends[0].data.reason.kind, 'aborted')
      assert.equal(ends[0].data.reason.reason?.kind ?? ends[0].data.reason.reason, expectedReason)
      const adapter = handle.runtime.ctx.adapter
      const interrupted = adapter.canonicalEvents.filter((e) => e.type === 'execution.interrupted')
      assert.equal(interrupted.length, 1)
      assert.equal(interrupted[0].payload.reason, expectedReason)
      assert.equal(adapter.canonicalEvents.filter((e) => e.type === 'agent.error').length, 0)
      assert.equal(handle.runtime.snapshot().queryActive, false)
      assert.equal(handle.runtime.snapshot().activeTurnId, null)
    } finally {
      gate.resolve()
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }
})

dshTest('C05 interrupt of hang-forever query: close/abort unblocks the pump and turn ends aborted', async () => {
  const gate = Promise.withResolvers()
  const { host, dock, sdk } = await setupHost({ onCall: slowOrReply({ gate }) })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-c05-hang')
    handle.agent.followup(host.userMessage('C05_HANG never result'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && handle.runtime.snapshot().queryActive === true))
    const call = sdk.calls[0]
    const started = Date.now()
    const result = await handle.runtime.interrupt()
    await handle.agent.whenIdle()
    assert.equal(result.interrupted, true)
    assert.ok(Date.now() - started < 2500)
    assert.equal(call.closed, true)
    assert.equal(handle.agent.status, 'idle')
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
    assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.kind, 'aborted')
    assert.equal(handle.runtime.snapshot().queryActive, false)
  } finally {
    gate.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('C06 dispose in-flight: aborts/close query, pending turn settles, resources released, idempotent', async () => {
  const gate = Promise.withResolvers()
  const { host, dock, sdk, driver } = await setupHost({ onCall: slowOrReply({ gate }) })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-c06-dispose')
    handle.agent.followup(host.userMessage('C05_SLOW dispose target'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && handle.runtime.snapshot().queryActive === true))
    const call = sdk.calls[0]
    const bridge = handle.runtime.ctx.approvalBridge
    const started = Date.now()
    await Promise.all([handle.dispose(), handle.dispose()])
    const elapsed = Date.now() - started
    await handle.agent.whenIdle()
    assert.ok(elapsed < 3000, 'dispose must be bounded, got ' + elapsed + 'ms')
    assert.equal(call.closed, true)
    assert.equal(call.aborted, true)
    assert.equal(call.closed === true, true)
    assert.equal(bridge.snapshot().active.length, 0)
    assert.equal(handle.runtime.ctx.disposed, true)
    assert.equal(handle.agent._disposed, true)
    assert.equal(driver.inspect().activeSessions, 0)
    assert.equal(dock.getDriver('claude').inspect().activeSessions, 0)
    assert.equal(host.ctx.agents.get('sess-claude-c06-dispose'), undefined)
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'aborted')
    assert.equal(eventsOf(handle.agent, 'turn/end').some((e) => e.data.reason.kind === 'completed'), false)
    assert.equal(host.sessionEvents.filter((e) => e.type === 'session/disposed' && e.id === 'sess-claude-c06-dispose').length, 1)
    // No active queries remain on the closed SDK client.
    assert.equal(handle.runtime.ctx.sdkClient.activeQueries.size, 0)
    assert.equal(handle.runtime.ctx.sdkClient.closed, true)

    // Further input on the disposed facade is refused explicitly.
    assert.throws(() => handle.agent.followup(host.userMessage('after dispose')))
    await handle.dispose()
  } finally {
    gate.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('C06 dispose during queued second followup: only one turn, no completed, no leaked query', async () => {
  const gate = Promise.withResolvers()
  const { host, dock, sdk, driver } = await setupHost({ onCall: slowOrReply({ gate }) })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-c06-queued')
    handle.agent.followup(host.userMessage('C05_SLOW first'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && handle.runtime.snapshot().queryActive === true))
    handle.agent.followup(host.userMessage('queued second'))
    await handle.dispose()
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1, 'queued followup must not start after dispose')
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
    assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.kind, 'aborted')
    assert.equal(driver.inspect().activeSessions, 0)
    assert.equal(handle.runtime.ctx.sdkClient.activeQueries.size, 0)
  } finally {
    gate.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('C06 plugin disposal cleans up live Claude sessions and driver resources', async () => {
  const gate = Promise.withResolvers()
  const { host, dock, sdk, driver } = await setupHost({ onCall: slowOrReply({ gate }) })
  const handles = []
  try {
    const a = await createClaudeSession(host, dock, 'sess-claude-c06-plugin-a')
    const b = await createClaudeSession(host, dock, 'sess-claude-c06-plugin-b')
    handles.push(a, b)
    a.agent.followup(host.userMessage('C05_SLOW plugin dispose'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && a.runtime.snapshot().queryActive === true))
    // Driver-level dispose closes every active session and is idempotent.
    await driver.dispose()
    await driver.dispose()
    assert.equal(driver.inspect().activeSessions, 0)
    assert.equal(sdk.calls[0].closed, true)
    assert.equal(sdk.calls[0].aborted, true)
    assert.equal(host.ctx.agents.get('sess-claude-c06-plugin-a'), undefined)
    assert.equal(host.ctx.agents.get('sess-claude-c06-plugin-b'), undefined)
    assert.equal(a.runtime.ctx.sdkClient.closed, true)
    assert.equal(b.runtime.ctx.sdkClient.closed, true)
    assert.equal(eventsOf(a.agent, 'turn/end').length, 1)
    assert.equal(eventsOf(a.agent, 'turn/end')[0].data.reason.kind, 'aborted')
    const controlInterrupts = a.agent.session.snapshotEvents()
      .filter((e) => e.type === CLAUDE_CONTROL_RECORD_TYPE && e.data?.canonical === 'execution.interrupted')
    assert.equal(controlInterrupts.length, 1)
    const raw = a.agent.session.snapshotEvents().filter((e) => e.type === CLAUDE_RAW_RECORD_TYPE)
    assert.equal(raw.some((e) => e.data?.type === 'system.init'), true)
    assert.equal(extractPromptText(sdk.calls[0].prompts[0]), 'C05_SLOW plugin dispose')
  } finally {
    gate.resolve()
    for (const handle of handles) await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
