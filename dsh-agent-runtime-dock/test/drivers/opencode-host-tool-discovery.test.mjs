import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } = await import('../../test-support/opencode.mjs')
const dshTools = await import('@deepseek-ai/dsh-tools')
const dshScope = await import('@deepseek-ai/dsh-scope')

const available = hasDshPackages() && hasOpenCode()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 unavailable' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function setupHost(mockUrl) {
  const host = await createTestHost()
  host.ctx.llm.registerConfigurableProviders([{ provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mockUrl }])
  host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'm1-ping', model: 'ping' }) })
  host.ctx.provide('settings', { describe: () => [{ ns: 'llm-m1-test', revision: 1, value: { apiKeyEnv: 'M1_DSH_KEY' } }] })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
    resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
  })
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m3b232-'))
  const mounted = await host.mountPlugin({ management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } } })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  await manager.detectRuntime('opencode')
  return { host, dock, manager }
}

async function createSession(host, dock, id) {
  dock.selectDriver(id, 'opencode')
  return host.ctx.agents.create({ sessionId: id, meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
}

function defineHostTool(name, calls = []) {
  return dshTools.defineTool({
    name,
    description: 'B2.3.2 harness ' + name,
    parameters: { text: { type: 'string' } },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => { calls.push({ name, args }); return { ok: true, name, echo: args?.text ?? '' } },
  })
}

function turnEvents(agent) { return agent.session.snapshotEvents() }
function turnEnds(agent) { return turnEvents(agent).filter((e) => e.type === 'turn/end').map((e) => e.data.reason) }
async function sendPrompt(handle, prompt) { handle.agent.followup(handle.hostUserMessage(prompt)); await handle.agent.whenIdle() }

async function createToolContext(host, name) {
  let ctx
  const fiber = host.ctx.plugin({ name: name ?? 'b232-tools-ctx', inject: ['tools'], apply(pluginCtx) { ctx = pluginCtx } })
  await fiber
  return { ctx, dispose: async () => { try { await fiber.dispose?.() } catch { /* ignore */ } } }
}
function requestsFor(mock, needle) { return mock.requests.filter((r) => r.promptSnippet.includes(needle)) }

dshTest('B2.3.2 real: initial discovery/prefix/schema, scoped facade visibility and reconnect on scope change', async () => {
  const mock = await createMockLlm()
  const { host, dock } = await setupHost(mock.url)
  let handle; let unregAlpha; let scopeA; let scopeB; let toolContext
  try {
    const calls = []
    unregAlpha = host.ctx.tools.register(defineHostTool('b232_alpha', calls))
    handle = await createSession(host, dock, 'b232-discovery')
    handle.hostUserMessage = host.userMessage.bind(host)
    const bridge = handle.runtime.ctx.hostToolBridge
    const first = bridge.snapshot()
    assert.equal(first.state, 'ready')
    assert.equal(first.generation, 1)
    assert.equal(first.host, '127.0.0.1')
    assert.ok(first.port > 0)
    assert.deepEqual(first.snapshot.tools.map((t) => t.name), ['b232_alpha'])
    assert.equal(first.snapshot.tools[0].modelName, 'dsh_b232_alpha')
    assert.equal(JSON.stringify(first).includes(bridge.mcp.bearerToken), false)
    assert.equal(bridge.mcp.stats.initialize >= 1, true)
    assert.equal(bridge.mcp.inFlightCalls, 0)

    await sendPrompt(handle, 'B232_INITIAL discovery')
    const initial = requestsFor(mock, 'B232_INITIAL')
    assert.equal(initial.length > 0, true)
    const initialNames = initial.at(-1).toolNames
    assert.equal(initialNames.includes('dsh_b232_alpha'), true, 'OpenCode must add the dsh_ prefix')
    assert.equal(initialNames.includes('dsh_dsh_b232_alpha'), false, 'bridge must not add a second prefix')
    const offered = initial.at(-1).tools.find((t) => t.name === 'dsh_b232_alpha')
    assert.equal(offered.description, 'B2.3.2 harness b232_alpha')
    assert.deepEqual(offered.inputSchema, bridge.activeSnapshot.tools.find((t) => t.name === 'b232_alpha').inputSchema)
    assert.deepEqual(turnEnds(handle.agent), [{ kind: 'completed' }])
    assert.equal(calls.length, 0, 'Discovery must not execute host tools')

    const facadeCalls = []
    toolContext = await createToolContext(host, 'b232-scope-ctx')
    const otherKey = { name: 'b232-other' }
    scopeA = dshScope.createScope(toolContext.ctx, handle.agent)
    scopeB = dshScope.createScope(toolContext.ctx, otherKey)
    scopeA.ctx.tools.register(defineHostTool('b232_scope_facade', facadeCalls))
    scopeB.ctx.tools.register(defineHostTool('b232_scope_other', []))
    assert.equal(await bridge.waitForReady(), true)
    const afterScope = bridge.snapshot()
    assert.equal(afterScope.state, 'ready')
    assert.equal(afterScope.generation, 2)
    assert.equal(afterScope.snapshot.version, 2)
    assert.deepEqual(afterScope.snapshot.tools.map((t) => t.name), ['b232_alpha', 'b232_scope_facade'])
    assert.equal(afterScope.snapshot.tools.some((t) => t.name === 'b232_scope_other'), false)
    assert.equal(afterScope.stats.reconnects, 1)

    await sendPrompt(handle, 'B232_SCOPED after reconnect')
    const scoped = requestsFor(mock, 'B232_SCOPED').at(-1)
    assert.equal(scoped.toolNames.includes('dsh_b232_alpha'), true)
    assert.equal(scoped.toolNames.includes('dsh_b232_scope_facade'), true)
    assert.equal(scoped.toolNames.includes('dsh_b232_scope_other'), false, 'another DSH scope must not leak into this runtime')
    assert.equal(calls.length + facadeCalls.length, 0, 'no host tool body may run during B2.3.2 Discovery')
    assert.deepEqual(turnEnds(handle.agent), [{ kind: 'completed' }, { kind: 'completed' }])
  } finally {
    try { await scopeA?.dispose?.() } catch { /* ignore */ }
    try { await scopeB?.dispose?.() } catch { /* ignore */ }
    try { await toolContext?.dispose?.() } catch { /* ignore */ }
    try { unregAlpha?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.3.2 real: tools/change mid-turn defers reconnect; turn end refreshes; next turn sees new tool', async () => {
  const mock = await createMockLlm({
    script: (prompt) => prompt.includes('B232_SLOW')
      ? { deltas: ['B232_SLOW_DONE'], tools: [], delayMs: 1400 }
      : { deltas: ['B232_FAST_DONE'], tools: [] },
  })
  const { host, dock } = await setupHost(mock.url)
  let handle; let unregOne; let unregTwo
  try {
    unregOne = host.ctx.tools.register(defineHostTool('b232_one'))
    handle = await createSession(host, dock, 'b232-defer')
    handle.hostUserMessage = host.userMessage.bind(host)
    const bridge = handle.runtime.ctx.hostToolBridge
    assert.equal(bridge.snapshot().generation, 1)
    handle.agent.followup(handle.hostUserMessage('B232_SLOW start'))
    let active = false
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) { if (handle.runtime.activeTurnId !== null) { active = true; break } await sleep(10) }
    assert.equal(active, true)
    unregTwo = host.ctx.tools.register(defineHostTool('b232_two'))
    await sleep(200)
    const during = bridge.snapshot()
    assert.equal(during.generation, 1, 'no reconnect during active turn')
    assert.equal(during.snapshot.version, 1)
    assert.equal(during.pendingRefresh, true)
    assert.equal(during.stats.reconnects, 0)
    await handle.agent.whenIdle()
    const after = bridge.snapshot()
    assert.equal(after.state, 'ready')
    assert.equal(after.pendingRefresh, false)
    assert.equal(after.generation, 2, 'deferred refresh flushes after the turn ends')
    assert.equal(after.snapshot.version, 2)
    assert.deepEqual(after.snapshot.tools.map((t) => t.name), ['b232_one', 'b232_two'])
    assert.deepEqual(turnEnds(handle.agent), [{ kind: 'completed' }])
    await sendPrompt(handle, 'B232_AFTER defer')
    const nextRequest = requestsFor(mock, 'B232_AFTER').at(-1)
    assert.equal(nextRequest.toolNames.includes('dsh_b232_one'), true)
    assert.equal(nextRequest.toolNames.includes('dsh_b232_two'), true, 'next turn must see the refreshed tool list')
    assert.deepEqual(turnEnds(handle.agent), [{ kind: 'completed' }, { kind: 'completed' }])
  } finally {
    try { unregOne?.() } catch { /* ignore */ }
    try { unregTwo?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.3.2 real: two runtimes have distinct MCP servers/tokens/snapshots; scope and dispose do not leak', async () => {
  const mock = await createMockLlm()
  const { host, dock } = await setupHost(mock.url)
  let a; let b; let unregShared; let scopeA; let toolContext
  try {
    unregShared = host.ctx.tools.register(defineHostTool('b232_shared'))
    a = await createSession(host, dock, 'b232-runtime-a')
    b = await createSession(host, dock, 'b232-runtime-b')
    a.hostUserMessage = host.userMessage.bind(host); b.hostUserMessage = host.userMessage.bind(host)
    const bridgeA = a.runtime.ctx.hostToolBridge
    const bridgeB = b.runtime.ctx.hostToolBridge
    assert.notEqual(bridgeA.snapshot().port, bridgeB.snapshot().port)
    assert.notEqual(bridgeA.mcp.bearerToken, bridgeB.mcp.bearerToken)
    assert.equal(bridgeA.snapshot().host, '127.0.0.1')
    assert.equal(bridgeB.snapshot().host, '127.0.0.1')
    assert.equal(JSON.stringify(bridgeA.snapshot()).includes(bridgeA.mcp.bearerToken), false)
    assert.equal(JSON.stringify(bridgeB.snapshot()).includes(bridgeB.mcp.bearerToken), false)

    toolContext = await createToolContext(host, 'b232-isolation-ctx')
    scopeA = dshScope.createScope(toolContext.ctx, a.agent)
    scopeA.ctx.tools.register(defineHostTool('b232_only_a'))
    assert.equal(await bridgeA.waitForReady(), true)
    await sleep(80)
    assert.equal(await bridgeB.waitForReady(), true)
    assert.equal(bridgeA.snapshot().generation, 2)
    assert.equal(bridgeB.snapshot().generation, 1, 'B unchanged digest must not reconnect')
    assert.deepEqual(bridgeA.snapshot().snapshot.tools.map((t) => t.name), ['b232_only_a', 'b232_shared'])
    assert.deepEqual(bridgeB.snapshot().snapshot.tools.map((t) => t.name), ['b232_shared'])

    await sendPrompt(a, 'B232_RUNTIME_A prompt')
    await sendPrompt(b, 'B232_RUNTIME_B prompt')
    const reqA = requestsFor(mock, 'B232_RUNTIME_A').at(-1)
    const reqB = requestsFor(mock, 'B232_RUNTIME_B').at(-1)
    assert.equal(reqA.toolNames.includes('dsh_b232_only_a'), true)
    assert.equal(reqA.toolNames.includes('dsh_b232_shared'), true)
    assert.equal(reqA.toolNames.includes('dsh_b232_only_b'), false)
    assert.equal(reqB.toolNames.includes('dsh_b232_only_a'), false, 'A-scoped tool must not appear in B runtime')
    assert.equal(reqB.toolNames.includes('dsh_b232_shared'), true)
    const portA = bridgeA.snapshot().port
    await a.dispose()
    a = undefined
    assert.equal(bridgeA.snapshot().state, 'disposed')
    await assert.rejects(() => fetch('http://127.0.0.1:' + portA + '/mcp', { signal: AbortSignal.timeout(1000) }))
    assert.equal(bridgeB.snapshot().state, 'ready')
    await sendPrompt(b, 'B232_RUNTIME_B2 after A dispose')
    const reqB2 = requestsFor(mock, 'B232_RUNTIME_B2').at(-1)
    assert.equal(reqB2.toolNames.includes('dsh_b232_shared'), true)
    assert.deepEqual(turnEnds(b.agent), [{ kind: 'completed' }, { kind: 'completed' }])
  } finally {
    try { await scopeA?.dispose?.() } catch { /* ignore */ }
    try { await toolContext?.dispose?.() } catch { /* ignore */ }
    try { unregShared?.() } catch { /* ignore */ }
    await a?.dispose?.().catch(() => {})
    await b?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('B2.3.2 real: bridge dispose removes MCP registration, closes listener and leaves native OpenCode loop working', async () => {
  const mock = await createMockLlm()
  const { host, dock } = await setupHost(mock.url)
  let handle; let unreg
  try {
    unreg = host.ctx.tools.register(defineHostTool('b232_dispose'))
    handle = await createSession(host, dock, 'b232-dispose')
    handle.hostUserMessage = host.userMessage.bind(host)
    const ctx = handle.runtime.ctx
    const bridge = ctx.hostToolBridge
    const url = bridge.mcp.url
    const before = await ctx.client.listMcpServers()
    assert.equal((before.json?.data ?? []).some((s) => s.name === 'dsh' && s.status?.status === 'connected'), true)
    await bridge.dispose()
    assert.equal(bridge.snapshot().state, 'disposed')
    assert.equal(bridge.snapshot().mcp.running, false)
    await assert.rejects(() => fetch(url, { signal: AbortSignal.timeout(1000) }))
    let listedAfter
    for (let i = 0; i < 40; i += 1) {
      const res = await ctx.client.listMcpServers()
      listedAfter = res.json?.data ?? []
      if (!listedAfter.some((s) => s.name === 'dsh')) break
      await sleep(50)
    }
    assert.equal(listedAfter.some((s) => s.name === 'dsh'), false, 'DELETE /api/experimental/mcp/dsh must remove registration')
    await sendPrompt(handle, 'B232_AFTER_BRIDGE_DISPOSED native loop still works')
    assert.deepEqual(turnEnds(handle.agent), [{ kind: 'completed' }])
    const after = requestsFor(mock, 'B232_AFTER_BRIDGE_DISPOSED').at(-1)
    assert.equal(after.toolNames.includes('dsh_b232_dispose'), false)
  } finally {
    try { unreg?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
