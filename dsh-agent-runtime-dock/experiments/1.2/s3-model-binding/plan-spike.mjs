/**
 * S3 experiment prototype: ModelCompatibilityResolver.planForMigration and D5
 * Native binding decision.
 *
 * Uses the real production RuntimeModelResolver, ModelAdapterRegistry,
 * buildModelBinding/assertModelBinding and RuntimeRegistry read-only. The
 * plan path never calls store.write, resolveForSession, switchModel, DSH event
 * append or any driver/factory method.
 */

import { BUILTIN_MODEL_ADAPTERS, ModelAdapterRegistry } from '../../../src/management/model-adapters.mjs'
import { RuntimeModelResolver } from '../../../src/management/model-resolver.mjs'
import { RuntimeRegistry } from '../../../src/management/runtime-registry.mjs'
import { buildModelBinding } from '../../../src/management/model-binding.mjs'
import {
  D5_BINDING_SKIPPED,
  D5_SKIP_CODE,
  assertD5Result,
  assertModelRef,
  assertPlanResult,
  modelRefFromModel,
} from '../shared/contracts/model-binding.mjs'

export const DEFAULT_MAPPING_TABLE = Object.freeze([])
const NATIVE_DRIVER_LABEL = 'native'
const RUNTIME_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Validate and clone an explicit mapping table. Default is always empty (D2). */
export function normalizeMappingTable(mappingTable) {
  if (mappingTable === undefined || mappingTable === null) return []
  if (!Array.isArray(mappingTable)) throw new TypeError('mappingTable must be an array of {from,to} entries')
  const seen = new Set()
  const normalized = []
  for (const entry of mappingTable) {
    if (!isPlainObject(entry)) throw new TypeError('mappingTable entry must be a plain object')
    for (const key of Object.keys(entry)) {
      if (key !== 'from' && key !== 'to' && key !== 'declared') {
        throw new TypeError(`mappingTable entry has unexpected field "${key}"`)
      }
    }
    if (entry.declared !== undefined && entry.declared !== true) {
      throw new TypeError('mappingTable entries are explicit mappings; declared must be true when present')
    }
    const from = assertModelRef(entry.from, 'mappingTable.from')
    const to = assertModelRef(entry.to, 'mappingTable.to')
    const key = `${from.providerId}/${from.modelId}`
    if (seen.has(key)) throw new TypeError(`mappingTable has duplicate mapping for ${key}`)
    seen.add(key)
    normalized.push({ from: clone(from), to: clone(to) })
  }
  return normalized
}

function lookupMapping(entries, ref) {
  return entries.find((entry) => entry.from.providerId === ref.providerId && entry.from.modelId === ref.modelId)
}

async function resolveCredentialConfigured(config, { resolver, credentialStatus }) {
  const secretRef = config?.credentials?.secretRef
  if (!nonEmptyString(secretRef)) return false
  if (typeof config.credentials.configured === 'boolean') return config.credentials.configured
  const checker = typeof credentialStatus === 'function'
    ? credentialStatus
    : resolver?.source?.credentialStatus
  if (typeof checker !== 'function') return false
  const status = await checker(secretRef)
  return status?.configured === true
}

function withCredentialState(config, configured) {
  return {
    ...config,
    credentials: {
      ...(config.credentials ?? {}),
      configured: configured === true,
    },
  }
}

async function resolveIntentConfig({ intent, resolver, credentialStatus }) {
  if (!isPlainObject(intent)) throw new TypeError('intent must be an object')
  if (intent.modelConfig !== undefined) {
    if (!nonEmptyString(intent.modelConfig.providerId) || !nonEmptyString(intent.modelConfig.modelId)) {
      throw new Error('intent.modelConfig must carry providerId/modelId')
    }
    return clone(intent.modelConfig)
  }
  if (intent.source === 'binding') {
    const model = intent.binding?.model ?? intent.bindingModel
    if (!isPlainObject(model) || !nonEmptyString(model.providerId) || !nonEmptyString(model.modelId)) {
      throw new Error('binding intent is missing its model snapshot')
    }
    return clone(model)
  }
  if (intent.source === 'dsh-default' && isPlainObject(intent.defaultConfig)) {
    const candidate = intent.defaultConfig
    if (nonEmptyString(candidate.providerId) && nonEmptyString(candidate.modelId)
      && (candidate.endpoint !== undefined || candidate.credentials !== undefined)) {
      return clone(candidate)
    }
  }
  if (nonEmptyString(intent.providerId) && nonEmptyString(intent.modelId)
    && (intent.endpoint !== undefined || intent.credentials !== undefined)) {
    return clone(intent)
  }
  const selection = { provider: intent.providerId ?? intent.provider, model: intent.modelId ?? intent.model }
  if (!nonEmptyString(selection.provider) || !nonEmptyString(selection.model)) {
    throw new Error('intent is missing providerId/modelId')
  }
  if (intent.reasoningEffort !== undefined) selection.reasoningEffort = intent.reasoningEffort
  void credentialStatus
  return resolver.resolveCurrent(selection)
}

function summarizeCompatibility(compatibility) {
  if (!isPlainObject(compatibility)) return undefined
  return {
    ...(compatibility.adapterId === undefined ? {} : { adapterId: compatibility.adapterId }),
    ...(compatibility.runtimeId === undefined ? {} : { runtimeId: compatibility.runtimeId }),
    adapterVerified: compatibility.adapterVerified === true,
    compatible: compatibility.compatible === true,
    checks: (Array.isArray(compatibility.checks) ? compatibility.checks : []).map((check) => ({
      id: check.id,
      ok: check.ok === true,
      ...(check.message === undefined ? {} : { message: check.message }),
    })),
    reasons: (Array.isArray(compatibility.reasons) ? compatibility.reasons : []).map((reason) => ({
      code: reason.code,
      ...(reason.message === undefined ? {} : { message: reason.message }),
    })),
    unsupportedParameters: Array.isArray(compatibility.unsupportedParameters)
      ? [...compatibility.unsupportedParameters]
      : [],
  }
}

function failureCodeFor(compatibility) {
  const checks = Array.isArray(compatibility?.checks) ? compatibility.checks : []
  const failed = checks.filter((check) => check.ok === false)
  if (failed.length > 0) {
    if (failed.every((check) => check.id === 'credential')) return 'CREDENTIAL_MISSING'
    if (failed.some((check) => check.id === 'provider')) return 'MODEL_UNMAPPED'
    return 'MODEL_INCOMPATIBLE'
  }
  const reasons = Array.isArray(compatibility?.reasons) ? compatibility.reasons : []
  const codes = reasons.map((reason) => reason.code)
  if (codes.length > 0 && codes.every((code) => code === 'CHECK_CREDENTIAL')) return 'CREDENTIAL_MISSING'
  if (codes.some((code) => code === 'MODEL_ADAPTER_UNKNOWN' || code === 'CHECK_PROVIDER')) return 'MODEL_UNMAPPED'
  return 'MODEL_INCOMPATIBLE'
}

function failureDetails({
  code,
  targetDriverId,
  targetRuntimeId,
  modelRef,
  mappingDeclared,
  compatibility,
  secretRef,
  reason,
}) {
  return {
    targetDriverId,
    targetRuntimeId,
    ...(modelRef === undefined ? {} : { model: modelRef }),
    mappingDeclared: mappingDeclared === true,
    ...(reason === undefined ? {} : { reason }),
    ...(code === 'CREDENTIAL_MISSING' && secretRef !== undefined ? { secretRef } : {}),
    ...(compatibility === undefined ? {} : { compatibility: summarizeCompatibility(compatibility) }),
  }
}

function failureResult(code, details) {
  return assertPlanResult({ ok: false, code, details })
}

function successResult({ draftBinding, mapping, expected }) {
  const result = {
    ok: true,
    draftBinding,
    ...(mapping === undefined ? {} : { mapping }),
  }
  return assertPlanResult(result, expected)
}

function validateTarget({ targetDriverId, targetRuntimeId, runtimeRegistry, mappingDeclared }) {
  if (runtimeRegistry === undefined || runtimeRegistry === null) return undefined
  const definitions = runtimeRegistry.definitions
  const definition = definitions instanceof Map ? definitions.get(targetRuntimeId) : undefined
  if (definition === undefined) {
    return failureResult('MODEL_UNMAPPED', {
      targetDriverId,
      targetRuntimeId,
      mappingDeclared,
      reason: 'TARGET_RUNTIME_UNREGISTERED',
    })
  }
  if (definition.driverId !== undefined && definition.driverId !== targetDriverId) {
    return failureResult('MODEL_INCOMPATIBLE', {
      targetDriverId,
      targetRuntimeId,
      mappingDeclared,
      reason: 'TARGET_DRIVER_MISMATCH',
    })
  }
  return undefined
}

function nowValue(now) {
  return typeof now === 'function' ? now() : now ?? Date.now()
}

/**
 * Plan a migration Binding without writing anything.
 *
 * @param {{
 *   sessionId: string,
 *   targetDriverId: string,
 *   targetRuntimeId: string,
 *   intent: object,
 *   mappingTable?: Array<{from:{providerId:string,modelId:string},to:{providerId:string,modelId:string},declared?:true}>,
 *   resolver: RuntimeModelResolver,
 *   adapters: ModelAdapterRegistry,
 *   runtimeRegistry?: RuntimeRegistry,
 *   store?: { read(sessionId:string): Promise<object|undefined> },
 *   previousBinding?: object,
 *   credentialStatus?: (secretRef:string)=>Promise<{configured:boolean}>,
 *   now?: number | (()=>number),
 * }} input
 */
export async function planForMigration(input) {
  if (!isPlainObject(input)) throw new TypeError('planForMigration requires an input object')
  const {
    sessionId,
    targetDriverId,
    targetRuntimeId,
    intent,
    resolver,
    adapters,
    runtimeRegistry,
    store,
    previousBinding,
    credentialStatus,
  } = input
  if (!nonEmptyString(sessionId)) throw new TypeError('sessionId is required')
  if (!nonEmptyString(targetDriverId)) throw new TypeError('targetDriverId is required')
  if (!nonEmptyString(targetRuntimeId)) throw new TypeError('targetRuntimeId is required')
  if (!isPlainObject(resolver) || typeof resolver.resolveCurrent !== 'function') {
    throw new TypeError('planForMigration requires the real RuntimeModelResolver')
  }
  if (!isPlainObject(adapters) || typeof adapters.checkCompatibility !== 'function') {
    throw new TypeError('planForMigration requires a ModelAdapterRegistry')
  }
  const mappingEntries = normalizeMappingTable(input.mappingTable ?? DEFAULT_MAPPING_TABLE)
  const mappingDeclared = mappingEntries.length > 0

  const targetFailure = validateTarget({ targetDriverId, targetRuntimeId, runtimeRegistry, mappingDeclared })
  if (targetFailure !== undefined) return targetFailure

  let intentConfig
  try {
    intentConfig = await resolveIntentConfig({ intent, resolver, credentialStatus })
  } catch {
    return failureResult('MODEL_UNMAPPED', {
      targetDriverId,
      targetRuntimeId,
      model: undefined,
      mappingDeclared,
      reason: 'INTENT_MODEL_CONFIG_UNAVAILABLE',
    })
  }
  const intentRef = modelRefFromModel(intentConfig)
  if (intentRef === undefined) {
    return failureResult('MODEL_UNMAPPED', {
      targetDriverId,
      targetRuntimeId,
      model: undefined,
      mappingDeclared,
      reason: 'INTENT_MODEL_REF_INVALID',
    })
  }

  const mapping = lookupMapping(mappingEntries, intentRef)
  let candidateConfig = intentConfig
  if (mapping !== undefined) {
    try {
      const selection = {
        provider: mapping.to.providerId,
        model: mapping.to.modelId,
        ...(intent.reasoningEffort === undefined ? {} : { reasoningEffort: intent.reasoningEffort }),
      }
      candidateConfig = await resolver.resolveCurrent(selection)
    } catch {
      return failureResult('MODEL_UNMAPPED', {
        targetDriverId,
        targetRuntimeId,
        model: intentRef,
        mappingDeclared,
        reason: 'MAPPED_TARGET_CONFIG_UNAVAILABLE',
      })
    }
  }

  const credentialConfigured = await resolveCredentialConfigured(candidateConfig, { resolver, credentialStatus })
  const compatibilityInput = withCredentialState(candidateConfig, credentialConfigured)
  const compatibility = adapters.checkCompatibility(targetRuntimeId, compatibilityInput, { credentialConfigured })

  if (!compatibility?.compatible) {
    const code = failureCodeFor(compatibility)
    return failureResult(code, failureDetails({
      code,
      targetDriverId,
      targetRuntimeId,
      modelRef: modelRefFromModel(candidateConfig) ?? intentRef,
      mappingDeclared,
      compatibility,
      secretRef: candidateConfig?.credentials?.secretRef,
      reason: code === 'MODEL_UNMAPPED'
        ? 'TARGET_HAS_NO_NATIVE_SUPPORT_OR_DECLARED_MAPPING'
        : code === 'CREDENTIAL_MISSING'
          ? 'CREDENTIAL_NOT_CONFIGURED'
          : 'TARGET_ADAPTER_INCOMPATIBLE',
    }))
  }

  let previous
  if (previousBinding !== undefined) previous = previousBinding
  else if (store !== undefined && typeof store.read === 'function') previous = await store.read(sessionId)

  const draftBinding = buildModelBinding({
    sessionId,
    runtimeId: targetRuntimeId,
    driverId: targetDriverId,
    modelConfig: candidateConfig,
    bindingMode: 'switched',
    previous,
    now: nowValue(input.now),
  })

  const effectiveMapping = mapping === undefined ? undefined : {
    from: clone(mapping.from),
    to: clone(mapping.to),
    declared: true,
  }
  return successResult({
    draftBinding,
    mapping: effectiveMapping,
    expected: {
      sessionId,
      targetDriverId,
      targetRuntimeId,
      intentModelRef: intentRef,
    },
  })
}

function adapterList(adapters) {
  if (typeof adapters?.describe === 'function') {
    return adapters.describe().map((adapter) => ({
      id: adapter.id,
      runtimeId: adapter.runtimeId,
      verified: adapter.verified !== false,
    }))
  }
  if (adapters?.adapters instanceof Map) {
    return [...adapters.adapters.values()].map((adapter) => ({
      id: adapter.id,
      runtimeId: adapter.runtimeId,
      verified: adapter.verified !== false,
    }))
  }
  return []
}

function findLegalNativeMappings({ runtimeRegistry, adapters, targetDriverId = NATIVE_DRIVER_LABEL, targetRuntimeId }) {
  const definitions = runtimeRegistry?.definitions instanceof Map
    ? [...runtimeRegistry.definitions.values()]
    : []
  const adapterById = new Map(adapterList(adapters).map((adapter) => [adapter.id, adapter]))
  const adapterListForLookup = adapterList(adapters)
  const adapterByRuntime = new Map(adapterListForLookup.map((adapter) => [adapter.runtimeId, adapter]))
  const matches = []
  for (const definition of definitions) {
    if (definition.driverId !== targetDriverId) continue
    if (targetRuntimeId !== undefined && definition.id !== targetRuntimeId) continue
    if (typeof definition.id !== 'string' || !RUNTIME_ID_PATTERN.test(definition.id)) continue
    const adapter = adapterByRuntime.get(definition.id) ?? adapterById.get(definition.adapterId)
    if (adapter === undefined) continue
    if (adapter.runtimeId !== definition.id) continue
    if (definition.adapterId !== undefined && adapter.id !== definition.adapterId) continue
    if (adapter.verified === false) continue
    matches.push({ definition, adapter })
  }
  return matches
}

/** Inspect a runtime/model-adapter registry for a legal Native management mapping. */
export function inspectNativeMapping({
  runtimeRegistry = new RuntimeRegistry(),
  adapters = new ModelAdapterRegistry(),
  targetDriverId = NATIVE_DRIVER_LABEL,
} = {}) {
  const definitions = runtimeRegistry?.definitions instanceof Map
    ? [...runtimeRegistry.definitions.values()].map((definition) => ({
      id: definition.id,
      driverId: definition.driverId,
      adapterId: definition.adapterId,
    }))
    : []
  const adapterDocs = adapterList(adapters)
  const matches = findLegalNativeMappings({ runtimeRegistry, adapters, targetDriverId })
  return {
    targetDriverId,
    runtimeIds: definitions.map((definition) => definition.id).sort(),
    runtimeDriverIds: Object.fromEntries(definitions.map((definition) => [definition.id, definition.driverId])),
    runtimeAdapterIds: Object.fromEntries(definitions.map((definition) => [definition.id, definition.adapterId])),
    adapterIds: adapterDocs.map((adapter) => adapter.id).sort(),
    adapterRuntimeIds: adapterDocs.map((adapter) => adapter.runtimeId).sort(),
    nativeRuntimeCandidates: matches.map((match) => match.definition.id),
    nativeAdapterCandidates: matches.map((match) => match.adapter.id),
    nativeMappingAvailable: matches.length > 0,
  }
}

/**
 * D5 Native target binding decision. Writes only when the configured registry
 * actually contains a legal Native management runtime/model adapter mapping.
 * Otherwise returns skip + diagnostic and never invents a runtimeId/adapter.
 */
export async function planNativeBinding(input = {}) {
  const runtimeRegistry = input.runtimeRegistry ?? new RuntimeRegistry()
  const adapters = input.adapters ?? new ModelAdapterRegistry(BUILTIN_MODEL_ADAPTERS)
  const targetDriverId = input.targetDriverId ?? NATIVE_DRIVER_LABEL
  const matches = findLegalNativeMappings({
    runtimeRegistry,
    adapters,
    targetDriverId,
    targetRuntimeId: input.targetRuntimeId,
  })

  if (matches.length === 0) {
    const inspection = inspectNativeMapping({ runtimeRegistry, adapters, targetDriverId })
    const skip = {
      kind: 'skip',
      bindingSkipped: D5_BINDING_SKIPPED,
      diagnostic: {
        code: D5_SKIP_CODE,
        message: 'No legal Native management runtime/model adapter mapping is registered; Native model binding write skipped.',
        safeDetails: {
          targetDriverId,
          nativeMappingAvailable: false,
          registeredRuntimeIds: inspection.runtimeIds,
          adapterRuntimeIds: inspection.adapterRuntimeIds,
        },
      },
    }
    return assertD5Result(skip, { targetDriverId })
  }

  const selected = matches[0]
  const plan = await planForMigration({
    ...input,
    targetDriverId: selected.definition.driverId,
    targetRuntimeId: selected.definition.id,
    runtimeRegistry,
    adapters,
  })
  if (!plan.ok) return plan

  const result = {
    kind: 'write',
    draftBinding: plan.draftBinding,
    ...(plan.mapping === undefined ? {} : { mapping: plan.mapping }),
  }
  return assertD5Result(result, {
    sessionId: input.sessionId,
    targetDriverId: selected.definition.driverId,
    targetRuntimeId: selected.definition.id,
  })
}
