/**
 * DriverRegistry — M0 registration and lookup for the Agent Runtime Dock.
 *
 * The registry validates manifests/capabilities and enforces unique driver ids.
 * It does NOT select drivers per session, does NOT touch sessions, and does NOT
 * call ctx.agents.setFactory(); those belong to later milestones.
 */

import {
  CONTRACT_VERSION,
  LEVEL_MISMATCH_POLICIES,
  parseSemver,
  validateDriver,
} from './protocol.mjs'
import { DriverDuplicateError, DriverUnknownError } from './errors.mjs'

export class DriverRegistry {
  #entries = new Map()
  #contractVersion
  #levelMismatchPolicy

  /**
   * @param {{ contractVersion?: string, levelMismatchPolicy?: 'reject' | 'warn' }} [options]
   */
  constructor(options = {}) {
    const contractVersion = options.contractVersion ?? CONTRACT_VERSION
    const levelMismatchPolicy = options.levelMismatchPolicy ?? 'reject'
    if (parseSemver(contractVersion) === null) {
      throw new TypeError('contractVersion must be a valid semver string')
    }
    if (!LEVEL_MISMATCH_POLICIES.includes(levelMismatchPolicy)) {
      throw new TypeError(`levelMismatchPolicy must be one of ${LEVEL_MISMATCH_POLICIES.join(', ')}`)
    }
    this.#contractVersion = contractVersion
    this.#levelMismatchPolicy = levelMismatchPolicy
  }

  get contractVersion() {
    return this.#contractVersion
  }

  get levelMismatchPolicy() {
    return this.#levelMismatchPolicy
  }

  get size() {
    return this.#entries.size
  }

  /**
   * Validate and register a driver.
   *
   * @param {object} driver
   * @returns {() => boolean} idempotent disposer; true when it removed this registration
   * @throws {DriverInvalidError | CompatLevelMismatchError | DriverDuplicateError}
   */
  register(driver) {
    const { manifest, derivedLevel, warnings } = validateDriver(driver, {
      contractVersion: this.#contractVersion,
      levelMismatchPolicy: this.#levelMismatchPolicy,
    })
    const { id } = manifest
    if (this.#entries.has(id)) {
      throw new DriverDuplicateError(`Driver "${id}" is already registered`, {
        details: { driverId: id },
      })
    }
    const entry = Object.freeze({
      driver,
      manifest,
      derivedLevel,
      warnings,
    })
    this.#entries.set(id, entry)
    let disposed = false
    return () => {
      if (disposed) return false
      disposed = true
      // Only remove our own registration; a later registration with the same
      // id must not be removed by an old disposer.
      if (this.#entries.get(id) !== entry) return false
      this.#entries.delete(id)
      return true
    }
  }

  /**
   * @param {string} id
   * @returns {boolean}
   */
  unregister(id) {
    return this.#entries.delete(id)
  }

  /** @param {string} id */
  has(id) {
    return this.#entries.has(id)
  }

  /**
   * @param {string} id
   * @returns {object | undefined}
   */
  get(id) {
    return this.#entries.get(id)?.driver
  }

  /**
   * @param {string} id
   * @returns {object}
   * @throws {DriverUnknownError}
   */
  require(id) {
    const entry = this.#entries.get(id)
    if (!entry) {
      throw new DriverUnknownError(`Driver "${String(id)}" is not registered`, {
        details: { driverId: id, registered: this.list().map((item) => item.id) },
      })
    }
    return entry.driver
  }

  /**
   * Registration details for diagnostics/tests (not the driver object itself).
   * @param {string} id
   */
  inspect(id) {
    const entry = this.#entries.get(id)
    if (!entry) return undefined
    return Object.freeze({
      manifest: entry.manifest,
      derivedLevel: entry.derivedLevel,
      warnings: entry.warnings,
    })
  }

  /**
   * Stable, sorted summaries for UI/selection layers.
   */
  list() {
    return [...this.#entries.values()]
      .map((entry) =>
        Object.freeze({
          id: entry.manifest.id,
          displayName: entry.manifest.displayName,
          version: entry.manifest.version,
          compatLevel: entry.manifest.compatLevel,
          derivedLevel: entry.derivedLevel,
          ...(entry.manifest.runtime?.kind === undefined ? {} : { runtimeKind: entry.manifest.runtime.kind }),
        }),
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }
}
