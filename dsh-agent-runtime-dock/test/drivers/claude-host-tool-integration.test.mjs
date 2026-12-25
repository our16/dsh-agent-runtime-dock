import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()

const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const { createSdkMcpServer } = await import('@anthropic-ai/claude-agent-sdk')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
const dshTools = await import('@deepseek-ai/dsh-tools')
const dshScope = await import('@deepseek-ai/dsh-scope')
const { ClaudeHostToolTurn } = await import('../../src/drivers/claude/host-tool-bridge.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function setupHost(options = {}) {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  if (options.mountTimeoutPolicy === true) {
    const timeoutPolicy = await import('@deepseek-ai/dsh-tool-call-timeout-policy')
    await host.ctx.plugin(timeoutPolicy)
  }
  const sdk = createFakeClaudeSdk({ autoRespond: false })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-l21-p2-'))
  const mounted = await host.mountPlugin({
    claude: { sdk },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  return { host, dock, sdk, root }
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
    description: options.description ?? ('Claude L2.1 P2.4 ' + name),
    parameters: {
      text: { type: 'string', ...(options.optionalText === true ? {} : { required: true }), description: 'input text' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: options.render ?? ((args, value) => [{ type: 'text', text: 'TOOL_OK:' + value.echo }]),
    },
    ...(options.safe === true ? { isConcurrencySafe: () => true } : {}),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    execute: async (args, exec) => {
      const record = {
        name,
        args,
        callId: exec.callId,
        agent: exec.agent,
        hasSignal: exec.signal instanceof AbortSignal,
        startedAt: Date.now(),
      }
      calls.push(record)
      try {
        if (typeof options.execute === 'function') return await options.execute(args, exec, record)
        if (options.delayMs > 0) await sleep(options.delayMs)
        if (options.fail === true) throw new Error(options.failMessage ?? ('tool failure: ' + name))
        return { ok: true, echo: args?.text ?? '', name }
      } finally {
        record.endedAt = Date.now()
        record.signalAborted = exec.signal.aborted
      }
    },
  })
  return { definition, calls }
}

async function connectClient(instance) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'claude-host-tool-p24-client', version: '1.0.0' })
  await Promise.all([
    client.connect(clientTransport),
    instance.connect(serverTransport),
  ])
  return client
}

async function createBridge(host, facade, options = {}) {
  const controller = options.controller ?? new AbortController()
  const turn = new ClaudeHostToolTurn({
    context: host.ctx,
    facade,
    dshSessionId: facade.session?.id ?? 'dsh-p24',
    turn: options.turn ?? 1,
    turnSignal: controller.signal,
    createSdkMcpServer,
    maxParallelToolCalls: options.maxParallelToolCalls,
    drainTimeoutMs: options.drainTimeoutMs ?? 1500,
  })
  await turn.start()
  const client = turn.hasTools ? await connectClient(turn.mcpServers.dsh.instance) : undefined
  return {
    turn,
    client,
    controller,
    async close() {
      try { await client?.close() } catch { /* ignore */ }
      await turn.dispose()
    },
  }
}

async function createToolContext(host) {
  let pluginCtx
  const fiber = host.ctx.plugin({
    name: 'claude-p24-tools-ctx',
    inject: ['tools'],
    apply(ctx) { pluginCtx = ctx },
  })
  await fiber
  return { ctx: pluginCtx, dispose: async () => { try { await fiber.dispose?.() } catch { /* ignore */ } } }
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

dshTest('L2.1 P2.4 real: MCP tools/list projection and tools/call success through real DSH ctx.tools.execute', async () => {
  const { host, dock, sdk } = await setupHost()
  let handle; let unreg; let bridge
  try {
    const tool = defineHostTool('p24_echo', {
      render: (args, value) => [{ type: 'text', text: 'ECHO_TEXT:' + value.echo }],
    })
    unreg = host.ctx.tools.register(tool.definition)
    handle = await createSession(host, dock, 'p24-echo')
    bridge = await createBridge(host, handle.agent, { turn: 3 })
    const listed = await bridge.client.listTools()
    const offered = listed.tools.find((item) => item.name === 'p24_echo')
    assert.ok(offered)
    assert.equal(offered.description, 'Claude L2.1 P2.4 p24_echo')
    assert.equal(offered.inputSchema.type, 'object')
    assert.deepEqual(offered.inputSchema.required, ['text'])
    assert.equal(offered.inputSchema.properties.text.type, 'string')
    assert.equal(offered.inputSchema.properties.text.description, 'input text')
    assert.equal(listed.tools.some((item) => item.name.startsWith('mcp__dsh__')), false, 'MCP tools/list exposes raw DSH names')
    assert.deepEqual([...bridge.turn.allowedTools], ['mcp__dsh__p24_echo'])
    assert.equal(bridge.turn.isWireName('mcp__dsh__p24_echo'), true)

    const result = await bridge.client.callTool({ name: 'p24_echo', arguments: { text: 'hello-dsh' } })
    assert.deepEqual(result, {
      content: [{ type: 'text', text: 'ECHO_TEXT:hello-dsh' }],
      isError: false,
    })
    assert.equal(tool.calls.length, 1)
    assert.deepEqual(tool.calls[0].args, { text: 'hello-dsh' })
    assert.equal(tool.calls[0].agent, handle.agent, 'execute must receive the exact facade agent')
    assert.match(tool.calls[0].callId, /^hostcall_/)
    assert.equal(tool.calls[0].hasSignal, true)
    const snap = bridge.turn.snapshot()
    assert.equal(snap.stats.callsReceived, 1)
    assert.equal(snap.stats.callsCompleted, 1)
    assert.equal(snap.stats.callsErrored, 0)
    assert.equal(snap.inFlight, 0)
    assert.equal(snap.scheduler.completed, 1)
    const rec = snap.interactions.recent.at(-1)
    assert.equal(rec.dshCallId, tool.calls[0].callId)
    assert.equal(rec.dshToolName, 'p24_echo')
    assert.equal(rec.status, 'completed')
    assert.equal(eventsOf(handle.agent, 'tool/call').length, 0, 'v1 no-log: no DSH tool/call rows')
    assert.equal(eventsOf(handle.agent, 'tool/result').length, 0, 'v1 no-log: no DSH tool/result rows')
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await bridge?.close().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
    void sdk
  }
})

dshTest('L2.1 P2.4 real: parameter validation, business failure and non-text results', async () => {
  const { host, dock } = await setupHost()
  let handle; let bridge; let unregFail; let unregMixed
  try {
    const echo = defineHostTool('p24_check')
    const failing = defineHostTool('p24_fail', { fail: true, failMessage: 'P24 expected business failure' })
    const mixed = defineHostTool('p24_mixed', {
      optionalText: true,
      render: () => [
        { type: 'text', text: 'before' },
        { type: 'image', attachment: { attachmentId: 'att_secret_img', mediaType: 'image/png', bytes: 4, width: 1, height: 1 } },
        { type: 'file', attachment: { attachmentId: 'att_secret_file', name: 'x', bytes: 9 } },
      ],
    })
    let unregEcho = host.ctx.tools.register(echo.definition)
    unregFail = host.ctx.tools.register(failing.definition)
    unregMixed = host.ctx.tools.register(mixed.definition)
    try {
      handle = await createSession(host, dock, 'p24-errors')
      bridge = await createBridge(host, handle.agent)

      const invalid = await bridge.client.callTool({ name: 'p24_check', arguments: {} })
      assert.equal(invalid.isError, true)
      assert.match(invalid.content[0].text, /Input validation error/)
      assert.equal(echo.calls.length, 0, 'schema validation rejects before DSH execute')

      const failed = await bridge.client.callTool({ name: 'p24_fail', arguments: { text: 'boom' } })
      assert.equal(failed.isError, true)
      assert.equal(failing.calls.length, 1)
      assert.equal(failed.content.some((block) => block.text.includes('P24 expected business failure')), true)
      assert.match(failed.content.at(-1).text, /\[Host Tool error (?:TOOL_ERROR|[^/\]]+\/[^/\]]+)\] P24 expected business failure/)
      let rec = bridge.turn.snapshot().interactions.recent.at(-1)
      assert.equal(rec.status, 'error')
      assert.equal(rec.mappedIsError, true)
      assert.equal(rec.dshResultIsError, true)

      const mixedResult = await bridge.client.callTool({ name: 'p24_mixed', arguments: {} })
      assert.equal(mixedResult.isError, true)
      assert.equal(mixedResult.content[0].text, 'before')
      assert.equal(mixedResult.content.some((block) => block.text.includes('image content is not supported')), true)
      assert.equal(mixedResult.content.some((block) => block.text.includes('file content is not supported')), true)
      assert.equal(JSON.stringify(mixedResult).includes('att_secret_img'), false)
      assert.equal(JSON.stringify(mixedResult).includes('att_secret_file'), false)
      rec = bridge.turn.snapshot().interactions.recent.at(-1)
      assert.deepEqual(rec.unsupportedContent, ['image', 'file'])
      assert.equal(bridge.turn.snapshot().stats.unsupportedContent, 1)
      assert.equal(mixed.calls.length, 1)
    } finally {
      try { unregEcho?.() } catch { /* ignore */ }
    }
  } finally {
    try { unregFail?.() } catch { /* ignore */ }
    try { unregMixed?.() } catch { /* ignore */ }
    await bridge?.close().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 P2.4 real: tool absent from snapshot is never executed, even if registered globally later', async () => {
  const { host, dock } = await setupHost()
  let handle; let bridge; let unregAlpha; let unregBeta
  try {
    const alpha = defineHostTool('p24_alpha')
    const beta = defineHostTool('p24_beta')
    unregAlpha = host.ctx.tools.register(alpha.definition)
    handle = await createSession(host, dock, 'p24-snapshot')
    bridge = await createBridge(host, handle.agent)
    const listedBefore = await bridge.client.listTools()
    assert.deepEqual(listedBefore.tools.map((tool) => tool.name), ['p24_alpha'])

    unregBeta = host.ctx.tools.register(beta.definition)
    const listedAfter = await bridge.client.listTools()
    assert.deepEqual(listedAfter.tools.map((tool) => tool.name), ['p24_alpha'], 'turn snapshot must stay immutable')
    const rejected = await bridge.client.callTool({ name: 'p24_beta', arguments: { text: 'x' } })
    assert.equal(rejected.isError, true)
    assert.match(rejected.content[0].text, /not found/i)
    assert.equal(beta.calls.length, 0, 'tool registered after snapshot must not execute')

    // A tool in the snapshot but removed from DSH before dispatch fails closed
    // through ctx.tools.execute (UNKNOWN_TOOL) without running its body.
    unregAlpha()
    unregAlpha = undefined
    const removed = await bridge.client.callTool({ name: 'p24_alpha', arguments: { text: 'y' } })
    assert.equal(removed.isError, true)
    assert.equal(alpha.calls.length, 0, 'removed DSH tool must not run even though snapshot still names it')
    const rec = bridge.turn.snapshot().interactions.recent.at(-1)
    assert.equal(rec.status, 'error')
    assert.equal(rec.errorCode, 'UNKNOWN_TOOL')
  } finally {
    try { unregAlpha?.() } catch { /* ignore */ }
    try { unregBeta?.() } catch { /* ignore */ }
    await bridge?.close().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 P2.4 real: approval allowed-once and rejected execute through DSH ApprovalService only', async () => {
  const { host, dock, sdk } = await setupHost()
  let handle; let bridge; let controller; let unregAllow; let unregReject
  const approvals = []
  let preExecuteAsks = 0
  try {
    const allowTool = defineHostTool('p24_allow', { render: (args, value) => [{ type: 'text', text: 'ALLOWED_RESULT:' + value.echo }] })
    const rejectTool = defineHostTool('p24_reject')
    unregAllow = host.ctx.tools.register(allowTool.definition)
    unregReject = host.ctx.tools.register(rejectTool.definition)
    host.ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === 'p24_allow' || exec.name === 'p24_reject') {
        preExecuteAsks += 1
        return { kind: 'ask', reason: 'P24_APPROVAL_REQUIRED' }
      }
      return next()
    })
    host.ctx.on('approval/request', (req) => {
      approvals.push({ toolName: req.toolName, callId: req.callId })
      return req.toolName === 'p24_allow' ? 'allowed-once' : 'rejected'
    })
    handle = await createSession(host, dock, 'p24-approval')
    handle.agent.followup(host.userMessage('P24 approval turn'))
    assert.equal(await waitFor(() => sdk.calls.length === 1 && sdk.calls[0]?.firstPrompt !== undefined), true, 'fake SDK query starts')
    await sdk.calls[0].firstPrompt.promise
    assert.equal(handle.runtime.snapshot().activeTurnId, 1, 'DSH turn must be open for ApprovalService audit pair')
    controller = new AbortController()
    bridge = await createBridge(host, handle.agent, { controller })

    const allowed = await bridge.client.callTool({ name: 'p24_allow', arguments: { text: 'yes' } })
    assert.deepEqual(allowed, {
      content: [{ type: 'text', text: 'ALLOWED_RESULT:yes' }],
      isError: false,
    })
    assert.equal(allowTool.calls.length, 1)
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0].toolName, 'p24_allow')
    assert.equal(approvals[0].callId, allowTool.calls[0].callId)
    const asked1 = eventsOf(handle.agent, 'approval/asked')
    const decided1 = eventsOf(handle.agent, 'approval/decided')
    assert.equal(asked1.length, 1)
    assert.equal(decided1.length, 1)
    assert.equal(asked1[0].data.toolName, 'p24_allow')
    assert.equal(asked1[0].data.callId, allowTool.calls[0].callId)
    assert.equal(decided1[0].data.outcome, 'allowed-once')
    assert.equal(asked1[0].seq < decided1[0].seq, true)

    const rejected = await bridge.client.callTool({ name: 'p24_reject', arguments: { text: 'no' } })
    assert.equal(rejected.isError, true)
    assert.equal(rejectTool.calls.length, 0, 'rejected approval must not execute the tool body')
    assert.equal(rejected.content.some((block) => block.text.includes('APPROVAL_REJECTED') || block.text.includes('user rejected')), true)
    assert.equal(approvals.length, 2)
    assert.equal(approvals[1].toolName, 'p24_reject')
    const asked2 = eventsOf(handle.agent, 'approval/asked')
    const decided2 = eventsOf(handle.agent, 'approval/decided')
    assert.equal(asked2.length, 2)
    assert.equal(decided2.length, 2)
    assert.equal(decided2[1].data.outcome, 'rejected')
    const rec = bridge.turn.snapshot().interactions.recent.at(-1)
    assert.equal(rec.status, 'error')
    assert.equal(rec.errorCode, 'APPROVAL_REJECTED')
    assert.equal(preExecuteAsks, 2, 'Claude host tools run DSH pre-execute ask exactly once per call (no second approval)')
    assert.equal(JSON.stringify(bridge.turn.snapshot()).includes('P24_APPROVAL_REQUIRED'), false)
  } finally {
    try { unregAllow?.() } catch { /* ignore */ }
    try { unregReject?.() } catch { /* ignore */ }
    bridge?.controller?.abort?.()
    await bridge?.close().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 P2.4 real: turn cancel, DSH timeout and bridge dispose propagate signals and drain quiescence', async () => {
  const { host, dock } = await setupHost({ mountTimeoutPolicy: true })
  const controller = new AbortController()
  let handle; let bridge; let unregSlow; let unregTimeout
  try {
    const started = Promise.withResolvers()
    const slow = defineHostTool('p24_slow', {
      execute: async (args, exec, record) => {
        started.resolve(record)
        await new Promise((resolve) => {
          if (exec.signal.aborted) resolve()
          else exec.signal.addEventListener('abort', resolve, { once: true })
        })
        return { ok: true, echo: 'aborted:' + exec.signal.aborted }
      },
    })
    const timed = defineHostTool('p24_timeout', {
      optionalText: true,
      timeoutMs: 40,
      execute: async (args, exec) => {
        await new Promise((resolve) => {
          if (exec.signal.aborted) resolve()
          else exec.signal.addEventListener('abort', resolve, { once: true })
        })
        return { ok: true, echo: 'timeout-signal-observed' }
      },
    })
    unregSlow = host.ctx.tools.register(slow.definition)
    unregTimeout = host.ctx.tools.register(timed.definition)
    handle = await createSession(host, dock, 'p24-cancel-timeout')
    bridge = await createBridge(host, handle.agent, { controller })

    const pendingCancel = bridge.client.callTool({ name: 'p24_slow', arguments: { text: 'slow' } })
    const startedRecord = await started.promise
    assert.equal(startedRecord.signalAborted, undefined)
    controller.abort('turn-cancel')
    const cancelled = await pendingCancel
    assert.equal(cancelled.isError, true)
    assert.match(cancelled.content.at(-1).text, /ABORTED/)
    assert.equal(slow.calls[0].signalAborted, true)
    assert.equal(await bridge.turn.waitForQuiescence(1000), true)
    assert.equal(bridge.turn.snapshot().stats.aborted, 1)

    await bridge.close()
    bridge = await createBridge(host, handle.agent, { controller: new AbortController() })
    const timeoutStarted = Date.now()
    const timeoutResult = await bridge.client.callTool({ name: 'p24_timeout', arguments: {} })
    const elapsed = Date.now() - timeoutStarted
    assert.equal(timeoutResult.isError, true)
    assert.equal(timeoutResult.content.some((block) => block.text.includes('TOOL_TIMEOUT')), true)
    assert.equal(timed.calls[0].signalAborted, true)
    assert.ok(elapsed < 1500, 'DSH timeoutMs must win quickly, got ' + elapsed + 'ms')
    assert.equal(await bridge.turn.waitForQuiescence(1000), true)
  } finally {
    try { unregSlow?.() } catch { /* ignore */ }
    try { unregTimeout?.() } catch { /* ignore */ }
    await bridge?.close().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }

  // Bridge dispose while an in-flight DSH tool body is running.
  const env2 = await setupHost()
  let handle2; let bridge2; let unregDispose
  const disposeStarted = Promise.withResolvers()
  try {
    const disposer = defineHostTool('p24_dispose', {
      execute: async (args, exec, record) => {
        disposeStarted.resolve(record)
        await new Promise((resolve) => {
          if (exec.signal.aborted) resolve()
          else exec.signal.addEventListener('abort', resolve, { once: true })
        })
        await sleep(10)
        return { ok: true, echo: 'disposed' }
      },
    })
    unregDispose = env2.host.ctx.tools.register(disposer.definition)
    handle2 = await createSession(env2.host, env2.dock, 'p24-dispose')
    bridge2 = await createBridge(env2.host, handle2.agent, { drainTimeoutMs: 1000 })
    const pending = bridge2.client.callTool({ name: 'p24_dispose', arguments: { text: 'dispose' } })
    await disposeStarted.promise
    await bridge2.turn.dispose()
    const result = await pending.catch((error) => ({ isError: true, content: [{ type: 'text', text: String(error?.message ?? error) }] }))
    assert.equal(result.isError, true)
    assert.equal(disposer.calls[0].signalAborted, true)
    const snap = bridge2.turn.snapshot()
    assert.equal(snap.state, 'disposed')
    assert.equal(snap.inFlight, 0)
    assert.equal(snap.scheduler.running, 0)
    assert.equal(snap.scheduler.queued, 0)
    await sleep(30)
    assert.equal(disposer.calls.length, 1, 'no additional tool body after dispose')
    assert.equal(bridge2.turn.snapshot().scheduler.completed, 1)
  } finally {
    try { unregDispose?.() } catch { /* ignore */ }
    try { await bridge2?.client?.close?.() } catch { /* ignore */ }
    await bridge2?.turn?.dispose?.().catch(() => {})
    await handle2?.dispose?.().catch(() => {})
    await env2.host.dispose()
  }
})

dshTest('L2.1 P2.4 real: multi-session isolation and concurrency/duplicate-call invariants', async () => {
  const { host, dock } = await setupHost()
  let handleA; let handleB; let bridgeA; let bridgeB; let toolCtx
  let unregA1; let unregA2; let unregB; let unregSafeA; let unregSafeB; let unregUnsafe
  try {
    toolCtx = await createToolContext(host)
    const callsA = []
    const callsB = []
    const toolA = defineHostTool('p24_scope_a', { execute: async (args) => { callsA.push(args); return { ok: true, echo: 'A:' + args.text } } })
    const toolB = defineHostTool('p24_scope_b', { execute: async (args) => { callsB.push(args); return { ok: true, echo: 'B:' + args.text } } })
    handleA = await createSession(host, dock, 'p24-iso-a')
    handleB = await createSession(host, dock, 'p24-iso-b')
    const scopeA = dshScope.createScope(toolCtx.ctx, handleA.agent)
    const scopeB = dshScope.createScope(toolCtx.ctx, handleB.agent)
    unregA1 = scopeA.ctx.tools.register(toolA.definition)
    unregB = scopeB.ctx.tools.register(toolB.definition)
    bridgeA = await createBridge(host, handleA.agent)
    bridgeB = await createBridge(host, handleB.agent)
    assert.deepEqual((await bridgeA.client.listTools()).tools.map((tool) => tool.name), ['p24_scope_a'])
    assert.deepEqual((await bridgeB.client.listTools()).tools.map((tool) => tool.name), ['p24_scope_b'])

    const resA = await bridgeA.client.callTool({ name: 'p24_scope_a', arguments: { text: 'one' } })
    assert.deepEqual(resA, { content: [{ type: 'text', text: 'TOOL_OK:A:one' }], isError: false })
    assert.equal(callsA.length, 1)
    assert.equal(callsB.length, 0)
    assert.equal(toolA.calls[0].agent, handleA.agent)
    const resB = await bridgeB.client.callTool({ name: 'p24_scope_b', arguments: { text: 'two' } })
    assert.deepEqual(resB, { content: [{ type: 'text', text: 'TOOL_OK:B:two' }], isError: false })
    assert.equal(callsA.length, 1)
    assert.equal(callsB.length, 1)
    assert.equal(toolB.calls[0].agent, handleB.agent)

    await bridgeA.close()
    const resB2 = await bridgeB.client.callTool({ name: 'p24_scope_b', arguments: { text: 'three' } })
    assert.equal(resB2.isError, false)
    assert.equal(callsB.length, 2)
    await bridgeA.close()
    await bridgeB.close()
    bridgeA = undefined
    bridgeB = undefined
    try { unregA1?.(); unregA1 = undefined } catch { /* ignore */ }
    try { unregB?.(); unregB = undefined } catch { /* ignore */ }

    // Concurrency and duplicate call IDs with real DSH tools.
    const safeA = defineHostTool('p24_safe_a', { safe: true, delayMs: 80, render: (args, value) => [{ type: 'text', text: 'SAFE_A:' + value.echo }] })
    const safeB = defineHostTool('p24_safe_b', { safe: true, delayMs: 80, render: (args, value) => [{ type: 'text', text: 'SAFE_B:' + value.echo }] })
    const unsafe = defineHostTool('p24_unsafe_c', { delayMs: 30, render: (args, value) => [{ type: 'text', text: 'UNSAFE_C:' + value.echo }] })
    unregSafeA = host.ctx.tools.register(safeA.definition)
    unregSafeB = host.ctx.tools.register(safeB.definition)
    unregUnsafe = host.ctx.tools.register(unsafe.definition)
    bridgeA = await createBridge(host, handleA.agent, { maxParallelToolCalls: 2 })
    const concurrent = await Promise.all([
      bridgeA.client.callTool({ name: 'p24_safe_a', arguments: { text: 'a' } }),
      bridgeA.client.callTool({ name: 'p24_safe_b', arguments: { text: 'b' } }),
      bridgeA.client.callTool({ name: 'p24_unsafe_c', arguments: { text: 'c' } }),
    ])
    assert.deepEqual(concurrent.map((item) => item.content[0].text), ['SAFE_A:a', 'SAFE_B:b', 'UNSAFE_C:c'])
    assert.equal(concurrent.every((item) => item.isError === false), true)
    const ca = safeA.calls[0]
    const cb = safeB.calls[0]
    const cc = unsafe.calls[0]
    assert.equal(Math.max(ca.startedAt, cb.startedAt) < Math.min(ca.endedAt, cb.endedAt), true, 'safe calls overlap with maxParallelToolCalls=2')
    assert.equal(cc.startedAt >= Math.max(ca.endedAt, cb.endedAt), true, 'unsafe call waits for running safe calls')
    const ids = [ca.callId, cb.callId, cc.callId]
    assert.equal(new Set(ids).size, 3, 'each MCP call gets an independent dshCallId')
    assert.equal(ids.every((id) => /^hostcall_/.test(id)), true)
    const recent = bridgeA.turn.snapshot().interactions.recent
    assert.equal(new Set(recent.map((item) => item.interactionId)).size, 3)
    assert.equal(new Set(recent.map((item) => item.dshCallId)).size, 3)
    assert.equal(bridgeA.turn.snapshot().scheduler.completed, 3)
    assert.equal(bridgeA.turn.snapshot().inFlight, 0)
  } finally {
    try { unregA1?.() } catch { /* ignore */ }
    try { unregA2?.() } catch { /* ignore */ }
    try { unregB?.() } catch { /* ignore */ }
    try { unregSafeA?.() } catch { /* ignore */ }
    try { unregSafeB?.() } catch { /* ignore */ }
    try { unregUnsafe?.() } catch { /* ignore */ }
    await bridgeA?.close().catch(() => {})
    await bridgeB?.close().catch(() => {})
    await handleA?.dispose?.().catch(() => {})
    await handleB?.dispose?.().catch(() => {})
    await toolCtx?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
