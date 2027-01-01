/**
 * ACP client transport: newline-delimited JSON-RPC 2.0 over a child process
 * stdio pair.
 *
 * The connection owns one ACP Agent process, multiple native sessions, the
 * request/response correlation table, and the agent->client callback surface.
 * It does not implement any Agent Loop and does not write DSH session events.
 */

import { spawn } from 'node:child_process'
import { acpError, ACP_ERROR_CODES, describeRpcError } from './errors.mjs'

const DEFAULT_STDERR_LIMIT = 16_000
const MAX_LINE_BYTES = 8 * 1024 * 1024

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {object} options
 * @param {string} options.command
 * @param {string[]} [options.args]
 * @param {Record<string,string>} [options.env]
 * @param {string} [options.cwd]
 * @param {number} [options.protocolVersion]
 * @param {string} [options.authMethod]
 * @param {{ initializeMs?: number, requestMs?: number }} [options.timeouts]
 * @param {(chunk: string) => void} [options.onStderr]
 * @param {() => void} [options.onExit]
 */
export class AcpConnection {
  constructor(options) {
    if (!isPlainObject(options)) throw new TypeError('AcpConnection requires options')
    if (typeof options.command !== 'string' || options.command.length === 0) {
      throw new TypeError('AcpConnection requires a non-empty command')
    }
    this.options = options
    this.command = options.command
    this.args = Array.isArray(options.args) ? [...options.args] : []
    this.env = isPlainObject(options.env) ? { ...options.env } : {}
    this.cwd = options.cwd
    this.protocolVersion = options.protocolVersion ?? 1
    this.clientInfo = options.clientInfo ?? { name: 'dsh-agent-runtime-dock', version: '0.0.0' }
    this.timeouts = {
      initializeMs: options.timeouts?.initializeMs ?? 30_000,
      requestMs: options.timeouts?.requestMs ?? 30_000,
      ...(options.timeouts?.executionMs === undefined ? {} : { executionMs: options.timeouts.executionMs }),
    }
    this.onStderr = options.onStderr
    this.onExit = options.onExit
    this.stderrLimit = options.stderrLimit ?? DEFAULT_STDERR_LIMIT
    this.stderr = ''
    this.state = 'idle'
    this.child = undefined
    this.stdoutBuffer = ''
    this.nextId = 1
    this.pending = new Map()
    this.sessions = new Map()
    this.agentCapabilities = {}
    this.agentInfo = undefined
    this.authMethods = []
    this.protocolNegotiated = undefined
    this.lastError = undefined
    this.disposed = false
    this.disposePromise = undefined
    this.exitPromise = undefined
    this._exitResolve = undefined
    this.exitPromise = new Promise((resolve) => { this._exitResolve = resolve })
  }

  get ready() {
    return this.state === 'ready' && this.child !== undefined && !this.child.killed
  }

  get capabilities() {
    return this.agentCapabilities
  }

  get negotiatedProtocolVersion() {
    return this.protocolNegotiated
  }

  get stderrText() {
    return this.stderr
  }

  _setStderr(text) {
    if (typeof text !== 'string' || text.length === 0) return
    try { this.onStderr?.(text) } catch { /* contained */ }
    this.stderr = (this.stderr + text).slice(-this.stderrLimit)
  }

  /** Start the process and perform ACP initialize/authenticate. Idempotent. */
  async start() {
    if (this.state === 'ready') return this
    if (this.state === 'starting') return this.startPromise
    if (this.disposed) throw acpError(ACP_ERROR_CODES.DISPOSED, 'ACP connection has been disposed')
    if (this.state === 'closed' || this.state === 'failed') {
      throw acpError(ACP_ERROR_CODES.CONNECTION_FAILED, 'ACP connection is closed')
    }
    this.state = 'starting'
    this.startPromise = this._startOnce()
    try {
      await this.startPromise
      return this
    } finally {
      this.startPromise = undefined
    }
  }

  async _startOnce() {
    let child
    try {
      child = spawn(this.command, this.args, {
        cwd: this.cwd,
        env: { ...process.env, ...this.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      })
    } catch (error) {
      this.state = 'failed'
      throw acpError(ACP_ERROR_CODES.CONNECTION_FAILED, 'ACP Agent process could not start: ' + String(error?.message ?? error), { cause: error })
    }
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => this._onStdout(chunk))
    child.stderr.on('data', (chunk) => this._setStderr(String(chunk)))
    child.on('error', (error) => {
      this.lastError = error
      this._setStderr(String(error?.message ?? error))
    })
    child.on('exit', (code, signal) => this._onExit(code, signal))
    this.state = 'negotiating'
    try {
      await this.initialize()
      this.state = 'ready'
      return this
    } catch (error) {
      this.state = 'failed'
      await this.dispose()
      throw error
    }
  }

  initializeRequest() {
    return {
      protocolVersion: this.protocolVersion,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
        auth: { terminal: false },
        elicitation: { form: {} },
      },
      clientInfo: this.clientInfo,
    }
  }

  async initialize() {
    const result = await this.request('initialize', this.initializeRequest(), {
      timeoutMs: this.timeouts.initializeMs,
    })
    if (!isPlainObject(result)) {
      throw acpError(ACP_ERROR_CODES.PROTOCOL_UNSUPPORTED, 'ACP initialize returned no object')
    }
    if (result.protocolVersion !== this.protocolVersion) {
      throw acpError(
        ACP_ERROR_CODES.PROTOCOL_UNSUPPORTED,
        `ACP Agent negotiated protocol ${String(result.protocolVersion)}; this client requires ${this.protocolVersion}`,
        { details: { requested: this.protocolVersion, negotiated: result.protocolVersion } },
      )
    }
    this.protocolNegotiated = result.protocolVersion
    this.agentCapabilities = isPlainObject(result.agentCapabilities) ? result.agentCapabilities : {}
    this.agentInfo = result.agentInfo
    this.authMethods = Array.isArray(result.authMethods) ? result.authMethods : []
    if (this.options.authMethod !== undefined) {
      const method = this.authMethods.find((entry) => entry && entry.id === this.options.authMethod)
      if (method === undefined) {
        throw acpError(
          ACP_ERROR_CODES.CONNECTION_FAILED,
          `ACP auth method "${this.options.authMethod}" is not advertised by the Agent`,
          { details: { available: this.authMethods.map((entry) => entry?.id).filter(Boolean) } },
        )
      }
      await this.request('authenticate', { methodId: this.options.authMethod }, {
        timeoutMs: this.timeouts.requestMs,
      })
    }
    return result
  }

  async setModel(sessionId, modelId, options = {}) {
    if (!this.ready) throw acpError(ACP_ERROR_CODES.CONNECTION_CLOSED, 'ACP connection is not ready')
    if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof modelId !== 'string' || modelId.length === 0) {
      throw acpError(ACP_ERROR_CODES.REQUEST_FAILED, 'ACP set_model requires sessionId and modelId')
    }
    return this.request('session/set_model', { sessionId, modelId }, {
      timeoutMs: options.timeoutMs ?? this.timeouts.requestMs,
      signal: options.signal,
    })
  }

  async setConfigOption(sessionId, configId, value, options = {}) {
    if (!this.ready) throw acpError(ACP_ERROR_CODES.CONNECTION_CLOSED, 'ACP connection is not ready')
    if (typeof sessionId !== 'string' || sessionId.length === 0 || typeof configId !== 'string' || configId.length === 0) {
      throw acpError(ACP_ERROR_CODES.REQUEST_FAILED, 'ACP set_config_option requires sessionId and configId')
    }
    const payload = value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value
      : { value }
    return this.request('session/set_config_option', { sessionId, configId, ...payload }, {
      timeoutMs: options.timeoutMs ?? this.timeouts.requestMs,
      signal: options.signal,
    })
  }

  sessionCapabilities() {
    return isPlainObject(this.agentCapabilities?.sessionCapabilities) ? this.agentCapabilities.sessionCapabilities : {}
  }

  promptCapabilities() {
    return isPlainObject(this.agentCapabilities?.promptCapabilities) ? this.agentCapabilities.promptCapabilities : {}
  }

  supportsSessionResume() {
    return isPlainObject(this.sessionCapabilities().resume)
  }

  supportsSessionClose() {
    return isPlainObject(this.sessionCapabilities().close)
  }

  supportsLoadSession() {
    return this.agentCapabilities?.loadSession === true
  }

  async newSession(options = {}) {
    if (!this.ready) throw acpError(ACP_ERROR_CODES.CONNECTION_CLOSED, 'ACP connection is not ready')
    const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : this.cwd ?? process.cwd()
    const mcpServers = Array.isArray(options.mcpServers) ? options.mcpServers : []
    const result = await this.request('session/new', { cwd, mcpServers }, {
      timeoutMs: options.timeoutMs ?? this.timeouts.requestMs,
      signal: options.signal,
    })
    if (!isPlainObject(result) || typeof result.sessionId !== 'string' || result.sessionId.length === 0) {
      throw acpError(ACP_ERROR_CODES.SESSION_CREATE_FAILED, 'ACP session/new returned no sessionId')
    }
    return result
  }

  async resumeSession(options = {}) {
    if (!this.ready) throw acpError(ACP_ERROR_CODES.CONNECTION_CLOSED, 'ACP connection is not ready')
    const sessionId = options.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw acpError(ACP_ERROR_CODES.SESSION_RESUME_FAILED, 'ACP resume requires a sessionId')
    }
    const cwd = typeof options.cwd === 'string' && options.cwd.length > 0 ? options.cwd : this.cwd ?? process.cwd()
    const mcpServers = Array.isArray(options.mcpServers) ? options.mcpServers : []
    if (this.supportsSessionResume()) {
      const result = await this.request('session/resume', {
        sessionId,
        cwd,
        ...(mcpServers.length === 0 ? {} : { mcpServers }),
      }, {
        timeoutMs: options.timeoutMs ?? this.timeouts.requestMs,
        signal: options.signal,
      })
      return { sessionId, ...(isPlainObject(result) ? result : {}), method: 'session/resume' }
    }
    if (this.supportsLoadSession()) {
      const result = await this.request('session/load', { sessionId, cwd, mcpServers }, {
        timeoutMs: options.timeoutMs ?? this.timeouts.requestMs,
        signal: options.signal,
      })
      return { sessionId, ...(isPlainObject(result) ? result : {}), method: 'session/load' }
    }
    throw acpError(
      ACP_ERROR_CODES.SESSION_RESUME_FAILED,
      'ACP Agent does not advertise session/resume or session/load',
    )
  }

  async closeSession(sessionId, options = {}) {
    if (!this.ready) return { closed: false, reason: 'connection-not-ready' }
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw acpError(ACP_ERROR_CODES.SESSION_CLOSE_FAILED, 'ACP close requires a sessionId')
    }
    if (!this.supportsSessionClose()) return { closed: false, reason: 'unsupported' }
    await this.request('session/close', { sessionId }, {
      timeoutMs: options.timeoutMs ?? this.timeouts.requestMs,
      signal: options.signal,
    })
    this.sessions.delete(sessionId)
    return { closed: true }
  }

  async prompt(sessionId, prompt, options = {}) {
    if (!this.ready) throw acpError(ACP_ERROR_CODES.CONNECTION_CLOSED, 'ACP connection is not ready')
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw acpError(ACP_ERROR_CODES.EXECUTION_FAILED, 'ACP prompt requires a sessionId')
    }
    if (!Array.isArray(prompt) || prompt.length === 0) {
      throw acpError(ACP_ERROR_CODES.INPUT_INVALID, 'ACP prompt requires at least one content block')
    }
    const timeoutMs = options.timeoutMs ?? this.timeouts.executionMs
    return this.request('session/prompt', { sessionId, prompt }, {
      timeoutMs: timeoutMs > 0 ? timeoutMs : undefined,
      signal: options.signal,
    })
  }

  cancel(sessionId) {
    if (!this.ready) return false
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false
    try {
      this._write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
      return true
    } catch {
      return false
    }
  }

  registerSession(sessionId, handlers = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TypeError('registerSession requires a sessionId')
    }
    const entry = {
      onUpdate: typeof handlers.onUpdate === 'function' ? handlers.onUpdate : undefined,
      onPermission: typeof handlers.onPermission === 'function' ? handlers.onPermission : undefined,
      onQuestion: typeof handlers.onQuestion === 'function' ? handlers.onQuestion : undefined,
      onClientRequest: typeof handlers.onClientRequest === 'function' ? handlers.onClientRequest : undefined,
      onNotification: typeof handlers.onNotification === 'function' ? handlers.onNotification : undefined,
    }
    this.sessions.set(sessionId, entry)
    return () => {
      if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId)
    }
  }

  unregisterSession(sessionId) {
    this.sessions.delete(sessionId)
  }

  _onStdout(chunk) {
    this.stdoutBuffer += String(chunk)
    if (this.stdoutBuffer.length > MAX_LINE_BYTES * 4) {
      this._setStderr('ACP stdout buffer exceeded the configured limit\n')
      this.stdoutBuffer = ''
      return
    }
    const lines = this.stdoutBuffer.split('\n')
    this.stdoutBuffer = lines.pop() ?? ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      let message
      try {
        message = JSON.parse(trimmed)
      } catch {
        this._setStderr('ACP stdout contained non-JSON data\n')
        continue
      }
      this._dispatch(message)
    }
  }

  _dispatch(message) {
    if (!isPlainObject(message)) return
    if (message.method !== undefined) {
      if (message.id !== undefined) {
        void this._handleAgentRequest(message)
      } else {
        this._handleNotification(message)
      }
      return
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id)
      if (pending === undefined) return
      this.pending.delete(message.id)
      if (pending.timer !== undefined) clearTimeout(pending.timer)
      if (pending.onSettled !== undefined) pending.onSettled()
      if (message.error !== undefined) {
        pending.reject(acpError(
          ACP_ERROR_CODES.REQUEST_FAILED,
          describeRpcError(message.error),
          { details: { method: pending.method, rpcError: message.error } },
        ))
      } else {
        pending.resolve(message.result)
      }
    }
  }

  _handleNotification(message) {
    if (message.method === 'session/update') {
      const params = isPlainObject(message.params) ? message.params : {}
      const sessionId = params.sessionId
      const handler = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined
      try { handler?.onUpdate?.(params) } catch (error) { this._setStderr('ACP update handler failed: ' + String(error?.message ?? error) + '\n') }
      return
    }
    const params = isPlainObject(message.params) ? message.params : {}
    const handler = typeof params.sessionId === 'string' ? this.sessions.get(params.sessionId) : undefined
    try { handler?.onNotification?.(message) } catch { /* contained */ }
  }

  async _handleAgentRequest(message) {
    const id = message.id
    const method = message.method
    const params = isPlainObject(message.params) ? message.params : {}
    try {
      if (method === 'session/request_permission') {
        const sessionId = params.sessionId
        const handler = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined
        if (handler?.onPermission === undefined) {
          this.respond(id, { outcome: { outcome: 'cancelled' } })
          return
        }
        const outcome = await handler.onPermission(params)
        this.respond(id, { outcome: normalizePermissionOutcome(outcome) })
        return
      }
      if (method === 'elicitation/create') {
        const sessionId = params.sessionId
        const handler = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined
        if (handler?.onQuestion === undefined) {
          this.respond(id, { action: 'decline' })
          return
        }
        const response = await handler.onQuestion(params)
        this.respond(id, response !== null && typeof response === 'object' ? response : { action: 'decline' })
        return
      }
      if (method === 'fs/read_text_file' || method === 'fs/write_text_file' || method.startsWith('terminal/')) {
        const sessionId = params.sessionId
        const handler = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined
        if (handler?.onClientRequest === undefined) {
          this.respondError(id, -32601, `ACP client does not support ${String(method)}`)
          return
        }
        const result = await handler.onClientRequest(method, params)
        this.respond(id, result ?? {})
        return
      }
      this.respondError(id, -32601, `ACP client does not support ${String(method)}`)
    } catch (error) {
      this.respondError(id, -32603, String(error?.message ?? 'ACP client request failed'))
    }
  }

  respond(id, result) {
    if (this.child === undefined || this.child.stdin.destroyed) return
    try { this._write({ jsonrpc: '2.0', id, result }) } catch { /* process may have exited */ }
  }

  respondError(id, code, message, data) {
    if (this.child === undefined || this.child.stdin.destroyed) return
    try {
      this._write({
        jsonrpc: '2.0',
        id,
        error: { code, message, ...(data === undefined ? {} : { data }) },
      })
    } catch { /* process may have exited */ }
  }

  _write(message) {
    if (this.child === undefined) throw new Error('ACP process is not running')
    if (this.child.stdin.destroyed) throw new Error('ACP process stdin is closed')
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }

  notify(method, params) {
    this._write({ jsonrpc: '2.0', method, params })
  }

  request(method, params, options = {}) {
    if (this.child === undefined || this.child.stdin.destroyed) {
      return Promise.reject(acpError(ACP_ERROR_CODES.CONNECTION_CLOSED, `ACP request "${method}" cannot be sent: connection closed`))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const pending = { id, method, resolve, reject, timer: undefined, onSettled: undefined }
      const signal = options.signal
      const onAbort = () => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        if (pending.timer !== undefined) clearTimeout(pending.timer)
        pending.onSettled?.()
        reject(acpError(ACP_ERROR_CODES.REQUEST_FAILED, `ACP request "${method}" was cancelled`, { details: { method, cancelled: true } }))
      }
      if (signal !== undefined) {
        if (signal.aborted) {
          reject(acpError(ACP_ERROR_CODES.REQUEST_FAILED, `ACP request "${method}" was cancelled`, { details: { method, cancelled: true } }))
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        pending.onSettled = () => signal.removeEventListener('abort', onAbort)
      }
      const timeoutMs = options.timeoutMs
      if (typeof timeoutMs === 'number' && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (!this.pending.has(id)) return
          this.pending.delete(id)
          pending.onSettled?.()
          reject(acpError(ACP_ERROR_CODES.REQUEST_TIMEOUT, `ACP request "${method}" timed out after ${timeoutMs}ms`, {
            details: { method, timeoutMs },
          }))
        }, timeoutMs)
        pending.timer.unref?.()
      }
      this.pending.set(id, pending)
      try {
        this._write({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        this.pending.delete(id)
        if (pending.timer !== undefined) clearTimeout(pending.timer)
        pending.onSettled?.()
        reject(acpError(ACP_ERROR_CODES.CONNECTION_CLOSED, `ACP request "${method}" could not be sent: ${String(error?.message ?? error)}`, { cause: error }))
      }
    })
  }

  _onExit(code, signal) {
    const wasReady = this.state === 'ready' || this.state === 'negotiating'
    this.state = 'closed'
    const error = acpError(
      ACP_ERROR_CODES.CONNECTION_CLOSED,
      `ACP Agent process exited (code=${String(code)}, signal=${String(signal)})`,
      { details: { code, signal, stderr: this.stderr.slice(-2000) } },
    )
    this.lastError = error
    for (const pending of this.pending.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer)
      pending.onSettled?.()
      pending.reject(error)
    }
    this.pending.clear()
    this.sessions.clear()
    try { this.onExit?.({ code, signal, wasReady, error }) } catch { /* contained */ }
    this._exitResolve?.({ code, signal })
  }

  async dispose() {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposePromise = this._disposeOnce()
    return this.disposePromise
  }

  async _disposeOnce() {
    if (this.disposed) return
    this.disposed = true
    const child = this.child
    if (child !== undefined && this.state !== 'closed') {
      this.state = 'closing'
      try { child.stdin.end() } catch { /* ignore */ }
      try { child.kill() } catch { /* ignore */ }
      await Promise.race([
        this.exitPromise,
        new Promise((resolve) => { const timer = setTimeout(resolve, 1500); timer.unref?.() }),
      ])
    }
    this.state = 'closed'
    this.child = undefined
    for (const pending of this.pending.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer)
      pending.onSettled?.()
      pending.reject(acpError(ACP_ERROR_CODES.DISPOSED, 'ACP connection was disposed'))
    }
    this.pending.clear()
    this.sessions.clear()
  }
}

export function normalizePermissionOutcome(value) {
  if (isPlainObject(value) && value.outcome !== undefined) {
    const outcome = value.outcome
    if (outcome === 'cancelled') return { outcome: 'cancelled' }
    if (outcome === 'selected' && typeof value.optionId === 'string' && value.optionId.length > 0) {
      return { outcome: 'selected', optionId: value.optionId }
    }
  }
  if (typeof value === 'string' && value.length > 0) {
    return { outcome: 'selected', optionId: value }
  }
  return { outcome: 'cancelled' }
}
