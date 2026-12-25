import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

if (hasDshPackages()) registerDshResolver()

const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const dshTools = await import('@deepseek-ai/dsh-tools')
const { ClaudeApprovalBridge } = await import('../../src/drivers/claude/approval-bridge.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('L2.1 P3.3 guard: exact active snapshot wire name allows without touching ApprovalService', async () => {
  const approvalCalls = []
  const canonical = []
  const adapter = {
    projection: { openTurn: 1, turn: 1 },
    emitCanonical(type, payload) { canonical.push({ type, payload }) },
  }
  const approval = {
    async request(req) { approvalCalls.push(req); return 'allowed-once' },
  }
  const facade = { id: 'facade-p33-unit' }
  const bridge = new ClaudeApprovalBridge({
    approval,
    facade,
    adapter,
    dshSessionId: 'dsh-p33',
    nativeSessionId: 'native-p33',
    timeoutMs: 1000,
  })
  const hostTurn = {
    turn: 1,
    isWireName(name) { return name === 'mcp__dsh__ping' },
  }
  bridge.bindHostToolTurn(hostTurn)
  assert.deepEqual(bridge.snapshot().hostToolGuard, { bound: true, turn: 1 })

  const hostResult = await bridge.canUseTool('mcp__dsh__ping', { text: 'x' }, { requestId: 'req-1', toolUseID: 'toolu-1' })
  assert.deepEqual(hostResult, { behavior: 'allow' })
  assert.equal('updatedInput' in hostResult, false)
  assert.equal(approvalCalls.length, 0, 'valid host wire name must not create a second DSH approval')
  assert.equal(bridge.snapshot().active.length, 0)
  assert.equal(bridge.snapshot().inFlight, 0)
  assert.equal(canonical.length, 0, 'host transport allow must not emit native approval records')

  // Forged/unknown mcp__dsh__ name must NOT be exempted by prefix.
  const forged = await bridge.canUseTool('mcp__dsh__forged', { text: 'x' }, { requestId: 'req-2', toolUseID: 'toolu-2' })
  assert.equal(forged.behavior, 'allow')
  assert.equal(approvalCalls.length, 1)
  assert.equal(approvalCalls[0].toolName, 'mcp__dsh__forged')
  assert.equal(approvalCalls[0].agent, facade)
  assert.equal(approvalCalls[0].callId, 'toolu-2')
  assert.equal(canonical.filter((event) => event.type === 'tool.approval.resolved').length, 1)

  // Stale guard from another turn must not exempt the current turn.
  hostTurn.turn = 2
  const stale = await bridge.canUseTool('mcp__dsh__ping', { text: 'stale' }, { requestId: 'req-3', toolUseID: 'toolu-3' })
  assert.equal(stale.behavior, 'allow')
  assert.equal(approvalCalls.length, 2)
  assert.equal(approvalCalls[1].toolName, 'mcp__dsh__ping')
  hostTurn.turn = 1

  // Cleared guard falls back to the original approval flow.
  bridge.clearHostToolTurn()
  assert.deepEqual(bridge.snapshot().hostToolGuard, { bound: false, turn: null })
  await bridge.canUseTool('mcp__dsh__ping', { text: 'cleared' }, { requestId: 'req-4', toolUseID: 'toolu-4' })
  assert.equal(approvalCalls.length, 3)

  // Closed turn still fails closed before any host guard.
  bridge.bindHostToolTurn(hostTurn)
  adapter.projection = { openTurn: null, turn: 2 }
  const closed = await bridge.canUseTool('mcp__dsh__ping', {}, { requestId: 'req-5', toolUseID: 'toolu-5' })
  assert.equal(closed.behavior, 'deny')
  assert.equal(closed.message, 'DSH turn is not open for approval')
  assert.equal(approvalCalls.length, 3)

  assert.throws(() => bridge.bindHostToolTurn({}), TypeError)
  bridge.bindHostToolTurn(null)
  assert.equal(bridge.snapshot().hostToolGuard.bound, false)
  await bridge.dispose()
})

function defineHostTool(name, options = {}) {
  const calls = []
  const definition = dshTools.defineTool({
    name,
    description: 'P3.3 ' + name,
    parameters: { text: { type: 'string' } },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => [{ type: 'text', text: 'P33_OK:' + value.echo }],
    },
    execute: async (args, exec) => {
      calls.push({ args, callId: exec.callId, agent: exec.agent, aborted: exec.signal.aborted })
      if (options.fail) throw new Error('P33 failure')
      return { ok: true, echo: args.text ?? '' }
    },
  })
  return { definition, calls }
}

async function setupHost(fakeOptions = {}) {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-l21-p33-'))
  const mounted = await host.mountPlugin({
    claude: { sdk },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  return { host, dock: host.ctx.get('agentRuntimeDock'), sdk }
}

async function createSession(host, dock, id) {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model: 'ping' },
  })
}

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}

async function connectClient(instance) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'p33-client', version: '1.0.0' })
  await Promise.all([client.connect(clientTransport), instance.connect(serverTransport)])
  return client
}

function hostToolTurnFlow({ rawName, toolInput, permissionResults, toolResults, canUseToolResults, id = 'toolu_p33' }) {
  return async (call) => {
    const wireName = 'mcp__dsh__' + rawName
    call.pushInit()
    call.streamToolUse({ id, name: wireName, input: toolInput, index: 0 })
    call.pushAssistant([{ type: 'tool_use', id, name: wireName, input: toolInput }], { stopReason: 'tool_use' })
    const permission = await call.askPermission(wireName, toolInput, { toolUseID: id, requestId: 'req_' + id })
    permissionResults?.push(permission)
    if (typeof call.options.canUseTool === 'function') {
      // Explicitly exercise the guard for the same wire name as well.
      canUseToolResults?.push(await call.options.canUseTool(wireName, toolInput, { toolUseID: id, requestId: 'guard_' + id }))
    }
    if (permission.behavior === 'allow') {
      const client = await connectClient(call.options.mcpServers.dsh.instance)
      try {
        const result = await client.callTool({ name: rawName, arguments: toolInput })
        toolResults?.push(result)
        call.pushUserToolResult({ toolUseId: id, content: result.content, isError: result.isError === true })
      } finally {
        await client.close()
      }
    }
    call.pushAssistant('P33_DONE')
    call.pushResult({ result: 'P33_DONE' })
    call.end()
  }
}

dshTest('L2.1 P3.3 integration: allowed-once host tool has one DSH approval, canUseTool guard does not duplicate', async () => {
  const permissionResults = []
  const toolResults = []
  const canUseToolResults = []
  const { host, dock } = await setupHost({
    onCall: hostToolTurnFlow({
      rawName: 'p33_allow',
      toolInput: { text: 'approved' },
      permissionResults,
      toolResults,
      canUseToolResults,
    }),
  })
  let handle; let unreg; let preExecuteAsks = 0
  const approvals = []
  try {
    const tool = defineHostTool('p33_allow')
    unreg = host.ctx.tools.register(tool.definition)
    host.ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === 'p33_allow') { preExecuteAsks += 1; return { kind: 'ask', reason: 'P33_APPROVAL_REQUIRED' } }
      return next()
    })
    host.ctx.on('approval/request', (req) => {
      approvals.push({ toolName: req.toolName, callId: req.callId })
      return 'allowed-once'
    })
    handle = await createSession(host, dock, 'p33-allow')
    handle.agent.followup(host.userMessage('P33 allow'))
    await handle.agent.whenIdle()
    assert.equal(preExecuteAsks, 1)
    assert.equal(approvals.length, 1, 'exactly one DSH approval request')
    assert.equal(approvals[0].toolName, 'p33_allow')
    assert.equal(approvals[0].callId, tool.calls[0].callId)
    assert.equal(tool.calls.length, 1)
    assert.equal(tool.calls[0].agent, handle.agent)
    assert.deepEqual(permissionResults[0], { behavior: 'allow' })
    assert.deepEqual(canUseToolResults[0], { behavior: 'allow' })
    assert.equal(toolResults[0].isError, false)
    assert.deepEqual(toolResults[0].content, [{ type: 'text', text: 'P33_OK:approved' }])
    const asked = eventsOf(handle.agent, 'approval/asked')
    const decided = eventsOf(handle.agent, 'approval/decided')
    assert.equal(asked.length, 1, 'only DSH pipeline approval produces approval/asked')
    assert.equal(decided.length, 1, 'no duplicate Claude canUseTool approval pair')
    assert.equal(asked[0].data.toolName, 'p33_allow')
    assert.equal(asked[0].data.callId, tool.calls[0].callId)
    assert.equal(decided[0].data.outcome, 'allowed-once')
    assert.equal(asked[0].seq < decided[0].seq, true)
    assert.equal(handle.runtime.snapshot().approvals.hostToolGuard.bound, false)
    assert.equal(handle.runtime.snapshot().hostTools.state, 'disposed')
    assert.equal(handle.runtime.snapshot().hostTools.snapshot.tools.some((item) => item.name === 'p33_allow'), true)
    assert.equal(handle.runtime.ctx.approvalBridge.snapshot().active.length, 0)
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 P3.3 integration: rejected DSH approval returns failure to Claude without executing the body', async () => {
  const permissionResults = []
  const toolResults = []
  const canUseToolResults = []
  const { host, dock } = await setupHost({
    onCall: hostToolTurnFlow({
      rawName: 'p33_reject',
      toolInput: { text: 'rejected' },
      permissionResults,
      toolResults,
      canUseToolResults,
    }),
  })
  let handle; let unreg
  const approvals = []
  try {
    const tool = defineHostTool('p33_reject')
    unreg = host.ctx.tools.register(tool.definition)
    host.ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'p33_reject' ? { kind: 'ask', reason: 'P33_REJECT_REQUIRED' } : next())
    host.ctx.on('approval/request', (req) => {
      approvals.push({ toolName: req.toolName, callId: req.callId })
      return 'rejected'
    })
    handle = await createSession(host, dock, 'p33-reject')
    handle.agent.followup(host.userMessage('P33 reject'))
    await handle.agent.whenIdle()
    assert.equal(approvals.length, 1)
    assert.equal(tool.calls.length, 0, 'rejected DSH approval must not execute the tool body')
    assert.deepEqual(permissionResults[0], { behavior: 'allow' })
    assert.deepEqual(canUseToolResults[0], { behavior: 'allow' })
    assert.equal(toolResults[0].isError, true)
    assert.equal(toolResults[0].content.some((block) => block.text.includes('P33_REJECT_REQUIRED') || block.text.includes('APPROVAL_REJECTED') || block.text.includes('rejected')), true)
    assert.equal(eventsOf(handle.agent, 'approval/asked').length, 1)
    assert.equal(eventsOf(handle.agent, 'approval/decided').length, 1)
    assert.equal(eventsOf(handle.agent, 'approval/decided')[0].data.outcome, 'rejected')
    assert.equal(handle.runtime.snapshot().hostTools.state, 'disposed')
    assert.equal(handle.runtime.snapshot().approvals.hostToolGuard.bound, false)
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 P3.3 integration: forged mcp__dsh__ wire name is not exempted by prefix and goes through native approval', async () => {
  const approvals = []
  const permissionResults = []
  const { host, dock, sdk } = await setupHost({
    onCall: async (call) => {
      call.pushInit()
      const permission = await call.askPermission('mcp__dsh__forged_tool', { text: 'x' }, { toolUseID: 'toolu_forged', requestId: 'req_forged' })
      permissionResults.push(permission)
      call.pushAssistant('FORGED_DONE')
      call.pushResult({ result: 'FORGED_DONE' })
      call.end()
    },
  })
  let handle
  try {
    // Register a real tool so the turn snapshot is not empty (guard is bound).
    const tool = defineHostTool('p33_real')
    const unreg = host.ctx.tools.register(tool.definition)
    host.ctx.on('approval/request', (req) => {
      approvals.push({ toolName: req.toolName, callId: req.callId })
      return 'rejected'
    })
    try {
      handle = await createSession(host, dock, 'p33-forged')
      handle.agent.followup(host.userMessage('P33 forged'))
      assert.equal(await (async () => {
        const deadline = Date.now() + 3000
        while (Date.now() < deadline) {
          if (sdk.calls.length === 1 && handle.agent.status === 'idle') return true
          await sleep(10)
        }
        return handle.agent.status === 'idle'
      })(), true)
      assert.equal(approvals.length, 1, 'forged prefix must reach the normal DSH approval flow')
      assert.equal(approvals[0].toolName, 'mcp__dsh__forged_tool')
      assert.equal(permissionResults[0].behavior, 'deny')
      assert.equal(eventsOf(handle.agent, 'approval/asked').length, 1)
      assert.equal(eventsOf(handle.agent, 'approval/asked')[0].data.toolName, 'mcp__dsh__forged_tool')
      assert.equal(eventsOf(handle.agent, 'approval/decided')[0].data.outcome, 'rejected')
    } finally {
      unreg()
    }
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
