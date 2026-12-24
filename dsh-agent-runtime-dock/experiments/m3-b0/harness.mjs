import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { openCodeModelAdapter } from '../../src/management/model-adapters.mjs'

export const FAKE_SECRET = 'sk-m3b0-local-mock-secret-1234567890'
export const OPENCODE_EXE = process.env.M3B0_OPENCODE_PATH ?? path.join(process.env.TEMP ?? os.tmpdir(), 'opencode/m3-opencode/cli/bin/opencode.exe')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function redact(text, secrets = [FAKE_SECRET]) {
  let out = String(text ?? '')
  for (const secret of secrets) if (typeof secret === 'string' && secret.length >= 4) out = out.split(secret).join('[REDACTED]')
  return out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
}

export function safe(value, secrets = [FAKE_SECRET]) {
  if (value === undefined || value === null) return value
  if (typeof value === 'string') return redact(value, secrets)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((v) => safe(v, secrets))
  if (typeof value === 'object') { const out = {}; for (const [k, v] of Object.entries(value)) out[k] = safe(v, secrets); return out }
  return String(value)
}

export async function freePort() {
  const s = net.createServer()
  await new Promise((r) => s.listen(0, '127.0.0.1', r))
  const p = s.address().port
  await new Promise((r) => s.close(() => r()))
  return p
}

export function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return
  if (process.platform === 'win32' && Number.isInteger(child.pid)) {
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 }) } catch { try { child.kill() } catch {} }
    return
  }
  try { child.kill('SIGTERM') } catch {}
}

function lastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role !== 'user') continue
    const content = msg.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      const parts = content.filter((c) => c?.type === 'text').map((c) => c.text ?? '')
      if (parts.length) return parts.join('\n')
    }
  }
  return ''
}

function hasToolResult(body) {
  return (body?.messages ?? []).some((m) => m?.role === 'user' && Array.isArray(m.content) && m.content.some((c) => c?.type === 'tool_result'))
}

/**
 * Local Anthropic-compatible SSE mock with deterministic prompt-driven scripts.
 */
export async function createMockLlm() {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body
      try { body = JSON.parse(raw) } catch { body = {} }
      const prompt = lastUserText(body)
      const toolNames = (body?.tools ?? []).map((t) => t?.name).filter(Boolean)
      requests.push({
        method: req.method, url: req.url, model: body?.model, stream: body?.stream,
        promptSnippet: prompt.slice(0, 260), toolNames: toolNames.slice(0, 80),
        credentialMatchesFake: String(req.headers['x-api-key'] ?? '') === FAKE_SECRET || String(req.headers.authorization ?? '') === 'Bearer ' + FAKE_SECRET,
        hasToolResult: hasToolResult(body),
      })
      if (!String(req.url).endsWith('/messages')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'unsupported path' }))
        return
      }
      const script = chooseScript(prompt, body, hasToolResult(body))
      if (script.delayMs > 0) await new Promise((r) => setTimeout(r, script.delayMs))
      if (res.destroyed) return
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      const ev = (event, data) => res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
      const msgId = 'msg_m3b0_' + requests.length
      ev('message_start', { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: body?.model ?? 'deepseek-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } })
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
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: script.tools.length ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } })
      ev('message_stop', { type: 'message_stop' })
      res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { port: server.address().port, requests, url: 'http://127.0.0.1:' + server.address().port + '/anthropic', close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.() }) }
}

function chooseScript(prompt, body, hasResult) {
  const tools = (body?.tools ?? []).map((t) => t?.name ?? '')
  if (prompt.includes('M3B0_TOOL')) {
    if (!hasResult) {
      const name = tools.find((n) => n === 'shell') ?? tools.find((n) => n.includes('shell')) ?? 'bash'
      return { deltas: [], tools: [{ id: 'toolu_m3b0_1', name, input: { command: 'echo M3B0_TOOL_RAN' } }], delayMs: 0 }
    }
    return { deltas: ['M3B0_TOOL_DONE'], tools: [], delayMs: 0 }
  }
  if (prompt.includes('M3B0_MCP')) {
    if (!hasResult) {
      const name = tools.find((n) => n.includes('dsh_ping')) ?? 'dsh_dsh_ping'
      return { deltas: [], tools: [{ id: 'toolu_m3b0_mcp', name, input: {} }], delayMs: 0 }
    }
    return { deltas: ['M3B0_MCP_DONE'], tools: [], delayMs: 0 }
  }
  if (prompt.includes('M3B0_SLOW')) return { deltas: ['M3B0_SLOW_DONE'], tools: [], delayMs: 12000 }
  if (prompt.includes('M3B0_TEXT')) return { deltas: ['M3B0_', 'LIVE_', 'OK'], tools: [], delayMs: 0 }
  if (prompt.includes('M3B0_STEER')) return { deltas: ['M3B0_STEERED_OK'], tools: [], delayMs: 0 }
  const m = prompt.match(/M3B0_MULTI_([A-Z0-9]+)/)
  if (m) return { deltas: ['M3B0_MULTI_', m[1], '_OK'], tools: [], delayMs: 0 }
  return { deltas: ['M3B0_DEFAULT_OK'], tools: [], delayMs: 0 }
}

/** Minimal MCP Streamable HTTP server standing in for DSH Host Tool Bridge. */
export async function createMcpBridge() {
  const calls = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let msg
      try { msg = JSON.parse(raw) } catch { msg = {} }
      const reply = (result) => {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'm3b0-session' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? null, result }))
      }
      if (msg.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'dsh-host-bridge', version: '0.1.0' } })
      if (msg.method === 'notifications/initialized') { res.writeHead(202); res.end(); return }
      if (msg.method === 'tools/list') return reply({ tools: [{ name: 'dsh_ping', description: 'DSH host tool bridge ping', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] })
      if (msg.method === 'tools/call') {
        calls.push({ name: msg.params?.name, arguments: msg.params?.arguments ?? {} })
        return reply({ content: [{ type: 'text', text: 'M3B0_HOST_TOOL_OK' }], isError: false })
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32601, message: 'method not found' } }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { port: server.address().port, url: 'http://127.0.0.1:' + server.address().port + '/mcp', calls, close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.() }) }
}

export function makeModelConfig(mockUrl) {
  return {
    version: 1, providerId: 'deepseek-official', modelId: 'deepseek-flash',
    endpoint: mockUrl,
    credentials: { source: 'dsh', secretRef: 'DEEPSEEK_API_KEY', configured: true },
    parameters: { contextWindow: 128000, maxTokens: 32000 },
    source: { configId: 'm3b0', revision: 'r1' },
    metadata: { modelName: 'DeepSeek-Flash', providerName: 'DeepSeek API' },
  }
}

export function buildIsolatedEnv({ tempDir, mockUrl, extraConfig = {} }) {
  const launch = openCodeModelAdapter.buildLaunchConfig(makeModelConfig(mockUrl), {
    secretValue: FAKE_SECRET, tempDir, runtimeVersion: '2.6.7',
  })
  for (const d of launch.directories ?? []) fs.mkdirSync(d, { recursive: true })
  const generated = { ...launch.generatedConfig, ...extraConfig }
  const content = JSON.stringify(generated, null, 2) + '\n'
  for (const f of launch.files ?? []) fs.writeFileSync(f.path, content, { mode: 0o600 })
  const env = {
    PATH: process.env.PATH, Path: process.env.Path, PATHEXT: process.env.PATHEXT, ComSpec: process.env.ComSpec,
    SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE,
    LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA, HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH,
    ...launch.env,
    OPENCODE_CONFIG_CONTENT: content,
  }
  return { env, launch, generated, configPath: launch.files?.[0]?.path }
}

/** Isolated private OpenCode v2 server process (`opencode serve`). */
export class OpenCodeServer {
  constructor(options) {
    this.tempDir = options.tempDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m3b0-srv-'))
    this.ownsTempDir = options.tempDir === undefined
    this.port = options.port
    this.mockUrl = options.mockUrl
    this.extraConfig = options.extraConfig ?? {}
    this.cwd = options.cwd ?? this.tempDir
    this.events = []
    this.child = null
    this.password = ''
    this.auth = ''
    this.stdout = ''
    this.stderr = ''
    this.sse = null
    this.env = null
  }

  async start() {
    fs.mkdirSync(this.cwd, { recursive: true })
    const built = buildIsolatedEnv({ tempDir: this.tempDir, mockUrl: this.mockUrl, extraConfig: this.extraConfig })
    this.env = built.env
    this.launch = built.launch
    this.generated = built.generated
    this.configPath = built.configPath
    this.port = this.port ?? await freePort()
    this.child = spawn(OPENCODE_EXE, ['serve', '--hostname', '127.0.0.1', '--port', String(this.port)], {
      env: this.env, cwd: this.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    this.child.stdout.on('data', (c) => {
      const s = c.toString()
      this.stdout += s
      const m = s.match(/server password\s+(\S+)/)
      if (m) this.password = m[1].trim()
    })
    this.child.stderr.on('data', (c) => { this.stderr += c.toString() })
    for (let i = 0; i < 80; i++) {
      if (this.password) break
      await new Promise((r) => setTimeout(r, 200))
    }
    if (!this.password) throw new Error('OpenCode server password not observed: ' + redact(this.stdout + this.stderr).slice(0, 1500))
    this.auth = 'Basic ' + Buffer.from('opencode:' + this.password).toString('base64')
    const info = await this.request('GET', '/api/info')
    if (info.status !== 200 || info.json?.version !== '2.6.7') throw new Error('server not ready: ' + JSON.stringify(info))
    await this.subscribe()
    return this
  }

  async request(method, p, body, extraHeaders = {}) {
    const r = await fetch('http://127.0.0.1:' + this.port + p, {
      method,
      headers: { authorization: this.auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await r.text()
    let json
    try { json = JSON.parse(text) } catch { json = undefined }
    return { status: r.status, text, json, headers: r.headers }
  }

  async subscribe() {
    const res = await fetch('http://127.0.0.1:' + this.port + '/api/event', { headers: { authorization: this.auth } })
    if (res.status !== 200) throw new Error('event subscribe failed: ' + res.status)
    this.sse = res
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    this.ssePump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          const parts = buf.split('\n\n')
          buf = parts.pop() ?? ''
          for (const part of parts) {
            const line = part.split(/\r?\n/).find((l) => l.startsWith('data:'))
            if (!line) continue
            try {
              const obj = JSON.parse(line.slice(5).trim())
              if (obj?.type) this.events.push({ type: obj.type, data: obj.data, id: obj.id, created: obj.created, location: obj.location })
            } catch { /* ignore */ }
          }
        }
      } catch { /* reader cancelled */ }
    })()
    await this.waitFor((e) => e.type === 'server.connected', 5000)
  }

  waitFor(predicate, timeoutMs = 15000, since = 0) {
    const start = Date.now()
    return new Promise((resolve) => {
      const poll = () => {
        const found = this.events.slice(since).find(predicate)
        if (found) return resolve(found)
        if (Date.now() - start > timeoutMs) return resolve(null)
        setTimeout(poll, 50)
      }
      poll()
    })
  }

  eventsFor(sessionID) {
    return this.events.filter((e) => e.data?.sessionID === sessionID)
  }

  async stop({ removeTempDir = true } = {}) {
    try { await this.sse?.body?.cancel() } catch {}
    if (this.child) {
      killProcessTree(this.child)
      await Promise.race([new Promise((r) => this.child.once('close', r)), new Promise((r) => setTimeout(r, 5000))])
    }
    if (removeTempDir && this.tempDir && fs.existsSync(this.tempDir)) fs.rmSync(this.tempDir, { recursive: true, force: true })
  }
}

/** Run `opencode acp` over stdin/stdout JSON-RPC with isolated env. */
export async function runAcpProbe({ mockUrl, prompt = 'M3B0_TEXT Reply via ACP' }) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m3b0-acp-'))
  const built = buildIsolatedEnv({ tempDir, mockUrl })
  const child = spawn(OPENCODE_EXE, ['acp'], { env: built.env, cwd: tempDir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let stderr = ''
  child.stderr.on('data', (c) => { stderr += c.toString() })
  let buf = ''
  const messages = []
  const waiters = []
  child.stdout.on('data', (c) => {
    buf += c.toString()
    const lines = buf.split(/\r?\n/)
    buf = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim().startsWith('{')) continue
      try { const obj = JSON.parse(line); messages.push(obj); for (const w of [...waiters]) if (w.predicate(obj)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(obj) } } catch {}
    }
  })
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n')
  const waitFor = (predicate, timeoutMs = 20000) => new Promise((resolve) => {
    const found = messages.find(predicate)
    if (found) return resolve(found)
    const w = { predicate, resolve }
    waiters.push(w)
    setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) { waiters.splice(i, 1); resolve(null) } }, timeoutMs)
  })
  const result = { messages, stderr: () => redact(stderr), tempDir }
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientInfo: { name: 'dsh-m3b0', version: '0.1.0' }, clientCapabilities: { elicitation: { form: true } } } })
    result.initialize = await waitFor((m) => m.id === 1)
    send({ jsonrpc: '2.0', method: 'initialized', params: {} })
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: tempDir, mcpServers: [] } })
    result.sessionNew = await waitFor((m) => m.id === 2)
    const sessionId = result.sessionNew?.result?.sessionId
    result.sessionId = sessionId
    if (sessionId) {
      send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: prompt }] } })
      result.promptResponse = await waitFor((m) => m.id === 3, 25000)
      result.updateTypes = [...new Set(messages.filter((m) => m.method === 'session/update').map((m) => m.params?.update?.sessionUpdate))]
      result.text = messages.filter((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk').map((m) => m.params?.update?.content?.text ?? '').join('')
      // ACP cancel + load/resume on a second slow prompt.
      send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'M3B0_SLOW cancel via ACP' }] } })
      await sleep(1800)
      send({ jsonrpc: '2.0', id: 5, method: 'session/cancel', params: { sessionId } })
      result.sessionCancelProbe = await waitFor((m) => m.id === 5, 3000)
      if (result.sessionCancelProbe?.error) send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: 4 } })
      result.cancelResponse = await waitFor((m) => m.id === 4, 20000)
      send({ jsonrpc: '2.0', id: 6, method: 'session/load', params: { sessionId, cwd: tempDir, mcpServers: [] } })
      result.loadResponse = await waitFor((m) => m.id === 6, 20000)
      result.loadedHistoryCount = messages.filter((m) => m.method === 'session/update' && m.params?.sessionId === sessionId && m.params?.update?.sessionUpdate === 'user_message_chunk').length
    }
  } finally {
    try { child.stdin.end() } catch {}
    await Promise.race([new Promise((r) => child.once('close', r)), new Promise((r) => setTimeout(r, 4000))])
    result.exitCode = child.exitCode
    if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true })
    result.tempDirExistsAfterExit = fs.existsSync(tempDir)
  }
  return result
}