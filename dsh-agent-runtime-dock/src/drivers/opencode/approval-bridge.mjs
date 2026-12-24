/**
 * OpenCode Approval Bridge (M3-B2.2).
 * DSH ApprovalService is the sole authority for approval lifecycle; this
 * bridge only maps OpenCode permission.asked / permission.replied and replies.
 * Never writes approval/asked or approval/decided, never emits `always`.
 */

import { randomUUID } from 'node:crypto'
import { PendingInteractionManager, ACTIVE_INTERACTION_STATUSES } from '../../runtime/pending-interaction-manager.mjs'

export const OUTCOME_TO_DECISION = Object.freeze({
  'allowed-once': 'once',
  rejected: 'reject',
  cancelled: 'reject',
  unavailable: 'reject',
})

export class OpenCodeApprovalBridge {
  constructor(options = {}) {
    this.client = options.client
    this.stream = options.stream
    this.adapter = options.adapter
    this.approval = options.approval
    this.facade = options.facade
    this.dshSessionId = options.dshSessionId
    this.nativeSessionId = options.nativeSessionId
    this.context = options.context
    this.auditIds = []
    this.inFlight = new Map()
    this.mismatches = []
    this.isHostToolPermission = options.isHostToolPermission ?? (() => false)
    this.autoAllowedHostPermissions = []
    this._autoAllowedHostPermissionIds = new Set()
    this.disposed = false
    this.manager = new PendingInteractionManager({
      defaultTimeoutMs: options.timeoutMs ?? 60_000,
      onExpire: (entry) => this._expire(entry),
    })
    this.onSessionEvent = (session, event) => {
      if (session?.id === this.dshSessionId && event?.type === 'approval/asked') {
        this.auditIds.push(event.data.id)
      }
    }
    this.context?.on?.('session/event', this.onSessionEvent)
  }

  async handleApprovalRequired(canonical) {
    if (this.disposed) return undefined
    const payload = canonical?.payload ?? {}
    const nativeRequestId = payload.requestId
    if (typeof nativeRequestId !== 'string' || nativeRequestId.length === 0) return undefined
    // Host Tool namespace (dsh_<rawName>): OpenCode may ask permission under a
    // wildcard ask rule, but DSH ApprovalService is the ONLY approval authority
    // for host tools. Answer transport-level once without creating approval/asked.
    if (this.isHostToolPermission?.(payload.toolName) === true) {
      if (!this._autoAllowedHostPermissionIds.has(nativeRequestId)) {
        this._autoAllowedHostPermissionIds.add(nativeRequestId)
        const record = { nativeRequestId, toolName: payload.toolName, decision: 'once', at: Date.now() }
        this.autoAllowedHostPermissions.push(record)
        try {
          this.adapter?.emitCanonical?.('driver.raw', {
            nativeType: 'host-tool.permission-auto-allowed',
            native: { runtime: 'opencode', type: 'host-tool.permission-auto-allowed', raw: record },
          })
        } catch { /* diagnostics are contained */ }
        await this._reply(nativeRequestId, 'once').catch((error) => {
          this.recordMismatch({ nativeRequestId, reason: 'HOST_TOOL_AUTO_ALLOW_FAILED', message: String(error?.message ?? error) })
        })
      }
      return undefined
    }
    if (this.manager.getByNativeRequestId(nativeRequestId) !== undefined) return undefined
    const projection = this.adapter?.projection
    const turn = projection?.turn ?? 0
    if (projection?.openTurn === null || projection?.openTurn === undefined) {
      // Late ask outside an open turn: reject directly without ctx.approval.request.
      await this._reply(nativeRequestId, 'reject', 'TURN_CLOSED').catch(() => {})
      return undefined
    }
    if (this.approval === undefined || typeof this.approval.request !== 'function') {
      await this._reply(nativeRequestId, 'reject', 'APPROVAL_UNAVAILABLE').catch(() => {})
      return undefined
    }
    const raw = canonical.native?.raw?.data ?? {}
    const entry = this.manager.create({
      interactionId: randomUUID(),
      dshSessionId: this.dshSessionId,
      nativeSessionId: this.nativeSessionId,
      nativeRequestId,
      interactionType: 'approval',
      turn,
      toolName: payload.toolName ?? 'unknown',
      resources: Array.isArray(payload.input) ? payload.input : [],
      callId: raw.source?.id,
      messageId: raw.source?.messageID,
      reason: raw.message,
    })
    const promise = this._drive(entry)
    this.inFlight.set(entry.interactionId, promise)
    void promise.finally(() => this.inFlight.delete(entry.interactionId))
    return promise
  }

  async _drive(entry) {
    try {
      this.manager.transition(entry.interactionId, 'awaiting_dsh')
      const outcome = await this.approval.request({
        agent: this.facade,
        toolName: entry.toolName,
        ...(entry.callId === undefined ? {} : { callId: entry.callId }),
        ...(entry.reason === undefined ? {} : { reason: entry.reason }),
        signal: entry.controller.signal,
      })
      const dshApprovalRequestId = this.auditIds.shift()
      entry.dshApprovalRequestId = dshApprovalRequestId
      const decision = OUTCOME_TO_DECISION[outcome] ?? 'reject'
      if (!ACTIVE_INTERACTION_STATUSES.includes(entry.status)) return
      this.manager.transition(entry.interactionId, 'responding', { outcome, decision, dshApprovalRequestId, response: { outcome, decision, dshApprovalRequestId } })
      await this._reply(entry.nativeRequestId, decision)
      this.adapter?.emitCanonical('tool.approval.resolved', {
        requestId: entry.interactionId,
        nativeRequestId: entry.nativeRequestId,
        toolName: entry.toolName,
        origin: 'native',
        outcome,
        decision,
      }, { runtime: 'opencode', type: 'permission.replied' })
      if (ACTIVE_INTERACTION_STATUSES.includes(entry.status)) {
        this.manager.settle(entry.interactionId, decision === 'once' ? 'approved' : 'rejected', { outcome, decision, dshApprovalRequestId })
      }
    } catch (error) {
      if (ACTIVE_INTERACTION_STATUSES.includes(entry.status) && !this.disposed) {
        await this._reply(entry.nativeRequestId, 'reject', 'APPROVAL_BRIDGE_ERROR').catch(() => {})
        this.manager.settle(entry.interactionId, 'orphaned', { error: String(error?.message ?? error) })
      }
    }
  }

  async _expire(entry) {
    if (!ACTIVE_INTERACTION_STATUSES.includes(entry.status)) return
    this.manager.settle(entry.interactionId, 'expired', { outcome: 'cancelled', decision: 'reject' })
    try { entry.controller.abort() } catch { /* ignore */ }
    await this._reply(entry.nativeRequestId, 'reject', 'APPROVAL_TIMEOUT').catch(() => {})
  }

  async _reply(nativeRequestId, decision, message) {
    if (this.client === undefined || this.disposed) return undefined
    if (decision !== 'once' && decision !== 'reject') throw new Error('approval decision must be once or reject')
    try {
      return await this.client.replyPermission(this.nativeSessionId, nativeRequestId, decision, message)
    } catch (error) {
      // 404 means the native request was already settled; reconcile via SSE.
      if (error?.details?.status === 404) {
        this.recordMismatch({ nativeRequestId, reason: 'ALREADY_SETTLED', status: error?.details?.status })
        return undefined
      }
      throw error
    }
  }

  onPermissionReplied(canonical) {
    const nativeRequestId = canonical?.payload?.requestId
    const entry = typeof nativeRequestId === 'string' ? this.manager.getByNativeRequestId(nativeRequestId) : undefined
    if (entry === undefined) return
    const reply = canonical.payload?.nativeReply
    const expected = OUTCOME_TO_DECISION[entry.response?.outcome] ?? 'reject'
    if (reply !== expected && reply !== 'once' && reply !== 'reject') {
      this.recordMismatch({ nativeRequestId, reply, expected })
    }
    if (ACTIVE_INTERACTION_STATUSES.includes(entry.status)) {
      this.manager.settle(entry.interactionId, reply === 'once' ? 'approved' : 'rejected', { confirmedBySse: true, reply })
    }
  }

  recordMismatch(detail) {
    this.mismatches.push({ at: Date.now(), dshSessionId: this.dshSessionId, ...detail })
    this.adapter?.emitCanonical('driver.raw', {
      nativeType: 'driver.interaction-mismatch',
      native: { runtime: 'opencode', type: 'driver.interaction-mismatch', raw: detail },
    })
  }

  /** Must be awaited before _closeTurn() so no approval outlives its turn. */
  async settleAll(status = 'cancelled', response = {}) {
    const entries = await this.manager.settleAll(status, response)
    for (const entry of entries) {
      await this._reply(entry.nativeRequestId, 'reject', 'APPROVAL_CANCELLED').catch(() => {})
    }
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
      active: this.manager.active().map((e) => ({
        interactionId: e.interactionId, dshSessionId: e.dshSessionId, nativeSessionId: e.nativeSessionId,
        nativeRequestId: e.nativeRequestId, dshApprovalRequestId: e.dshApprovalRequestId,
        interactionType: e.interactionType, status: e.status, turn: e.turn, createdAt: e.createdAt, deadline: e.deadline,
      })),
      inFlight: this.inFlight.size,
      mismatches: [...this.mismatches],
      autoAllowedHostPermissions: [...this.autoAllowedHostPermissions],
    }
  }

  dispose() {
    if (this.disposed) return Promise.resolve()
    this.disposed = true
    if (this.onSessionEvent !== undefined) this.context?.off?.('session/event', this.onSessionEvent)
    return this.settleAll('cancelled', { disposed: true })
  }
}