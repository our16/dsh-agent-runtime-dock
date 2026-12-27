/**
 * Generic External Agent Facade (M3-B1 / 1.4 O3).
 *
 * Presents any external Runtime as a genuine DSH `Agent` contract
 * implementation, with ordered Session/Agent publication, scope ownership,
 * quiescent teardown, durable inbox, maintenance and explicit capability
 * refusal. Claude and Pi Drivers can reuse this layer without copying
 * OpenCode-specific code.
 *
 * The official DSH AgentLoop is never invoked for these sessions, so no
 * second model request can be issued by the host.
 */

import { randomUUID } from 'node:crypto'
import { SessionPreparation } from '@deepseek-ai/dsh-session-store'
import { importDshPackage } from '../dsh-packages.mjs'
import { DriverCapabilityUnsupportedError } from '../errors.mjs'
import { ExternalDurableInbox } from './durable-inbox.mjs'

const { agentEvents } = await importDshPackage('dsh-agent')
const { createScope } = await importDshPackage('dsh-scope')

/** How long a next-step delivery waits for the runtime's turn to become live. */
const NEXT_STEP_READY_TIMEOUT_MS = 10_000
const NEXT_STEP_POLL_INTERVAL_MS = 5

/** Synchronous busy error thrown by runMaintenance outside the true idle phase. */
export class AgentBusyError extends Error {
  constructor(sessionId) {
    super('agent "' + sessionId + '" already has active work')
    this.name = 'AgentBusyError'
    this.code = 'AGENT_BUSY'
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function extractText(message) {
  if (typeof message === 'string') return message
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('')
  return undefined
}

function normalizeCancelCause(cause) {
  if (cause !== null && typeof cause === 'object') {
    if (cause.kind === 'user' || cause.kind === 'parent' || cause.kind === 'disposed') return { kind: cause.kind }
    if (cause.kind === 'hook') return { kind: 'hook', reason: String(cause.reason ?? 'cancelled') }
  }
  return { kind: 'user' }
}

function abortedCancelCause(signal) {
  if (!signal?.aborted) return undefined
  return normalizeCancelCause(signal.reason)
}

/** Convert caller input to the persisted UserMessage without losing identity. */
function toInboxMessage(message) {
  if (typeof message === 'string') {
    return {
      id: 'msg_ext_' + randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: message }],
      source: { kind: 'user' },
    }
  }
  if (message === null || typeof message !== 'object') return undefined
  return message
}

function prepareInboxMessage(message, driverId) {
  const candidate = toInboxMessage(message)
  if (candidate === undefined || !Array.isArray(candidate.content) || candidate.content.length === 0) {
    throw new DriverCapabilityUnsupportedError('External runtime requires a UserMessage with content blocks', { details: { driverId } })
  }
  if (typeof candidate.id === 'string' && candidate.id.length > 0) return candidate
  // Legacy callers may hand over a plain content object without an identity. The
  // inbox projection needs a durable unique id, so synthesize one on a shallow
  // copy without mutating the caller's message.
  return { ...candidate, id: 'msg_ext_' + randomUUID() }
}

function runtimeInput(message) {
  return {
    text: extractText(message),
    message,
    blocks: Array.isArray(message?.content) ? message.content : undefined,
  }
}

function pickBaseOptions(agentOptions) {
  const out = {}
  if (agentOptions === null || typeof agentOptions !== 'object') return out
  for (const key of ['provider', 'model', 'reasoningEffort', 'maxTokens']) {
    const value = agentOptions[key]
    if (value !== undefined) out[key] = value
  }
  return out
}

/**
 * Read the live Binding limits from the runtime-owned context without touching
 * credentials. Claude keeps the bound model config on ctx.modelConfig and
 * OpenCode keeps it on ctx.modelBinding; both update it after a committed switch.
 */
function readBoundMaxTokens(runtime) {
  const ctx = runtime?.ctx
  const sources = [ctx?.modelConfig, ctx?.modelBinding, runtime?.modelConfig, runtime?.modelBinding]
  for (const source of sources) {
    if (source === null || typeof source !== 'object') continue
    const model = source.model !== null && typeof source.model === 'object' ? source.model : source
    const value = model?.parameters?.maxTokens
    if (Number.isSafeInteger(value) && value > 0) return value
  }
  return undefined
}

/** Stable read-only view that always recomputes AgentOptions from live state. */
function createLiveOptionsView(read) {
  // The target stays extensible so the ownKeys trap may present the live key set.
  return new Proxy({}, {
    get(_target, property) {
      if (property === 'toJSON') return () => ({ ...read() })
      return read()[property]
    },
    has(_target, property) { return Object.prototype.hasOwnProperty.call(read(), property) },
    ownKeys() { return Reflect.ownKeys(read()) },
    getOwnPropertyDescriptor(_target, property) {
      const options = read()
      if (!Object.prototype.hasOwnProperty.call(options, property)) return undefined
      return { configurable: true, enumerable: true, value: options[property], writable: false }
    },
    set() { return false },
    defineProperty() { return false },
    deleteProperty() { return false },
  })
}

function isRetryableDeliveryError(error) {
  const message = String(error?.message ?? error ?? '')
  if (error?.code === 'DRIVER_CAPABILITY_UNSUPPORTED') {
    return /active turn|live prompt stream|prompt stream|current turn|not active|no active/i.test(message)
  }
  return false
}

export class ExternalAgentFacade {
  /**
   * @param {{
   *   loopCtx: object, session: object, agentOptions?: object, driverRuntime: object,
   *   driverId?: string, modelController?: object | ((facade: object) => object),
   * }} options
   */
  constructor(options) {
    this.id = options.session.id
    this.session = options.session
    this._baseOptions = pickBaseOptions(options.agentOptions)
    this.driverRuntime = options.driverRuntime
    this.driverId = options.driverId ?? 'external'
    this.scope = undefined
    this.dispatch = agentEvents(options.loopCtx, this)
    this._disposed = false
    this._disposePromise = undefined
    this._phase = { kind: 'idle', lastTurn: countTurns(options.session) }
    this._activityDone = Promise.resolve()
    this._deliveryTurn = undefined
    this._deliveryPromise = undefined
    this._deliveryNeeded = false
    this._modes = new Map()
    this._inbox = new ExternalDurableInbox({ session: options.session, dispatch: this.dispatch })
    this._optionsView = createLiveOptionsView(() => this._effectiveOptions())
    const modelController = typeof options.modelController === 'function'
      ? options.modelController(this)
      : options.modelController
    if (modelController !== undefined) {
      if (typeof modelController.current !== 'function' || typeof modelController.select !== 'function') {
        throw new TypeError('ExternalAgentFacade modelController must provide current() and select()')
      }
      this.model = modelController
    } else {
      const legacySelection = this._baseOptions.provider && this._baseOptions.model
        ? { provider: this._baseOptions.provider, model: this._baseOptions.model }
        : {}
      this.model = {
        current: () => Object.keys(legacySelection).length > 0 ? { ...legacySelection } : undefined,
        select: () => { throw new DriverCapabilityUnsupportedError('External runtime model selection is not supported', { details: { driverId: this.driverId } }) },
      }
    }
    this.inbox = this._inbox
  }

  attachScope(scope) {
    this.scope = scope
    return this
  }

  get ctx() {
    return this.scope?.ctx
  }

  get status() {
    return this._phase.kind === 'running' ? 'running' : 'idle'
  }

  /** Live AgentOptions view; tokens and credentials never enter this object. */
  get options() {
    return this._optionsView
  }

  _effectiveOptions() {
    const base = this._baseOptions
    const out = {}
    let selected
    try { selected = this.model?.current?.() } catch { selected = undefined }
    if (selected !== null && typeof selected === 'object' && typeof selected.provider === 'string' && selected.provider.length > 0
      && typeof selected.model === 'string' && selected.model.length > 0) {
      out.provider = selected.provider
      out.model = selected.model
      if (selected.reasoningEffort !== undefined && selected.reasoningEffort !== null) out.reasoningEffort = selected.reasoningEffort
    } else {
      if (base.provider !== undefined) out.provider = base.provider
      if (base.model !== undefined) out.model = base.model
      if (base.reasoningEffort !== undefined) out.reasoningEffort = base.reasoningEffort
    }
    const maxTokens = readBoundMaxTokens(this.driverRuntime) ?? base.maxTokens
    if (maxTokens !== undefined) out.maxTokens = maxTokens
    return out
  }

  _setPhase(next) {
    const previous = this.status
    this._phase = next
    const status = this.status
    if (status !== previous) this.dispatch.emit('agent/status', { status })
  }

  /**
   * Deprecated compatibility no-op: the facade derives status from its phase
   * machine so a runtime cannot desynchronize the public Agent status.
   */
  emitStatus(_status) {}

  _assertLive() {
    if (this._disposed) {
      throw new DriverCapabilityUnsupportedError('External agent has been disposed', { details: { driverId: this.driverId, sessionId: this.id } })
    }
  }

  _emitError(turn, step, error) {
    this.dispatch.emit('agent/error', { turn, step, error })
  }

  send(message, target, wakeup) {
    this._assertLive()
    if (target !== 'next-turn' && target !== 'next-step') {
      throw new DriverCapabilityUnsupportedError('Unsupported external runtime input target', {
        details: { driverId: this.driverId, target, wakeup },
      })
    }
    if (typeof wakeup !== 'boolean') {
      throw new DriverCapabilityUnsupportedError('External runtime input wakeup must be a boolean', {
        details: { driverId: this.driverId, target, wakeup },
      })
    }
    const inboxMessage = prepareInboxMessage(message, this.driverId)
    const phase = this._phase
    const wakeAfterAbort = wakeup && phase.kind !== 'idle' && phase.abort.signal.aborted
    const resolvedTarget = wakeAfterAbort ? 'next-turn' : target
    const runtime = this.driverRuntime
    if (resolvedTarget === 'next-step' && wakeup === false && typeof runtime?.inject !== 'function') {
      throw new DriverCapabilityUnsupportedError('External runtime does not support inject', {
        details: { driverId: this.driverId, capability: 'lifecycle.inject' },
      })
    }
    if (resolvedTarget === 'next-step' && wakeup === true && phase.kind === 'running' && !wakeAfterAbort
      && typeof runtime?.steer !== 'function') {
      throw new DriverCapabilityUnsupportedError('External runtime does not support steer', {
        details: { driverId: this.driverId, capability: 'lifecycle.steer' },
      })
    }
    // A steer owns the turn that accepted it. If an older steer stayed parked
    // after a failed delivery/aborted activity, a later user turn must not
    // receive it as an automatic injection.
    if (wakeup === true && phase.kind === 'idle') this._discardParkedSteers()
    this._inbox.append(resolvedTarget, inboxMessage)
    if (resolvedTarget === 'next-step') this._modes.set(inboxMessage.id, wakeup ? 'steer' : 'inject')
    if (wakeup) this._wake(wakeAfterAbort)
    // Non-waking next-step input never opens a turn, but a live turn must still
    // consume it at its nearest step boundary.
    else if (resolvedTarget === 'next-step' && phase.kind === 'running' && !phase.abort.signal.aborted) this._scheduleNextStepDelivery()
  }

  followup(message) {
    this.send(message, 'next-turn', true)
  }

  steer(message) {
    this.send(message, 'next-step', true)
  }

  inject(message) {
    this.send(message, 'next-step', false)
  }

  /**
   * DSH 0.4 Agent.wake(): resume consumption of already-pending inbox input
   * in order without inserting a new message. Mirrors AgentLoop.wake(): a
   * no-op when disposed, empty, or already latched behind active work.
   */
  wake() {
    if (this._disposed) return
    if (!this._inbox.hasPending) return
    this._wake(this._phase.kind !== 'idle' && this._phase.abort.signal.aborted)
  }

  _wake(wakeAfterAbort = false) {
    if (this._disposed) return
    const phase = this._phase
    if (phase.kind !== 'idle') {
      const cause = abortedCancelCause(phase.abort.signal)
      if (cause?.kind === 'disposed') return
      // Maintenance and an aborted driver cannot deliver the wake now; latch it
      // for replay once the current activity converges to idle.
      if (phase.kind === 'maintenance' || wakeAfterAbort) phase.wakeRequested = true
      if (phase.kind === 'running' && !phase.abort.signal.aborted) this._scheduleNextStepDelivery()
      return
    }
    this._startDriver()
  }

  _startDriver() {
    if (this._disposed || this._phase.kind !== 'idle') return
    const driver = Promise.withResolvers()
    this._activityDone = driver.promise
    const lastTurn = this._phase.lastTurn
    this._setPhase({ kind: 'running', abort: new AbortController(), turn: lastTurn, wakeRequested: false })
    void this._kick().then(() => driver.resolve(), () => driver.resolve())
  }

  async _kick() {
    try {
      while (await this._runTurn()) {}
    } catch {
      // Turn and delivery failures are reported at their live boundary.
    } finally {
      const phase = this._phase
      if (phase.kind === 'running') {
        const cause = abortedCancelCause(phase.abort.signal)
        this._setPhase({ kind: 'idle', lastTurn: phase.turn })
        if (!this._disposed && cause?.kind !== 'disposed' && phase.wakeRequested && this._inbox.hasPending) {
          this._startDriver()
        }
      }
    }
  }

  async _runTurn() {
    const phase = this._phase
    if (phase.kind !== 'running') throw new Error('agent "' + this.id + '": turn without driver reservation')
    const signal = phase.abort.signal
    if (this._disposed || signal.aborted) return false
    const primary = this._inbox.nextTurn[0] ?? this._inbox.nextStep[0]
    if (primary === undefined) return false
    const turn = phase.turn + 1
    phase.turn = turn
    const claimed = this._inbox.claimById(primary.id, turn)
    if (claimed === undefined) return false
    this._modes.delete(claimed.id)
    this._deliveryTurn = turn
    let sendPromise
    try {
      // Invoke send synchronously so a stateful runtime enters its active turn
      // before the next-step drain checks readiness.
      sendPromise = Promise.resolve(this.driverRuntime.send(runtimeInput(claimed)))
    } catch (error) {
      this._emitError(turn, 1, error)
      throw error
    }
    this._scheduleNextStepDelivery()
    try {
      try {
        await sendPromise
      } catch (error) {
        this._emitError(turn, 1, error)
        throw error
      }
      if (this._disposed || signal.aborted) return false
      this._deliveryTurn = undefined
      await this._awaitDelivery()
      if (this._disposed || signal.aborted) return false
      return this._hasAutoContinueWork()
    } finally {
      this._deliveryTurn = undefined
      await this._awaitDelivery()
    }
  }

  _hasAutoContinueWork() {
    if (this._inbox.nextTurn.length > 0) return true
    // A waking steer whose in-turn delivery could not happen still owns a wake.
    return this._inbox.nextStep.some((message) => this._modes.get(message.id) === 'steer')
  }

  /** Drop parked steer-mode next-step input left behind by an earlier activity. */
  _discardParkedSteers() {
    for (const message of [...this._inbox.nextStep]) {
      if (this._modes.get(message.id) !== 'steer') continue
      try { this._inbox.remove(message.id) } catch { /* keep parked if the log refuses */ }
      this._modes.delete(message.id)
    }
  }

  /**
   * Cancel client user steers restored from a previous process: their turn is
   * gone, so replaying them later as silent inject context would start work
   * the user never asked for in this turn. Non-client/system next-step context
   * keeps the documented restore behavior.
   */
  discardRestoredUserSteers() {
    let discarded = 0
    for (const message of [...this._inbox.nextStep]) {
      if (message?.source?.kind !== 'user' || typeof message.source.rpcId !== 'string') continue
      try { if (this._inbox.remove(message.id)) discarded += 1 } catch { /* keep parked if the log refuses */ }
    }
    return discarded
  }

  _canDeliverNextStep() {
    const phase = this._phase
    return !this._disposed && phase.kind === 'running' && !phase.abort.signal.aborted
      && this._deliveryTurn !== undefined && phase.turn === this._deliveryTurn
  }

  _scheduleNextStepDelivery() {
    this._deliveryNeeded = true
    if (this._deliveryPromise !== undefined) return
    const run = async () => {
      while (this._deliveryNeeded) {
        this._deliveryNeeded = false
        if (!this._canDeliverNextStep()) return
        const progressed = await this._drainNextStep()
        if (!progressed) return
      }
    }
    const promise = run().catch(() => {}).finally(() => {
      if (this._deliveryPromise === promise) this._deliveryPromise = undefined
      if (this._deliveryNeeded && this._canDeliverNextStep()) this._scheduleNextStepDelivery()
    })
    this._deliveryPromise = promise
  }

  async _awaitDelivery() {
    while (this._deliveryPromise !== undefined) await this._deliveryPromise
  }

  async _drainNextStep() {
    while (this._canDeliverNextStep()) {
      const message = this._inbox.nextStep[0]
      if (message === undefined) return true
      const delivered = await this._deliverOne(message)
      if (!delivered && this._inbox.nextStep[0]?.id === message.id) return false
    }
    return true
  }

  _runtimeTurnReady(turn) {
    const runtime = this.driverRuntime
    let snapshot
    if (typeof runtime?.snapshot === 'function') {
      try { snapshot = runtime.snapshot() } catch { snapshot = undefined }
    }
    if (snapshot === null || typeof snapshot !== 'object') return true
    if (Object.prototype.hasOwnProperty.call(snapshot, 'activeTurnId')) {
      const active = snapshot.activeTurnId
      if (active === null || active === undefined) return false
      if (String(active) !== String(turn)) return false
      if (snapshot.queryActive === false) return false
      return true
    }
    if (Object.prototype.hasOwnProperty.call(snapshot, 'queryActive')) return snapshot.queryActive !== false
    return true
  }

  /**
   * A next-step message delivered into a live turn is recorded as a DSH
   * `user/message` after the inbox claim, mirroring AgentLoop.step() appending
   * its claimed batch. The primary turn message is recorded by each Driver's
   * beginTurn projection when `send` opens the turn.
   */
  _appendDeliveredNextStep(message, turn) {
    try {
      this.session.append('user/message', message, { surfaceOp: 'append' })
    } catch (error) {
      this._emitError(turn ?? this._phase.turn, 1, error)
    }
  }

  async _deliverOne(message) {
    const phase = this._phase
    const turn = this._deliveryTurn
    const mode = this._modes.get(message.id) === 'steer' ? 'steer' : 'inject'
    const runtime = this.driverRuntime
    if (runtime === null || typeof runtime !== 'object' || typeof runtime[mode] !== 'function') {
      this._emitError(turn ?? phase.turn, 1, new DriverCapabilityUnsupportedError('External runtime does not support ' + mode, {
        details: { driverId: this.driverId, capability: mode === 'steer' ? 'lifecycle.steer' : 'lifecycle.inject' },
      }))
      return false
    }
    const input = runtimeInput(message)
    const deadline = Date.now() + NEXT_STEP_READY_TIMEOUT_MS
    let lastError
    while (this._canDeliverNextStep()) {
      if (this._inbox.nextStep[0]?.id !== message.id) return true
      if (this._runtimeTurnReady(turn)) {
        let delivered = false
        try {
          await runtime[mode](input)
          delivered = true
        } catch (error) {
          lastError = error
          if (!isRetryableDeliveryError(error)) break
        }
        if (delivered) {
          let claimed
          try { claimed = this._inbox.claimById(message.id, turn) } catch { /* message already gone or session closed */ }
          this._modes.delete(message.id)
          if (claimed !== undefined) this._appendDeliveredNextStep(claimed, turn)
          return true
        }
      }
      if (Date.now() >= deadline) break
      await delay(NEXT_STEP_POLL_INTERVAL_MS)
    }
    // A failure racing the end of the turn (or a cancel) is not surfaced as an
    // agent error: the message stays parked and a waking steer owns the next turn.
    if (lastError !== undefined && this._phase.kind === 'running'
      && !this._phase.abort.signal.aborted && this._deliveryTurn === turn) {
      this._emitError(turn, 1, lastError)
    }
    return false
  }

  cancel(cause, options = {}) {
    if (this._disposed) return
    const opts = options !== null && typeof options === 'object' ? options : {}
    const keepInbox = opts.keepInbox === true
    if (cause?.kind === 'disposed') {
      let failure
      try {
        if (!keepInbox) {
          this._inbox.clear()
          this._modes.clear()
        }
      } catch (error) {
        failure = error
      } finally {
        void this._disposeInternal().catch(() => {})
      }
      if (failure !== undefined) throw failure
      return
    }
    const normalized = normalizeCancelCause(cause)
    const phase = this._phase
    try {
      if (!keepInbox) {
        // Clear next-step before next-turn, matching the official Inbox ordering.
        this._inbox.clear()
        this._modes.clear()
      }
    } finally {
      // Queue persistence failures must not prevent cancellation of admitted work.
      if (phase.kind !== 'idle') {
        if (!keepInbox) phase.wakeRequested = false
        if (!phase.abort.signal.aborted) phase.abort.abort(normalized)
      }
      if (phase.kind === 'running' && typeof this.driverRuntime?.cancel === 'function') {
        try {
          void Promise.resolve(this.driverRuntime.cancel(normalized, opts)).catch(() => {})
        } catch { /* contained: the public cancel path stays synchronous */ }
      }
    }
  }

  whenIdle() {
    let activity
    return (async () => {
      do {
        await (activity = this._activityDone)
      } while (activity !== this._activityDone)
    })()
  }

  runMaintenance(task) {
    if (typeof task !== 'function') throw new TypeError('runMaintenance requires a task function')
    if (this._disposed || this._phase.kind !== 'idle') throw new AgentBusyError(this.id)
    const done = Promise.withResolvers()
    const maintenance = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this._phase.lastTurn,
      wakeRequested: false,
    }
    this._setPhase(maintenance)
    this._activityDone = done.promise
    return (async () => {
      try {
        return await task(maintenance.abort.signal)
      } finally {
        this._setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn })
        const cause = abortedCancelCause(maintenance.abort.signal)
        if (!this._disposed && cause?.kind !== 'disposed' && maintenance.wakeRequested && this._inbox.hasPending) {
          this._startDriver()
        }
        done.resolve()
      }
    })()
  }

  _disposeInternal() {
    if (this._disposePromise !== undefined) return this._disposePromise
    this._disposed = true
    const phase = this._phase
    if (phase.kind !== 'idle' && !phase.abort.signal.aborted) {
      phase.abort.abort({ kind: 'disposed' })
    }
    this._disposePromise = (async () => {
      let failure
      try {
        await this.driverRuntime?.dispose?.()
      } catch (error) {
        failure = error
      }
      try { await this.whenIdle() } catch { /* whenIdle never rejects */ }
      this._deliveryNeeded = false
      this._modes.clear()
      if (failure !== undefined) throw failure
    })()
    return this._disposePromise
  }

  dispose() {
    return this._disposeInternal()
  }
}

function countTurns(session) {
  if (session === null || typeof session !== 'object' || typeof session.snapshotEvents !== 'function') return 0
  let count = 0
  for (const event of session.snapshotEvents()) {
    if (event?.type === 'turn/start') count += 1
  }
  return count
}

/**
 * Publish one ExternalAgentFacade through the real DSH SessionStore and
 * AgentRegistry, mirroring the ordered AgentLoop.initializeAgent lifecycle.
 */
export async function createExternalAgentHandle(options) {
  const {
    loopCtx, ownerCtx, sessionId, meta, agentOptions = {}, source = 'startup',
    driverRuntime, driverId = 'external', link, signal, data: inputData,
    prepareMode, setup, modelController,
  } = options
  const mode = prepareMode ?? (inputData === undefined ? 'create' : 'restore')
  const data = inputData ?? await loopCtx.sessionData.create(sessionId, meta, { signal })
  let session
  try {
    session = loopCtx.sessions.prepare(data, { mode })
    // Flush the events the Session constructor buffered before publication:
    // restore appends a resume marker; create-from-existing-data appends
    // session/end-seed when the last stored event is not already one (e.g.
    // the link record written by a previous rebind). Without this flush the
    // first live append starts one seq late (append seq mismatch).
    await data.flush?.()
  } catch (error) {
    await data.close?.().catch(() => {})
    throw error
  }
  const preparation = SessionPreparation.create(session)
  const facade = new ExternalAgentFacade({ loopCtx, session, agentOptions, driverRuntime, driverId, modelController })
  const scope = createScope(loopCtx, facade)
  facade.attachScope(scope)
  let detachSession
  let detachAgent
  let unfollowScope
  let unfollowOwner
  let disposing
  const teardown = () => (disposing ??= (async () => {
    const failures = []
    try { await facade.dispose() } catch (error) { failures.push(error) }
    try { await facade.whenIdle().catch(() => {}) } catch (error) { failures.push(error) }
    try { await scope.dispose() } catch (error) { failures.push(error) }
    try { await data.close?.() } catch (error) { failures.push(error) }
    try { detachAgent?.() } catch (error) { failures.push(error) }
    try { detachSession?.() } catch (error) { failures.push(error) }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'external agent ' + sessionId + ' disposal failed')
  })())
  const dispose = async () => {
    try { await teardown() } finally {
      await Promise.all([unfollowOwner?.(), unfollowScope?.()].map((item) => Promise.resolve(item).catch(() => {})))
    }
  }
  const ownerDisposer = ownerCtx?.effect?.(function* () {
    yield () => { void dispose().catch(() => {}) }
  }, 'externalAgent.owner(' + sessionId + ')')
  unfollowOwner = () => Promise.resolve(ownerDisposer?.())
  try {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('agent ' + sessionId + ' creation aborted')
    unfollowScope = loopCtx.effect(function* () {
      yield scope.rawDispose
      yield () => teardown()
    }, 'externalAgent.scope(' + sessionId + ')')
    detachSession = loopCtx.sessions.enter(session)
    loopCtx.sessions.announce(session)
    // Restore interrupted claims after the Session is announced and writable
    // (mirrors AgentLoop.initializeAgent's mailbox recovery before setup).
    facade.inbox.restoreInterrupted()
    // User steers saved for a previous process cannot target any live turn;
    // dropping them here prevents a ghost inject into a later unrelated turn.
    facade.discardRestoredUserSteers()
    const commit = await setup?.(scope.ctx, facade)
    commit?.commit?.()
    detachAgent = loopCtx.agents.enter(facade)
    await loopCtx.agents.announce(facade, source, signal)
    return { agent: facade, runtime: driverRuntime, link, dispose }
  } catch (error) {
    await dispose().catch(() => {})
    throw error
  } finally {
    preparation[Symbol.dispose]()
  }
}
