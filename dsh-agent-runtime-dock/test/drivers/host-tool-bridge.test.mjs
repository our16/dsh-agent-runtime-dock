import test from 'node:test'
import assert from 'node:assert/strict'
import { HostToolBridge } from '../../src/drivers/opencode/host-tool-bridge.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tool = (name) => ({ name, description: 'test ' + name, parameters: { type: 'object', properties: {} } })

class FakeClient {
  constructor() {
    this.operations = []
    this.status = 'missing'
    this.failDisconnectOnce = false
    this.failConnectCount = 0
    this.failSetOnce = false
  }
  async setMcpServer(name, config, options = {}) {
    this.operations.push({ op: 'set', name, config, signal: options.signal !== undefined })
    if (this.failSetOnce) { this.failSetOnce = false; throw new Error('fake set failure') }
    this.status = 'connected'
    return { status: 204, json: undefined }
  }
  async listMcpServers(options = {}) {
    return { status: 200, json: { data: [{ name: 'dsh', status: { status: this.status } }] } }
  }
  async connectMcpServer(name, options = {}) {
    this.operations.push({ op: 'connect', name, signal: options.signal !== undefined })
    if (this.failConnectCount > 0) { this.failConnectCount -= 1; throw new Error('fake connect failure') }
    this.status = 'connected'
    return { status: 204 }
  }
  async disconnectMcpServer(name, options = {}) {
    this.operations.push({ op: 'disconnect', name, signal: options.signal !== undefined })
    if (this.failDisconnectOnce) { this.failDisconnectOnce = false; throw new Error('fake disconnect failure') }
    this.status = 'disconnected'
    return { status: 204 }
  }
  async deleteMcpServer(name, options = {}) {
    this.operations.push({ op: 'delete', name })
    this.status = 'deleted'
    return { status: 204 }
  }
  opsSince(index) { return this.operations.slice(index).map((o) => o.op) }
}

function makeContext(initial = []) {
  let definitions = initial
  const listeners = new Set()
  const getAllCalls = []
  return {
    tools: { getAll(scope) { getAllCalls.push(scope); return definitions.slice() } },
    on(event, handler) { if (event === 'tools/change') listeners.add(handler) },
    off(event, handler) { if (event === 'tools/change') listeners.delete(handler) },
    setTools(next) { definitions = next; for (const handler of [...listeners]) handler() },
    listeners,
    getAllCalls,
  }
}
function makeAdapter() {
  const canonical = []
  return { canonical, emitCanonical(type, payload) { canonical.push({ type, payload }) } }
}
function makeBridge(overrides = {}) {
  const client = overrides.client ?? new FakeClient()
  const context = overrides.context ?? makeContext(overrides.tools ?? [tool('alpha')])
  const facade = overrides.facade ?? { id: 'facade-object' }
  const adapter = overrides.adapter ?? makeAdapter()
  const bridge = new HostToolBridge({
    context, facade, client, adapter,
    dshSessionId: overrides.dshSessionId ?? 'dsh-session-a',
    nativeSessionId: overrides.nativeSessionId ?? 'ses_native_a',
    serverName: 'dsh',
    changeDebounceMs: 5, pollIntervalMs: 5, connectTimeoutMs: 300, reconnectTimeoutMs: 200,
    waitRetries: 1, retryDelayMs: 10,
    isTurnActive: overrides.isTurnActive ?? (() => false),
    ...(overrides.bridgeOptions ?? {}),
  })
  return { bridge, client, context, facade, adapter }
}

async function mcpPost(bridge, message, session) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + bridge.mcp.bearerToken }
  if (session !== undefined) headers['mcp-session-id'] = session
  const res = await fetch(bridge.mcp.url, { method: 'POST', headers, body: JSON.stringify(message), signal: AbortSignal.timeout(5000) })
  const text = await res.text()
  return { status: res.status, body: text === '' ? undefined : JSON.parse(text), session: res.headers.get('mcp-session-id') }
}
async function initialize(bridge) {
  const res = await mcpPost(bridge, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
  assert.equal(res.status, 200)
  return res.session
}
async function listNames(bridge, session) {
  const res = await mcpPost(bridge, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, session)
  return res.body.result.tools.map((t) => t.name)
}

test('B2.3.2 bridge: start uses facade snapshot, loopback ephemeral URL and bearer config; raw names reach MCP', async () => {
  const { bridge, client, context, facade } = makeBridge({
    tools: [tool('alpha'), { name: 'dsh_prefixed', description: 'x', parameters: { type: 'object' } }, { name: 'bad name', description: 'x', parameters: { type: 'object' } }],
  })
  try {
    const started = await bridge.start()
    assert.equal(started.state, 'ready')
    assert.equal(started.generation, 1)
    assert.equal(started.snapshot.version, 1)
    assert.deepEqual(started.snapshot.tools.map((t) => t.name), ['alpha'])
    assert.deepEqual(started.snapshot.skipped.map((s) => s.reason).sort(), ['invalid_name', 'prefix_reserved'])
    assert.equal(started.host, '127.0.0.1')
    assert.ok(started.port > 0)
    assert.equal(JSON.stringify(started).includes(bridge.mcp.bearerToken), false, 'token must not appear in diagnostics')
    assert.equal(context.getAllCalls.length, 1)
    assert.equal(context.getAllCalls[0], facade, 'getAll must receive the exact facade object identity')
    const set = client.operations.find((o) => o.op === 'set')
    assert.equal(set.config.url, bridge.mcp.url)
    assert.equal(set.config.type, 'remote')
    assert.equal(set.config.headers.Authorization, 'Bearer ' + bridge.mcp.bearerToken)
    const session = await initialize(bridge)
    assert.deepEqual(await listNames(bridge, session), ['alpha'])
    const wrongToken = await fetch(bridge.mcp.url, { method: 'POST', headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(2000) })
    assert.equal(wrongToken.status, 401)
  } finally { await bridge.dispose() }
})

test('B2.3.2 bridge: idle tools/change reconnects via disconnect+connect; old session keeps pinned snapshot; new session sees change', async () => {
  const { bridge, client, context, facade } = makeBridge()
  try {
    await bridge.start()
    const oldSession = await initialize(bridge)
    assert.deepEqual(await listNames(bridge, oldSession), ['alpha'])
    const opsBefore = client.operations.length
    context.setTools([tool('alpha'), tool('gamma')])
    assert.equal(await bridge.waitForReady(), true)
    assert.deepEqual(client.opsSince(opsBefore), ['disconnect', 'connect'])
    assert.equal(bridge.snapshot().generation, 2)
    assert.equal(bridge.snapshot().snapshot.version, 2)
    assert.deepEqual(bridge.snapshot().snapshot.tools.map((t) => t.name), ['alpha', 'gamma'])
    assert.equal(context.getAllCalls.every((scope) => scope === facade), true)
    assert.deepEqual(await listNames(bridge, oldSession), ['alpha'], 'old MCP session must stay on the old immutable snapshot')
    const newSession = await initialize(bridge)
    assert.notEqual(newSession, oldSession)
    assert.deepEqual(await listNames(bridge, newSession), ['alpha', 'gamma'])
    const opsAfterRefresh = client.operations.length
    context.setTools([tool('alpha'), tool('gamma')])
    assert.equal(await bridge.waitForReady(), true)
    assert.equal(client.operations.length, opsAfterRefresh, 'same digest must not reconnect')
    assert.equal(bridge.snapshot().stats.noopRefreshes, 1)
    assert.equal(bridge.snapshot().generation, 2)
  } finally { await bridge.dispose() }
})

test('B2.3.2 bridge: tools/change during an active turn is deferred without disconnect; turn end flushes before next send', async () => {
  let active = true
  const { bridge, client, context } = makeBridge({ isTurnActive: () => active })
  try {
    await bridge.start()
    const opsBefore = client.operations.length
    context.setTools([tool('alpha'), tool('beta')])
    await sleep(30)
    assert.equal(client.operations.length, opsBefore, 'must not disconnect while a turn is active')
    assert.equal(bridge.snapshot().pendingRefresh, true)
    assert.equal(bridge.snapshot().generation, 1)
    assert.equal(bridge.snapshot().snapshot.version, 1)
    assert.equal(await bridge.waitForReady(), false, 'waitForReady must not start a reconnect while a turn is active')
    assert.equal(client.operations.length, opsBefore)
    active = false
    assert.equal(await bridge.onTurnEnded(), true)
    assert.deepEqual(client.opsSince(opsBefore), ['disconnect', 'connect'])
    assert.equal(bridge.snapshot().generation, 2)
    assert.deepEqual(bridge.snapshot().snapshot.tools.map((t) => t.name), ['alpha', 'beta'])
    const session = await initialize(bridge)
    assert.deepEqual(await listNames(bridge, session), ['alpha', 'beta'])
  } finally { await bridge.dispose() }
})

test('B2.3.2 bridge: in-flight tools/call blocks reconnect until call settles and turn ends', async () => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { bridge, client, context } = makeBridge({
    bridgeOptions: { onToolCall: async () => { started.resolve(); await release.promise; return { content: [{ type: 'text', text: 'ok' }] } } },
  })
  try {
    await bridge.start()
    const session = await initialize(bridge)
    const pending = mcpPost(bridge, { jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'alpha', arguments: {} } }, session)
    await started.promise
    assert.equal(bridge.snapshot().inFlightCalls, 1)
    const opsBefore = client.operations.length
    context.setTools([tool('alpha'), tool('beta')])
    await sleep(30)
    assert.equal(client.operations.length, opsBefore, 'must not disconnect an in-flight tool call')
    assert.equal(bridge.snapshot().pendingRefresh, true)
    release.resolve()
    const result = await pending
    assert.equal(result.body.result.content[0].text, 'ok')
    assert.equal(bridge.snapshot().inFlightCalls, 0)
    assert.equal(await bridge.onTurnEnded(), true)
    assert.deepEqual(client.opsSince(opsBefore), ['disconnect', 'connect'])
    assert.equal(bridge.snapshot().generation, 2)
  } finally { release.resolve(); await bridge.dispose() }
})

test('B2.3.2 bridge: disconnect failure forces PUT replacement; persistent reconnect failure is recorded, then retried', async () => {
  const { bridge, client, context, adapter } = makeBridge({ bridgeOptions: { waitRetries: 0 } })
  try {
    await bridge.start()
    client.failDisconnectOnce = true
    let opsBefore = client.operations.length
    context.setTools([tool('alpha'), tool('beta')])
    assert.equal(await bridge.waitForReady(), true)
    assert.deepEqual(client.opsSince(opsBefore), ['disconnect', 'set'])
    assert.equal(bridge.snapshot().stats.disconnectErrors, 1)
    assert.equal(bridge.snapshot().stats.fallbackRecoveries, 1)
    assert.equal(bridge.snapshot().snapshot.version, 2)
    assert.equal(bridge.snapshot().generation, 2)
    assert.equal(JSON.stringify(bridge.snapshot()).includes(bridge.mcp.bearerToken), false)

    client.failConnectCount = 1
    client.failSetOnce = true
    opsBefore = client.operations.length
    context.setTools([tool('alpha'), tool('beta'), tool('gamma')])
    assert.equal(await bridge.waitForReady(), false)
    assert.equal(bridge.snapshot().state, 'degraded')
    assert.equal(bridge.snapshot().pendingRefresh, true)
    assert.equal(bridge.snapshot().snapshot.version, 3)
    assert.equal(bridge.snapshot().lastError.stage, 'reconnect')
    assert.equal(bridge.snapshot().stats.failures >= 1, true)
    assert.equal(adapter.canonical.some((e) => e.payload?.nativeType === 'host-tool.bridge-failed'), true)
    assert.equal(JSON.stringify(adapter.canonical).includes(bridge.mcp.bearerToken), false, 'diagnostics must be redacted')

    assert.equal(await bridge.waitForReady(), true)
    assert.equal(bridge.snapshot().state, 'ready')
    assert.equal(bridge.snapshot().snapshot.version, 3, 'retry of the same snapshot keeps its version')
    assert.equal(bridge.snapshot().generation, 4)
    assert.equal(bridge.snapshot().connection.needsReconnect, false)
    const session = await initialize(bridge)
    assert.deepEqual(await listNames(bridge, session), ['alpha', 'beta', 'gamma'])
  } finally { await bridge.dispose() }
})

test('B2.3.2 bridge: initial start failure cleans up listener/MCP server and is explicit', async () => {
  const client = new FakeClient()
  client.failSetOnce = true
  const { bridge, context, adapter } = makeBridge({ client })
  await assert.rejects(() => bridge.start(), /failed to start/)
  assert.equal(bridge.snapshot().state, 'failed')
  assert.equal(context.listeners.size, 0)
  assert.equal(bridge.snapshot().lastError.stage, 'start')
  assert.equal(adapter.canonical.some((e) => e.payload?.nativeType === 'host-tool.bridge-failed'), true)
  await bridge.dispose()
  await assert.rejects(() => fetch(bridge.mcp.url, { signal: AbortSignal.timeout(1000) }))
})

test('B2.3.2 bridge: dispose unsubscribes, DELETEs MCP registration, closes server and is idempotent', async () => {
  const { bridge, client, context, adapter } = makeBridge()
  await bridge.start()
  const session = await initialize(bridge)
  assert.equal(context.listeners.size, 1)
  const opsBefore = client.operations.length
  await bridge.dispose()
  await bridge.dispose()
  assert.equal(context.listeners.size, 0)
  assert.deepEqual(client.opsSince(opsBefore), ['delete'])
  assert.equal(bridge.snapshot().state, 'disposed')
  await assert.rejects(() => fetch(bridge.mcp.url, { signal: AbortSignal.timeout(1000) }))
  context.setTools([tool('alpha'), tool('beta')])
  await sleep(20)
  assert.equal(client.opsSince(opsBefore).length, 1, 'disposed bridge must ignore later tools/change')
  assert.equal(adapter.canonical.length, 0)
  assert.ok(session)
})

test('B2.3.2 bridge: two bridges use distinct loopback ports/tokens/snapshots; disposing one leaves the other serving', async () => {
  const a = makeBridge({ tools: [tool('only_a')], facade: { id: 'facade-a' }, dshSessionId: 'dsh-a' })
  const b = makeBridge({ tools: [tool('only_b')], facade: { id: 'facade-b' }, dshSessionId: 'dsh-b' })
  try {
    await Promise.all([a.bridge.start(), b.bridge.start()])
    assert.notEqual(a.bridge.snapshot().port, b.bridge.snapshot().port)
    assert.notEqual(a.bridge.mcp.bearerToken, b.bridge.mcp.bearerToken)
    const bSession = await initialize(b.bridge)
    const cross = await fetch(b.bridge.mcp.url, { method: 'POST', headers: { authorization: 'Bearer ' + a.bridge.mcp.bearerToken, 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(2000) })
    assert.equal(cross.status, 401)
    await a.bridge.dispose()
    assert.deepEqual(await listNames(b.bridge, bSession), ['only_b'])
    assert.equal(b.bridge.snapshot().state, 'ready')
  } finally { await Promise.allSettled([a.bridge.dispose(), b.bridge.dispose()]) }
})
