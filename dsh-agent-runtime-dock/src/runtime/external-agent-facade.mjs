/**
 * Generic External Agent Facade (M3-B1).
 *
 * Presents any external Runtime as a genuine DSH `Agent` contract
 * implementation, with ordered Session/Agent publication, scope ownership,
 * quiescent teardown, and explicit capability refusal. Claude and Pi Drivers
 * can reuse this layer without copying OpenCode-specific code.
 *
 * The official DSH AgentLoop is never invoked for these sessions, so no
 * second model request can be issued by the host.
 */

import { SessionPreparation } from '@deepseek-ai/dsh-session-store'
import { importDshPackage } from '../dsh-packages.mjs'

const { agentEvents } = await importDshPackage('dsh-agent')
const { createScope } = await importDshPackage('dsh-scope')
import { DriverCapabilityUnsupportedError } from '../errors.mjs'

function extractText(message) {
  if (typeof message === 'string') return message
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('')
  return undefined
}

function normalizeInput(message) {
  const text = extractText(message)
  const blocks = Array.isArray(message?.content) ? message.content
    : typeof message === 'string' ? [{ type: 'text', text: message }]
    : undefined
  return { text, message, blocks }
}

export class ExternalAgentFacade {
  /**
   * @param {{
   *   loopCtx: object, session: object, agentOptions?: object, driverRuntime: object,
   *   driverId?: string,
   * }} options
   */
  constructor(options) {
    this.id = options.session.id
    this.session = options.session
    this.options = options.agentOptions ?? {}
    this.driverRuntime = options.driverRuntime
    this.driverId = options.driverId ?? 'external'
    this.scope = undefined
    this.dispatch = agentEvents(options.loopCtx, this)
    this._status = 'idle'
    this._disposed = false
    this._activityDone = Promise.resolve()
    this._modelSelection = { ...(this.options.provider && this.options.model ? { provider: this.options.provider, model: this.options.model } : {}) }
    const modelController = typeof options.modelController === 'function'
      ? options.modelController(this)
      : options.modelController
    if (modelController !== undefined) {
      if (typeof modelController.current !== 'function' || typeof modelController.select !== 'function') {
        throw new TypeError('ExternalAgentFacade modelController must provide current() and select()')
      }
      this.model = modelController
    } else {
      this.model = {
        current: () => Object.keys(this._modelSelection).length > 0 ? { ...this._modelSelection } : undefined,
        select: () => { throw new DriverCapabilityUnsupportedError('External runtime model selection is not supported', { details: { driverId: this.driverId } }) },
      }
    }
    this.inbox = {
      nextTurn: [],
      nextStep: [],
      clear: () => { throw new DriverCapabilityUnsupportedError('External runtime inbox is not managed by DSH') },
      append: () => { throw new DriverCapabilityUnsupportedError('External runtime inbox is not managed by DSH') },
      prepend: () => { throw new DriverCapabilityUnsupportedError('External runtime inbox is not managed by DSH') },
      replace: () => { throw new DriverCapabilityUnsupportedError('External runtime inbox is not managed by DSH') },
      remove: () => { throw new DriverCapabilityUnsupportedError('External runtime inbox is not managed by DSH') },
      splice: () => { throw new DriverCapabilityUnsupportedError('External runtime inbox is not managed by DSH') },
    }
  }

  attachScope(scope) {
    this.scope = scope
    return this
  }

  get ctx() {
    return this.scope?.ctx
  }

  get status() {
    return this._status
  }

  emitStatus(status) {
    if (this._disposed || status === this._status) return
    this._status = status
    this.dispatch.emit('agent/status', { status })
  }

  _assertLive() {
    if (this._disposed) {
      throw new DriverCapabilityUnsupportedError('External agent has been disposed', { details: { driverId: this.driverId, sessionId: this.id } })
    }
  }

  send(message, target, wakeup) {
    this._assertLive()
    if (target === 'next-turn' && wakeup !== false) return this.followup(message)
    if (target === 'next-step' && wakeup !== false) return this.steer(message)
    if ((target === 'next-step' || target === 'next-turn') && wakeup === false) return this.inject(message)
    throw new DriverCapabilityUnsupportedError('Unsupported external runtime input target', {
      details: { driverId: this.driverId, target, wakeup },
    })
  }

  followup(message) {
    this._assertLive()
    const input = normalizeInput(message)
    if (input.blocks === undefined || input.blocks.length === 0) {
      throw new DriverCapabilityUnsupportedError('External runtime requires a UserMessage with content blocks', { details: { driverId: this.driverId } })
    }
    this._activityDone = this._activityDone.then(() => this._driveTurn(input)).catch(() => {})
    return this._activityDone.catch(() => {})
  }

  async _driveTurn(input) {
    if (this._disposed) return
    this.emitStatus('running')
    try {
      await this.driverRuntime.send(input)
    } catch (error) {
      this.dispatch.emit('agent/error', { turn: 0, step: 1, error })
      throw error
    } finally {
      if (!this._disposed) this.emitStatus('idle')
    }
  }

  steer(message) {
    this._assertLive()
    const input = normalizeInput(message)
    if (input.blocks === undefined || input.blocks.length === 0) {
      throw new DriverCapabilityUnsupportedError('External runtime requires a UserMessage with content blocks', { details: { driverId: this.driverId } })
    }
    // DSH steer() on an idle agent starts a turn; on a running agent it must be
    // delivered during the active turn, not chained after whenIdle().
    if (this.status === 'idle') return this.followup(message)
    if (typeof this.driverRuntime.steer !== 'function') {
      throw new DriverCapabilityUnsupportedError('External runtime does not support steer', { details: { driverId: this.driverId } })
    }
    void Promise.resolve(this.driverRuntime.steer(input)).catch((error) => {
      this.dispatch.emit('agent/error', { turn: 0, step: 1, error })
    })
  }

  inject(message) {
    this._assertLive()
    const input = normalizeInput(message)
    if (input.blocks === undefined || input.blocks.length === 0) {
      throw new DriverCapabilityUnsupportedError('External runtime requires a UserMessage with content blocks', { details: { driverId: this.driverId } })
    }
    if (typeof this.driverRuntime.inject !== 'function') {
      throw new DriverCapabilityUnsupportedError('External runtime does not support inject', { details: { driverId: this.driverId } })
    }
    void Promise.resolve(this.driverRuntime.inject(input)).catch((error) => {
      this.dispatch.emit('agent/error', { turn: 0, step: 1, error })
    })
  }

  cancel(cause, options = {}) {
    if (this._disposed) return
    if (cause?.kind === 'disposed') {
      void this.dispose()
      return
    }
    void Promise.resolve(this.driverRuntime.cancel?.(cause, options)).catch(() => {})
  }

  whenIdle() {
    return this._activityDone
  }

  runMaintenance() {
    throw new DriverCapabilityUnsupportedError('External runtime maintenance is not supported', { details: { driverId: this.driverId } })
  }

  dispose() {
    if (this._disposed) return Promise.resolve()
    this._disposed = true
    return Promise.resolve().then(() => this.driverRuntime.dispose())
  }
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
