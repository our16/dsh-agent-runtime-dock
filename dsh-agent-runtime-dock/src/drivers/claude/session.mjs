/**
 * Claude Session Runtime (M4-L1).
 *
 * One DSH Session owns one Claude native session id and runs one SDK `query()`
 * per DSH turn (the next turn resumes that native session id). The runtime
 * keeps every turn's DSH turn/step projection, approvals, query pump and
 * disposal ordered: no `turn/end` is emitted while an approval or the SDK query
 * is still unsettled.
 */

import { randomUUID } from 'node:crypto'
import { DriverCapabilityUnsupportedError } from '../../errors.mjs'
import { StandardDriverRuntime } from '../standard-driver.mjs'
import { claudeError, redactClaudeText, sanitizeClaudeCause } from './errors.mjs'
import { ClaudeHostToolTurn } from './host-tool-bridge.mjs'
import { convertCanonicalInputToClaudeBlocks, toCanonicalUserMessage } from './input-adapter.mjs'
import { isClaudeNonTerminalResult } from './event-adapter.mjs'
import { summarizeClaudeModelBinding } from './model-binding.mjs'

// 0 disables the overall turn timeout; explicit positive values still bound a turn.
const DEFAULT_EXECUTION_TIMEOUT_MS = 0
const DEFAULT_HOST_TOOL_DRAIN_TIMEOUT_MS = 15_000
const PUMP_SETTLE_TIMEOUT_MS = 1500
const CANCEL_SETTLE_TIMEOUT_MS = 2000
const INTERRUPT_CALL_TIMEOUT_MS = 1500
const DEFAULT_STEER_TIMEOUT_MS = 30_000

function sleep(ms) {
  return new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.() })
}

function canceledError(message = 'Claude runtime is disposed') {
  return claudeError('CLAUDE_DISPOSED', message)
}

export class ClaudeSessionRuntime extends StandardDriverRuntime {
  constructor(context, options = {}) {
    super({ driverId: context.driverId, runtimeId: context.runtimeId, sessionId: context.dshSessionId })
    this.ctx = context
    this.executionTimeoutMs = options.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS
    this.hostToolDrainTimeoutMs = options.hostToolDrainTimeoutMs ?? DEFAULT_HOST_TOOL_DRAIN_TIMEOUT_MS
    this.hostToolMaxParallelToolCalls = options.hostToolMaxParallelToolCalls ?? 1
    this.hostToolTurn = undefined
    this.lastHostToolSnapshot = undefined
    this.turnCounter = 0
    this.activeTurnId = null
    this.turnClosed = true
    this.turnCompletedByEvent = false
    this.errorReported = false
    this.pendingTurn = undefined
    this.turnDone = undefined
    this.pumpPromise = undefined
    this.queryRecord = undefined
    this.interruptPromise = undefined
    this.cancelPromise = undefined
    this.stopPromise = undefined
    this.steerSeq = 0
    this.steerTimeoutMs = options.steerTimeoutMs ?? DEFAULT_STEER_TIMEOUT_MS
    this.interactions = new Map()
    context.onCanonical = (canonical) => this._onCanonical(canonical)
  }

  boundMaxTokens() {
    const source = this.ctx?.modelConfig ?? this.ctx?.modelBinding
    if (source === null || typeof source !== 'object') return undefined
    const model = source.model !== null && typeof source.model === 'object' ? source.model : source
    const value = model?.parameters?.maxTokens
    return Number.isSafeInteger(value) && value > 0 ? value : undefined
  }

  _createHostToolTurn(turn, abortController) {
    return new ClaudeHostToolTurn({
      context: this.ctx.context,
      facade: this.ctx.facade,
      dshSessionId: this.ctx.dshSessionId,
      turn,
      turnSignal: abortController.signal,
      createSdkMcpServer: (options) => this.ctx.sdkClient.createSdkMcpServer(options),
      adapter: this.ctx.adapter,
      maxParallelToolCalls: this.hostToolMaxParallelToolCalls,
      drainTimeoutMs: this.hostToolDrainTimeoutMs,
    })
  }

  async _disposeHostToolTurn() {
    const hostTurn = this.hostToolTurn
    if (hostTurn === undefined) {
      try { this.ctx.approvalBridge?.clearHostToolTurn?.() } catch { /* ignore */ }
      return
    }
    try { hostTurn.abort() } catch { /* ignore */ }
    try { await hostTurn.dispose() } catch { /* best effort */ }
    if (this.hostToolTurn === hostTurn) {
      this.lastHostToolSnapshot = hostTurn.snapshot()
      this.hostToolTurn = undefined
      if (this.ctx.hostToolTurn === hostTurn) this.ctx.hostToolTurn = undefined
      try { this.ctx.approvalBridge?.clearHostToolTurn?.() } catch { /* ignore */ }
    }
  }

  _onCanonical(canonical) {
    if (canonical.type === 'agent.error') {
      // The projection has already emitted `agent/error` for this SDK result.
      // Settle the pending turn as a failure outcome (not a rejection) so the
      // Facade does not emit a second, synthetic agent/error notification.
      this.errorReported = true
      const error = canonical.payload?.error ?? {}
      const message = String(error.message ?? 'Claude execution reported an error')
      this._settlePending({
        ok: false,
        reason: { kind: 'error', error: { message, code: 'CLAUDE_EXECUTION_FAILED' } },
      })
      return
    }
    if (canonical.type === 'turn.completed') {
      this.turnCompletedByEvent = true
      const reason = canonical.payload?.reason ?? { kind: 'completed' }
      if (reason?.kind === 'error') {
        const message = String(reason.error?.message ?? 'Claude turn failed')
        if (this.errorReported) {
          this._settlePending({ ok: false, reason })
          return
        }
        this._settlePending({
          ok: false,
          reason,
          error: claudeError('CLAUDE_EXECUTION_FAILED', message, { details: { reason } }),
        })
        return
      }
      this._settlePending({ ok: reason?.kind === 'completed', reason })
      return
    }
    if (canonical.type === 'execution.interrupted') {
      // A driver-emitted execution.interrupted without a following turn.completed
      // is closed defensively; result messages normally carry both together.
      const timer = setTimeout(() => {
        if (this.pendingTurn !== undefined && !this.turnCompletedByEvent) {
          this._closeTurn({
            kind: 'aborted',
            reason: this.ctx.adapter?.state?.cancelReason ?? { kind: 'user' },
          })
        }
      }, 150)
      timer.unref?.()
    }
  }

  _settlePending(outcome) {
    const pending = this.pendingTurn
    if (pending === undefined) return false
    this.pendingTurn = undefined
    if (outcome.error !== undefined) pending.reject(outcome.error)
    else pending.resolve({ ok: outcome.ok === true, reason: outcome.reason })
    return true
  }

  _observeMessage(message) {
    if (message === null || typeof message !== 'object') return
    // Only a `system/init` frame proves the native session exists; a result
    // frame after an abort before init must not make the next turn resume an
    // unestablished native session.
    if (message.type === 'system' && message.subtype === 'init') {
      this.ctx.sessionEstablished = true
      if (typeof message.claude_code_version === 'string') this.ctx.observedVersion = message.claude_code_version
      if (typeof message.model === 'string') {
        this.ctx.observedModel = message.model
        if (this.ctx.projection !== undefined && this.ctx.model === undefined) this.ctx.projection.model = message.model
      }
      if (typeof message.session_id === 'string' && message.session_id.length > 0 && message.session_id !== this.ctx.nativeSessionId) {
        this.ctx.nativeSessionId = message.session_id
        if (this.ctx.adapter !== undefined) this.ctx.adapter.nativeSessionId = message.session_id
        if (this.ctx.approvalBridge !== undefined) this.ctx.approvalBridge.nativeSessionId = message.session_id
        if (this.ctx.link !== undefined) {
          this.ctx.link.nativeSessionId = message.session_id
          if (this.ctx.link.extra !== undefined) this.ctx.link.extra.nativeSessionId = message.session_id
        }
      }
    }
  }

  async _pump(record, turn) {
    const ctx = this.ctx
    let resultSeen = false
    let pumpError
    try {
      for await (const message of record.query) {
        if (this.activeTurnId !== turn) break
        this._observeMessage(message)
        if (isClaudeNonTerminalResult(message)) {
          // The SDK can emit an intermediate result inside one DSH turn: a
          // resumed session first drains background task notifications, or a
          // steer aborts the stream while its queued user message runs next.
          // Keep the query open and wait for the user's real result; closing
          // here would drop that prompt and end the DSH turn with no reply.
          ctx.adapter?.recordNonTerminalResult?.(message)
          continue
        }
        if (message?.type === 'result') {
          // Approval settlement and host-tool quiescence/close must be
          // observed before the result projects agent.error / turn.completed /
          // turn/end into DSH.
          await ctx.approvalBridge?.settleAll('cancelled', { turnEnding: true })
          await this._disposeHostToolTurn()
          resultSeen = true
          ctx.adapter?.ingest(message)
          break
        }
        ctx.adapter?.ingest(message)
      }
    } catch (error) {
      pumpError = error
    } finally {
      try { record.close?.() } catch { /* best effort */ }
      ctx.sdkClient?.releaseQuery(record)
      if (this.queryRecord === record) this.queryRecord = undefined
      if (!resultSeen) {
        await ctx.approvalBridge?.settleAll('cancelled', { turnEnding: true })
        await this._disposeHostToolTurn()
        const interrupted = ctx.adapter?.state?.interrupted === true
        this._settleInteractions(interrupted || ctx.disposing || ctx.disposed ? 'cancelled' : 'failed', { turnEnding: true })
        if (ctx.disposing || ctx.disposed || interrupted) {
          const reason = ctx.adapter?.state?.cancelReason
            ?? (ctx.disposing || ctx.disposed ? { kind: 'disposed' } : { kind: 'user' })
          this._closeTurn({ kind: 'aborted', reason })
        } else {
          const raw = pumpError === undefined
            ? 'Claude SDK query ended without a result'
            : String(pumpError?.message ?? pumpError)
          const message = record?.redactText?.(raw) ?? redactClaudeText(raw)
          const error = claudeError('CLAUDE_EXECUTION_FAILED', `Claude SDK query failed: ${message}`, {
            ...(pumpError === undefined ? {} : { cause: record?.sanitizeCause?.(pumpError) ?? sanitizeClaudeCause(pumpError) }),
          })
          this._settlePending({
            ok: false,
            reason: { kind: 'error', error: { message: error.message, code: error.code } },
            error,
          })
          this._closeTurn({ kind: 'error', error: { message: error.message, code: error.code } })
        }
      }
    }
  }

  async _closeTurnAsync(reason) {
    await this.ctx.approvalBridge?.settleAll('cancelled', { turnEnding: true })
    await this._disposeHostToolTurn()
    this._closeTurn(reason)
  }

  /** Idempotent turn closure: every turn emits exactly one canonical turn.completed. */
  _closeTurn(reason) {
    if (this.activeTurnId === null || this.turnClosed) return
    this.turnClosed = true
    this._settleInteractions('cancelled', { turnEnding: true, reason })
    const ctx = this.ctx
    const turn = this.activeTurnId
    if (!this.turnCompletedByEvent) {
      ctx.adapter?.emitCanonical('turn.completed', { turn, reason }, { runtime: 'claude-code', type: 'driver.control' })
    }
    if (reason?.kind === 'error') {
      const message = String(reason.error?.message ?? 'Claude turn failed')
      this._settlePending({
        ok: false,
        reason,
        error: claudeError('CLAUDE_EXECUTION_FAILED', message, { details: { reason } }),
      })
    } else {
      this._settlePending({ ok: reason?.kind === 'completed', reason })
    }
    if (ctx.projection?.openTurn !== null && ctx.projection?.openTurn !== undefined) ctx.projection.endTurn(reason)
  }

  /** Standard per-turn model preflight: switch/validate before any SDK query starts. */
  async prepareTurn(context = {}) {
    const modelLaunch = await this.ctx.createModelLaunch()
    return {
      modelLaunch,
      ...(context.effectiveSelection === undefined ? {} : { effectiveSelection: context.effectiveSelection }),
    }
  }

  async send(input) {
    const ctx = this.ctx
    if (ctx.disposing || ctx.disposed) throw canceledError()
    if (this.activeTurnId !== null) {
      throw claudeError('CLAUDE_EXECUTION_FAILED', 'An active turn already exists for this session')
    }
    const abortController = new AbortController()
    const canonicalMessage = toCanonicalUserMessage(input?.message ?? input?.text ?? '')
    let content
    try {
      content = await convertCanonicalInputToClaudeBlocks(canonicalMessage, ctx.facade?.ctx ?? ctx.context, {
        signal: abortController.signal,
      })
    } catch (error) {
      throw error instanceof DriverCapabilityUnsupportedError
        ? error
        : claudeError('CLAUDE_INPUT_INVALID', 'Claude input conversion failed: ' + String(error?.message ?? error), { cause: error })
    }
    const turn = ++this.turnCounter
    this.activeTurnId = turn
    this.turnClosed = false
    this.turnCompletedByEvent = false
    this.errorReported = false
    this.interruptPromise = undefined
    this.cancelPromise = undefined
    this.stopPromise = undefined
    this.steerSeq = 0
    this.interactions.clear()
    ctx.adapter?.beginTurn(turn)
    ctx.projection.beginTurn(turn, canonicalMessage)
    this.pendingTurn = Promise.withResolvers()
    void this.pendingTurn.promise.catch(() => {})
    this.turnDone = Promise.withResolvers()
    this.turnAbortController = abortController
    let hostToolTurn
    let timer
    let record
    try {
      // Resolve the credential and build the child env only when a query is
      // about to start. A failure here closes the turn before any SDK query or
      // host tool execution is started.
      const prepared = await this.prepareTurn({
        turn,
        signal: abortController.signal,
        effectiveSelection: ctx.facade?.model?.current?.(),
      })
      const modelLaunch = prepared.modelLaunch
      hostToolTurn = this._createHostToolTurn(turn, abortController)
      this.hostToolTurn = hostToolTurn
      ctx.hostToolTurn = hostToolTurn
      await hostToolTurn.start()
      ctx.approvalBridge?.bindHostToolTurn?.(hostToolTurn)
      // The first query establishes the explicit native session id; later
      // turns resume that same native session so conversation history continues.
      const resume = ctx.sessionEstablished ? ctx.nativeSessionId : undefined
      record = await ctx.sdkClient.startQuery({
        content,
        turn,
        abortController,
        sessionId: resume === undefined ? ctx.nativeSessionId : undefined,
        resume,
        model: modelLaunch.model,
        ...(modelLaunch.effort === undefined ? {} : { effort: modelLaunch.effort }),
        ...(modelLaunch.thinking === undefined ? {} : { thinking: modelLaunch.thinking }),
        env: modelLaunch.env,
        mcpServers: { ...(ctx.configuredMcpServers ?? {}), ...(hostToolTurn.mcpServers ?? {}) },
        allowedTools: hostToolTurn.allowedTools,
        canUseTool: (toolName, toolInput, options) => ctx.approvalBridge.canUseTool(toolName, toolInput, options),
      })
      if (this.activeTurnId !== turn || this.turnClosed || ctx.disposing || ctx.disposed) {
        try { record.close?.() } catch { /* ignore */ }
        ctx.sdkClient?.releaseQuery(record)
        const reason = ctx.disposing || ctx.disposed
          ? { kind: 'aborted', reason: { kind: 'disposed' } }
          : { kind: 'aborted', reason: ctx.adapter?.state?.cancelReason ?? { kind: 'user' } }
        return { ok: false, reason }
      }
      this.queryRecord = record
      if (Number.isFinite(this.executionTimeoutMs) && this.executionTimeoutMs > 0) {
        timer = setTimeout(() => {
          const message = 'Claude execution timed out'
          const error = { message, code: 'CLAUDE_EXECUTION_FAILED' }
          void (async () => {
            await ctx.approvalBridge?.settleAll('cancelled', { turnEnding: true, timeout: true })
            await this._disposeHostToolTurn()
            this._settleInteractions('timed-out', { turnEnding: true, timeout: true })
            this._settlePending({
              ok: false,
              reason: { kind: 'error', error },
              error: claudeError('CLAUDE_EXECUTION_FAILED', message),
            })
            this._closeTurn({ kind: 'error', error })
            await this._stopActiveQuery().catch(() => {})
          })()
        }, this.executionTimeoutMs)
        timer.unref?.()
      }
      this.pumpPromise = this._pump(record, turn)
      const outcome = await this.pendingTurn.promise
      await Promise.race([this.pumpPromise.catch(() => {}), sleep(PUMP_SETTLE_TIMEOUT_MS)])
      if (ctx.projection.openTurn !== null) this._closeTurn({ kind: 'completed' })
      return outcome
    } catch (error) {
      let reason
      if (ctx.disposing || ctx.disposed) {
        reason = { kind: 'aborted', reason: { kind: 'disposed' } }
      } else if (ctx.adapter?.state?.interrupted === true) {
        reason = { kind: 'aborted', reason: ctx.adapter.state.cancelReason ?? { kind: 'user' } }
      } else {
        const code = error?.code?.startsWith?.('CLAUDE_') === true ? error.code : 'CLAUDE_EXECUTION_FAILED'
        reason = { kind: 'error', error: { message: String(error?.message ?? error), code } }
      }
      if (!this.turnCompletedByEvent) {
        await this._disposeHostToolTurn()
        this._closeTurn(reason)
      }
      if (error?.code?.startsWith?.('CLAUDE_') === true) throw error
      const message = record?.redactText?.(String(error?.message ?? error)) ?? redactClaudeText(String(error?.message ?? error))
      throw claudeError('CLAUDE_EXECUTION_FAILED', `Claude turn failed: ${message}`, {
        cause: record?.sanitizeCause?.(error) ?? sanitizeClaudeCause(error),
      })
    } finally {
      clearTimeout(timer)
      await this._disposeHostToolTurn()
      this._settleInteractions('cancelled', { turnEnding: true })
      this.pendingTurn = undefined
      this.queryRecord = undefined
      this.turnAbortController = undefined
      this.activeTurnId = null
      this.turnClosed = true
      // Single-flight interrupt/cancel results belong to the turn that settled;
      // a later call on the idle session must produce a fresh no-op result.
      this.interruptPromise = undefined
      this.cancelPromise = undefined
      this.stopPromise = undefined
      this.turnDone?.resolve()
    }
  }

  async _stopActiveQuery() {
    if (this.stopPromise === undefined) this.stopPromise = this._doStopQuery()
    return this.stopPromise
  }

  async _doStopQuery() {
    const record = this.queryRecord
    const started = Date.now()
    let interruptError
    if (record !== undefined) {
      if (typeof record.interrupt === 'function') {
        try {
          await Promise.race([
            Promise.resolve(record.interrupt()).catch((error) => { interruptError = error }),
            sleep(INTERRUPT_CALL_TIMEOUT_MS),
          ])
        } catch (error) {
          interruptError = error
        }
      }
      try { record.abortController?.abort?.() } catch { /* ignore */ }
      try { record.close?.() } catch { /* ignore */ }
    }
    return { interruptError, elapsedMs: Date.now() - started }
  }

  async _waitForTurnIdle(timeoutMs) {
    if (this.turnDone === undefined) return true
    const settled = await Promise.race([
      this.turnDone.promise.then(() => true),
      sleep(timeoutMs).then(() => false),
    ])
    return settled
  }

  /** Runtime-level single-flight interrupt. */
  interrupt() {
    if (this.interruptPromise === undefined) this.interruptPromise = this._doInterrupt()
    return this.interruptPromise
  }

  async _doInterrupt() {
    const ctx = this.ctx
    const started = Date.now()
    if (this.activeTurnId === null) {
      return { interrupted: false, elapsedMs: 0 }
    }
    const cancelReason = { kind: 'user' }
    if (ctx.adapter?.state?.interrupted !== true) ctx.adapter?.markInterrupted(cancelReason)
    await ctx.approvalBridge?.settleAll('cancelled', { cause: cancelReason })
    try { this.hostToolTurn?.abort() } catch { /* ignore */ }
    if (this.queryRecord === undefined) {
      await this._disposeHostToolTurn()
      this._closeTurn({ kind: 'aborted', reason: cancelReason })
      return { interrupted: true, elapsedMs: Date.now() - started }
    }
    const stop = await this._stopActiveQuery()
    await this._waitForTurnIdle(CANCEL_SETTLE_TIMEOUT_MS)
    await this._disposeHostToolTurn()
    this._closeTurn({ kind: 'aborted', reason: cancelReason })
    if (stop.interruptError !== undefined) {
      ctx.adapter?.emitCanonical('driver.raw', {
        nativeType: 'driver.interrupt-failed',
        native: {
          runtime: 'claude-code',
          type: 'driver.interrupt-failed',
          raw: {
            message: this.queryRecord?.redactText?.(String(stop.interruptError?.message ?? stop.interruptError))
              ?? redactClaudeText(String(stop.interruptError?.message ?? stop.interruptError)),
          },
        },
      })
    }
    return { interrupted: true, elapsedMs: Date.now() - started }
  }

  /** DSH Agent-level cancel: settle approvals, stop runtime, close turn with cause. */
  cancel(cause = { kind: 'user' }, options = {}) {
    if (this.cancelPromise === undefined) this.cancelPromise = this._doCancel(cause, options)
    return this.cancelPromise
  }

  async _doCancel(cause) {
    const ctx = this.ctx
    const kind = cause?.kind ?? 'user'
    const abortReason = kind === 'disposed' ? { kind: 'disposed' }
      : kind === 'parent' ? { kind: 'parent' }
        : kind === 'hook' ? { kind: 'hook', reason: String(cause.reason ?? 'cancelled') }
          : { kind: 'user' }
    const started = Date.now()
    if (this.activeTurnId !== null) {
      ctx.adapter?.markInterrupted(abortReason)
      await ctx.approvalBridge?.settleAll('cancelled', { cause: abortReason })
      try { this.hostToolTurn?.abort() } catch { /* ignore */ }
      let stop = { interruptError: undefined }
      if (this.queryRecord !== undefined || this.pumpPromise !== undefined) {
        stop = await this._stopActiveQuery()
        await this._waitForTurnIdle(CANCEL_SETTLE_TIMEOUT_MS)
      }
      await this._disposeHostToolTurn()
      this._closeTurn({ kind: 'aborted', reason: abortReason })
      if (stop.interruptError !== undefined) {
        ctx.adapter?.emitCanonical('driver.raw', {
          nativeType: 'driver.interrupt-failed',
          native: {
            runtime: 'claude-code',
            type: 'driver.interrupt-failed',
            raw: {
            message: this.queryRecord?.redactText?.(String(stop.interruptError?.message ?? stop.interruptError))
              ?? redactClaudeText(String(stop.interruptError?.message ?? stop.interruptError)),
          },
          },
        })
      }
    }
    return { cancelled: true, cause: abortReason, elapsedMs: Date.now() - started }
  }

  /**
   * Steer the current active turn only (priority "now"). Never opens or reuses a
   * cross-turn query. Rejects explicitly when no query is live or the turn ends
   * before the SDK acknowledges the pushed SDKUserMessage.
   */
  async steer(input) {
    return this._deliverInteraction(input, 'steer')
  }

  /**
   * Inject context into the current active turn only (priority "later"). Does
   * not wake an idle session and never intrudes on a later turn's query.
   */
  async inject(input) {
    return this._deliverInteraction(input, 'inject')
  }

  async _deliverInteraction(input, mode) {
    const ctx = this.ctx
    if (ctx.disposing || ctx.disposed) throw canceledError()
    const capability = mode === 'steer' ? 'lifecycle.steer' : 'lifecycle.inject'
    if (this.activeTurnId === null || this.turnClosed || this.queryRecord === undefined
      || this.queryRecord.promptStream === undefined || typeof this.queryRecord.promptStream.push !== 'function') {
      throw new DriverCapabilityUnsupportedError(`Claude ${mode} requires the current active turn with a live prompt stream`, {
        details: { driverId: ctx.driverId, capability, activeTurnId: this.activeTurnId },
      })
    }
    const turnId = this.activeTurnId
    if (input?.turnId !== undefined && String(input.turnId) !== String(turnId)) {
      throw new DriverCapabilityUnsupportedError(`Claude ${mode} is scoped to the current active turn`, {
        details: { driverId: ctx.driverId, capability, turnId: input.turnId, activeTurnId: turnId },
      })
    }
    if (input?.signal?.aborted === true) throw canceledError('Claude interaction signal is already aborted')
    const canonicalMessage = toCanonicalUserMessage(input?.message ?? input?.text ?? '')
    const blocks = await convertCanonicalInputToClaudeBlocks(canonicalMessage, ctx.facade?.ctx ?? ctx.context, {
      signal: input?.signal ?? this.turnAbortController?.signal,
    })
    if (this.activeTurnId !== turnId || this.turnClosed || this.queryRecord === undefined) {
      throw new DriverCapabilityUnsupportedError(`Claude ${mode} target turn ended before delivery`, {
        details: { driverId: ctx.driverId, capability, activeTurnId: this.activeTurnId },
      })
    }
    const steerSeq = ++this.steerSeq
    const requestId = typeof input?.requestId === 'string' && input.requestId.length > 0 ? input.requestId : randomUUID()
    const deadlineMs = Number.isFinite(input?.deadlineMs) && input.deadlineMs > 0 ? input.deadlineMs : this.steerTimeoutMs
    const priority = mode === 'steer' ? 'now' : 'later'
    const entry = {
      requestId, turnId, steerSeq, mode, priority, status: 'delivering',
      createdAt: Date.now(), deadline: Date.now() + deadlineMs, deadlineMs,
    }
    this.interactions.set(requestId, entry)
    let timer
    let onAbort
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(claudeError('CLAUDE_STEER_TIMEOUT', `Claude ${mode} was not acknowledged before its deadline`, {
          details: { driverId: ctx.driverId, requestId, turnId, steerSeq, mode, deadlineMs },
        }))
      }, deadlineMs)
      timer.unref?.()
    })
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(canceledError(`Claude ${mode} was cancelled before delivery`))
      input?.signal?.addEventListener('abort', onAbort, { once: true })
    })
    try {
      await Promise.race([
        this.queryRecord.promptStream.push(blocks, {
          priority,
          origin: { kind: 'human' },
          metadata: { requestId, turnId, steerSeq, mode },
        }),
        deadline,
        aborted,
      ])
      entry.status = 'delivered'
      entry.deliveredAt = Date.now()
      ctx.adapter?.emitCanonical('input.steered', {
        turnId: String(turnId), steerSeq, mode, status: 'acknowledged',
        requestId, priority, message: canonicalMessage,
        origin: 'human', delivery: { priority, acknowledged: true },
      }, { runtime: 'claude-code', type: 'input.steered', id: requestId })
      return {
        delivered: true, requestId, turnId, steerSeq, mode, priority, message: canonicalMessage,
        delivery: { priority, origin: 'human', acknowledged: true },
      }
    } catch (error) {
      if (entry.status === 'delivering') {
        entry.status = error?.code === 'CLAUDE_STEER_TIMEOUT' ? 'timed-out' : 'cancelled'
        entry.error = String(error?.message ?? error)
        entry.settledAt = Date.now()
        try { this.queryRecord?.promptStream?.cancelPending?.((metadata) => metadata?.requestId === requestId) } catch { /* ignore */ }
        try {
          ctx.adapter?.emitCanonical('driver.raw', { nativeType: 'driver.interaction.settled' }, {
            runtime: 'claude-code', type: 'driver.interaction.settled', id: requestId,
            raw: { requestId, turnId, steerSeq, mode, status: entry.status },
          })
        } catch { /* contained */ }
      }
      if (error?.code === 'CLAUDE_STEER_TIMEOUT') throw error
      if (error instanceof DriverCapabilityUnsupportedError) throw error
      throw new DriverCapabilityUnsupportedError(`Claude ${mode} could not be delivered to the active turn: ` + String(error?.message ?? error), {
        details: { driverId: ctx.driverId, capability, requestId, turnId, steerSeq, activeTurnId: this.activeTurnId },
      })
    } finally {
      clearTimeout(timer)
      if (input?.signal !== undefined && onAbort !== undefined) input.signal.removeEventListener('abort', onAbort)
    }
  }

  /** Settle any not-yet-acknowledged mid-turn interactions; never leave them pending. */
  _settleInteractions(status = 'cancelled', detail = {}) {
    for (const [requestId, entry] of this.interactions) {
      if (entry.status !== 'delivering') continue
      try { this.queryRecord?.promptStream?.cancelPending?.((metadata) => metadata?.requestId === requestId) } catch { /* ignore */ }
      entry.status = status
      entry.settledAt = Date.now()
      entry.settleReason = detail?.reason?.kind ?? status
      try {
        this.ctx.adapter?.emitCanonical('driver.raw', { nativeType: 'driver.interaction.settled' }, {
          runtime: 'claude-code', type: 'driver.interaction.settled', id: requestId,
          raw: { requestId, turnId: entry.turnId, steerSeq: entry.steerSeq, mode: entry.mode, status },
        })
      } catch { /* contained */ }
    }
  }

  cancelForDispose() {
    return this.cancel({ kind: 'disposed' })
  }

  dispose() {
    return this.ctx.dispose()
  }

  snapshot() {
    return {
      driverId: this.ctx.driverId,
      runtimeId: this.ctx.runtimeId,
      dshSessionId: this.ctx.dshSessionId,
      nativeSessionId: this.ctx.nativeSessionId,
      activeTurnId: this.activeTurnId,
      turnCounter: this.turnCounter,
      queryActive: this.queryRecord !== undefined,
      canonicalCount: this.ctx.adapter?.canonicalEvents.length ?? 0,
      approvals: this.ctx.approvalBridge?.snapshot(),
      hostTools: this.hostToolTurn?.snapshot() ?? this.lastHostToolSnapshot ?? null,
      observedVersion: this.ctx.observedVersion,
      observedModel: this.ctx.observedModel,
      modelBinding: summarizeClaudeModelBinding(this.ctx.modelBinding) ?? null,
      ...(this.ctx.facade?.model?.ignoredPendingSelection === true ? { ignoredPendingSelection: true } : {}),
      steerSeq: this.steerSeq,
      interactions: [...this.interactions.values()].map((entry) => ({ ...entry })),
    }
  }
}
