/**
 * One ACP Core instance: process/connection lifecycle, session capacity,
 * session channels, and one-shot execution for the official Subagent seam.
 *
 * The manager is shared by the main-session Driver and the CoreSubagentProvider
 * for the same Core. It never creates a DSH Session by itself.
 */

import { AcpConnection } from './connection.mjs'
import { effectiveAcpCapabilities } from './capabilities.mjs'
import { acpError, ACP_ERROR_CODES, redactAcpText } from './errors.mjs'
import { acpTextOutput } from './updates.mjs'

function nonNegative(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

function describeFailure(error) {
  return redactAcpText(String(error?.message ?? error))
}

export class AcpCoreManager {
  constructor(core, options = {}) {
    if (core === null || typeof core !== 'object') throw new TypeError('AcpCoreManager requires a normalized core')
    this.core = core
    this.coreId = core.id
    this.driverId = core.id
    this.createConnection = options.createConnection ?? ((descriptor) => new AcpConnection(descriptor))
    this.onStderr = options.onStderr
    this.onConnectionExit = options.onConnectionExit
    this.connection = undefined
    this.starting = undefined
    this.ready = false
    this.generation = 0
    this.sessionIds = new Set()
    this.activeRuns = new Set()
    this.disposed = false
    this.disposePromise = undefined
    this.lastError = undefined
    this.connectionCount = 0
  }

  get activeSessions() {
    return this.sessionIds.size
  }

  get maxSessions() {
    return this.core.maxSessions
  }

  get capabilities() {
    return effectiveAcpCapabilities(this.connection?.capabilities)
  }

  _connectionOptions() {
    return {
      command: this.core.command,
      args: [...this.core.args],
      env: { ...this.core.env },
      ...(this.core.cwd === undefined ? {} : { cwd: this.core.cwd }),
      protocolVersion: this.core.protocolVersion,
      ...(this.core.authMethod === undefined ? {} : { authMethod: this.core.authMethod }),
      timeouts: this.core.timeouts,
      onStderr: this.onStderr,
      onExit: (event) => this._onConnectionExit(event),
    }
  }

  _onConnectionExit(event) {
    this.ready = false
    this.lastError = event.error ?? this.lastError
    // All live sessions on this connection are detached by the process exit.
    this.sessionIds.clear()
    if (this.connection !== undefined && this.connection.state === 'closed') this.connection = undefined
    try { this.onConnectionExit?.(event) } catch { /* contained */ }
  }

  async ensureReady() {
    if (this.disposed) throw acpError(ACP_ERROR_CODES.DISPOSED, 'ACP Core manager has been disposed')
    if (this.connection?.ready === true && this.ready) return this.connection
    if (this.starting !== undefined) return this.starting
    this.starting = this._startConnection()
    try {
      return await this.starting
    } finally {
      this.starting = undefined
    }
  }

  async _startConnection() {
    if (this.connection !== undefined) {
      try { await this.connection.dispose() } catch { /* ignore */ }
      this.connection = undefined
    }
    const generation = ++this.generation
    const connection = this.createConnection(this._connectionOptions())
    this.connection = connection
    try {
      await connection.start()
      if (this.disposed || generation !== this.generation) {
        await connection.dispose().catch(() => {})
        throw acpError(ACP_ERROR_CODES.DISPOSED, 'ACP Core manager was disposed during startup')
      }
      this.ready = true
      this.connectionCount += 1
      return connection
    } catch (error) {
      this.ready = false
      this.lastError = error
      if (this.connection === connection) this.connection = undefined
      try { await connection.dispose() } catch { /* ignore */ }
      throw error
    }
  }

  _assertCapacity() {
    if (this.sessionIds.size >= this.core.maxSessions) {
      throw acpError(
        ACP_ERROR_CODES.SESSION_CREATE_FAILED,
        `ACP Core "${this.coreId}" has no free session slot (${this.sessionIds.size}/${this.core.maxSessions})`,
        { details: { activeSessions: this.sessionIds.size, maxSessions: this.core.maxSessions } },
      )
    }
  }

  async openSession(options = {}) {
    const connection = await this.ensureReady()
    this._assertCapacity()
    const result = await connection.newSession({ ...options, signal: options.signal })
    const sessionId = result.sessionId
    this.sessionIds.add(sessionId)
    return { sessionId, result, connection, manager: this }
  }

  async resumeSession(options = {}) {
    const connection = await this.ensureReady()
    const sessionId = options.sessionId
    if (typeof sessionId === 'string' && this.sessionIds.has(sessionId)) {
      return { sessionId, result: {}, connection, manager: this, alreadyOpen: true }
    }
    this._assertCapacity()
    const result = await connection.resumeSession(options)
    this.sessionIds.add(sessionId)
    return { sessionId, result, connection, manager: this, method: result.method }
  }

  registerChannel(sessionId, handlers = {}) {
    const connection = this.connection
    if (connection === undefined) {
      throw acpError(ACP_ERROR_CODES.CONNECTION_CLOSED, 'ACP connection is not available for session channel registration')
    }
    return connection.registerSession(sessionId, handlers)
  }

  async closeSession(sessionId, options = {}) {
    const connection = this.connection
    if (connection !== undefined && connection.ready && options.closeNative !== false) {
      try {
        await connection.closeSession(sessionId, { timeoutMs: options.timeoutMs })
      } catch (error) {
        if (options.strict === true) throw error
      }
    }
    connection?.unregisterSession?.(sessionId)
    this.sessionIds.delete(sessionId)
  }

  releaseSession(sessionId, options = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    this.sessionIds.delete(sessionId)
    this.connection?.unregisterSession?.(sessionId)
    if (options.closeNative === true) {
      void this.closeSession(sessionId, options).catch(() => {})
    }
  }

  /**
   * Run one prompt on a temporary ACP session and return the official
   * SubagentResult-shaped fields (without creating a DSH Session).
   */
  async runOneShot(options = {}) {
    if (this.disposed) throw acpError(ACP_ERROR_CODES.DISPOSED, 'ACP Core manager has been disposed')
    const connection = await this.ensureReady()
    this._assertCapacity()
    const cwd = typeof options.cwd === 'string' && options.cwd.length > 0
      ? options.cwd
      : this.core.cwd ?? process.cwd()
    const created = await connection.newSession({ cwd, mcpServers: options.mcpServers ?? [], signal: options.signal })
    const sessionId = created.sessionId
    this.sessionIds.add(sessionId)
    if (typeof options.modelId === 'string' && options.modelId.length > 0) {
      try {
        const advertised = created.models?.availableModels
        if (Array.isArray(advertised) && advertised.length > 0
          && !advertised.some((model) => model?.modelId === options.modelId)) {
          throw acpError(ACP_ERROR_CODES.MODEL_SELECTION_FAILED, `ACP subagent model "${options.modelId}" is not advertised by the Agent`)
        }
        await connection.setModel(sessionId, options.modelId, { signal: options.signal })
      } catch (error) {
        try { await connection.closeSession(sessionId) } catch { /* ignore */ }
        this.sessionIds.delete(sessionId)
        throw error
      }
    }
    const chunks = []
    const internal = new AbortController()
    let cancelTimer
    let runSettled = false
    const runToken = { sessionId, dispose: undefined }
    this.activeRuns.add(runToken)

    const onExternalAbort = () => {
      if (runSettled) return
      connection.cancel(sessionId)
      cancelTimer = setTimeout(() => {
        if (!runSettled) internal.abort()
      }, this.core.timeouts.cancelMs)
      cancelTimer.unref?.()
    }
    if (options.signal !== undefined) {
      if (options.signal.aborted) onExternalAbort()
      else options.signal.addEventListener('abort', onExternalAbort, { once: true })
    }

    const unregister = connection.registerSession(sessionId, {
      onUpdate: (params) => {
        const update = params?.update
        if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
          chunks.push(update.content.text)
        }
        try { options.onUpdate?.(params) } catch { /* contained */ }
      },
      onPermission: options.onPermission,
    })

    let disposePromise
    const dispose = () => (disposePromise ??= (async () => {
      if (runSettled) return
      runSettled = true
      try { options.signal?.removeEventListener?.('abort', onExternalAbort) } catch { /* ignore */ }
      if (cancelTimer !== undefined) clearTimeout(cancelTimer)
      try { connection.cancel(sessionId) } catch { /* ignore */ }
      try { internal.abort() } catch { /* ignore */ }
      try { await connection.closeSession(sessionId, { timeoutMs: this.core.timeouts.requestMs }) } catch { /* ignore */ }
      unregister?.()
      this.sessionIds.delete(sessionId)
      this.activeRuns.delete(runToken)
    })())
    runToken.dispose = dispose

    const executionMs = options.executionMs ?? this.core.timeouts.executionMs
    const promptPromise = connection.prompt(sessionId, options.prompt, {
      signal: internal.signal,
      ...(executionMs > 0 ? { timeoutMs: executionMs } : {}),
    }).then((response) => ({ response }), (error) => ({ error }))

    const result = (async () => {
      const settled = await promptPromise
      if (runSettled) {
        return {
          output: acpTextOutput(chunks),
          stopReason: 'aborted',
          diagnostic: 'ACP subagent run was disposed',
        }
      }
      runSettled = true
      try { options.signal?.removeEventListener?.('abort', onExternalAbort) } catch { /* ignore */ }
      if (cancelTimer !== undefined) clearTimeout(cancelTimer)
      let output = acpTextOutput(chunks)
      let stopReason = 'error'
      let diagnostic
      if (settled.response !== undefined) {
        const raw = settled.response?.stopReason
        const mapped = mapStopReason(raw)
        stopReason = mapped.stopReason
        diagnostic = mapped.diagnostic
        if (raw === 'cancelled' || internal.signal.aborted || options.signal?.aborted) stopReason = 'aborted'
      } else {
        const error = settled.error
        const cancelled = internal.signal.aborted || options.signal?.aborted || error?.details?.cancelled === true
        stopReason = cancelled ? 'aborted' : 'error'
        diagnostic = describeFailure(error)
      }
      try {
        if (connection.ready) await connection.closeSession(sessionId, { timeoutMs: this.core.timeouts.requestMs })
      } catch { /* best effort */ }
      unregister?.()
      this.sessionIds.delete(sessionId)
      this.activeRuns.delete(runToken)
      // Ensure no late buffered text is lost.
      output = output.length > 0 ? output : acpTextOutput(chunks)
      return {
        output,
        stopReason,
        ...(diagnostic === undefined ? {} : { diagnostic }),
      }
    })()

    return { sessionId, result, dispose }
  }

  async dispose() {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposePromise = this._disposeOnce()
    return this.disposePromise
  }

  async _disposeOnce() {
    if (this.disposed) return
    this.disposed = true
    this.ready = false
    const runs = [...this.activeRuns]
    for (const run of runs) {
      try { await run.dispose?.() } catch { /* ignore */ }
    }
    this.activeRuns.clear()
    const connection = this.connection
    this.connection = undefined
    this.sessionIds.clear()
    if (connection !== undefined) {
      try { await connection.dispose() } catch { /* ignore */ }
    }
  }

  inspect() {
    return {
      coreId: this.coreId,
      ready: this.ready,
      connectionCount: this.connectionCount,
      activeSessions: this.sessionIds.size,
      maxSessions: this.core.maxSessions,
      activeRuns: this.activeRuns.size,
      protocolVersion: this.connection?.negotiatedProtocolVersion,
      capabilities: this.capabilities,
      ...(this.lastError === undefined ? {} : { lastError: describeFailure(this.lastError) }),
    }
  }
}

export function mapStopReason(raw) {
  switch (raw) {
    case 'end_turn':
      return { stopReason: 'completed' }
    case 'max_tokens':
      return { stopReason: 'max-tokens' }
    case 'max_turn_requests':
      return { stopReason: 'blocked', diagnostic: 'ACP stop reason: max_turn_requests' }
    case 'refusal':
      return { stopReason: 'refusal' }
    case 'cancelled':
      return { stopReason: 'aborted' }
    default:
      return {
        stopReason: 'error',
        diagnostic: `ACP returned unknown stopReason ${JSON.stringify(raw)}`,
      }
  }
}
