/**
 * Claude Approval Bridge (M4-L1).
 *
 * DSH ApprovalService is the sole approval authority. `canUseTool` is only an
 * adapter: it asks ApprovalService for one closed outcome and maps that outcome
 * to the SDK's PermissionResult. This module never writes approval/asked or
 * approval/decided and never grants an `always` decision.
 */

import { randomUUID } from 'node:crypto'
import { PendingInteractionManager, ACTIVE_INTERACTION_STATUSES } from '../../runtime/pending-interaction-manager.mjs'

export const CLAUDE_OUTCOME_TO_DECISION = Object.freeze({
  'allowed-once': 'once',
  rejected: 'reject',
  cancelled: 'reject',
  unavailable: 'reject',
})

function isActive(entry) {
  return entry !== undefined && ACTIVE_INTERACTION_STATUSES.includes(entry.status)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function firstReason(options = {}) {
  const candidates = [options.title, options.decisionReason, options.description, options.blockedPath]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim().slice(0, 1000)
  }
  return undefined
}

export class ClaudeApprovalBridge {
  constructor(options = {}) {
    this.approval = options.approval
    this.facade = options.facade
    this.adapter = options.adapter
    this.context = options.context
    this.dshSessionId = options.dshSessionId
    this.nativeSessionId = options.nativeSessionId
    this.auditIds = []
    this.inFlight = new Map()
    this.mismatches = []
    this.disposed = false
    this.hostToolTurn = undefined
    this.questionBridge = options.questionBridge
    this.manager = new PendingInteractionManager({
      defaultTimeoutMs: options.timeoutMs ?? 60_000,
      onExpire: (entry) => this._expire(entry),
    })
    this.onSessionEvent = (session, event) => {
      if (session?.id === this.dshSessionId && event?.type === 'approval/asked') {
        this.auditIds.push({
          id: event.data.id,
          toolName: event.data.toolName,
          callId: event.data.callId,
        })
      }
    }
    this.context?.on?.('session/event', this.onSessionEvent)
  }

  _takeAuditId(entry) {
    if (this.auditIds.length === 0) return undefined
    let index = -1
    if (entry.callId !== undefined) {
      index = this.auditIds.findIndex((item) => item.callId === entry.callId && item.toolName === entry.toolName)
    }
    if (index < 0) index = this.auditIds.findIndex((item) => item.toolName === entry.toolName)
    if (index < 0) index = 0
    return this.auditIds.splice(index, 1)[0]?.id
  }

  _allow(input) {
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
      return { behavior: 'allow', updatedInput: input }
    }
    return { behavior: 'allow' }
  }

  _deny(message) {
    return { behavior: 'deny', message }
  }

  /** Bind the current turn's ClaudeHostToolTurn (snapshot-exact host guard). */
  bindHostToolTurn(hostToolTurn) {
    if (hostToolTurn === undefined || hostToolTurn === null) {
      this.hostToolTurn = undefined
      return
    }
    if (typeof hostToolTurn.isWireName !== 'function') {
      throw new TypeError('ClaudeApprovalBridge.bindHostToolTurn() requires a ClaudeHostToolTurn-like object')
    }
    this.hostToolTurn = hostToolTurn
  }

  clearHostToolTurn() {
    this.hostToolTurn = undefined
  }

  _isActiveHostToolWireName(toolName) {
    if (this.hostToolTurn === undefined || typeof toolName !== 'string' || toolName.length === 0) return false
    const projection = this.adapter?.projection
    if (projection?.turn !== undefined && projection?.turn !== null
      && this.hostToolTurn.turn !== undefined && this.hostToolTurn.turn !== projection.turn) {
      return false
    }
    try {
      return this.hostToolTurn.isWireName(toolName) === true
    } catch {
      return false
    }
  }

  /**
   * DSH's danger-full-access preset is sandbox=danger-full-access +
   * approval=never: native DSH tools execute without an approval prompt.
   * Claude's canUseTool is its only permission boundary, so mirror that
   * policy here instead of sending the call to an ApprovalService that would
   * auto-reject under `never` ("Denied by DSH approval").
   */
  _isFullAccessSession() {
    try {
      const session = this.facade?.session
      if (session === undefined || session === null || typeof session.snapshotEvents !== 'function') return false
      let sandbox
      let approval
      for (const event of session.snapshotEvents()) {
        if (event?.type === 'sandbox/mode') sandbox = event.data?.mode
        else if (event?.type === 'approval/policy') approval = event.data?.policy
      }
      return sandbox === 'danger-full-access' && approval === 'never'
    } catch { return false }
  }

  /**
   * SDK `canUseTool` callback. Always resolves with a PermissionResult (fail
   * closed); it never lets the SDK continue after a rejected/cancelled/timeout
   * approval.
   *
   * Host tools are already authorized in Claude's transport layer through
   * `allowedTools`; if the SDK still calls canUseTool for a wire name that
   * belongs to the exact active turn snapshot, return allow here WITHOUT
   * touching DSH ApprovalService. The real DSH approval runs later inside
   * `ctx.tools.execute`. Any other name (including forged/stale mcp__dsh__
   * names) follows the original native approval flow.
   */
  async canUseTool(toolName, input, options = {}) {
    if (this.disposed) return this._deny('Claude runtime is disposed')
    const projection = this.adapter?.projection
    if (projection?.openTurn === null || projection?.openTurn === undefined) {
      return this._deny('DSH turn is not open for approval')
    }
    if (this._isActiveHostToolWireName(toolName)) {
      return { behavior: 'allow' }
    }
    if (toolName === 'AskUserQuestion' && this.questionBridge !== undefined) {
      return this.questionBridge.ask(input, options)
    }
    if (this._isFullAccessSession()) return this._allow(input)
    if (this.approval === undefined || typeof this.approval.request !== 'function') {
      return this._deny('DSH ApprovalService is unavailable')
    }
    const nativeRequestId = nonEmptyString(options.requestId) ?? nonEmptyString(options.toolUseID) ?? randomUUID()
    const existing = this.manager.getByNativeRequestId(nativeRequestId)
    if (existing !== undefined) {
      if (!isActive(existing)) return existing.response?.permissionResult ?? this._deny('Approval already settled')
      const pending = this.inFlight.get(existing.interactionId)
      return pending ?? this._deny('Duplicate approval request')
    }
    const callId = nonEmptyString(options.toolUseID)
    const reason = firstReason(options)
    const entry = this.manager.create({
      interactionId: randomUUID(),
      dshSessionId: this.dshSessionId,
      nativeSessionId: this.nativeSessionId,
      nativeRequestId,
      interactionType: 'approval',
      turn: projection.turn ?? 0,
      toolName: nonEmptyString(toolName) ?? 'unknown',
      callId,
      ...(reason === undefined ? {} : { reason }),
    })
    const promise = this._drive(entry, input)
    this.inFlight.set(entry.interactionId, promise)
    void promise.finally(() => this.inFlight.delete(entry.interactionId)).catch(() => {})
    return promise
  }

  async _drive(entry, input) {
    try {
      this.manager.transition(entry.interactionId, 'awaiting_dsh')
      let outcome
      try {
        outcome = await this.approval.request({
          agent: this.facade,
          toolName: entry.toolName,
          ...(entry.callId === undefined ? {} : { callId: entry.callId }),
          ...(entry.reason === undefined ? {} : { reason: entry.reason }),
          signal: entry.controller.signal,
        })
      } catch (error) {
        if (!isActive(entry)) return entry.response?.permissionResult ?? this._deny('Approval cancelled')
        this.manager.settle(entry.interactionId, 'orphaned', { error: String(error?.message ?? error) })
        return this._deny('DSH approval request failed')
      }
      entry.dshApprovalRequestId = this._takeAuditId(entry)
      if (!isActive(entry)) {
        return entry.response?.permissionResult ?? this._deny('Approval cancelled')
      }
      const allowed = outcome === 'allowed-once'
      const decision = allowed ? 'once' : 'reject'
      const permissionResult = allowed
        ? this._allow(input)
        : this._deny(
          outcome === 'rejected' ? 'Denied by DSH approval'
            : outcome === 'unavailable' ? 'DSH approval is unavailable'
              : 'Approval cancelled',
        )
      this.manager.transition(entry.interactionId, 'responding', {
        outcome,
        decision,
        dshApprovalRequestId: entry.dshApprovalRequestId,
        response: { outcome, decision, dshApprovalRequestId: entry.dshApprovalRequestId, permissionResult },
      })
      try {
        this.adapter?.emitCanonical?.('tool.approval.resolved', {
          requestId: entry.interactionId,
          nativeRequestId: entry.nativeRequestId,
          toolName: entry.toolName,
          origin: 'native',
          outcome,
          decision,
        }, { runtime: 'claude-code', type: 'can_use_tool' })
      } catch { /* diagnostics are contained */ }
      if (isActive(entry)) {
        this.manager.settle(entry.interactionId, allowed ? 'approved' : 'rejected', {
          outcome,
          decision,
          dshApprovalRequestId: entry.dshApprovalRequestId,
          permissionResult,
        })
      }
      return permissionResult
    } catch (error) {
      if (isActive(entry)) {
        this.manager.settle(entry.interactionId, 'orphaned', { error: String(error?.message ?? error) })
        return this._deny('Approval bridge error')
      }
      return entry.response?.permissionResult ?? this._deny('Approval cancelled')
    }
  }

  async _expire(entry) {
    if (!isActive(entry)) return
    const permissionResult = { behavior: 'deny', message: 'DSH approval timed out' }
    this.manager.settle(entry.interactionId, 'expired', { outcome: 'cancelled', decision: 'reject', permissionResult })
    try { entry.controller.abort() } catch { /* ignore */ }
    try {
      this.adapter?.emitCanonical?.('tool.approval.resolved', {
        requestId: entry.interactionId,
        nativeRequestId: entry.nativeRequestId,
        toolName: entry.toolName,
        origin: 'native',
        outcome: 'cancelled',
        decision: 'reject',
        reason: 'timeout',
      }, { runtime: 'claude-code', type: 'can_use_tool.timeout' })
    } catch { /* contained */ }
  }

  recordMismatch(detail) {
    this.mismatches.push({ at: Date.now(), dshSessionId: this.dshSessionId, ...detail })
    try {
      this.adapter?.emitCanonical?.('driver.raw', {
        nativeType: 'driver.interaction-mismatch',
        native: { runtime: 'claude-code', type: 'driver.interaction-mismatch', raw: detail },
      })
    } catch { /* contained */ }
  }

  /** Must be awaited before closing a turn so no approval outlives it. */
  async settleAll(status = 'cancelled', response = {}) {
    try { await this.questionBridge?.settleAll(status) } catch { /* contained */ }
    const entries = await this.manager.settleAll(status, response)
    if (this.inFlight.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.inFlight.values()]),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ])
    }
    return entries
  }

  snapshot() {
    return {
      active: this.manager.active().map((entry) => ({
        interactionId: entry.interactionId,
        dshSessionId: entry.dshSessionId,
        nativeSessionId: entry.nativeSessionId,
        nativeRequestId: entry.nativeRequestId,
        dshApprovalRequestId: entry.dshApprovalRequestId,
        interactionType: entry.interactionType,
        status: entry.status,
        turn: entry.turn,
        callId: entry.callId,
        toolName: entry.toolName,
        createdAt: entry.createdAt,
        deadline: entry.deadline,
      })),
      inFlight: this.inFlight.size,
      mismatches: [...this.mismatches],
      hostToolGuard: {
        bound: this.hostToolTurn !== undefined,
        turn: this.hostToolTurn?.turn ?? null,
      },
      ...(this.questionBridge === undefined ? {} : { questions: this.questionBridge.snapshot() }),
    }
  }

  async dispose() {
    if (this.disposed) return Promise.resolve()
    this.disposed = true
    this.hostToolTurn = undefined
    try { await this.questionBridge?.dispose() } catch { /* contained */ }
    if (this.onSessionEvent !== undefined) this.context?.off?.('session/event', this.onSessionEvent)
    return this.settleAll('cancelled', { disposed: true })
  }
}
