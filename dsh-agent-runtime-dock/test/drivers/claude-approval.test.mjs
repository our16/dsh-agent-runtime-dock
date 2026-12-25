import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, extractPromptText, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const { ClaudeApprovalBridge } = await import('../../src/drivers/claude/approval-bridge.mjs')
const {
  CLAUDE_CONTROL_RECORD_TYPE,
  CLAUDE_TOOL_RECORD_TYPE,
} = await import('../../src/drivers/claude/event-adapter.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}
async function waitFor(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(15)
  }
  return predicate()
}
function recordIndexOf(agent, predicate) {
  return agent.session.snapshotEvents().findIndex(predicate)
}

async function setupHost(fakeOptions = {}, pluginOptions = {}) {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const approvals = []
  if (pluginOptions.registerAnswerer !== false) {
    const decision = pluginOptions.decision ?? 'allowed-once'
    host.ctx.on('approval/request', async (req) => {
      approvals.push({
        toolName: req.toolName,
        callId: req.callId,
        reason: req.reason,
        signal: req.signal,
      })
      return typeof decision === 'function' ? await decision(req, approvals.length) : decision
    })
  }
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4claude-apr-'))
  const mounted = await host.mountPlugin({
    claude: {
      sdk,
      ...(pluginOptions.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: pluginOptions.approvalTimeoutMs }),
    },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  return { host, dock, sdk, root, approvals, driver: dock.getDriver('claude') }
}

async function createClaudeSession(host, dock, id) {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model: 'ping' },
  })
}

function singleToolTurn(toolSpec, finalText = 'TOOL_TURN_DONE') {
  return async (call) => {
    await call.firstPrompt.promise
    call.pushInit()
    const tool = await call.runTool(toolSpec)
    call.turnTool = tool
    call.streamText(finalText)
    call.pushAssistant(finalText)
    call.pushResult({ result: finalText })
    call.end()
  }
}

/** Never resolves except through abort; keeps the node event loop free of long timers. */
function waitForAbort(req) {
  return new Promise((resolve) => {
    if (req.signal?.aborted) return resolve('cancelled')
    req.signal?.addEventListener('abort', () => resolve('cancelled'), { once: true })
  })
}

/* ------------------------------------------------------------------ */
/* Unit fail-closed checks                                            */
/* ------------------------------------------------------------------ */

test('C07 approval bridge fails closed when turn is not open or ApprovalService is unavailable', async () => {
  const closed = new ClaudeApprovalBridge({ timeoutMs: 50 })
  const denied = await closed.canUseTool('Bash', { command: 'echo hi' }, { toolUseID: 'toolu_closed' })
  assert.equal(denied.behavior, 'deny')

  const unavailable = new ClaudeApprovalBridge({
    adapter: { projection: { openTurn: 1, turn: 1 } },
    approval: undefined,
    timeoutMs: 50,
  })
  const denied2 = await unavailable.canUseTool('Bash', { command: 'echo hi' }, { toolUseID: 'toolu_no_service' })
  assert.equal(denied2.behavior, 'deny')
  assert.match(denied2.message, /ApprovalService is unavailable/)

  const disposed = new ClaudeApprovalBridge({
    adapter: { projection: { openTurn: 1, turn: 1 } },
    approval: { request: async () => 'allowed-once' },
    timeoutMs: 50,
  })
  await disposed.dispose()
  const denied3 = await disposed.canUseTool('Bash', { command: 'echo hi' }, { toolUseID: 'toolu_disposed' })
  assert.equal(denied3.behavior, 'deny')
  assert.match(denied3.message, /disposed/i)

  // Never grants `always` or auto-approves unknown outcomes.
  const bridge = new ClaudeApprovalBridge({
    adapter: { projection: { openTurn: 1, turn: 1 } },
    approval: { request: async () => 'unknown-outcome' },
    timeoutMs: 50,
  })
  const denied4 = await bridge.canUseTool('Bash', { command: 'x' }, { toolUseID: 'toolu_unknown' })
  assert.equal(denied4.behavior, 'deny')
  assert.equal(JSON.stringify(bridge.snapshot()).includes('always'), false)
})

test('C08 full-access preset: Claude canUseTool allows without asking the never-policy ApprovalService', async () => {
  const fullAccessSession = { snapshotEvents: () => [
    { type: 'permission/preset', data: { preset: 'danger-full-access' } },
    { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
    { type: 'approval/policy', data: { policy: 'never' } },
  ] }
  let asked = 0
  const bridge = new ClaudeApprovalBridge({
    adapter: { projection: { openTurn: 1, turn: 1 } },
    facade: { session: fullAccessSession },
    approval: { request: async () => { asked += 1; return 'rejected' } },
    timeoutMs: 50,
  })
  const allowed = await bridge.canUseTool('Bash', { command: 'gh --version' }, { toolUseID: 'toolu_full_access' })
  assert.equal(allowed.behavior, 'allow')
  assert.deepEqual(allowed.updatedInput, { command: 'gh --version' })
  assert.equal(asked, 0, 'full-access must not call an approval service that auto-rejects under policy=never')

  // workspace-write + ask still goes through ApprovalService.
  let askedAsk = 0
  const askBridge = new ClaudeApprovalBridge({
    adapter: { projection: { openTurn: 1, turn: 1 } },
    facade: { session: { snapshotEvents: () => [
      { type: 'sandbox/mode', data: { mode: 'workspace-write' } },
      { type: 'approval/policy', data: { policy: 'ask' } },
    ] } },
    approval: { request: async () => { askedAsk += 1; return 'allowed-once' } },
    timeoutMs: 50,
  })
  const askResult = await askBridge.canUseTool('Bash', { command: 'echo hi' }, { toolUseID: 'toolu_ask' })
  assert.equal(askResult.behavior, 'allow')
  assert.equal(askedAsk, 1)

  // danger-full-access with ask policy must still consult approval.
  let asked2 = 0
  const askBridge2 = new ClaudeApprovalBridge({
    adapter: { projection: { openTurn: 1, turn: 1 } },
    facade: { session: { snapshotEvents: () => [
      { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
      { type: 'approval/policy', data: { policy: 'ask' } },
    ] } },
    approval: { request: async () => { asked2 += 1; return 'allowed-once' } },
    timeoutMs: 50,
  })
  const r2 = await askBridge2.canUseTool('Bash', { command: 'echo hi' }, { toolUseID: 'toolu_ask2' })
  assert.equal(r2.behavior, 'allow')
  assert.equal(asked2, 1)
})

/* ------------------------------------------------------------------ */
/* C07 approved / rejected                                            */
/* ------------------------------------------------------------------ */

dshTest('C07 allow-once: canUseTool -> DSH ApprovalService -> allow/updatedInput, tool runs, audit pair once before result/turn end', async () => {
  const bodyCalls = []
  const { host, dock, sdk, approvals, driver } = await setupHost({
    onCall: singleToolTurn({
      id: 'toolu_allow_1',
      name: 'Bash',
      requestId: 'req_allow_1',
      input: { command: 'echo allowed' },
      execute: async ({ input, id }) => {
        bodyCalls.push({ input, id })
        return 'ALLOWED_OUTPUT'
      },
    }),
  }, { decision: 'allowed-once' })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-c07-allow')
    handle.agent.followup(host.userMessage('C07 allow tool'))
    await handle.agent.whenIdle()

    const call = sdk.calls[0]
    assert.equal(call.permissionCalls.length, 1)
    assert.deepEqual(call.permissionCalls[0].result, { behavior: 'allow', updatedInput: { command: 'echo allowed' } })
    assert.equal(call.turnTool.executed, true)
    assert.deepEqual(bodyCalls, [{ input: { command: 'echo allowed' }, id: 'toolu_allow_1' }])
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0].toolName, 'Bash')
    assert.equal(approvals[0].callId, 'toolu_allow_1')
    assert.equal(approvals[0].signal.aborted, false)

    const asked = eventsOf(handle.agent, 'approval/asked')
    const decided = eventsOf(handle.agent, 'approval/decided')
    assert.equal(asked.length, 1)
    assert.equal(decided.length, 1)
    assert.equal(asked[0].data.id, decided[0].data.id)
    assert.equal(decided[0].data.outcome, 'allowed-once')
    assert.equal(asked[0].data.toolName, 'Bash')
    assert.equal(asked[0].data.callId, 'toolu_allow_1')

    // decision is audited before the tool completed record and before turn/end.
    const events = handle.agent.session.snapshotEvents()
    const askedIdx = events.findIndex((e) => e.type === 'approval/asked')
    const decidedIdx = events.findIndex((e) => e.type === 'approval/decided')
    const toolCompletedIdx = recordIndexOf(handle.agent, (e) => e.type === CLAUDE_TOOL_RECORD_TYPE && e.data?.canonical === 'tool.completed')
    const turnEndIdx = recordIndexOf(handle.agent, (e) => e.type === 'turn/end')
    assert.ok(askedIdx >= 0 && decidedIdx > askedIdx)
    assert.ok(toolCompletedIdx > decidedIdx, 'approval decided must precede tool result/completion')
    assert.ok(turnEndIdx > decidedIdx, 'approval decided must precede turn/end')
    const startedIdx = recordIndexOf(handle.agent, (e) => e.type === CLAUDE_TOOL_RECORD_TYPE && e.data?.canonical === 'tool.started')
    assert.equal(startedIdx >= 0, true)
    assert.ok(toolCompletedIdx > startedIdx, 'tool completion must follow tool start')

    const resolved = events.filter((e) => e.type === CLAUDE_CONTROL_RECORD_TYPE && e.data?.canonical === 'tool.approval.resolved')
    assert.equal(resolved.length, 1)
    const resolvedPayload = resolved[0].data.payload
    assert.equal(resolvedPayload.outcome, 'allowed-once')
    assert.equal(resolvedPayload.decision, 'once')
    assert.notEqual(resolvedPayload.requestId, resolvedPayload.nativeRequestId, 'interactionId differs from nativeRequestId')
    assert.notEqual(asked[0].data.id, resolvedPayload.nativeRequestId, 'DSH approval id differs from native request id')
    assert.equal(resolvedPayload.nativeRequestId, 'req_allow_1')
    assert.equal(resolvedPayload.toolName, 'Bash')
    assert.equal(resolvedPayload.requestId, resolvedPayload.requestId)
    assert.notEqual(resolvedPayload.requestId, 'req_allow_1', 'interactionId is distinct from the native request id')

    const bridge = handle.runtime.ctx.approvalBridge
    assert.equal(bridge.snapshot().active.length, 0)
    assert.equal(bridge.snapshot().inFlight, 0)
    assert.equal(bridge.snapshot().mismatches.length, 0)
    assert.equal(handle.agent.status, 'idle')
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((e) => e.data.reason), [{ kind: 'completed' }])
    assert.equal(eventsOf(handle.agent, 'user/message').length, 1, 'tool_result must not forge a user message')
    assert.equal(JSON.stringify(events).includes('always'), false)
    assert.equal(driver.inspect().activeSessions, 1)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('C07 rejected: deny permission, tool body never runs, audit rejected, turn completes without tool execution', async () => {
  const bodyCalls = []
  const { host, dock, sdk, approvals } = await setupHost({
    onCall: singleToolTurn({
      id: 'toolu_reject_1',
      name: 'Write',
      requestId: 'req_reject_1',
      input: { path: 'a.txt' },
      execute: async () => { bodyCalls.push('should-not-run'); return 'NOPE' },
    }, 'REJECTED_CONTINUES'),
  }, { decision: 'rejected' })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-c07-reject')
    handle.agent.followup(host.userMessage('C07 reject tool'))
    await handle.agent.whenIdle()

    const call = sdk.calls[0]
    assert.equal(call.permissionCalls.length, 1)
    assert.equal(call.permissionCalls[0].result.behavior, 'deny')
    assert.match(call.permissionCalls[0].result.message, /Denied by DSH approval/)
    assert.equal(call.turnTool.executed, false)
    assert.deepEqual(bodyCalls, [])
    assert.equal(approvals.length, 1)

    const asked = eventsOf(handle.agent, 'approval/asked')
    const decided = eventsOf(handle.agent, 'approval/decided')
    assert.equal(asked.length, 1)
    assert.equal(decided.length, 1)
    assert.equal(asked[0].data.id, decided[0].data.id)
    assert.equal(decided[0].data.outcome, 'rejected')

    const events = handle.agent.session.snapshotEvents()
    const decidedIdx = events.findIndex((e) => e.type === 'approval/decided')
    const failedIdx = events.findIndex((e) => e.type === CLAUDE_TOOL_RECORD_TYPE && e.data?.canonical === 'tool.failed')
    const turnEndIdx = events.findIndex((e) => e.type === 'turn/end')
    assert.ok(failedIdx > decidedIdx, 'denied tool result must follow approval decision')
    assert.ok(turnEndIdx > failedIdx)
    assert.equal(events.filter((e) => e.type === 'approval/asked').length, 1)
    assert.equal(events.filter((e) => e.type === 'approval/decided').length, 1)
    const bridge = handle.runtime.ctx.approvalBridge
    assert.equal(bridge.snapshot().active.length, 0)
    assert.equal(handle.agent.status, 'idle')
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((e) => e.data.reason), [{ kind: 'completed' }])

    // Late canUseTool outside an open turn: deny immediately, no new approval audit pair.
    const late = await bridge.canUseTool('Bash', { command: 'x' }, { toolUseID: 'toolu_late_1' })
    assert.equal(late.behavior, 'deny')
    assert.match(late.message, /turn is not open/)
    assert.equal(eventsOf(handle.agent, 'approval/asked').length, 1)
    assert.equal(eventsOf(handle.agent, 'approval/decided').length, 1)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('C07 policy=never and unavailable ApprovalService: fail closed without invoking answerers or running tool body', async () => {
  // policy=never
  const body1 = []
  const env1 = await setupHost({
    onCall: singleToolTurn({
      id: 'toolu_never_1', name: 'Bash', requestId: 'req_never_1', input: { command: 'echo never' },
      execute: async () => { body1.push('ran'); return 'x' },
    }),
  }, { decision: 'allowed-once' })
  let h1
  try {
    h1 = await createClaudeSession(env1.host, env1.dock, 'sess-claude-c07-never')
    // External agents refuse mid-turn inject notices in L1, so switch the
    // session policy through its durable event (the same record setPolicy writes).
    h1.agent.session.append('approval/policy', { policy: 'never' })
    h1.agent.followup(env1.host.userMessage('C07 never policy'))
    await h1.agent.whenIdle()
    assert.equal(env1.approvals.length, 0, 'policy=never must not dispatch answerers')
    assert.equal(env1.sdk.calls[0].permissionCalls[0].result.behavior, 'deny')
    assert.equal(env1.sdk.calls[0].turnTool.executed, false)
    assert.deepEqual(body1, [])
    assert.equal(eventsOf(h1.agent, 'approval/asked').length, 1)
    assert.equal(eventsOf(h1.agent, 'approval/decided')[0].data.outcome, 'rejected')
    assert.equal(h1.agent.status, 'idle')
  } finally {
    await h1?.dispose?.().catch(() => {})
    await env1.host.dispose()
  }

  // unavailable answerer (no approval/request waterfall handler -> unavailable)
  const body2 = []
  const env2 = await setupHost({
    onCall: singleToolTurn({
      id: 'toolu_unavailable_1', name: 'Bash', requestId: 'req_unavailable_1', input: { command: 'echo unavailable' },
      execute: async () => { body2.push('ran'); return 'x' },
    }),
  }, { registerAnswerer: false })
  let h2
  try {
    h2 = await createClaudeSession(env2.host, env2.dock, 'sess-claude-c07-unavailable')
    h2.agent.followup(env2.host.userMessage('C07 unavailable'))
    await h2.agent.whenIdle()
    assert.equal(env2.sdk.calls[0].permissionCalls[0].result.behavior, 'deny')
    assert.equal(env2.sdk.calls[0].turnTool.executed, false)
    assert.deepEqual(body2, [])
    assert.equal(eventsOf(h2.agent, 'approval/asked').length, 1)
    assert.equal(eventsOf(h2.agent, 'approval/decided')[0].data.outcome, 'unavailable')
    assert.equal(h2.agent.status, 'idle')
  } finally {
    await h2?.dispose?.().catch(() => {})
    await env2.host.dispose()
  }
})

/* ------------------------------------------------------------------ */
/* C07 timeout / cancel / interrupt / dispose                         */
/* ------------------------------------------------------------------ */

dshTest('C07 approval timeout: denies, aborts approval signal, records cancelled, body never executes', async () => {
  const body = []
  const { host, dock, sdk } = await setupHost({
    onCall: singleToolTurn({
      id: 'toolu_timeout_1', name: 'Bash', requestId: 'req_timeout_1', input: { command: 'echo timeout' },
      execute: async () => { body.push('ran'); return 'x' },
    }),
  }, { approvalTimeoutMs: 250, decision: waitForAbort })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-c07-timeout')
    const started = Date.now()
    handle.agent.followup(host.userMessage('C07 approval timeout'))
    await handle.agent.whenIdle()
    const elapsed = Date.now() - started
    assert.ok(elapsed < 3000, 'approval timeout must settle promptly, got ' + elapsed + 'ms')
    const call = sdk.calls[0]
    assert.equal(call.permissionCalls[0].result.behavior, 'deny')
    assert.match(call.permissionCalls[0].result.message, /timed out/i)
    assert.equal(call.turnTool.executed, false)
    assert.deepEqual(body, [])
    const asked = eventsOf(handle.agent, 'approval/asked')
    const decided = eventsOf(handle.agent, 'approval/decided')
    assert.equal(asked.length, 1)
    assert.equal(decided.length, 1)
    assert.equal(asked[0].data.id, decided[0].data.id)
    assert.equal(decided[0].data.outcome, 'cancelled')
    const requested = host.ctx.get('agentRuntimeDock').getDriver('claude').inspect().sessions[0]
    assert.equal(requested.approvals.active.length, 0)
    const bridge = handle.runtime.ctx.approvalBridge
    assert.equal(bridge.snapshot().active.length, 0)
    assert.equal(bridge.snapshot().inFlight, 0)
    const events = handle.agent.session.snapshotEvents()
    const decidedIdx = events.findIndex((e) => e.type === 'approval/decided')
    const turnEndIdx = events.findIndex((e) => e.type === 'turn/end')
    assert.ok(turnEndIdx > decidedIdx, 'timed-out decision must precede turn/end')
    const resolved = events.filter((e) => e.type === CLAUDE_CONTROL_RECORD_TYPE && e.data?.canonical === 'tool.approval.resolved')
    assert.equal(resolved.length, 1)
    assert.equal(resolved[0].data.payload.outcome, 'cancelled')
    assert.equal(resolved[0].data.payload.decision, 'reject')
    assert.equal(resolved[0].data.payload.reason, 'timeout')
    assert.equal(handle.agent.status, 'idle')
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((e) => e.data.reason), [{ kind: 'completed' }])
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('C07 cancel / interrupt / dispose while approval pending: deny, settle pair before turn/end, no tool body', async () => {
  for (const mode of ['cancel', 'interrupt', 'dispose']) {
    const body = []
    const { host, dock, sdk, approvals } = await setupHost({
      onCall: singleToolTurn({
        id: 'toolu_' + mode, name: 'Bash', requestId: 'req_' + mode, input: { command: 'echo ' + mode },
        execute: async () => { body.push(mode); return 'x' },
      }),
    }, { decision: waitForAbort })
    let handle
    try {
      handle = await createClaudeSession(host, dock, 'sess-claude-c07-' + mode)
      handle.agent.followup(host.userMessage('C07 pending approval ' + mode))
      assert.ok(await waitFor(() => approvals.length === 1 && eventsOf(handle.agent, 'approval/asked').length === 1), 'approval becomes pending: ' + mode)
      assert.equal(handle.runtime.ctx.approvalBridge.snapshot().active.length, 1)
      assert.equal(handle.agent.status, 'running')
      if (mode === 'cancel') await handle.runtime.cancel({ kind: 'user' })
      else if (mode === 'interrupt') await handle.runtime.interrupt()
      else await handle.dispose()
      await handle.agent.whenIdle()

      assert.equal(approvals[0].signal.aborted, true, mode + ' must abort the approval signal')
      const call = sdk.calls[0]
      assert.equal(call.permissionCalls.length, 1)
      assert.equal(call.permissionCalls[0].result.behavior, 'deny')
      assert.equal(call.turnTool.executed, false)
      assert.equal(call.closed, true)
      assert.deepEqual(body, [], mode + ' must never execute tool body after pending denial')
      const asked = eventsOf(handle.agent, 'approval/asked')
      const decided = eventsOf(handle.agent, 'approval/decided')
      assert.equal(asked.length, 1)
      assert.equal(decided.length, 1)
      assert.equal(asked[0].data.id, decided[0].data.id)
      assert.equal(decided[0].data.outcome, 'cancelled')
      const events = handle.agent.session.snapshotEvents()
      const askedIdx = events.findIndex((e) => e.type === 'approval/asked')
      const decidedIdx = events.findIndex((e) => e.type === 'approval/decided')
      const turnEndIdx = events.findIndex((e) => e.type === 'turn/end')
      assert.ok(askedIdx >= 0 && decidedIdx > askedIdx)
      assert.ok(turnEndIdx > decidedIdx, mode + ' must settle approval before turn/end')
      assert.equal(events.filter((e) => e.type === 'turn/end').length, 1)
      assert.equal(eventsOf(handle.agent, 'turn/end')[0].data.reason.kind, 'aborted')
      assert.equal(eventsOf(handle.agent, 'turn/end').some((e) => e.data.reason.kind === 'completed'), false)
      const bridge = handle.runtime.ctx.approvalBridge
      assert.equal(bridge.snapshot().active.length, 0)
      assert.equal(bridge.snapshot().inFlight, 0)
      if (mode === 'dispose') assert.equal(handle.agent._disposed, true)
      else assert.equal(handle.agent.status, 'idle')
    } finally {
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }
})

/* ------------------------------------------------------------------ */
/* Duplicate / concurrent approvals                                   */
/* ------------------------------------------------------------------ */

dshTest('C07 duplicate concurrent canUseTool for one native request creates one approval pair and one permission result', async () => {
  const gate = Promise.withResolvers()
  const { host, dock, sdk, approvals } = await setupHost({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      call.streamText('WAIT')
      await gate.promise
      call.pushAssistant('WAIT_DONE')
      call.pushResult({ result: 'WAIT_DONE' })
      call.end()
    },
  }, { decision: 'allowed-once' })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-c07-dup')
    handle.agent.followup(host.userMessage('C07 duplicate input'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && handle.runtime.snapshot().queryActive === true))
    const bridge = handle.runtime.ctx.approvalBridge
    const opts = { toolUseID: 'toolu_dup_1', requestId: 'req_dup_1' }
    const [a, b, c] = await Promise.all([
      bridge.canUseTool('Bash', { command: 'echo dup' }, opts),
      bridge.canUseTool('Bash', { command: 'echo dup' }, opts),
      bridge.canUseTool('Bash', { command: 'echo dup' }, opts),
    ])
    assert.deepEqual(a, { behavior: 'allow', updatedInput: { command: 'echo dup' } })
    assert.deepEqual(b, a)
    assert.deepEqual(c, a)
    assert.equal(approvals.length, 1, 'duplicate canUseTool must invoke ApprovalService once')
    assert.equal(eventsOf(handle.agent, 'approval/asked').length, 1)
    assert.equal(eventsOf(handle.agent, 'approval/decided').length, 1)
    assert.equal(eventsOf(handle.agent, 'approval/asked')[0].data.callId, 'toolu_dup_1')
    assert.equal(bridge.snapshot().active.length, 0)
    gate.resolve()
    await handle.agent.whenIdle()
    assert.equal(extractPromptText(sdk.calls[0].prompts[0]), 'C07 duplicate input')
    assert.equal(handle.agent.status, 'idle')
    assert.equal(eventsOf(handle.agent, 'approval/asked').length, 1)
  } finally {
    gate.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('C07 concurrent tool approvals in one turn route by callId and settle independently', async () => {
  const { host, dock, sdk, approvals } = await setupHost({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      const first = call.runTool({
        id: 'toolu_pair_1', name: 'Bash', requestId: 'req_pair_1', input: { command: 'echo one' },
        execute: async () => 'ONE_OUTPUT',
      })
      const second = call.runTool({
        id: 'toolu_pair_2', name: 'Read', requestId: 'req_pair_2', input: { file_path: 'x.txt' },
        execute: async () => 'TWO_OUTPUT',
      })
      await Promise.all([first, second])
      call.streamText('PAIR_DONE')
      call.pushAssistant('PAIR_DONE')
      call.pushResult({ result: 'PAIR_DONE' })
      call.end()
    },
  }, {
    decision: async (req) => {
      if (req.toolName === 'Bash') {
        await sleep(120)
        return 'allowed-once'
      }
      return 'rejected'
    },
  })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-c07-pair')
    handle.agent.followup(host.userMessage('C07 two tools'))
    await handle.agent.whenIdle()
    assert.equal(approvals.length, 2)
    assert.deepEqual(approvals.map((a) => a.toolName).sort(), ['Bash', 'Read'])
    const asked = eventsOf(handle.agent, 'approval/asked')
    const decided = eventsOf(handle.agent, 'approval/decided')
    assert.equal(asked.length, 2)
    assert.equal(decided.length, 2)
    const outcomeByCallId = Object.fromEntries(asked.map((a) => [
      a.data.callId,
      decided.find((d) => d.data.id === a.data.id)?.data.outcome,
    ]))
    assert.deepEqual(outcomeByCallId, { toolu_pair_1: 'allowed-once', toolu_pair_2: 'rejected' })
    assert.equal(new Set(asked.map((a) => a.data.id)).size, 2)
    const call = sdk.calls[0]
    assert.equal(call.tools.length, 2)
    const bash = call.tools.find((t) => t.id === 'toolu_pair_1')
    const read = call.tools.find((t) => t.id === 'toolu_pair_2')
    assert.equal(bash.executed, true)
    assert.equal(bash.output, 'ONE_OUTPUT')
    assert.equal(read.executed, false)
    assert.equal(handle.runtime.ctx.approvalBridge.snapshot().active.length, 0)
    assert.equal(handle.agent.status, 'idle')
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((e) => e.data.reason), [{ kind: 'completed' }])
    assert.equal(eventsOf(handle.agent, 'approval/asked').length, 2)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
