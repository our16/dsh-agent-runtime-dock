/**
 * ACP Core registration and Subagent profile normalization.
 *
 * Pure module: no DSH or process imports. One ACP implementation can register
 * multiple Core instances; each normalized Core becomes one selectable Driver
 * registration and optionally one official SubagentProvider.
 */

import { DRIVER_ID_PATTERN } from '../../protocol.mjs'

const DEFAULT_PROTOCOL_VERSION = 1
const DEFAULT_MAX_SESSIONS = 4
const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_CANCEL_TIMEOUT_MS = 2_000
const SUBAGENT_PERMISSION_MODES = new Set(['inherit', 'unattended'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`)
  }
  return value
}

function optionalString(value, label) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string`)
  return value
}

function nonNegativeNumber(value, label, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative finite number`)
  }
  return value
}

function positiveInteger(value, label, fallback) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive safe integer`)
  }
  return value
}

function normalizedSlug(value) {
  return value.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
}

function normalizeStringArray(value, label, fallback) {
  if (value === undefined) return fallback
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new TypeError(`${label} must be an array of non-empty strings`)
  }
  return [...new Set(value)]
}

/**
 * Normalize an optional per-Core Subagent profile. A disabled profile still
 * carries stable defaults so diagnostics and UI can explain why the Core is
 * not offered as a subagent target.
 */
export function normalizeSubagentProfile(raw, core = {}) {
  const coreId = nonEmptyString(core.id ?? core.coreId, 'core.id')
  if (raw !== undefined && raw !== null && raw !== true && raw !== false && !isPlainObject(raw)) {
    throw new TypeError(`acp core "${coreId}" subagent profile must be an object, true or false`)
  }
  const config = raw === true || raw === false ? {} : (raw ?? {})
  const enabled = raw === false
    ? false
    : raw === true
      ? true
      : config.enabled !== undefined
        ? config.enabled === true
        : raw !== undefined && raw !== null
  const provider = optionalString(config.provider, `acp core "${coreId}" subagent.provider`)
    ?? `core.${coreId}`
  const displayName = optionalString(config.displayName, `acp core "${coreId}" subagent.displayName`)
    ?? core.displayName
    ?? coreId
  const description = optionalString(config.description, `acp core "${coreId}" subagent.description`)
    ?? `Delegate a task to ${displayName}.`
  const tags = normalizeStringArray(config.tags, `acp core "${coreId}" subagent.tags`, [])
  const model = optionalString(config.model, `acp core "${coreId}" subagent.model`)
  const allowedParentCores = normalizeStringArray(
    config.allowedParentCores,
    `acp core "${coreId}" subagent.allowedParentCores`,
    ['native'],
  )
  const permission = config.permission ?? 'inherit'
  if (!SUBAGENT_PERMISSION_MODES.has(permission)) {
    throw new TypeError(`acp core "${coreId}" subagent.permission must be "inherit" or "unattended"`)
  }
  const selectorVisible = config.selectorVisible !== false
  const toolName = optionalString(config.toolName, `acp core "${coreId}" subagent.toolName`)
    ?? `subagent_${normalizedSlug(coreId)}`
  if (typeof provider !== 'string' || provider.length === 0) {
    throw new TypeError(`acp core "${coreId}" subagent.provider must be a non-empty string`)
  }
  if (typeof toolName !== 'string' || toolName.length === 0) {
    throw new TypeError(`acp core "${coreId}" subagent.toolName must be a non-empty string`)
  }
  return Object.freeze({
    coreId,
    enabled,
    provider,
    displayName,
    description,
    tags: Object.freeze(tags),
    allowedParentCores: Object.freeze(allowedParentCores),
    permission,
    selectorVisible,
    toolName,
    ...(model === undefined ? {} : { model }),
    maxDepth: config.maxDepth ?? 'provider-managed',
  })
}

/**
 * Normalize one ACP Core config entry.
 *
 * @param {object} input
 * @returns {object} frozen core descriptor plus a normalized subagent profile
 */
export function normalizeAcpCoreConfig(input, options = {}) {
  if (!isPlainObject(input)) throw new TypeError('ACP core config must be an object')
  const id = nonEmptyString(input.id ?? input.coreId, 'ACP core id')
  if (!DRIVER_ID_PATTERN.test(id)) {
    throw new TypeError(`ACP core id "${id}" must match ${DRIVER_ID_PATTERN}`)
  }
  const displayName = optionalString(input.displayName, `ACP core "${id}" displayName`) ?? id
  const command = nonEmptyString(input.command, `ACP core "${id}" command`)
  const args = normalizeStringArray(input.args, `ACP core "${id}" args`, [])
  const env = isPlainObject(input.env) ? { ...input.env } : {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') throw new TypeError(`ACP core "${id}" env.${key} must be a string`)
  }
  const cwd = optionalString(input.cwd, `ACP core "${id}" cwd`)
  const protocolVersion = input.protocolVersion ?? options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION
  if (!Number.isSafeInteger(protocolVersion) || protocolVersion <= 0) {
    throw new TypeError(`ACP core "${id}" protocolVersion must be a positive integer`)
  }
  const authMethod = optionalString(input.authMethod, `ACP core "${id}" authMethod`)
  const maxSessions = positiveInteger(input.maxSessions, `ACP core "${id}" maxSessions`, DEFAULT_MAX_SESSIONS)
  const timeouts = isPlainObject(input.timeouts) ? input.timeouts : {}
  const configOptions = isPlainObject(input.configOptions) ? { ...input.configOptions } : {}
  const models = isPlainObject(input.models) ? { ...input.models } : {}
  const mcpServers = Array.isArray(input.mcpServers) ? input.mcpServers.filter(isPlainObject).map((item) => ({ ...item })) : []
  const hooks = isPlainObject(input.hooks) ? { ...input.hooks } : {}
  const plugins = Array.isArray(input.plugins) ? input.plugins.filter(isPlainObject).map((item) => ({ ...item })) : []
  const subagent = normalizeSubagentProfile(input.subagent, { id, displayName })
  const core = {
    id,
    coreId: id,
    driverId: 'acp',
    displayName,
    command,
    args: Object.freeze(args),
    env: Object.freeze(env),
    ...(cwd === undefined ? {} : { cwd }),
    protocolVersion,
    ...(authMethod === undefined ? {} : { authMethod }),
    maxSessions,
    configOptions: Object.freeze(configOptions),
    models: Object.freeze(models),
    mcpServers: Object.freeze(mcpServers),
    hooks: Object.freeze(hooks),
    plugins: Object.freeze(plugins),
    timeouts: Object.freeze({
      initializeMs: nonNegativeNumber(
        timeouts.initializeMs ?? input.initializeTimeoutMs,
        `ACP core "${id}" timeouts.initializeMs`,
        DEFAULT_INITIALIZE_TIMEOUT_MS,
      ),
      requestMs: nonNegativeNumber(
        timeouts.requestMs ?? input.requestTimeoutMs,
        `ACP core "${id}" timeouts.requestMs`,
        DEFAULT_REQUEST_TIMEOUT_MS,
      ),
      cancelMs: nonNegativeNumber(
        timeouts.cancelMs ?? input.cancelTimeoutMs,
        `ACP core "${id}" timeouts.cancelMs`,
        DEFAULT_CANCEL_TIMEOUT_MS,
      ),
      executionMs: nonNegativeNumber(
        timeouts.executionMs ?? input.executionTimeoutMs,
        `ACP core "${id}" timeouts.executionMs`,
        0,
      ),
    }),
    subagent,
  }
  return Object.freeze(core)
}

export function normalizeAcpConfig(config = {}) {
  if (config === undefined || config === null) return Object.freeze({ cores: Object.freeze([]), selectorToolName: 'subagent_core' })
  if (!isPlainObject(config)) throw new TypeError('acp config must be an object')
  const rawCores = config.cores ?? []
  if (!Array.isArray(rawCores)) throw new TypeError('acp.cores must be an array')
  const cores = rawCores.map((entry) => normalizeAcpCoreConfig(entry, config))
  const seen = new Set()
  for (const core of cores) {
    if (seen.has(core.id)) throw new TypeError(`duplicate ACP core id "${core.id}"`)
    seen.add(core.id)
  }
  const selectorToolName = optionalString(config.selectorToolName, 'acp.selectorToolName') ?? 'subagent_core'
  return Object.freeze({ cores: Object.freeze(cores), selectorToolName })
}

/**
 * Merge Core-level and plugin-contributed MCP servers/hooks. Plugin hooks are
 * adapter lifecycle extensions (partial) and never replace DSH approval,
 * workspace or question authority.
 */
export function resolveAcpExtensions(core = {}) {
  const mcpServers = Array.isArray(core.mcpServers) ? core.mcpServers.map((item) => ({ ...item })) : []
  const hooks = {}
  const addHook = (name, fn) => {
    if (typeof fn !== 'function') return
    if (!Array.isArray(hooks[name])) hooks[name] = []
    hooks[name].push(fn)
  }
  for (const [name, fn] of Object.entries(core.hooks ?? {})) {
    if (Array.isArray(fn)) for (const item of fn) addHook(name, item)
    else addHook(name, fn)
  }
  for (const plugin of Array.isArray(core.plugins) ? core.plugins : []) {
    if (Array.isArray(plugin?.mcpServers)) {
      for (const server of plugin.mcpServers) if (isPlainObject(server)) mcpServers.push({ ...server })
    }
    for (const [name, fn] of Object.entries(plugin?.hooks ?? {})) {
      if (Array.isArray(fn)) for (const item of fn) addHook(name, item)
      else addHook(name, fn)
    }
  }
  return { mcpServers, hooks }
}
