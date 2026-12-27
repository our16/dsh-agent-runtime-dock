/**
 * M3-B2.3.2 Discovery + M3-B2.3.3 Execution/Result Host Tool Bridge.
 *
 * Owns one per-Runtime loopback MCP server, an immutable facade-scoped DSH
 * tool snapshot and generation-bound MCP sessions. tools/change refreshes are
 * deferred and only executed at a safe boundary (no active turn, no in-flight
 * tool call): the B2.3.2 probe proved OpenCode disconnect kills an in-flight
 * tools/call without a cancellation notification. Every tools/call executes
 * only through DSH ctx.tools.execute({agent: facade}) — never directly via a
 * ToolDefinition — and maps the final ToolExecutionResult to MCP text content.
 */

import { randomUUID } from 'node:crypto'
import { HostToolMcpServer, createHostToolBearerToken, McpJsonRpcError, MCP_JSONRPC_ERRORS } from './host-tool-mcp-server.mjs'
import { createHostToolSnapshot, snapshotSummary } from './host-tool-snapshot.mjs'
import { HostToolScheduler } from './host-tool-scheduler.mjs'
import { projectHostToolResult } from './host-tool-result.mjs'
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
    this.getTurnId = options.getTurnId ?? (() => null)
    this.maxParallelToolCalls = options.maxParallelToolCalls ?? 1
    if (!Number.isInteger(this.maxParallelToolCalls) || this.maxParallelToolCalls < 1) throw new RangeError('maxParallelToolCalls must be a positive integer')
    this.scheduler = new HostToolScheduler({ maxParallel: this.maxParallelToolCalls })
    this.now = options.now ?? (() => Date.now())
    this.options = {
      connectTimeoutMs: options.connectTimeoutMs ?? DEFAULTS.connectTimeoutMs,
      reconnectTimeoutMs: options.reconnectTimeoutMs ?? DEFAULTS.reconnectTimeoutMs,
      changeDebounceMs: options.changeDebounceMs ?? DEFAULTS.changeDebounceMs,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULTS.pollIntervalMs,
      waitRetries: options.waitRetries ?? DEFAULTS.waitRetries,
      retryDelayMs: options.retryDelayMs ?? DEFAULTS.retryDelayMs,
      disposeDrainTimeoutMs: options.disposeDrainTimeoutMs ?? 15_000,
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
    this._interactions = new Map()
    this._recentInteractions = []
    this._recentInteractionLimit = 50
    this.stats = {
      refreshAttempts: 0, reconnects: 0, noopRefreshes: 0, failures: 0,
      snapshotVersions: 0, disconnectErrors: 0, putFallbacks: 0, fallbackRecoveries: 0,
      toolCallsReceived: 0, toolCallsCompleted: 0, toolCallsErrored: 0, unsupportedContentResults: 0,
      quiescenceTimeouts: 0, startedAt: undefined, lastRefreshAt: undefined,
    }
    this._connection = { state: 'idle', needsReconnect: false, lastError: undefined }
    this._onToolsChange = () => { this._markDirty() }
    this.onToolCall = options.onToolCall ?? ((params, callContext) => this._handleToolCall(params, callContext))
    this.mcp = new HostToolMcpServer({
      bearerToken: options.bearerToken ?? createHostToolBearerToken(),
      getCatalog: () => ({ snapshot: this.activeSnapshot, generation: this.generation }),
      onToolCall: this.onToolCall,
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
      // dispose() may win the race while a deferred start is still connecting;
      // keep the terminal state 'disposed' for diagnostics in that case.
      if (!this._closed) this.state = 'failed'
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
    const startedAt = Date.now()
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
      // The embedded host normally attaches within tens of ms. Poll quickly for
      // the first 250 ms, then fall back to the configured interval so a broken
      // server cannot busy-loop for the whole timeout.
      const interval = Date.now() - startedAt < 250
        ? Math.min(this.options.pollIntervalMs, 10)
        : this.options.pollIntervalMs
      await this._sleep(interval)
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


  /** Abort every in-flight/queued Host Tool call. Idempotent; no reconnect side effects. */
  abortInFlight(reason = 'host tools interrupted') {
    return this.mcp.abortAll(reason)
  }

  /** Wait until every Host Tool handler and scheduler task has settled. */
  async waitForQuiescence(timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (this.mcp.inFlightCalls === 0 && this.scheduler.running === 0 && this.scheduler.queue.length === 0) return true
      if (Date.now() >= deadline) {
        this.stats.quiescenceTimeouts += 1
        this.lastError = { at: Date.now(), stage: 'quiescence', message: 'Host Tool calls did not settle within ' + timeoutMs + 'ms' }
        this._emitRaw('host-tool.quiescence-timeout', this.lastError)
        return false
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  /** Does this model-visible name belong to the current DSH host snapshot? */
  isModelToolName(toolName) {
    if (typeof toolName !== 'string') return false
    return this.activeSnapshot?.tools.some((tool) => tool.modelName === toolName) === true
  }

  _currentTurnId() {
    try { return this.getTurnId() ?? null } catch { return null }
  }

  _invalidParams(message) { return new McpJsonRpcError(MCP_JSONRPC_ERRORS.INVALID_PARAMS, message) }

  _emitHostToolRecord(kind, record) {
    this._emitRaw(kind, { ...record, errorMessage: record.errorMessage === undefined ? undefined : this._safeMessage({ message: record.errorMessage }) })
  }

  _publicInteraction(record) { return { ...record } }

  _finishInteraction(record, extra) {
    Object.assign(record, extra)
    record.completedAt = this.now()
    const safe = { ...record }
    if (typeof safe.errorMessage === 'string') safe.errorMessage = this._redact(safe.errorMessage).slice(0, 1000)
    this._interactions.delete(record.interactionId)
    this._recentInteractions.push(safe)
    if (this._recentInteractions.length > this._recentInteractionLimit) this._recentInteractions.shift()
    this._emitHostToolRecord('host-tool.call.completed', safe)
  }

  /**
   * MCP tools/call handler (B2.3.3). Each request gets independent IDs and
   * executes exactly one DSH ToolBatch via ctx.tools.execute(agent: facade).
   * No FIFO/name pairing is used to connect OpenCode ocCallIds to this call.
   */
  async _handleToolCall(params, callContext = {}) {
    if (this._closed) throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INTERNAL, 'host tool bridge is disposed')
    if (params === null || typeof params !== 'object' || Array.isArray(params)) throw this._invalidParams('tools/call params must be an object')
    const name = params.name
    if (typeof name !== 'string' || name.length === 0) throw this._invalidParams('tools/call name must be a non-empty string')
    const session = callContext.session
    const snapshot = session?.snapshot
    if (snapshot === undefined || session.generation !== this.generation || snapshot !== this.activeSnapshot) {
      throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INVALID_PARAMS, 'stale host tool session; the tool catalog has been refreshed; retry in a new MCP session')
    }
    const definition = snapshot.definitions?.get?.(name)
    if (definition === undefined) throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INVALID_PARAMS, 'unknown or unavailable host tool: ' + name)
    const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments
    if (typeof args !== 'object' || Array.isArray(args)) throw this._invalidParams('tools/call arguments must be a JSON object')
    if (typeof this.context.tools.execute !== 'function') throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INTERNAL, 'host tool execution is unavailable')
    let concurrencySafe = false
    try { concurrencySafe = definition.isConcurrencySafe?.(args) === true } catch { concurrencySafe = false }
    const listed = snapshot.tools.find((tool) => tool.name === name)
    const record = {
      interactionId: randomUUID(),
      ocCallId: null,
      ocCallIdBinding: 'unavailable',
      mcpRequestId: callContext.requestId ?? null,
      dshCallId: 'hostcall_' + randomUUID(),
      dshSessionId: this.dshSessionId,
      nativeSessionId: this.nativeSessionId,
      turnId: this._currentTurnId(),
      dshToolName: name,
      exposedName: listed?.modelName ?? (this.serverName + '_' + name),
      concurrencySafe,
      status: 'queued',
      createdAt: this.now(),
    }
    this._interactions.set(record.interactionId, record)
    this.stats.toolCallsReceived += 1
    this._emitHostToolRecord('host-tool.call.started', { ...record })
    let output
    try {
      output = await this.scheduler.enqueue({
        concurrencySafe,
        run: async () => {
          record.status = 'executing'
          record.startedAt = this.now()
          this._emitHostToolRecord('host-tool.call.executing', { ...record })
          const signal = callContext.signal ?? new AbortController().signal
          let batch
          try {
            batch = await this.context.tools.execute({
              calls: [{ type: 'tool-call', id: record.dshCallId, name, arguments: JSON.stringify(args) }],
              signal,
              agent: this.facade,
              maxParallelToolCalls: 1,
              // v1: no log; existing OpenCode tool records are the transcript projection.
            })
          } catch (error) {
            record.status = 'error'
            throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INTERNAL, 'DSH host tool execution failed: ' + this._safeMessage(error))
          }
          const entry = Array.isArray(batch?.results) ? batch.results.find((item) => item?.callId === record.dshCallId) : undefined
          if (entry?.result === undefined) {
            record.status = 'error'
            throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INTERNAL, 'DSH host tool execution returned no result')
          }
          return { batch, dshResult: entry.result }
        },
      })
    } catch (error) {
      const infrastructure = error instanceof McpJsonRpcError
      this._finishInteraction(record, { status: 'error', errorStage: infrastructure ? 'execute' : 'scheduler', errorMessage: this._safeMessage(error) })
      if (infrastructure) throw error
      throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INTERNAL, 'Host tool execution failed: ' + this._safeMessage(error))
    }
    let projected
    try { projected = projectHostToolResult(output.dshResult) }
    catch (error) {
      this._finishInteraction(record, { status: 'error', errorStage: 'projection', errorMessage: this._safeMessage(error) })
      throw new McpJsonRpcError(MCP_JSONRPC_ERRORS.INTERNAL, 'Host tool result projection failed: ' + this._safeMessage(error))
    }
    const diagnostics = projected.diagnostics
    this.stats.toolCallsCompleted += 1
    if (projected.mcp.isError) this.stats.toolCallsErrored += 1
    if (diagnostics.unsupportedContent.length > 0) this.stats.unsupportedContentResults += 1
    this._finishInteraction(record, {
      status: projected.mcp.isError ? 'error' : 'completed',
      mappedIsError: projected.mcp.isError,
      dshResultIsError: diagnostics.sourceIsError,
      errorCode: diagnostics.errorCode,
      errorName: diagnostics.errorName,
      errorMessage: diagnostics.errorMessage,
      contentKinds: diagnostics.contentKinds,
      unsupportedContent: diagnostics.unsupportedContent,
      queueMs: Math.max(0, (record.startedAt ?? record.createdAt) - record.createdAt),
      durationMs: Math.max(0, this.now() - record.createdAt),
      batchConcluded: output.batch?.concluded === true,
      additionalContextsCount: Array.isArray(output.batch?.additionalContexts) ? output.batch.additionalContexts.length : 0,
    })
    return projected.mcp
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
      scheduler: this.scheduler.snapshot(),
      interactions: {
        active: [...this._interactions.values()].map((record) => this._publicInteraction(record)),
        recent: this._recentInteractions.slice(-20),
      },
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
    this.abortInFlight('host tool bridge disposed')
    // A deferred start (blank-session rebind) may still be handshaking. Let it
    // settle after the abort before tearing down the client/SDK so its cleanup
    // cannot race the host shutdown or leave transport handles behind.
    if (this._startPromise !== undefined) {
      try { await this._startPromise } catch { /* start failure is recorded on the bridge */ }
    }
    if (this._refreshPromise !== undefined) await this._refreshPromise.catch(() => {})
    await this.waitForQuiescence(this.options.disposeDrainTimeoutMs)
    if (this._putAttempted) {
      try { await this.client.deleteMcpServer(this.serverName, { signal: AbortSignal.timeout(2000) }) } catch { /* best effort */ }
    }
    try { await this.mcp.dispose() } catch { /* best effort */ }
    this._connection = { ...this._connection, state: 'disposed', needsReconnect: false }
    this.state = 'disposed'
    this.dirty = false
  }
}
