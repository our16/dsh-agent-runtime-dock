/**
 * OpenCode SDK runtime adapter (`@opencode/sdk` 2.6.7 embedded host).
 *
 * The SDK executes the OpenCode server router in-process, so no HTTP listener,
 * password, child process or SSE socket is owned by the Driver. This module
 * adapts the generated SDK client to the small response-shaped surface used by
 * the existing OpenCode bridges and maps the SDK event iterator to the
 * existing event-stream lifecycle.
 */

import { openCodeError } from './errors.mjs'

export const OPENCODE_SDK_VERSION = '2.6.7'

let sdkModulePromise

/** Load the embedded SDK lazily so non-OpenCode users do not pay import cost. */
export async function loadOpenCodeSdk() {
  if (sdkModulePromise === undefined) {
    const pending = import('@opencode/sdk').then((module) => {
      if (typeof module?.OpenCode?.create !== 'function') {
        throw openCodeError('OPENCODE_START_FAILED', 'Installed @opencode/sdk does not expose OpenCode.create()')
      }
      return module.OpenCode
    })
    sdkModulePromise = pending
    // A failed import (or prewarm) must not poison the cache: the next real
    // OpenCode use retries instead of replaying the old rejection forever.
    pending.catch(() => {
      if (sdkModulePromise === pending) sdkModulePromise = undefined
    })
  }
  return sdkModulePromise
}

function sanitizeMessage(text, secrets = []) {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) out = out.split(secret).join('[REDACTED]')
  }
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
  return out.slice(0, 2000)
}

function statusOfError(error) {
  for (const candidate of [error, error?.cause, error?.response, error?.error]) {
    if (candidate === null || typeof candidate !== 'object') continue
    const status = candidate.status ?? candidate.statusCode
    if (Number.isInteger(status)) return status
    const tag = candidate._tag ?? candidate.tag ?? candidate.name
    if (typeof tag === 'string' && /NotFound/i.test(tag)) return 404
  }
  return undefined
}

function sanitizedCause(error, secrets) {
  const cause = new Error(sanitizeMessage(error?.message ?? error, secrets))
  cause.name = typeof error?.name === 'string' ? error.name : 'Error'
  return cause
}

function normalizeApiError(error, path, secrets = []) {
  if (error?.code?.startsWith?.('OPENCODE_')) return error
  const status = statusOfError(error)
  if (status === 401 || status === 403) {
    return openCodeError('OPENCODE_AUTH_FAILED', `OpenCode SDK request ${path} was rejected`, {
      cause: sanitizedCause(error, secrets),
      details: { status, path },
    })
  }
  return openCodeError(
    'OPENCODE_API_ERROR',
    `OpenCode SDK request ${path} failed: ${sanitizeMessage(error?.message ?? error, secrets)}`,
    { cause: sanitizedCause(error, secrets), details: { ...(status === undefined ? {} : { status }), path } },
  )
}

function success(status, body) {
  return { status, text: body === undefined ? '' : JSON.stringify(body), json: body, headers: new Headers() }
}

function booleanResume(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return Boolean(value)
}

/**
 * Response-shaped adapter over an embedded OpenCode SDK client. Keeps the
 * existing bridges (approval/question/host-tool) on their established call
 * signatures while all transport goes through the official SDK.
 */
export class OpenCodeSdkClient {
  constructor(options) {
    if (options?.sdk === null || typeof options?.sdk !== 'object') throw new TypeError('sdk is required')
    this.sdk = options.sdk
    this.cwd = options.cwd
    this.version = options.version ?? OPENCODE_SDK_VERSION
    this.secrets = Array.isArray(options.secrets) ? options.secrets : []
    this.closed = false
  }

  _assertOpen() {
    if (this.closed) throw openCodeError('OPENCODE_DISPOSED', 'OpenCode SDK client is closed')
  }

  async _call(path, operation) {
    this._assertOpen()
    try {
      return await operation()
    } catch (error) {
      throw normalizeApiError(error, path, this.secrets)
    }
  }

  getInfo() {
    return Promise.resolve(success(200, { version: this.version }))
  }

  createSession(body = {}) {
    return this._call('session.create', async () => {
      const input = {
        ...body,
        location: body.location ?? { directory: this.cwd },
      }
      const result = await this.sdk.sessions.create(input)
      return success(200, { data: result })
    })
  }

  getSession(sessionID) {
    return this._call('session.get', async () => {
      const result = await this.sdk.sessions.get({ sessionID })
      return success(200, { data: result })
    })
  }

  updateSession(sessionID, body = {}, options = {}) {
    return this._call('session.update', async () => {
      await this.sdk.sessions.update(
        { sessionID, ...body },
        options.signal === undefined ? undefined : { signal: options.signal },
      )
      return success(204, undefined)
    })
  }

  prompt(sessionID, body = {}, options = {}) {
    return this._call('session.prompt', async () => {
      const input = {
        sessionID,
        text: body.text ?? '',
        ...(body.id === undefined ? {} : { id: body.id }),
        ...(body.files === undefined ? {} : { files: body.files }),
        ...(body.delivery === undefined ? {} : { delivery: body.delivery }),
        ...(body.resume === undefined ? {} : { resume: booleanResume(body.resume) }),
        ...(body.metadata === undefined ? {} : { metadata: body.metadata }),
      }
      const result = await this.sdk.sessions.prompt(input, options.signal === undefined ? undefined : { signal: options.signal })
      return success(200, { data: result })
    })
  }

  switchModel(sessionID, model) {
    return this._call('session.switchModel', async () => {
      await this.sdk.sessions.switchModel({ sessionID, model })
      return success(204, undefined)
    })
  }

  interrupt(sessionID, options = {}) {
    return this._call('session.interrupt', async () => {
      const input = {
        sessionID,
        ...(options.resume === undefined ? {} : { resume: booleanResume(options.resume) }),
      }
      const result = await this.sdk.sessions.interrupt(input, options.signal === undefined ? undefined : { signal: options.signal })
      return success(200, result ?? { interrupted: false })
    })
  }

  updateInbox(sessionID, inboxID, delivery, options = {}) {
    return this._call('session.inbox.update', async () => {
      await this.sdk.sessions.inbox.update({ sessionID, inboxID, delivery }, options.signal === undefined ? undefined : { signal: options.signal })
      return success(204, undefined)
    })
  }

  cancelInbox(sessionID, inboxID, options = {}) {
    return this._call('session.inbox.cancel', async () => {
      await this.sdk.sessions.inbox.cancel({ sessionID, inboxID }, options.signal === undefined ? undefined : { signal: options.signal })
      return success(204, undefined)
    })
  }

  replyPermission(sessionID, requestID, decision, message) {
    return this._call('permission.reply', async () => {
      await this.sdk.permission.reply({
        sessionID,
        requestID,
        decision,
        ...(message === undefined ? {} : { message }),
      })
      return success(204, undefined)
    })
  }

  replyForm(sessionID, formID, answer, options = {}) {
    return this._call('session.form.reply', async () => {
      await this.sdk.sessions.form.reply({ sessionID, formID, answer }, options.signal === undefined ? undefined : { signal: options.signal })
      return success(204, undefined)
    })
  }

  cancelForm(sessionID, formID, message, options = {}) {
    return this._call('session.form.cancel', async () => {
      await this.sdk.sessions.form.cancel(
        { sessionID, formID, ...(message === undefined ? {} : { message }) },
        options.signal === undefined ? undefined : { signal: options.signal },
      )
      return success(204, undefined)
    })
  }

  listForms(sessionID, options = {}) {
    return this._call('session.form.list', async () => {
      const result = await this.sdk.sessions.form.list({ sessionID }, options.signal === undefined ? undefined : { signal: options.signal })
      return success(200, { data: result ?? [] })
    })
  }

  listMessages(sessionID) {
    return this._call('message.list', async () => {
      const result = await this.sdk.message.list({ sessionID })
      return success(200, { data: result?.data ?? result ?? [] })
    })
  }

  activeSessions() {
    return this._call('session.active', async () => {
      const result = await this.sdk.sessions.active()
      return success(200, { data: result ?? {} })
    })
  }

  _mcp() {
    const mcp = this.sdk.mcp ?? this.sdk.experimental?.mcp
    if (mcp === undefined) throw openCodeError('OPENCODE_API_ERROR', 'OpenCode SDK does not expose MCP client methods')
    return mcp
  }

  setMcpServer(name, config, options = {}) {
    return this._call('mcp.add', async () => {
      const mcp = this._mcp()
      await mcp.add({ server: name, config, location: { directory: this.cwd } }, options.signal === undefined ? undefined : { signal: options.signal })
      return success(204, undefined)
    })
  }

  listMcpServers(options = {}) {
    return this._call('mcp.list', async () => {
      const mcp = this._mcp()
      const result = await mcp.list(
        { location: { directory: this.cwd } },
        options.signal === undefined ? undefined : { signal: options.signal },
      )
      return success(200, result ?? { data: [] })
    })
  }

  connectMcpServer(name, options = {}) {
    return this._call('mcp.connect', async () => {
      const mcp = this._mcp()
      await mcp.connect({ server: name, location: { directory: this.cwd } }, options.signal === undefined ? undefined : { signal: options.signal })
      return success(204, undefined)
    })
  }

  disconnectMcpServer(name, options = {}) {
    return this._call('mcp.disconnect', async () => {
      const mcp = this._mcp()
      await mcp.disconnect({ server: name, location: { directory: this.cwd } }, options.signal === undefined ? undefined : { signal: options.signal })
      return success(204, undefined)
    })
  }

  deleteMcpServer(name, options = {}) {
    return this._call('mcp.remove', async () => {
      const mcp = this._mcp()
      await mcp.remove({ server: name, location: { directory: this.cwd } }, options.signal === undefined ? undefined : { signal: options.signal })
      return success(204, undefined)
    })
  }

  close() {
    this.closed = true
  }
}

const MAX_BUFFERED_EVENTS = 4096
const MAX_SEEN_IDS = 8192

/**
 * Event stream over the SDK's in-process `events.subscribe()` async iterator.
 * Preserves the observable lifecycle used by the Driver and bridges.
 */
export class OpenCodeSdkEventStream {
  constructor(options = {}) {
    this.sdk = options.sdk
    this.onEvent = options.onEvent
    this.onStatus = options.onStatus
    this.types = options.types
    this.status = 'idle'
    this.events = []
    this.seenIds = new Set()
    this.controller = new AbortController()
    this.iterator = undefined
    this.pump = undefined
    this.disconnectReason = undefined
  }

  _setStatus(status, reason) {
    if (this.status === status) return
    this.status = status
    try { this.onStatus?.(status, reason) } catch { /* contained */ }
  }

  async start() {
    if (this.status === 'connected' || this.status === 'closing') return this
    if (this.status === 'closed') throw openCodeError('OPENCODE_DISPOSED', 'event stream is closed')
    if (this.sdk?.events?.subscribe === undefined) {
      throw openCodeError('OPENCODE_START_FAILED', 'OpenCode SDK does not expose events.subscribe()')
    }
    const subscribeOptions = {
      signal: this.controller.signal,
      ...(Array.isArray(this.types) && this.types.length > 0 ? { types: this.types } : {}),
    }
    const iterable = this.sdk.events.subscribe(subscribeOptions)
    this.iterator = iterable[Symbol.asyncIterator]()
    this._setStatus('connected')
    this.pump = (async () => {
      try {
        while (true) {
          const next = await this.iterator.next()
          if (next.done) break
          const parsed = next.value
          if (parsed === null || typeof parsed !== 'object' || typeof parsed.type !== 'string') continue
          if (typeof parsed.id === 'string') {
            if (this.seenIds.has(parsed.id)) continue
            this.seenIds.add(parsed.id)
            if (this.seenIds.size > MAX_SEEN_IDS) this.seenIds.delete(this.seenIds.values().next().value)
          }
          const record = {
            type: parsed.type,
            data: parsed.data,
            ...(parsed.id === undefined ? {} : { id: parsed.id }),
            ...(parsed.created === undefined ? {} : { created: parsed.created }),
            ...(parsed.location === undefined ? {} : { location: parsed.location }),
          }
          this.events.push(record)
          if (this.events.length > MAX_BUFFERED_EVENTS) this.events.shift()
          try { await this.onEvent?.(record) } catch { /* observer containment */ }
        }
        if (this.status !== 'closing' && this.status !== 'closed') {
          this.disconnectReason = 'eof'
          this._setStatus('disconnected', 'eof')
        }
      } catch (error) {
        if (this.status !== 'closing' && this.status !== 'closed') {
          this.disconnectReason = error?.message ?? String(error)
          this._setStatus('disconnected', this.disconnectReason)
        }
      }
    })()
    return this
  }

  /** Test/diagnostic hook: mark the stream disconnected as a transport failure would. */
  simulateDisconnect(reason = 'simulated') {
    if (this.status === 'closing' || this.status === 'closed' || this.status === 'disconnected') return
    this.disconnectReason = reason
    try { this.controller.abort() } catch { /* ignore */ }
    this._setStatus('disconnected', reason)
  }

  waitFor(predicate, timeoutMs = 15000, since = 0) {
    const start = Date.now()
    return new Promise((resolve) => {
      const poll = () => {
        const found = this.events.slice(since).find(predicate)
        if (found !== undefined) return resolve(found)
        if (this.status === 'disconnected' || this.status === 'closed' || Date.now() - start >= timeoutMs) return resolve(null)
        const timer = setTimeout(poll, 40)
        timer.unref?.()
      }
      poll()
    })
  }

  async stop() {
    if (this.status === 'closed') return
    this._setStatus('closing')
    try { this.controller.abort() } catch { /* ignore */ }
    try { await this.iterator?.return?.() } catch { /* ignore */ }
    await this.pump?.catch(() => {})
    this.iterator = undefined
    this._setStatus('closed')
  }
}
