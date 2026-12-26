/**
 * Shared Session model switch transaction helpers (1.4 O4).
 *
 * Claude and OpenCode share the same transaction order:
 *   previewModelSwitch -> resolveModelSwitchCredential -> driver prepares the
 *   target runtime/host -> commitModelSwitch -> driver swaps the live context.
 *
 * Preview never writes Binding or Session state and never resolves a secret
 * value. The credential is resolved transiently only for the driver that is
 * about to prepare its target launch. Every failure is a stable MODEL_* error
 * with non-sensitive details; Drivers wrap it in their own binding error code
 * while keeping the underlying code in `details.causeCode`.
 */

import { createHash } from 'node:crypto'
import { RuntimeManagementError } from './errors.mjs'
import { assertModelBinding } from './model-binding.mjs'
import { redactText } from './runtime-launcher.mjs'

function fail(code, message, details, cause) {
  throw new RuntimeManagementError(code, message, { details, cause })
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasString(value) {
  return typeof value === 'string' && value.length > 0
}

function stableStringify(value) {
  if (Array.isArray(value)) return '[' + value.map((item) => stableStringify(item)).join(',') + ']'
  if (isPlainObject(value)) {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}'
  }
  return JSON.stringify(value ?? null)
}

function requireManager(manager) {
  if (manager === null || typeof manager !== 'object'
    || typeof manager.resolver?.resolveCurrent !== 'function'
    || typeof manager.adapters?.checkCompatibility !== 'function') {
    fail('MODEL_CONFIG_UNAVAILABLE', 'DSH Model Resolver is unavailable for model switching')
  }
}

/** Normalize a DSH provider/model selection; incomplete values fail closed. */
export function normalizeModelSwitchSelection(selection) {
  if (selection === undefined || selection === null) return undefined
  if (!isPlainObject(selection)) {
    fail('MODEL_SELECTION_INVALID', 'model selection must be an object')
  }
  const provider = selection.provider
  const model = selection.model
  if (!hasString(provider) || !hasString(model)) {
    fail('MODEL_SELECTION_INVALID', 'model selection requires provider and model')
  }
  const normalized = { provider, model }
  if (selection.reasoningEffort !== undefined && selection.reasoningEffort !== null) {
    if (!hasString(selection.reasoningEffort)) {
      fail('MODEL_SELECTION_INVALID', 'model selection has an invalid reasoningEffort')
    }
    normalized.reasoningEffort = selection.reasoningEffort
  }
  return normalized
}

/** Derive a selection from a binding/config model snapshot (used by explicit refresh). */
export function modelSelectionFromBinding(bindingOrConfig) {
  const model = bindingOrConfig?.model ?? bindingOrConfig
  if (!isPlainObject(model) || !hasString(model.providerId) || !hasString(model.modelId)) return undefined
  const reasoningEffort = model.parameters?.reasoningEffort ?? model.metadata?.reasoningEffort
  return {
    provider: model.providerId,
    model: model.modelId,
    ...(hasString(reasoningEffort) ? { reasoningEffort } : {}),
  }
}

/** Non-sensitive fingerprint of the effective model snapshot (endpoint/params/config revision). */
export function modelConfigFingerprint(bindingOrConfig) {
  const model = bindingOrConfig?.model ?? bindingOrConfig
  if (!isPlainObject(model) || !hasString(model.providerId) || !hasString(model.modelId)) return undefined
  const material = {
    providerId: model.providerId,
    modelId: model.modelId,
    endpoint: model.endpoint ?? null,
    parameters: model.parameters ?? {},
    source: {
      configId: model.source?.configId ?? null,
      revision: model.source?.revision ?? null,
    },
  }
  return 'cfg_' + createHash('sha256').update(stableStringify(material)).digest('hex').slice(0, 16)
}

/** Safe, non-sensitive binding/config summary for Link/snapshot/diagnostics. */
export function summarizeModelBinding(bindingOrConfig, options = {}) {
  const { includeSecretRef = true, includeConfigFingerprint = true } = options
  const model = bindingOrConfig?.model ?? bindingOrConfig
  if (!isPlainObject(model) || !hasString(model.providerId) || !hasString(model.modelId)) return undefined
  const reasoningEffort = model.parameters?.reasoningEffort ?? model.metadata?.reasoningEffort
  const summary = {
    providerId: model.providerId,
    modelId: model.modelId,
    ...(hasString(reasoningEffort) ? { reasoningEffort } : {}),
  }
  if (hasString(model.source?.revision)) summary.revision = model.source.revision
  if (includeConfigFingerprint) {
    const fingerprint = modelConfigFingerprint(model)
    if (fingerprint !== undefined) summary.configFingerprint = fingerprint
  }
  if (includeSecretRef && typeof model.credentials?.secretRef === 'string') summary.secretRef = model.credentials.secretRef
  return summary
}

/**
 * Resolve the DSH config + adapter compatibility + secretRef for a target selection.
 * No state is written and no secret value is resolved here.
 */
export async function previewModelSwitch(input = {}) {
  const { manager, runtimeId, driverId, currentBinding, currentConfig, compatibilityOptions, requireVerified = false } = input
  requireManager(manager)
  if (!hasString(runtimeId)) fail('MODEL_CONFIG_UNAVAILABLE', 'model switch requires a runtimeId')
  let selection = normalizeModelSwitchSelection(input.selection)
  if (selection === undefined && currentBinding !== undefined) selection = modelSelectionFromBinding(currentBinding)

  let config
  if (currentConfig !== undefined) {
    config = currentConfig
  } else {
    try {
      config = await manager.resolver.resolveCurrent(selection)
    } catch (error) {
      const code = hasString(error?.code) ? error.code : 'MODEL_CONFIG_UNAVAILABLE'
      fail(
        code,
        `Model switch could not resolve DSH model config: ${redactText(error?.message ?? error)}`,
        {
          ...(selection?.provider === undefined ? {} : { providerId: selection.provider }),
          ...(selection?.model === undefined ? {} : { modelId: selection.model }),
          ...(driverId === undefined ? {} : { driverId }),
        },
        error,
      )
    }
  }
  if (!isPlainObject(config) || !hasString(config.providerId) || !hasString(config.modelId)) {
    fail('MODEL_CONFIG_UNAVAILABLE', 'Model switch resolved an invalid DSH model config', {
      ...(selection?.provider === undefined ? {} : { providerId: selection.provider }),
      ...(selection?.model === undefined ? {} : { modelId: selection.model }),
    })
  }
  const resolvedSelection = selection ?? modelSelectionFromBinding(config)
  const providerId = config.providerId
  const modelId = config.modelId
  let compatibility
  try {
    compatibility = manager.adapters.checkCompatibility(runtimeId, config, compatibilityOptions ?? {})
  } catch (error) {
    fail(
      hasString(error?.code) ? error.code : 'MODEL_INCOMPATIBLE',
      `Model Adapter compatibility check failed: ${redactText(error?.message ?? error)}`,
      { providerId, modelId },
      error,
    )
  }
  if (!compatibility || compatibility.compatible !== true) {
    fail('MODEL_INCOMPATIBLE', `DSH model ${providerId}/${modelId} is not compatible with the ${runtimeId} runtime`, {
      providerId,
      modelId,
      reasons: Array.isArray(compatibility?.reasons) ? compatibility.reasons.map((item) => item?.code ?? 'CHECK_FAILED') : [],
      ...(compatibility?.unverifiedReason === undefined ? {} : { unverifiedReason: compatibility.unverifiedReason }),
    })
  }
  if (requireVerified && compatibility.adapterVerified !== true) {
    fail('MODEL_ADAPTER_UNVERIFIED', `DSH model adapter for ${runtimeId} is not verified`, {
      providerId,
      modelId,
      ...(compatibility?.unverifiedReason === undefined ? {} : { unverifiedReason: compatibility.unverifiedReason }),
    })
  }
  const secretRef = config.credentials?.secretRef
  if (!hasString(secretRef)) {
    fail('MODEL_SECRET_UNAVAILABLE', `DSH credential reference is missing for ${providerId}/${modelId}`, {
      providerId,
      modelId,
    })
  }
  return { selection: resolvedSelection, config, compatibility, secretRef }
}

/** Resolve the target credential transiently; the secret only lives for this launch prep. */
export async function resolveModelSwitchCredential({ manager, target } = {}) {
  if (!isPlainObject(target) || !isPlainObject(target.config)) {
    fail('MODEL_BINDING_MISSING', 'Model switch target is required to resolve a credential')
  }
  const config = target.config
  const providerId = config.providerId ?? target.selection?.provider
  const modelId = config.modelId ?? target.selection?.model
  const secretRef = target.secretRef ?? config.credentials?.secretRef
  if (!hasString(secretRef)) {
    fail('MODEL_SECRET_UNAVAILABLE', `DSH credential reference is missing for ${providerId}/${modelId}`, { providerId, modelId })
  }
  if (typeof manager?.resolver?.resolveSecret !== 'function') {
    fail('MODEL_SECRET_UNAVAILABLE', 'DSH credential resolver is unavailable for model switching', { providerId, modelId, secretRef })
  }
  let secretValue
  try {
    secretValue = await manager.resolver.resolveSecret(secretRef)
  } catch {
    fail('MODEL_SECRET_UNAVAILABLE', `DSH credential could not be resolved for ${providerId}/${modelId}`, { providerId, modelId, secretRef })
  }
  if (!hasString(secretValue)) {
    fail('MODEL_SECRET_UNAVAILABLE', `DSH credential is not configured for ${providerId}/${modelId}`, { providerId, modelId, secretRef })
  }
  return secretValue
}

/**
 * Commit the versioned Model Binding after all target runtime preparation succeeded.
 * `mode: "create"` commits the first binding for a new Session; the default
 * `mode: "switch"` records an explicit `switched` binding for an existing Session.
 */
export async function commitModelSwitch(input = {}) {
  const { manager, runtimeId, driverId, sessionId, selection, config, reason, mode = 'switch' } = input
  if (!isPlainObject(manager)) fail('MODEL_CONFIG_UNAVAILABLE', 'AgentRuntimeManager is unavailable for Model Binding commit')
  if (!hasString(sessionId) || !hasString(runtimeId) || !hasString(driverId)) {
    fail('MODEL_BINDING_MISSING', 'Model Binding commit requires sessionId, runtimeId and driverId')
  }
  let resolved
  if (mode === 'create') {
    if (typeof manager.resolveModelForSession !== 'function') {
      fail('MODEL_CONFIG_UNAVAILABLE', 'AgentRuntimeManager.resolveModelForSession is unavailable')
    }
    try {
      resolved = await manager.resolveModelForSession({
        sessionId, runtimeId, driverId, mode: 'create',
        ...(selection === undefined ? {} : { selection }),
        currentConfig: config,
      })
    } catch (error) {
      throw error instanceof RuntimeManagementError
        ? error
        : fail(hasString(error?.code) ? error.code : 'MODEL_BINDING_COMMIT_FAILED', `Model Binding could not be committed: ${redactText(error?.message ?? error)}`, { sessionId, runtimeId, driverId }, error)
    }
  } else {
    if (typeof manager.switchSessionModel !== 'function') {
      fail('MODEL_CONFIG_UNAVAILABLE', 'AgentRuntimeManager.switchSessionModel is unavailable')
    }
    try {
      resolved = await manager.switchSessionModel({
        sessionId, runtimeId, driverId,
        ...(selection === undefined ? {} : { selection }),
        currentConfig: config,
        reason: reason ?? 'session-model-selection',
      })
    } catch (error) {
      throw error instanceof RuntimeManagementError
        ? error
        : fail(hasString(error?.code) ? error.code : 'MODEL_BINDING_COMMIT_FAILED', `Model Binding could not be switched: ${redactText(error?.message ?? error)}`, { sessionId, runtimeId, driverId }, error)
    }
  }
  const binding = resolved?.binding
  if (!isPlainObject(binding)) {
    fail('MODEL_BINDING_COMMIT_FAILED', 'Model Binding commit returned no versioned binding snapshot', { sessionId, runtimeId, driverId })
  }
  try {
    assertModelBinding(binding, { sessionId, driverId, runtimeId })
  } catch (error) {
    fail('MODEL_BINDING_COMMIT_FAILED', `Model Binding commit returned an invalid binding snapshot: ${redactText(error?.message ?? error)}`, {
      sessionId, runtimeId, driverId,
    })
  }
  return binding
}
