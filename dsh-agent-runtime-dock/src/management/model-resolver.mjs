/**
 * DSH Model Resolver.
 *
 * DSH is the single source of model configuration. This module only *reads*
 * DSH's current model selection, exact model metadata, configurable-provider
 * directory and settings descriptors, then produces a read-only
 * ResolvedModelConfig containing at most a credential *reference* — never a
 * secret value.
 */

import { createHash } from 'node:crypto'
import { RuntimeManagementError } from './errors.mjs'
import { importPiAiModels } from '../dsh-packages.mjs'

export const RESOLVED_MODEL_VERSION = 1
const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Endpoint defaults for DSH 0.4.0-rc.1 providers whose configurable-provider
 * directory omits `defaultBaseURL` (verified: `llm-deepseek` registers only
 * provider/displayName/settingsNs/settingsPath, while its resolver uses
 * `config.baseURL ?? $DEEPSEEK_BASE_URL ?? PUBLIC_BASE_URL`).
 */
export const DSH_PROVIDER_ENDPOINT_DEFAULTS = Object.freeze({
  'deepseek-official': Object.freeze({
    baseURL: 'https://api.deepseek.com/anthropic',
    baseURLEnv: Object.freeze(['DEEPSEEK_BASE_URL']),
  }),
})

function fail(code, message, details, cause) {
  throw new RuntimeManagementError(code, message, { details, cause })
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function navigate(value, pathParts) {
  let current = value
  for (const part of pathParts ?? []) {
    if (!isPlainObject(current) && typeof current !== 'object') return undefined
    if (current === null || typeof current !== 'object') return undefined
    current = current[part]
  }
  return current
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

function frozenCopy(value) {
  return JSON.parse(JSON.stringify(value))
}

function catalogModelDescriptor(catalog, providerId, modelId) {
  if (!isPlainObject(catalog)) return undefined
  const providers = isPlainObject(catalog.MODELS) ? catalog.MODELS : catalog
  const provider = providers[providerId]
  if (!isPlainObject(provider)) return undefined
  const entry = provider[modelId]
  if (!isPlainObject(entry)) return undefined
  const baseUrl = typeof entry.baseUrl === 'string' && entry.baseUrl.length > 0 ? entry.baseUrl : undefined
  const api = typeof entry.api === 'string' && entry.api.length > 0 ? entry.api : undefined
  if (baseUrl === undefined && api === undefined) return undefined
  return { baseUrl, api }
}

function reasoningEffortIds(modelInfo) {
  const efforts = modelInfo?.reasoning?.efforts
  if (!Array.isArray(efforts)) return undefined
  const ids = []
  for (const effort of efforts) {
    const id = typeof effort === 'string' ? effort : (isPlainObject(effort) && typeof effort.id === 'string' ? effort.id : undefined)
    if (typeof id === 'string' && id.length > 0 && !ids.includes(id)) ids.push(id)
  }
  return ids.length > 0 ? ids : undefined
}

/** Host adapter over the real DSH 0.4 services, with no static DSH imports. */
export class DshModelSource {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.env = options.env ?? process.env
  }

  _get(name) {
    if (typeof this.ctx?.get === 'function') return this.ctx.get(name)
    return this.ctx?.[name]
  }

  async readSelection() {
    const service = this._get('agentDefaultModel')
    if (service === undefined || service === null || typeof service.currentSelection !== 'function') {
      fail('MODEL_CONFIG_UNAVAILABLE', 'DSH agentDefaultModel service is not available')
    }
    const selection = service.currentSelection()
    if (!isPlainObject(selection) || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
      fail('MODEL_CONFIG_UNAVAILABLE', 'DSH agentDefaultModel returned an invalid selection')
    }
    return selection
  }

  async resolveModelInfo(provider, model) {
    const llm = this._get('llm')
    if (llm === undefined || llm === null || typeof llm.resolveModelInfo !== 'function') {
      return undefined
    }
    return llm.resolveModelInfo(provider, model)
  }

  listConfigurableProviders() {
    const llm = this._get('llm')
    if (llm === undefined || llm === null || typeof llm.listConfigurableProviders !== 'function') return []
    return llm.listConfigurableProviders()
  }

  describeSettings() {
    const settings = this._get('settings')
    if (settings === undefined || settings === null || typeof settings.describe !== 'function') return []
    try {
      return settings.describe({ redactSecrets: true })
    } catch {
      return []
    }
  }

  getLaunchEnv(name) {
    const snapshot = this._get('launchEnvironment')
    if (snapshot !== undefined && snapshot !== null && typeof snapshot.get === 'function') {
      const entry = snapshot.get(name)
      if (entry && typeof entry.value === 'string' && entry.value.length > 0) return entry.value
    }
    if (typeof name !== 'string' || name.length === 0) return undefined
    if (process.platform === 'win32') {
      const upper = name.toUpperCase()
      for (const [key, value] of Object.entries(this.env)) {
        if (key.toUpperCase() === upper && typeof value === 'string' && value.length > 0) return value
      }
      return undefined
    }
    const value = this.env[name]
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }

  async credentialStatus(secretRef) {
    if (typeof secretRef !== 'string' || secretRef.length === 0) {
      return { secretRef: undefined, configured: false, available: false }
    }
    const credentials = this._get('credentials')
    if (credentials !== undefined && credentials !== null) {
      try {
        if (typeof credentials.describe === 'function') {
          const info = await credentials.describe(secretRef)
          return {
            secretRef,
            configured: info?.configured === true,
            ...(info?.source === undefined ? {} : { source: info.source }),
            available: info?.configured === true,
          }
        }
      } catch {
        // fall through to ambient lookup
      }
    }
    const ambient = this.getLaunchEnv(secretRef)
    return { secretRef, configured: ambient !== undefined, source: ambient === undefined ? undefined : 'launch-env', available: ambient !== undefined }
  }

  /** Resolve a secret value only for immediate child-process injection. Never returned over the Management API. */
  async resolveSecret(secretRef) {
    if (typeof secretRef !== 'string' || secretRef.length === 0) return undefined
    const credentials = this._get('credentials')
    if (credentials !== undefined && credentials !== null && typeof credentials.resolve === 'function') {
      const resolved = await credentials.resolve(secretRef)
      if (resolved?.value) return resolved.value
    }
    return this.getLaunchEnv(secretRef)
  }
}

export class RuntimeModelResolver {
  /**
   * @param {{
   *   source: DshModelSource | object,
   *   now?: () => number,
   * }} options
   */
  constructor(options) {
    if (options?.source === undefined) throw new TypeError('RuntimeModelResolver requires a model source')
    this.source = options.source
    this.now = options.now ?? Date.now
    // Injectable catalog/loader for tests; production loads the installed pi-ai
    // catalog lazily on first resolution.
    this.piAiCatalog = options?.piAiCatalog
    this.loadPiAiCatalog = options?.loadPiAiCatalog
    this._piAiCatalogLoaded = false
    this._piAiCatalogValue = undefined
  }

  async _resolvePiAiCatalog() {
    if (this._piAiCatalogLoaded) return this._piAiCatalogValue
    this._piAiCatalogLoaded = true
    try {
      if (typeof this.piAiCatalog === 'function') this._piAiCatalogValue = await this.piAiCatalog()
      else if (this.piAiCatalog !== undefined) this._piAiCatalogValue = this.piAiCatalog
      else if (typeof this.loadPiAiCatalog === 'function') this._piAiCatalogValue = await this.loadPiAiCatalog()
      else this._piAiCatalogValue = await importPiAiModels()
    } catch {
      this._piAiCatalogValue = undefined
    }
    return this._piAiCatalogValue
  }

  async _resolveProviderContext(providerId) {
    const providers = (await this.source.listConfigurableProviders?.()) ?? []
    const entry = Array.isArray(providers) ? providers.find((item) => item?.provider === providerId) : undefined
    if (entry === undefined) return { entry: undefined, profile: undefined, descriptor: undefined }
    const descriptors = (await this.source.describeSettings?.()) ?? []
    const descriptor = Array.isArray(descriptors) ? descriptors.find((item) => item?.ns === entry.settingsNs) : undefined
    const profile = descriptor === undefined ? undefined : navigate(descriptor.value, entry.settingsPath)
    return { entry, profile: isPlainObject(profile) ? profile : undefined, descriptor }
  }

  _resolveEndpoint({ entry, profile, providerId }) {
    if (profile !== undefined && typeof profile.baseURL === 'string' && profile.baseURL.length > 0 && !profile.baseURL.includes('${')) {
      return profile.baseURL
    }
    if (entry !== undefined && typeof entry.defaultBaseURL === 'string' && entry.defaultBaseURL.length > 0) {
      return entry.defaultBaseURL
    }
    if (entry !== undefined && Array.isArray(entry.baseURLEnv)) {
      for (const name of entry.baseURLEnv) {
        const value = this.source.getLaunchEnv?.(name)
        if (typeof value === 'string' && value.length > 0) return value
      }
    }
    const known = DSH_PROVIDER_ENDPOINT_DEFAULTS[providerId]
    if (known !== undefined) {
      for (const name of known.baseURLEnv ?? []) {
        const value = this.source.getLaunchEnv?.(name)
        if (typeof value === 'string' && value.length > 0) return value
      }
      return known.baseURL
    }
    return undefined
  }

  _resolveSecretRef(profile) {
    if (profile === undefined) return undefined
    const candidates = [profile.apiKeyEnv, profile.secretRef, profile.credentialRef]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && CREDENTIAL_REF_PATTERN.test(candidate.trim())) return candidate.trim()
    }
    return undefined
  }

  /**
   * Resolve one exact provider/model selection (defaults to DSH's current
   * agent default model).
   */
  async resolveCurrent(selectionOverride) {
    let selection
    try {
      selection = selectionOverride ?? (await this.source.readSelection())
    } catch (error) {
      if (error instanceof RuntimeManagementError) throw error
      fail('MODEL_CONFIG_UNAVAILABLE', `could not read DSH model selection: ${error?.message ?? error}`, undefined, error)
    }
    const providerId = selection?.provider
    const modelId = selection?.model
    if (typeof providerId !== 'string' || providerId.length === 0 || typeof modelId !== 'string' || modelId.length === 0) {
      fail('MODEL_CONFIG_UNAVAILABLE', 'DSH model selection is missing provider or model')
    }

    let modelInfo
    try {
      modelInfo = await this.source.resolveModelInfo?.(providerId, modelId)
    } catch (error) {
      fail('MODEL_CONFIG_UNAVAILABLE', `could not resolve DSH model metadata for ${providerId}/${modelId}: ${error?.message ?? error}`, {
        providerId,
        modelId,
      }, error)
    }

    const { entry, profile, descriptor } = await this._resolveProviderContext(providerId)
    const catalogModel = catalogModelDescriptor(await this._resolvePiAiCatalog(), providerId, modelId)
    // Existing DSH/profile/env/default sources stay authoritative; the pi-ai
    // per-model catalog is only a fallback for providers without a default.
    const endpoint = this._resolveEndpoint({ entry, profile, providerId }) ?? catalogModel?.baseUrl
    const protocol = catalogModel?.api
    const secretRef = this._resolveSecretRef(profile)
    const credential = await this.source.credentialStatus?.(secretRef)
      ?? { secretRef, configured: false, available: false }

    const parameters = {}
    if (isPlainObject(modelInfo)) {
      if (Number.isFinite(modelInfo.defaultMaxTokens)) parameters.maxTokens = modelInfo.defaultMaxTokens
      if (Number.isFinite(modelInfo.context?.contextWindow)) parameters.contextWindow = modelInfo.context.contextWindow
    }
    if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort.length > 0) {
      parameters.reasoningEffort = selection.reasoningEffort
    }
    const reasoningEfforts = reasoningEffortIds(modelInfo)

    const settingsPath = entry?.settingsPath ?? []
    const configId = entry === undefined
      ? `dsh:model:${providerId}`
      : `${entry.settingsNs}:${settingsPath.length === 0 ? '$' : settingsPath.join('.')}`
    const settingsRevision = descriptor?.revision === undefined ? undefined : descriptor.revision
    const fingerprint = createHash('sha256')
      .update(stableStringify({
        providerId,
        modelId,
        endpoint,
        secretRef,
        parameters,
        configId,
        settingsRevision,
        modelName: modelInfo?.name,
        inputModalities: modelInfo?.inputModalities,
        ...(protocol === undefined ? {} : { protocol }),
        ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
      }))
      .digest('hex')
      .slice(0, 16)

    const resolved = {
      version: RESOLVED_MODEL_VERSION,
      providerId,
      modelId,
      ...(endpoint === undefined ? {} : { endpoint }),
      credentials: {
        source: 'dsh',
        ...(secretRef === undefined ? {} : { secretRef }),
        configured: credential.configured === true,
        // Where DSH currently resolves the reference from (store/launch env);
        // this is diagnostic metadata, not a separate credential source.
        ...(credential.source === undefined ? {} : { providerSource: credential.source }),
      },
      parameters,
      source: {
        configId,
        revision: `r${fingerprint}`,
        ...(settingsRevision === undefined ? {} : { settingsRevision }),
      },
      metadata: {
        ...(typeof modelInfo?.name === 'string' ? { modelName: modelInfo.name } : {}),
        ...(typeof entry?.displayName === 'string' ? { providerName: entry.displayName } : typeof entry?.name === 'string' ? { providerName: entry.name } : {}),
        ...(Array.isArray(modelInfo?.inputModalities) ? { inputModalities: [...modelInfo.inputModalities] } : {}),
        ...(entry?.nativeAuth === undefined ? {} : { providerNativeAuth: true }),
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
        ...(protocol === undefined ? {} : { protocol }),
        ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
      },
    }
    return Object.freeze(frozenCopy(resolved))
  }

  /** Resolve a secret only for launch-time injection; never expose the result via management snapshots. */
  async resolveSecret(secretRef) {
    if (typeof secretRef !== 'string' || secretRef.length === 0) return undefined
    const value = await this.source.resolveSecret?.(secretRef)
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }
}

/**
 * Public (safe) projection of a ResolvedModelConfig. Contains no secret value.
 */
export function describeModelConfig(config) {
  if (config === null || typeof config !== 'object') return undefined
  return {
    version: config.version,
    providerId: config.providerId,
    modelId: config.modelId,
    endpoint: config.endpoint,
    credentials: {
      source: config.credentials?.source,
      secretRef: config.credentials?.secretRef,
      configured: config.credentials?.configured === true,
      ...(config.credentials?.providerSource === undefined ? {} : { providerSource: config.credentials.providerSource }),
    },
    parameters: { ...config.parameters },
    source: { ...config.source },
    metadata: { ...(config.metadata ?? {}) },
  }
}
