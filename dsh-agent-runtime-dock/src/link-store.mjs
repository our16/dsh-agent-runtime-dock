/**
 * DSH-persisted SessionLink store (M1).
 *
 * Writes the link as an ignorable plugin record in the DSH Session log via the
 * official `appendPluginRecord()` helper, and reads the latest record back
 * from the persistence backend (or directly from SessionData).
 */

import { importDshPackage } from './dsh-packages.mjs'
import { SESSION_LINK_RECORD_TYPE, sessionLinkFromEvents } from './link.mjs'

const { appendPluginRecord } = await importDshPackage('dsh-session-store')

export class SessionLinkStore {
  /**
   * @param {{ ctx: object, recordType?: string }} options
   */
  constructor({ ctx, recordType = SESSION_LINK_RECORD_TYPE }) {
    this.ctx = ctx
    this.recordType = recordType
  }

  async read(sessionId) {
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined || persistence === null) return undefined
    const existing = await persistence.stat?.(sessionId)
    if (existing === undefined && typeof persistence.stat === 'function') return undefined
    let handle
    try {
      handle = await persistence.open(sessionId, 'read')
    } catch (error) {
      if (error?.name === 'SessionPersistenceNotFoundError') return undefined
      throw error
    }
    try {
      const result = await handle.read()
      return sessionLinkFromEvents(result.events)
    } finally {
      await handle.close().catch(() => {})
    }
  }

  readFromData(data) {
    const events = typeof data?.snapshotEvents === 'function' ? data.snapshotEvents() : undefined
    return sessionLinkFromEvents(events)
  }

  async write(agent, link) {
    const session = agent?.session
    if (session === undefined || session === null) {
      throw new Error('cannot persist driver link: handle has no live session')
    }
    // appendPluginRecord snapshots JSON and validates the plugin record grammar.
    appendPluginRecord(session, this.recordType, link)
  }
}
