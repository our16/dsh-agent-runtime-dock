import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import readline from 'node:readline'
import { HostToolMcpServer } from '../../src/drivers/opencode/host-tool-mcp-server.mjs'
import { createHostToolSnapshot } from '../../src/drivers/opencode/host-tool-snapshot.mjs'

const PROXY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/drivers/acp/mcp-stdio-proxy.mjs')

test('ACP stdio MCP proxy forwards initialize/list/call to the loopback Host Tool server', async () => {
  const snapshot = createHostToolSnapshot([
    {
      name: 'acp_echo',
      description: 'echo',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      isConcurrencySafe: () => true,
    },
  ])
  const server = new HostToolMcpServer({
    getCatalog: () => ({ snapshot, generation: 1 }),
    onToolCall: async (params) => ({
      content: [{ type: 'text', text: 'ECHO:' + String(params.arguments?.text ?? '') }],
      isError: false,
    }),
  })
  await server.start()
  const child = spawn(process.execPath, [PROXY], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DSH_HOST_TOOL_MCP_URL: server.url,
      DSH_HOST_TOOL_MCP_TOKEN: server.bearerToken,
    },
  })
  const pending = new Map()
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const text = line.trim()
    if (!text) return
    try {
      const message = JSON.parse(text)
      if (message.id !== undefined) pending.get(message.id)?.(message)
    } catch { /* ignore */ }
  })
  const request = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP proxy timeout for ' + method)), 3000)
    pending.set(id, (message) => { clearTimeout(timer); resolve(message) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  try {
    const init = await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    assert.ok(init.result)
    const listed = await request(2, 'tools/list', {})
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), ['acp_echo'])
    const called = await request(3, 'tools/call', { name: 'acp_echo', arguments: { text: 'STDIO' } })
    assert.equal(called.result.content[0].text, 'ECHO:STDIO')
    assert.equal(called.result.isError, false)
  } finally {
    child.kill()
    rl.close()
    await server.dispose()
  }
})
