/** Shared local Anthropic-compatible mock LLM for M3-B1 OpenCode Driver tests. */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

export const FAKE_SECRET = 'sk-m3b1-local-mock-secret-1234567890'
export const OPENCODE_EXE = process.env.M3B1_OPENCODE_PATH ?? path.join(process.env.TEMP ?? os.tmpdir(), 'opencode/m3-opencode/cli/bin/opencode.exe')
export const hasOpenCode = () => fs.existsSync(OPENCODE_EXE)

function lastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role !== 'user') continue
    if (typeof msg.content === 'string') return msg.content
    if (Array.isArray(msg.content)) return msg.content.filter((c) => c?.type === 'text').map((c) => c.text ?? '').join('\n')
  }
  return ''
}

export async function createMockLlm(options = {}) {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = {} }
      const prompt = lastUserText(body)
      const offeredTools = (body?.tools ?? []).map((t) => ({ name: t?.name, description: t?.description, inputSchema: t?.input_schema ?? t?.inputSchema }))
      const systemText = typeof body?.system === 'string'
        ? body.system
        : Array.isArray(body?.system) ? body.system.map((part) => typeof part === 'string' ? part : part?.text ?? '').join('\n') : ''
      requests.push({
        method: req.method, url: req.url, model: body?.model, stream: body?.stream, body,
        promptSnippet: prompt.slice(0, 400),
        credentialMatchesFake: String(req.headers['x-api-key'] ?? '') === FAKE_SECRET || String(req.headers.authorization ?? '') === 'Bearer ' + FAKE_SECRET,
        hasToolResult: (body?.messages ?? []).some((m) => m?.role === 'user' && Array.isArray(m.content) && m.content.some((c) => c?.type === 'tool_result')),
        toolNames: offeredTools.map((t) => t.name).filter((name) => typeof name === 'string'),
        tools: offeredTools,
        systemText,
      })
      if (!String(req.url).endsWith('/messages')) { res.writeHead(404); res.end('{}'); return }
      if (typeof options.shouldFail === 'function' && options.shouldFail(prompt, requests.length)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'api_error', message: 'MOCK_LLM_FAILURE' } }))
        return
      }
      const script = scriptFor(prompt, body, options)
      if (script?.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, script.delayMs))
      if (res.destroyed) return
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const ev = (event, data) => res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
      ev('message_start', { type: 'message_start', message: { id: 'msg_m3b1', type: 'message', role: 'assistant', model: body?.model ?? 'ping', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      let index = 0
      for (const delta of script.deltas) {
        ev('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
        ev('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: delta } })
        ev('content_block_stop', { type: 'content_block_stop', index })
        index++
      }
      for (const tool of script.tools) {
        ev('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} } })
        ev('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } })
        ev('content_block_stop', { type: 'content_block_stop', index })
        index++
      }
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: script.tools.length ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } })
      ev('message_stop', { type: 'message_stop' })
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: server.address().port, url: 'http://127.0.0.1:' + server.address().port + '/anthropic', requests, close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.() }) }
}

function scriptFor(prompt, body, options) {
  if (typeof options.script === 'function') return options.script(prompt, body)
  if (prompt.includes('M3B1_TOOL')) {
    const hasResult = (body?.messages ?? []).some((m) => m?.role === 'user' && Array.isArray(m.content) && m.content.some((c) => c?.type === 'tool_result'))
    if (!hasResult) {
      const tools = (body?.tools ?? []).map((t) => t?.name ?? '')
      const name = tools.find((n) => n === 'shell') ?? 'shell'
      return { deltas: [], tools: [{ id: 'toolu_m3b1', name, input: { command: 'echo M3B1_TOOL_RAN' } }] }
    }
    return { deltas: ['M3B1_TOOL_DONE'], tools: [] }
  }
  return { deltas: ['M3B1_', 'DSH_', 'OK'], tools: [] }
}