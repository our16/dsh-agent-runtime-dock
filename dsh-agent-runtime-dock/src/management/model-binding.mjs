/**
 * Session Model Binding policy.
 *
 * A binding records which DSH model configuration a Session was created with
 * (non-sensitive snapshot: provider/model identity, endpoint, parameters,
 * config id/revision, credential *reference*). It never stores secret values.
 *
 * Restore/resume keeps the bound snapshot by default, even if DSH's current
 * model has changed. Switching requires an explicit operation. Credential
 * references can be refreshed from DSH when model identity is unchanged so a
 * rotated DSH credential reaches the next launch without rewriting the model.
 */

import { RuntimeManagementError } from './errors.mjs'

export const MODEL_BINDING_RECORD_TYPE = 'plugin:agent-runtime-dock/model-binding'
export const MODEL_BINDING_VERSION = 1

function fail(code, message, details, cause) {
  throw new RuntimeManagementError(code, message, { details, cause })
}

function frozen(value) {
  return JSON.parse(JSON.stringify(value))
}

function cloneConfigSnapshot(config) {
  if (config === null || typeof config !== 'object') fail('MODEL_CONFIG_UNAVAILABLE', 'model config is required for binding')
  return {
    providerId: config.providerId,
    modelId: config.modelId,
    ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
    credentials: {
      source: config.credentials?.source ?? 'dsh',
      ...(config.credentials?.secretRef === undefined ? {} : { secretRef: config.credentials.secretRef }),
    },
    parameters: { ...(config.parameters ?? {}) },
    source: { ...(config.source ?? {}) },
    ...(config.metadata === undefined ? {} : { metadata: { ...config.metadata } }),
  }
}

export function buildModelBinding(input) {
  const now = input.now ?? Date.now()
  const model = cloneConfigSnapshot(input.modelConfig)
  const binding = {
    version: MODEL_BINDING_VERSION,
    sessionId: input.sessionId,
    runtimeId: input.runtimeId,
    driverId: input.driverId,
    bindingMode: input.bindingMode ?? 'created',
    model,
    createdAt: input.previous?.createdAt ?? now,
    updatedAt: now,
    ...(input.previous?.credentialRefreshedAt === undefined ? {} : { credentialRefreshedAt: input.previous.credentialRefreshedAt }),
    ...(input.refreshReason === undefined ? {} : { refreshReason: input.refreshReason }),
  }
  return assertModelBinding(binding)
}

export function assertModelBinding(binding, expected = {}) {
  const failBinding = (message) => fail('MODEL_BINDING_MISSING', message, { expected, binding })
  if (binding === null || typeof binding !== 'object' || Array.isArray(binding)) failBinding('model binding is not an object')
  if (binding.version !== MODEL_BINDING_VERSION) failBinding(`unsupported model binding version ${String(binding.version)}`)
  if (typeof binding.sessionId !== 'string' || binding.sessionId.length === 0) failBinding('model binding is missing sessionId')
  if (typeof binding.runtimeId !== 'string' || binding.runtimeId.length === 0) failBinding('model binding is missing runtimeId')
  if (typeof binding.driverId !== 'string' || binding.driverId.length === 0) failBinding('model binding is missing driverId')
  if (!['created', 'resumed', 'switched'].includes(binding.bindingMode)) failBinding(`invalid bindingMode "${String(binding.bindingMode)}"`)
  if (binding.model === null || typeof binding.model !== 'object') failBinding('model binding is missing model snapshot')
  if (typeof binding.model.providerId !== 'string' || typeof binding.model.modelId !== 'string') failBinding('model snapshot is missing provider/model')
  if ('apiKey' in binding.model.credentials || 'secret' in binding.model.credentials || 'token' in binding.model.credentials) {
    failBinding('model binding must never carry secret values')
  }
  if (expected.sessionId !== undefined && binding.sessionId !== expected.sessionId) failBinding('model binding belongs to another session')
  if (expected.driverId !== undefined && binding.driverId !== expected.driverId) failBinding('model binding belongs to another driver')
  if (expected.runtimeId !== undefined && binding.runtimeId !== expected.runtimeId) failBinding('model binding belongs to another runtime')
  return binding
}

export function sessionModelBindingFromEvents(events) {
  if (!Array.isArray(events)) return undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event && event.ignorable === true && event.type === MODEL_BINDING_RECORD_TYPE) return event.data
  }
  return undefined
}

export class MemoryModelBindingStore {
  constructor(initial = {}) {
    this.bindings = new Map(Object.entries(initial))
    this.writes = []
  }

  async read(sessionId) {
    const value = this.bindings.get(sessionId)
    return value === undefined ? undefined : frozen(value)
  }

  async write(binding) {
    this.bindings.set(binding.sessionId, frozen(binding))
    this.writes.push(frozen(binding))
    return binding
  }
}

export function sameModelIdentity(a, b) {
  return a.providerId === b.providerId
    && a.modelId === b.modelId
    && (a.endpoint ?? null) === (b.endpoint ?? null)
    && a.source?.configId === b.source?.configId
}

export function sameBindingModel(a, b) {
  return sameModelIdentity(a, b)
    && JSON.stringify(a.parameters ?? {}) === JSON.stringify(b.parameters ?? {})
    && (a.credentials?.secretRef ?? null) === (b.credentials?.secretRef ?? null)
}

export class ModelBindingService {
  /**
   * @param {{
   *   store: { read(sessionId): Promise<object|undefined>, write(record): Promise<object> },
   *   resolver: object,
   *   adapters: object,
   *   now?: () => number,
   * }} options
   */
  constructor(options) {
    this.store = options.store
    this.resolver = options.resolver
    this.adapters = options.adapters
    this.now = options.now ?? Date.now
    this.credentialStatus = options.credentialStatus ?? (async (ref) => this.resolver?.source?.credentialStatus?.(ref))
  }

  async _resolveConfig({ selection, currentConfig }) {
    if (currentConfig !== undefined) return currentConfig
    return this.resolver.resolveCurrent(selection)
  }

  async _credentialConfigured(binding, currentConfig) {
    const secretRef = binding.model.credentials?.secretRef
    if (typeof secretRef !== 'string' || secretRef.length === 0) return false
    if (currentConfig?.credentials?.secretRef === secretRef && typeof currentConfig.credentials.configured === 'boolean') {
      return currentConfig.credentials.configured
    }
    const status = await this.credentialStatus(secretRef)
    return status?.configured === true
  }

  async _compatibility(runtimeId, binding, currentConfig) {
    const credentialConfigured = await this._credentialConfigured(binding, currentConfig)
    return this.adapters.checkCompatibility(runtimeId, {
      ...binding.model,
      credentials: { ...binding.model.credentials, configured: credentialConfigured },
    }, { credentialConfigured })
  }

  async getBinding(sessionId) {
    const binding = await this.store.read(sessionId)
    return binding === undefined ? undefined : assertModelBinding(binding, { sessionId })
  }

  /**
   * Resolve the binding for a Session create or resume.
   * - create (or no existing binding): binds DSH current model.
   * - resume with existing binding: preserves the bound model snapshot by default;
   *   refreshes only the credential reference when model identity is unchanged;
   *   with `allowSwitch:true` explicitly replaces the model snapshot.
   * - always runs adapter compatibility; incompatible model blocks the call.
   */
  async resolveForSession(input) {
    const { sessionId, runtimeId, driverId, mode = 'create', selection, currentConfig, allowSwitch = false, switchReason } = input
    if (typeof sessionId !== 'string' || sessionId.length === 0) fail('MODEL_BINDING_MISSING', 'sessionId is required')
    if (typeof runtimeId !== 'string' || runtimeId.length === 0) fail('MODEL_BINDING_MISSING', 'runtimeId is required')
    if (typeof driverId !== 'string' || driverId.length === 0) fail('MODEL_BINDING_MISSING', 'driverId is required')
    const existing = mode === 'resume' ? await this.getBinding(sessionId) : undefined
    const now = this.now()

    if (existing !== undefined) {
      if (existing.runtimeId !== runtimeId || existing.driverId !== driverId) {
        fail('MODEL_SWITCH_FORBIDDEN', `Session "${sessionId}" is bound to ${existing.runtimeId}/${existing.driverId}; refusing to resume on ${runtimeId}/${driverId}`, {
          sessionId,
          bound: { runtimeId: existing.runtimeId, driverId: existing.driverId },
          requested: { runtimeId, driverId },
        })
      }
      // Binding-first resume: the bound snapshot is the compatibility/credential
      // baseline. Resolving the current DSH config is best-effort and only used
      // to refresh the credential reference when the model identity is unchanged.
      let current
      let currentResolveError
      try {
        current = await this._resolveConfig({ selection, currentConfig })
      } catch (error) {
        if (allowSwitch) throw error
        currentResolveError = error
        current = undefined
      }
      let binding = existing
      let switched = false
      let credentialRefreshed = false
      let credentialRefresh = currentResolveError === undefined ? 'skipped' : 'unavailable'

      if (allowSwitch) {
        // Explicit switch: adopt the resolved current config snapshot.
        if (!sameBindingModel(existing.model, cloneConfigSnapshot(current))) {
          binding = buildModelBinding({
            sessionId, runtimeId, driverId, modelConfig: current,
            bindingMode: 'switched', previous: existing, now,
          })
          switched = true
        }
      } else {
        if (current !== undefined) {
          const sameIdentity = sameModelIdentity(existing.model, cloneConfigSnapshot(current))
          const currentRef = current.credentials?.secretRef
          const boundRef = existing.model.credentials?.secretRef
          if (sameIdentity && typeof currentRef === 'string' && currentRef.length > 0 && currentRef !== boundRef) {
            binding = buildModelBinding({
              sessionId, runtimeId, driverId,
              modelConfig: {
                ...existing.model,
                credentials: { ...existing.model.credentials, secretRef: currentRef },
              },
              bindingMode: 'resumed',
              previous: { ...existing, credentialRefreshedAt: now },
              now,
            })
            credentialRefreshed = true
            credentialRefresh = 'refreshed'
          }
        }
        if (!credentialRefreshed) {
          binding = buildModelBinding({
            sessionId, runtimeId, driverId, modelConfig: existing.model,
            bindingMode: 'resumed', previous: existing, now,
          })
        }
      }

      const compatibility = await this._compatibility(runtimeId, binding, current)
      if (!compatibility.compatible) {
        fail('MODEL_INCOMPATIBLE', `bound model ${binding.model.providerId}/${binding.model.modelId} is not compatible with ${runtimeId}`, {
          sessionId, binding, compatibility,
        })
      }
      if (switched || credentialRefreshed || binding.updatedAt !== existing.updatedAt) {
        await this.store.write(frozen(binding))
      }
      return {
        binding: frozen(binding),
        source: 'session',
        switched,
        credentialRefreshed,
        credentialRefresh,
        switchReason: switched ? switchReason : undefined,
        compatibility,
      }
    }

    const current = await this._resolveConfig({ selection, currentConfig })
    const binding = buildModelBinding({
      sessionId, runtimeId, driverId, modelConfig: current, bindingMode: 'created', now,
    })
    const compatibility = await this._compatibility(runtimeId, binding, current)
    if (!compatibility.compatible) {
      fail('MODEL_INCOMPATIBLE', `DSH model ${current.providerId}/${current.modelId} is not compatible with ${runtimeId}`, {
        sessionId, binding, compatibility,
      })
    }
    await this.store.write(frozen(binding))
    return { binding: frozen(binding), source: 'current', switched: false, credentialRefreshed: false, compatibility }
  }

  /** Explicit model switch for an existing Session. */
  async switchModel(input) {
    const { sessionId, runtimeId, driverId, selection, currentConfig, reason } = input
    const existing = await this.getBinding(sessionId)
    if (existing === undefined) fail('MODEL_BINDING_MISSING', `Session "${sessionId}" has no model binding to switch`)
    if (existing.runtimeId !== runtimeId || existing.driverId !== driverId) {
      fail('MODEL_SWITCH_FORBIDDEN', `cannot switch model and runtime/driver together for session "${sessionId}"`, {
        sessionId,
        bound: { runtimeId: existing.runtimeId, driverId: existing.driverId },
        requested: { runtimeId, driverId },
      })
    }
    return this.resolveForSession({
      sessionId, runtimeId, driverId, mode: 'resume', selection, currentConfig,
      allowSwitch: true, switchReason: reason,
    })
  }
}
