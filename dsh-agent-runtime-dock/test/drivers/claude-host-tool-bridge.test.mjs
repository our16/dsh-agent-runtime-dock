import test from 'node:test'
import assert from 'node:assert/strict'
import { createSdkMcpServer as officialCreateSdkMcpServer } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

const { createClaudeHostToolSnapshot } = await import('../../src/drivers/claude/host-tool-snapshot.mjs')
const {
  createClaudeHostToolHandler,
  createClaudeHostToolServer,
} = await import('../../src/drivers/claude/host-tool-bridge.mjs')

function obj(properties = {}, extra = {}) {
  return { type: 'object', properties, ...extra }
}

function makeDefinition(name, options = {}) {
  return {
    name,
    description: 'test ' + name,
    parameters: options.parameters ?? obj({ text: { type: 'string' } }),
    ...(options.safe === true ? { isConcurrencySafe: () => true } : {}),
    execute: async () => { throw new Error('definition.execute must never be called directly') },
  }
}

function batchFor(input, result) {
  return {
    results: [{ callId: input.calls[0].id, result }],
    additionalContexts: [],
    concluded: false,
  }
}

async function createHarness(options = {}) {
  const snapshot = createClaudeHostToolSnapshot(options.definitions ?? [makeDefinition('ping')])
  const executeCalls = []
  const diagnostics = []
  const facade = { id: 'facade-handler' }
  const turnController = new AbortController()
  const context = {
    tools: {
      execute: async (input) => {
        executeCalls.push(input)
        if (options.executeImpl !== undefined) return options.executeImpl(input)
        return batchFor(input, {
          isError: false,
          content: [{ type: 'text', text: 'ECHO:' + JSON.parse(input.calls[0].arguments).text }],
        })
      },
    },
  }
  const handler = createClaudeHostToolHandler({
    context,
    facade,
    snapshot,
    dshSessionId: 'dsh-handler-session',
    turn: 7,
    turnSignal: turnController.signal,
    emitDiagnostic: (nativeType, raw) => diagnostics.push({ nativeType, raw }),
    ...(options.handlerOptions ?? {}),
  })
  const server = createClaudeHostToolServer(snapshot, {
    createSdkMcpServer: officialCreateSdkMcpServer,
    executeToolCall: (tool, args, extra) => handler.handleToolCall(tool, args, extra),
  })
  let client
  if (server.hasTools) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: 'claude-host-tool-handler-client', version: '1.0.0' })
    await Promise.all([client.connect(clientTransport), server.instance.connect(serverTransport)])
  }
  return {
    snapshot,
    handler,
    server,
    client,
    executeCalls,
    diagnostics,
    facade,
    turnController,
    async close() {
      try { await client?.close() } catch { /* ignore */ }
      await server.close()
    },
  }
}

test('L2.1 P2.2 handler: executes snapshot tool via real MCP client and ctx.tools.execute(agent: facade)', async () => {
  const env = await createHarness()
  try {
    const result = await env.client.callTool({ name: 'ping', arguments: { text: 'hi' } })
    assert.deepEqual(result, {
      content: [{ type: 'text', text: 'ECHO:hi' }],
      isError: false,
    })
    assert.equal(env.executeCalls.length, 1)
    const input = env.executeCalls[0]
    assert.equal(input.agent, env.facade, 'execute must receive the exact facade object')
    assert.equal(input.calls.length, 1)
    const block = input.calls[0]
    assert.equal(block.type, 'tool-call')
    assert.equal(block.name, 'ping')
    assert.equal(block.arguments, '{"text":"hi"}')
    assert.match(block.id, /^hostcall_/)
    assert.equal(input.signal instanceof AbortSignal, true)
    assert.equal(input.maxParallelToolCalls, 1)
    assert.equal(Object.hasOwn(input, 'log'), false, 'v1 must not pass ToolBatchInput.log')
    assert.equal(Object.hasOwn(input, 'toolStep'), false)
    const diag = env.handler.snapshot()
    assert.equal(diag.stats.callsReceived, 1)
    assert.equal(diag.stats.callsCompleted, 1)
    assert.equal(diag.stats.callsErrored, 0)
    assert.equal(diag.inFlight, 0)
    assert.equal(diag.interactions.recent.length, 1)
    const rec = diag.interactions.recent[0]
    assert.equal(rec.dshToolName, 'ping')
    assert.equal(rec.wireName, 'mcp__dsh__ping')
    assert.equal(rec.dshCallId, block.id)
    assert.equal(rec.dshSessionId, 'dsh-handler-session')
    assert.equal(rec.turn, 7)
    assert.equal(rec.status, 'completed')
    assert.equal(rec.mappedIsError, false)
    assert.equal(rec.dshResultIsError, false)
    assert.match(rec.interactionId, /^[0-9a-f-]{36}$/i)
    assert.notEqual(rec.interactionId, rec.dshCallId)
    assert.equal(env.diagnostics.length, 1)
    assert.equal(env.diagnostics[0].nativeType, 'claude-host-tool.call.completed')
    assert.equal(env.diagnostics[0].raw.dshCallId, block.id)
    assert.equal(JSON.stringify(env.diagnostics[0]).includes('"hi"'), false, 'diagnostics must not log arguments')
  } finally {
    await env.close()
  }
})

test('L2.1 P2.2 handler: only snapshot-identical tool objects may execute; global/external tools are rejected', async () => {
  const env = await createHarness()
  try {
    const snapshotTool = env.snapshot.byRawName.get('ping')
    const forged = { ...snapshotTool }
    const directForged = await env.handler.handleToolCall(forged, { text: 'x' }, { requestId: 1 })
    assert.equal(directForged.isError, true)
    assert.match(directForged.content[0].text, /not in this turn snapshot/)
    const externalTool = {
      name: 'external',
      wireName: 'mcp__dsh__external',
      description: 'registered globally later',
      definition: {},
    }
    const directExternal = await env.handler.handleToolCall(externalTool, {}, { requestId: 2 })
    assert.equal(directExternal.isError, true)
    assert.match(directExternal.content[0].text, /not in this turn snapshot/)
    const unknown = await env.client.callTool({ name: 'external', arguments: {} })
    assert.equal(unknown.isError, true)
    assert.match(unknown.content[0].text, /not found/i)
    assert.equal(env.executeCalls.length, 0, 'no rejected call may reach ctx.tools.execute')
    const diag = env.handler.snapshot()
    assert.equal(diag.stats.callsRejected, 2)
    assert.equal(diag.stats.callsReceived, 2)
    assert.equal(diag.inFlight, 0)
    assert.deepEqual(diag.interactions.recent.map((item) => item.status), ['rejected', 'rejected'])
  } finally {
    await env.close()
  }
})

test('L2.1 P2.2 handler: argument schema/serialization errors are controlled and never reach DSH', async () => {
  const env = await createHarness()
  try {
    const invalid = await env.client.callTool({ name: 'ping', arguments: { text: 42 } })
    assert.equal(invalid.isError, true)
    assert.match(invalid.content[0].text, /Input validation error/)
    assert.equal(env.executeCalls.length, 0)

    const snapshotTool = env.snapshot.byRawName.get('ping')
    const arrayArgs = await env.handler.handleToolCall(snapshotTool, ['bad'], { requestId: 3 })
    assert.equal(arrayArgs.isError, true)
    assert.match(arrayArgs.content[0].text, /arguments must be a JSON object/)

    const circular = {}
    circular.self = circular
    const circularArgs = await env.handler.handleToolCall(snapshotTool, circular, { requestId: 4 })
    assert.equal(circularArgs.isError, true)
    assert.match(circularArgs.content[0].text, /not JSON-serializable/)

    assert.equal(env.executeCalls.length, 0)
    assert.equal(env.handler.snapshot().stats.callsRejected, 2)
  } finally {
    await env.close()
  }
})

test('L2.1 P2.2 handler: maps DSH business failure and non-text content explicitly, with redaction', async () => {
  let nextResult
  const env = await createHarness({
    executeImpl: async (input) => batchFor(input, nextResult),
  })
  try {
    nextResult = {
      isError: true,
      error: {
        message: 'boom sk-secretvalue123 Bearer abcdefghijklmnop',
        info: { name: 'ToolError', code: 'BOOM' },
      },
      content: [{ type: 'text', text: 'Error: boom' }],
    }
    const failed = await env.client.callTool({ name: 'ping', arguments: { text: 'x' } })
    assert.equal(failed.isError, true)
    assert.equal(failed.content[0].text, 'Error: boom')
    assert.match(failed.content[1].text, /^\[Host Tool error ToolError\/BOOM\] /)
    assert.equal(failed.content[1].text.includes('sk-secretvalue123'), false)
    assert.equal(failed.content[1].text.includes('abcdefghijklmnop'), false)
    let rec = env.handler.snapshot().interactions.recent.at(-1)
    assert.equal(rec.status, 'error')
    assert.equal(rec.mappedIsError, true)
    assert.equal(rec.dshResultIsError, true)
    assert.equal(rec.errorCode, 'BOOM')
    assert.equal(rec.errorName, 'ToolError')
    assert.equal(rec.errorMessage.includes('sk-secretvalue123'), false)
    assert.equal(env.diagnostics.at(-1).raw.errorMessage.includes('sk-secretvalue123'), false)

    nextResult = {
      isError: false,
      content: [
        { type: 'text', text: 'before' },
        { type: 'image', attachment: { attachmentId: 'att_secret_img' } },
        { type: 'file', attachment: { attachmentId: 'att_secret_file' } },
      ],
    }
    const mixed = await env.client.callTool({ name: 'ping', arguments: { text: 'x' } })
    assert.equal(mixed.isError, true)
    assert.equal(mixed.content[0].text, 'before')
    assert.match(mixed.content[1].text, /image content is not supported in v1/)
    assert.match(mixed.content[2].text, /file content is not supported in v1/)
    assert.match(mixed.content[3].text, /2 unsupported content block\(s\) \(image, file\) were not delivered/)
    assert.equal(JSON.stringify(mixed).includes('att_secret_img'), false)
    assert.equal(JSON.stringify(mixed).includes('att_secret_file'), false)
    rec = env.handler.snapshot().interactions.recent.at(-1)
    assert.deepEqual(rec.unsupportedContent, ['image', 'file'])
    assert.equal(rec.mappedIsError, true)
    assert.equal(rec.dshResultIsError, false)
    assert.equal(env.handler.snapshot().stats.unsupportedContent, 1)
  } finally {
    await env.close()
  }
})

test('L2.1 P2.2 handler: partial batch results are honored; missing/failed results become controlled errors', async () => {
  let mode = 'partial'
  const env = await createHarness({
    executeImpl: async (input) => {
      if (mode === 'partial') {
        const error = new Error('batch wrapper failed')
        error.partial = {
          results: [{
            callId: input.calls[0].id,
            result: { isError: false, content: [{ type: 'text', text: 'partial result' }] },
          }],
          additionalContexts: [{ id: 'ctx-1' }, { id: 'ctx-2' }],
          concluded: true,
        }
        throw error
      }
      if (mode === 'throw-secret') throw new Error('wrapper exploded sk-leak-1234567890')
      return { results: [], additionalContexts: [], concluded: false }
    },
  })
  try {
    const partial = await env.client.callTool({ name: 'ping', arguments: { text: 'x' } })
    assert.deepEqual(partial, {
      content: [{ type: 'text', text: 'partial result' }],
      isError: false,
    })
    let rec = env.handler.snapshot().interactions.recent.at(-1)
    assert.equal(rec.batchConcluded, true)
    assert.equal(rec.additionalContextsCount, 2)
    assert.equal(rec.status, 'completed')

    mode = 'throw-secret'
    const failed = await env.client.callTool({ name: 'ping', arguments: { text: 'x' } })
    assert.equal(failed.isError, true)
    assert.match(failed.content[0].text, /DSH host tool execution failed: wrapper exploded \[REDACTED\]/)
    assert.equal(failed.content[0].text.includes('sk-leak-1234567890'), false)
    rec = env.handler.snapshot().interactions.recent.at(-1)
    assert.equal(rec.status, 'error')
    assert.equal(rec.errorCode, 'CLAUDE_HOST_TOOL_BRIDGE_FAILED')

    mode = 'missing'
    const missing = await env.client.callTool({ name: 'ping', arguments: { text: 'x' } })
    assert.equal(missing.isError, true)
    assert.match(missing.content[0].text, /returned no result/)
    assert.equal(env.handler.snapshot().stats.callsReceived, 3)
    assert.equal(env.handler.snapshot().stats.callsCompleted, 1)
    assert.equal(env.handler.snapshot().stats.callsErrored, 2)
    assert.equal(env.handler.snapshot().inFlight, 0)
  } finally {
    await env.close()
  }
})

test('L2.1 P2.2 handler: repeated calls get independent IDs and diagnostics stay whitelisted', async () => {
  const env = await createHarness({
    executeImpl: async (input) => batchFor(input, {
      isError: false,
      value: { secretInternalValue: 'must-not-leak' },
      meta: { internal: true },
      content: [{ type: 'text', text: 'SECRET_RESULT_TEXT' }],
    }),
  })
  try {
    const first = await env.client.callTool({ name: 'ping', arguments: { text: 'arg-secret-one' } })
    const second = await env.client.callTool({ name: 'ping', arguments: { text: 'arg-secret-two' } })
    assert.equal(first.isError, false)
    assert.equal(second.isError, false)
    assert.equal(env.executeCalls.length, 2)
    const ids = env.executeCalls.map((input) => input.calls[0].id)
    assert.notEqual(ids[0], ids[1])
    assert.match(ids[0], /^hostcall_/)
    assert.match(ids[1], /^hostcall_/)
    const recs = env.handler.snapshot().interactions.recent
    assert.equal(recs.length, 2)
    assert.notEqual(recs[0].interactionId, recs[1].interactionId)
    assert.equal(recs[0].dshCallId, ids[0])
    assert.equal(recs[1].dshCallId, ids[1])
    const serializedDiag = JSON.stringify(env.handler.snapshot())
    assert.equal(serializedDiag.includes('arg-secret-one'), false)
    assert.equal(serializedDiag.includes('arg-secret-two'), false)
    assert.equal(serializedDiag.includes('SECRET_RESULT_TEXT'), false)
    assert.equal(serializedDiag.includes('must-not-leak'), false)
    const serializedEvents = JSON.stringify(env.diagnostics)
    assert.equal(serializedEvents.includes('arg-secret-one'), false)
    assert.equal(serializedEvents.includes('SECRET_RESULT_TEXT'), false)
    assert.equal(serializedEvents.includes('must-not-leak'), false)
  } finally {
    await env.close()
  }
})
