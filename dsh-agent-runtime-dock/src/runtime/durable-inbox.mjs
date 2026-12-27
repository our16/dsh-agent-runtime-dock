/**
 * Durable external-agent inbox: pure fold + command facade.
 *
 * Ported from DSH 0.4.0-rc.1 `@deepseek-ai/dsh-agent-loop/src/inbox.ts`
 * (`inboxProjectionDefinition` + `ReactLoopInbox`). The fold is intentionally
 * identical so the host-registered `inbox` projection and this driver-owned
 * reader agree on every committed `agent/inbox/spliced` event. Only the known
 * `agent/inbox/spliced` event is written; no new durable event type is added.
 *
 * Differences from the upstream loop class:
 * - state is folded incrementally from `session.snapshotEvents()` instead of
 *   receiving a projection reader from the AgentLoop factory;
 * - `claimHead`/`claimById` let an external runtime claim one message at a
 *   time while it drains work;
 * - `restoreInterrupted` is public so the facade can return crash-orphaned
 *   claims after the Session is announced (mirrors AgentLoop initialization).
 */

const TARGETS = Object.freeze(['next-turn', 'next-step'])

function inboxError(code, message, cause) {
  const error = new Error(message, cause === undefined ? undefined : { cause })
  error.code = code
  return error
}

function assertTarget(target) {
  if (target !== 'next-turn' && target !== 'next-step') {
    throw inboxError('INBOX_TARGET_INVALID', 'Unknown inbox target: ' + String(target))
  }
}

function assertInsertedMessages(inserted) {
  if (!Array.isArray(inserted)) {
    throw inboxError('INBOX_MESSAGES_INVALID', 'inserted inbox messages must be an array')
  }
  const ids = new Set()
  for (const message of inserted) {
    if (message === null || typeof message !== 'object' || typeof message.id !== 'string' || message.id.length === 0) {
      throw inboxError('INBOX_MESSAGES_INVALID', 'inbox messages must carry a non-empty string id')
    }
    if (ids.has(message.id)) {
      throw inboxError('INBOX_MESSAGE_DUPLICATE', 'message "' + message.id + '" is already pending')
    }
    ids.add(message.id)
  }
}

/** Fresh inbox state matching the upstream `inbox` projection state schema. */
export function createInboxState() {
  return {
    queues: { 'next-turn': [], 'next-step': [] },
    claim: { pending: [], interrupted: [] },
  }
}

/** Apply one validated splice to the queues and reject duplicate identities. */
function spliceQueue(queues, splice, removedCount) {
  const { target, start, inserted } = splice
  const queue = queues[target].slice()
  const removed = queue.splice(start, removedCount, ...inserted)
  const next = { ...queues, [target]: queue }
  const ids = new Set()
  for (const pending of [next['next-turn'], next['next-step']]) {
    for (const { id } of pending) {
      if (ids.has(id)) throw inboxError('INBOX_MESSAGE_DUPLICATE', 'message "' + id + '" is already pending')
      ids.add(id)
    }
  }
  return { queues: next, removed }
}

/** Pure fold over one Session event; identical semantics to upstream inbox.ts. */
export function foldInboxEvent(state, event) {
  switch (event.type) {
    case 'agent/inbox/spliced': {
      const { data: splice, seq } = event
      try {
        const { start, target, inserted, outcome } = splice
        const removedCount = splice.removedCount ?? 0
        if (target !== 'next-turn' && target !== 'next-step') throw new Error('invalid inbox target')
        if (!Array.isArray(inserted)) throw new Error('invalid inbox inserted list')
        const length = state.queues[target].length
        if (!Number.isSafeInteger(start) || start < 0 || start > length
          || !Number.isSafeInteger(removedCount) || removedCount < 0 || start + removedCount > length) {
          throw new Error('invalid inbox splice')
        }
        const { queues, removed } = spliceQueue(state.queues, splice, removedCount)
        if (removed.length === 0) return { ...state, queues }
        const { claim } = state
        // A removal without an outcome records a claim.
        if (outcome !== 'canceled') {
          return { queues, claim: { ...claim, pending: [...claim.pending, ...removed] } }
        }
        const discarded = new Set(removed.map((message) => message.id))
        for (const { id } of inserted) discarded.delete(id)
        const keep = (message) => !discarded.has(message.id)
        return { queues, claim: { pending: claim.pending.filter(keep), interrupted: claim.interrupted.filter(keep) } }
      } catch (error) {
        throw new Error('invalid persisted inbox splice at session seq ' + String(seq), { cause: error })
      }
    }
    case 'step/start':
      if (state.claim.pending.length === 0) return state
      return { ...state, claim: { ...state.claim, pending: [] } }
    case 'turn/end': {
      const { pending, interrupted } = state.claim
      if (pending.length === 0 && interrupted.length === 0) return state
      return { ...state, claim: { pending: [], interrupted: event.data.reason.kind === 'interrupted' ? pending : [] } }
    }
    case 'session/end-seed': {
      // A fork inherits its parent's queue, never a claim the parent's turn left unopened.
      const { pending, interrupted } = state.claim
      if (event.data.inherited !== true || (pending.length === 0 && interrupted.length === 0)) return state
      return { ...state, claim: { pending: [], interrupted: [] } }
    }
    default:
      return state
  }
}

export class ExternalDurableInbox {
  /**
   * @param {{ session: object, dispatch?: { emit: Function } }} options
   */
  constructor(options) {
    this.session = options.session
    this.dispatch = options.dispatch
    this._state = createInboxState()
    this._folded = 0
    this._claimDiscarded = false
    this._sync()
  }

  /** Fold committed events appended since the previous read. */
  _sync() {
    const session = this.session
    if (session === null || typeof session !== 'object' || typeof session.snapshotEvents !== 'function') return
    const total = typeof session.seq === 'number' ? session.seq : undefined
    if (total !== undefined && total === this._folded) return
    const events = session.snapshotEvents(this._folded)
    for (const event of events) {
      if (event !== null && typeof event === 'object') this._state = foldInboxEvent(this._state, event)
    }
    this._folded = total !== undefined ? total : this._folded + events.length
  }

  _read() {
    this._sync()
    return this._state
  }

  /** Prompts awaiting individual turns (read-only snapshot). */
  get nextTurn() {
    return Object.freeze([...this._read().queues['next-turn']])
  }

  /** Input awaiting the next step boundary (read-only snapshot). */
  get nextStep() {
    return Object.freeze([...this._read().queues['next-step']])
  }

  /** Whether either pending-message list contains work. */
  get hasPending() {
    const { queues } = this._read()
    return queues['next-turn'].length > 0 || queues['next-step'].length > 0
  }

  /** Full pure-fold state (queues + claims), for diagnostics and tests. */
  snapshotState() {
    const state = this._read()
    return { queues: { 'next-turn': [...state.queues['next-turn']], 'next-step': [...state.queues['next-step']] }, claim: { pending: [...state.claim.pending], interrupted: [...state.claim.interrupted] } }
  }

  /** Return the claim an interrupted turn left for an unopened step. */
  restoreInterrupted() {
    const state = this._read()
    const claims = state.claim.interrupted
    if (claims.length === 0) return
    const queued = new Set([...state.queues['next-turn'], ...state.queues['next-step']].map((message) => message.id))
    const missing = claims.filter((message) => !queued.has(message.id))
    if (missing.length === 0) return
    this.splice('next-turn', 0, 0, missing)
  }

  /** Durably cancel all pending input, clearing next-step before next-turn. */
  clear() {
    this._claimDiscarded = true
    this.splice('next-step', 0, this.nextStep.length, [])
    this.splice('next-turn', 0, this.nextTurn.length, [])
  }

  /** Append one message to a pending list. */
  append(target, message) {
    assertTarget(target)
    assertInsertedMessages([message])
    this.splice(target, this._read().queues[target].length, 0, [message])
  }

  /** Prepend one message to a pending list. */
  prepend(target, message) {
    assertTarget(target)
    assertInsertedMessages([message])
    this.splice(target, 0, 0, [message])
  }

  /** Replace one pending message in place; returns whether it was pending. */
  replace(messageId, newMessage) {
    assertInsertedMessages([newMessage])
    const location = this._locate(messageId)
    if (location === undefined) return false
    this.splice(location.target, location.index, 1, [newMessage])
    return true
  }

  /** Remove one pending message; returns whether it was pending. */
  remove(messageId) {
    const location = this._locate(messageId)
    if (location === undefined) return false
    this.splice(location.target, location.index, 1, [])
    return true
  }

  /**
   * Apply standard splice semantics, durably record the normalized result,
   * and emit inserted/discarded notifications. Out-of-range coordinates are
   * normalized exactly like Array.prototype.splice; persisted malformed
   * splices are rejected by the fold.
   */
  splice(target, start, deleteCount, inserted) {
    assertTarget(target)
    assertInsertedMessages(inserted)
    if (!Number.isFinite(start) && start !== Infinity && start !== -Infinity) {
      // NaN normalizes to 0 below, matching upstream.
    }
    return this._mutate(target, start, deleteCount, inserted, true)
  }

  /** Claim the head message of one queue (used to open a turn). */
  claimHead(target, turn) {
    assertTarget(target)
    if (this._read().queues[target].length === 0) return undefined
    return this._claimAt(target, 0, turn)
  }

  /** Claim one pending message by identity; undefined when no longer pending. */
  claimById(messageId, turn) {
    const location = this._locate(messageId)
    if (location === undefined) return undefined
    return this._claimAt(location.target, location.index, turn)
  }

  _claimAt(target, index, turn) {
    const removed = this._mutate(target, index, 1, [], false)
    const message = removed[0]
    if (message !== undefined) this.dispatch?.emit?.('agent/inbox/claimed', { message, turn })
    return message
  }

  _locate(messageId) {
    const { queues } = this._read()
    for (const target of TARGETS) {
      const index = queues[target].findIndex((message) => message.id === messageId)
      if (index >= 0) return { target, index }
    }
    return undefined
  }

  /** Commit one normalized mutation and publish its live events. */
  _mutate(target, start, deleteCount, inserted, discardRemoved) {
    const { queues } = this._read()
    const inbox = queues[target]
    const truncatedStart = Math.trunc(start)
    const offset = Number.isNaN(truncatedStart) ? 0 : truncatedStart
    const actualStart = offset < 0
      ? Math.max(inbox.length + offset, 0)
      : Math.min(offset, inbox.length)
    const truncatedDeleteCount = Math.trunc(deleteCount)
    const actualDeleteCount = Math.min(
      Math.max(Number.isNaN(truncatedDeleteCount) ? 0 : truncatedDeleteCount, 0),
      inbox.length - actualStart,
    )
    if (actualDeleteCount === 0 && inserted.length === 0) return []
    const outcome = discardRemoved && actualDeleteCount > 0 ? 'canceled' : undefined
    const splice = {
      target,
      start: actualStart,
      ...(actualDeleteCount === 0 ? {} : { removedCount: actualDeleteCount }),
      inserted,
      ...(outcome === undefined ? {} : { outcome }),
    }
    // Validate the post-state before committing so a duplicate id never
    // reaches the host inbox projection (which would stop folding the log).
    const { removed } = spliceQueue(queues, splice, actualDeleteCount)
    const event = this.session.append('agent/inbox/spliced', splice)
    this._sync()
    if (discardRemoved) {
      for (const message of removed) this.dispatch?.emit?.('agent/inbox/discarded', { message })
    }
    for (const message of event.data.inserted) this.dispatch?.emit?.('agent/inbox/inserted', { message })
    return removed
  }
}
