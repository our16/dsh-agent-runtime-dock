import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { createSdkMcpServer as officialCreateSdkMcpServer } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

if (hasDshPackages()) registerDshResolver()

const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const dshTools = await import('@deepseek-ai/dsh-tools')
const { createClaudeHostToolSnapshot } = await import('../../src/drivers/claude/host-tool-snapshot.mjs')
const { createClaudeHostToolServer, createClaudeHostToolHandler } = await import('../../src/drivers/claude/host-tool-bridge.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function obj(properties = {}, extra = {}) {
  return { type: 'object', properties, ...extra }
}

async function connectClient(instance) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'claude-acceptance-client', version: '1.0.0' })
  await Promise.all([client.connect(clientTransport), instance.connect(serverTransport)])
  return client
}

test('L2.1 acceptance H13/H18: no SDK MCP timeout, interactions capped at 20, diagnostics whitelisted', async () => {
  const snapshot = createClaudeHostToolSnapshot([
    { name: 'ping', description: 'Ping', parameters: obj({ text: { type: 'string' } }) },
  ])
  const seenOptions = []
  const diagnostics = []
  const facade = { id: 'acc-facade' }
  const executeCalls = []
  const context = {
    tools: {
      execute: async (input) => {
        executeCalls.push(input)
        const text = JSON.parse(input.calls[0].arguments).text
        return {
          results: [{
            callId: input.calls[0].id,
            result: { isError: false, content: [{ type: 'text', text: 'RESULT_SECRET:' + text }] },
          }],
          additionalContexts: [],
          concluded: false,
        }
      },
    },
  }
  const handler = createClaudeHostToolHandler({
    context,
    facade,
    snapshot,
    dshSessionId: 'dsh-acc',
    turn: 1,
    turnSignal: new AbortController().signal,
    emitDiagnostic: (nativeType, raw) => diagnostics.push({ nativeType, raw }),
  })
  const server = createClaudeHostToolServer(snapshot, {
    createSdkMcpServer: (options) => {
      seenOptions.push(options)
      return officialCreateSdkMcpServer(options)
    },
    executeToolCall: (tool, args, extra) => handler.handleToolCall(tool, args, extra),
  })
  // H13: no SDK MCP server timeout or per-tool permission policy set.
  assert.equal(Object.hasOwn(seenOptions[0], 'timeout'), false)
  assert.equal(Object.hasOwn(server.serverConfig, 'timeout'), false)
  assert.equal(Object.hasOwn(server.serverConfig, 'tools'), false)
  const client = await connectClient(server.instance)
  try {
    for (let index = 0; index < 25; index += 1) {
      const result = await client.callTool({ name: 'ping', arguments: { text: 'ARG_SECRET_' + index } })
      assert.equal(result.isError, false)
    }
    const diag = handler.snapshot()
    assert.equal(diag.stats.callsReceived, 25)
    assert.equal(diag.stats.callsCompleted, 25)
    assert.equal(diag.interactions.recent.length, 20, 'interaction ring keeps at most 20 entries')
    assert.equal(diag.interactions.recent.at(-1).dshToolName, 'ping')
    const serialized = JSON.stringify({ diag, diagnostics })
    assert.equal(serialized.includes('ARG_SECRET_'), false)
    assert.equal(serialized.includes('RESULT_SECRET'), false)
    assert.equal(diagnostics.length, 25)
    assert.equal(diagnostics.every((item) => item.nativeType === 'claude-host-tool.call.completed'), true)
    assert.equal(diagnostics.every((item) => !Object.hasOwn(item.raw, 'arguments') && !Object.hasOwn(item.raw, 'content')), true)
  } finally {
    await client.close()
    await server.close()
  }
})

async function setupHost(fakeOptions = {}, pluginOptions = {}) {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-l21-acc-'))
  const mounted = await host.mountPlugin({
    claude: { sdk, ...(pluginOptions.claude ?? {}) },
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

function defineHostTool(name, options = {}) {
  const calls = []
  const definition = dshTools.defineTool({
    name,
    description: 'Acceptance ' + name,
    parameters: { text: { type: 'string' } },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => [{ type: 'text', text: 'ACC_OK:' + value.echo }],
    },
    execute: async (args, exec) => {
      const record = { args, callId: exec.callId, agent: exec.agent, aborted: false }
      calls.push(record)
      try {
        if (typeof options.execute === 'function') return await options.execute(args, exec, record)
        return { ok: true, echo: args?.text ?? '' }
      } finally {
        record.aborted = exec.signal.aborted
      }
    },
  })
  return { definition, calls }
}

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(10)
  }
  return predicate()
}

function toolFlow({ rawName, input, id, out }) {
  return async (call) => {
    const wireName = 'mcp__dsh__' + rawName
    call.pushInit()
    call.streamToolUse({ id, name: wireName, input, index: 0 })
    call.pushAssistant([{ type: 'tool_use', id, name: wireName, input }], { stopReason: 'tool_use' })
    const permission = await call.askPermission(wireName, input, { toolUseID: id, requestId: 'req_' + id })
    out?.permissions.push(permission)
    if (permission.behavior === 'allow') {
      const client = await connectClient(call.options.mcpServers.dsh.instance)
      try {
        const result = await client.callTool({ name: rawName, arguments: input })
        out?.results.push(result)
        call.pushUserToolResult({ toolUseId: id, content: result.content, isError: result.isError === true })
      } finally {
        await client.close()
      }
    }
    call.pushAssistant('ACC_DONE')
    call.pushResult({ result: 'ACC_DONE' })
    call.end()
  }
}

dshTest('L2.1 acceptance H07: allowed-once host tool approval pair precedes tool result and turn/end', async () => {
  const out = { permissions: [], results: [] }
  const approvals = []
  const { host, dock } = await setupHost({
    onCall: toolFlow({ rawName: 'acc_allow', input: { text: 'ok' }, id: 'toolu_acc_allow', out }),
  })
  let handle; let unreg
  try {
    const tool = defineHostTool('acc_allow')
    unreg = host.ctx.tools.register(tool.definition)
    host.ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'acc_allow' ? { kind: 'ask', reason: 'ACC_ASK' } : next())
    host.ctx.on('approval/request', (req) => {
      approvals.push({ toolName: req.toolName, callId: req.callId })
      return 'allowed-once'
    })
    handle = await createSession(host, dock, 'acc-allow-order')
    handle.agent.followup(host.userMessage('allow'))
    await handle.agent.whenIdle()
    assert.equal(tool.calls.length, 1)
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0].toolName, 'acc_allow')
    assert.equal(approvals[0].callId, tool.calls[0].callId)
    assert.deepEqual(out.permissions[0], { behavior: 'allow' })
    assert.deepEqual(out.results[0], { content: [{ type: 'text', text: 'ACC_OK:ok' }], isError: false })
    const asked = eventsOf(handle.agent, 'approval/asked')
    const decided = eventsOf(handle.agent, 'approval/decided')
    assert.equal(asked.length, 1)
    assert.equal(decided.length, 1)
    assert.equal(asked[0].data.toolName, 'acc_allow')
    assert.equal(asked[0].data.callId, tool.calls[0].callId)
    assert.equal(decided[0].data.outcome, 'allowed-once')
    const toolCompletedRecord = eventsOf(handle.agent, 'plugin:agent-driver/claude-tool')
      .find((event) => event.data?.canonical === 'tool.completed')
    const turnEnd = eventsOf(handle.agent, 'turn/end')[0]
    assert.ok(toolCompletedRecord !== undefined)
    assert.equal(asked[0].seq < decided[0].seq, true)
    assert.equal(decided[0].seq < toolCompletedRecord.seq, true, 'DSH approval decided before tool_result projection')
    assert.equal(toolCompletedRecord.seq < turnEnd.seq, true, 'tool result before turn/end')
    assert.equal(handle.runtime.snapshot().hostTools.state, 'disposed')
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 acceptance H08: unavailable and policy=never host approvals fail closed without executing body', async () => {
  // unavailable approval channel (no approval/request answerer)
  {
    const out = { permissions: [], results: [] }
    const { host, dock } = await setupHost({
      onCall: toolFlow({ rawName: 'acc_unavailable', input: { text: 'no-channel' }, id: 'toolu_unavail', out }),
    })
    let handle; let unreg
    try {
      const tool = defineHostTool('acc_unavailable')
      unreg = host.ctx.tools.register(tool.definition)
      host.ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'acc_unavailable' ? { kind: 'ask', reason: 'ACC_UNAVAILABLE_ASK' } : next())
      handle = await createSession(host, dock, 'acc-unavailable')
      handle.agent.followup(host.userMessage('unavailable'))
      await handle.agent.whenIdle()
      assert.equal(tool.calls.length, 0)
      assert.deepEqual(out.permissions[0], { behavior: 'allow' })
      assert.equal(out.results[0].isError, true)
      assert.equal(out.results[0].content.some((block) => block.text.includes('APPROVAL_UNAVAILABLE') || block.text.includes('no approval channel')), true)
      assert.equal(eventsOf(handle.agent, 'approval/asked').length, 1)
      assert.equal(eventsOf(handle.agent, 'approval/decided').length, 1)
      assert.equal(eventsOf(handle.agent, 'approval/decided')[0].data.outcome, 'unavailable')
    } finally {
      try { unreg?.() } catch { /* ignore */ }
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }

  // policy=never: no answerer dispatch, rejected without executing body
  {
    const out = { permissions: [], results: [] }
    let answererCalls = 0
    const { host, dock } = await setupHost({
      onCall: toolFlow({ rawName: 'acc_never', input: { text: 'never' }, id: 'toolu_never', out }),
    })
    let handle; let unreg
    try {
      const tool = defineHostTool('acc_never')
      unreg = host.ctx.tools.register(tool.definition)
      host.ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'acc_never' ? { kind: 'ask', reason: 'ACC_NEVER_ASK' } : next())
      host.ctx.on('approval/request', () => { answererCalls += 1; return 'allowed-once' })
      handle = await createSession(host, dock, 'acc-never')
      handle.agent.session.append('approval/policy', { policy: 'never' })
      handle.agent.followup(host.userMessage('never'))
      await handle.agent.whenIdle()
      assert.equal(answererCalls, 0)
      assert.equal(tool.calls.length, 0)
      assert.deepEqual(out.permissions[0], { behavior: 'allow' })
      assert.equal(out.results[0].isError, true)
      assert.equal(out.results[0].content.some((block) => block.text.includes('APPROVAL_REJECTED') || block.text.includes('rejected')), true)
      assert.equal(eventsOf(handle.agent, 'approval/asked').length, 1)
      assert.equal(eventsOf(handle.agent, 'approval/decided').length, 1)
      assert.equal(eventsOf(handle.agent, 'approval/decided')[0].data.outcome, 'rejected')
    } finally {
      try { unreg?.() } catch { /* ignore */ }
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }
})

dshTest('L2.1 acceptance H10/H11: pending host approval cancelled by interrupt/cancel/dispose yields cancelled once and no body', async () => {
  for (const mode of ['interrupt', 'cancel', 'dispose']) {
    const sessionEvents = []
    const approvals = []
    const toolResults = []
    let client
    const { host, dock } = await setupHost({
      onCall: async (call) => {
        call.pushInit()
        client = await connectClient(call.options.mcpServers.dsh.instance)
        try {
          const result = await client.callTool({ name: 'acc_pending', arguments: { text: mode } })
          toolResults.push(result)
          call.pushUserToolResult({ toolUseId: 'toolu_' + mode, content: result.content, isError: result.isError === true })
          call.pushAssistant('PENDING_DONE')
          call.pushResult({ result: 'PENDING_DONE' })
          call.end()
        } catch (error) {
          toolResults.push({ clientError: String(error?.message ?? error) })
          call.pushResult({ result: 'PENDING_DONE' })
          call.end()
        } finally {
          await client.close().catch(() => {})
        }
      },
    })
    let handle; let unreg
    try {
      const tool = defineHostTool('acc_pending')
      unreg = host.ctx.tools.register(tool.definition)
      host.ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'acc_pending' ? { kind: 'ask', reason: 'ACC_PENDING_ASK' } : next())
      host.ctx.on('approval/request', (req) => {
        approvals.push({ toolName: req.toolName, callId: req.callId })
        return new Promise((resolve) => {
          if (req.signal?.aborted) { resolve('cancelled'); return }
          req.signal?.addEventListener('abort', () => resolve('cancelled'), { once: true })
        })
      })
      handle = await createSession(host, dock, 'acc-pending-' + mode)
      host.ctx.on('session/event', (session, event) => {
        if (session.id === handle.agent.session.id) sessionEvents.push(event)
      })
      handle.agent.followup(host.userMessage('pending approval ' + mode))
      assert.equal(await waitFor(() => sessionEvents.some((event) => event.type === 'approval/asked')), true, mode)
      assert.equal(approvals.length, 1, mode)
      assert.equal(approvals[0].toolName, 'acc_pending', mode)
      if (mode === 'interrupt') await handle.runtime.interrupt()
      else if (mode === 'cancel') await handle.runtime.cancel({ kind: 'user' })
      else await handle.dispose()
      assert.equal(await waitFor(() => sessionEvents.some((event) => event.type === 'approval/decided')), true, mode)
      assert.equal(await waitFor(() => sessionEvents.some((event) => event.type === 'turn/end')), true, mode)
      assert.equal(tool.calls.length, 0, mode + ': pending approval must not execute body')
      const asked = sessionEvents.filter((event) => event.type === 'approval/asked')
      const decided = sessionEvents.filter((event) => event.type === 'approval/decided')
      assert.equal(asked.length, 1, mode)
      assert.equal(decided.length, 1, mode)
      assert.equal(asked[0].data.toolName, 'acc_pending', mode)
      assert.match(asked[0].data.callId, /^hostcall_/, mode)
      assert.equal(decided[0].data.outcome, 'cancelled', mode)
      assert.equal(asked[0].seq < decided[0].seq, true, mode)
      const turnEnd = sessionEvents.find((event) => event.type === 'turn/end')
      assert.equal(turnEnd.data.reason.kind, 'aborted', mode)
      if (toolResults[0] !== undefined && toolResults[0].isError !== undefined) {
        assert.equal(toolResults[0].isError, true, mode)
        assert.equal(toolResults[0].content.some((block) => /APPROVAL_CANCELLED|ABORTED_BEFORE_DISPATCH|cancelled|canceled|aborted/i.test(block.text)), true, mode)
      }
      const snap = handle.runtime.snapshot()
      assert.equal(snap.hostTools.state, 'disposed', mode)
      assert.equal(snap.hostTools.inFlight, 0, mode)
      assert.equal(snap.approvals.hostToolGuard.bound, false, mode)
      assert.equal(await waitFor(() => handle.runtime.snapshot().hostTools?.scheduler?.running === 0 && handle.runtime.snapshot().hostTools?.scheduler?.queued === 0), true, mode)
      await sleep(30)
      assert.equal(tool.calls.length, 0, mode + ': no background body after cleanup')
    } finally {
      try { await client?.close?.() } catch { /* ignore */ }
      try { unreg?.() } catch { /* ignore */ }
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }
})

dshTest('L2.1 acceptance H10: next turn after host tool cancellation gets a fresh bridge and completes normally', async () => {
  let toolResults = []
  const { host, dock, sdk } = await setupHost({
    onCall: async (call) => {
      const isNext = call.promptText.includes('NEXT_TURN')
      const rawName = isNext ? 'acc_next' : 'acc_slow_cancel'
      const wireName = 'mcp__dsh__' + rawName
      call.pushInit()
      const client = await connectClient(call.options.mcpServers.dsh.instance)
      try {
        if (!isNext) {
          const pending = client.callTool({ name: rawName, arguments: { text: 'cancel' } }).catch(() => undefined)
          await pending
          call.pushResult({ result: 'CANCELLED' })
          call.end()
          return
        }
        const result = await client.callTool({ name: rawName, arguments: { text: 'next' } })
        toolResults.push(result)
        call.pushUserToolResult({ toolUseId: 'toolu_next', content: result.content, isError: result.isError === true })
        call.pushAssistant('NEXT_DONE')
        call.pushResult({ result: 'NEXT_DONE' })
        call.end()
      } finally {
        await client.close().catch(() => {})
      }
    },
  })
  let handle; let unregSlow; let unregNext
  try {
    const slow = defineHostTool('acc_slow_cancel', {
      execute: async (args, exec, record) => {
        await new Promise((resolve) => {
          if (exec.signal.aborted) resolve()
          else exec.signal.addEventListener('abort', resolve, { once: true })
        })
        return { ok: true, echo: 'slow' }
      },
    })
    const next = defineHostTool('acc_next')
    unregSlow = host.ctx.tools.register(slow.definition)
    unregNext = host.ctx.tools.register(next.definition)
    handle = await createSession(host, dock, 'acc-next-turn')
    handle.agent.followup(host.userMessage('CANCEL_HOST_TOOL'))
    assert.equal(await waitFor(() => slow.calls.length === 1), true)
    await handle.runtime.cancel({ kind: 'user' })
    await handle.agent.whenIdle()
    assert.equal(slow.calls[0].aborted, true)
    assert.equal(handle.runtime.snapshot().hostTools.state, 'disposed')
    assert.equal(handle.runtime.snapshot().hostTools.turn, 1)
    assert.deepEqual(sdk.calls[0].options.allowedTools, ['mcp__dsh__acc_next', 'mcp__dsh__acc_slow_cancel'])

    handle.agent.followup(host.userMessage('NEXT_TURN normal'))
    await handle.agent.whenIdle()
    assert.equal(next.calls.length, 1)
    assert.equal(toolResults[0].isError, false)
    assert.deepEqual(toolResults[0].content, [{ type: 'text', text: 'ACC_OK:next' }])
    const snap = handle.runtime.snapshot()
    assert.equal(snap.hostTools.state, 'disposed')
    assert.equal(snap.hostTools.turn, 2)
    assert.equal(snap.hostTools.stats.callsCompleted, 1)
    assert.equal(sdk.calls.length, 2)
    assert.deepEqual(sdk.calls[1].options.allowedTools, ['mcp__dsh__acc_next', 'mcp__dsh__acc_slow_cancel'])
    assert.notEqual(sdk.calls[1].options.mcpServers.dsh.instance, sdk.calls[0].options.mcpServers.dsh.instance)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end').map((event) => event.data.reason.kind), ['aborted', 'completed'])
  } finally {
    try { unregSlow?.() } catch { /* ignore */ }
    try { unregNext?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
