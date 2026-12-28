/**
 * Driver-specific Model Adapters.
 *
 * An adapter translates one read-only ResolvedModelConfig into a launch
 * configuration a Runtime can consume. Adapters never read or persist DSH
 * secrets themselves: the Launcher injects the secret value into the child
 * environment (never argv/files/logs) at process start.
 *
 * Implementation status:
 *   - claude-code: CLI env/flag mapping implemented; endpoint protocol check is
 *     conservative and requires an Anthropic-compatible endpoint.
 *   - opencode: config generation implemented from OpenCode's documented
 *     custom-provider JSON shape; CLI/env naming still requires a real-CLI
 *     spike because OpenCode is not installed on this machine.
 *   - pi: fail-closed. The Pi model interface has not been verified; the
 *     adapter reports MODEL_ADAPTER_UNVERIFIED and blocks launch.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RuntimeManagementError } from './errors.mjs'

const PARAM_KEYS = Object.freeze(['temperature', 'topP', 'maxTokens', 'contextWindow', 'reasoningEffort'])
const STANDARD_ENV_VAR = 'DSH_RUNTIME_MODEL_KEY'
/** Fallback reasoning efforts verified against OpenCode 2.6.7 variants (O6 spike). */
export const OPENCODE_REASONING_VARIANTS = Object.freeze(['low', 'high', 'max'])

function fail(code, message, details) {
  throw new RuntimeManagementError(code, message, { details })
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeProviderKey(providerId) {
  const cleaned = String(providerId).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return `dsh-${cleaned.length === 0 ? 'provider' : cleaned}`
}

function safeModelId(modelId) {
  return typeof modelId === 'string' && modelId.length > 0 && !/[\s\0-\x1f"\\]/.test(modelId)
}

function parseEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length === 0) return undefined
  try {
    const url = new URL(endpoint)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url
  } catch {
    return undefined
  }
}

function checkBase(adapter, config, options = {}) {
  const checks = []
  const reasons = []
  const add = (id, ok, message) => {
    checks.push({ id, ok: Boolean(ok), ...(message === undefined ? {} : { message }) })
    if (!ok) reasons.push({ code: `CHECK_${id.toUpperCase()}`, message: message ?? `check ${id} failed` })
    return Boolean(ok)
  }
  const providerId = config?.providerId
  const modelId = config?.modelId
  const endpoint = config?.endpoint
  const secretRef = config?.credentials?.secretRef
  const credentialConfigured = config?.credentials?.configured === true || options.credentialConfigured === true

  const providerSupported = Array.isArray(adapter.supportedProviders) && adapter.supportedProviders.includes(providerId)
  const providerOk = providerSupported || (adapter.acceptsCustomProviders === true && typeof providerId === 'string' && providerId.length > 0)
  add('provider', providerOk, providerOk ? undefined : `provider "${String(providerId)}" is not supported by adapter "${adapter.id}"`)

  let endpointOk = false
  let endpointMessage
  if (typeof adapter.checkEndpoint === 'function') {
    const result = adapter.checkEndpoint(endpoint, config)
    endpointOk = result?.ok === true
    endpointMessage = result?.message
  } else {
    endpointOk = parseEndpoint(endpoint) !== undefined
    endpointMessage = endpointOk ? undefined : 'a valid http(s) endpoint is required'
  }
  add('endpoint', endpointOk, endpointOk ? undefined : endpointMessage)

  add('modelId', safeModelId(modelId), safeModelId(modelId) ? undefined : 'model id is missing or contains unsupported characters')

  const credentialOk = adapter.requiresCredential === false
    || (typeof secretRef === 'string' && secretRef.length > 0 && credentialConfigured)
  add(
    'credential',
    credentialOk,
    credentialOk ? undefined : 'DSH credential reference is missing or not configured; external Runtime cannot be launched',
  )

  add('toolCalls', adapter.capabilities?.toolCalls === true, adapter.capabilities?.toolCalls === true ? undefined : 'Runtime adapter does not declare tool-call support')
  add('streaming', adapter.capabilities?.streaming === true, adapter.capabilities?.streaming === true ? undefined : 'Runtime adapter does not declare streaming support')

  if (adapter.minContextWindow !== undefined) {
    const contextWindow = config?.parameters?.contextWindow
    if (adapter.minContextWindow > 0) {
      const ok = Number.isFinite(contextWindow) && contextWindow >= adapter.minContextWindow
      add('contextWindow', ok, ok ? undefined : `model contextWindow ${String(contextWindow)} is below adapter minimum ${adapter.minContextWindow}`)
    } else if (contextWindow !== undefined) {
      const ok = Number.isFinite(contextWindow) && contextWindow >= adapter.minContextWindow
      add('contextWindow', ok, ok ? undefined : `model contextWindow ${String(contextWindow)} is below adapter minimum ${adapter.minContextWindow}`)
    }
  }

  const unsupported = []
  const invalid = []
  for (const key of PARAM_KEYS) {
    const value = config?.parameters?.[key]
    if (value === undefined) continue
    const support = adapter.parameters?.[key]?.support ?? 'unsupported'
    if (support === 'unsupported') unsupported.push(key)
    if (key === 'maxTokens' && (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)) {
      invalid.push(key)
    }
  }
  if (unsupported.length > 0) {
    add('parameters', false, `unsupported model parameters: ${unsupported.join(', ')}`)
  } else if (invalid.length > 0) {
    add('parameters', false, `invalid model parameters: ${invalid.join(', ')} (maxTokens must be a positive safe integer)`)
  } else {
    add('parameters', true)
  }
  let verified = adapter.verified !== false
  let unverifiedReason = adapter.unverifiedReason
  if (verified && Array.isArray(adapter.testedVersions) && adapter.testedVersions.length > 0) {
    const version = options.runtimeVersion
    if (typeof version !== 'string' || !adapter.testedVersions.includes(version)) {
      verified = false
      unverifiedReason = typeof version === 'string' && version.length > 0
        ? `${adapter.displayName ?? adapter.id} ${version} is not in verified versions (${adapter.testedVersions.join(', ')})`
        : `${adapter.displayName ?? adapter.id} runtime version has not been checked (verified: ${adapter.testedVersions.join(', ')})`
    }
  }
  if (!verified && unverifiedReason === undefined) {
    unverifiedReason = `adapter "${adapter.id}" has not been verified against a real Runtime`
  }
  return {
    adapterId: adapter.id,
    runtimeId: adapter.runtimeId,
    adapterVerified: verified,
    ...(verified ? {} : { unverifiedReason }),
    compatible: reasons.length === 0,
    checks,
    reasons,
    unsupportedParameters: unsupported,
  }
}

function summarizeParameters(adapter, config) {
  const applied = []
  const unsupported = []
  for (const key of PARAM_KEYS) {
    const value = config?.parameters?.[key]
    if (value === undefined) continue
    const support = adapter.parameters?.[key]?.support ?? 'unsupported'
    if (support === 'unsupported') unsupported.push(key)
    else applied.push({ name: key, support, target: adapter.parameters[key].target })
  }
  return { applied, unsupported }
}

/* ------------------------------------------------------------------ */
/* Claude Code adapter                                                 */
/* ------------------------------------------------------------------ */

export function anthropicEndpointTrustFile(env = process.env) {
  const home = typeof env?.DSH_HOME === 'string' && env.DSH_HOME.length > 0
    ? env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  return path.join(home, 'agent-runtime-dock', 'anthropic-endpoints.txt')
}

function normalizeTrustedEndpoint(value) {
  if (typeof value !== 'string') return undefined
  const cleaned = value.trim()
  if (cleaned.length === 0) return undefined
  const url = parseEndpoint(cleaned)
  return url === undefined ? undefined : url.origin.toLowerCase()
}

/**
 * Explicit opt-in origins for Anthropic Messages-compatible gateways whose
 * URL does not contain an Anthropic-looking path (e.g. LiteLLM / OneAPI /
 * new-api dual-protocol deployments). Read fresh on every check so operators
 * can add a gateway without restarting DSH.
 */
export function trustedAnthropicOrigins(env = process.env) {
  const origins = new Set()
  try {
    const file = anthropicEndpointTrustFile(env)
    if (fs.existsSync(file)) {
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const cleaned = line.replace(/#.*$/, '').trim()
        const origin = normalizeTrustedEndpoint(cleaned)
        if (origin !== undefined) origins.add(origin)
      }
    }
  } catch { /* unreadable trust file must not break compatibility checks */ }
  const envValue = env?.DSH_ANTHROPIC_COMPATIBLE_ENDPOINTS
  if (typeof envValue === 'string' && envValue.length > 0) {
    for (const item of envValue.split(/[,;\s]+/)) {
      const origin = normalizeTrustedEndpoint(item)
      if (origin !== undefined) origins.add(origin)
    }
  }
  return origins
}

function isTransientEndpointTrusted(endpoint, env = process.env) {
  const url = parseEndpoint(endpoint)
  if (url === undefined) return false
  const origin = url.origin.toLowerCase()
  return trustedAnthropicOrigins(env).has(origin)
}

function claudeEndpointCheck(endpoint, config) {
  const url = parseEndpoint(endpoint)
  if (url === undefined) return { ok: false, message: 'Claude Code adapter requires an http(s) Anthropic-compatible endpoint' }
  const host = url.hostname.toLowerCase()
  const pathname = url.pathname.replace(/\/+$/, '')
  if (host === 'api.anthropic.com') return { ok: true }
  if (pathname.endsWith('/anthropic') || pathname.endsWith('/v1/messages') || pathname.includes('/anthropic/')) return { ok: true }
  if (config?.metadata?.protocol === 'anthropic-messages') return { ok: true }
  if (isTransientEndpointTrusted(endpoint)) return { ok: true }
  return {
    ok: false,
    message: `Claude Code speaks the Anthropic Messages protocol; endpoint "${endpoint}" does not look Anthropic-compatible (expected /anthropic or api.anthropic.com). For an explicitly trusted dual-protocol gateway, add its origin to ${anthropicEndpointTrustFile()}, set DSH_ANTHROPIC_COMPATIBLE_ENDPOINTS, or declare metadata.protocol="anthropic-messages"`,
  }
}

/**
 * OpenCode Go's Anthropic Messages gateway. Go's documented Claude Code setup
 * points Claude at this base URL and lets Console translate models whose
 * native route is Chat Completions or Google ("use any paid or Go model").
 * A DSH `opencode-go/*` selection keeps its provider, model id, credential
 * reference and parameters; only the wire route Claude Code speaks changes.
 */
export const CLAUDE_OPENCODE_GO_ANTHROPIC_ENDPOINT = 'https://opencode.ai/inference/go/anthropic'

/** Resolve Claude's effective OpenCode Go route from a DSH-resolved config, or undefined when it is not one. */
function claudeOpenCodeGoEndpoint(config) {
  if (!isPlainObject(config) || config.providerId !== 'opencode-go') return undefined
  const url = parseEndpoint(config.endpoint)
  if (url === undefined || url.hostname.toLowerCase() !== 'opencode.ai') return undefined
  if (!url.pathname.startsWith('/inference/go/')) return undefined
  return CLAUDE_OPENCODE_GO_ANTHROPIC_ENDPOINT
}

/**
 * Driver-specific route view for Claude Code. Other providers keep their DSH
 * endpoint untouched and stay subject to the strict Anthropic endpoint check.
 */
function claudeEffectiveConfig(config) {
  const endpoint = claudeOpenCodeGoEndpoint(config)
  if (endpoint === undefined) return config
  const current = typeof config.endpoint === 'string' ? config.endpoint.replace(/\/+$/, '') : ''
  const protocol = config.metadata?.protocol
  return {
    ...config,
    endpoint,
    metadata: {
      ...(config.metadata ?? {}),
      protocol: 'anthropic-messages',
      ...(protocol !== undefined && protocol !== 'anthropic-messages' ? { nativeProtocol: protocol } : {}),
      ...(current === endpoint ? {} : { routeTranslation: 'opencode-go-anthropic-gateway' }),
    },
  }
}

/** Whether a Claude launch is routed through OpenCode Go's Anthropic gateway. */
function isClaudeOpenCodeGoGateway(config) {
  return config?.providerId === 'opencode-go'
    && typeof config.endpoint === 'string'
    && config.endpoint.replace(/\/+$/, '') === CLAUDE_OPENCODE_GO_ANTHROPIC_ENDPOINT
}

function buildClaudeModelEnv(config, options = {}) {
  const gateway = isClaudeOpenCodeGoGateway(config)
  return {
    ANTHROPIC_BASE_URL: config.endpoint,
    ...(options.secretValue === undefined ? {} : gateway
      // OpenCode's Claude Code guide asks for ANTHROPIC_AUTH_TOKEN (a bearer
      // token), not ANTHROPIC_API_KEY. DeepSeek/Anthropic keep both as before.
      ? { ANTHROPIC_AUTH_TOKEN: options.secretValue }
      : { ANTHROPIC_AUTH_TOKEN: options.secretValue, ANTHROPIC_API_KEY: options.secretValue }),
    ...(gateway ? {
      // Claude Code's alias lookups (background/haiku tasks, /model aliases)
      // must also resolve to a Go model instead of an Anthropic model id.
      ANTHROPIC_MODEL: config.modelId,
      ANTHROPIC_DEFAULT_OPUS_MODEL: config.modelId,
      ANTHROPIC_DEFAULT_SONNET_MODEL: config.modelId,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: config.modelId,
    } : {}),
    ...(config.parameters?.maxTokens === undefined ? {} : { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(config.parameters.maxTokens) }),
  }
}

const CLAUDE_SDK_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])

function claudeSdkReasoningOptions(effort) {
  if (effort === undefined) return {}
  if (effort === 'off') return { thinking: { type: 'disabled' } }
  if (CLAUDE_SDK_EFFORTS.includes(effort)) return { effort }
  return undefined
}

function claudeReasoningCompatibility(config, base) {
  const effort = config?.parameters?.reasoningEffort
  if (effort === undefined) return base
  if (claudeSdkReasoningOptions(effort) !== undefined) return base
  const message = `unsupported Claude reasoningEffort "${String(effort)}"; supported values: off, ${CLAUDE_SDK_EFFORTS.join(', ')}`
  return {
    ...base,
    compatible: false,
    checks: [...base.checks, { id: 'reasoningEffort', ok: false, message }],
    reasons: [...base.reasons, { code: 'CHECK_REASONING_EFFORT', message }],
  }
}

export const claudeModelAdapter = {
  id: 'claude',
  runtimeId: 'claude-code',
  displayName: 'Claude Code',
  verified: true,
  runtimeModes: ['sdk', 'cli'],
  supportedProviders: ['anthropic', 'deepseek-official'],
  acceptsCustomProviders: true,
  requiresEndpoint: true,
  requiresCredential: true,
  requiresTempDir: false,
  capabilities: { toolCalls: true, streaming: true },
  minContextWindow: 0,
  checkEndpoint: claudeEndpointCheck,
  parameters: {
    temperature: { support: 'unsupported' },
    topP: { support: 'unsupported' },
    maxTokens: { support: 'mapped', target: 'env:CLAUDE_CODE_MAX_OUTPUT_TOKENS' },
    contextWindow: { support: 'metadata', target: 'model metadata' },
    reasoningEffort: { support: 'mapped', target: 'sdk:effort|thinking.disabled' },
  },
  credentialInjection: {
    mode: 'env',
    env: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'],
    note: 'Child-only environment variables; no secret is placed in argv, temp files or logs.',
  },
  checkCompatibility(config, options) {
    const effective = claudeEffectiveConfig(config)
    return claudeReasoningCompatibility(effective, checkBase(claudeModelAdapter, effective, options))
  },
  buildLaunchConfig(config, options = {}) {
    const effective = claudeEffectiveConfig(config)
    const compatibility = claudeModelAdapter.checkCompatibility(effective, options)
    if (!compatibility.compatible) fail('MODEL_INCOMPATIBLE', 'Claude Code adapter is not compatible with this model config', { compatibility })
    const env = buildClaudeModelEnv(effective, options)
    const effort = effective.parameters?.reasoningEffort
    const args = ['--model', effective.modelId]
    if (effort === 'off') args.push('--thinking=disabled')
    else if (CLAUDE_SDK_EFFORTS.includes(effort)) args.push('--effort', effort)
    const params = summarizeParameters(claudeModelAdapter, effective)
    return {
      args,
      env,
      files: [],
      cleanupPaths: [],
      appliedParameters: params.applied,
      unsupportedParameters: params.unsupported,
      warnings: [],
      compatibility,
    }
  },
  /**
   * Explicit SDK mapping for the Claude Agent SDK `query({ options })` path.
   * The SDK receives the model id in `options.model` (never duplicated in
   * argv); credentials/endpoint/maxTokens are child-process env values only.
   */
  buildSdkConfig(config, options = {}) {
    const effective = claudeEffectiveConfig(config)
    const compatibility = claudeModelAdapter.checkCompatibility(effective, options)
    if (!compatibility.compatible) fail('MODEL_INCOMPATIBLE', 'Claude Code adapter is not compatible with this model config', { compatibility })
    const env = buildClaudeModelEnv(effective, options)
    const reasoning = claudeSdkReasoningOptions(effective.parameters?.reasoningEffort)
    const params = summarizeParameters(claudeModelAdapter, effective)
    return {
      model: effective.modelId,
      env,
      ...(reasoning?.effort === undefined ? {} : { effort: reasoning.effort }),
      ...(reasoning?.thinking === undefined ? {} : { thinking: reasoning.thinking }),
      appliedParameters: params.applied,
      unsupportedParameters: params.unsupported,
      warnings: [],
      compatibility,
    }
  },
  describe() {
    return {
      id: 'claude', runtimeId: 'claude-code', displayName: 'Claude Code', verified: true,
      runtimeModes: ['sdk', 'cli'], supportedProviders: [...this.supportedProviders], acceptsCustomProviders: true,
      requiresEndpoint: true, requiresCredential: true, credentialInjection: { ...this.credentialInjection },
      parameters: JSON.parse(JSON.stringify(this.parameters)), capabilities: { ...this.capabilities },
      endpointRule: 'Anthropic Messages-compatible endpoint (/anthropic, /v1/messages, api.anthropic.com, metadata.protocol=anthropic-messages, or explicit trust via anthropic-endpoints.txt / DSH_ANTHROPIC_COMPATIBLE_ENDPOINTS); opencode-go routes via its documented Anthropic gateway',
    }
  },
}

/* ------------------------------------------------------------------ */
/* OpenCode adapter                                                    */
/* ------------------------------------------------------------------ */

function opencodeProtocolPackage(endpoint, protocol) {
  if (protocol === 'anthropic-messages') return '@opencode/ai/providers/anthropic-compatible'
  if (protocol === 'openai-completions') return '@opencode/ai/providers/openai-compatible'
  const url = parseEndpoint(endpoint)
  if (url === undefined) return undefined
  const pathname = url.pathname.toLowerCase()
  if (pathname.includes('anthropic')) return '@opencode/ai/providers/anthropic-compatible'
  return '@opencode/ai/providers/openai-compatible'
}

function opencodeAllowedEfforts(config) {
  const declared = config?.metadata?.reasoningEfforts
  if (Array.isArray(declared) && declared.length > 0) {
    // The DSH model catalog is authoritative for the effort values a model
    // supports (opencode-go/deepseek-v4.1-flash declares low/medium/high). The
    // variant mapping is pass-through for both provider protocols, so accept
    // every declared value except the non-effort `off`. The O6 allowlist
    // remains the fallback when DSH provides no metadata.
    const allowed = []
    for (const effort of declared) {
      if (typeof effort !== 'string' || effort.length === 0 || effort === 'off' || allowed.includes(effort)) continue
      allowed.push(effort)
    }
    if (allowed.length > 0) return allowed
  }
  return [...OPENCODE_REASONING_VARIANTS]
}

function opencodeReasoningCompatibility(config, base) {
  const effort = config?.parameters?.reasoningEffort
  if (effort === undefined) return base
  const allowed = opencodeAllowedEfforts(config)
  if (allowed.includes(effort)) return base
  const message = `unsupported OpenCode reasoningEffort "${String(effort)}"; supported values: ${allowed.length > 0 ? allowed.join(', ') : '(none)'}`
  return {
    ...base,
    compatible: false,
    checks: [...base.checks, { id: 'reasoningEffort', ok: false, message }],
    reasons: [...base.reasons, { code: 'CHECK_REASONING_EFFORT', message }],
  }
}

/** Shared OpenCode provider model entry (O6 variants + limit) for the bound and catalog models. */
function openCodeModelEntry({ modelId, metadata, parameters, variants }) {
  return {
    name: metadata?.modelName ?? modelId,
    ...(variants.length === 0 ? {} : { variants }),
    ...(parameters?.contextWindow === undefined && parameters?.maxTokens === undefined ? {} : {
      limit: {
        ...(parameters?.contextWindow === undefined ? {} : { context: parameters.contextWindow }),
        ...(parameters?.maxTokens === undefined ? {} : { output: parameters.maxTokens }),
      },
    }),
  }
}

/**
 * Optional multi-model catalog (O5). Only entries that explicitly belong to the
 * same provider route (provider/endpoint/secretRef/provider package) may join
 * the generated host config; missing fields are accepted because the caller
 * selected them for this provider. Model entries carry only name/limit/variants
 * and never introduce another credential source. Default (no catalog) is a no-op.
 */
function openCodeCatalogModels(config, { providerKey, packageName, modelCatalog }) {
  if (!Array.isArray(modelCatalog) || modelCatalog.length === 0) return []
  const secretRef = config.credentials?.secretRef
  const seen = new Set([config.modelId])
  const entries = []
  for (const item of modelCatalog) {
    if (!isPlainObject(item)) continue
    const modelId = item.modelId ?? item.id
    if (!safeModelId(modelId) || seen.has(modelId)) continue
    if (item.providerId !== undefined && item.providerId !== config.providerId) continue
    if (item.providerKey !== undefined && item.providerKey !== providerKey) continue
    if (item.endpoint !== undefined && item.endpoint !== config.endpoint) continue
    if (item.secretRef !== undefined && item.secretRef !== secretRef) continue
    if (item.package !== undefined && item.package !== packageName) continue
    seen.add(modelId)
    entries.push({
      modelId,
      metadata: { modelName: isPlainObject(item.metadata) ? (item.metadata.modelName ?? item.metadata.name) : undefined },
      parameters: isPlainObject(item.parameters) ? item.parameters : {},
    })
  }
  return entries
}

export const openCodeModelAdapter = {
  id: 'opencode',
  runtimeId: 'opencode',
  displayName: 'OpenCode',
  // Verified against OpenCode v2.6.7 during M3-A (real DeepSeek request,
  // streaming JSON events, local Anthropic mock endpoint, isolated config env).
  // Version-gated: any other OpenCode version remains fail-closed until
  // explicitly tested and added to testedVersions.
  verified: true,
  testedVersions: ['2.6.7'],
  runtimeModes: ['cli', 'server'],
  supportedProviders: ['deepseek-official', 'openai', 'anthropic', 'opencode', 'opencode-go'],
  acceptsCustomProviders: true,
  requiresEndpoint: true,
  requiresCredential: true,
  requiresTempDir: true,
  capabilities: { toolCalls: true, streaming: true },
  minContextWindow: 0,
  checkEndpoint(endpoint) {
    const url = parseEndpoint(endpoint)
    if (url === undefined) return { ok: false, message: 'OpenCode adapter requires a valid http(s) endpoint for an isolated provider config' }
    return { ok: true }
  },
  parameters: {
    temperature: { support: 'unsupported' },
    topP: { support: 'unsupported' },
    maxTokens: { support: 'mapped', target: 'provider model limit.output' },
    contextWindow: { support: 'mapped', target: 'provider model limit.context' },
    reasoningEffort: { support: 'mapped', target: 'model.variants[id].settings.(reasoningEffort|effort)' },
  },
  credentialInjection: {
    mode: 'env+config-ref',
    env: [STANDARD_ENV_VAR],
    note: 'The generated OpenCode config names DSH_RUNTIME_MODEL_KEY; only the child environment carries its value.',
  },
  ensureConfig(config, options = {}) {
    const compatibility = openCodeModelAdapter.checkCompatibility(config, options)
    if (!compatibility.compatible) fail('MODEL_INCOMPATIBLE', 'OpenCode adapter is not compatible with this model config', { compatibility })
    const providerKey = sanitizeProviderKey(config.providerId)
    const packageName = opencodeProtocolPackage(config.endpoint, config.metadata?.protocol)
    const variantSettingsKey = packageName === '@opencode/ai/providers/anthropic-compatible' ? 'effort' : 'reasoningEffort'
    const variants = opencodeAllowedEfforts(config).map((id) => ({ id, settings: { [variantSettingsKey]: id } }))
    const modelEntry = openCodeModelEntry({ modelId: config.modelId, metadata: config.metadata, parameters: config.parameters, variants })
    const models = { [config.modelId]: modelEntry }
    for (const item of openCodeCatalogModels(config, { providerKey, packageName, modelCatalog: options.modelCatalog })) {
      models[item.modelId] = openCodeModelEntry({ modelId: item.modelId, metadata: item.metadata, parameters: item.parameters, variants })
    }
    return {
      $schema: 'https://opencode.ai/config.json',
      model: `${providerKey}/${config.modelId}`,
      providers: {
        [providerKey]: {
          name: `DSH · ${config.metadata?.providerName ?? config.providerId}`,
          env: [STANDARD_ENV_VAR],
          package: packageName,
          settings: { baseURL: config.endpoint },
          models,
        },
      },
    }
  },
  checkCompatibility(config, options) {
    return opencodeReasoningCompatibility(config, checkBase(openCodeModelAdapter, config, options))
  },
  /**
   * In-memory config for the embedded `@opencode/sdk` host. Unlike the child
   * process launch path, the transient credential is delivered through the
   * provider settings object in the in-memory config content; it is never
   * written to a temporary file, argv, log, Link or Model Binding.
   */
  buildSdkConfig(config, options = {}) {
    const compatibility = openCodeModelAdapter.checkCompatibility(config, options)
    if (!compatibility.compatible) fail('MODEL_INCOMPATIBLE', 'OpenCode adapter is not compatible with this model config', { compatibility })
    if (!compatibility.adapterVerified && options.allowUnverified !== true) {
      fail('MODEL_ADAPTER_UNVERIFIED', compatibility.unverifiedReason)
    }
    const generated = openCodeModelAdapter.ensureConfig(config, options)
    const providerKey = Object.keys(generated.providers)[0]
    const provider = generated.providers[providerKey]
    const settings = { ...provider.settings }
    if (typeof options.secretValue === 'string' && options.secretValue.length > 0) settings.apiKey = options.secretValue
    else delete settings.apiKey
    delete provider.env
    provider.settings = settings
    const content = JSON.stringify(generated)
    const safeGenerated = openCodeModelAdapter.ensureConfig(config, options)
    const params = summarizeParameters(openCodeModelAdapter, config)
    // Safe catalog projection of what was actually written to the host config
    // (O5): model ids + variant allowlists only, never the transient apiKey.
    const catalog = Object.entries(safeGenerated.providers[providerKey]?.models ?? {}).map(([modelId, entry]) => ({
      modelId,
      variantIds: Array.isArray(entry?.variants) ? entry.variants.map((variant) => variant.id) : [],
    }))
    return {
      content,
      generatedConfig: safeGenerated,
      modelRef: safeGenerated.model,
      catalog,
      catalogModelIds: catalog.map((item) => item.modelId),
      appliedParameters: params.applied,
      unsupportedParameters: params.unsupported,
      warnings: compatibility.adapterVerified ? [] : [compatibility.unverifiedReason],
      compatibility,
    }
  },
  buildLaunchConfig(config, options = {}) {
    const compatibility = openCodeModelAdapter.checkCompatibility(config, options)
    if (!compatibility.compatible) fail('MODEL_INCOMPATIBLE', 'OpenCode adapter is not compatible with this model config', { compatibility })
    if (!compatibility.adapterVerified && options.allowUnverified !== true) {
      fail('MODEL_ADAPTER_UNVERIFIED', compatibility.unverifiedReason)
    }
    const tempDir = options.tempDir
    if (typeof tempDir !== 'string' || tempDir.length === 0) {
      fail('LAUNCH_FAILED', 'OpenCode adapter requires an isolated temporary directory for its generated config')
    }
    const generated = openCodeModelAdapter.ensureConfig(config, options)
    const content = JSON.stringify(generated, null, 2) + '\n'
    const configPath = path.join(tempDir, 'opencode.json')
    const configDir = path.join(tempDir, 'config')
    const dataDir = path.join(tempDir, 'data')
    const cacheDir = path.join(tempDir, 'cache')
    const stateDir = path.join(tempDir, 'state')
    // Verified against OpenCode 2.6.7 (M3-A):
    //   - OPENCODE_CONFIG (JSON file) and OPENCODE_CONFIG_CONTENT are both read;
    //   - OPENCODE_CONFIG_DIR / XDG_* / OPENCODE_DB isolate config, data, cache,
    //     state and the SQLite database inside the launcher's temp dir;
    //   - models fetch and auto-update are disabled for deterministic launches;
    //   - the secret is only in DSH_RUNTIME_MODEL_KEY, never in config files.
    const env = {
      OPENCODE_CONFIG: configPath,
      OPENCODE_CONFIG_CONTENT: content,
      OPENCODE_CONFIG_DIR: configDir,
      OPENCODE_DB: path.join(dataDir, 'opencode.db'),
      XDG_CONFIG_HOME: configDir,
      XDG_DATA_HOME: dataDir,
      XDG_CACHE_HOME: cacheDir,
      XDG_STATE_HOME: stateDir,
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      ...(options.secretValue === undefined ? {} : { [STANDARD_ENV_VAR]: options.secretValue }),
    }
    const params = summarizeParameters(openCodeModelAdapter, config)
    return {
      args: [],
      env,
      files: [{ path: configPath, content, mode: 0o600 }],
      directories: [configDir, dataDir, cacheDir, stateDir],
      cleanupPaths: [],
      appliedParameters: params.applied,
      unsupportedParameters: params.unsupported,
      warnings: compatibility.adapterVerified ? [] : [compatibility.unverifiedReason],
      compatibility,
      generatedConfig: generated,
    }
  },
  describe() {
    return {
      id: 'opencode', runtimeId: 'opencode', displayName: 'OpenCode', verified: true,
      testedVersions: [...this.testedVersions],
      runtimeModes: ['cli', 'server'], supportedProviders: [...this.supportedProviders], acceptsCustomProviders: true,
      requiresEndpoint: true, requiresCredential: true, credentialInjection: { ...this.credentialInjection },
      parameters: JSON.parse(JSON.stringify(this.parameters)), capabilities: { ...this.capabilities },
      endpointRule: 'any http(s) endpoint; Anthropic Messages protocol (/anthropic path or catalog protocol) selects anthropic-compatible, otherwise openai-compatible',
    }
  },
}

/* ------------------------------------------------------------------ */
/* Pi adapter (fail-closed until verified)                             */
/* ------------------------------------------------------------------ */

export const piModelAdapter = {
  id: 'pi',
  runtimeId: 'pi',
  displayName: 'Pi',
  verified: false,
  unverifiedReason: 'Pi model/provider interface has not been verified; Pi adapter is fail-closed',
  runtimeModes: ['cli', 'sdk'],
  supportedProviders: [],
  acceptsCustomProviders: false,
  requiresEndpoint: true,
  requiresCredential: true,
  requiresTempDir: false,
  capabilities: { toolCalls: true, streaming: true },
  minContextWindow: 0,
  parameters: {
    temperature: { support: 'unsupported' },
    topP: { support: 'unsupported' },
    maxTokens: { support: 'unsupported' },
    contextWindow: { support: 'unsupported' },
    reasoningEffort: { support: 'unsupported' },
  },
  credentialInjection: { mode: 'unknown', env: [], note: 'unverified; fail-closed' },
  checkCompatibility(config, options) {
    return checkBase(piModelAdapter, config, options)
  },
  buildLaunchConfig(config, options) {
    const compatibility = piModelAdapter.checkCompatibility(config, options)
    fail('MODEL_ADAPTER_UNVERIFIED', piModelAdapter.unverifiedReason, { compatibility })
  },
  describe() {
    return {
      id: 'pi', runtimeId: 'pi', displayName: 'Pi', verified: false, unverifiedReason: this.unverifiedReason,
      runtimeModes: ['cli', 'sdk'], supportedProviders: [], requiresEndpoint: true, requiresCredential: true,
      credentialInjection: { ...this.credentialInjection }, parameters: JSON.parse(JSON.stringify(this.parameters)),
      capabilities: { ...this.capabilities },
    }
  },
}

export const BUILTIN_MODEL_ADAPTERS = Object.freeze([claudeModelAdapter, openCodeModelAdapter, piModelAdapter])

export class ModelAdapterRegistry {
  constructor(adapters = BUILTIN_MODEL_ADAPTERS) {
    this.adapters = new Map()
    for (const adapter of adapters) this.register(adapter)
  }

  register(adapter) {
    if (!isPlainObject(adapter) && typeof adapter !== 'object') fail('RUNTIME_INVALID', 'model adapter must be an object')
    if (typeof adapter.id !== 'string' || adapter.id.length === 0) fail('RUNTIME_INVALID', 'model adapter needs an id')
    if (this.adapters.has(adapter.id)) fail('RUNTIME_INVALID', `model adapter "${adapter.id}" is already registered`)
    this.adapters.set(adapter.id, adapter)
  }

  get(idOrRuntimeId) {
    const direct = this.adapters.get(idOrRuntimeId)
    if (direct !== undefined) return direct
    for (const adapter of this.adapters.values()) {
      if (adapter.runtimeId === idOrRuntimeId) return adapter
    }
    return undefined
  }

  require(idOrRuntimeId) {
    const adapter = this.get(idOrRuntimeId)
    if (adapter === undefined) fail('MODEL_INCOMPATIBLE', `no model adapter is registered for "${String(idOrRuntimeId)}"`)
    return adapter
  }

  checkCompatibility(idOrRuntimeId, config, options = {}) {
    const adapter = this.get(idOrRuntimeId)
    if (adapter === undefined) {
      return {
        adapterId: undefined,
        runtimeId: idOrRuntimeId,
        adapterVerified: false,
        compatible: false,
        checks: [],
        reasons: [{ code: 'MODEL_ADAPTER_UNKNOWN', message: `no model adapter is registered for "${String(idOrRuntimeId)}"` }],
        unsupportedParameters: [],
      }
    }
    return adapter.checkCompatibility(config, options)
  }

  buildLaunchConfig(idOrRuntimeId, config, options = {}) {
    const adapter = this.require(idOrRuntimeId)
    return adapter.buildLaunchConfig(config, options)
  }

  buildSdkConfig(idOrRuntimeId, config, options = {}) {
    const adapter = this.require(idOrRuntimeId)
    if (typeof adapter.buildSdkConfig !== 'function') {
      fail('MODEL_INCOMPATIBLE', `model adapter "${adapter.id}" does not provide an SDK config mapping`)
    }
    return adapter.buildSdkConfig(config, options)
  }

  describe() {
    return [...this.adapters.values()].map((adapter) => adapter.describe())
  }
}
