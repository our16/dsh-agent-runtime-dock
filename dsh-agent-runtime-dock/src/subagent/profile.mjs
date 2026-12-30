/**
 * Generic SubagentProfile normalization for any registered Agent Core.
 * Pure module: no ACP, DSH or process imports.
 */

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

function normalizeTextList(value, label) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    if (value.trim().length === 0) throw new TypeError(`${label} must be a non-empty string`)
    return Object.freeze([value.trim()])
  }
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== 'string' || item.trim().length === 0)) {
    throw new TypeError(`${label} must be a non-empty string or array of non-empty strings`)
  }
  return Object.freeze([...new Set(value.map((item) => item.trim()))])
}

/**
 * Normalize a per-Core Subagent profile. Presence of an object/ture enables
 * the profile unless `enabled: false`; absence/false disables it.
 */
export function normalizeSubagentProfile(raw, core = {}) {
  const coreId = nonEmptyString(core.id ?? core.coreId, 'core.id')
  if (raw !== undefined && raw !== null && raw !== true && raw !== false && !isPlainObject(raw)) {
    throw new TypeError(`core "${coreId}" subagent profile must be an object, true or false`)
  }
  const config = raw === true || raw === false ? {} : (raw ?? {})
  const enabled = raw === false
    ? false
    : raw === true
      ? true
      : config.enabled !== undefined
        ? config.enabled === true
        : raw !== undefined && raw !== null
  const provider = optionalString(config.provider, `core "${coreId}" subagent.provider`)
    ?? `core.${coreId}`
  const displayName = optionalString(config.displayName, `core "${coreId}" subagent.displayName`)
    ?? core.displayName
    ?? coreId
  const description = optionalString(config.description, `core "${coreId}" subagent.description`)
    ?? `Delegate a task to ${displayName}.`
  const whenToUse = normalizeTextList(config.whenToUse ?? config.recommendedFor, `core "${coreId}" subagent.whenToUse`)
  const avoidWhen = normalizeTextList(config.avoidWhen, `core "${coreId}" subagent.avoidWhen`)
  const tags = normalizeStringArray(config.tags, `core "${coreId}" subagent.tags`, [])
  const model = optionalString(config.model, `core "${coreId}" subagent.model`)
  const allowedParentCores = normalizeStringArray(
    config.allowedParentCores,
    `core "${coreId}" subagent.allowedParentCores`,
    ['native'],
  )
  const permission = config.permission ?? 'inherit'
  if (!SUBAGENT_PERMISSION_MODES.has(permission)) {
    throw new TypeError(`core "${coreId}" subagent.permission must be "inherit" or "unattended"`)
  }
  const selectorVisible = config.selectorVisible !== false
  const toolName = optionalString(config.toolName, `core "${coreId}" subagent.toolName`)
    ?? `subagent_${normalizedSlug(coreId)}`
  if (typeof provider !== 'string' || provider.length === 0) {
    throw new TypeError(`core "${coreId}" subagent.provider must be a non-empty string`)
  }
  if (typeof toolName !== 'string' || toolName.length === 0) {
    throw new TypeError(`core "${coreId}" subagent.toolName must be a non-empty string`)
  }
  return Object.freeze({
    coreId,
    enabled,
    provider,
    displayName,
    description,
    ...(whenToUse === undefined ? {} : { whenToUse }),
    ...(avoidWhen === undefined ? {} : { avoidWhen }),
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
 * Normalize a list of Core descriptors into an addressable profile registry.
 * Duplicate core ids are rejected; profiles with the same provider are also
 * rejected because the official Provider registry is name-addressed.
 */
export function normalizeSubagentProfiles(entries) {
  if (!Array.isArray(entries)) throw new TypeError('subagent profiles must be an array')
  const byCore = new Map()
  const providers = new Set()
  for (const entry of entries) {
    const profile = entry?.profile ?? entry
    if (profile === undefined || profile === null) continue
    if (!isPlainObject(profile) || typeof profile.coreId !== 'string') {
      throw new TypeError('each subagent profile requires coreId')
    }
    if (byCore.has(profile.coreId)) throw new TypeError(`duplicate subagent core "${profile.coreId}"`)
    if (providers.has(profile.provider)) throw new TypeError(`duplicate subagent provider "${profile.provider}"`)
    byCore.set(profile.coreId, profile)
    providers.add(profile.provider)
  }
  return Object.freeze({
    list() { return [...byCore.values()] },
    get(coreId) { return byCore.get(coreId) },
    has(coreId) { return byCore.has(coreId) },
    providerNames() { return [...providers] },
  })
}
