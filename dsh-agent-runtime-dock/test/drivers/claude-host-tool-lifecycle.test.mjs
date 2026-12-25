import test from 'node:test'
import assert from 'node:assert/strict'
import { createSdkMcpServer as officialCreateSdkMcpServer } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

const {
  ClaudeHostToolBridgeError,
  ClaudeHostToolTurn,
  CLAUDE_HOST_TOOL_BRIDGE_ERROR_CODE,
} = await import('../../src/drivers/claude/host-tool-bridge.mjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function obj(properties = {}, extra = {}) {
  return { type: 'object', properties, ...extra }
}

function makeDefinition(name, options = {}) {
  return {
    name,
    description: 'test ' + name,
    parameters: options.parameters ?? obj({ text: { type: 'string' } }),
    ...(options.safe === true ? { isConcurrencySafe: () => true } : {}),
    ...(options.unsafe === true ? { isConcurrencySafe: () => false } : {}),
    execute: async () => { throw new Error('definition.execute must never be called directly') },
  }
}

function batchFor(input, text, extra = {}) {
  return {
    results: [{
      callId: input.calls[0].id,
      result: { isError: false, content: [{ type: 'text', text: text ?? ('ECHO:' + JSON.parse(input.calls[0].arguments).text) }] },
    }],
    additionalContexts: [],
    concluded: false,
    ...extra,
  }
}

async function createHarness(options = {}) {
  const definitions = options.definitions ?? [makeDefinition('ping')]
  const executeCalls = []
  const diagnostics = []
  const getAllScopes = []
  const facade = { id: 'facade-lifecycle' }
  const context = {
    tools: {
      getAll(scope) {
        getAllScopes.push(scope)
        if (typeof options.getAllImpl === 'function') return options.getAllImpl(scope)
        return definitions.slice()
      },
      execute: async (input) => {
        executeCalls.push(input)
        if (typeof options.executeImpl === 'function') return options.executeImpl(input)
        return batchFor(input)
      },
    },
  }
  const turnController = options.turnController ?? new AbortController()
  const turn = new ClaudeHostToolTurn({
    context,
    facade,
    dshSessionId: 'dsh-lifecycle-session',
    turn: options.turn ?? 5,
    turnSignal: turnController.signal,
    createSdkMcpServer: options.createSdkMcpServer ?? officialCreateSdkMcpServer,
    emitDiagnostic: options.adapter === undefined
      ? (nativeType, raw) => diagnostics.push({ nativeType, raw })
      : undefined,
    adapter: options.adapter,
    maxParallelToolCalls: options.maxParallelToolCalls,
    drainTimeoutMs: options.drainTimeoutMs ?? 1500,
    now: options.now,
  })
  let client
  const started = await (async () => {
    await turn.start()
    if (turn.hasTools) {
      const config = turn.mcpServers.dsh
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      client = new Client({ name: 'claude-host-tool-lifecycle-client', version: '1.0.0' })
      await Promise.all([client.connect(clientTransport), config.instance.connect(serverTransport)])
    }
    return true
  })()
  assert.equal(started, true)
  return {
    turn,
    client,
    executeCalls,
    diagnostics,
    getAllScopes,
    facade,
    turnController,
    async close() {
      try { await client?.close() } catch { /* ignore */ }
      await turn.dispose()
    },
  }
}

test('L2.1 P2.3 turn: start/getters/quiescence snapshot and idempotent dispose', async () => {
  const env = await createHarness({
    definitions: [makeDefinition('ping'), makeDefinition('ralph-loop')],
  })
  try {
    assert.equal(env.getAllScopes.length, 1)
    assert.equal(env.getAllScopes[0], env.facade)
    assert.equal(env.turn.hasTools, true)
    assert.equal(env.turn.active, true)
    assert.equal(env.turn.turn, 5)
    assert.deepEqual(env.turn.allowedTools, ['mcp__dsh__ping', 'mcp__dsh__ralph-loop'])
    assert.equal(env.turn.isWireName('mcp__dsh__ping'), true)
    assert.equal(env.turn.isWireName('ping'), false)
    assert.equal(env.turn.isWireName('mcp__dsh__missing'), false)
    assert.equal(env.turn.mcpServers.dsh.type, 'sdk')
    assert.equal(env.turn.mcpServers.dsh.name, 'dsh')
    const snap = env.turn.snapshot()
    assert.equal(snap.state, 'ready')
    assert.equal(snap.active, true)
    assert.equal(snap.turn, 5)
    assert.equal(snap.serverName, 'dsh')
    assert.equal(snap.wirePrefix, 'mcp__dsh__')
    assert.deepEqual(snap.snapshot.tools.map((tool) => tool.name), ['ping', 'ralph-loop'])
    assert.equal(snap.snapshot.version, 1)
    assert.equal(snap.snapshot.count, 2)
    assert.equal(snap.scheduler.maxParallel, 1)
    assert.equal(snap.scheduler.running, 0)
    assert.equal(snap.scheduler.queued, 0)
    assert.equal(snap.inFlight, 0)
    assert.equal(snap.stats.failedStarts, 0)
    assert.equal(snap.stats.quiescenceTimeouts, 0)
    assert.deepEqual(snap.interactions, { active: [], recent: [] })
    assert.equal(snap.lastError, null)
    assert.equal(await env.turn.start(), env.turn, 'start() is idempotent')
    assert.equal(env.getAllScopes.length, 1, 'second start does not re-read the registry')
    assert.equal(await env.turn.waitForQuiescence(50), true)

    await env.turn.dispose()
    assert.equal(env.turn.active, false)
    assert.equal(env.turn.isWireName('mcp__dsh__ping'), false)
    const disposed = env.turn.snapshot()
    assert.equal(disposed.state, 'disposed')
    assert.equal(disposed.active, false)
    await env.turn.dispose()
    await assert.rejects(() => env.turn.start(), (error) => error instanceof ClaudeHostToolBridgeError)
  } finally {
    try { await env.client?.close() } catch { /* ignore */ }
  }
})

test('L2.1 P2.3 turn: empty snapshot starts without MCP server and rejects wire names', async () => {
  let serverCalls = 0
  const env = await createHarness({
    definitions: [{ name: 'run_code', description: 'reserved', parameters: obj() }],
    createSdkMcpServer: (options) => {
      serverCalls += 1
      return officialCreateSdkMcpServer(options)
    },
  })
  try {
    assert.equal(serverCalls, 0)
    assert.equal(env.turn.hasTools, false)
    assert.equal(env.turn.mcpServers, undefined)
    assert.deepEqual(env.turn.allowedTools, [])
    assert.equal(env.turn.isWireName('mcp__dsh__run_code'), false)
    assert.equal(env.turn.active, true)
    const snap = env.turn.snapshot()
    assert.equal(snap.snapshot.count, 0)
    assert.equal(snap.snapshot.skipped.some((item) => item.name === 'run_code' && item.reason === 'reserved_name'), true)
    assert.equal(await env.turn.waitForQuiescence(10), true)
  } finally {
    await env.turn.dispose()
  }
})

test('L2.1 P2.3 turn: start failures are explicit, redacted and counted', async () => {
  const secrets = 'sk-start-secret-1234567890'
  const failing = new ClaudeHostToolTurn({
    context: {
      tools: {
        getAll() { throw new Error('registry unavailable ' + secrets) },
        execute: async () => { throw new Error('unused') },
      },
    },
    facade: { id: 'f' },
    dshSessionId: 'dsh-fail',
    turn: 1,
    turnSignal: new AbortController().signal,
    createSdkMcpServer: officialCreateSdkMcpServer,
    emitDiagnostic: () => {},
  })
  await assert.rejects(
    () => failing.start(),
    (error) => {
      assert.equal(error instanceof ClaudeHostToolBridgeError, true)
      assert.equal(error.code, CLAUDE_HOST_TOOL_BRIDGE_ERROR_CODE)
      assert.equal(error.message.includes(secrets), false)
      assert.equal(error.message.includes('[REDACTED]'), true)
      return true
    },
  )
  const snap = failing.snapshot()
  assert.equal(snap.state, 'failed')
  assert.equal(snap.active, false)
  assert.equal(snap.stats.failedStarts, 1)
  assert.equal(snap.lastError.stage, 'start')
  assert.equal(JSON.stringify(snap).includes(secrets), false)
  await failing.dispose()
  assert.equal(failing.snapshot().state, 'disposed')

  const badServer = new ClaudeHostToolTurn({
    context: {
      tools: {
        getAll: () => [makeDefinition('ping')],
        execute: async () => { throw new Error('unused') },
      },
    },
    facade: { id: 'f' },
    dshSessionId: 'dsh-fail-2',
    turn: 1,
    turnSignal: new AbortController().signal,
    createSdkMcpServer: () => { throw new Error('sdk server exploded') },
    emitDiagnostic: () => {},
  })
  await assert.rejects(
    () => badServer.start(),
    (error) => error instanceof ClaudeHostToolBridgeError && error.code === CLAUDE_HOST_TOOL_BRIDGE_ERROR_CODE,
  )
  assert.equal(badServer.snapshot().stats.failedStarts, 1)
  await badServer.dispose()

  assert.throws(() => new ClaudeHostToolTurn({}), ClaudeHostToolBridgeError)
  assert.throws(() => new ClaudeHostToolTurn({
    context: { tools: { getAll: () => [], execute: async () => ({}) } },
    facade: {},
    dshSessionId: 'x',
    turn: 1,
    turnSignal: undefined,
    createSdkMcpServer: officialCreateSdkMcpServer,
  }), ClaudeHostToolBridgeError)
  assert.throws(() => new ClaudeHostToolTurn({
    context: { tools: { getAll: () => [], execute: async () => ({}) } },
    facade: {},
    dshSessionId: 'x',
    turn: 1,
    turnSignal: new AbortController().signal,
    createSdkMcpServer: officialCreateSdkMcpServer,
    maxParallelToolCalls: 0,
  }), RangeError)
})

test('L2.1 P2.3 signals: bridge abort cancels a running DSH call and makes the turn inactive', async () => {
  const started = Promise.withResolvers()
  const env = await createHarness({
    definitions: [makeDefinition('slow')],
    executeImpl: async (input) => {
      started.resolve(input)
      if (!input.signal.aborted) {
        await new Promise((resolve) => input.signal.addEventListener('abort', resolve, { once: true }))
      }
      return batchFor(input, null, {
        results: [{
          callId: input.calls[0].id,
          result: {
            isError: true,
            error: { message: 'aborted by bridge', info: { name: 'ToolAbortError', code: 'ABORTED' } },
            content: [{ type: 'text', text: 'Error: aborted' }],
          },
        }],
      })
    },
  })
  try {
    const pending = env.client.callTool({ name: 'slow', arguments: {} })
    const input = await started.promise
    assert.equal(input.signal.aborted, false)
    env.turn.abort()
    assert.equal(input.signal.aborted, true)
    const result = await pending
    assert.equal(result.isError, true)
    assert.match(result.content[1].text, /\[Host Tool error ToolAbortError\/ABORTED\] aborted by bridge/)
    assert.equal(await env.turn.waitForQuiescence(1000), true)
    const snap = env.turn.snapshot()
    assert.equal(snap.active, false)
    assert.equal(env.turn.isWireName('mcp__dsh__slow'), false)
    assert.equal(snap.inFlight, 0)
    assert.equal(snap.scheduler.running, 0)
    assert.equal(snap.scheduler.queued, 0)
    assert.equal(snap.stats.aborted, 1)
    assert.equal(snap.stats.callsCompleted, 0)
    assert.equal(snap.stats.callsErrored, 1)
  } finally {
    await env.close()
  }
})

test('L2.1 P2.3 signals: turn AbortSignal and MCP extra.signal both propagate to DSH execution', async () => {
  const turnController = new AbortController()
  const started1 = Promise.withResolvers()
  const executeImpl = async (input, label) => {
    if (label === 'turn') started1.resolve(input)
    if (!input.signal.aborted) {
      await new Promise((resolve) => input.signal.addEventListener('abort', resolve, { once: true }))
    }
    return batchFor(input, null, {
      results: [{
        callId: input.calls[0].id,
        result: {
          isError: true,
          error: { message: 'aborted', info: { name: 'ToolAbortError', code: 'ABORTED_BEFORE_DISPATCH' } },
          content: [{ type: 'text', text: 'Error: aborted' }],
        },
      }],
    })
  }
  const env = await createHarness({
    definitions: [makeDefinition('slow')],
    turnController,
    executeImpl: (input) => executeImpl(input, 'turn'),
  })
  try {
    const pending = env.client.callTool({ name: 'slow', arguments: {} })
    const input = await started1.promise
    turnController.abort('turn-cancelled')
    assert.equal(input.signal.aborted, true)
    const result = await pending
    assert.equal(result.isError, true)
    assert.match(result.content[1].text, /ABORTED_BEFORE_DISPATCH/)
    assert.equal(await env.turn.waitForQuiescence(1000), true)
    assert.equal(env.turn.snapshot().stats.aborted, 1)
  } finally {
    await env.close()
  }

  const started2 = Promise.withResolvers()
  const env2 = await createHarness({
    definitions: [makeDefinition('slow')],
    executeImpl: async (input) => {
      started2.resolve(input)
      if (!input.signal.aborted) {
        await new Promise((resolve) => input.signal.addEventListener('abort', resolve, { once: true }))
      }
      return batchFor(input, null, {
        results: [{
          callId: input.calls[0].id,
          result: {
            isError: true,
            error: { message: 'mcp cancelled', info: { name: 'ToolAbortError', code: 'ABORTED' } },
            content: [{ type: 'text', text: 'Error: aborted' }],
          },
        }],
      })
    },
  })
  try {
    const abort = new AbortController()
    const pending = env2.client.callTool({ name: 'slow', arguments: {} }, undefined, { signal: abort.signal })
    const input = await started2.promise
    abort.abort('mcp-request-cancelled')
    await assert.rejects(() => pending)
    assert.equal(input.signal.aborted, true)
    assert.equal(await env2.turn.waitForQuiescence(1000), true)
    assert.equal(env2.turn.snapshot().inFlight, 0)
    assert.equal(env2.turn.snapshot().stats.callsReceived, 1)
  } finally {
    await env2.close()
  }
})

test('L2.1 P2.3 scheduler: maxParallel 1 serializes safe calls, maxParallel 2 parallelizes safe, unsafe is a barrier', async () => {
  const makeTracked = () => {
    let active = 0
    let maxActive = 0
    const order = []
    const timings = {}
    const executeImpl = async (input) => {
      const name = input.calls[0].name
      active += 1
      maxActive = Math.max(maxActive, active)
      if (!(name in timings)) timings[name] = { startedAt: Date.now() }
      const delay = namesDelay[name] ?? 15
      await sleep(delay)
      active -= 1
      if (timings[name].endedAt === undefined) timings[name].endedAt = Date.now()
      order.push(name)
      return batchFor(input, 'OK:' + name)
    }
    const namesDelay = { a: 50, b: 50, c: 50, d: 15, e: 50 }
    return { executeImpl, order, timings, get maxActive() { return maxActive } }
  }

  const safeDefs = [makeDefinition('a', { safe: true }), makeDefinition('b', { safe: true })]
  const serial = makeTracked()
  const envSerial = await createHarness({
    definitions: safeDefs,
    executeImpl: serial.executeImpl,
    maxParallelToolCalls: 1,
  })
  try {
    const [a, b] = await Promise.all([
      envSerial.client.callTool({ name: 'a', arguments: {} }),
      envSerial.client.callTool({ name: 'b', arguments: {} }),
    ])
    assert.equal(a.isError, false)
    assert.equal(b.isError, false)
    assert.equal(serial.maxActive, 1, 'default maxParallelToolCalls=1 must serialize even safe calls')
    assert.equal(envSerial.turn.snapshot().scheduler.maxParallel, 1)
    assert.equal(envSerial.turn.snapshot().scheduler.completed, 2)
  } finally {
    await envSerial.close()
  }

  const parallel = makeTracked()
  const envParallel = await createHarness({
    definitions: safeDefs,
    executeImpl: parallel.executeImpl,
    maxParallelToolCalls: 2,
  })
  try {
    const [a, b] = await Promise.all([
      envParallel.client.callTool({ name: 'a', arguments: {} }),
      envParallel.client.callTool({ name: 'b', arguments: {} }),
    ])
    assert.equal(a.isError, false)
    assert.equal(b.isError, false)
    assert.equal(parallel.maxActive, 2, 'concurrency-safe calls may overlap up to maxParallel')
    assert.equal(envParallel.turn.snapshot().scheduler.running, 0)
  } finally {
    await envParallel.close()
  }

  const barrier = makeTracked()
  const barrierDefs = [
    makeDefinition('c', { safe: true }),
    makeDefinition('d', { unsafe: true }),
    makeDefinition('e', { safe: true }),
  ]
  const envBarrier = await createHarness({
    definitions: barrierDefs,
    executeImpl: barrier.executeImpl,
    maxParallelToolCalls: 2,
  })
  try {
    const pending = [
      envBarrier.client.callTool({ name: 'c', arguments: {} }),
      envBarrier.client.callTool({ name: 'd', arguments: {} }),
      envBarrier.client.callTool({ name: 'e', arguments: {} }),
    ]
    const results = await Promise.all(pending)
    assert.equal(results.every((result) => result.isError === false), true)
    assert.deepEqual(barrier.order, ['c', 'd', 'e'])
    assert.equal(barrier.maxActive, 1, 'unsafe call is an exclusive barrier; queued safe call waits behind it')
    assert.equal(barrier.timings.d.startedAt >= barrier.timings.c.endedAt, true)
    assert.equal(barrier.timings.e.startedAt >= barrier.timings.d.endedAt, true)
  } finally {
    await envBarrier.close()
  }
})

test('L2.1 P2.3 quiescence: bounded wait reports timeout, then resolves after tool settlement', async () => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const env = await createHarness({
    definitions: [makeDefinition('slow')],
    executeImpl: async (input) => {
      started.resolve(input)
      await release.promise
      return batchFor(input, 'RELEASED')
    },
    drainTimeoutMs: 200,
  })
  try {
    const pending = env.client.callTool({ name: 'slow', arguments: {} })
    await started.promise
    assert.equal(await env.turn.waitForQuiescence(20), false)
    let snap = env.turn.snapshot()
    assert.equal(snap.stats.quiescenceTimeouts, 1)
    assert.equal(snap.lastError.stage, 'quiescence')
    assert.equal(snap.inFlight, 1)
    assert.equal(env.diagnostics.some((item) => item.nativeType === 'claude-host-tool.quiescence-timeout'), true)
    release.resolve()
    const result = await pending
    assert.deepEqual(result, { content: [{ type: 'text', text: 'RELEASED' }], isError: false })
    assert.equal(await env.turn.waitForQuiescence(1000), true)
    snap = env.turn.snapshot()
    assert.equal(snap.inFlight, 0)
    assert.equal(snap.scheduler.running, 0)
    assert.equal(snap.scheduler.queued, 0)
  } finally {
    await env.close()
  }
})

test('L2.1 P2.3 dispose: waits for in-flight tool quiescence, aborts it, closes server and is idempotent', async () => {
  const started = Promise.withResolvers()
  let bodyAborted = false
  let bodyFinished = false
  const env = await createHarness({
    definitions: [makeDefinition('slow')],
    executeImpl: async (input) => {
      started.resolve(input)
      await new Promise((resolve) => {
        if (input.signal.aborted) resolve()
        else input.signal.addEventListener('abort', resolve, { once: true })
      })
      bodyAborted = input.signal.aborted
      await sleep(10)
      bodyFinished = true
      return batchFor(input, null, {
        results: [{
          callId: input.calls[0].id,
          result: {
            isError: true,
            error: { message: 'disposed', info: { name: 'ToolAbortError', code: 'ABORTED' } },
            content: [{ type: 'text', text: 'Error: disposed' }],
          },
        }],
      })
    },
    drainTimeoutMs: 1000,
  })
  try {
    const pending = env.client.callTool({ name: 'slow', arguments: {} })
    await started.promise
    const disposePromise = env.turn.dispose()
    assert.equal(env.turn.active, false)
    assert.equal(env.turn.isWireName('mcp__dsh__slow'), false)
    const secondDispose = env.turn.dispose()
    assert.equal(secondDispose, disposePromise)
    await disposePromise
    assert.equal(bodyAborted, true)
    assert.equal(bodyFinished, true)
    const result = await pending.catch((error) => ({ clientError: String(error?.message ?? error) }))
    assert.equal(result.clientError === undefined || result.isError === true, true)
    const snap = env.turn.snapshot()
    assert.equal(snap.state, 'disposed')
    assert.equal(snap.inFlight, 0)
    assert.equal(snap.scheduler.running, 0)
    assert.equal(snap.scheduler.queued, 0)
    assert.equal(snap.stats.callsReceived, 1)
    await sleep(30)
    assert.equal(env.turn.snapshot().scheduler.completed, 1, 'no background task may continue after dispose')
    assert.equal(env.executeCalls.length, 1)
  } finally {
    try { await env.client?.close() } catch { /* ignore */ }
  }
})

test('L2.1 P2.3 adapter diagnostics: driver.raw whitelist without arguments/results', async () => {
  const canonical = []
  const adapter = {
    emitCanonical(type, payload) { canonical.push({ type, payload }) },
  }
  const env = await createHarness({
    definitions: [makeDefinition('ping')],
    adapter,
    executeImpl: async (input) => batchFor(input, 'SECRET_RESULT_BODY'),
  })
  try {
    const result = await env.client.callTool({ name: 'ping', arguments: { text: 'SECRET_ARG_VALUE' } })
    assert.equal(result.isError, false)
    const rawEvents = canonical.filter((event) => event.type === 'driver.raw')
    assert.equal(rawEvents.length, 1)
    assert.equal(rawEvents[0].payload.nativeType, 'claude-host-tool.call.completed')
    const serialized = JSON.stringify(canonical)
    assert.equal(serialized.includes('SECRET_ARG_VALUE'), false)
    assert.equal(serialized.includes('SECRET_RESULT_BODY'), false)
  } finally {
    await env.close()
  }
})
