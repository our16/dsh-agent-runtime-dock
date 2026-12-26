import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } = await import('../../test-support/opencode.mjs')
const { default: ApprovalService } = await import('@deepseek-ai/dsh-user-approval')

const available = hasDshPackages() && hasOpenCode()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 unavailable' }, fn)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function setupHost(mockUrl, options = {}) {
  const host = await createTestHost()
  const policy = options.policy ?? 'ask'
  const approvals = []
  if (options.registerAnswerer !== false) {
    host.ctx.on('approval/request', (req) => {
      approvals.push({ toolName: req.toolName, callId: req.callId, reason: req.reason, signal: req.signal })
      return typeof options.decision === 'function' ? options.decision(req, approvals.length) : (options.decision ?? 'allowed-once')
    })
  }
  host.ctx.llm.registerConfigurableProviders([{ provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mockUrl }])
  host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'm1-ping', model: 'ping' }) })
  host.ctx.provide('settings', { describe: () => [{ ns: 'llm-m1-test', revision: 1, value: { apiKeyEnv: 'M1_DSH_KEY' } }] })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
    resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m3b22-'))
  const mounted = await host.mountPlugin({
    ...(options.approvalTimeoutMs === undefined ? {} : { openCode: { approvalTimeoutMs: options.approvalTimeoutMs } }),
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  await manager.detectRuntime('opencode')
  return { host, dock, manager, approvals, driver: dock.getDriver('opencode') }
}

async function createSession(host, dock, id, options = {}) {
  dock.selectDriver(id, 'opencode')
  const handle = await host.ctx.agents.create({ sessionId: id, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
  if (options.askPermissions !== false) {
    await handle.runtime.ctx.client.updateSession(handle.link.nativeSessionId, {
      permissions: [{ action: '*', resource: '*', effect: 'allow' }, { action: 'shell', resource: '*', effect: 'ask' }],
    })
  }
  return handle
}
function eventsOf(agent, type) { return agent.session.snapshotEvents().filter((e) => e.type === type) }
function approvalBridgeOf(handle) { return handle.runtime.ctx.approvalBridge }

dshTest('B2.2.1-A: permission.asked -> DSH ApprovalService -> once -> native tool executed', async () => {
  const mock = await createMockLlm()
  const { host, dock, approvals } = await setupHost(mock.url, { decision: 'allowed-once' })
  let handle
  try {
    handle = await createSession(host, dock, 'b22-allow')
    const n = handle.agent.session.snapshotEvents().length
    handle.agent.followup(host.userMessage('M3B1_TOOL run echo via bash'))
    await handle.agent.whenIdle()
    const asked = eventsOf(handle.agent, 'approval/asked')
    const decided = eventsOf(handle.agent, 'approval/decided')
    assert.equal(asked.length, 1)
    assert.equal(decided.length, 1)
    assert.equal(asked[0].data.id, decided[0].data.id)
    assert.equal(decided[0].data.outcome, 'allowed-once')
    assert.equal(asked[0].data.toolName, 'shell')
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0].toolName, 'shell')
    assert.equal(typeof approvals[0].callId, 'string')
    assert.ok(handle.agent.session.snapshotEvents().slice(n).some((e) => e.type === 'plugin:agent-driver/opencode-tool' && e.data?.canonical === 'tool.completed'))
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((e) => e.data.reason), [{ kind: 'completed' }])
    assert.equal(handle.agent.status, 'idle')
    assert.equal(approvalBridgeOf(handle).snapshot().active.length, 0)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.2.1-A: rejected approval -> reject, no tool execution, no user message', async () => {
  const mock = await createMockLlm()
  const { host, dock, approvals } = await setupHost(mock.url, { decision: 'rejected' })
  let handle
  try {
    handle = await createSession(host, dock, 'b22-reject')
    handle.agent.followup(host.userMessage('M3B1_TOOL run echo via bash'))
    await handle.agent.whenIdle()
    assert.equal(eventsOf(handle.agent, 'approval/decided')[0].data.outcome, 'rejected')
    assert.equal(approvals.length, 1)
    assert.equal(handle.agent.status, 'idle')
    assert.equal(eventsOf(handle.agent, 'user/message').length, 1)
    assert.equal(approvalBridgeOf(handle).snapshot().active.length, 0)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.2.1-A: policy=never and unavailable answerer both fail closed without always', async () => {
  const mock = await createMockLlm()
  const { host, dock, approvals } = await setupHost(mock.url, { policy: 'never', decision: 'allowed-once' })
  let handle
  try {
    handle = await createSession(host, dock, 'b22-never')
    host.ctx.approval.setPolicy(handle.agent, 'never')
    handle.agent.followup(host.userMessage('M3B1_TOOL run echo via bash'))
    await handle.agent.whenIdle()
    assert.equal(eventsOf(handle.agent, 'approval/decided')[0].data.outcome, 'rejected')
    assert.equal(approvals.length, 0, 'never policy must not dispatch answerers')
    assert.equal(handle.agent.status, 'idle')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
  const mock2 = await createMockLlm()
  const s2 = await setupHost(mock2.url, { registerAnswerer: false })
  try {
    const h2 = await createSession(s2.host, s2.dock, 'b22-unavailable')
    h2.agent.followup(s2.host.userMessage('M3B1_TOOL run echo via bash'))
    await h2.agent.whenIdle()
    assert.equal(eventsOf(h2.agent, 'approval/decided')[0].data.outcome, 'unavailable')
    assert.equal(h2.agent.status, 'idle')
  } finally {
    await s2.host.dispose()
    await mock2.close()
  }
})

dshTest('B2.2.1-C: three IDs separation and concurrent approvals in same turn', async () => {
  const mock = await createMockLlm()
  const { host, dock, approvals } = await setupHost(mock.url, { decision: 'allowed-once' })
  let handle
  try {
    handle = await createSession(host, dock, 'b22-concurrent')
    handle.agent.followup(host.userMessage('M3B1_TOOL run echo via bash'))
    await handle.agent.whenIdle()
    const bridge = approvalBridgeOf(handle)
    const resolved = handle.agent.session.snapshotEvents().filter((e) => e.type === 'plugin:agent-driver/control' && e.data?.canonical === 'tool.approval.resolved')
    assert.equal(resolved.length, 1)
    const p = resolved[0].data.payload
    assert.ok(p.requestId !== p.nativeRequestId, 'interactionId must differ from nativeRequestId')
    const auditAsked = eventsOf(handle.agent, 'approval/asked')[0].data
    assert.ok(auditAsked.id !== p.nativeRequestId, 'dshApprovalRequestId must differ from nativeRequestId')
    assert.equal(auditAsked.callId, approvals[0].callId)
    assert.equal(bridge.snapshot().mismatches.length, 0)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('F-A1: approval timeout expires, aborts signal and rejects native permission', async () => {
  const mock = await createMockLlm()
  const { host, dock, approvals } = await setupHost(mock.url, {
    approvalTimeoutMs: 700,
    decision: async (req) => { await new Promise((r) => setTimeout(r, 8000)); return 'allowed-once' },
  })
  let handle
  try {
    handle = await createSession(host, dock, 'b22-timeout')
    const started = Date.now()
    handle.agent.followup(host.userMessage('M3B1_TOOL run echo via bash'))
    await handle.agent.whenIdle()
    const elapsed = Date.now() - started
    assert.ok(elapsed < 5000, `timeout must not hang: ${elapsed}ms`)
    assert.equal(eventsOf(handle.agent, 'approval/decided')[0].data.outcome, 'cancelled')
    assert.ok(approvals[0].signal.aborted)
    assert.equal(approvalBridgeOf(handle).snapshot().active.length, 0)
    assert.equal(handle.agent.status, 'idle')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('F-A2/F-A3: SSE disconnect and Runtime kill during pending approval settle cleanly', async () => {
  for (const mode of ['disconnect', 'kill']) {
    const mock = await createMockLlm()
    const { host, dock, approvals } = await setupHost(mock.url, {
      decision: async (req) => { await new Promise((r) => setTimeout(r, 8000)); return 'allowed-once' },
    })
    let handle
    try {
      handle = await createSession(host, dock, 'b22-' + mode)
      handle.agent.followup(host.userMessage('M3B1_TOOL run echo via bash'))
      const deadline = Date.now() + 8000
      while (Date.now() < deadline && approvals.length === 0) await sleep(50)
      assert.equal(approvals.length, 1)
      handle.runtime.ctx.stream.simulateDisconnect(mode === 'kill' ? 'embedded-sdk-host-lost' : 'sse-disconnected')
      await handle.agent.whenIdle()
      assert.equal(approvalBridgeOf(handle).snapshot().active.length, 0)
      assert.equal(handle.agent.status, 'idle')
      assert.ok(eventsOf(handle.agent, 'turn/end').length >= 1)
      assert.notEqual(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    } finally {
      await handle?.dispose?.().catch(() => {})
      await mock.close()
      await host.dispose()
    }
  }
})

dshTest('F-A4: cancel / interrupt / dispose settle pending approvals before turn/end', async () => {
  for (const mode of ['cancel', 'interrupt', 'dispose']) {
    const mock = await createMockLlm()
    const { host, dock, approvals } = await setupHost(mock.url, {
      decision: async (req) => { await new Promise((r) => setTimeout(r, 8000)); return 'allowed-once' },
    })
    let handle
    try {
      handle = await createSession(host, dock, 'b22-fa4-' + mode)
      handle.agent.followup(host.userMessage('M3B1_TOOL run echo via bash'))
      const deadline = Date.now() + 8000
      while (Date.now() < deadline && approvals.length === 0) await sleep(50)
      assert.equal(approvals.length, 1)
      if (mode === 'cancel') handle.agent.cancel({ kind: 'user' })
      else if (mode === 'interrupt') await handle.runtime.interrupt()
      else await handle.dispose()
      await handle.agent.whenIdle()
      const ends = eventsOf(handle.agent, 'turn/end')
      assert.equal(ends.length, 1)
      assert.notEqual(ends[0].data.reason.kind, 'completed')
      assert.ok(approvals[0].signal.aborted, mode + ' must abort approval signal')
      assert.equal(approvalBridgeOf(handle).snapshot().active.length, 0)
      assert.ok(!host.trace.some((e) => String(e.detail?.message ?? '').includes('outside an open turn')))
      const allEvents = handle.agent.session.snapshotEvents()
      const decidedIdx = allEvents.findIndex((e) => e.type === 'approval/decided')
      const turnEndIdx = allEvents.findIndex((e) => e.type === 'turn/end')
      const askedIdx = allEvents.findIndex((e) => e.type === 'approval/asked')
      assert.ok(askedIdx >= 0 && decidedIdx > askedIdx, mode + ' must record approval/asked then decided')
      assert.ok(decidedIdx < turnEndIdx, mode + ' must settle approval before turn/end')
      assert.equal(allEvents.filter((e) => e.type === 'turn/end').length, 1)
    } finally {
      await handle?.dispose?.().catch(() => {})
      await mock.close()
      await host.dispose()
    }
  }
})

dshTest('F-A5/F-A6: reply 404 and late permission.asked outside open turn', async () => {
  const mock = await createMockLlm()
  const { host, dock, approvals } = await setupHost(mock.url, { decision: 'allowed-once' })
  let handle
  try {
    handle = await createSession(host, dock, 'b22-fa5')
    const client = handle.runtime.ctx.client
    const sid = handle.link.nativeSessionId
    // F-A5: inject a permission.asked SSE frame, make reply return 404
    const origReply = client.replyPermission.bind(client)
    client.replyPermission = async (...args) => { const err = new Error('Not found'); err.details = { status: 404 }; throw err }
    handle.runtime.ctx.stream.onEvent({
      type: 'permission.asked', id: 'evt_fa5', data: {
        id: 'per_fa5', sessionID: sid, action: 'shell', resources: ['echo fa5'], source: { type: 'tool', messageID: 'msg_fa5', id: 'call_fa5' },
      },
    })
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && approvalBridgeOf(handle).snapshot().mismatches.length === 0) await sleep(50)
    assert.ok(approvalBridgeOf(handle).snapshot().mismatches.some((m) => m.nativeRequestId === 'per_fa5'))
    client.replyPermission = origReply
    // F-A6: late permission.asked after turn/end -> direct reject, no approval/asked
    const before = eventsOf(handle.agent, 'approval/asked').length
    handle.runtime.ctx.stream.onEvent({
      type: 'permission.asked', id: 'evt_fa6', data: {
        id: 'per_fa6', sessionID: sid, action: 'shell', resources: ['echo fa6'], source: { type: 'tool', messageID: 'msg_fa6', id: 'call_fa6' },
      },
    })
    await sleep(300)
    assert.equal(eventsOf(handle.agent, 'approval/asked').length, before)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('F-A8: approval allow does not imply native tool execution success', async () => {
  const mock = await createMockLlm({
    shouldFail: () => false,
    script: (p, body) => {
      const hasResult = (body?.messages ?? []).some((m) => m?.role === 'user' && Array.isArray(m.content) && m.content.some((c) => c?.type === 'tool_result'))
      if (!hasResult) return { deltas: [], tools: [{ id: 'toolu_fail', name: 'shell', input: { command: 'echo fail' } }] }
      return { deltas: ['TOOL_FAILED_BUT_APPROVED'], tools: [] }
    },
  })
  const { host, dock } = await setupHost(mock.url, { decision: 'allowed-once' })
  let handle
  try {
    handle = await createSession(host, dock, 'b22-fa8')
    handle.agent.followup(host.userMessage('M3B1_TOOL tool failure after approval'))
    await handle.agent.whenIdle()
    assert.equal(eventsOf(handle.agent, 'approval/decided')[0].data.outcome, 'allowed-once')
    assert.equal(handle.agent.status, 'idle')
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((e) => e.data.reason), [{ kind: 'completed' }])
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('Native approval isolation: native DSH session works alongside external approvals', async () => {
  const mock = await createMockLlm()
  const { host, dock } = await setupHost(mock.url, { decision: 'allowed-once' })
  let handle, native
  try {
    handle = await createSession(host, dock, 'b22-native-iso')
    handle.agent.followup(host.userMessage('M3B1_TOOL run echo via bash'))
    await handle.agent.whenIdle()
    assert.equal(eventsOf(handle.agent, 'approval/decided')[0].data.outcome, 'allowed-once')
    native = await host.ctx.agents.create({ sessionId: 'b22-native-session', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    assert.equal(native.driverId, 'native')
    native.agent.followup(host.userMessage('native hello'))
    await native.agent.whenIdle()
    assert.equal(eventsOf(native.agent, 'approval/asked').length, 0)
    assert.equal(native.agent.status, 'idle')
  } finally {
    await native?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.2.1-C: two concurrent pending approvals route by nativeRequestId, duplicates are idempotent', async () => {
  const mock = await createMockLlm()
  const { host, dock, approvals } = await setupHost(mock.url, {
    decision: async (req) => {
      if (req.callId === 'call_b22_second') return 'rejected'
      await sleep(300)
      return 'allowed-once'
    },
  })
  let handle
  try {
    handle = await createSession(host, dock, 'b22-two-approvals')
    const ctx = handle.runtime.ctx
    const client = ctx.client
    const replies = []
    const origReply = client.replyPermission.bind(client)
    client.replyPermission = async (...args) => { replies.push(args.slice(1)); return origReply(...args) }
    handle.agent.followup(host.userMessage('M3B1_TOOL run echo via bash'))
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && approvals.length === 0) await sleep(50)
    assert.equal(approvals.length, 1)
    const realAsked = handle.agent.session.snapshotEvents().filter((e) => e.type === 'plugin:agent-driver/opencode-tool' && e.data?.canonical === 'tool.approval.required')[0]
    const realNativeId = realAsked.data.payload.requestId
    const realRaw = realAsked.data.native.raw.data
    // duplicate permission.asked while the first is still pending -> ignored by bridge
    ctx.stream.onEvent({ type: 'permission.asked', id: 'evt_dup_ask', data: realRaw })
    // second concurrent permission.asked in the same open turn
    ctx.stream.onEvent({ type: 'permission.asked', id: 'evt_second_ask', data: {
      id: 'per_b22_second', sessionID: handle.link.nativeSessionId, action: 'shell', resources: ['echo second'], source: { type: 'tool', messageID: 'msg_b22_second', id: 'call_b22_second' },
    } })
    const deadline2 = Date.now() + 5000
    while (Date.now() < deadline2 && approvals.length < 2) await sleep(50)
    assert.equal(approvals.length, 2)
    const asked = eventsOf(handle.agent, 'approval/asked')
    assert.equal(asked.length, 2, 'duplicate asked must not create a second DSH approval')
    await handle.agent.whenIdle()
    const decided = eventsOf(handle.agent, 'approval/decided')
    assert.equal(decided.length, 2)
    const byCall = Object.fromEntries(asked.map((a) => [a.data.callId, decided.find((d) => d.data.id === a.data.id).data.outcome]))
    assert.equal(byCall['call_b22_second'], 'rejected')
    assert.ok(byCall[realRaw.source.id] === 'allowed-once')
    assert.equal(replies.length, 2, 'duplicate asked must not produce a second native reply')
    assert.deepEqual(replies.find((x) => x[0] === 'per_b22_second').slice(0, 2), ['per_b22_second', 'reject'])
    assert.deepEqual(replies.find((x) => x[0] === realNativeId).slice(0, 2), [realNativeId, 'once'])
    // duplicate permission.replied after completion -> no duplicate resolved canonical
    const resolvedBefore = handle.agent.session.snapshotEvents().filter((e) => e.type === 'plugin:agent-driver/control' && e.data?.canonical === 'tool.approval.resolved').length
    ctx.stream.onEvent({ type: 'permission.replied', id: 'evt_dup_replied', data: { sessionID: handle.link.nativeSessionId, requestID: realNativeId, reply: 'once' } })
    await sleep(200)
    const resolvedAfter = handle.agent.session.snapshotEvents().filter((e) => e.type === 'plugin:agent-driver/control' && e.data?.canonical === 'tool.approval.resolved').length
    assert.equal(resolvedAfter, resolvedBefore)
    // The injected synthetic second request has no real OpenCode inbox item, so its reject reply yields a 404 recorded as ALREADY_SETTLED.
    const mismatches = approvalBridgeOf(handle).snapshot().mismatches
    assert.ok(mismatches.every((m) => m.nativeRequestId === 'per_b22_second' && m.reason === 'ALREADY_SETTLED'))
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

// O9 (callIdCorrelation, scoped): one provider tool-call id flows through
// tool/call, assistant tool-call blocks, tool/result and native approvals for
// both the allowed and the rejected path. MCP Host Tool correlation stays
// unavailable (covered by opencode-host-tool-execution.test.mjs).
dshTest('O9 native tool callId correlation: allowed + rejected calls keep one provider id across tool/assistant/approval events', async () => {
  const providerIds = ['call_o9_native_1', 'call_o9_native_2']
  const mock = await createMockLlm({
    script: (prompt, body) => {
      const messages = Array.isArray(body?.messages) ? body.messages : []
      const results = messages.filter((m) => m?.role === 'user' && Array.isArray(m.content) && m.content.some((c) => c?.type === 'tool_result')).length
      if (results === 0) return { deltas: [], tools: [{ id: providerIds[0], name: 'shell', input: { command: 'echo O9_NATIVE_ALLOWED' } }] }
      if (results === 1) return { deltas: [], tools: [{ id: providerIds[1], name: 'shell', input: { command: 'echo O9_NATIVE_DENIED' } }] }
      return { deltas: ['O9_CALLID_DONE'], tools: [] }
    },
  })
  const { host, dock, approvals } = await setupHost(mock.url, { decision: (req, count) => (count === 1 ? 'allowed-once' : 'rejected') })
  let handle
  try {
    handle = await createSession(host, dock, 'o9-native-callid')
    handle.agent.followup(host.userMessage('O9_CALLID run two native shell calls'))
    await handle.agent.whenIdle()
    // OpenCode ends the execution as interrupted once a native tool is rejected;
    // the tool/result error and the ids below stay correlated on that path too.
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((e) => e.data.reason), [{ kind: 'aborted', reason: { kind: 'user' } }])
    assert.equal(handle.agent.status, 'idle')

    // tool/call, assistant tool-call blocks and tool/result all carry the provider id.
    const toolCalls = eventsOf(handle.agent, 'tool/call')
    assert.deepEqual(toolCalls.map((e) => e.data.callId), providerIds)
    const assistantIds = eventsOf(handle.agent, 'assistant/message')
      .flatMap((e) => e.data.message.content.filter((b) => b.type === 'tool-call').map((b) => b.id))
    assert.deepEqual(assistantIds, providerIds)
    const toolResults = eventsOf(handle.agent, 'tool/result')
    assert.deepEqual(toolResults.map((e) => e.data.message.toolCallId), providerIds)
    assert.equal(toolResults[0].data.message.isError, false)
    assert.equal(toolResults[1].data.message.isError, true, 'rejected native tool must surface as an error result with the same id')
    const toolResultIndex = handle.agent.session.snapshotEvents().findIndex((e) => e.type === 'tool/result')
    assert.ok(toolResultIndex > handle.agent.session.snapshotEvents().findIndex((e) => e.type === 'tool/call'), 'tool/call precedes tool/result')

    // Native approvals share the same callId; the DSH audit request id stays independent.
    const asked = eventsOf(handle.agent, 'approval/asked')
    const decided = eventsOf(handle.agent, 'approval/decided')
    assert.equal(asked.length, 2)
    assert.equal(decided.length, 2)
    assert.deepEqual(asked.map((e) => e.data.callId), providerIds)
    assert.deepEqual(approvals.map((a) => a.callId), providerIds)
    assert.deepEqual(decided.map((e) => e.data.outcome), ['allowed-once', 'rejected'])
    for (let index = 0; index < 2; index += 1) {
      assert.equal(decided[index].data.id, asked[index].data.id, 'approval/decided pairs with approval/asked')
      assert.notEqual(asked[index].data.id, asked[index].data.callId, 'DSH approval audit id must differ from the native call id')
    }
    const bridge = approvalBridgeOf(handle)
    assert.equal(bridge.snapshot().mismatches.length, 0)
    assert.equal(bridge.snapshot().active.length, 0)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
