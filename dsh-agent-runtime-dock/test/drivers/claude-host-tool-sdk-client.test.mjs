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
const { buildClaudeQueryOptions, ClaudeSdkClient } = await import('../../src/drivers/claude/sdk-client.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)

test('L2.1 P3.2 sdk-client: forwards mcpServers/allowedTools and omits empty/invalid values', () => {
  const serverConfig = { type: 'sdk', name: 'dsh', instance: { connect() {} } }
  const canUseTool = () => ({ behavior: 'allow' })
  const options = buildClaudeQueryOptions({
    cwd: 'C:\\work',
    permissionMode: 'default',
    settingSources: [],
    includePartialMessages: true,
    resume: 'native-session-1',
    sessionId: 'ignored-when-resume',
    canUseTool,
    mcpServers: { dsh: serverConfig },
    allowedTools: ['mcp__dsh__ping', '', 42, 'mcp__dsh__echo'],
  })
  assert.equal(options.cwd, 'C:\\work')
  assert.equal(options.permissionMode, 'default')
  assert.deepEqual(options.settingSources, [])
  assert.equal(options.includePartialMessages, true)
  assert.equal(options.resume, 'native-session-1')
  assert.equal(options.sessionId, undefined, 'resume still wins over sessionId')
  assert.equal(options.canUseTool, canUseTool)
  assert.deepEqual(options.allowedTools, ['mcp__dsh__ping', 'mcp__dsh__echo'])
  assert.equal(options.mcpServers.dsh, serverConfig)
  assert.notEqual(options.mcpServers, { dsh: serverConfig })

  const empty = buildClaudeQueryOptions({ mcpServers: {}, allowedTools: [] })
  assert.equal(Object.hasOwn(empty, 'mcpServers'), false)
  assert.equal(Object.hasOwn(empty, 'allowedTools'), false)
  const invalid = buildClaudeQueryOptions({ mcpServers: [], allowedTools: 'not-array' })
  assert.equal(Object.hasOwn(invalid, 'mcpServers'), false)
  assert.equal(Object.hasOwn(invalid, 'allowedTools'), false)
  // Inputs are copied / not mutated.
  assert.deepEqual(options.mcpServers, { dsh: serverConfig })

  assert.deepEqual(buildClaudeQueryOptions({ tools: [] }).tools, [])
  assert.deepEqual(buildClaudeQueryOptions({ tools: ['Bash', 'Read'] }).tools, ['Bash', 'Read'])
  assert.deepEqual(buildClaudeQueryOptions({ tools: { type: 'preset', preset: 'claude_code' } }).tools, {
    type: 'preset',
    preset: 'claude_code',
  })
  assert.equal(Object.hasOwn(buildClaudeQueryOptions({ tools: [] }), 'tools'), true)
  assert.equal(Object.hasOwn(buildClaudeQueryOptions({}), 'tools'), false)
})

test('L2.1 P3.2 sdk-client: startQuery passes exact per-turn values and clears stale defaults', async () => {
  const captured = []
  const client = new ClaudeSdkClient({
    sdk: {
      query(input) {
        captured.push(input)
        return Object.assign((async function* () {})(), {
          close() {},
          async interrupt() { return { still_queued: [] } },
        })
      },
    },
    defaults: {
      cwd: 'C:\\work',
      mcpServers: { stale: { type: 'sdk', name: 'stale', instance: { connect() {} } } },
      allowedTools: ['stale_tool'],
    },
  })
  await client.start()
  const serverConfig = { type: 'sdk', name: 'dsh', instance: { connect() {} } }
  await client.startQuery({ text: 'one', turn: 1, mcpServers: { dsh: serverConfig }, allowedTools: ['mcp__dsh__ping'] })
  await client.startQuery({ text: 'two', turn: 2, mcpServers: undefined, allowedTools: [] })
  await client.close()
  assert.equal(captured.length, 2)
  assert.equal(captured[0].options.mcpServers.dsh, serverConfig)
  assert.deepEqual(captured[0].options.allowedTools, ['mcp__dsh__ping'])
  assert.equal(Object.hasOwn(captured[1].options, 'mcpServers'), false, 'empty snapshot must not inherit stale MCP config')
  assert.equal(Object.hasOwn(captured[1].options, 'allowedTools'), false, 'empty snapshot must not inherit stale allow list')
  assert.equal(captured[1].options.cwd, 'C:\\work')
  assert.equal(captured[1].options.permissionMode, 'default')
})

async function setupHost() {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-l21-p32-'))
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

function defineHostTool(name) {
  return dshTools.defineTool({
    name,
    description: 'P3.2 ' + name,
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async () => ({ ok: true, name }),
  })
}

async function connectClient(instance) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'p32-client', version: '1.0.0' })
  await Promise.all([client.connect(clientTransport), instance.connect(serverTransport)])
  return client
}

dshTest('L2.1 P3.2 session: query() options receive live in-process MCP server and exact allowedTools per turn', async () => {
  const { host, dock, sdk } = await setupHost()
  let handle; let unregFirst; let unregSecond
  try {
    unregFirst = host.ctx.tools.register(defineHostTool('p32_first'))
    handle = await createSession(host, dock, 'p32-options')
    handle.agent.followup(host.userMessage('first'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    const options1 = sdk.calls[0].options
    assert.equal(options1.mcpServers.dsh.type, 'sdk')
    assert.equal(options1.mcpServers.dsh.name, 'dsh')
    assert.equal(typeof options1.mcpServers.dsh.instance.connect, 'function')
    assert.deepEqual(options1.allowedTools, ['mcp__dsh__p32_first'])
    assert.equal(options1.cwd, host.root)
    assert.equal(options1.permissionMode, 'default')
    assert.deepEqual(options1.settingSources, [])
    assert.equal(typeof options1.canUseTool, 'function')
    const client1 = await connectClient(options1.mcpServers.dsh.instance)
    try {
      const listed = await client1.listTools()
      assert.deepEqual(listed.tools.map((tool) => tool.name), ['p32_first'])
    } finally {
      await client1.close()
    }

    unregFirst()
    unregFirst = undefined
    unregSecond = host.ctx.tools.register(defineHostTool('p32_second'))
    handle.agent.followup(host.userMessage('second'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    const options2 = sdk.calls[1].options
    assert.deepEqual(options2.allowedTools, ['mcp__dsh__p32_second'])
    assert.notEqual(options2.mcpServers.dsh.instance, options1.mcpServers.dsh.instance, 'each turn gets a fresh MCP server instance')
    const client2 = await connectClient(options2.mcpServers.dsh.instance)
    try {
      const listed = await client2.listTools()
      assert.deepEqual(listed.tools.map((tool) => tool.name), ['p32_second'])
    } finally {
      await client2.close()
    }
  } finally {
    try { unregFirst?.() } catch { /* ignore */ }
    try { unregSecond?.() } catch { /* ignore */ }
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.1 P3.2 session: empty snapshot passes neither mcpServers nor allowedTools to query()', async () => {
  const { host, dock, sdk } = await setupHost()
  let handle
  try {
    handle = await createSession(host, dock, 'p32-empty-options')
    handle.agent.followup(host.userMessage('empty'))
    await handle.agent.whenIdle()
    const options = sdk.calls[0].options
    assert.equal(Object.hasOwn(options, 'mcpServers'), false)
    assert.equal(Object.hasOwn(options, 'allowedTools'), false)
    assert.equal(options.cwd, host.root)
    assert.equal(options.permissionMode, 'default')
    assert.deepEqual(options.settingSources, [])
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
