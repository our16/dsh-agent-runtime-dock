/**
 * ACP Session Runtime for main DSH Sessions. One DSH Session binds one native
 * ACP session; each DSH turn sends exactly one ACP session/prompt and waits for
 * the prompt response before closing the DSH turn. Streamed ACP updates are
 * normalized into canonical events and projected through the shared DSH
 * projection. No second Agent Loop is implemented here.
 */

import { StandardDriverRuntime } from '../standard-driver.mjs'
import { DriverCapabilityUnsupportedError } from '../../errors.mjs'
import { acpError, ACP_ERROR_CODES } from './errors.mjs'
import { AcpEventAdapter, createAcpProjection } from './event-adapter.mjs'
import { AcpApprovalBridge } from './approval.mjs'
import { AcpQuestionBridge } from './question.mjs'
import { AcpClientServices } from './client-services.mjs'
import { resolveAcpModelId } from './model-selection.mjs'
import { convertCanonicalInputToAcpPrompt, toCanonicalUserMessage } from './input.mjs'
import { effectiveAcpCapabilities } from './capabilities.mjs'

const CANCEL_SETTLE_EXTRA_MS = 100
const DISPOSE_SETTLE_MS = 2500

function sleep(ms) {
  return new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.() })
}

function normalizeCancelReason(cause) {
  const kind = cause?.kind ?? 'user'
  if (kind === 'disposed') return { kind: 'disposed' }
  if (kind === 'parent') return { kind: 'parent' }
  if (kind === 'hook') return { kind: 'hook', reason: String(cause.reason ?? 'cancelled') }
  return { kind: 'user' }
}

function outcomeFromStopReason(raw, fallbackReason) {
  if (raw === 'cancelled') return { reason: { kind: 'aborted', reason: fallbackReason } }
  if (raw === 'end_turn') return { reason: { kind: 'completed' } }
  if (raw === 'max_tokens') return { reason: { kind: 'max-tokens' } }
  if (raw === 'refusal') return { reason: { kind: 'blocked' } }
  if (raw === 'max_turn_requests') return { reason: { kind: 'blocked' } }
  return {
    reason: {
      kind: 'error',
      error: { message: `ACP returned unknown stopReason ${JSON.stringify(raw)}`, code: 'ACP_EXECUTION_FAILED' },
    },
  }
}

export class AcpRuntimeContext {
  constructor(input) {
    this.dshSessionId = input.dshSessionId
    this.driverId = input.driverId
    this.coreId = input.coreId
    this.runtimeId = input.runtimeId
    this.manager = input.manager
    this.nativeSessionId = input.nativeSessionId
    this.cwd = input.cwd
    this.approvalService = input.approvalService
    this.context = input.context
    this.onDisposed = input.onDisposed
    this.facade = undefined
    this.projection = undefined
    this.adapter = undefined
    this.approvalBridge = undefined
    this.questionBridge = undefined
    this.clientServices = undefined
    this.hostToolBridge = undefined
    this.runtime = undefined
    this.link = undefined
    this.link = undefined
    this.unregisterChannel = undefined
    this.turnAbort = undefined
    this.availableModels = Array.isArray(input.availableModels) ? input.availableModels : []
    this.currentModelId = input.currentModelId
    this.secrets = Array.isArray(input.secrets) ? input.secrets : []
    this.appendRecord = undefined
    this.hooks = input.hooks ?? {}
    this.disposing = false
    this.disposed = false
    this.disposePromise = undefined
    this.effectiveCapabilities = undefined
    this.disposeAgent = undefined
  }

  async runHook(name, payload) {
    const value = this.hooks?.[name]
    const list = Array.isArray(value) ? value : (value === undefined ? [] : [value])
    for (const hook of list) {
      if (typeof hook !== 'function') continue
      try { await hook(payload) } catch { /* observer hooks must not break the turn */ }
    }
  }

  attachFacade(facade) {
    this.facade = facade
    const negotiated = effectiveAcpCapabilities(this.manager?.connection?.capabilities)
    this.effectiveCapabilities = negotiated
    this.projection = createAcpProjection({
      session: facade.session,
      dispatch: facade.dispatch,
      provider: this.coreId,
      model: 'acp',
      secrets: this.secrets,
      ...(this.appendRecord === undefined ? {} : { appendRecord: this.appendRecord }),
    })
    this.adapter = new AcpEventAdapter({
      sessionId: this.dshSessionId,
      driverId: this.driverId,
      nativeSessionId: this.nativeSessionId,
      projection: this.projection,
      secrets: this.secrets,
    })
    this.approvalBridge = new AcpApprovalBridge({
      approval: this.approvalService,
      agent: facade,
      dshSessionId: this.dshSessionId,
      nativeSessionId: this.nativeSessionId,
      permissionMode: 'inherit',
    })
    this.questionBridge = new AcpQuestionBridge({
      ctx: this.context,
      agent: facade,
    })
    this.clientServices = new AcpClientServices({
      facade,
      approval: this.approvalService,
      cwd: this.cwd,
    })
    this.unregisterChannel = this.manager.registerChannel(this.nativeSessionId, {
      onUpdate: (params) => {
        if (this.runtime?.activeTurnId !== null
          && this.runtime?.activeTurnId !== undefined
          && this.runtime?.turnClosed === false) {
          this.adapter?.handleUpdate(params)
        }
      },
      onPermission: (params) => {
        if (this.runtime?.activeTurnId === null || this.runtime?.activeTurnId === undefined) {
          return { outcome: 'cancelled' }
        }
        return this.approvalBridge.request(params, this.turnAbort?.signal)
      },
      onQuestion: (params) => {
        if (this.runtime?.activeTurnId === null || this.runtime?.activeTurnId === undefined) {
          return { action: 'decline' }
        }
        return this.questionBridge.ask(params)
      },
      onClientRequest: (method, params) => this.clientServices.handle(method, params),
    })
    return this
  }

  dispose() {
    if (this.disposePromise === undefined) this.disposePromise = this._disposeOnce()
    return this.disposePromise
  }

  async _disposeOnce() {
    if (this.disposed) return
    this.disposing = true
    try { this.questionBridge?.dispose() } catch { /* ignore */ }
    try { await this.clientServices?.dispose?.() } catch { /* ignore */ }
    try { this.approvalBridge?.dispose() } catch { /* ignore */ }
    try { this.unregisterChannel?.() } catch { /* ignore */ }
    this.unregisterChannel = undefined
    try { await this.hostToolBridge?.dispose?.() } catch { /* ignore */ }
    this.hostToolBridge = undefined
    if (typeof this.nativeSessionId === 'string' && this.nativeSessionId.length > 0) {
      try {
        await this.manager.closeSession(this.nativeSessionId, { closeNative: true })
      } catch { /* cleanup is best effort */ }
    }
    this.disposed = true
    try { this.onDisposed?.() } catch { /* ignore */ }
  }
}

export class AcpSessionRuntime extends StandardDriverRuntime {
  constructor(context, options = {}) {
    super({ driverId: context.driverId, runtimeId: context.runtimeId, sessionId: context.dshSessionId })
    this.ctx = context
    this.executionTimeoutMs = options.executionTimeoutMs ?? context.manager?.core?.timeouts?.executionMs ?? 0
    this.cancelTimeoutMs = options.cancelTimeoutMs ?? context.manager?.core?.timeouts?.cancelMs ?? 2000
    this.turnCounter = 0
    this.activeTurnId = null
    this.turnClosed = true
    this.cancelRequested = false
    this.cancelReason = { kind: 'user' }
    this.cancelPromise = undefined
    this.pendingTurn = undefined
    this.turnDone = undefined
    this.promptPromise = undefined
    this.steerQueue = []
    this.disposePromise = undefined
  }

  _beginTurn(turn, canonicalMessage) {
    this.activeTurnId = turn
    this.turnClosed = false
    this.cancelRequested = false
    this.cancelReason = { kind: 'user' }
    this.cancelPromise = undefined
    this.ctx.projection.beginTurn(turn, canonicalMessage)
    this.ctx.adapter.beginTurn(turn, { messageId: `acp_msg_${turn}`, reasoningId: `acp_reasoning_${turn}` })
    this.steerQueue = []
    this.pendingTurn = Promise.withResolvers()
    this.turnDone = Promise.withResolvers()
    void this.pendingTurn.promise.catch(() => {})
    this.ctx.turnAbort = new AbortController()
  }

  _settleTurn(turn, outcome) {
    if (this.activeTurnId !== turn || this.turnClosed) return false
    this.turnClosed = true
    void Promise.resolve(this.ctx.runHook('afterTurn', { turn, reason: outcome.reason })).catch(() => {})
    try { this.ctx.projection.afterNativeStepStreamed?.() } catch { /* projection errors must not leak */ }
    try { this.ctx.projection.endTurn(outcome.reason) } catch { /* projection errors must not leak */ }
    const pending = this.pendingTurn
    this.pendingTurn = undefined
    if (outcome.error !== undefined) pending?.reject(outcome.error)
    else pending?.resolve({ ok: outcome.result?.ok === true, reason: outcome.reason })
    this.turnDone?.resolve()
    return true
  }

  async send(input) {
    if (this.ctx.disposing || this.ctx.disposed) {
      throw acpError(ACP_ERROR_CODES.DISPOSED, 'ACP runtime is disposed')
    }
    if (this.activeTurnId !== null) {
      throw acpError(ACP_ERROR_CODES.EXECUTION_FAILED, 'An active turn already exists for this ACP session')
    }
    const canonicalMessage = toCanonicalUserMessage(input?.message ?? input?.text ?? '')
    const connection = this.ctx.manager?.connection
    if (connection === undefined || !connection.ready) {
      throw acpError(ACP_ERROR_CODES.CONNECTION_CLOSED, 'ACP connection is not ready')
    }
    const caps = this.ctx.effectiveCapabilities ?? effectiveAcpCapabilities(connection.capabilities)
    let promptBlocks
    try {
      promptBlocks = await convertCanonicalInputToAcpPrompt(canonicalMessage, this.ctx.facade?.ctx ?? this.ctx.context, {
        capabilities: caps,
        driverId: this.ctx.driverId,
        signal: this.ctx.turnAbort?.signal,
      })
    } catch (error) {
      throw error
    }
    const selection = this.ctx.facade?.model?.current?.()
    if (selection !== undefined) {
      const modelId = resolveAcpModelId(selection, this.ctx.manager?.core, this.ctx.availableModels)
      if (modelId !== undefined && modelId !== this.ctx.currentModelId) {
        try {
          await connection.setModel(this.ctx.nativeSessionId, modelId)
          this.ctx.currentModelId = modelId
        } catch (error) {
          throw acpError(
            ACP_ERROR_CODES.MODEL_SELECTION_FAILED,
            'ACP model selection could not be applied: ' + String(error?.message ?? error),
            { cause: error, details: { causeCode: 'MODEL_SELECTION_FAILED', modelId } },
          )
        }
      }
      if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort.length > 0
        && selection.reasoningEffort !== this.ctx.currentReasoningEffort) {
        const configId = this.ctx.manager?.core?.models?.effortConfigId ?? 'reasoning_effort'
        try {
          await connection.setConfigOption(this.ctx.nativeSessionId, configId, { value: selection.reasoningEffort })
          this.ctx.currentReasoningEffort = selection.reasoningEffort
        } catch (error) {
          throw acpError(
            ACP_ERROR_CODES.MODEL_SELECTION_FAILED,
            'ACP reasoning effort could not be applied: ' + String(error?.message ?? error),
            { cause: error, details: { causeCode: 'MODEL_SELECTION_FAILED', configId } },
          )
        }
      }
    }
    const turn = ++this.turnCounter
    this._beginTurn(turn, canonicalMessage)
    try {
      await this.ctx.runHook('beforeTurn', { turn, sessionId: this.ctx.dshSessionId })
      void this._driveTurn(turn, promptBlocks).catch((error) => {
        if (this.activeTurnId !== turn || this.turnClosed) return
        const message = String(error?.message ?? error)
        const failure = acpError(ACP_ERROR_CODES.EXECUTION_FAILED, `ACP turn failed: ${message}`, { cause: error })
        this._settleTurn(turn, {
          error: failure,
          reason: { kind: 'error', error: { message, code: 'ACP_EXECUTION_FAILED' } },
        })
      })
      const outcome = await this.pendingTurn.promise
      return outcome
    } finally {
      if (this.activeTurnId === turn && !this.turnClosed) {
        this._settleTurn(turn, {
          result: { ok: false },
          reason: { kind: 'aborted', reason: this.cancelReason },
        })
      }
      this.activeTurnId = null
      this.turnClosed = true
      this.promptPromise = undefined
      this.ctx.turnAbort = undefined
      this.cancelRequested = false
      this.steerQueue = []
    }
  }

  async _promptOnce(blocks) {
    const connection = this.ctx.manager?.connection
    if (connection === undefined || !connection.ready) {
      throw acpError(ACP_ERROR_CODES.CONNECTION_CLOSED, 'ACP connection is not ready')
    }
    const timeoutMs = Number.isFinite(this.executionTimeoutMs) && this.executionTimeoutMs > 0
      ? this.executionTimeoutMs
      : undefined
    return connection.prompt(this.ctx.nativeSessionId, blocks, {
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    })
  }

  async _driveTurn(turn, firstBlocks) {
    let blocks = firstBlocks
    while (this.activeTurnId === turn && !this.turnClosed) {
      let response
      let failure
      try {
        response = await this._promptOnce(blocks)
      } catch (error) {
        failure = error
      }
      if (this.activeTurnId !== turn || this.turnClosed) return
      if (this.cancelRequested || failure?.details?.cancelled === true) {
        this._settleTurn(turn, {
          result: { ok: false },
          reason: { kind: 'aborted', reason: this.cancelReason },
        })
        return
      }
      if (failure !== undefined) {
        const message = String(failure?.message ?? failure)
        try {
          this.ctx.adapter.emitCanonical('agent.error', {
            turn,
            step: this.ctx.adapter?.state?.step ?? 1,
            error: { message, code: 'ACP_EXECUTION_FAILED' },
          }, { runtime: 'acp', type: 'session/prompt' })
        } catch { /* contained */ }
        const wrapped = acpError(ACP_ERROR_CODES.EXECUTION_FAILED, `ACP turn failed: ${message}`, { cause: failure })
        this._settleTurn(turn, {
          error: wrapped,
          reason: { kind: 'error', error: { message, code: 'ACP_EXECUTION_FAILED' } },
        })
        return
      }
      const mapped = outcomeFromStopReason(response?.stopReason, this.cancelReason)
      this.ctx.adapter.recordStopReason(response?.stopReason)
      if (mapped.reason.kind !== 'completed') {
        this._settleTurn(turn, {
          result: { ok: false },
          reason: mapped.reason,
        })
        return
      }
      const next = this.steerQueue.shift()
      if (next === undefined) {
        this._settleTurn(turn, {
          result: { ok: true },
          reason: { kind: 'completed' },
        })
        return
      }
      try { this.ctx.projection.afterNativeStepStreamed?.() } catch { /* ignore */ }
      try { this.ctx.projection.beforeNativeStep?.() } catch { /* ignore */ }
      this.ctx.adapter?.beginStep?.()
      blocks = next.blocks
    }
  }

  async _deliverInteraction(input, mode) {
    if (this.ctx.disposing || this.ctx.disposed) {
      throw acpError(ACP_ERROR_CODES.DISPOSED, 'ACP runtime is disposed')
    }
    if (this.activeTurnId === null || this.activeTurnId === undefined || this.turnClosed) {
      throw new DriverCapabilityUnsupportedError(`ACP ${mode} requires an active turn`, {
        details: { driverId: this.ctx.driverId, capability: mode === 'steer' ? 'lifecycle.steer' : 'lifecycle.inject' },
      })
    }
    const connection = this.ctx.manager?.connection
    if (connection === undefined || !connection.ready) {
      throw acpError(ACP_ERROR_CODES.CONNECTION_CLOSED, 'ACP connection is not ready')
    }
    const canonicalMessage = toCanonicalUserMessage(input?.message ?? input?.text ?? '')
    const caps = this.ctx.effectiveCapabilities ?? effectiveAcpCapabilities(connection.capabilities)
    const blocks = await convertCanonicalInputToAcpPrompt(canonicalMessage, this.ctx.facade?.ctx ?? this.ctx.context, {
      capabilities: caps,
      driverId: this.ctx.driverId,
    })
    this.steerQueue.push({ mode, blocks })
    return { accepted: true, mode, queued: true }
  }

  async steer(input) {
    return this._deliverInteraction(input, 'steer')
  }

  async inject(input) {
    return this._deliverInteraction(input, 'inject')
  }

  cancel(cause = { kind: 'user' }, options = {}) {
    if (this.cancelPromise !== undefined) return this.cancelPromise
    this.cancelPromise = this._doCancel(cause, options)
    return this.cancelPromise
  }

  async _doCancel(cause) {
    const reason = normalizeCancelReason(cause)
    const turn = this.activeTurnId
    if (turn === null) return { cancelled: true, cause: reason, settled: true }
    this.cancelRequested = true
    this.cancelReason = reason
    this.ctx.adapter?.markInterrupted(reason)
    try { this.ctx.turnAbort?.abort(new Error('ACP turn cancelled')) } catch { /* ignore */ }
    try { this.ctx.approvalBridge?.abortAll('turn cancelled') } catch { /* ignore */ }
    try { this.ctx.questionBridge?.cancelAll() } catch { /* ignore */ }
    try { this.ctx.manager.connection?.cancel(this.ctx.nativeSessionId) } catch { /* ignore */ }
    const timeoutMs = Number.isFinite(this.cancelTimeoutMs) && this.cancelTimeoutMs > 0 ? this.cancelTimeoutMs : 2000
    const settled = await Promise.race([
      this.turnDone?.promise.then(() => true) ?? Promise.resolve(false),
      sleep(timeoutMs + CANCEL_SETTLE_EXTRA_MS).then(() => false),
    ])
    if (!settled && this.activeTurnId === turn && !this.turnClosed) {
      this._settleTurn(turn, {
        result: { ok: false },
        reason: { kind: 'aborted', reason },
      })
    }
    return { cancelled: true, cause: reason, settled: settled || this.turnClosed, waitedMs: timeoutMs }
  }

  cancelForDispose() {
    return this.cancel({ kind: 'disposed' })
  }

  dispose() {
    if (this.disposePromise === undefined) this.disposePromise = this._disposeOnce()
    return this.disposePromise
  }

  async _disposeOnce() {
    if (this.ctx.disposed) return
    try {
      await Promise.race([this.cancelForDispose(), sleep(DISPOSE_SETTLE_MS)])
    } catch { /* ignore */ }
    await this.ctx.dispose()
  }

  snapshot() {
    return {
      driverId: this.ctx.driverId,
      runtimeId: this.ctx.runtimeId,
      coreId: this.ctx.coreId,
      dshSessionId: this.ctx.dshSessionId,
      nativeSessionId: this.ctx.nativeSessionId,
      activeTurnId: this.activeTurnId,
      turnCounter: this.turnCounter,
      steerQueued: this.steerQueue.length,
      canonicalCount: this.ctx.adapter?.canonicalEvents.length ?? 0,
      invalidCanonicalCount: this.ctx.adapter?.invalidCanonicalEvents.length ?? 0,
      adapter: this.ctx.adapter?.snapshot(),
      approvals: this.ctx.approvalBridge?.snapshot(),
      protocolVersion: this.ctx.manager?.connection?.negotiatedProtocolVersion,
    }
  }
}
