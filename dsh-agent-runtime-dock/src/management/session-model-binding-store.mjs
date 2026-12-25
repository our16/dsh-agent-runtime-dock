/**
 * DSH Session-log store for model bindings.
 *
 * Persists the non-sensitive model binding snapshot as an ignorable plugin
 * record (`plugin:agent-runtime-dock/model-binding`) on the live Session log.
 * If a binding must be prepared before a live Agent/Session exists, it is kept
 * in memory and can be flushed once the Session is available.
 */

import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { MODEL_BINDING_RECORD_TYPE, sessionModelBindingFromEvents } from './model-binding.mjs'

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

export class SessionModelBindingStore {
  /**
   * @param {{ ctx: object, getAgent?: (sessionId: string) => object|undefined }} options
   */
  constructor(options) {
    this.ctx = options.ctx
    this.getAgent = options.getAgent ?? ((sessionId) => options.ctx?.get?.('agents')?.get?.(sessionId))
    this.pending = new Map()
  }

  async _readPersisted(sessionId) {
    const persistence = this.ctx?.get?.('sessionPersistence')
    if (persistence === undefined || persistence === null) return undefined
    let handle
    try {
      const stat = await persistence.stat?.(sessionId)
      if (stat === undefined) return undefined
      handle = await persistence.open(sessionId, 'read')
      const result = await handle.read()
      return sessionModelBindingFromEvents(result.events)
    } catch (error) {
      if (error?.name === 'SessionPersistenceNotFoundError') return undefined
      return undefined
    } finally {
      await handle?.close?.().catch(() => {})
    }
  }

  async read(sessionId) {
    const agent = this.getAgent?.(sessionId)
    if (agent?.session !== undefined) {
      const record = sessionModelBindingFromEvents(agent.session.snapshotEvents?.() ?? [])
      if (record !== undefined) {
        this.pending.set(sessionId, clone(record))
        return record
      }
    }
    const persisted = await this._readPersisted(sessionId)
    if (persisted !== undefined) {
      this.pending.set(sessionId, clone(persisted))
      return persisted
    }
    const memory = this.pending.get(sessionId)
    return memory === undefined ? undefined : clone(memory)
  }

  async write(binding) {
    const record = clone(binding)
    const agent = this.getAgent?.(record.sessionId)
    if (agent?.session !== undefined) {
      // Persist first; only then update the in-memory view so a failed append
      // cannot leave memory ahead of the Session log.
      appendPluginRecord(agent.session, MODEL_BINDING_RECORD_TYPE, record)
      this.pending.set(record.sessionId, clone(record))
    } else {
      this.pending.set(record.sessionId, record)
    }
    return record
  }

  /** Persist a pending binding once its live Agent/Session exists (idempotent). */
  flush(agent) {
    if (agent?.session === undefined) return false
    const sessionId = agent.id ?? agent.session.id
    const record = this.pending.get(sessionId)
    const existing = sessionModelBindingFromEvents(agent.session.snapshotEvents?.() ?? [])
    if (record === undefined) return existing !== undefined
    if (existing !== undefined && JSON.stringify(existing) === JSON.stringify(record)) return true
    appendPluginRecord(agent.session, MODEL_BINDING_RECORD_TYPE, record)
    return true
  }

  /** Drop only an unflushed pending snapshot (failed create cleanup). */
  discard(sessionId) {
    return this.pending.delete(sessionId)
  }
}
