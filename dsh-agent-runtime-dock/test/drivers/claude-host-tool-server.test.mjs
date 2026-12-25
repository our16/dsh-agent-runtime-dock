import test from 'node:test'
import assert from 'node:assert/strict'
import { createSdkMcpServer as officialCreateSdkMcpServer } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

const { createClaudeHostToolSnapshot } = await import('../../src/drivers/claude/host-tool-snapshot.mjs')
const {
  ClaudeHostToolBridgeError,
  CLAUDE_HOST_TOOL_BRIDGE_ERROR_CODE,
  createClaudeHostToolServer,
} = await import('../../src/drivers/claude/host-tool-bridge.mjs')

function obj(properties = {}, extra = {}) {
  return { type: 'object', properties, ...extra }
}

async function connectClient(instance) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'claude-host-tool-test-client', version: '1.0.0' })
  await Promise.all([
    client.connect(clientTransport),
    instance.connect(serverTransport),
  ])
  return client
}

test('L2.1 P2.1 server: projects snapshot tools through official createSdkMcpServer + real MCP client', async () => {
  const snapshot = createClaudeHostToolSnapshot([
    {
      name: 'ping',
      description: 'Ping host tool',
      parameters: obj({
        text: { type: 'string', description: 'text to echo' },
        mode: { type: 'string', enum: ['fast', 'safe'], default: 'fast' },
      }, { required: ['text'], additionalProperties: false }),
    },
    {
      name: 'ralph-loop',
      description: 'Hyphenated name',
      parameters: obj({ count: { type: 'integer' } }),
    },
  ])

  const calls = []
  const seenOptions = []
  const createServer = (options) => {
    seenOptions.push(options)
    return officialCreateSdkMcpServer(options)
  }
  const server = createClaudeHostToolServer(snapshot, {
    createSdkMcpServer: createServer,
    executeToolCall: async (tool, args, extra) => {
      calls.push({ tool: tool.name, args, requestId: extra?.requestId })
      return { content: [{ type: 'text', text: tool.name + ':' + JSON.stringify(args) }], isError: false }
    },
  })

  assert.equal(server.hasTools, true)
  assert.deepEqual(server.allowedTools, ['mcp__dsh__ping', 'mcp__dsh__ralph-loop'])
  assert.equal(seenOptions.length, 1)
  assert.equal(seenOptions[0].name, 'dsh')
  assert.equal(seenOptions[0].version, '1.0.0')
  assert.equal(seenOptions[0].alwaysLoad, true)
  assert.deepEqual(seenOptions[0].tools.map((tool) => tool.name), ['ping', 'ralph-loop'])
  assert.equal(Object.hasOwn(server.mcpServers, 'dsh'), true)
  assert.equal(server.mcpServers.dsh.type, 'sdk')
  assert.equal(server.mcpServers.dsh.name, 'dsh')
  assert.equal(server.mcpServers.dsh.instance, server.instance)
  assert.equal(typeof server.instance.connect, 'function')

  const client = await connectClient(server.instance)
  try {
    const listed = await client.listTools()
    assert.deepEqual(listed.tools.map((tool) => tool.name), ['ping', 'ralph-loop'])
    const ping = listed.tools[0]
    assert.equal(ping.description, 'Ping host tool')
    assert.equal(ping.inputSchema.type, 'object')
    assert.equal(ping.inputSchema.additionalProperties, false)
    assert.deepEqual(ping.inputSchema.required, ['text'])
    assert.deepEqual(ping.inputSchema.properties.mode.enum, ['fast', 'safe'])
    assert.equal(ping.inputSchema.properties.mode.default, 'fast')
    assert.equal(ping.inputSchema.properties.text.description, 'text to echo')
    assert.equal(listed.tools[1].name, 'ralph-loop')

    const result = await client.callTool({ name: 'ping', arguments: { text: 'hello', mode: 'safe' } })
    assert.deepEqual(result, {
      content: [{ type: 'text', text: 'ping:{"text":"hello","mode":"safe"}' }],
      isError: false,
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].tool, 'ping')
    assert.deepEqual(calls[0].args, { text: 'hello', mode: 'safe' })
    assert.equal(typeof calls[0].requestId, 'number')

    const invalid = await client.callTool({ name: 'ping', arguments: { mode: 'safe' } })
    assert.equal(invalid.isError, true)
    assert.match(invalid.content[0].text, /Input validation error/)
    assert.equal(calls.length, 1, 'MCP schema validation rejects before handler')
  } finally {
    await client.close()
    await server.close()
  }
})

test('L2.1 P2.1 server: empty snapshot creates no MCP server and exposes no wire names', () => {
  const snapshot = createClaudeHostToolSnapshot([
    { name: 'run_code', description: 'reserved', parameters: obj() },
  ])
  let created = 0
  const server = createClaudeHostToolServer(snapshot, {
    createSdkMcpServer: () => { created += 1; throw new Error('must not be called') },
    executeToolCall: async () => ({ content: [], isError: false }),
  })
  assert.equal(server.hasTools, false)
  assert.equal(server.mcpServers, undefined)
  assert.deepEqual(server.allowedTools, [])
  assert.equal(server.instance, undefined)
  assert.equal(created, 0)
})

test('L2.1 P2.1 server: validates inputs and surfaces createSdkMcpServer failures explicitly', () => {
  const snapshot = createClaudeHostToolSnapshot([
    { name: 'ping', description: 'Ping', parameters: obj() },
  ])
  assert.throws(
    () => createClaudeHostToolServer(snapshot, { executeToolCall: async () => ({ content: [], isError: false }) }),
    (error) => error instanceof ClaudeHostToolBridgeError && error.code === CLAUDE_HOST_TOOL_BRIDGE_ERROR_CODE,
  )
  assert.throws(
    () => createClaudeHostToolServer(snapshot, { createSdkMcpServer: officialCreateSdkMcpServer }),
    (error) => error instanceof ClaudeHostToolBridgeError,
  )
  assert.throws(
    () => createClaudeHostToolServer({}, { createSdkMcpServer: officialCreateSdkMcpServer, executeToolCall: async () => ({ content: [], isError: false }) }),
    (error) => error instanceof ClaudeHostToolBridgeError,
  )
  assert.throws(
    () => createClaudeHostToolServer(snapshot, {
      createSdkMcpServer: () => { throw new Error('createSdkMcpServer failed sk-secret-value-123') },
      executeToolCall: async () => ({ content: [], isError: false }),
    }),
    (error) => {
      assert.equal(error instanceof ClaudeHostToolBridgeError, true)
      assert.equal(error.code, CLAUDE_HOST_TOOL_BRIDGE_ERROR_CODE)
      assert.equal(error.message.includes('sk-secret-value-123'), false)
      assert.equal(error.message.includes('[REDACTED]'), true)
      return true
    },
  )
  for (const bad of [
    null,
    { type: 'http', name: 'dsh', instance: {} },
    { type: 'sdk', name: 'other', instance: { connect() {} } },
    { type: 'sdk', name: 'dsh', instance: {} },
  ]) {
    assert.throws(
      () => createClaudeHostToolServer(snapshot, {
        createSdkMcpServer: () => bad,
        executeToolCall: async () => ({ content: [], isError: false }),
      }),
      (error) => error instanceof ClaudeHostToolBridgeError,
    )
  }
})

test('L2.1 P2.1 server: verifies every projected tool carries a Zod schema accepted by SDK', async () => {
  const snapshot = createClaudeHostToolSnapshot([
    { name: 'noargs', description: 'No args', parameters: {} },
    {
      name: 'complex',
      description: 'Complex args',
      parameters: obj({
        choice: {
          oneOf: [
            obj({ kind: { type: 'string', const: 'a' }, value: { type: 'string' } }, { required: ['kind', 'value'], additionalProperties: false }),
            obj({ kind: { type: 'string', const: 'b' }, value: { type: 'number' } }, { required: ['kind', 'value'], additionalProperties: false }),
          ],
        },
      }, { required: ['choice'], additionalProperties: false }),
    },
  ])
  const server = createClaudeHostToolServer(snapshot, {
    createSdkMcpServer: officialCreateSdkMcpServer,
    executeToolCall: async (tool, args) => ({ content: [{ type: 'text', text: tool.name }], isError: false }),
  })
  const client = await connectClient(server.instance)
  try {
    const listed = await client.listTools()
    assert.deepEqual(listed.tools.map((tool) => tool.name), ['complex', 'noargs'])
    assert.equal(listed.tools[0].inputSchema.type, 'object')
    assert.equal(listed.tools[0].inputSchema.properties.choice.oneOf.length, 2)
    const ok = await client.callTool({ name: 'noargs', arguments: {} })
    assert.equal(ok.isError, false)
    const complex = await client.callTool({ name: 'complex', arguments: { choice: { kind: 'a', value: 'x' } } })
    assert.equal(complex.isError, false)
    const bad = await client.callTool({ name: 'complex', arguments: { choice: { kind: 'a' } } })
    assert.equal(bad.isError, true)
  } finally {
    await client.close()
    await server.close()
  }
})
