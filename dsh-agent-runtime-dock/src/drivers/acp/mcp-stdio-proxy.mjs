#!/usr/bin/env node
/**
 * Minimal stdio MCP proxy used by the ACP Host Tool Bridge when an ACP Agent
 * only supports the baseline stdio MCP transport. It forwards newline-delimited
 * MCP JSON-RPC messages to the loopback DSH Host Tool MCP server; the bearer
 * token arrives via environment, never argv.
 */

import readline from 'node:readline'

const url = process.env.DSH_HOST_TOOL_MCP_URL
const token = process.env.DSH_HOST_TOOL_MCP_TOKEN
if (typeof url !== 'string' || url.length === 0 || typeof token !== 'string' || token.length === 0) {
  process.stderr.write('DSH host tool MCP proxy is missing its URL or token\n')
  process.exit(2)
}

let mcpSessionId

async function forward(message) {
  const headers = {
    'content-type': 'application/json',
    authorization: 'Bearer ' + token,
  }
  if (mcpSessionId !== undefined) headers['mcp-session-id'] = mcpSessionId
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(message),
  })
  const nextSession = response.headers.get('mcp-session-id')
  if (nextSession !== null && nextSession.length > 0) mcpSessionId = nextSession
  const text = await response.text()
  if (text.length === 0) return
  process.stdout.write(text.endsWith('\n') ? text : text + '\n')
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (trimmed.length === 0) return
  let message
  try { message = JSON.parse(trimmed) } catch {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n')
    return
  }
  forward(message).catch((error) => {
    if (message && message.id !== undefined && message.id !== null) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: 'Host tool MCP proxy failed: ' + String(error?.message ?? error) },
      }) + '\n')
    }
  })
})
rl.on('close', () => { process.exit(0) })
