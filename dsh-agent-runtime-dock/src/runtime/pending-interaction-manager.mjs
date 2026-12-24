/**
 * Generic Pending Interaction Manager (B2.0 contract).
 * Owns lifecycle, deadlines, single-flight settlement and session isolation;
 * approval and question keep their own record shapes and response semantics.
 */

export const ACTIVE_INTERACTION_STATUSES = Object.freeze([
  'pending', 'awaiting_dsh', 'responding',
])

export class PendingInteractionManager {
  constructor(options = {}) {
    this.records = new Map()
    this.byNativeRequestId = new Map()
    this.now = options.now ?? Date.now
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000
    this.onExpire = options.onExpire
  }

  create(record) {
    if (this.byNativeRequestId.has(record.nativeRequestId)) return this.byNativeRequestId.get(record.nativeRequestId)
    const now = this.now()
    const entry = {
      ...record,
      status: 'pending',
      createdAt: now,
      deadline: record.deadline ?? (this.defaultTimeoutMs > 0 ? now + this.defaultTimeoutMs : null),
      controller: new AbortController(),
      settled: undefined,
    }
    this.records.set(entry.interactionId, entry)
    this.byNativeRequestId.set(entry.nativeRequestId, entry)
    if (entry.deadline !== null) {
      const remaining = Math.max(0, entry.deadline - now)
      entry.timer = setTimeout(() => {
        if (!ACTIVE_INTERACTION_STATUSES.includes(entry.status)) return
        void Promise.resolve(this.onExpire?.(entry)).catch(() => {})
      }, remaining)
      entry.timer.unref?.()
    }
    return entry
  }

  get(interactionId) { return this.records.get(interactionId) }

  getByNativeRequestId(nativeRequestId) { return this.byNativeRequestId.get(nativeRequestId) }

  active(dshSessionId) {
    return [...this.records.values()].filter((item) =>
      ACTIVE_INTERACTION_STATUSES.includes(item.status)
      && (dshSessionId === undefined || item.dshSessionId === dshSessionId))
  }

  /** Non-terminal state change: keeps the deadline timer and the lookup index. */
  transition(interactionId, status, detail = {}) {
    const entry = this.records.get(interactionId)
    if (entry === undefined || !ACTIVE_INTERACTION_STATUSES.includes(entry.status)) return undefined
    entry.status = status
    if (detail !== undefined && detail !== null) Object.assign(entry, detail)
    return entry
  }

  settle(interactionId, status, response) {
    const entry = this.records.get(interactionId)
    if (entry === undefined || !ACTIVE_INTERACTION_STATUSES.includes(entry.status)) return undefined
    clearTimeout(entry.timer)
    entry.status = status
    entry.response = response
    entry.settled = this.now()
    this.byNativeRequestId.delete(entry.nativeRequestId)
    return entry
  }

  async settleAll(status, response) {
    const entries = this.active()
    for (const entry of entries) {
      try { entry.controller.abort() } catch { /* ignore */ }
      this.settle(entry.interactionId, status, response)
    }
    return entries
  }
}