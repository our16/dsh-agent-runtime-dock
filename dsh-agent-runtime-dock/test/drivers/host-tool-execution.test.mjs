import test from 'node:test'
import assert from 'node:assert/strict'
import { HostToolBridge } from '../../src/drivers/opencode/host-tool-bridge.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function toolDef(name, options = {}) {
  return {
    name,
    description: 'test ' + name,
    parameters: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false },
    isConcurrencySafe: options.safe === true ? () => true : () => false,
    execute: async () => ({ ok: true }),
  }
}

class FakeClient {
  constructor() { this.operations = []; this.status = 'missing' }
  async setMcpServer(name, config) { this.operations.push(['set', name]); this.status = 'connected'; return { status: 204 } }
  async listMcpServers() { return { status: 200, json: { data: [{ name: 'dsh', status: { status: this.status } }] } } }
  async connectMcpServer(name) { this.operations.push(['connect', name]); this.status = 'connected'; return { status: 204 } }
  async disconnectMcpServer(name) { this.operations.push(['disconnect', name]); this.status = 'disconnected'; return { status: 204 } }
  async deleteMcpServer(name) { this.operations.push(['delete', name]); this.status = 'deleted'; return { status: 204 } }
}

function makeEnv(initialDefs, executeImpl, bridgeOptions = {}) {
  let definitions = initialDefs
  const listeners = new Set()
  const getAllCalls = []
  const executeCalls = []
  const context = {
    tools: {
      getAll(scope) { getAllCalls.push(scope); return definitions.slice() },
      execute(input) { executeCalls.push(input); return executeImpl(input) },
    },
    on(event, handler) { if (event === 'tools/change') listeners.add(handler) },
    off(event, handler) { if (event === 'tools/change') listeners.delete(handler) },
  }
  const client = new FakeClient()
  const adapter = { canonical: [], emitCanonical(type, payload) { this.canonical.push({ type, payload }) } }
  const facade = { id: 'facade-exec-object' }
  const bridge = new HostToolBridge({
    context, facade, client, adapter, dshSessionId: 'dsh-exec', nativeSessionId: 'ses_exec',
    changeDebounceMs: 5, pollIntervalMs: 5, connectTimeoutMs: 300, reconnectTimeoutMs: 200,
    waitRetries: 1, retryDelayMs: 10, isTurnActive: () => false, getTurnId: () => 7,
    ...bridgeOptions,
  })
  return { bridge, client, adapter, facade, getAllCalls, executeCalls, setTools(next) { definitions = next; for (const h of [...listeners]) h() }, listeners }
}

async function mcpPost(bridge, message, session) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + bridge.mcp.bearerToken }
  if (session !== undefined) headers['mcp-session-id'] = session
  const res = await fetch(bridge.mcp.url, { method: 'POST', headers, body: JSON.stringify(message), signal: AbortSignal.timeout(10000) })
  const text = await res.text()
  return { status: res.status, body: text === '' ? undefined : JSON.parse(text), session: res.headers.get('mcp-session-id') }
}
async function initialize(bridge) {
  const r = await mcpPost(bridge, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
  assert.equal(r.status, 200)
  return r.session
}
function callTool(bridge, session, id, name, args = {}) {
  return mcpPost(bridge, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, session)
}
async function waitFor(predicate, timeout = 2000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { if (predicate()) return true; await sleep(5) }
  return false
}

test('B2.3.3 execute: MCP tools/call runs ctx.tools.execute(agent: facade) once and maps text result', async () => {
  const env = makeEnv([toolDef('echo')], async (input) => ({
    results: [{ callId: input.calls[0].id, result: { isError: false, content: [{ type: 'text', text: 'ECHO:' + JSON.parse(input.calls[0].arguments).text }] } }],
    additionalContexts: [], concluded: false,
  }))
  try {
    await env.bridge.start()
    const session = await initialize(env.bridge)
    const res = await callTool(env.bridge, session, 41, 'echo', { text: 'hi' })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.result, { content: [{ type: 'text', text: 'ECHO:hi' }], isError: false })
    assert.equal(env.executeCalls.length, 1)
    const input = env.executeCalls[0]
    assert.equal(input.calls.length, 1)
    const block = input.calls[0]
    assert.equal(block.type, 'tool-call')
    assert.equal(block.name, 'echo')
    assert.deepEqual(JSON.parse(block.arguments), { text: 'hi' })
    assert.match(block.id, /^hostcall_/)
    assert.equal(input.agent, env.facade, 'execute must receive the exact facade object')
    assert.equal(input.signal instanceof AbortSignal, true)
    assert.equal(Object.hasOwn(input, 'log'), false, 'v1 is no-log: ToolBatchInput.log must not be passed')
    assert.equal(input.maxParallelToolCalls, 1)
    assert.equal(env.executeCalls.every((call) => call.agent === env.facade), true)
    const diag = env.bridge.snapshot()
    assert.equal(diag.stats.toolCallsReceived, 1)
    assert.equal(diag.stats.toolCallsCompleted, 1)
    assert.equal(diag.stats.toolCallsErrored, 0)
    assert.equal(diag.scheduler.completed, 1)
    assert.equal(diag.interactions.active.length, 0)
    assert.equal(diag.interactions.recent.length, 1)
    const rec = diag.interactions.recent[0]
    assert.match(rec.interactionId, UUID_RE)
    assert.notEqual(rec.interactionId, rec.dshCallId)
    assert.equal(rec.mcpRequestId, 41)
    assert.equal(rec.dshCallId, block.id)
    assert.equal(rec.ocCallId, null)
    assert.equal(rec.ocCallIdBinding, 'unavailable')
    assert.equal(rec.dshSessionId, 'dsh-exec')
    assert.equal(rec.nativeSessionId, 'ses_exec')
    assert.equal(rec.turnId, 7)
    assert.equal(rec.dshToolName, 'echo')
    assert.equal(rec.exposedName, 'dsh_echo')
    assert.equal(rec.status, 'completed')
    assert.equal(rec.mappedIsError, false)
    assert.equal(rec.dshResultIsError, false)
    const kinds = env.adapter.canonical.filter((e) => e.payload?.nativeType?.startsWith('host-tool.call.')).map((e) => e.payload.nativeType)
    assert.deepEqual(kinds, ['host-tool.call.started', 'host-tool.call.executing', 'host-tool.call.completed'])
    assert.equal(JSON.stringify(env.adapter.canonical).includes(env.bridge.mcp.bearerToken), false)
    assert.equal(JSON.stringify(diag).includes(env.bridge.mcp.bearerToken), false)
  } finally { await env.bridge.dispose() }
})

test('B2.3.3 execute: DSH isError result stays an MCP isError result with error type/reason', async () => {
  const env = makeEnv([toolDef('fail')], async (input) => ({
    results: [{ callId: input.calls[0].id, result: { isError: true, content: [{ type: 'text', text: 'Error: nope' }], error: { message: 'nope detail', info: { name: 'ToolError', code: 'BOOM' } } } }], concluded: false,
  }))
  try {
    await env.bridge.start(); const session = await initialize(env.bridge)
    const res = await callTool(env.bridge, session, 42, 'fail')
    assert.equal(res.body.result.isError, true)
    assert.equal(res.body.result.content.some((b) => b.text.includes('[Host Tool error ToolError/BOOM] nope detail')), true)
    const rec = env.bridge.snapshot().interactions.recent[0]
    assert.equal(rec.status, 'error')
    assert.equal(rec.mappedIsError, true)
    assert.equal(rec.dshResultIsError, true)
    assert.equal(rec.errorCode, 'BOOM')
    assert.equal(rec.errorName, 'ToolError')
    assert.equal(env.bridge.snapshot().stats.toolCallsErrored, 1)
  } finally { await env.bridge.dispose() }
})

test('B2.3.3 execute: image/file result is an explicit text-only error and diagnostics record kinds only', async () => {
  const env = makeEnv([toolDef('img')], async (input) => ({
    results: [{ callId: input.calls[0].id, result: { isError: false, content: [
      { type: 'text', text: 'before' },
      { type: 'image', attachment: { attachmentId: 'att_secret_img', mediaType: 'image/png', bytes: 4, width: 1, height: 1 } },
      { type: 'file', attachment: { attachmentId: 'att_secret_file', name: 'x', bytes: 9 } },
    ] } }], concluded: false,
  }))
  try {
    await env.bridge.start(); const session = await initialize(env.bridge)
    const res = await callTool(env.bridge, session, 43, 'img')
    assert.equal(res.body.result.isError, true)
    assert.equal(res.body.result.content[0].text, 'before')
    assert.equal(res.body.result.content.some((b) => b.text.includes('image content is not supported')), true)
    assert.equal(res.body.result.content.some((b) => b.text.includes('file content is not supported')), true)
    assert.equal(JSON.stringify(res.body).includes('att_secret_img'), false)
    assert.equal(JSON.stringify(res.body).includes('att_secret_file'), false)
    const rec = env.bridge.snapshot().interactions.recent[0]
    assert.deepEqual(rec.unsupportedContent, ['image', 'file'])
    assert.equal(rec.dshResultIsError, false)
    assert.equal(rec.mappedIsError, true)
    assert.equal(env.bridge.snapshot().stats.unsupportedContentResults, 1)
  } finally { await env.bridge.dispose() }
})

test('B2.3.3 execute: unknown / prefixed / malformed tool names are JSON-RPC errors, never DSH executions', async () => {
  const env = makeEnv([toolDef('echo')], async () => { throw new Error('must not execute') })
  try {
    await env.bridge.start(); const session = await initialize(env.bridge)
    const unknown = await callTool(env.bridge, session, 50, 'nope')
    assert.equal(unknown.body.error.code, -32602)
    const prefixed = await callTool(env.bridge, session, 51, 'dsh_echo')
    assert.equal(prefixed.body.error.code, -32602, 'MCP wire name is the raw DSH name, not the model visible prefix')
    const badArgs = await callTool(env.bridge, session, 52, 'echo', ['not', 'object'])
    assert.equal(badArgs.body.error.code, -32602)
    assert.equal(env.executeCalls.length, 0)
    assert.equal(env.bridge.snapshot().stats.toolCallsReceived, 0)
  } finally { await env.bridge.dispose() }
})

test('B2.3.3 execute: stale MCP session cannot execute after a successful refresh; new session can', async () => {
  const env = makeEnv([toolDef('echo')], async (input) => ({ results: [{ callId: input.calls[0].id, result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }], concluded: false }))
  try {
    await env.bridge.start(); const oldSession = await initialize(env.bridge)
    env.setTools([toolDef('echo'), toolDef('echo2')])
    assert.equal(await env.bridge.waitForReady(), true)
    assert.equal(env.bridge.snapshot().generation, 2)
    const stale = await callTool(env.bridge, oldSession, 60, 'echo')
    assert.equal(stale.body.error.code, -32602)
    assert.match(stale.body.error.message, /stale host tool session/)
    assert.equal(env.executeCalls.length, 0)
    const newSession = await initialize(env.bridge)
    assert.notEqual(newSession, oldSession)
    const ok = await callTool(env.bridge, newSession, 61, 'echo')
    assert.equal(ok.body.result.isError, false)
    assert.equal(env.executeCalls.length, 1)
  } finally { await env.bridge.dispose() }
})

test('B2.3.3 execute: concurrency-safe calls run in parallel; unsafe call is an exclusive barrier across MCP requests', async () => {
  const started = []
  const gates = new Map()
  const execute = (input) => {
    const name = input.calls[0].name
    started.push(name)
    const gate = Promise.withResolvers(); gates.set(name, gate)
    return gate.promise.then(() => ({ results: [{ callId: input.calls[0].id, result: { isError: false, content: [{ type: 'text', text: 'done:' + name }] } }], concluded: false }))
  }
  const env = makeEnv([toolDef('safe_a', { safe: true }), toolDef('safe_b', { safe: true }), toolDef('unsafe_c', { safe: false })], execute, { maxParallelToolCalls: 2 })
  try {
    await env.bridge.start(); const session = await initialize(env.bridge)
    const a1 = callTool(env.bridge, session, 70, 'safe_a')
    assert.equal(await waitFor(() => started.includes('safe_a')), true)
    const b1 = callTool(env.bridge, session, 71, 'safe_b')
    assert.equal(await waitFor(() => started.includes('safe_b')), true)
    assert.deepEqual(started, ['safe_a', 'safe_b'])
    assert.equal(env.bridge.snapshot().inFlightCalls, 2)
    gates.get('safe_a').resolve(); gates.get('safe_b').resolve()
    assert.equal((await a1).body.result.content[0].text, 'done:safe_a')
    assert.equal((await b1).body.result.content[0].text, 'done:safe_b')

    const a2 = callTool(env.bridge, session, 72, 'safe_a')
    assert.equal(await waitFor(() => started.filter((n) => n === 'safe_a').length === 2), true)
    const c = callTool(env.bridge, session, 73, 'unsafe_c')
    await sleep(30)
    assert.equal(started.includes('unsafe_c'), false, 'unsafe call waits for running safe call')
    gates.get('safe_a').resolve(); assert.equal((await a2).body.result.isError, false)
    assert.equal(await waitFor(() => started.includes('unsafe_c')), true)
    const b2 = callTool(env.bridge, session, 74, 'safe_b')
    await sleep(30)
    assert.equal(started.filter((n) => n === 'safe_b').length, 1, 'safe call stays queued behind exclusive barrier')
    gates.get('unsafe_c').resolve(); assert.equal((await c).body.result.content[0].text, 'done:unsafe_c')
    assert.equal(await waitFor(() => started.filter((n) => n === 'safe_b').length === 2), true)
    gates.get('safe_b').resolve(); assert.equal((await b2).body.result.content[0].text, 'done:safe_b')
    assert.equal(env.executeCalls.length, 5)
    assert.equal(env.bridge.snapshot().scheduler.completed, 5)
  } finally {
    for (const gate of gates.values()) gate.resolve()
    await env.bridge.dispose()
  }
})
