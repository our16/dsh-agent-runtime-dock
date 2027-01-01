/**
 * DSH Agent Driver Contract v0.1 — pure protocol helpers (M0).
 *
 * No DSH package is imported here. The rules mirror the 0.4.0-rc.1 host
 * contracts documented in docs/00-joint-audit-report.md and
 * docs/01-agent-driver-contract.md.
 */

import { randomUUID } from 'node:crypto'
import {
  CompatLevelMismatchError,
  ContractVersionUnsupportedError,
  DriverInvalidError,
} from './errors.mjs'

/* ------------------------------------------------------------------ */
/* Constants                                                            */
/* ------------------------------------------------------------------ */

export const CONTRACT_VERSION = '0.1.0'
export const DOCK_SERVICE_NAME = 'agentRuntimeDock'
export const PLUGIN_RECORD_PREFIX = 'plugin:'
export const DRIVER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/

/** L0 (model adapter) is deliberately not a driver compatibility level. */
export const COMPAT_LEVELS = Object.freeze(['L1', 'L2', 'L3'])
export const LEVEL_MISMATCH_POLICIES = Object.freeze(['reject', 'warn'])

const LEVEL_RANK = Object.freeze({ L0: 0, L1: 1, L2: 2, L3: 3 })

/** Static L3 ceiling: every native capability flag must be declared true. */
export const L3_NATIVE_REQUIREMENTS = Object.freeze([
  'configSources',
  'plugins',
  'hooks',
  'mcpServers',
  'redaction',
  'uiActivityProjection',
])

/**
 * Runtime-native L3 profiles. The default profile is the historical Claude
 * native surface (all six flags). A protocol runtime such as ACP declares its
 * own applicable native surface; non-applicable flags remain explicitly false
 * in the manifest and are never counted as supported.
 */
export const L3_NATIVE_PROFILES = Object.freeze({
  acp: Object.freeze(['configSources', 'mcpServers', 'redaction', 'uiActivityProjection']),
})

export const DRIVER_HOST_PERMISSIONS = Object.freeze([
  'session.read',
  'session.appendKnown',
  'session.pluginRecord',
  'tools.list',
  'tools.execute',
  'approval.request',
  'userQuestions.ask',
  'attachments.read',
  'models.read',
  'web.register',
  'workspace.attach',
  'sessionTitle.write',
])

/* ------------------------------------------------------------------ */
/* Semver (subset sufficient for contract ranges)                       */
/* ------------------------------------------------------------------ */

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

/**
 * Parse a strict semver string. Returns null when invalid.
 * @param {unknown} value
 */
export function parseSemver(value) {
  if (typeof value !== 'string') return null
  const match = SEMVER_PATTERN.exec(value.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function compareIdentifiers(a, b) {
  const aNumeric = /^\d+$/.test(a)
  const bNumeric = /^\d+$/.test(b)
  if (aNumeric && bNumeric) return Math.sign(Number(a) - Number(b))
  if (aNumeric) return -1
  if (bNumeric) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

function compareParsed(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    const diff = a[key] - b[key]
    if (diff !== 0) return Math.sign(diff)
  }
  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1
  const length = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < length; i += 1) {
    if (i >= aPre.length) return -1
    if (i >= bPre.length) return 1
    const diff = compareIdentifiers(aPre[i], bPre[i])
    if (diff !== 0) return diff
  }
  return 0
}

/** @param {unknown} a @param {unknown} b */
export function compareSemver(a, b) {
  const pa = typeof a === 'string' ? parseSemver(a) : a
  const pb = typeof b === 'string' ? parseSemver(b) : b
  if (!pa || !pb) throw new TypeError('compareSemver() requires two valid semver values')
  return compareParsed(pa, pb)
}

function upperBoundForCaret(v) {
  if (v.major > 0) return { major: v.major + 1, minor: 0, patch: 0, prerelease: [] }
  if (v.minor > 0) return { major: 0, minor: v.minor + 1, patch: 0, prerelease: [] }
  return { major: 0, minor: 0, patch: v.patch + 1, prerelease: [] }
}

function upperBoundForTilde(v) {
  return { major: v.major, minor: v.minor + 1, patch: 0, prerelease: [] }
}

function compileComparator(token) {
  const match = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(token)
  if (!match) return null
  const operator = match[1] ?? '='
  const version = parseSemver(match[2])
  if (!version) return null
  if (operator === '=') return (candidate) => compareParsed(candidate, version) === 0
  if (operator === '>=') return (candidate) => compareParsed(candidate, version) >= 0
  if (operator === '<=') return (candidate) => compareParsed(candidate, version) <= 0
  if (operator === '>') return (candidate) => compareParsed(candidate, version) > 0
  if (operator === '<') return (candidate) => compareParsed(candidate, version) < 0
  if (operator === '^') {
    const upper = upperBoundForCaret(version)
    return (candidate) => compareParsed(candidate, version) >= 0 && compareParsed(candidate, upper) < 0
  }
  const upper = upperBoundForTilde(version)
  return (candidate) => compareParsed(candidate, version) >= 0 && compareParsed(candidate, upper) < 0
}

/**
 * Minimal semver range evaluator: exact, `^`, `~`, comparison operators,
 * whitespace-separated AND and `||` alternatives. Partial versions and x-ranges
 * are intentionally not supported.
 *
 * @param {string} version
 * @param {string} range
 */
export function satisfiesRange(version, range) {
  const candidate = parseSemver(version)
  if (!candidate || typeof range !== 'string' || range.trim() === '') return false
  const alternatives = range.split('||').map((part) => part.trim())
  if (alternatives.some((part) => part === '')) return false
  return alternatives.some((alternative) => {
    const tokens = alternative.split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return false
    const comparators = tokens.map(compileComparator)
    if (comparators.some((comparator) => comparator === null)) return false
    return comparators.every((comparator) => comparator(candidate))
  })
}

/** True when `version` (the host contract version) satisfies `range`. */
export function satisfiesContractRange(version, range) {
  return satisfiesRange(version, range)
}

/* ------------------------------------------------------------------ */
/* Capabilities & manifest                                              */
/* ------------------------------------------------------------------ */

const CAPABILITY_SCHEMA = Object.freeze({
  session: {
    create: 'boolean',
    resume: 'boolean',
    createFromData: 'boolean',
    importNative: 'boolean',
    forkNative: ['native', 'seed', 'unsupported'],
    listNative: 'boolean',
    deleteNative: 'boolean',
  },
  events: {
    canonical: 'boolean',
    persistedPluginRecords: 'boolean',
    nativeToolActivity: 'boolean',
  },
  tools: {
    hostBridge: ['none', 'declared', 'full'],
    nativeTools: 'boolean',
    parallelCalls: 'boolean',
    additionalContexts: 'boolean',
  },
  permissions: {
    approval: 'boolean',
    callIdCorrelation: 'boolean',
    policyMapping: 'boolean',
    userQuestions: 'boolean',
  },
  input: {
    text: 'boolean',
    images: 'boolean',
    attachments: 'boolean',
  },
  models: {
    selection: 'boolean',
    dynamicDirectory: 'boolean',
    effort: 'boolean',
  },
  lifecycle: {
    interrupt: 'boolean',
    steer: 'boolean',
    inject: 'boolean',
    followupQueue: 'boolean',
    maintenance: 'boolean',
    cancelOnDispose: 'boolean',
  },
  native: {
    configSources: 'boolean',
    plugins: 'boolean',
    hooks: 'boolean',
    mcpServers: 'boolean',
    redaction: 'boolean',
    uiActivityProjection: 'boolean',
    profile: ['acp'],
  },
  interaction: {
    steerModes: ['none', 'current-turn', 'cross-turn'],
    questionModes: ['none', 'blocking', 'timed'],
  },
  transcript: {
    alignment: ['partial', 'aligned'],
    independentRebuild: 'boolean',
  },
  extension: {
    hostToolBridge: ['none', 'declared', 'full'],
    hooks: ['none', 'partial', 'full'],
    mcpServers: ['none', 'partial', 'full'],
    plugins: ['none', 'partial', 'full'],
  },
})

const OPTIONAL_CAPABILITY_GROUPS = new Set(['interaction', 'transcript', 'extension'])
const OPTIONAL_CAPABILITY_FIELDS = new Set([
  'models.effort', 'input.mediaTypes', 'lifecycle.inject',
  'interaction.steerModes', 'interaction.questionModes',
  'transcript.alignment', 'transcript.independentRebuild',
  'extension.hostToolBridge', 'extension.hooks',
  'extension.mcpServers', 'extension.plugins',
  'native.profile',
])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pushIssue(issues, path, message, code = 'INVALID') {
  issues.push({ path, message, code })
}

function checkField(issues, path, value, spec) {
  if (Array.isArray(spec)) {
    if (!spec.includes(value)) {
      pushIssue(issues, path, `must be one of ${spec.join(', ')}`)
    }
    return
  }
  if (spec === 'boolean') {
    if (typeof value !== 'boolean') pushIssue(issues, path, 'must be a boolean')
  }
}

/**
 * Validate a `DriverCapabilities` tree. Returns an array of issues (empty when
 * valid); never throws.
 * @param {unknown} capabilities
 */
export function validateCapabilities(capabilities) {
  const issues = []
  if (!isPlainObject(capabilities)) {
    pushIssue(issues, 'capabilities', 'must be an object')
    return issues
  }
  for (const [group, fields] of Object.entries(CAPABILITY_SCHEMA)) {
    const value = capabilities[group]
    if (!isPlainObject(value)) {
      if (value === undefined && OPTIONAL_CAPABILITY_GROUPS.has(group)) continue
      pushIssue(issues, `capabilities.${group}`, 'must be an object')
      continue
    }
    for (const [field, spec] of Object.entries(fields)) {
      const fieldPath = `capabilities.${group}.${field}`
      const fieldValue = value[field]
      if (fieldValue === undefined) {
        if (!OPTIONAL_CAPABILITY_FIELDS.has(`${group}.${field}`)) {
          pushIssue(issues, fieldPath, 'is required')
        }
        continue
      }
      checkField(issues, fieldPath, fieldValue, spec)
    }
    for (const key of Object.keys(value)) {
      if (!(key in fields) && !(group === 'input' && key === 'mediaTypes')) {
        pushIssue(issues, `capabilities.${group}.${key}`, 'is not a contract capability')
      }
    }
  }
  for (const key of Object.keys(capabilities)) {
    if (!(key in CAPABILITY_SCHEMA) && !(OPTIONAL_CAPABILITY_GROUPS.has(key) && capabilities[key] === undefined)) {
      pushIssue(issues, `capabilities.${key}`, 'is not a contract capability group')
    }
  }

  const mediaTypes = capabilities.input?.mediaTypes
  if (mediaTypes !== undefined) {
    if (!Array.isArray(mediaTypes) || mediaTypes.some((item) => typeof item !== 'string' || item.length === 0)) {
      pushIssue(issues, 'capabilities.input.mediaTypes', 'must be an array of non-empty strings')
    }
  }
  if (capabilities.events?.canonical !== true) {
    pushIssue(issues, 'capabilities.events.canonical', 'must be true for any driver')
  }
  if (capabilities.input?.text !== true) {
    pushIssue(issues, 'capabilities.input.text', 'must be true for any driver')
  }
  return issues
}

/**
 * Tri-state capability declaration: supported / partial / unsupported.
 * Derived from declared capabilities plus an optional verified-evidence map so
 * that UI and conformance gates never rely on empty implementations claiming support.
 * @param {unknown} capabilities
 * @param {Record<string, "supported" | "partial" | "unsupported">} [evidence]
 */
export function capabilityState(capabilities, evidence = {}) {
  if (!isPlainObject(capabilities)) return { supported: [], partial: [], unsupported: [] }
  const flags = [
    'session.create', 'session.resume', 'session.createFromData',
    'tools.hostBridge', 'tools.nativeTools', 'tools.parallelCalls', 'tools.additionalContexts',
    'permissions.approval', 'permissions.callIdCorrelation', 'permissions.policyMapping', 'permissions.userQuestions',
    'input.text', 'input.images', 'input.attachments',
    'models.selection', 'models.dynamicDirectory', 'models.effort',
    'lifecycle.interrupt', 'lifecycle.steer', 'lifecycle.inject',
    'lifecycle.followupQueue', 'lifecycle.maintenance', 'lifecycle.cancelOnDispose',
    'native.configSources', 'native.plugins', 'native.hooks',
    'native.mcpServers', 'native.redaction', 'native.uiActivityProjection',
  ]
  const state = { supported: [], partial: [], unsupported: [] }
  const add = (bucket, key) => { if (!state[bucket].includes(key)) state[bucket].push(key) }
  for (const key of flags) {
    const [group, field] = key.split('.')
    const value = capabilities[group]?.[field]
    const override = evidence[key]
    const level = override ?? (value === true ? 'supported'
      : value === 'full' ? 'supported'
      : value === 'declared' ? 'partial'
      : 'unsupported')
    add(level in state ? level : 'unsupported', key)
  }
  for (const [key, level] of Object.entries(evidence)) {
    if (!flags.includes(key) && level in state) add(level, key)
  }
  return state
}

/**
 * Static compatibility ceiling derived from declared capabilities.
 * This is NOT a conformance certification: L3 additionally requires the L3
 * conformance suite to pass before it may be advertised as verified.
 *
 * @param {unknown} capabilities
 * @returns {'L0' | 'L1' | 'L2' | 'L3'}
 */
export function deriveCompatLevel(capabilities) {
  if (!isPlainObject(capabilities)) return 'L0'
  const { session, events, tools, permissions, native } = capabilities
  const l1 =
    events?.canonical === true &&
    session?.create === true &&
    session?.resume === true &&
    session?.createFromData === true
  if (!l1) return 'L0'
  const l2 =
    tools?.hostBridge === 'full' &&
    permissions?.approval === true &&
    permissions?.callIdCorrelation === true &&
    permissions?.userQuestions === true
  if (!l2) return 'L1'
  const profile = native?.profile
  const requirements = (typeof profile === 'string' && L3_NATIVE_PROFILES[profile] !== undefined)
    ? L3_NATIVE_PROFILES[profile]
    : L3_NATIVE_REQUIREMENTS
  const l3Ready =
    isPlainObject(native) && requirements.every((field) => native[field] === true)
  return l3Ready ? 'L3' : 'L2'
}

/**
 * Validate a DriverManifest. Returns an array of issues (empty when valid).
 * `contractVersion` is the host contract version (defaults to CONTRACT_VERSION).
 *
 * @param {unknown} manifest
 * @param {{ contractVersion?: string }} [options]
 */
export function validateDriverManifest(manifest, options = {}) {
  const contractVersion = options.contractVersion ?? CONTRACT_VERSION
  const issues = []
  if (!isPlainObject(manifest)) {
    pushIssue(issues, 'manifest', 'must be an object')
    return issues
  }

  if (typeof manifest.id !== 'string' || !DRIVER_ID_PATTERN.test(manifest.id)) {
    pushIssue(issues, 'manifest.id', `must match ${DRIVER_ID_PATTERN}`)
  }
  if (typeof manifest.displayName !== 'string' || manifest.displayName.trim() === '') {
    pushIssue(issues, 'manifest.displayName', 'must be a non-empty string')
  }
  if (parseSemver(manifest.version) === null) {
    pushIssue(issues, 'manifest.version', 'must be a valid semver string')
  }
  if (typeof manifest.contractVersion !== 'string' || manifest.contractVersion.trim() === '') {
    pushIssue(issues, 'manifest.contractVersion', 'must be a semver range string')
  } else {
    try {
      if (!satisfiesRange(contractVersion, manifest.contractVersion)) {
        pushIssue(
          issues,
          'manifest.contractVersion',
          `range "${manifest.contractVersion}" does not include host contract ${contractVersion}`,
          'CONTRACT_VERSION_UNSUPPORTED',
        )
      }
    } catch {
      pushIssue(issues, 'manifest.contractVersion', 'is not a valid contract range')
    }
  }
  if (!COMPAT_LEVELS.includes(manifest.compatLevel)) {
    pushIssue(issues, 'manifest.compatLevel', `must be one of ${COMPAT_LEVELS.join(', ')}`)
  }
  for (const item of validateCapabilities(manifest.capabilities)) issues.push(item)

  if (manifest.runtime !== undefined) {
    if (!isPlainObject(manifest.runtime)) {
      pushIssue(issues, 'manifest.runtime', 'must be an object')
    } else {
      if (typeof manifest.runtime.kind !== 'string' || manifest.runtime.kind.trim() === '') {
        pushIssue(issues, 'manifest.runtime.kind', 'must be a non-empty string')
      }
      if (manifest.runtime.minVersion !== undefined && parseSemver(manifest.runtime.minVersion) === null) {
        pushIssue(issues, 'manifest.runtime.minVersion', 'must be a valid semver string')
      }
      if (
        manifest.runtime.testedVersions !== undefined &&
        (!Array.isArray(manifest.runtime.testedVersions) ||
          manifest.runtime.testedVersions.some((item) => typeof item !== 'string' || item.trim() === ''))
      ) {
        pushIssue(issues, 'manifest.runtime.testedVersions', 'must be an array of non-empty strings')
      }
    }
  }

  if (manifest.permissions !== undefined) {
    if (!Array.isArray(manifest.permissions)) {
      pushIssue(issues, 'manifest.permissions', 'must be an array')
    } else {
      const seen = new Set()
      manifest.permissions.forEach((permission, index) => {
        const path = `manifest.permissions[${index}]`
        if (!DRIVER_HOST_PERMISSIONS.includes(permission)) {
          pushIssue(issues, path, `unknown host permission "${String(permission)}"`)
        } else if (seen.has(permission)) {
          pushIssue(issues, path, `duplicate host permission "${permission}"`)
        }
        seen.add(permission)
      })
    }
  }
  return issues
}

const DRIVER_METHODS = Object.freeze(['createAgent', 'resume', 'createFromData', 'dispose'])

/**
 * Validate a driver object and compare its declared level with the level
 * derived from its capabilities.
 *
 * @param {unknown} driver
 * @param {{ contractVersion?: string, levelMismatchPolicy?: 'reject' | 'warn' }} [options]
 * @returns {{ driver: object, manifest: object, derivedLevel: 'L0'|'L1'|'L2'|'L3', warnings: readonly object[] }}
 */
export function validateDriver(driver, options = {}) {
  const contractVersion = options.contractVersion ?? CONTRACT_VERSION
  const policy = options.levelMismatchPolicy ?? 'reject'
  if (!LEVEL_MISMATCH_POLICIES.includes(policy)) {
    throw new TypeError(`levelMismatchPolicy must be one of ${LEVEL_MISMATCH_POLICIES.join(', ')}`)
  }

  const issues = []
  if (!isPlainObject(driver) && typeof driver !== 'object') {
    issues.push({ path: 'driver', message: 'must be an object', code: 'INVALID' })
  }
  if (driver === null || typeof driver !== 'object') {
    throw new DriverInvalidError('Driver must be an object', { details: { issues } })
  }
  if (typeof driver === 'object' && Array.isArray(driver)) {
    issues.push({ path: 'driver', message: 'must not be an array', code: 'INVALID' })
  }
  for (const method of DRIVER_METHODS) {
    if (typeof driver[method] !== 'function') {
      issues.push({ path: method, message: 'must be a function', code: 'INVALID' })
    }
  }
  if (driver.initialize !== undefined && typeof driver.initialize !== 'function') {
    issues.push({ path: 'initialize', message: 'must be a function when present', code: 'INVALID' })
  }
  for (const item of validateDriverManifest(driver.manifest, { contractVersion })) issues.push(item)

  if (issues.length > 0) {
    throw new DriverInvalidError(`Invalid driver (${issues.length} contract issue${issues.length === 1 ? '' : 's'})`, {
      details: { issues },
    })
  }

  const manifest = driver.manifest
  const derivedLevel = deriveCompatLevel(manifest.capabilities)
  const warnings = []
  if (LEVEL_RANK[manifest.compatLevel] > LEVEL_RANK[derivedLevel]) {
    const message =
      `Driver "${manifest.id}" declares ${manifest.compatLevel} but its capabilities only derive ${derivedLevel}`
    if (policy === 'reject') {
      throw new CompatLevelMismatchError(message, {
        driverId: manifest.id,
        declaredLevel: manifest.compatLevel,
        derivedLevel,
      })
    }
    warnings.push({ code: 'COMPAT_LEVEL_MISMATCH', message, path: 'manifest.compatLevel' })
  }
  return { driver, manifest, derivedLevel, warnings: Object.freeze(warnings) }
}

/* ------------------------------------------------------------------ */
/* Canonical events                                                     */
/* ------------------------------------------------------------------ */

export const CANONICAL_EVENT_TYPES = Object.freeze([
  'session.started',
  'session.resumed',
  'session.disposed',
  'session.error',
  'agent.started',
  'agent.status.changed',
  'agent.idle',
  'agent.error',
  'turn.started',
  'step.started',
  'turn.completed',
  'step.completed',
  'user.message',
  'agent.message.delta',
  'input.steered',
  'execution.interrupted',
  'agent.message.completed',
  'agent.reasoning.delta',
  'agent.reasoning.completed',
  'tool.started',
  'tool.arguments.delta',
  'tool.completed',
  'tool.failed',
  'tool.cancelled',
  'tool.approval.required',
  'tool.approval.resolved',
  'user.question.required',
  'user.question.answered',
  'driver.raw',
])

const CANONICAL_EVENT_TYPE_SET = new Set(CANONICAL_EVENT_TYPES)

export function isCanonicalEventType(value) {
  return typeof value === 'string' && CANONICAL_EVENT_TYPE_SET.has(value)
}

/** A compliant extension record type starts with `plugin:`. */
export function isPluginRecordType(value) {
  return typeof value === 'string' && value.length > PLUGIN_RECORD_PREFIX.length && value.startsWith(PLUGIN_RECORD_PREFIX)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function validateNativeRef(ref, issues, path = 'native') {
  if (!isPlainObject(ref)) {
    pushIssue(issues, path, 'must be an object')
    return
  }
  if (!isNonEmptyString(ref.runtime)) pushIssue(issues, `${path}.runtime`, 'must be a non-empty string')
  if (!isNonEmptyString(ref.type)) pushIssue(issues, `${path}.type`, 'must be a non-empty string')
  if (ref.id !== undefined && !isNonEmptyString(ref.id)) pushIssue(issues, `${path}.id`, 'must be a non-empty string when present')
}

/**
 * Normalize one driver event into a canonical envelope.
 *
 * Dock owns eventId/seq/timestamp assignment; a driver may provide them as
 * hints only when the host allows it. Unknown event types are preserved as
 * `driver.raw` with the original payload under `native.raw`.
 *
 * @param {unknown} input
 * @param {{
 *   sessionId: string,
 *   driverId: string,
 *   nativeSessionId: string | null,
 *   seq: number,
 *   turnId?: string,
 *   step?: number,
 *   eventId?: string,
 *   timestamp?: number,
 *   runtimeKind?: string,
 * }} context
 */
export function normalizeCanonicalEvent(input, context) {
  if (!isPlainObject(input)) throw new TypeError('Driver event input must be an object')
  if (!isPlainObject(context)) throw new TypeError('Canonical event context must be an object')
  if (!isNonEmptyString(context.sessionId)) throw new TypeError('context.sessionId must be a non-empty string')
  if (!isNonEmptyString(context.driverId)) throw new TypeError('context.driverId must be a non-empty string')
  if (context.nativeSessionId !== null && !isNonEmptyString(context.nativeSessionId)) {
    throw new TypeError('context.nativeSessionId must be a non-empty string or null')
  }
  if (!Number.isSafeInteger(context.seq) || context.seq < 0) {
    throw new TypeError('context.seq must be a non-negative safe integer')
  }
  if (input.native !== undefined) {
    const nativeIssues = []
    validateNativeRef(input.native, nativeIssues)
    if (nativeIssues.length > 0) {
      throw new TypeError(`Invalid native reference: ${nativeIssues.map((item) => `${item.path} ${item.message}`).join('; ')}`)
    }
  }
  const runtime = context.runtimeKind ?? input.native?.runtime ?? context.driverId
  const known = isCanonicalEventType(input.type)
  let type = input.type
  let payload = input.payload
  let native = input.native

  if (known) {
    if (!isPlainObject(payload)) {
      throw new TypeError(`Event "${type}" payload must be an object`)
    }
  } else {
    if (input.type !== undefined && typeof input.type !== 'string') {
      throw new TypeError('event.type must be a string')
    }
    const nativeRef = native ?? {
      runtime,
      type: typeof input.type === 'string' && input.type.length > 0 ? input.type : 'unknown',
      ...(input.payload === undefined ? {} : { raw: input.payload }),
    }
    type = 'driver.raw'
    payload = { nativeType: nativeRef.type, native: nativeRef }
    native = nativeRef
  }

  const eventId = context.eventId ?? input.eventId ?? randomUUID()
  const timestamp = context.timestamp ?? input.timestamp ?? Date.now()
  if (!isNonEmptyString(eventId)) throw new TypeError('eventId must be a non-empty string')
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) throw new TypeError('timestamp must be a finite epoch-ms number')
  if (context.turnId !== undefined && !isNonEmptyString(context.turnId)) {
    throw new TypeError('context.turnId must be a non-empty string when present')
  }
  if (context.step !== undefined && (!Number.isSafeInteger(context.step) || context.step < 0)) {
    throw new TypeError('context.step must be a non-negative safe integer when present')
  }

  const envelope = {
    version: 1,
    eventId,
    sessionId: context.sessionId,
    driverId: context.driverId,
    nativeSessionId: context.nativeSessionId,
    seq: context.seq,
    timestamp,
    type,
    payload,
  }
  if (context.turnId !== undefined) envelope.turnId = context.turnId
  if (context.step !== undefined) envelope.step = context.step
  if (native !== undefined) envelope.native = native
  return envelope
}

const CANONICAL_TOOL_ORIGINS = Object.freeze(['host', 'native'])
const CANONICAL_STEER_MODES = Object.freeze(['steer', 'inject'])
const CANONICAL_STEER_STATUSES = Object.freeze(['acknowledged', 'rejected', 'timed-out', 'cancelled'])
const CANONICAL_APPROVAL_OUTCOMES = Object.freeze(['allowed-once', 'rejected', 'cancelled', 'unavailable'])

function isContentBlockArray(value) {
  return Array.isArray(value) && value.every((block) => isPlainObject(block) && typeof block.type === 'string')
}

/**
 * Payload-field validation for the canonical events currently emitted by the
 * Claude and OpenCode drivers. Only required fields and their types are checked;
 * extra fields are allowed (drivers add correlation/diagnostic fields).
 */
const CANONICAL_EVENT_PAYLOAD_VALIDATORS = Object.freeze({
  'agent.message.completed'(payload, issues) {
    if (!isNonEmptyString(payload.itemId)) pushIssue(issues, 'payload.itemId', 'must be a non-empty string')
    if (!isContentBlockArray(payload.content)) pushIssue(issues, 'payload.content', 'must be an array of ContentBlock objects')
  },
  'tool.started'(payload, issues) {
    if (!CANONICAL_TOOL_ORIGINS.includes(payload.origin)) pushIssue(issues, 'payload.origin', "must be 'host' or 'native'")
    if (!isNonEmptyString(payload.callId)) pushIssue(issues, 'payload.callId', 'must be a non-empty string')
    if (!isNonEmptyString(payload.toolName)) pushIssue(issues, 'payload.toolName', 'must be a non-empty string')
  },
  'tool.completed'(payload, issues) {
    if (!CANONICAL_TOOL_ORIGINS.includes(payload.origin)) pushIssue(issues, 'payload.origin', "must be 'host' or 'native'")
    if (!isNonEmptyString(payload.callId)) pushIssue(issues, 'payload.callId', 'must be a non-empty string')
    if (!isNonEmptyString(payload.toolName)) pushIssue(issues, 'payload.toolName', 'must be a non-empty string')
    if (payload.isError !== false) pushIssue(issues, 'payload.isError', 'tool.completed requires isError: false')
    if (!isContentBlockArray(payload.content)) pushIssue(issues, 'payload.content', 'must be an array of ContentBlock objects')
  },
  'tool.failed'(payload, issues) {
    if (!CANONICAL_TOOL_ORIGINS.includes(payload.origin)) pushIssue(issues, 'payload.origin', "must be 'host' or 'native'")
    if (!isNonEmptyString(payload.callId)) pushIssue(issues, 'payload.callId', 'must be a non-empty string')
    if (!isNonEmptyString(payload.toolName)) pushIssue(issues, 'payload.toolName', 'must be a non-empty string')
    if (!isPlainObject(payload.error) || typeof payload.error.message !== 'string') {
      pushIssue(issues, 'payload.error', 'must be an object with string message')
    }
  },
  'input.steered'(payload, issues) {
    if (!isNonEmptyString(payload.turnId)) pushIssue(issues, 'payload.turnId', 'must be a non-empty string')
    if (!Number.isSafeInteger(payload.steerSeq) || payload.steerSeq < 0) pushIssue(issues, 'payload.steerSeq', 'must be a non-negative integer')
    if (!CANONICAL_STEER_MODES.includes(payload.mode)) pushIssue(issues, 'payload.mode', "must be 'steer' or 'inject'")
    if (!CANONICAL_STEER_STATUSES.includes(payload.status)) pushIssue(issues, 'payload.status', 'must be a canonical steer status')
  },
  'execution.interrupted'(payload, issues) {
    if (!isNonEmptyString(payload.turnId)) pushIssue(issues, 'payload.turnId', 'must be a non-empty string')
    if (!isNonEmptyString(payload.reason)) pushIssue(issues, 'payload.reason', 'must be a non-empty string')
  },
  'user.question.required'(payload, issues) {
    if (!isNonEmptyString(payload.requestId)) pushIssue(issues, 'payload.requestId', 'must be a non-empty string')
    if (!Array.isArray(payload.questions) || payload.questions.length === 0) {
      pushIssue(issues, 'payload.questions', 'must be a non-empty array')
      return
    }
    payload.questions.forEach((question, index) => {
      const base = 'payload.questions[' + index + ']'
      if (!isPlainObject(question)) { pushIssue(issues, base, 'must be an object'); return }
      if (!isNonEmptyString(question.question)) pushIssue(issues, base + '.question', 'must be a non-empty string')
      if (question.id !== undefined && !isNonEmptyString(question.id)) pushIssue(issues, base + '.id', 'must be a non-empty string when present')
      if (question.options !== undefined) {
        if (!Array.isArray(question.options)) pushIssue(issues, base + '.options', 'must be an array')
        else question.options.forEach((option, oi) => {
          if (!isPlainObject(option) || !isNonEmptyString(option.label)) pushIssue(issues, base + '.options[' + oi + '].label', 'must be a non-empty string')
        })
      }
    })
  },
  'tool.approval.required'(payload, issues) {
    if (!isNonEmptyString(payload.requestId)) pushIssue(issues, 'payload.requestId', 'must be a non-empty string')
    if (!CANONICAL_TOOL_ORIGINS.includes(payload.origin)) pushIssue(issues, 'payload.origin', "must be 'host' or 'native'")
    if (!isNonEmptyString(payload.toolName)) pushIssue(issues, 'payload.toolName', 'must be a non-empty string')
  },
  'tool.approval.resolved'(payload, issues) {
    if (!isNonEmptyString(payload.requestId)) pushIssue(issues, 'payload.requestId', 'must be a non-empty string')
    if (!CANONICAL_TOOL_ORIGINS.includes(payload.origin)) pushIssue(issues, 'payload.origin', "must be 'host' or 'native'")
    if (!CANONICAL_APPROVAL_OUTCOMES.includes(payload.outcome)) pushIssue(issues, 'payload.outcome', 'must be a canonical approval outcome')
  },
  'turn.completed'(payload, issues) {
    if (!Number.isSafeInteger(payload.turn) || payload.turn < 0) pushIssue(issues, 'payload.turn', 'must be a non-negative integer')
    if (!isPlainObject(payload.reason) || typeof payload.reason.kind !== 'string') pushIssue(issues, 'payload.reason', 'must be an object with string kind')
  },
})


/**
 * Validate a canonical envelope and its payload fields. Returns { ok, issues }; never throws.
 * On failure the result carries code/eventType/validationErrors (in addition to the legacy issues array).
 * @param {unknown} envelope
 */
export function validateCanonicalEvent(envelope) {
  const issues = []
  if (!isPlainObject(envelope)) {
    pushIssue(issues, 'envelope', 'must be an object')
    return invalidCanonicalResult(issues, null)
  }
  if (envelope.version !== 1) pushIssue(issues, 'version', 'must be 1')
  if (!isNonEmptyString(envelope.eventId)) pushIssue(issues, 'eventId', 'must be a non-empty string')
  if (!isNonEmptyString(envelope.sessionId)) pushIssue(issues, 'sessionId', 'must be a non-empty string')
  if (!isNonEmptyString(envelope.driverId)) pushIssue(issues, 'driverId', 'must be a non-empty string')
  if (envelope.nativeSessionId !== null && !isNonEmptyString(envelope.nativeSessionId)) {
    pushIssue(issues, 'nativeSessionId', 'must be a non-empty string or null')
  }
  if (!Number.isSafeInteger(envelope.seq) || envelope.seq < 0) {
    pushIssue(issues, 'seq', 'must be a non-negative safe integer')
  }
  if (typeof envelope.timestamp !== 'number' || !Number.isFinite(envelope.timestamp)) {
    pushIssue(issues, 'timestamp', 'must be a finite epoch-ms number')
  }
  if (envelope.turnId !== undefined && !isNonEmptyString(envelope.turnId)) {
    pushIssue(issues, 'turnId', 'must be a non-empty string when present')
  }
  if (envelope.step !== undefined && (!Number.isSafeInteger(envelope.step) || envelope.step < 0)) {
    pushIssue(issues, 'step', 'must be a non-negative safe integer when present')
  }
  if (!isCanonicalEventType(envelope.type)) {
    pushIssue(issues, 'type', `must be one of ${CANONICAL_EVENT_TYPES.length} canonical event types`)
  }
  if (!isPlainObject(envelope.payload)) pushIssue(issues, 'payload', 'must be an object')
  if (envelope.native !== undefined) validateNativeRef(envelope.native, issues)
  if (isPlainObject(envelope.payload) && isCanonicalEventType(envelope.type)) {
    const validator = CANONICAL_EVENT_PAYLOAD_VALIDATORS[envelope.type]
    if (validator !== undefined) validator(envelope.payload, issues)
  }
  if (issues.length === 0) return { ok: true, issues: [] }
  return invalidCanonicalResult(issues, typeof envelope.type === 'string' ? envelope.type : null)
}

/** Structured canonical-event validation failure (CANONICAL_EVENT_INVALID). */
function invalidCanonicalResult(issues, eventType) {
  return {
    ok: false,
    issues,
    code: 'CANONICAL_EVENT_INVALID',
    eventType,
    validationErrors: issues.map((issue) => ({ path: issue.path, message: issue.message, code: issue.code ?? 'INVALID' })),
  }
}

/**
 * Validate an envelope and throw DriverInvalidError on failure.
 * @param {unknown} envelope
 */
export function assertCanonicalEvent(envelope) {
  const result = validateCanonicalEvent(envelope)
  if (!result.ok) {
    const message = result.issues.map((item) => `${item.path} ${item.message}`).join('; ')
    throw new DriverInvalidError(`Invalid canonical event: ${message}`, { details: { issues: result.issues } })
  }
  return envelope
}

/** Helper for drivers: assert that a contract version range is supported. */
export function assertContractRange(range, hostVersion = CONTRACT_VERSION) {
  if (typeof range !== 'string' || !satisfiesRange(hostVersion, range)) {
    throw new ContractVersionUnsupportedError(
      `Contract range "${String(range)}" does not include host contract ${hostVersion}`,
      { details: { range, hostVersion } },
    )
  }
  return true
}
