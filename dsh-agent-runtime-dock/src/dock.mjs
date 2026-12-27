/**
 * Dock core: registry + selection + the single AgentFactory facade (M1).
 *
 * This module is host-agnostic and imports no DSH package. The Cordis plugin
 * entry supplies the captured native factory and a link store; tests can
 * supply fake drivers, a fake host and an in-memory link store.
 *
 * There is deliberately no special branch for the native driver: every driver
 * implements the same `createAgent(ownerCtx, options)` /
 * `resume(ownerCtx, options)` / `createFromData(ownerCtx, data, options)` /
 * `dispose()` surface, and all routing, binding and link persistence happens
 * here for every driver equally.
 *
 * The Dock itself is installed on the DSH 0.4 host `ctx.agents.setFactory`
 * slot through `start(ownerCtx, request)`, which maps the host's
 * `AgentStartRequest` union onto those internal driver methods.
 */

import { DriverRegistry } from './registry.mjs'
import { CONTRACT_VERSION, DOCK_SERVICE_NAME } from './protocol.mjs'
import {
  DriverCreateFailedError,
  DriverInvalidError,
  DriverLinkMismatchError,
  DriverMissingError,
  DriverResumeFailedError,
  DriverSwitchForbiddenError,
  DriverUnknownError,
} from './errors.mjs'
import {
  assertDriverLink,
  buildDriverLink,
  createMemoryLinkStore,
  sessionLinkFromEvents,
} from './link.mjs'

function nonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`)
  }
  return value
}

function validateHandle(handle, driverId) {
  if (handle === null || typeof handle !== 'object') {
    throw new DriverInvalidError(`Driver "${driverId}" did not return a session handle`, {
      details: { driverId },
    })
  }
  if (handle.agent === null || typeof handle.agent !== 'object') {
    throw new DriverInvalidError(`Driver "${driverId}" handle is missing agent`, {
      details: { driverId },
    })
  }
  if (typeof handle.dispose !== 'function') {
    throw new DriverInvalidError(`Driver "${driverId}" handle is missing dispose()`, {
      details: { driverId },
    })
  }
  if (handle.runtime === null || typeof handle.runtime !== 'object') {
    throw new DriverInvalidError(`Driver "${driverId}" handle is missing runtime`, {
      details: { driverId },
    })
  }
  return handle
}

export class AgentRuntimeDock {
  /**
   * @param {{
   *   contractVersion?: string,
   *   levelMismatchPolicy?: 'reject' | 'warn',
   *   defaultDriver?: string,
   *   sessionDrivers?: Record<string, string>,
   *   linkStore?: object,
   * }} [options]
   */
  constructor(options = {}) {
    this.contractVersion = options.contractVersion ?? CONTRACT_VERSION
    this.serviceName = DOCK_SERVICE_NAME
    this.drivers = new DriverRegistry(options)
    /** M0 boundary: remains false until the host factory slot is owned. */
    this.factoryAttached = false

    this.linkStore = options.linkStore ?? createMemoryLinkStore()
    this.defaultDriver = undefined
    this.sessionDrivers = new Map()
    this.bindings = new Map()
    /** Live wrapped handles by session id (capability for blank-session rebind). */
    this.liveHandles = new Map()
    this.disposed = false
    if (options.defaultDriver !== undefined) {
      this.defaultDriver = nonEmptyString(options.defaultDriver, 'defaultDriver')
    }
    if (options.sessionDrivers !== undefined) {
      if (options.sessionDrivers === null || typeof options.sessionDrivers !== 'object' || Array.isArray(options.sessionDrivers)) {
        throw new TypeError('sessionDrivers must be an object mapping session ids to driver ids')
      }
      for (const [sessionId, driverId] of Object.entries(options.sessionDrivers)) {
        this.sessionDrivers.set(
          nonEmptyString(sessionId, 'sessionDrivers key'),
          nonEmptyString(driverId, `sessionDrivers["${sessionId}"]`),
        )
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Registry                                                         */
  /* ---------------------------------------------------------------- */

  registerDriver(driver) {
    const dispose = this.drivers.register(driver)
    return () => {
      const removed = dispose()
      if (removed && this.defaultDriver === driver.manifest.id) {
        this.defaultDriver = undefined
      }
      return removed
    }
  }

  getDriver(id) {
    return this.drivers.get(id)
  }

  requireDriver(id) {
    return this.drivers.require(id)
  }

  listDrivers() {
    return this.drivers.list()
  }

  /* ---------------------------------------------------------------- */
  /* Selection                                                        */
  /* ---------------------------------------------------------------- */

  setDefaultDriver(id) {
    if (id === undefined || id === null) {
      this.defaultDriver = undefined
      return this
    }
    // Not validated against the registry here: drivers may be installed by
    // separate plugins after the Dock starts. Selection resolves lazily and
    // reports DRIVER_UNKNOWN if the configured driver is still absent.
    this.defaultDriver = nonEmptyString(id, 'driver id')
    return this
  }

  getDefaultDriver() {
    return this.defaultDriver
  }

  /**
   * Select the driver for a session before it is bound. Once a session has
   * been bound to a driver (created or resumed through the Dock), switching is
   * forbidden for that session.
   */
  selectDriver(sessionId, driverId) {
    nonEmptyString(sessionId, 'sessionId')
    nonEmptyString(driverId, 'driverId')
    this.drivers.require(driverId)
    const bound = this.bindings.get(sessionId)
    if (bound !== undefined && bound !== driverId) {
      throw new DriverSwitchForbiddenError(
        `Session "${sessionId}" is bound to driver "${bound}" and cannot switch to "${driverId}"`,
        { details: { sessionId, boundDriverId: bound, requestedDriverId: driverId } },
      )
    }
    const existing = this.sessionDrivers.get(sessionId)
    if (existing !== undefined && existing !== driverId) {
      throw new DriverSwitchForbiddenError(
        `Session "${sessionId}" already selects driver "${existing}" and cannot switch to "${driverId}"`,
        { details: { sessionId, boundDriverId: existing, requestedDriverId: driverId } },
      )
    }
    this.sessionDrivers.set(sessionId, driverId)
    return this
  }

  getSelectedDriver(sessionId) {
    return this.sessionDrivers.get(sessionId)
  }

  clearDriverSelection(sessionId) {
    nonEmptyString(sessionId, 'sessionId')
    const bound = this.bindings.get(sessionId)
    if (bound !== undefined) {
      throw new DriverSwitchForbiddenError(`Session "${sessionId}" is bound to driver "${bound}" and cannot be re-routed`, {
        details: { sessionId, boundDriverId: bound },
      })
    }
    return this.sessionDrivers.delete(sessionId)
  }

  /** In-memory mirror of the persisted binding (diagnostics/tests). */
  getBinding(sessionId) {
    return this.bindings.get(sessionId)
  }

  /* ---------------------------------------------------------------- */
  /* Factory surface used by ctx.agents                               */
  /* ---------------------------------------------------------------- */

  _selectForCreate(sessionId) {
    const selected = this.sessionDrivers.get(sessionId)
    const bound = this.bindings.get(sessionId)
    const driverId = selected ?? bound ?? this.defaultDriver
    if (driverId === undefined) {
      throw new DriverMissingError(
        `No driver is selected for session "${sessionId}" and no default driver is configured`,
        { details: { sessionId, registered: this.listDrivers().map((item) => item.id) } },
      )
    }
    if (bound !== undefined && bound !== driverId) {
      throw new DriverSwitchForbiddenError(
        `Session "${sessionId}" is bound to driver "${bound}" and cannot be created on "${driverId}"`,
        { details: { sessionId, boundDriverId: bound, requestedDriverId: driverId } },
      )
    }
    return { driver: this.drivers.require(driverId), driverId }
  }

  async _persistLink(handle, input) {
    const previous = input.previousLink
    const driverLink = input.driverLink ?? handle.link ?? {}
    const header = handle.agent?.session?.header ?? {}
    const link = buildDriverLink({
      driverId: input.driverId,
      sessionId: input.sessionId,
      bindingMode: input.bindingMode,
      driverLink,
      header,
      agentOptions: input.agentOptions,
      previous,
    })
    try {
      await this.linkStore.write(handle.agent, link)
    } catch (error) {
      throw new DriverLinkMismatchError(`Failed to persist driver link for session "${input.sessionId}": ${error?.message ?? error}`, {
        cause: error,
        details: { sessionId: input.sessionId, driverId: input.driverId },
      })
    }
    this.bindings.set(input.sessionId, input.driverId)
    return link
  }

  _wrapHandle(handle, { driverId, link }) {
    let disposePromise
    return {
      agent: handle.agent,
      runtime: handle.runtime,
      link,
      driverId,
      nativeSessionId: link.nativeSessionId,
      originalHandle: handle.originalHandle ?? handle,
      dispose() {
        disposePromise ??= Promise.resolve().then(() => handle.dispose())
        return disposePromise
      },
    }
  }

  /**
   * DSH 0.4 AgentFactory entry point: the plugin registers this object as the
   * host registry's single factory, and the registry calls
   * `start(ownerCtx, request)`. `request.kind` is `'create'`, `'resume'` or
   * `'data'`.
   */
  async start(ownerCtx, request) {
    if (request === null || typeof request !== 'object' || Array.isArray(request)) {
      throw new TypeError('start() requires an AgentStartRequest object')
    }
    switch (request.kind) {
      case 'create': {
        if (typeof request.sessionId !== 'string' || request.sessionId.length === 0) {
          throw new TypeError('start({ kind: "create" }) requires sessionId')
        }
        return this.createAgent(ownerCtx, {
          sessionId: request.sessionId,
          ...(request.meta === undefined ? {} : { meta: request.meta }),
          ...(request.agentOptions === undefined ? {} : { agentOptions: request.agentOptions }),
          ...(request.setup === undefined ? {} : { setup: request.setup }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        })
      }
      case 'resume': {
        if (typeof request.sessionId !== 'string' || request.sessionId.length === 0) {
          throw new TypeError('start({ kind: "resume" }) requires sessionId')
        }
        return this.resume(ownerCtx, {
          resumeSessionId: request.sessionId,
          ...(request.agentOptions === undefined ? {} : { agentOptions: request.agentOptions }),
          ...(request.setup === undefined ? {} : { setup: request.setup }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        })
      }
      case 'data': {
        if (request.data === null || typeof request.data !== 'object') {
          throw new TypeError('start({ kind: "data" }) requires data')
        }
        return this.createFromData(ownerCtx, request.data, {
          mode: 'create',
          ...(request.agentOptions === undefined ? {} : { agentOptions: request.agentOptions }),
          ...(request.setup === undefined ? {} : { setup: request.setup }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        })
      }
      default:
        throw new TypeError(`start() received unsupported request kind: ${String(request.kind)}`)
    }
  }

  async createAgent(ownerCtx, options) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('createAgent() requires an options object')
    }
    const sessionId = nonEmptyString(options.sessionId, 'options.sessionId')
    const { driver, driverId } = this._selectForCreate(sessionId)
    let handle
    try {
      handle = await driver.createAgent(ownerCtx, options)
    } catch (error) {
      if (error?.code?.startsWith?.('DRIVER_')) throw error
      if (error instanceof DriverInvalidError) throw error
      // Preserve the native factory's original error objects/messages.
      throw error
    }
    try {
      validateHandle(handle, driverId)
    } catch (error) {
      await Promise.resolve(handle?.dispose?.()).catch(() => {})
      throw error
    }
    const previous = undefined
    let link
    try {
      link = await this._persistLink(handle, {
        driverId,
        sessionId,
        bindingMode: 'created',
        driverLink: handle.link,
        agentOptions: options.agentOptions,
        previousLink: previous,
      })
    } catch (error) {
      await Promise.resolve(handle.dispose()).catch(() => {})
      throw error
    }
    return this._trackLiveHandle(sessionId, this._wrapHandle(handle, { driverId, link }), options.agentOptions, {
      setup: options.setup,
      meta: options.meta,
    })
  }

  /** Remember the live handle so a blank session can be disposed and rebound. */
  _trackLiveHandle(sessionId, wrapped, agentOptions, extras = {}) {
    const originalDispose = wrapped.dispose.bind(wrapped)
    wrapped.dispose = () => {
      const current = this.liveHandles.get(sessionId)
      if (current !== undefined && current.handle === wrapped) this.liveHandles.delete(sessionId)
      return originalDispose()
    }
    this.liveHandles.set(sessionId, {
      handle: wrapped,
      agentOptions,
      ...(extras.setup === undefined ? {} : { setup: extras.setup }),
      ...(extras.meta === undefined ? {} : { meta: extras.meta }),
    })
    return wrapped
  }

  async _resolveResume(sessionId) {
    let rawLink
    try {
      rawLink = await this.linkStore.read(sessionId)
    } catch (error) {
      // A missing persisted session is not a link-store failure: let the
      // selected driver's resume produce its own persistence error.
      if (error?.name === 'SessionPersistenceNotFoundError') rawLink = undefined
      else throw error
    }
    const link = rawLink === undefined ? undefined : assertDriverLink(rawLink, { dshSessionId: sessionId })
    const selected = this.sessionDrivers.get(sessionId)
    const bound = link?.driverId ?? this.bindings.get(sessionId)
    if (bound !== undefined) {
      if (selected !== undefined && selected !== bound) {
        throw new DriverSwitchForbiddenError(
          `Session "${sessionId}" is bound to driver "${bound}" and cannot resume on "${selected}"`,
          { details: { sessionId, boundDriverId: bound, requestedDriverId: selected } },
        )
      }
      const driverId = bound
      return { driver: this.drivers.require(driverId), driverId, previousLink: link }
    }
    const driverId = selected ?? this.defaultDriver
    if (driverId === undefined) {
      throw new DriverMissingError(
        `No driver is selected for session "${sessionId}" and no default driver is configured`,
        { details: { sessionId, registered: this.listDrivers().map((item) => item.id) } },
      )
    }
    return { driver: this.drivers.require(driverId), driverId, previousLink: undefined }
  }

  async resume(ownerCtx, options) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('resume() requires an options object')
    }
    const sessionId = nonEmptyString(options.resumeSessionId, 'options.resumeSessionId')
    const { driver, driverId, previousLink } = await this._resolveResume(sessionId)
    let handle
    try {
      handle = await driver.resume(ownerCtx, options, { driverId, link: previousLink })
    } catch (error) {
      if (error?.code?.startsWith?.('DRIVER_')) throw error
      if (error instanceof DriverInvalidError) throw error
      throw error
    }
    try {
      validateHandle(handle, driverId)
    } catch (error) {
      await Promise.resolve(handle?.dispose?.()).catch(() => {})
      throw error
    }
    let link
    try {
      link = await this._persistLink(handle, {
        driverId,
        sessionId,
        bindingMode: 'resumed',
        driverLink: handle.link,
        agentOptions: options.agentOptions,
        previousLink,
      })
    } catch (error) {
      await Promise.resolve(handle.dispose()).catch(() => {})
      throw error
    }
    return this._trackLiveHandle(sessionId, this._wrapHandle(handle, { driverId, link }), options.agentOptions, {
      setup: options.setup,
    })
  }

  /**
   * Rebind a blank session to another driver. The host supplies isBlank and
   * data/agent recreation hooks; the Dock owns selection, teardown, rollback
   * and the live-handle map.
   */
  async rebindBlankSession(sessionId, driverId, hooks = {}) {
    nonEmptyString(sessionId, 'sessionId')
    nonEmptyString(driverId, 'driverId')
    this.drivers.require(driverId)
    const record = this.liveHandles.get(sessionId)
    if (record === undefined || typeof hooks.isBlank !== 'function' || !(await hooks.isBlank(sessionId))) {
      throw new DriverSwitchForbiddenError(
        `Session "${sessionId}" is bound and cannot switch to driver "${driverId}"`,
        { details: { sessionId, driverId } },
      )
    }
    if (typeof hooks.openData !== 'function' || typeof hooks.recreate !== 'function') {
      throw new TypeError('rebindBlankSession requires openData and recreate hooks')
    }
    const previousSelection = this.sessionDrivers.get(sessionId)
    const rollbackDriverId = previousSelection ?? this.bindings.get(sessionId) ?? this.defaultDriver
    await record.handle.dispose()
    const rollback = async () => {
      if (rollbackDriverId === undefined) return false
      this.sessionDrivers.set(sessionId, rollbackDriverId)
      let data
      try {
        data = await hooks.openData(sessionId)
        await hooks.recreate(data, { agentOptions: record.agentOptions, setup: record.setup })
        return typeof hooks.isLive === 'function' ? hooks.isLive(sessionId) === true : true
      } catch {
        try { await Promise.resolve(data?.close?.()) } catch { /* best effort */ }
        return false
      } finally {
        if (previousSelection === undefined) this.sessionDrivers.delete(sessionId)
        else this.sessionDrivers.set(sessionId, previousSelection)
      }
    }
    let data
    try {
      data = await hooks.openData(sessionId)
    } catch (error) {
      const rollbackRecreated = await rollback()
      const wrapped = Object.assign(
        new Error('blank rebind could not reopen session data: ' + String(error?.message ?? error)),
        {
          code: 'DRIVER_SWITCH_FORBIDDEN',
          cause: error,
          details: { sessionId, driverId, sessionRecreated: rollbackRecreated },
        },
      )
      throw wrapped
    }
    this.sessionDrivers.set(sessionId, driverId)
    try {
      await hooks.recreate(data, { agentOptions: record.agentOptions, setup: record.setup })
    } catch (error) {
      try { await Promise.resolve(data.close?.()) } catch { /* best effort */ }
      const rollbackRecreated = await rollback()
      if (error !== null && typeof error === 'object') {
        try {
          const existing = error.details !== null && typeof error.details === 'object' ? error.details : {}
          error.details = { ...existing, sessionId, driverId, sessionRecreated: rollbackRecreated }
        } catch { /* diagnostics flag is best-effort; the original error wins */ }
      }
      throw error
    } finally {
      if (this.sessionDrivers.get(sessionId) === driverId) this.sessionDrivers.delete(sessionId)
    }
  }

  _linkFromData(data, sessionId) {
    try {
      const events = typeof data?.snapshotEvents === 'function' ? data.snapshotEvents() : undefined
      const raw = sessionLinkFromEvents(events)
      return raw === undefined ? undefined : assertDriverLink(raw, { dshSessionId: sessionId })
    } catch (error) {
      if (error instanceof DriverLinkMismatchError) throw error
      return undefined
    }
  }

  async createFromData(ownerCtx, data, options) {
    if (data === null || typeof data !== 'object') {
      throw new TypeError('createFromData() requires SessionData')
    }
    if (options === null || typeof options !== 'object') {
      await data.close?.().catch?.(() => {})
      throw new TypeError('createFromData() requires an options object')
    }
    const mode = options.mode
    if (mode !== 'create' && mode !== 'restore') {
      await data.close?.().catch?.(() => {})
      throw new TypeError('createFromData() options.mode must be "create" or "restore"')
    }
    const sessionId = data.header?.id ?? data.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      await data.close?.().catch?.(() => {})
      throw new TypeError('SessionData is missing its session id')
    }

    let driverId
    let driver
    let previousLink
    try {
      if (mode === 'restore') {
        previousLink = this._linkFromData(data, sessionId)
        const selected = this.sessionDrivers.get(sessionId)
        const bound = previousLink?.driverId ?? this.bindings.get(sessionId)
        if (bound !== undefined) {
          if (selected !== undefined && selected !== bound) {
            throw new DriverSwitchForbiddenError(
              `Session "${sessionId}" is bound to driver "${bound}" and cannot restore on "${selected}"`,
              { details: { sessionId, boundDriverId: bound, requestedDriverId: selected } },
            )
          }
          driverId = bound
        } else {
          driverId = selected ?? this.defaultDriver
        }
      } else {
        driverId = this.sessionDrivers.get(sessionId) ?? this.defaultDriver
      }
      if (driverId === undefined) {
        throw new DriverMissingError(
          `No driver is selected for session "${sessionId}" and no default driver is configured`,
          { details: { sessionId, registered: this.listDrivers().map((item) => item.id) } },
        )
      }
      driver = this.drivers.require(driverId)
    } catch (error) {
      // The registry owns `data` from the call onward; never leak an open handle.
      await Promise.resolve(data.close?.()).catch(() => {})
      throw error
    }

    let handle
    try {
      handle = await driver.createFromData(ownerCtx, data, options, {
        driverId,
        link: previousLink,
      })
    } catch (error) {
      // The registry owns `data` from the call onward. Official factories close
      // it themselves, but drivers can reject during preflight before handing
      // it to their runtime; close defensively so a failed rebind never leaves
      // the Session write handle (and its lease) open.
      await Promise.resolve(data.close?.()).catch(() => {})
      if (error?.code?.startsWith?.('DRIVER_')) throw error
      throw error
    }
    try {
      validateHandle(handle, driverId)
    } catch (error) {
      await Promise.resolve(handle?.dispose?.()).catch(() => {})
      await Promise.resolve(data.close?.()).catch(() => {})
      throw error
    }
    let link
    try {
      link = await this._persistLink(handle, {
        driverId,
        sessionId,
        bindingMode: mode === 'restore' ? 'resumed' : 'created',
        driverLink: handle.link,
        agentOptions: options.agentOptions,
        previousLink,
      })
    } catch (error) {
      await Promise.resolve(handle.dispose()).catch(() => {})
      throw error
    }
    return this._trackLiveHandle(sessionId, this._wrapHandle(handle, { driverId, link }), options.agentOptions, {
      setup: options.setup,
    })
  }

  /** Release in-memory routing state. Does not dispose host agents. */
  dispose() {
    this.disposed = true
    this.sessionDrivers.clear()
    this.bindings.clear()
    this.liveHandles.clear()
    this.defaultDriver = undefined
  }
}

export function createAgentRuntimeDock(options = {}) {
  return new AgentRuntimeDock(options)
}

export { DriverCreateFailedError, DriverResumeFailedError, DriverUnknownError }
