import test from 'node:test'
import assert from 'node:assert/strict'
import { HostToolMcpServer, createHostToolBearerToken, MCP_PROTOCOL_VERSION } from '../../src/drivers/opencode/host-tool-mcp-server.mjs'
import { createHostToolSnapshot } from '../../src/drivers/opencode/host-tool-snapshot.mjs'

function snapshot(names, version = 1, generation = version) {
  const definitions = names.map((name) => ({ name, description: 'test ' + name, parameters: { type: 'object', properties: {} } }))
  return { snapshot: createHostToolSnapshot(definitions, { version }), generation }
}

async function start(overrides = {}) {
  let catalog = overrides.catalog ?? snapshot(['alpha', 'beta'])
  const server = new HostToolMcpServer({
    bearerToken: 'test-bearer-token-0123456789abcdef0123456789',
    getCatalog: () => catalog,
    ...overrides.serverOptions,
  })
  await server.start()
  return { server, setCatalog: (next) => { catalog = next }, getCatalog: () => catalog }
}

function post(server, body, options = {}) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(options.headers ?? {}) }
  if (options.auth !== false) headers.authorization = 'Bearer ' + (options.token ?? server.bearerToken)
  if (options.session !== undefined) headers['mcp-session-id'] = options.session
  return fetch(server.url, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(5000) })
}
async function rpc(server, method, params, options = {}) {
  const message = { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }
  if (options.notification !== true) message.id = options.id ?? 1
  const res = await post(server, message, options)
  const text = await res.text()
  return { res, status: res.status, body: text === '' ? undefined : JSON.parse(text), session: res.headers.get('mcp-session-id') }
}
async function initialize(server) {
  const init = await rpc(server, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } }, { id: 0 })
  assert.equal(init.status, 200)
  assert.equal(init.body.result.protocolVersion, MCP_PROTOCOL_VERSION)
  const session = init.session
  const note = await rpc(server, 'notifications/initialized', undefined, { session, notification: true })
  assert.equal(note.status, 202)
  return session
}

test('B2.3.2 MCP server: binds loopback ephemeral port and requires the per-bridge bearer token', async () => {
  const { server } = await start()
  try {
    assert.equal(server.host, '127.0.0.1')
    assert.ok(server.port > 0 && server.port <= 65535)
    assert.equal(server.url, 'http://127.0.0.1:' + server.port + '/mcp')
    assert.equal(JSON.stringify(server.snapshot()).includes(server.bearerToken), false, 'token must not appear in diagnostics')
    const noAuth = await post(server, { jsonrpc: '2.0', id: 1, method: 'ping' }, { auth: false })
    assert.equal(noAuth.status, 401)
    assert.match(noAuth.headers.get('www-authenticate') ?? '', /^Bearer/)
    const wrong = await post(server, { jsonrpc: '2.0', id: 1, method: 'ping' }, { token: 'wrong-token' })
    assert.equal(wrong.status, 401)
    assert.equal(server.stats.authFailures, 2)
    const ping = await rpc(server, 'ping', undefined, { id: 'p-1' })
    assert.equal(ping.status, 200)
    assert.deepEqual(ping.body, { jsonrpc: '2.0', id: 'p-1', result: {} })
    const other = new HostToolMcpServer({ getCatalog: () => snapshot([]) })
    assert.notEqual(other.bearerToken, server.bearerToken)
    assert.equal(createHostToolBearerToken().length >= 32, true)
  } finally { await server.dispose() }
})

test('B2.3.2 MCP server: initialize/list envelope, raw wire names and no listChanged promise', async () => {
  const { server } = await start()
  try {
    const discover = await rpc(server, 'server/discover', {}, { id: 0 })
    assert.equal(discover.status, 200)
    assert.equal(discover.body.error.code, -32601, 'unknown discover must make OpenCode fall back to initialize')
    const session = await initialize(server)
    const listed = await rpc(server, 'tools/list', undefined, { id: 1, session })
    assert.equal(listed.status, 200)
    assert.equal(listed.res.headers.get('mcp-session-id'), session)
    assert.deepEqual(listed.body.result.tools.map((t) => t.name), ['alpha', 'beta'])
    assert.equal(listed.body.result.tools.some((t) => t.name.startsWith('dsh_')), false)
    assert.equal('modelName' in listed.body.result.tools[0], false)
    assert.equal(listed.body.result.tools[0].description, 'test alpha')
    assert.deepEqual(listed.body.result.tools[0].inputSchema, { type: 'object', properties: {} })
    const unknown = await rpc(server, 'nope/nope', {}, { id: 2, session })
    assert.equal(unknown.body.error.code, -32601)
    const missing = await rpc(server, 'tools/list', undefined, { id: 3 })
    assert.equal(missing.status, 400)
    assert.equal(missing.body.error.code, -32600)
    const malformed = await post(server, '{not-json', { session })
    assert.equal(malformed.status, 400)
    assert.equal((await malformed.json()).error.code, -32700)
  } finally { await server.dispose() }
})

test('B2.3.2 MCP server: sessions pin their snapshot/generation; new initialize sees new snapshot; DELETE closes only old session', async () => {
  const { server, setCatalog } = await start()
  try {
    const oldSession = await initialize(server)
    setCatalog(snapshot(['alpha', 'beta', 'gamma'], 2, 7))
    const oldList = await rpc(server, 'tools/list', undefined, { id: 1, session: oldSession })
    assert.deepEqual(oldList.body.result.tools.map((t) => t.name), ['alpha', 'beta'], 'old MCP session must stay on its immutable snapshot')
    const newSession = await initialize(server)
    assert.notEqual(newSession, oldSession)
    const newList = await rpc(server, 'tools/list', undefined, { id: 1, session: newSession })
    assert.deepEqual(newList.body.result.tools.map((t) => t.name), ['alpha', 'beta', 'gamma'])
    assert.equal(server.sessions.get(newSession).generation, 7)
    const deleted = await fetch(server.url, { method: 'DELETE', headers: { authorization: 'Bearer ' + server.bearerToken, 'mcp-session-id': oldSession }, signal: AbortSignal.timeout(5000) })
    assert.equal(deleted.status, 204)
    assert.equal(server.sessions.has(oldSession), false)
    assert.equal(server.sessions.has(newSession), true, 'closing one MCP session must not close another')
    const stale = await rpc(server, 'tools/list', undefined, { id: 2, session: oldSession })
    assert.equal(stale.status, 400)
    const get = await fetch(server.url, { headers: { authorization: 'Bearer ' + server.bearerToken }, signal: AbortSignal.timeout(5000) })
    assert.equal(get.status, 405)
    assert.equal(server.stats.sessionsDeleted, 1)
  } finally { await server.dispose() }
})

test('B2.3.2 MCP server: tools/call is explicitly unsupported in Discovery (-32601), never executed', async () => {
  const { server } = await start()
  try {
    const session = await initialize(server)
    const call = await rpc(server, 'tools/call', { name: 'alpha', arguments: {} }, { id: 9, session })
    assert.equal(call.status, 200)
    assert.equal(call.body.error.code, -32601)
    assert.match(call.body.error.message, /not implemented in B2\.3\.2 Discovery/)
    assert.equal('result' in call.body, false)
    assert.equal(server.stats.toolCalls, 1)
    assert.equal(server.stats.toolCallRejected, 1)
    assert.equal(server.inFlightCalls, 0)
  } finally { await server.dispose() }
})

test('B2.3.2 MCP server: in-flight tracking works for a future handler and dispose is idempotent', async () => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { server } = await start({
    serverOptions: {
      onToolCall: async () => { started.resolve(); await release.promise; return { content: [{ type: 'text', text: 'ok' }], isError: false } },
    },
  })
  try {
    const session = await initialize(server)
    const pending = rpc(server, 'tools/call', { name: 'alpha', arguments: {} }, { id: 10, session })
    await started.promise
    assert.equal(server.inFlightCalls, 1)
    release.resolve()
    const done = await pending
    assert.deepEqual(done.body.result.content, [{ type: 'text', text: 'ok' }])
    assert.equal(server.inFlightCalls, 0)
  } finally { release.resolve() }
  await server.dispose()
  await server.dispose()
  assert.equal(server.snapshot().running, false)
  await assert.rejects(() => fetch(server.url, { signal: AbortSignal.timeout(1000) }))
})
test('B2.3.4 MCP server: notifications/cancelled aborts only the matching session+requestId and settles the handler', async () => {
  const calls = []
  const gate = Promise.withResolvers()
  const { server } = await start({
    serverOptions: {
      onToolCall: async (params, ctx) => {
        const record = { id: params.arguments?.id, signal: ctx.signal, abortedAt: undefined }
        ctx.signal.addEventListener('abort', () => { record.abortedAt = Date.now(); gate.resolve() }, { once: true })
        calls.push(record)
        await Promise.race([new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true })), new Promise((resolve) => setTimeout(resolve, 3000))])
        return { content: [{ type: 'text', text: 'settled:' + params.arguments?.id }], isError: ctx.signal.aborted }
      },
    },
  })
  try {
    const session = await initialize(server)
    const secondSession = await initialize(server)
    const first = rpc(server, 'tools/call', { name: 'alpha', arguments: { id: 'first' } }, { id: 201, session })
    const second = rpc(server, 'tools/call', { name: 'alpha', arguments: { id: 'second' } }, { id: 201, session: secondSession })
    const deadline = Date.now() + 2000
    while (calls.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(calls.length, 2)
    const wrongSession = await rpc(server, 'notifications/cancelled', { requestId: 201, reason: 'wrong session' }, { session: 'other-session', notification: true })
    assert.equal(wrongSession.status, 202)
    assert.equal(calls[0].signal.aborted, false)
    assert.equal(calls[1].signal.aborted, false)
    const cancel = await rpc(server, 'notifications/cancelled', { requestId: 201, reason: 'test cancel' }, { session, notification: true })
    assert.equal(cancel.status, 202)
    assert.equal(calls[0].signal.aborted, true, 'first session request is aborted')
    assert.equal(calls[1].signal.aborted, false, 'same numeric id in another session is untouched')
    const firstResult = await first
    assert.equal(firstResult.body.result.isError, true)
    assert.equal(firstResult.body.result.content[0].text, 'settled:first')
    assert.equal(server.stats.cancelledNotificationsMatched, 1)
    assert.equal(server.inFlightCalls, 1)
    assert.equal(secondSession === session, false)
    // Let the second request finish on its own timeout/abort path.
    server.abortAll('test cleanup')
    await second
    assert.equal(server.pendingCalls.size, 0)
    assert.equal(server.inFlightCalls, 0)
  } finally { await server.dispose() }
})

test('B2.3.4 MCP server: an aborted HTTP client closes the matching call signal (no notification required)', async () => {
  const calls = []
  const { server } = await start({
    serverOptions: {
      onToolCall: async (params, ctx) => {
        calls.push(ctx.signal)
        await new Promise((resolve) => {
          if (ctx.signal.aborted) return resolve()
          ctx.signal.addEventListener('abort', resolve, { once: true })
          setTimeout(resolve, 3000)
        })
        return { content: [{ type: 'text', text: 'aborted' }], isError: true }
      },
    },
  })
  try {
    const session = await initialize(server)
    const controller = new AbortController()
    const pending = fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + server.bearerToken, 'mcp-session-id': session }, body: JSON.stringify({ jsonrpc: '2.0', id: 301, method: 'tools/call', params: { name: 'alpha', arguments: {} } }), signal: controller.signal }).catch((error) => error)
    const deadline = Date.now() + 2000
    while (calls.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].aborted, false)
    controller.abort()
    await pending
    const deadline2 = Date.now() + 2000
    while (!calls[0].aborted && Date.now() < deadline2) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(calls[0].aborted, true)
    assert.equal(server.stats.httpAborts >= 1, true)
    assert.equal(server.pendingCalls.size, 0)
    assert.equal(server.inFlightCalls, 0)
  } finally { await server.dispose() }
})

test('B2.3.4 MCP server: DELETE/abortAll cancel pending calls and duplicate in-flight JSON-RPC ids are rejected', async () => {
  const calls = []
  const release = Promise.withResolvers()
  const { server } = await start({
    serverOptions: {
      onToolCall: async (params, ctx) => {
        calls.push({ signal: ctx.signal, id: params.arguments?.id })
        await Promise.race([release.promise, new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }))])
        return { content: [{ type: 'text', text: 'done' }], isError: false }
      },
    },
  })
  try {
    const session = await initialize(server)
    const pending = rpc(server, 'tools/call', { name: 'alpha', arguments: { id: 'delete-me' } }, { id: 401, session })
    const deadline = Date.now() + 2000
    while (calls.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(calls.length, 1)
    const duplicate = await rpc(server, 'tools/call', { name: 'alpha', arguments: {} }, { id: 401, session })
    assert.equal(duplicate.body.error.code, -32600)
    assert.equal(server.stats.duplicateRequestIds, 1)
    const del = await fetch(server.url, { method: 'DELETE', headers: { authorization: 'Bearer ' + server.bearerToken, 'mcp-session-id': session } })
    assert.equal(del.status, 204)
    assert.equal(calls[0].signal.aborted, true)
    assert.equal(server.stats.sessionAborts, 1)
    await pending
    assert.equal(server.pendingCalls.size, 0)

    const session2 = await initialize(server)
    const pending2 = rpc(server, 'tools/call', { name: 'alpha', arguments: { id: 'abort-all' } }, { id: 402, session: session2 })
    while (calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.equal(server.abortAll('test abort all'), 1)
    assert.equal(calls[1].signal.aborted, true)
    await pending2
    assert.equal(server.pendingCalls.size, 0)
  } finally { release.resolve(); await server.dispose() }
})
