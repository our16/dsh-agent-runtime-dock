/**
 * OpenCode v2 HTTP API client (`opencode serve`).
 *
 * The server prints a random password on stdout; HTTP Basic auth uses
 * `opencode:<password>`. The password is held only in memory on this client
 * and never appears in errors, logs, or persisted links.
 */

import { openCodeError } from './errors.mjs'

function sanitizeMessage(text, password) {
  let out = String(text ?? '')
  if (typeof password === 'string' && password.length >= 4) out = out.split(password).join('[REDACTED]')
  return out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
}

export class OpenCodeApiClient {
  /**
   * @param {{ baseUrl: string, password: string, timeoutMs?: number, fetchImpl?: typeof fetch }} options
   */
  constructor(options) {
    if (typeof options?.baseUrl !== 'string' || options.baseUrl.length === 0) throw new TypeError('baseUrl is required')
    if (typeof options?.password !== 'string' || options.password.length === 0) throw new TypeError('password is required')
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.password = options.password
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.fetchImpl = options.fetchImpl ?? fetch
    this.authorization = 'Basic ' + Buffer.from('opencode:' + this.password).toString('base64')
    this.closed = false
  }

  async request(method, path, body, options = {}) {
    if (this.closed) throw openCodeError('OPENCODE_DISPOSED', 'OpenCode API client is closed')
    const signal = options.signal === undefined
      ? AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs)
      : AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs)])
    let response
    try {
      response = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers: {
          authorization: this.authorization,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(options.headers ?? {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      })
    } catch (error) {
      throw openCodeError('OPENCODE_API_ERROR', `OpenCode request ${method} ${path} failed: ${sanitizeMessage(error?.message ?? error, this.password)}`, { cause: error })
    }
    const text = await response.text().catch(() => '')
    if (response.status === 401) {
      throw openCodeError('OPENCODE_AUTH_FAILED', 'OpenCode server rejected authentication', { details: { status: 401, path } })
    }
    if (!response.ok) {
      const parsed = (() => { try { return JSON.parse(text) } catch { return undefined } })()
      throw openCodeError('OPENCODE_API_ERROR', `OpenCode ${method} ${path} returned ${response.status}: ${sanitizeMessage(parsed?.message ?? text.slice(0, 300), this.password)}`, {
        details: { status: response.status, path, tag: parsed?._tag },
      })
    }
    let json
    try { json = text.length > 0 ? JSON.parse(text) : undefined } catch { json = undefined }
    return { status: response.status, text, json, headers: response.headers }
  }

  /** Open an SSE stream; caller owns the response body and cancellation. */
  async openEventStream(options = {}) {
    if (this.closed) throw openCodeError('OPENCODE_DISPOSED', 'OpenCode API client is closed')
    const query = Array.isArray(options.types) && options.types.length > 0 ? '?types=' + encodeURIComponent(options.types.join(',')) : ''
    let response
    try {
      response = await this.fetchImpl(this.baseUrl + '/api/event' + query, {
        method: 'GET',
        headers: { authorization: this.authorization, accept: 'text/event-stream' },
        signal: options.signal,
      })
    } catch (error) {
      throw openCodeError('OPENCODE_SSE_DISCONNECTED', `OpenCode event stream failed: ${sanitizeMessage(error?.message ?? error, this.password)}`, { cause: error })
    }
    if (response.status === 401) throw openCodeError('OPENCODE_AUTH_FAILED', 'OpenCode server rejected event stream authentication')
    if (!response.ok || response.body === null) {
      throw openCodeError('OPENCODE_SSE_DISCONNECTED', `OpenCode event stream returned ${response.status}`)
    }
    return response
  }

  getInfo() { return this.request('GET', '/api/info') }
  /** MCP server management (experimental API) used by HostToolBridge Discovery. */
  setMcpServer(name, config, options = {}) {
    return this.request('PUT', '/api/experimental/mcp/' + encodeURIComponent(name), { config }, options)
  }
  listMcpServers(options = {}) { return this.request('GET', '/api/mcp', undefined, options) }
  connectMcpServer(name, options = {}) {
    return this.request('POST', '/api/experimental/mcp/' + encodeURIComponent(name) + '/connect', undefined, options)
  }
  disconnectMcpServer(name, options = {}) {
    return this.request('POST', '/api/experimental/mcp/' + encodeURIComponent(name) + '/disconnect', undefined, options)
  }
  deleteMcpServer(name, options = {}) {
    return this.request('DELETE', '/api/experimental/mcp/' + encodeURIComponent(name), undefined, options)
  }
  createSession(body) { return this.request('POST', '/api/session', body) }
  getSession(sessionID) { return this.request('GET', '/api/session/' + encodeURIComponent(sessionID)) }
  prompt(sessionID, body) { return this.request('POST', '/api/session/' + encodeURIComponent(sessionID) + '/prompt', body) }
  interrupt(sessionID, options = {}) {
    const query = options.resume === undefined ? '' : '?resume=' + encodeURIComponent(String(options.resume))
    return this.request('POST', '/api/session/' + encodeURIComponent(sessionID) + '/interrupt' + query, undefined, { signal: options.signal })
  }
  updateInbox(sessionID, inboxID, delivery) {
    return this.request('PATCH', '/api/session/' + encodeURIComponent(sessionID) + '/inbox/' + encodeURIComponent(inboxID), { delivery })
  }
  cancelInbox(sessionID, inboxID) {
    return this.request('DELETE', '/api/session/' + encodeURIComponent(sessionID) + '/inbox/' + encodeURIComponent(inboxID))
  }
  replyPermission(sessionID, requestID, decision, message) {
    return this.request('POST', '/api/session/' + encodeURIComponent(sessionID) + '/permission/' + encodeURIComponent(requestID) + '/reply', {
      decision,
      ...(message === undefined ? {} : { message }),
    })
  }
  replyForm(sessionID, formID, answer, options = {}) {
    return this.request('POST', '/api/session/' + encodeURIComponent(sessionID) + '/form/' + encodeURIComponent(formID) + '/reply', { answer }, options)
  }
  cancelForm(sessionID, formID, message, options = {}) {
    const query = message === undefined ? '' : '?message=' + encodeURIComponent(String(message))
    return this.request('DELETE', '/api/session/' + encodeURIComponent(sessionID) + '/form/' + encodeURIComponent(formID) + query, undefined, options)
  }
  listForms(sessionID, options = {}) { return this.request('GET', '/api/session/' + encodeURIComponent(sessionID) + '/form', undefined, options) }
  listMessages(sessionID) { return this.request('GET', '/api/session/' + encodeURIComponent(sessionID) + '/message') }
  activeSessions() { return this.request('GET', '/api/session/active') }
  close() { this.closed = true }
}