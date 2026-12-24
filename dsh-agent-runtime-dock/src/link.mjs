/**
 * DriverSessionLink helpers (M1).
 *
 * Pure module: no DSH or Cordis imports, so the Dock core and unit tests can
 * build and validate links without the host packages. The persisted record
 * type follows the v0.1 contract:
 *
 *   plugin:agent-driver/session-link
 *
 * The latest committed record in the DSH Session log wins. The Dock treats the
 * log as the source of truth; no sidecar JSON index is required in M1.
 */

import { createHash } from 'node:crypto'
import { DriverLinkMismatchError } from './errors.mjs'

export const SESSION_LINK_RECORD_TYPE = 'plugin:agent-driver/session-link'
export const SESSION_LINK_VERSION = 1

const BINDING_MODES = new Set(['created', 'resumed', 'imported'])
const IMPORT_STATES = new Set(['reserved', 'session-created', 'hydrated', 'attached', 'committed'])

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function isJsonSafe(value, seen = new Set()) {
  if (value === null) return true
  const type = typeof value
  if (type === 'string' || type === 'boolean') return true
  if (type === 'number') return Number.isFinite(value)
  if (type !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  let ok = true
  if (Array.isArray(value)) {
    ok = value.every((item) => isJsonSafe(item, seen))
  } else {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      ok = false
    } else {
      ok = Object.values(value).every((item) => isJsonSafe(item, seen))
    }
  }
  seen.delete(value)
  return ok
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

/**
 * Deterministic fingerprint of the configuration fields that affect resume.
 * Unknown/undefined fields are omitted so equivalent configs hash equally.
 */
export function computeConfigFingerprint(parts = {}) {
  const normalized = {}
  for (const key of Object.keys(parts).sort()) {
    const value = parts[key]
    if (value !== undefined) normalized[key] = value
  }
  return `sha256:${createHash('sha256').update(stableStringify(normalized)).digest('hex')}`
}

/** Validate a persisted DriverSessionLink and return it, or throw DRIVER_LINK_MISMATCH. */
export function assertDriverLink(link, expected = {}) {
  const fail = (message) => {
    throw new DriverLinkMismatchError(message, { details: { expected, link } })
  }
  if (link === null || typeof link !== 'object' || Array.isArray(link)) fail('persisted driver link is not an object')
  if (link.version !== SESSION_LINK_VERSION) fail(`unsupported driver link version ${String(link.version)}`)
  if (!isNonEmptyString(link.dshSessionId)) fail('driver link is missing dshSessionId')
  if (!isNonEmptyString(link.driverId)) fail('driver link is missing driverId')
  if (!isNonEmptyString(link.runtimeKind)) fail('driver link is missing runtimeKind')
  if (link.nativeSessionId !== null && !isNonEmptyString(link.nativeSessionId)) {
    fail('driver link nativeSessionId must be a non-empty string or null')
  }
  if (link.nativeCwd !== undefined && typeof link.nativeCwd !== 'string') fail('driver link nativeCwd must be a string')
  if (link.nativeFormatVersion !== undefined && typeof link.nativeFormatVersion !== 'string') {
    fail('driver link nativeFormatVersion must be a string')
  }
  if (link.resumeToken !== undefined && typeof link.resumeToken !== 'string') fail('driver link resumeToken must be a string')
  if (!BINDING_MODES.has(link.bindingMode)) fail(`driver link has invalid bindingMode "${String(link.bindingMode)}"`)
  if (!isNonEmptyString(link.configFingerprint)) fail('driver link is missing configFingerprint')
  if (link.importState !== undefined && !IMPORT_STATES.has(link.importState)) {
    fail(`driver link has invalid importState "${String(link.importState)}"`)
  }
  if (link.nativeForkOf !== undefined && !isNonEmptyString(link.nativeForkOf)) {
    fail('driver link nativeForkOf must be a non-empty string')
  }
  if (!Number.isFinite(link.createdAt) || !Number.isFinite(link.lastUsedAt)) {
    fail('driver link timestamps must be finite epoch-ms numbers')
  }
  if (link.extra !== undefined && (link.extra === null || typeof link.extra !== 'object' || Array.isArray(link.extra))) {
    fail('driver link extra must be an object')
  }
  if (expected.dshSessionId !== undefined && link.dshSessionId !== expected.dshSessionId) {
    fail(`driver link belongs to session "${link.dshSessionId}", not "${expected.dshSessionId}"`)
  }
  if (expected.driverId !== undefined && link.driverId !== expected.driverId) {
    fail(`driver link is bound to driver "${link.driverId}", not "${expected.driverId}"`)
  }
  if (expected.runtimeKind !== undefined && link.runtimeKind !== expected.runtimeKind) {
    fail(`driver link runtime "${link.runtimeKind}" does not match "${expected.runtimeKind}"`)
  }
  if (!isJsonSafe(link)) fail('driver link is not losslessly JSON-serializable')
  return link
}

/**
 * Build the link persisted for a session. `driverHandle.link` supplies
 * driver-owned fields (runtimeKind, nativeSessionId, ...); everything else is
 * owned by the Dock.
 *
 * @param {{
 *   driverId: string,
 *   sessionId: string,
 *   bindingMode: 'created'|'resumed'|'imported',
 *   driverLink?: object,
 *   header?: { cwd?: string, agentPreset?: string },
 *   agentOptions?: { provider?: string, model?: string, reasoningEffort?: string },
 *   previous?: object,
 *   now?: number,
 *   extra?: object,
 * }} input
 */
export function buildDriverLink(input) {
  const now = input.now ?? Date.now()
  const previous = input.previous
  const driverLink = input.driverLink ?? {}
  const nativeSessionId =
    driverLink.nativeSessionId === undefined ? null : driverLink.nativeSessionId
  const runtimeKind = driverLink.runtimeKind ?? input.driverId
  const link = {
    version: SESSION_LINK_VERSION,
    dshSessionId: input.sessionId,
    driverId: input.driverId,
    runtimeKind,
    nativeSessionId,
    ...(driverLink.nativeCwd !== undefined
      ? { nativeCwd: driverLink.nativeCwd }
      : input.header?.cwd !== undefined
        ? { nativeCwd: input.header.cwd }
        : {}),
    ...(driverLink.nativeFormatVersion === undefined ? {} : { nativeFormatVersion: driverLink.nativeFormatVersion }),
    ...(driverLink.resumeToken === undefined ? {} : { resumeToken: driverLink.resumeToken }),
    bindingMode: input.bindingMode,
    configFingerprint: computeConfigFingerprint({
      driverId: input.driverId,
      runtimeKind,
      cwd: input.header?.cwd,
      provider: input.agentOptions?.provider,
      model: input.agentOptions?.model,
      reasoningEffort: input.agentOptions?.reasoningEffort,
      driverConfig: driverLink.config,
    }),
    ...(previous?.importState === undefined ? {} : { importState: previous.importState }),
    ...(driverLink.nativeForkOf === undefined
      ? previous?.nativeForkOf === undefined
        ? {}
        : { nativeForkOf: previous.nativeForkOf }
      : { nativeForkOf: driverLink.nativeForkOf }),
    createdAt: previous?.createdAt ?? now,
    lastUsedAt: now,
    ...(input.extra !== undefined ? { extra: input.extra } : driverLink.extra !== undefined ? { extra: driverLink.extra } : {}),
  }
  return assertDriverLink(link, { dshSessionId: input.sessionId, driverId: input.driverId })
}

/**
 * Return the latest `plugin:agent-driver/session-link` record from a Session
 * event list (stored or live), or undefined.
 */
export function sessionLinkFromEvents(events) {
  if (!Array.isArray(events)) return undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event && event.ignorable === true && event.type === SESSION_LINK_RECORD_TYPE) {
      return event.data
    }
  }
  return undefined
}

/**
 * Minimal in-memory link store used by pure unit tests and as the safe
 * fallback when a Dock is constructed without a host persistence adapter.
 * Not durable across Dock instances.
 */
export function createMemoryLinkStore() {
  const links = new Map()
  return {
    async read(sessionId) {
      const value = links.get(sessionId)
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
    },
    readFromData() {
      return undefined
    },
    async write(agent, link) {
      links.set(link.dshSessionId, JSON.parse(JSON.stringify(link)))
    },
    entries() {
      return [...links.entries()]
    },
  }
}
