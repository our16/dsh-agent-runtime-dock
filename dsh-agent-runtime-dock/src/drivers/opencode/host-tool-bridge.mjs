/**
 * M3-B2.3.2 Host Tool Bridge · Discovery and lifecycle only.
 *
 * Owns one per-Runtime loopback MCP server, an immutable facade-scoped DSH
 * tool snapshot and generation-bound MCP sessions. tools/change refreshes are
 * deferred and only executed at a safe boundary (no active turn, no in-flight
 * tool call): the B2.3.2 probe proved OpenCode disconnect kills an in-flight
 * tools/call without a cancellation notification. tools/call itself is not
 * implemented in this stage (MCP JSON-RPC -32601), so DSH cannot be executed.
 */

import { HostToolMcpServer, createHostToolBearerToken } from './host-tool-mcp-server.mjs'
import { createHostToolSnapshot, snapshotSummary } from './host-tool-snapshot.mjs'
import { openCodeError } from './errors.mjs'

const DEFAULTS = Object.freeze({
  connectTimeoutMs: 15_000,
  reconnectTimeoutMs: 10_000,
  changeDebounceMs: 30,
  pollIntervalMs: 50,
  waitRetries: 3,
  retryDelayMs: 100,
  serverName: 'dsh',
})

export class HostToolBridge {
  constructor(options = {}) {
    if (options.context?.tools === undefined || typeof options.context.tools.getAll !== 'function') {
      throw new TypeError('HostToolBridge requires context.tools.getAll(facade)')
    }
    if (options.facade === undefined) throw new TypeError('HostToolBridge requires the exact Agent facade scope key')
    if (options.client === undefined) throw new TypeError('HostToolBridge requires an OpenCode API client')
    this.context = options.context
    this.facade = options.facade
    this.client = options.client
    this.adapter = options.adapter
    this.dshSessionId = options.dshSessionId
    this.nativeSessionId = options.nativeSessionId
    this.serverName = options.serverName ?? DEFAULTS.serverName
    this.isTurnActive = options.isTurnActive ?? (() => false)
    this.now = options.now ?? (() => Date.now())
    this.options = {
      connectTimeoutMs: options.connectTimeoutMs ?? DEFAULTS.connectTimeoutMs,
      reconnectTimeoutMs: options.reconnectTimeoutMs ?? DEFAULTS.reconnectTimeoutMs,
      changeDebounceMs: options.changeDebounceMs ?? DEFAULTS.changeDebounceMs,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULTS.pollIntervalMs,
      waitRetries: options.waitRetries ?? DEFAULTS.waitRetries,
      retryDelayMs: options.retryDelayMs ?? DEFAULTS.retryDelayMs,
    }
    this._lifetime = new AbortController()
    this._closed = false
    this._started = false
    this._subscribed = false
    this._startPromise = undefined
    this._disposePromise = undefined
    this._putAttempted = false
    this._debounceTimer = undefined
    this._refreshPromise = undefined
    this.state = 'created'
    this.activeSnapshot = undefined
    this.generation = 0
    this.dirty = false
    this.lastError = undefined
    this.lastDisconnectError = undefined
    this.lastRefresh = undefined
    this.stats = {
      refreshAttempts: 0, reconnects: 0, noopRefreshes: 0, failures: 0,
      snapshotVersions: 0, disconnectErrors: 0, putFallbacks: 0, fallbackRecoveries: 0,
      startedAt: undefined, lastRefreshAt: undefined,
    }
    this._connection = { state: 'idle', needsReconnect: false, lastError: undefined }
    this._onToolsChange = () => { this._markDirty() }
    this.mcp = new HostToolMcpServer({
      bearerToken: options.bearerToken ?? createHostToolBearerToken(),
      getCatalog: () => ({ snapshot: this.activeSnapshot, generation: this.generation }),
      ...(options.onToolCall === undefined ? {} : { onToolCall: options.onToolCall }),
    })
  }

  _subscribe() {
    if (this._subscribed) return
    if (typeof this.context.on !== 'function') throw new TypeError('HostToolBridge requires context.on(tools/change)')
    this.context.on('tools/change', this._onToolsChange)
    this._subscribed = true
  }

  _unsubscribe() {
    if (!this._subscribed) return
    this._subscribed = false
    try { this.context.off?.('tools/change', this._onToolsChange) } catch { /* contained */ }
  }

  start() {
    if (this._startPromise === undefined) this._startPromise = this._startOnce()
    return this._startPromise
  }

  async _startOnce() {
    if (this._closed) throw openCodeError('OPENCODE_DISPOSED', 'Host tool bridge is disposed')
    this.state = 'starting'
    try {
      this._subscribe()
      await this.mcp.start()
      const definitions = this.context.tools.getAll(this.facade)
      this.activeSnapshot = createHostToolSnapshot(definitions, { version: 1, serverName: this.serverName, now: this.now() })
      this.generation = 1
      this.stats.snapshotVersions = 1
      this._putAttempted = true
      await this._putMcpConfig()
      await this._waitForConnected(this.options.connectTimeoutMs)
      this.state = 'ready'
      this._started = true
      this.stats.startedAt = this.now()
      this._connection = { state: 'connected', needsReconnect: false, lastError: undefined }
      if (this.dirty) this._scheduleDebounce()
      return this.snapshot()
    } catch (error) {
      this.state = 'failed'
      this._fail('start', error)
      try { if (this._putAttempted) await this.client.deleteMcpServer(this.serverName, { signal: AbortSignal.timeout(2000) }) } catch { /* best effort */ }
      try { await this.mcp.dispose() } catch { /* best effort */ }
      this._unsubscribe()
      this._lifetime.abort()
      throw openCodeError('OPENCODE_HOST_TOOL_BRIDGE_FAILED', 'Host tool MCP server failed to start: ' + this._safeMessage(error), { cause: error })
    }
  }

  _markDirty() {
    if (this._closed) return
    this.dirty = true
    if (this._started) this._scheduleDebounce()
  }

  _scheduleDebounce() {
    if (this._closed || !this._started || this._debounceTimer !== undefined) return
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = undefined
      void this._requestRefresh('tools/change')
    }, this.options.changeDebounceMs)
    this._debounceTimer.unref?.()
  }

  _flushDebounce() {
    if (this._debounceTimer === undefined) return
    clearTimeout(this._debounceTimer)
    this._debounceTimer = undefined
  }

  _isBusy() {
    let turnActive = true
    try { turnActive = this.isTurnActive() === true } catch { turnActive = true }
    return turnActive || this.mcp.inFlightCalls > 0
  }

  _requestRefresh(reason) {
    if (this._closed || !this._started) return Promise.resolve(false)
    if (this._refreshPromise !== undefined) return this._refreshPromise
    if (this._isBusy()) return Promise.resolve(false)
    let run
    run = this._drainRefresh(reason).finally(() => { if (this._refreshPromise === run) this._refreshPromise = undefined })
    this._refreshPromise = run
    return run
  }

  async _drainRefresh(reason) {
    while (!this._closed && this.dirty && !this._isBusy()) {
      this.dirty = false
      let ok = false
      try { ok = await this._refreshOnce(reason) } catch (error) { this._fail('refresh', error); this.dirty = true; ok = false }
      if (!ok) break
    }
    return !this.dirty && this.state === 'ready'
  }

  async _refreshOnce(reason) {
    let definitions
    try { definitions = this.context.tools.getAll(this.facade) } catch (error) { this.dirty = true; this._fail('snapshot', error); return false }
    let preview
    try { preview = createHostToolSnapshot(definitions, { version: this.activeSnapshot?.version ?? 1, serverName: this.serverName, now: this.now() }) }
    catch (error) { this.dirty = true; this._fail('snapshot', error); return false }
    const changed = this.activeSnapshot === undefined || preview.digest !== this.activeSnapshot.digest
    const needsReconnect = changed || this._connection.needsReconnect || this.state === 'degraded'
    if (!needsReconnect) {
      this.stats.noopRefreshes += 1
      this.lastRefresh = { at: this.now(), outcome: 'noop', reason }
      this.dirty = false
      return true
    }
    const next = changed ? { ...preview, version: (this.activeSnapshot?.version ?? 0) + 1, loadedAt: this.now() } : this.activeSnapshot
    return this._reconnect(next, { changed, reason })
  }

  async _reconnect(next, { changed, reason }) {
    this.state = 'refreshing'
    this.stats.refreshAttempts += 1
    this.lastDisconnectError = undefined
    let disconnectFailed = false
    try { await this.client.disconnectMcpServer(this.serverName, { signal: this._lifetime.signal }) }
    catch (error) {
      if (this._closed) return false
      disconnectFailed = true
      this.stats.disconnectErrors += 1
      this.lastDisconnectError = this._safeError(error)
    }
    if (this._closed) return false
    if (changed) {
      this.activeSnapshot = next
      this.stats.snapshotVersions += 1
    }
    this.generation += 1
    this._connection = { state: 'reconnecting', needsReconnect: true, lastError: undefined }
    let connectError
    try {
      if (disconnectFailed) {
        // An already-connected server would make a plain connect a no-op. Force
        // a replacement connection so the new snapshot cannot be pinned to the old session.
        throw openCodeError('OPENCODE_HOST_TOOL_BRIDGE_FAILED', 'MCP disconnect failed; replacing server configuration to force a new connection')
      }
      await this.client.connectMcpServer(this.serverName, { signal: this._lifetime.signal })
      await this._waitForConnected(this.options.reconnectTimeoutMs)
    } catch (error) {
      connectError = error
      if (this._closed) return false
      try {
        this.stats.putFallbacks += 1
        await this._putMcpConfig()
        await this._waitForConnected(this.options.reconnectTimeoutMs)
        this.stats.fallbackRecoveries += 1
      } catch (fallbackError) {
        if (this._closed) return false
        this.state = 'degraded'
        this._connection = { state: 'degraded', needsReconnect: true, lastError: this._safeError(fallbackError) }
        this.dirty = true
        this._fail('reconnect', fallbackError, { primaryError: this._safeError(connectError) })
        return false
      }
    }
    this.state = 'ready'
    this._connection = { state: 'connected', needsReconnect: false, lastError: undefined }
    this.stats.reconnects += 1
    this.stats.lastRefreshAt = this.now()
    this.lastError = undefined
    this.lastRefresh = { at: this.now(), outcome: changed ? 'reconnected' : 'reconnected-same-snapshot', reason, snapshotVersion: this.activeSnapshot.version, generation: this.generation }
    return true
  }

  _putMcpConfig() {
    return this.client.setMcpServer(this.serverName, {
      type: 'remote',
      url: this.mcp.url,
      headers: { Authorization: 'Bearer ' + this.mcp.bearerToken },
      // v1 exposes raw DSH toolNames directly (`dsh_<rawName>` after OpenCode's
      // MCP namespace prefix). Code Mode's `execute` catalog hides individual
      // MCP tools and produces executed:false repair text for direct calls.
      codemode: false,
    }, { signal: this._lifetime.signal })
  }

  async _waitForConnected(timeoutMs) {
    const deadline = Date.now() + timeoutMs
    let lastStatus = 'missing'
    let lastError
    for (;;) {
      if (this._closed) throw openCodeError('OPENCODE_DISPOSED', 'Host tool bridge is disposed')
      let res
      try { res = await this.client.listMcpServers({ signal: this._lifetime.signal }) } catch (error) { lastError = error }
      if (res !== undefined) {
        const list = Array.isArray(res.json?.data) ? res.json.data : Array.isArray(res.json) ? res.json : []
        const entry = list.find((item) => item?.name === this.serverName)
        lastStatus = entry?.status?.status ?? entry?.status ?? 'missing'
        if (lastStatus === 'connected') return
        if (entry?.status?.error !== undefined) lastError = entry.status.error
      }
      if (Date.now() >= deadline) break
      await this._sleep(this.options.pollIntervalMs)
    }
    throw openCodeError('OPENCODE_HOST_TOOL_BRIDGE_FAILED', 'OpenCode MCP server "' + this.serverName + '" did not become connected (last status: ' + String(lastStatus) + ')', { cause: lastError, details: { status: lastStatus } })
  }

  _sleep(ms) {
    if (this._closed) return Promise.resolve()
    return new Promise((resolve) => {
      let settled = false
      const done = () => { if (settled) return; settled = true; clearTimeout(timer); this._lifetime.signal.removeEventListener('abort', done); resolve() }
      const timer = setTimeout(done, ms)
      timer.unref?.()
      this._lifetime.signal.addEventListener('abort', done, { once: true })
    })
  }

  /** Called by the driver before beginning a new turn; flushes deferred discovery. */
  async waitForReady() {
    if (this._closed || !this._started) return false
    this._flushDebounce()
    for (let attempt = 0; attempt <= this.options.waitRetries; attempt += 1) {
      if (this._closed) return false
      if (!this.dirty && this._refreshPromise === undefined && this.state === 'ready') return true
      if (this.dirty && !this._isBusy()) await this._requestRefresh('waitForReady')
      else if (this._refreshPromise !== undefined) await this._refreshPromise
      if (!this.dirty && this.state === 'ready') return true
      if (this._isBusy()) return false
      await this._sleep(this.options.retryDelayMs)
    }
    return !this.dirty && this.state === 'ready'
  }

  /** Called after activeTurnId is cleared; flushes a change that was deferred during the turn. */
  async onTurnEnded() {
    if (this._closed || !this._started) return false
    this._flushDebounce()
    if (!this.dirty) return this.state === 'ready'
    if (this._isBusy()) return false
    await this._requestRefresh('turn-ended')
    return !this.dirty && this.state === 'ready'
  }

  _safeMessage(error) {
    return this._redact(String(error?.message ?? error)).slice(0, 1000)
  }

  _redact(text) {
    let out = String(text ?? '')
    const token = this.mcp?.bearerToken
    if (typeof token === 'string' && token.length >= 8) out = out.split(token).join('[REDACTED]')
    out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/g, 'Bearer [REDACTED]')
    return out
  }

  _safeError(error) {
    if (error === undefined) return undefined
    return { code: error?.code, message: this._safeMessage(error) }
  }

  _fail(stage, error, extra = {}) {
    const safe = { at: Date.now(), stage, ...(this._safeError(error) ?? { message: String(error) }), ...extra }
    this.stats.failures += 1
    this.lastError = safe
    this._emitRaw('host-tool.bridge-failed', safe)
  }

  _emitRaw(nativeType, raw) {
    if (this._closed || typeof this.adapter?.emitCanonical !== 'function') return
    try {
      this.adapter.emitCanonical('driver.raw', {
        nativeType,
        native: { runtime: 'opencode', type: nativeType, raw: { ...raw } },
      })
    } catch { /* diagnostics must never break discovery */ }
  }

  snapshot() {
    const snap = this.activeSnapshot
    return {
      state: this.state,
      serverName: this.serverName,
      endpoint: this.mcp.url,
      host: this.mcp.host,
      port: this.mcp.port,
      snapshot: snap === undefined ? null : snapshotSummary(snap),
      generation: this.generation,
      inFlightCalls: this.mcp.inFlightCalls,
      pendingRefresh: this.dirty,
      connection: {
        state: this._connection.state,
        needsReconnect: this._connection.needsReconnect,
        lastError: this._connection.lastError === undefined ? undefined : { ...this._connection.lastError },
      },
      mcp: this.mcp.snapshot(),
      stats: { ...this.stats },
      lastRefresh: this.lastRefresh === undefined ? undefined : { ...this.lastRefresh },
      lastError: this.lastError === undefined ? undefined : { ...this.lastError },
      lastDisconnectError: this.lastDisconnectError === undefined ? undefined : { ...this.lastDisconnectError },
    }
  }

  dispose() {
    if (this._disposePromise === undefined) this._disposePromise = this._disposeOnce()
    return this._disposePromise
  }

  async _disposeOnce() {
    this._closed = true
    this._flushDebounce()
    this._unsubscribe()
    this._lifetime.abort()
    if (this._refreshPromise !== undefined) await this._refreshPromise.catch(() => {})
    if (this._putAttempted) {
      try { await this.client.deleteMcpServer(this.serverName, { signal: AbortSignal.timeout(2000) }) } catch { /* best effort */ }
    }
    try { await this.mcp.dispose() } catch { /* best effort */ }
    this._connection = { ...this._connection, state: 'disposed', needsReconnect: false }
    this.state = 'disposed'
    this.dirty = false
  }
}
