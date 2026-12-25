/**
 * Claude Model Binding (M4-L2.2 P1).
 *
 * DSH is the sole model configuration source. This module performs the
 * create/turn preflight in a strict order:
 *
 *   resolve DSH config -> adapter compatibility -> resolve credential ->
 *   build SDK launch -> commit binding
 *
 * No secret value is ever stored in a binding, link, snapshot, log or error.
 * The SDK child environment is built transiently from process.env + non-model
 * queryOptions env + adapter env; adapter keys override ambient values.
 */

import { claudeError, redactClaudeText, sanitizeClaudeCause } from './errors.mjs'

const RESERVED_MODEL_ENV_KEYS = Object.freeze([
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasStringValue(value) {
  return typeof value === 'string' && value.length > 0
}

function bindingError(causeCode, message, details = {}, cause) {
  return claudeError('CLAUDE_MODEL_BINDING_FAILED', redactClaudeText(message), {
    ...(cause === undefined ? {} : { cause: sanitizeClaudeCause(cause) }),
    details: { ...(details ?? {}), causeCode },
  })
}

export function isReservedClaudeModelEnvKey(key) {
  if (typeof key !== 'string' || key.length === 0) return false
  const upper = key.toUpperCase()
  return RESERVED_MODEL_ENV_KEYS.includes(upper) || upper.startsWith('ANTHROPIC_')
}

/**
 * Resolve the explicit DSH selection passed through AgentOptions.
 * Incomplete selections are rejected explicitly instead of being silently
 * completed from the DSH default.
 */
export function normalizeClaudeSelection(agentOptions) {
  if (!isPlainObject(agentOptions)) return undefined
  const provider = agentOptions.provider
  const model = agentOptions.model
  const hasProvider = provider !== undefined && provider !== null && provider !== ''
  const hasModel = model !== undefined && model !== null && model !== ''
  if (!hasProvider && !hasModel) return undefined
  if (!hasProvider || !hasModel || !hasStringValue(provider) || !hasStringValue(model)) {
    throw bindingError('MODEL_SELECTION_INVALID', 'Claude Model Binding requires a complete provider/model selection from DSH agentOptions')
  }
  const selection = { provider, model }
  if (agentOptions.reasoningEffort !== undefined && agentOptions.reasoningEffort !== null) {
    if (!hasStringValue(agentOptions.reasoningEffort)) {
      throw bindingError('MODEL_SELECTION_INVALID', 'Claude Model Binding received an invalid reasoningEffort in DSH agentOptions')
    }
    selection.reasoningEffort = agentOptions.reasoningEffort
  }
  return selection
}

/**
 * Reject driver-level model overrides that would compete with DSH binding.
 * Non-model options (tools, maxTurns, etc.) and non-reserved env keys remain
 * available for passthrough.
 */
export function assertClaudeModelConfigInputs({ driverModel, queryOptions, agentOptions } = {}) {
  if (isPlainObject(agentOptions) && agentOptions.maxTokens !== undefined && agentOptions.maxTokens !== null) {
    throw bindingError(
      'MODEL_CONFIG_CONFLICT',
      'agentOptions.maxTokens is not supported by Claude Model Binding; maxTokens comes from the DSH model configuration',
      { field: 'agentOptions.maxTokens' },
    )
  }
  if (hasStringValue(driverModel)) {
    throw bindingError(
      'MODEL_CONFIG_CONFLICT',
      'Claude driver model override conflicts with DSH Model Binding; configure the model in DSH instead',
      { field: 'options.model' },
    )
  }
  if (!isPlainObject(queryOptions)) return
  for (const field of ['model', 'effort', 'thinking']) {
    const value = queryOptions[field]
    if (value === undefined || value === null) continue
    if (typeof value === 'string' && value.length === 0) continue
    throw bindingError(
      'MODEL_CONFIG_CONFLICT',
      `queryOptions.${field} conflicts with DSH Model Binding; configure the model in DSH instead`,
      { field: `queryOptions.${field}` },
    )
  }
  if (!isPlainObject(queryOptions.env)) return
  for (const key of Object.keys(queryOptions.env)) {
    if (!isReservedClaudeModelEnvKey(key)) continue
    throw bindingError(
      'MODEL_CONFIG_CONFLICT',
      `queryOptions.env.${key} conflicts with DSH Model Binding; model endpoint/credentials/maxTokens come from DSH`,
      { field: `queryOptions.env.${key}` },
    )
  }
}

/** Non-reserved env entries from queryOptions that may be merged per turn. */
export function extractClaudeExtraEnv(env) {
  if (!isPlainObject(env)) return {}
  const extra = {}
  for (const [key, value] of Object.entries(env)) {
    if (isReservedClaudeModelEnvKey(key)) continue
    if (typeof value === 'string') extra[key] = value
  }
  return extra
}

/**
 * Build the SDK child-process environment. The official SDK replaces the
 * subprocess environment when `env` is set, so baseEnv (PATH/HOME/etc.) must
 * be preserved explicitly.
 */
export function buildClaudeChildEnv({ baseEnv = process.env, extraEnv = {}, adapterEnv = {} } = {}) {
  const env = {}
  for (const source of [baseEnv, extraEnv, adapterEnv]) {
    if (!isPlainObject(source)) continue
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined || value === null) continue
      env[key] = String(value)
    }
  }
  return env
}

/** Whether a DSH model selection matches the currently bound provider/model/effort. */
export function claudeSelectionMatchesBinding(binding, selection) {
  if (selection === undefined || selection === null) return true
  const model = binding?.model
  if (!isPlainObject(model)) return false
  const boundEffort = model.parameters?.reasoningEffort ?? model.metadata?.reasoningEffort
  return selection.provider === model.providerId
    && selection.model === model.modelId
    && (selection.reasoningEffort ?? undefined) === (boundEffort ?? undefined)
}

/** Safe, non-sensitive binding summary for link/snapshot diagnostics. */
export function summarizeClaudeModelBinding(bindingOrConfig) {
  const model = bindingOrConfig?.model ?? bindingOrConfig
  if (!isPlainObject(model) || !hasStringValue(model.providerId) || !hasStringValue(model.modelId)) return undefined
  const reasoningEffort = model.parameters?.reasoningEffort ?? model.metadata?.reasoningEffort
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    ...(typeof reasoningEffort === 'string' && reasoningEffort.length > 0 ? { reasoningEffort } : {}),
    ...(typeof model.source?.revision === 'string' && model.source.revision.length > 0 ? { revision: model.source.revision } : {}),
  }
}

function requireManager(manager) {
  if (manager === null || typeof manager !== 'object'
    || typeof manager.resolver?.resolveCurrent !== 'function'
    || typeof manager.adapters?.checkCompatibility !== 'function') {
    throw bindingError('MODEL_CONFIG_UNAVAILABLE', 'DSH Model Resolver is unavailable for Claude Model Binding')
  }
}

async function resolveCompatibleConfig({ manager, runtimeId, selection }) {
  requireManager(manager)
  let config
  try {
    config = await manager.resolver.resolveCurrent(selection)
  } catch (error) {
    throw bindingError(
      error?.code ?? 'MODEL_CONFIG_UNAVAILABLE',
      `Claude Model Binding could not resolve DSH model config: ${error?.message ?? error}`,
      {
        ...(selection?.provider === undefined ? {} : { providerId: selection.provider }),
        ...(selection?.model === undefined ? {} : { modelId: selection.model }),
      },
    )
  }
  if (!isPlainObject(config) || !hasStringValue(config.providerId) || !hasStringValue(config.modelId)) {
    throw bindingError('MODEL_CONFIG_UNAVAILABLE', 'Claude Model Binding resolved an invalid DSH model config')
  }
  let compatibility
  try {
    compatibility = manager.adapters.checkCompatibility(runtimeId, config)
  } catch (error) {
    throw bindingError(
      error?.code ?? 'MODEL_INCOMPATIBLE',
      `Claude Model Adapter compatibility check failed: ${error?.message ?? error}`,
      { providerId: config.providerId, modelId: config.modelId },
    )
  }
  if (!compatibility || compatibility.compatible !== true) {
    throw bindingError(
      'MODEL_INCOMPATIBLE',
      `DSH model ${config.providerId}/${config.modelId} is not compatible with the Claude runtime`,
      {
        providerId: config.providerId,
        modelId: config.modelId,
        reasons: Array.isArray(compatibility?.reasons) ? compatibility.reasons.map((item) => item?.code ?? 'CHECK_FAILED') : [],
      },
    )
  }
  return { config, compatibility }
}

async function resolveCredential(manager, config) {
  const secretRef = config.credentials?.secretRef
  if (!hasStringValue(secretRef)) {
    throw bindingError(
      'MODEL_SECRET_UNAVAILABLE',
      `DSH credential reference is missing for ${config.providerId}/${config.modelId}`,
      { providerId: config.providerId, modelId: config.modelId },
    )
  }
  if (typeof manager.resolver.resolveSecret !== 'function') {
    throw bindingError(
      'MODEL_SECRET_UNAVAILABLE',
      'DSH credential resolver is unavailable for Claude Model Binding',
      { providerId: config.providerId, modelId: config.modelId, secretRef },
    )
  }
  let secretValue
  try {
    secretValue = await manager.resolver.resolveSecret(secretRef)
  } catch {
    throw bindingError(
      'MODEL_SECRET_UNAVAILABLE',
      `DSH credential could not be resolved for ${config.providerId}/${config.modelId}`,
      { providerId: config.providerId, modelId: config.modelId, secretRef },
    )
  }
  if (!hasStringValue(secretValue)) {
    throw bindingError(
      'MODEL_SECRET_UNAVAILABLE',
      `DSH credential is not configured for ${config.providerId}/${config.modelId}`,
      { providerId: config.providerId, modelId: config.modelId, secretRef },
    )
  }
  return secretValue
}

function buildSdkLaunch({ manager, runtimeId, config, secretValue, baseEnv, extraEnv }) {
  if (typeof manager.adapters.buildSdkConfig !== 'function') {
    throw bindingError(
      'MODEL_INCOMPATIBLE',
      'Claude Model Adapter does not provide an SDK config mapping',
      { providerId: config.providerId, modelId: config.modelId },
    )
  }
  const launchConfig = {
    ...config,
    credentials: { ...config.credentials, configured: true },
  }
  let sdk
  try {
    sdk = manager.adapters.buildSdkConfig(runtimeId, launchConfig, { secretValue })
  } catch (error) {
    const causeCode = error?.code ?? 'MODEL_INCOMPATIBLE'
    const message = redactClaudeText(
      `Claude Model Adapter could not build the SDK config: ${error?.message ?? error}`,
      [secretValue],
    )
    throw bindingError(causeCode, message, { providerId: config.providerId, modelId: config.modelId })
  }
  if (!isPlainObject(sdk) || !hasStringValue(sdk.model) || !isPlainObject(sdk.env)) {
    throw bindingError(
      'MODEL_INCOMPATIBLE',
      'Claude Model Adapter returned an invalid SDK config',
      { providerId: config.providerId, modelId: config.modelId },
    )
  }
  if (sdk.effort !== undefined && typeof sdk.effort !== 'string') {
    throw bindingError(
      'MODEL_INCOMPATIBLE',
      'Claude Model Adapter returned an invalid SDK effort',
      { providerId: config.providerId, modelId: config.modelId },
    )
  }
  if (sdk.thinking !== undefined && !isPlainObject(sdk.thinking)) {
    throw bindingError(
      'MODEL_INCOMPATIBLE',
      'Claude Model Adapter returned an invalid SDK thinking config',
      { providerId: config.providerId, modelId: config.modelId },
    )
  }
  const env = buildClaudeChildEnv({ baseEnv, extraEnv, adapterEnv: sdk.env })
  return {
    model: sdk.model,
    env,
    ...(sdk.effort === undefined ? {} : { effort: sdk.effort }),
    ...(sdk.thinking === undefined ? {} : { thinking: { ...sdk.thinking } }),
    appliedParameters: Array.isArray(sdk.appliedParameters) ? sdk.appliedParameters : [],
    unsupportedParameters: Array.isArray(sdk.unsupportedParameters) ? sdk.unsupportedParameters : [],
  }
}

/**
 * Per-turn launch builder. Re-resolves the credential only when a query is
 * about to start and never persists the secret/env anywhere.
 */
export async function buildClaudeTurnLaunch({ manager, runtimeId, config, baseEnv = process.env, extraEnv = {} }) {
  if (!isPlainObject(config)) {
    throw bindingError('MODEL_BINDING_MISSING', 'Claude Session has no model binding config')
  }
  // Compatibility is rechecked from the frozen binding snapshot; secret is
  // resolved only after the config is proven compatible.
  let compatibility
  try {
    compatibility = manager.adapters.checkCompatibility(runtimeId, config)
  } catch (error) {
    throw bindingError(
      error?.code ?? 'MODEL_INCOMPATIBLE',
      `Claude Model Adapter compatibility check failed: ${error?.message ?? error}`,
      { providerId: config.providerId, modelId: config.modelId },
    )
  }
  if (!compatibility || compatibility.compatible !== true) {
    throw bindingError(
      'MODEL_INCOMPATIBLE',
      `Bound DSH model ${config.providerId}/${config.modelId} is no longer compatible with the Claude runtime`,
      {
        providerId: config.providerId,
        modelId: config.modelId,
        reasons: Array.isArray(compatibility?.reasons) ? compatibility.reasons.map((item) => item?.code ?? 'CHECK_FAILED') : [],
      },
    )
  }
  const secretValue = await resolveCredential(manager, config)
  const launch = buildSdkLaunch({ manager, runtimeId, config, secretValue, baseEnv, extraEnv })
  return launch
}

/**
 * Create-time preflight. All operations that can fail run before the binding
 * is committed, so an incompatible model or missing credential cannot leave a
 * binding behind.
 */
export async function preflightClaudeModelBinding({
  manager,
  runtimeId,
  driverId,
  sessionId,
  selection,
  baseEnv = process.env,
  extraEnv = {},
}) {
  requireManager(manager)
  if (typeof manager.resolveModelForSession !== 'function') {
    throw bindingError('MODEL_CONFIG_UNAVAILABLE', 'AgentRuntimeManager.resolveModelForSession is unavailable')
  }
  const { config, compatibility } = await resolveCompatibleConfig({ manager, runtimeId, selection })
  // Credential + SDK launch preflight happen before any binding commit.
  const secretValue = await resolveCredential(manager, config)
  buildSdkLaunch({ manager, runtimeId, config, secretValue, baseEnv, extraEnv })

  let resolved
  try {
    resolved = await manager.resolveModelForSession({
      sessionId,
      runtimeId,
      driverId,
      mode: 'create',
      ...(selection === undefined ? {} : { selection }),
      currentConfig: config,
    })
  } catch (error) {
    throw bindingError(
      error?.code ?? 'MODEL_BINDING_COMMIT_FAILED',
      `Claude Model Binding could not be committed: ${error?.message ?? error}`,
      { providerId: config.providerId, modelId: config.modelId },
    )
  }
  if (!isPlainObject(resolved?.binding)) {
    throw bindingError(
      'MODEL_BINDING_COMMIT_FAILED',
      'Claude Model Binding returned no versioned binding snapshot',
      { providerId: config.providerId, modelId: config.modelId },
    )
  }
  return {
    config,
    binding: resolved.binding,
    compatibility,
    source: resolved.source,
    bindingMode: resolved.binding.bindingMode,
  }
}

/**
 * Next-turn switch preflight. All validation/credential/launch work completes
 * before the binding commit; a failure leaves the previous binding untouched.
 */
export async function switchClaudeModelBinding({
  manager,
  runtimeId,
  driverId,
  sessionId,
  selection,
  baseEnv = process.env,
  extraEnv = {},
}) {
  requireManager(manager)
  if (typeof manager.switchSessionModel !== 'function') {
    throw bindingError('MODEL_CONFIG_UNAVAILABLE', 'AgentRuntimeManager.switchSessionModel is unavailable')
  }
  const { config, compatibility } = await resolveCompatibleConfig({ manager, runtimeId, selection })
  const secretValue = await resolveCredential(manager, config)
  const launch = buildSdkLaunch({ manager, runtimeId, config, secretValue, baseEnv, extraEnv })
  let resolved
  try {
    resolved = await manager.switchSessionModel({
      sessionId,
      runtimeId,
      driverId,
      selection,
      currentConfig: config,
      reason: 'session-model-selection',
    })
  } catch (error) {
    throw bindingError(
      error?.code ?? 'MODEL_BINDING_COMMIT_FAILED',
      `Claude Model Binding could not be switched: ${error?.message ?? error}`,
      { providerId: config.providerId, modelId: config.modelId },
    )
  }
  if (!isPlainObject(resolved?.binding)) {
    throw bindingError(
      'MODEL_BINDING_COMMIT_FAILED',
      'Claude Model Binding switch returned no versioned binding snapshot',
      { providerId: config.providerId, modelId: config.modelId },
    )
  }
  return {
    config,
    binding: resolved.binding,
    switched: resolved.switched === true,
    compatibility,
    launch,
  }
}
