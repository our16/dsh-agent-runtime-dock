/**
 * M4-L2.1 Claude Host Tool Bridge · SDK in-process MCP server construction.
 *
 * P2.1 scope: build the official `createSdkMcpServer` configuration from an
 * immutable P1 snapshot. The handler callback is injected; lifecycle and
 * execution live in the bridge core (P2.2+).
 */

import { randomUUID } from 'node:crypto'
import { redactClaudeText } from './errors.mjs'
import { createClaudeHostToolSnapshot, snapshotSummary } from './host-tool-snapshot.mjs'
import { projectClaudeHostToolResult } from './host-tool-result.mjs'

export const CLAUDE_HOST_TOOL_BRIDGE_ERROR_CODE = 'CLAUDE_HOST_TOOL_BRIDGE_FAILED'

export class ClaudeHostToolBridgeError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ClaudeHostToolBridgeError'
    this.code = options.code ?? CLAUDE_HOST_TOOL_BRIDGE_ERROR_CODE
  }
}

function safeMessage(error) {
  return redactClaudeText(String(error?.message ?? error)).slice(0, 1000)
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeErrorText(value, max = 1000) {
  return redactClaudeText(String(value ?? '')).slice(0, max)
}

function callToolError(text) {
  return {
    content: [{ type: 'text', text: safeErrorText(text) }],
    isError: true,
  }
}

function syntheticFailureResult(message, code = CLAUDE_HOST_TOOL_BRIDGE_ERROR_CODE, name = 'ClaudeHostToolBridgeError') {
  return projectClaudeHostToolResult({
    isError: true,
    error: { message, info: { name, code } },
    content: [],
  })
}

function fuseSignals(signals) {
  const valid = signals.filter((signal) => signal instanceof AbortSignal)
  if (valid.length === 0) return new AbortController().signal
  if (valid.length === 1) return valid[0]
  return AbortSignal.any(valid)
}

/**
 * P2.2 host tool handler: snapshot-bound lookup, DSH ctx.tools.execute only,
 * independent dshCallId, P1 text-only result projection and sanitized
 * diagnostics. No scheduler yet (P2.3 adds scheduling and turn lifecycle).
 */
export function createClaudeHostToolHandler(options = {}) {
  const { context, facade, snapshot, dshSessionId, turn } = options
  if (!isPlainObject(context) || !isPlainObject(context.tools)
    || typeof context.tools.execute !== 'function') {
    throw new ClaudeHostToolBridgeError('Claude host tool handler requires context.tools.execute()')
  }
  if (facade === undefined || facade === null) {
    throw new ClaudeHostToolBridgeError('Claude host tool handler requires the exact facade scope key')
  }
  if (!isPlainObject(snapshot) || !Array.isArray(snapshot.tools)
    || !(snapshot.byRawName instanceof Map) || !(snapshot.byWireName instanceof Map)) {
    throw new ClaudeHostToolBridgeError('Claude host tool handler requires a valid snapshot')
  }
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const adapter = options.adapter
  const emitDiagnostic = typeof options.emitDiagnostic === 'function' ? options.emitDiagnostic : undefined
  const scheduler = options.scheduler
  const turnSignal = options.turnSignal
  const lifetimeSignal = options.lifetimeSignal
  const maxParallelToolCalls = 1

  const stats = {
    callsReceived: 0,
    callsCompleted: 0,
    callsErrored: 0,
    callsRejected: 0,
    unsupportedContent: 0,
    aborted: 0,
    failedStarts: 0,
  }
  const inFlight = new Map()
  const recent = []
  const recentLimit = 20

  const emit = (nativeType, raw) => {
    const safeRaw = { ...raw }
    if (typeof safeRaw.errorMessage === 'string') safeRaw.errorMessage = safeErrorText(safeRaw.errorMessage)
    try {
      if (emitDiagnostic !== undefined) emitDiagnostic(nativeType, safeRaw)
      else if (typeof adapter?.emitCanonical === 'function') {
        adapter.emitCanonical('driver.raw', {
          nativeType,
          native: { runtime: 'claude-code', type: nativeType, raw: safeRaw },
        })
      }
    } catch {
      // diagnostics must never break tool execution
    }
  }

  const finish = (record, extra) => {
    Object.assign(record, extra)
    record.completedAt = now()
    inFlight.delete(record.interactionId)
    const safe = {
      interactionId: record.interactionId,
      mcpRequestId: record.mcpRequestId,
      dshCallId: record.dshCallId,
      dshSessionId: record.dshSessionId,
      turn: record.turn,
      dshToolName: record.dshToolName,
      wireName: record.wireName,
      concurrencySafe: record.concurrencySafe,
      status: record.status,
      createdAt: record.createdAt,
      startedAt: record.startedAt,
      completedAt: record.completedAt,
      durationMs: Math.max(0, record.completedAt - record.createdAt),
      queueMs: Math.max(0, (record.startedAt ?? record.createdAt) - record.createdAt),
      mappedIsError: record.mappedIsError === true,
      dshResultIsError: record.dshResultIsError === true,
      errorCode: record.errorCode ?? null,
      errorName: record.errorName ?? null,
      errorMessage: typeof record.errorMessage === 'string' ? safeErrorText(record.errorMessage) : undefined,
      contentKinds: record.contentKinds ?? [],
      unsupportedContent: record.unsupportedContent ?? [],
      batchConcluded: record.batchConcluded === true,
      additionalContextsCount: record.additionalContextsCount ?? 0,
    }
    recent.push(safe)
    if (recent.length > recentLimit) recent.shift()
    if (safe.status === 'completed' && safe.mappedIsError !== true) stats.callsCompleted += 1
    else if (safe.status === 'error') stats.callsErrored += 1
    if (safe.unsupportedContent.length > 0) stats.unsupportedContent += 1
    emit('claude-host-tool.call.completed', safe)
  }

  const mapProjection = (projection, batch) => {
    return {
      callToolResult: projection.callToolResult,
      diagnostics: projection.diagnostics,
      batchConcluded: batch?.concluded === true,
      additionalContextsCount: Array.isArray(batch?.additionalContexts) ? batch.additionalContexts.length : 0,
    }
  }

  const finishFields = (mapped) => ({
    mappedIsError: mapped.diagnostics.mappedIsError,
    dshResultIsError: mapped.diagnostics.sourceIsError,
    errorCode: mapped.diagnostics.errorCode,
    errorName: mapped.diagnostics.errorName,
    errorMessage: mapped.diagnostics.errorMessage ?? undefined,
    contentKinds: mapped.diagnostics.contentKinds,
    unsupportedContent: mapped.diagnostics.unsupportedContent,
    batchConcluded: mapped.batchConcluded,
    additionalContextsCount: mapped.additionalContextsCount,
  })

  const findBatchResult = (batch, callId) => {
    if (!Array.isArray(batch?.results)) return undefined
    const entry = batch.results.find((item) => item?.callId === callId)
    return entry?.result
  }

  const executeNow = async (record, tool, args, signal, callBlock) => {
    record.status = 'executing'
    record.startedAt = now()
    let batch
    try {
      batch = await context.tools.execute({
        calls: [callBlock],
        signal,
        agent: facade,
        maxParallelToolCalls,
        // v1 no-log: ToolBatchInput.log is intentionally omitted.
      })
    } catch (error) {
      const partialResult = findBatchResult(error?.partial, record.dshCallId)
      if (partialResult !== undefined) {
        const projection = projectClaudeHostToolResult(partialResult)
        const mapped = mapProjection(projection, error?.partial)
        const fields = finishFields(mapped)
        finish(record, {
          status: mapped.callToolResult.isError ? 'error' : 'completed',
          ...fields,
          errorMessage: fields.errorMessage ?? safeErrorText(error?.message ?? error),
        })
        return mapped.callToolResult
      }
      const projection = syntheticFailureResult('DSH host tool execution failed: ' + safeErrorText(error?.message ?? error))
      const mapped = mapProjection(projection, undefined)
      finish(record, {
        status: 'error',
        ...finishFields(mapped),
      })
      return mapped.callToolResult
    }

    const dshResult = findBatchResult(batch, record.dshCallId)
    if (dshResult === undefined) {
      const projection = syntheticFailureResult('DSH host tool execution returned no result for ' + record.dshCallId)
      const mapped = mapProjection(projection, batch)
      finish(record, {
        status: 'error',
        ...finishFields(mapped),
      })
      return mapped.callToolResult
    }
    const projection = projectClaudeHostToolResult(dshResult)
    const mapped = mapProjection(projection, batch)
    const status = mapped.callToolResult.isError ? 'error' : 'completed'
    if (record.signalAborted === true || mapped.diagnostics.errorCode === 'ABORTED'
      || mapped.diagnostics.errorCode === 'ABORTED_BEFORE_DISPATCH'
      || mapped.diagnostics.errorCode === 'APPROVAL_CANCELLED') {
      stats.aborted += 1
    }
    finish(record, {
      status,
      ...finishFields(mapped),
    })
    return mapped.callToolResult
  }

  const handleToolCall = async (tool, rawArgs, extra = {}) => {
    const receivedAt = now()
    const interactionId = randomUUID()
    const dshCallId = 'hostcall_' + randomUUID()
    const toolInSnapshot = isPlainObject(tool)
      && snapshot.byRawName.get(tool.name) === tool
      && snapshot.byWireName.get(tool.wireName) === tool
    const record = {
      interactionId,
      mcpRequestId: Number.isInteger(extra?.requestId) ? extra.requestId : (extra?.requestId ?? null),
      dshCallId,
      dshSessionId,
      turn,
      dshToolName: isPlainObject(tool) && typeof tool.name === 'string' ? tool.name : 'unknown',
      wireName: isPlainObject(tool) && typeof tool.wireName === 'string' ? tool.wireName : 'unknown',
      concurrencySafe: false,
      status: 'received',
      createdAt: receivedAt,
    }
    inFlight.set(interactionId, record)
    stats.callsReceived += 1

    const reject = (message) => {
      stats.callsRejected += 1
      const projection = syntheticFailureResult(message)
      const mapped = mapProjection(projection, undefined)
      finish(record, { status: 'rejected', ...finishFields(mapped) })
      return mapped.callToolResult
    }

    if (!toolInSnapshot) {
      return reject('tool is not in this turn snapshot: ' + record.dshToolName)
    }
    const args = rawArgs === undefined || rawArgs === null ? {} : rawArgs
    if (!isPlainObject(args)) {
      return reject('host tool arguments must be a JSON object')
    }
    let argsJson
    try {
      argsJson = JSON.stringify(args)
    } catch {
      return reject('host tool arguments are not JSON-serializable')
    }
    if (typeof argsJson !== 'string') return reject('host tool arguments are not JSON-serializable')

    let concurrencySafe = false
    try {
      concurrencySafe = tool.definition?.isConcurrencySafe?.(args) === true
    } catch {
      concurrencySafe = false
    }
    record.concurrencySafe = concurrencySafe

    const signals = [turnSignal, lifetimeSignal, extra?.signal].filter((signal) => signal instanceof AbortSignal)
    const signal = fuseSignals(signals)
    record.signalAborted = signal.aborted
    if (signal.aborted) record.status = 'queued'
    const callBlock = {
      type: 'tool-call',
      id: dshCallId,
      name: tool.name,
      arguments: argsJson,
    }

    const run = async () => {
      try {
        return await executeNow(record, tool, args, signal, callBlock)
      } catch (error) {
        // Last-resort containment: handler never throws raw exceptions to MCP.
        const projection = syntheticFailureResult('Claude host tool handler failed: ' + safeErrorText(error?.message ?? error))
        const mapped = mapProjection(projection, undefined)
        if (inFlight.has(interactionId)) finish(record, { status: 'error', ...finishFields(mapped) })
        return mapped.callToolResult
      }
    }

    if (isPlainObject(scheduler) && typeof scheduler.enqueue === 'function') {
      try {
        return await scheduler.enqueue({ concurrencySafe, run })
      } catch (error) {
        const projection = syntheticFailureResult('Claude host tool scheduling failed: ' + safeErrorText(error?.message ?? error))
        const mapped = mapProjection(projection, undefined)
        if (inFlight.has(interactionId)) finish(record, { status: 'error', ...finishFields(mapped) })
        return mapped.callToolResult
      }
    }
    return run()
  }

  const snapshotDiagnostics = () => ({
    stats: { ...stats },
    inFlight: inFlight.size,
    interactions: {
      active: [...inFlight.values()].map((record) => ({
        interactionId: record.interactionId,
        mcpRequestId: record.mcpRequestId,
        dshCallId: record.dshCallId,
        dshToolName: record.dshToolName,
        wireName: record.wireName,
        turn: record.turn,
        status: record.status,
        createdAt: record.createdAt,
      })),
      recent: recent.map((record) => ({ ...record })),
    },
  })

  return Object.freeze({
    handleToolCall,
    snapshot: snapshotDiagnostics,
    get inFlight() { return inFlight.size },
    get stats() { return { ...stats } },
  })
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * P2.3 per-turn host tool scheduler. Mirrors DSH concurrency semantics across
 * independent MCP requests: concurrency-safe calls may run in parallel up to
 * `maxParallel`; every unsafe call is an exclusive ordering barrier.
 */
export class ClaudeHostToolScheduler {
  constructor(options = {}) {
    const maxParallel = options.maxParallel ?? 1
    if (!Number.isInteger(maxParallel) || maxParallel < 1) {
      throw new RangeError('maxParallel must be a positive integer')
    }
    this.maxParallel = maxParallel
    this.queue = []
    this.running = 0
    this.exclusiveActive = false
    this.completed = 0
    this.rejected = 0
    this._idleWaiters = []
  }

  enqueue(task) {
    if (typeof task?.run !== 'function') throw new TypeError('scheduler task requires run()')
    const deferred = Promise.withResolvers()
    this.queue.push({ run: task.run, safe: task.concurrencySafe === true, deferred })
    this._drain()
    return deferred.promise
  }

  _drain() {
    if (this.exclusiveActive) {
      this._notifyIfIdle()
      return
    }
    while (this.running < this.maxParallel) {
      const next = this.queue[0]
      if (next === undefined) break
      if (this.running > 0 && next.safe === false) break
      this.queue.shift()
      this._start(next)
      if (next.safe === false) break
    }
    this._notifyIfIdle()
  }

  _start(item) {
    this.running += 1
    if (item.safe === false) this.exclusiveActive = true
    Promise.resolve().then(() => item.run()).then(
      (value) => this._settle(item, false, value),
      (error) => this._settle(item, true, error),
    )
  }

  _settle(item, rejected, value) {
    this.running -= 1
    if (item.safe === false) this.exclusiveActive = false
    if (rejected) {
      this.rejected += 1
      item.deferred.reject(value)
    } else {
      this.completed += 1
      item.deferred.resolve(value)
    }
    this._drain()
  }

  _notifyIfIdle() {
    if (this.running !== 0 || this.queue.length !== 0) return
    const waiters = this._idleWaiters
    this._idleWaiters = []
    for (const resolve of waiters) resolve()
  }

  whenIdle() {
    if (this.running === 0 && this.queue.length === 0) return Promise.resolve()
    return new Promise((resolve) => { this._idleWaiters.push(resolve) })
  }

  snapshot() {
    return {
      maxParallel: this.maxParallel,
      running: this.running,
      queued: this.queue.length,
      exclusiveActive: this.exclusiveActive,
      completed: this.completed,
      rejected: this.rejected,
    }
  }
}

/**
 * P2.3 per-turn Claude Host Tool Bridge lifecycle wrapper. Owns the immutable
 * turn snapshot, in-process MCP server, handler, scheduler, signal fusion and
 * bounded quiescence/dispose. It never touches Session/ApprovalBridge (P3).
 */
export class ClaudeHostToolTurn {
  constructor(options = {}) {
    const { context, facade, dshSessionId, turn, turnSignal } = options
    if (!isPlainObject(context) || !isPlainObject(context.tools)
      || typeof context.tools.getAll !== 'function'
      || typeof context.tools.execute !== 'function') {
      throw new ClaudeHostToolBridgeError('Claude host tool turn requires context.tools.getAll() and execute()')
    }
    if (facade === undefined || facade === null) {
      throw new ClaudeHostToolBridgeError('Claude host tool turn requires the exact facade scope key')
    }
    if (!(turnSignal instanceof AbortSignal)) {
      throw new ClaudeHostToolBridgeError('Claude host tool turn requires a turn AbortSignal')
    }
    if (typeof options.createSdkMcpServer !== 'function') {
      throw new ClaudeHostToolBridgeError('Claude host tool turn requires createSdkMcpServer')
    }
    const maxParallelToolCalls = options.maxParallelToolCalls ?? 1
    if (!Number.isInteger(maxParallelToolCalls) || maxParallelToolCalls < 1) {
      throw new RangeError('maxParallelToolCalls must be a positive integer')
    }
    const drainTimeoutMs = options.drainTimeoutMs ?? 15_000
    if (typeof drainTimeoutMs !== 'number' || !Number.isFinite(drainTimeoutMs) || drainTimeoutMs < 0) {
      throw new RangeError('drainTimeoutMs must be a non-negative finite number')
    }
    this.context = context
    this.facade = facade
    this.dshSessionId = dshSessionId
    this._turn = turn
    this._turnSignal = turnSignal
    this._createSdkMcpServer = options.createSdkMcpServer
    this._adapter = options.adapter
    this._emitDiagnosticOption = typeof options.emitDiagnostic === 'function' ? options.emitDiagnostic : undefined
    this._now = typeof options.now === 'function' ? options.now : () => Date.now()
    this._maxParallelToolCalls = maxParallelToolCalls
    this._drainTimeoutMs = drainTimeoutMs
    this._serverName = options.serverName ?? 'dsh'
    this._serverVersion = options.serverVersion ?? '1.0.0'
    this._alwaysLoad = options.alwaysLoad !== false
    this._lifetime = new AbortController()
    this._state = 'created'
    this._disposed = false
    this._startPromise = undefined
    this._startError = undefined
    this._disposePromise = undefined
    this._snapshot = undefined
    this._server = undefined
    this._handler = undefined
    this._scheduler = undefined
    this._lastError = undefined
    this._stats = {
      failedStarts: 0,
      quiescenceTimeouts: 0,
    }
  }

  _emitDiagnostic(nativeType, raw) {
    const safeRaw = { ...raw }
    if (typeof safeRaw.errorMessage === 'string') safeRaw.errorMessage = safeErrorText(safeRaw.errorMessage, 1000)
    if (typeof safeRaw.message === 'string') safeRaw.message = safeErrorText(safeRaw.message, 1000)
    try {
      if (this._emitDiagnosticOption !== undefined) this._emitDiagnosticOption(nativeType, safeRaw)
      else if (typeof this._adapter?.emitCanonical === 'function') {
        this._adapter.emitCanonical('driver.raw', {
          nativeType,
          native: { runtime: 'claude-code', type: nativeType, raw: safeRaw },
        })
      }
    } catch {
      // diagnostics must never break lifecycle
    }
  }

  start() {
    if (this._state === 'ready') return Promise.resolve(this)
    if (this._state === 'disposed' || this._disposed) {
      return Promise.reject(new ClaudeHostToolBridgeError('Claude host tool turn is disposed'))
    }
    if (this._startPromise !== undefined) return this._startPromise
    this._startPromise = this._startOnce()
    return this._startPromise
  }

  async _startOnce() {
    this._state = 'starting'
    try {
      const definitions = this.context.tools.getAll(this.facade)
      const snapshot = createClaudeHostToolSnapshot(definitions, {
        version: 1,
        serverName: this._serverName,
        now: this._now(),
      })
      const scheduler = new ClaudeHostToolScheduler({ maxParallel: this._maxParallelToolCalls })
      const handler = createClaudeHostToolHandler({
        context: this.context,
        facade: this.facade,
        snapshot,
        dshSessionId: this.dshSessionId,
        turn: this._turn,
        turnSignal: this._turnSignal,
        lifetimeSignal: this._lifetime.signal,
        scheduler,
        adapter: this._adapter,
        emitDiagnostic: this._emitDiagnosticOption,
        now: this._now,
      })
      const server = createClaudeHostToolServer(snapshot, {
        createSdkMcpServer: this._createSdkMcpServer,
        executeToolCall: (tool, args, extra) => handler.handleToolCall(tool, args, extra),
        alwaysLoad: this._alwaysLoad,
        serverVersion: this._serverVersion,
      })
      this._snapshot = snapshot
      this._scheduler = scheduler
      this._handler = handler
      this._server = server
      this._state = 'ready'
      return this
    } catch (error) {
      this._state = 'failed'
      this._stats.failedStarts += 1
      const wrapped = error instanceof ClaudeHostToolBridgeError
        ? error
        : new ClaudeHostToolBridgeError('Claude host tool bridge start failed: ' + safeErrorText(error?.message ?? error), { cause: error })
      this._startError = wrapped
      this._lastError = {
        at: this._now(),
        stage: 'start',
        code: wrapped.code,
        message: safeErrorText(wrapped.message),
      }
      this._emitDiagnostic('claude-host-tool.bridge-failed', {
        stage: 'start',
        dshSessionId: this.dshSessionId,
        turn: this._turn,
        message: safeErrorText(wrapped.message),
      })
      throw wrapped
    }
  }

  get hasTools() {
    return this._server?.hasTools === true
  }

  get mcpServers() {
    return this._server?.hasTools === true ? this._server.mcpServers : undefined
  }

  get allowedTools() {
    return this._server !== undefined ? [...this._server.allowedTools] : []
  }

  get active() {
    return this._state === 'ready' && !this._disposed && !this._lifetime.signal.aborted
  }

  get turn() {
    return this._turn
  }

  isWireName(toolName) {
    if (typeof toolName !== 'string' || !this.active) return false
    return this._snapshot?.byWireName.has(toolName) === true
  }

  abort() {
    if (this._lifetime.signal.aborted) return
    try {
      this._lifetime.abort('claude host tool turn aborted')
    } catch {
      // ignore
    }
  }

  async waitForQuiescence(timeoutMs = this._drainTimeoutMs) {
    if (this._scheduler === undefined || this._handler === undefined) return true
    const idle = () => this._scheduler.running === 0
      && this._scheduler.queue.length === 0
      && this._handler.inFlight === 0
    if (idle()) return true
    const deadline = Date.now() + Math.max(0, timeoutMs)
    for (;;) {
      if (idle()) return true
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        this._stats.quiescenceTimeouts += 1
        this._lastError = {
          at: this._now(),
          stage: 'quiescence',
          message: 'host tool calls did not settle within ' + timeoutMs + 'ms',
        }
        this._emitDiagnostic('claude-host-tool.quiescence-timeout', {
          dshSessionId: this.dshSessionId,
          turn: this._turn,
          timeoutMs,
          scheduler: this._scheduler.snapshot(),
          inFlight: this._handler.inFlight,
        })
        return false
      }
      await sleep(Math.min(10, Math.max(1, remaining)))
    }
  }

  snapshot() {
    const handlerDiag = this._handler?.snapshot() ?? {
      stats: {
        callsReceived: 0,
        callsCompleted: 0,
        callsErrored: 0,
        callsRejected: 0,
        unsupportedContent: 0,
        aborted: 0,
        failedStarts: 0,
      },
      inFlight: 0,
      interactions: { active: [], recent: [] },
    }
    return {
      state: this._state,
      active: this.active,
      turn: this._turn,
      serverName: this._snapshot?.serverName ?? this._serverName,
      wirePrefix: this._snapshot?.wirePrefix ?? null,
      snapshot: this._snapshot === undefined
        ? null
        : { version: this._snapshot.version, ...snapshotSummary(this._snapshot) },
      scheduler: this._scheduler?.snapshot() ?? {
        maxParallel: this._maxParallelToolCalls,
        running: 0,
        queued: 0,
        exclusiveActive: false,
        completed: 0,
        rejected: 0,
      },
      inFlight: handlerDiag.inFlight,
      stats: { ...handlerDiag.stats, ...this._stats },
      interactions: handlerDiag.interactions,
      lastError: this._lastError === undefined ? null : { ...this._lastError },
    }
  }

  dispose() {
    if (this._disposePromise !== undefined) return this._disposePromise
    this._disposePromise = this._disposeOnce()
    return this._disposePromise
  }

  async _disposeOnce() {
    this._disposed = true
    this.abort()
    await this.waitForQuiescence(this._drainTimeoutMs)
    if (this._server !== undefined) {
      try {
        await Promise.race([this._server.close(), sleep(1000)])
      } catch {
        // best effort
      }
    }
    this._state = 'disposed'
  }
}

/**
 * Build the per-turn in-process MCP server from a P1 snapshot.
 *
 * @param {object} snapshot result of createClaudeHostToolSnapshot()
 * @param {object} options
 * @param {Function} options.createSdkMcpServer official SDK createSdkMcpServer
 * @param {Function} options.executeToolCall (tool, args, extra) => Promise<CallToolResult>
 * @param {boolean} [options.alwaysLoad=true]
 * @param {string} [options.serverVersion='1.0.0']
 */
export function createClaudeHostToolServer(snapshot, options = {}) {
  if (!isPlainObject(snapshot) || !Array.isArray(snapshot.tools) || typeof snapshot.serverName !== 'string') {
    throw new ClaudeHostToolBridgeError('Claude host tool server requires a valid snapshot')
  }
  if (typeof options.createSdkMcpServer !== 'function') {
    throw new ClaudeHostToolBridgeError('Claude host tool server requires the official createSdkMcpServer API')
  }
  if (typeof options.executeToolCall !== 'function') {
    throw new ClaudeHostToolBridgeError('Claude host tool server requires an executeToolCall handler')
  }

  const allowedTools = Object.freeze(snapshot.tools.map((tool) => tool.wireName))
  if (snapshot.tools.length === 0) {
    return Object.freeze({
      hasTools: false,
      mcpServers: undefined,
      allowedTools,
      instance: undefined,
      serverConfig: undefined,
      async close() {},
    })
  }

  const tools = snapshot.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.zodSchema,
    handler: (args, extra) => options.executeToolCall(tool, args, extra),
  }))

  let serverConfig
  try {
    serverConfig = options.createSdkMcpServer({
      name: snapshot.serverName,
      version: options.serverVersion ?? '1.0.0',
      alwaysLoad: options.alwaysLoad !== false,
      tools,
    })
  } catch (error) {
    throw new ClaudeHostToolBridgeError('Claude host tool MCP server construction failed: ' + safeMessage(error), { cause: error })
  }
  if (!isPlainObject(serverConfig)
    || serverConfig.type !== 'sdk'
    || serverConfig.name !== snapshot.serverName
    || !isPlainObject(serverConfig.instance)
    || typeof serverConfig.instance.connect !== 'function') {
    throw new ClaudeHostToolBridgeError('createSdkMcpServer() did not return a valid in-process SDK MCP server')
  }

  let closePromise
  const close = () => {
    closePromise ??= (async () => {
      try {
        if (typeof serverConfig.instance.close === 'function') await serverConfig.instance.close()
      } catch {
        // Best-effort close: the Query cleanup owns the transport lifecycle.
      }
    })()
    return closePromise
  }

  return Object.freeze({
    hasTools: true,
    mcpServers: Object.freeze({ [snapshot.serverName]: serverConfig }),
    allowedTools,
    instance: serverConfig.instance,
    serverConfig,
    close,
  })
}
