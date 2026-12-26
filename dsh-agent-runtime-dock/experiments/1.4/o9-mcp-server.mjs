// Minimal stdio MCP probe server for O9: logs every tools/call request it receives.
// No network listener; only OpenCode's local MCP client talks to it over stdio.
import fs from 'node:fs'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const logFile = process.env.O9_MCP_LOG
const log = (entry) => { if (typeof logFile === 'string' && logFile.length > 0) fs.appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + '\n') }
const server = new Server({ name: 'o9-probe', version: '0.1.0' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async (request) => ({
  tools: [{ name: 'echo_probe', description: 'O9 probe tool that echoes text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }],
}))
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  log({
    kind: 'tools/call',
    request,
    extra: { requestId: extra?.requestId, sessionId: extra?.sessionId, _meta: extra?._meta },
  })
  return { content: [{ type: 'text', text: 'O9_MCP_ECHO:' + String(request?.params?.arguments?.text ?? '') }] }
})
await server.connect(new StdioServerTransport())
log({ kind: 'connected' })