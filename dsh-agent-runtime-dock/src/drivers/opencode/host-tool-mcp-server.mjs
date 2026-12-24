/**
 * M3-B2.3.2 Host Tool Bridge · per-Runtime loopback MCP server (Discovery only).
 *
 * Implements the Streamable-HTTP JSON responses needed by OpenCode 2.6.7
 * (initialize / tools/list / ping / session DELETE). It deliberately does NOT
 * implement tools/call in this stage. Every server binds 127.0.0.1:0 and
 * requires its own random bearer token; tokens are never exposed in snapshots.
 */

import http from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mcpToolsList } from './host-tool-snapshot.mjs'

export const MCP_PROTOCOL_VERSION = '2025-06-18'
export const MCP_ENDPOINT_PATH = '/mcp'
export const MCP_SERVER_INFO = Object.freeze({ name: 'dsh-host-tools', version: '0.2.0' })
export const MCP_JSONRPC_ERRORS = Object.freeze({
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  TOOL_NOT_IMPLEMENTED: -32601,
})
export const TOOL_CALL_NOT_IMPLEMENTED_MESSAGE = 'host tool execution is not implemented in B2.3.2 Discovery'

export function createHostToolBearerToken() { return randomBytes(32).toString('base64url') }

export class McpJsonRpcError extends Error {
  constructor(code, message, data) {
    super(message)
    this.name = 'McpJsonRpcError'
    this.jsonRpcCode = code
    if (data !== undefined) this.data = data
  }
}

function bearerMatches(header, expected) {
  if (typeof header !== 'string') return false
  const prefix = 'Bearer '
  if (!header.startsWith(prefix)) return false
  const provided = Buffer.from(header.slice(prefix.length), 'utf8')
  const wanted = Buffer.from(expected, 'utf8')
  return provided.length === wanted.length && timingSafeEqual(provided, wanted)
}

export class HostToolMcpServer {
  /**
   * @param {{ bearerToken?: string, getCatalog: () => { snapshot: object, generation: number },
   *   onToolCall?: (params: object, context: { session: object }) => Promise<object>|object,
   *   maxBodyBytes?: number }} options
   */
  constructor(options = {}) {
    if (typeof options.getCatalog !== 'function') throw new TypeError('getCatalog is required')
    this.bearerToken = options.bearerToken ?? createHostToolBearerToken()
    if (typeof this.bearerToken !== 'string' || this.bearerToken.length < 16) throw new TypeError('bearerToken must be a long random string')
    this.getCatalog = options.getCatalog
    this.onToolCall = options.onToolCall
    this.maxBodyBytes = options.maxBodyBytes ?? 1_048_576
    this.server = undefined
    this.host = undefined
    this.port = undefined
    this.url = undefined
    this.disposed = false
    this.sessions = new Map()
    this.inFlightCalls = 0
    this.pendingCalls = new Map()
    this.stats = { requests: 0, initialize: 0, toolsList: 0, toolCalls: 0, toolCallRejected: 0, ping: 0, notifications: 0, cancelledNotifications: 0, cancelledNotificationsMatched: 0, httpAborts: 0, sessionAborts: 0, duplicateRequestIds: 0, authFailures: 0, sessionsCreated: 0, sessionsDeleted: 0 }
    this._disposing = undefined
  }

  async start() {
    if (this.disposed) throw new Error('HostToolMcpServer is disposed')
    if (this.server !== undefined) return { host: this.host, port: this.port, url: this.url }
    const server = http.createServer((req, res) => { void this._handle(req, res) })
    server.on('clientError', (error, socket) => {
      try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n') } catch { /* ignore */ }
    })
    await new Promise((resolve, reject) => {
      const onError = (error) => { server.off('listening', onListening); reject(error) }
      const onListening = () => { server.off('error', onError); resolve() }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(0, '127.0.0.1')
    })
    const address = server.address()
    this.server = server
    this.host = address.address
    this.port = address.port
    this.url = 'http://127.0.0.1:' + this.port + MCP_ENDPOINT_PATH
    return { host: this.host, port: this.port, url: this.url }
  }

  async _handle(req, res) {
    this.stats.requests += 1
    try {
      if (req.url !== MCP_ENDPOINT_PATH) { this._sendText(res, 404, 'not found'); return }
      if (!bearerMatches(req.headers.authorization, this.bearerToken)) {
        this.stats.authFailures += 1
        res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer realm="dsh-host-tools"' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      if (req.method === 'GET') {
        res.writeHead(405, { 'content-type': 'application/json', allow: 'POST, DELETE' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: MCP_JSONRPC_ERRORS.INVALID_REQUEST, message: 'SSE stream is not supported; use POST JSON responses' } }))
        return
      }
      if (req.method === 'DELETE') { this._handleDelete(req, res); return }
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST, DELETE' }); res.end(); return }
      const raw = await this._readBody(req)
      if (raw === undefined) return
      let message
      try { message = JSON.parse(raw) } catch {
        this._sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: MCP_JSONRPC_ERRORS.PARSE, message: 'Parse error' } })
        return
      }
      if (Array.isArray(message) || message === null || typeof message !== 'object') {
        this._sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: MCP_JSONRPC_ERRORS.INVALID_REQUEST, message: 'Invalid Request' } })
        return
      }
      await this._handleMessage(message, req, res)
    } catch (error) {
      if (!res.writableEnded && !res.destroyed) {
        try { this._sendText(res, 500, 'internal error') } catch { /* ignore */ }
      }
    }
  }

  _handleDelete(req, res) {
    const sessionId = req.headers['mcp-session-id']
    const session = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined
    if (session === undefined) {
      this._sendJson(res, 404, { jsonrpc: '2.0', id: null, error: { code: MCP_JSONRPC_ERRORS.INVALID_REQUEST, message: 'unknown or missing mcp-session-id' } })
      return
    }
    this._abortSessionCalls(session.id, 'MCP session deleted')
    this.sessions.delete(session.id)
    this.stats.sessionsDeleted += 1
    res.writeHead(204); res.end()
  }

  _readBody(req) {
    return new Promise((resolve) => {
      const chunks = []
      let size = 0
      let done = false
      const finish = (value) => { if (done) return; done = true; resolve(value) }
      req.on('data', (chunk) => {
        if (done) return
        size += chunk.length
        if (size > this.maxBodyBytes) {
          finish(undefined)
          try { req.resume() } catch { /* ignore */ }
          req.socket?.destroy?.()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => finish(Buffer.concat(chunks).toString('utf8')))
      req.on('error', () => finish(undefined))
      req.on('aborted', () => finish(undefined))
    })
  }

  _pendingKey(sessionId, requestId) { return sessionId + '\u0000' + typeof requestId + ':' + String(requestId) }

  _abortPending(pending, reason) {
    if (pending === undefined || pending.controller.signal.aborted) return false
    pending.controller.abort(new Error(reason))
    return true
  }

  _abortSessionCalls(sessionId, reason) {
    let count = 0
    for (const pending of [...this.pendingCalls.values()]) {
      if (pending.sessionId !== sessionId) continue
      if (this._abortPending(pending, reason)) count += 1
    }
    if (count > 0) this.stats.sessionAborts += count
    return count
  }

  /** Abort every in-flight tools/call controller (dispose/interrupt hook). */
  abortAll(reason = 'MCP server aborted in-flight calls') {
    let count = 0
    for (const pending of [...this.pendingCalls.values()]) if (this._abortPending(pending, reason)) count += 1
    return count
  }
  async _handleMessage(message, req, res) {
    const isNotification = !Object.hasOwn(message, 'id') || message.id === undefined
    const id = Object.hasOwn(message, 'id') ? message.id : null
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      this._sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: MCP_JSONRPC_ERRORS.INVALID_REQUEST, message: 'Invalid Request' } })
      return
    }
    if (isNotification) {
      this.stats.notifications += 1
      if (message.method === 'notifications/cancelled') {
        this.stats.cancelledNotifications += 1
        const requestId = message.params?.requestId
        const sid = req.headers['mcp-session-id']
        if (typeof sid === 'string' && (typeof requestId === 'number' || typeof requestId === 'string')) {
          const pending = this.pendingCalls.get(this._pendingKey(sid, requestId))
          if (pending !== undefined && this._abortPending(pending, 'MCP notifications/cancelled')) {
            this.stats.cancelledNotificationsMatched += 1
          }
        }
      }
      res.writeHead(202); res.end()
      return
    }
    const sessionHeader = req.headers['mcp-session-id']
    const session = typeof sessionHeader === 'string' ? this.sessions.get(sessionHeader) : undefined
    if (message.method === 'initialize') {
      const catalog = this.getCatalog()
      if (catalog?.snapshot === undefined || typeof catalog.snapshot.digest !== 'string') {
        this._sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: MCP_JSONRPC_ERRORS.INTERNAL, message: 'no host tool snapshot is available' } })
        return
      }
      const created = { id: randomUUID(), snapshot: catalog.snapshot, generation: catalog.generation, createdAt: Date.now() }
      this.sessions.set(created.id, created)
      this.stats.initialize += 1
      this.stats.sessionsCreated += 1
      this._sendJson(res, 200, {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { ...MCP_SERVER_INFO },
        },
      }, { 'mcp-session-id': created.id, 'mcp-protocol-version': MCP_PROTOCOL_VERSION })
      return
    }
    if (message.method === 'server/discover') {
      // OpenCode 2.6.7 probes the 2026-07-28 discovery method first and falls
      // back to initialize/2025-06-18 when this returns METHOD_NOT_FOUND.
      this._sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: MCP_JSONRPC_ERRORS.METHOD_NOT_FOUND, message: 'Method not found' } })
      return
    }
    if (message.method === 'ping') {
      this.stats.ping += 1
      this._sendJson(res, 200, { jsonrpc: '2.0', id, result: {} }, session === undefined ? {} : { 'mcp-session-id': session.id })
      return
    }
    if (session === undefined) {
      this._sendJson(res, 400, { jsonrpc: '2.0', id, error: { code: MCP_JSONRPC_ERRORS.INVALID_REQUEST, message: 'unknown or missing mcp-session-id' } })
      return
    }
    if (message.method === 'tools/list') {
      this.stats.toolsList += 1
      this._sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: mcpToolsList(session.snapshot) } }, { 'mcp-session-id': session.id, 'mcp-protocol-version': MCP_PROTOCOL_VERSION })
      return
    }
    if (message.method === 'tools/call') {
      this.stats.toolCalls += 1
      if (this.onToolCall === undefined) {
        this.stats.toolCallRejected += 1
        this._sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: MCP_JSONRPC_ERRORS.TOOL_NOT_IMPLEMENTED, message: TOOL_CALL_NOT_IMPLEMENTED_MESSAGE } }, { 'mcp-session-id': session.id })
        return
      }
      const key = this._pendingKey(session.id, id)
      if (this.pendingCalls.has(key)) {
        this.stats.duplicateRequestIds += 1
        this._sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: MCP_JSONRPC_ERRORS.INVALID_REQUEST, message: 'duplicate in-flight JSON-RPC request id' } }, { 'mcp-session-id': session.id })
        return
      }
      this.inFlightCalls += 1
      const controller = new AbortController()
      const pending = { key, requestId: id, sessionId: session.id, controller, startedAt: Date.now() }
      this.pendingCalls.set(key, pending)
      let completed = false
      const abortOnHttpClose = () => {
        if (completed) return
        if (this._abortPending(pending, 'MCP HTTP response/request closed before completion')) this.stats.httpAborts += 1
      }
      res.once('close', abortOnHttpClose)
      req.once('aborted', abortOnHttpClose)
      try {
        const result = await this.onToolCall(message.params ?? {}, { session, requestId: id, signal: controller.signal })
        completed = true
        this._sendJson(res, 200, { jsonrpc: '2.0', id, result }, { 'mcp-session-id': session.id })
      } catch (error) {
        completed = true
        const code = Number.isInteger(error?.jsonRpcCode) ? error.jsonRpcCode : MCP_JSONRPC_ERRORS.INTERNAL
        this._sendJson(res, 200, { jsonrpc: '2.0', id, error: { code, message: String(error?.message ?? error) } }, { 'mcp-session-id': session.id })
      } finally {
        completed = true
        res.removeListener('close', abortOnHttpClose)
        req.removeListener('aborted', abortOnHttpClose)
        this.pendingCalls.delete(key)
        this.inFlightCalls -= 1
      }
      return
    }
    this._sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: MCP_JSONRPC_ERRORS.METHOD_NOT_FOUND, message: 'Method not found: ' + message.method } }, { 'mcp-session-id': session.id })
  }

  _sendJson(res, status, body, extraHeaders = {}) {
    if (res.writableEnded || res.destroyed) return
    res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders })
    res.end(JSON.stringify(body))
  }

  _sendText(res, status, text) {
    if (res.writableEnded || res.destroyed) return
    res.writeHead(status, { 'content-type': 'text/plain' })
    res.end(text)
  }

  snapshot() {
    return {
      host: this.host,
      port: this.port,
      url: this.url,
      running: this.server !== undefined && this.disposed === false,
      sessionCount: this.sessions.size,
      inFlightCalls: this.inFlightCalls,
      pendingCalls: this.pendingCalls.size,
      stats: { ...this.stats },
    }
  }

  dispose() {
    if (this._disposing === undefined) this._disposing = this._disposeOnce()
    return this._disposing
  }

  async _disposeOnce() {
    this.disposed = true
    this.abortAll('MCP server disposed')
    this.sessions.clear()
    const server = this.server
    this.server = undefined
    if (server === undefined) return
    await new Promise((resolve) => {
      let settled = false
      const done = () => { if (!settled) { settled = true; resolve() } }
      try { server.close(done) } catch { done() }
      try { server.closeAllConnections?.() } catch { /* ignore */ }
      const timer = setTimeout(done, 2000)
      timer.unref?.()
    })
  }
}
