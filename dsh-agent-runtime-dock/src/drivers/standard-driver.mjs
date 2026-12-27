/**
 * Standard Agent Driver base contract.
 *
 * Every external Driver (Claude, OpenCode, ...) inherits this class. The base
 * enforces the synthetic Driver SPI consumed by `AgentRuntimeDock`:
 *
 *   manifest + createAgent / resume / createFromData / dispose
 *
 * and validates the Driver manifest with the shared protocol validator. The
 * public Agent surface returned inside every handle is the official DSH Agent
 * implemented by `ExternalAgentFacade`; Driver runtimes only implement the
 * inner execution SPI (`StandardDriverRuntime`).
 */

import { DriverCapabilityUnsupportedError, DriverInvalidError } from '../errors.mjs'
import { validateDriverManifest } from '../protocol.mjs'

export const STANDARD_DRIVER_METHODS = Object.freeze(['createAgent', 'resume', 'createFromData', 'dispose'])

function requireImplementationMethod(implementation, method) {
  if (implementation === null || typeof implementation !== 'object' || typeof implementation[method] !== 'function') {
    throw new TypeError(`Standard Agent Driver implementation is missing ${method}()`)
  }
}

/**
 * Base class for Dock Drivers. Instances expose the stable Driver SPI while
 * delegating concrete runtime work to `options.implementation`.
 */
export class StandardAgentDriver {
  /**
   * @param {{
   *   manifest: object,
   *   driverId?: string,
   *   runtimeId?: string,
   *   implementation: object,
   *   loopCtx?: object,
   *   manager?: object,
   * }} options
   */
  constructor(options) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('StandardAgentDriver requires an options object')
    }
    const { manifest, implementation } = options
    const issues = validateDriverManifest(manifest)
    if (issues.length > 0) {
      throw new DriverInvalidError(
        'Driver manifest does not satisfy the standard driver contract: ' +
          issues.map((issue) => `${issue.path} ${issue.message}`).join('; '),
        { details: { issues, driverId: manifest?.id } },
      )
    }
    if (implementation === null || typeof implementation !== 'object') {
      throw new TypeError('StandardAgentDriver requires an implementation object')
    }
    for (const method of STANDARD_DRIVER_METHODS) requireImplementationMethod(implementation, method)
    this.manifest = manifest
    this.driverId = options.driverId ?? manifest.id
    this.runtimeId = options.runtimeId ?? manifest.runtime?.kind
    this.loopCtx = options.loopCtx
    this.manager = options.manager
    this._implementation = implementation
  }

  /** True for every Driver built on this standard base. */
  get isStandardAgentDriver() {
    return true
  }

  async createAgent(ownerCtx, options) {
    return this._implementation.createAgent(ownerCtx, options)
  }

  async resume(ownerCtx, options, context) {
    return this._implementation.resume(ownerCtx, options, context)
  }

  async createFromData(ownerCtx, data, options, context) {
    return this._implementation.createFromData(ownerCtx, data, options, context)
  }

  async dispose() {
    return this._implementation.dispose()
  }

  /** Optional diagnostics preserved for existing tests and host tooling. */
  inspect() {
    if (typeof this._implementation.inspect === 'function') return this._implementation.inspect()
    return { activeSessions: 0, driverId: this.driverId, runtimeId: this.runtimeId }
  }
}

/** Whether a Driver was created through the standard base or carries its marker. */
export function isStandardAgentDriver(value) {
  return value instanceof StandardAgentDriver || value?.isStandardAgentDriver === true
}

/**
 * Base class for external Driver execution runtimes. The public DSH Agent
 * surface is owned by `ExternalAgentFacade`; runtimes implement only turn
 * execution, input delivery, cancellation, snapshot and disposal.
 */
export class StandardDriverRuntime {
  constructor(options = {}) {
    this.driverId = options.driverId
    this.runtimeId = options.runtimeId
    this.sessionId = options.sessionId
  }

  /**
   * Optional per-turn model preflight hook. Runtimes with selectable models
   * override this and must reject/fail before issuing a model request.
   */
  async prepareTurn() {
    return undefined
  }

  async send() {
    throw new DriverCapabilityUnsupportedError('Standard external runtime does not implement send()', {
      details: { driverId: this.driverId },
    })
  }

  async steer() {
    throw new DriverCapabilityUnsupportedError('Standard external runtime does not implement steer()', {
      details: { driverId: this.driverId },
    })
  }

  async inject() {
    throw new DriverCapabilityUnsupportedError('Standard external runtime does not implement inject()', {
      details: { driverId: this.driverId },
    })
  }

  async cancel() {
    return { cancelled: true }
  }

  async dispose() {}

  /** Bound maxTokens from the driver-owned live model context, when known. */
  boundMaxTokens() {
    return undefined
  }

  snapshot() {
    return { driverId: this.driverId, runtimeId: this.runtimeId, sessionId: this.sessionId }
  }
}
