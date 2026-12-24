/** M3-B2.3.1 Spike utilities: real DSH test host + real OpenCode 2.6.7 + local HTTP MCP server + scripted mock LLM. */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerDshResolver, dshPackagesDir, hasDshPackages } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } = await import('../../test-support/opencode.mjs')
const dshTools = await import(pathToFileURL(path.join(dshPackagesDir(), 'dsh-tools', 'lib', 'index.js')).href)
export const defineTool = dshTools.defineTool
export { createTestHost, createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode, dshTools }
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const safeJson = (v) => { try { return JSON.parse(JSON.stringify(v, (k, val) => typeof val === 'bigint' ? String(val) : val)) } catch { return { unserializable: String(v) } } }
export function writeLog(dir, name, value) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), JSON.stringify(safeJson(value), null, 2) + '\n') }
export function summarizeEvent(e) { return { type: e.type, seq: e.seq, data: safeJson(e.data) } }

/** Scripted Anthropic-compatible mock LLM that records the tools[] offered to the model and the raw prompt. */
export async function createSpikeLlm(scriptFn) {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = {} }
      const messages = Array.isArray(body?.messages) ? body.messages : []
      let lastText = ''
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]; if (m?.role !== 'user') continue
        lastText = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.filter((c) => c?.type === 'text').map((c) => c.text ?? '').join('\n') : ''
        break
      }
      const allText = JSON.stringify(messages)
      const toolNames = (body?.tools ?? []).map((t) => t?.name).filter(Boolean)
      const toolResultCount = messages.flatMap((m) => (m?.role === 'user' && Array.isArray(m.content)) ? m.content : []).filter((c) => c?.type === 'tool_result').length
      const idx = requests.length
      const record = { at: Date.now(), path: req.url, model: body?.model, toolNames, toolResultCount, lastText: lastText.slice(0, 500) }
      requests.push(record)
      if (!String(req.url).endsWith('/messages')) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"unsupported"}'); return }
      const script = scriptFn({ prompt: lastText, allText, body, index: idx, toolNames, toolResultCount }) ?? { deltas: ['SPIKE_OK'], tools: [] }
      if (script.delayMs > 0) await sleep(script.delayMs)
      if (res.destroyed) return
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const ev = (event, data) => res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
      ev('message_start', { type: 'message_start', message: { id: 'msg_spike', type: 'message', role: 'assistant', model: body?.model ?? 'ping', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      let index = 0
      for (const delta of (script.deltas ?? [])) { ev('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }); ev('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: delta } }); ev('content_block_stop', { type: 'content_block_stop', index }); index++ }
      for (const tool of (script.tools ?? [])) { ev('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} } }); ev('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input ?? {}) } }); ev('content_block_stop', { type: 'content_block_stop', index }); index++ }
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: (script.tools?.length ?? 0) ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } })
      ev('message_stop', { type: 'message_stop' })
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: 'http://127.0.0.1:' + server.address().port + '/anthropic', requests, close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.() }) }
}

/** Harness DSH host with plugin routed through existing production Driver (unmodified). */
export async function createSpikeHost(llmUrl, options = {}) {
  const host = await createTestHost()
  if (options.mountTimeoutPolicy) {
    const timeoutPolicy = await import(pathToFileURL(path.join(dshPackagesDir(), 'dsh-tool-call-timeout-policy', 'lib', 'index.js')).href)
    const fiber = host.ctx.plugin(timeoutPolicy)
    await fiber
  }
  const providerId = options.providerId ?? 'm1-ping'
  const modelId = options.modelId ?? 'ping'
  host._spikeProvider = providerId; host._spikeModel = modelId
  host.ctx.llm.registerConfigurableProviders([{ provider: providerId, displayName: 'M1 Spike', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: llmUrl, ...(options.models === undefined ? {} : { models: options.models }) }])
  host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: providerId, model: modelId }) })
  host.ctx.provide('settings', { describe: () => [{ ns: 'llm-m1-test', revision: 1, value: { apiKeyEnv: 'M1_DSH_KEY' } }] })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
    resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
  })
  const root = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'dsh-b231-'))
  const mounted = await host.mountPlugin({ management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } } })
  if (mounted.error !== undefined) throw mounted.error
  const dock = host.ctx.get('agentRuntimeDock')
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  await manager.detectRuntime('opencode')
  return { host, dock, manager, root }
}

export async function createSpikeSession(host, dock, id) {
  dock.selectDriver(id, 'opencode')
  const handle = await host.ctx.agents.create({ sessionId: id, meta: { cwd: host.root }, agentOptions: { provider: host._spikeProvider ?? 'm1-ping', model: host._spikeModel ?? 'ping' } })
  return handle
}

export function hostTool(name, options = {}) {
  const calls = []
  const tool = defineTool({
    name,
    description: options.description ?? ('DSH Host Tool spike ' + name),
    parameters: options.parameters ?? { text: { type: 'string' } },
    timeoutMs: options.timeoutMs,
    output: {
      schema: options.outputSchema ?? { type: 'object', additionalProperties: true },
      render: options.render ?? ((args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]),
    },
    execute: async (args, exec) => {
      const record = { at: Date.now(), name, args, callId: exec.callId, agentKind: exec.agent?.constructor?.name, hasSignal: exec.signal instanceof AbortSignal, signalAborted: exec.signal?.aborted }
      calls.push(record)
      return options.execute ? options.execute(args, exec, record) : { ok: true, echo: args?.text ?? '' }
    },
  })
  return { tool, calls }
}

/** Local Streamable-HTTP MCP server with raw message logging and cancellation observation. */
export async function createSpikeMcpServer(options = {}) {
  const logs = []
  const sseClients = new Set()
  const log = (entry) => logs.push({ at: Date.now(), ...entry })
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      log({ kind: 'request', httpMethod: 'GET', url: req.url, headers: req.headers })
      if (options.enableGetSse !== true) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32601, message: 'Method not found' } })); return }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'mcp-session-id': 'spike-session' })
      res.write(': connected\n\n')
      sseClients.add(res)
      req.on('close', () => { sseClients.delete(res); log({ kind: 'sse-close' }) })
      return
    }
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let msg; try { msg = JSON.parse(raw) } catch { msg = undefined }
      const base = { kind: 'request', httpMethod: req.method, url: req.url, headers: req.headers, raw }
      log(base)
      req.on('aborted', () => log({ kind: 'req-aborted', requestId: msg?.id, method: msg?.method }))
      res.on('close', () => log({ kind: 'response-close', requestId: msg?.id, method: msg?.method, writableEnded: res.writableEnded }))
      const send = (obj, status = 200, extraHeaders = {}) => {
        if (res.writableEnded || res.destroyed) { log({ kind: 'response-skipped', requestId: msg?.id }); return }
        res.writeHead(status, { 'content-type': 'application/json', 'mcp-session-id': 'spike-session', ...extraHeaders })
        res.end(JSON.stringify(obj))
        log({ kind: 'response', requestId: msg?.id, status, body: obj })
      }
      if (Array.isArray(msg)) {
        // JSON-RPC batch support (simple: process none/respond empty)
        log({ kind: 'batch', size: msg.length })
        send([]); return
      }
      if (msg === undefined) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32601, message: 'Method not found' } })); return }
      if (msg.method === 'initialize') {
        return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: options.listChanged === true } }, serverInfo: { name: 'dsh-spike', version: '0.1.0' } } })
      }
      if (msg.method === 'notifications/initialized' || msg.method === 'notifications/roots/list_changed') { res.writeHead(202); res.end(); return }
      if (msg.method === 'notifications/cancelled') {
        log({ kind: 'client-cancelled', params: msg.params })
        try { options.onCancelled?.(msg.params, log) } catch {}
        res.writeHead(202); res.end(); return
      }
      if (msg.method === 'ping') return send({ jsonrpc: '2.0', id: msg.id, result: {} })
      if (msg.method === 'tools/list') {
        const listed = typeof options.tools === 'function' ? options.tools() : (options.tools ?? [])
        log({ kind: 'tools-list', count: listed.length, names: listed.map((t) => t.name) })
        return send({ jsonrpc: '2.0', id: msg.id, result: { tools: listed } })
      }
      if (msg.method === 'tools/call') {
        log({ kind: 'tools-call', requestId: msg.id, params: msg.params })
        try {
          const result = await options.onCall(msg, { req, res, log })
          if (result === undefined) { log({ kind: 'tools-call-no-response', requestId: msg.id }); return }
          return send({ jsonrpc: '2.0', id: msg.id, result })
        } catch (error) {
          log({ kind: 'tools-call-handler-error', requestId: msg.id, message: String(error?.message ?? error) })
          return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: String(error?.message ?? error) } })
        }
      }
      return send({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32601, message: 'Method not found: ' + msg.method } }, 404)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  function broadcast(method, params) {
    const frame = 'event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n\n'
    let sent = 0
    for (const res of sseClients) { try { res.write(frame); sent++ } catch {} }
    log({ kind: 'broadcast', method, sseClients: sseClients.size, sent })
    return sent
  }
  return { url: 'http://127.0.0.1:' + port + '/mcp', port, logs, broadcast, sseClients, close: () => new Promise((done) => { for (const r of sseClients) { try { r.end() } catch {} } sseClients.clear(); server.close(() => done()); server.closeAllConnections?.() }) }
}

export async function registerMcpWithOpenCode(handle, url) {
  const ctx = handle.runtime.ctx
  const put = await ctx.client.request('PUT', '/api/experimental/mcp/dsh', { config: { type: 'remote', url, headers: {} } })
  let status = 'unknown'
  let list = []
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    const res = await ctx.client.request('GET', '/api/mcp')
    list = res.json?.data ?? []
    const me = list.find((s) => s.name === 'dsh')
    status = me?.status?.status ?? 'missing'
    if (status === 'connected') break
    await sleep(100)
  }
  return { putStatus: put.status, status, servers: list.map((s) => ({ name: s.name, status: s.status?.status })) }
}