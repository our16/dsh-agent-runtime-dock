/**
 * M4-L2.1 Claude Host Tool Bridge · SDK in-process MCP server construction.
 *
 * P2.1 scope: build the official `createSdkMcpServer` configuration from an
 * immutable P1 snapshot. The handler callback is injected; lifecycle and
 * execution live in the bridge core (P2.2+).
 */

import { randomUUID } from 'node:crypto'
import { redactClaudeText } from './errors.mjs'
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
