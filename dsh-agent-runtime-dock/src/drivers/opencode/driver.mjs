/**
 * OpenCode Driver: one embedded `@opencode/sdk` host per DSH Session.
 *
 * All model configuration comes from the DSH Session Model Binding →
 * Model Resolver → OpenCode Model Adapter chain. The embedded host runs the
 * OpenCode server router in-process (no child process, HTTP listener or SSE
 * socket); the Driver never chooses a model, never reads DSH credentials
 * outside the transient SDK config and never lets the official DSH AgentLoop
 * execute a second model request.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { redactText } from '../../management/runtime-launcher.mjs'
import { createExternalAgentHandle } from '../../runtime/external-agent-facade.mjs'
import { DriverResumeFailedError } from '../../errors.mjs'
import { StandardAgentDriver, StandardDriverRuntime } from '../standard-driver.mjs'
import { openCodeManifest, OPENCODE_DRIVER_ID, OPENCODE_RUNTIME_ID, OPENCODE_TESTED_VERSIONS } from './capabilities.mjs'
import { openCodeError } from './errors.mjs'
import { OPENCODE_SDK_VERSION, OpenCodeSdkClient, OpenCodeSdkEventStream, loadOpenCodeSdk } from './sdk-client.mjs'
import {
  OpenCodeModelSelectionController,
  initialOpenCodeModelSelection,
  normalizeOpenCodeSelection,
  openCodeSelectionMatchesBinding,
  summarizeOpenCodeModelBinding,
} from './model-selection.mjs'
import {
  commitModelSwitch,
  modelConfigFingerprint,
  previewModelSwitch,
  resolveModelSwitchCredential,
} from '../../management/model-switch.mjs'
import { DshEventProjection, OpenCodeEventAdapter } from './event-adapter.mjs'
import { OpenCodeApprovalBridge } from './approval-bridge.mjs'
import { HostToolBridge } from './host-tool-bridge.mjs'
import { OpenCodeQuestionBridge } from './question-bridge.mjs'
import { OpenCodeInputStaging, convertCanonicalInputToOpenCode } from './input-adapter.mjs'
import { buildDriverLink, sessionLinkFromEvents } from '../../link.mjs'
import { SessionLinkStore } from '../../link-store.mjs'

// 0 disables the overall turn timeout; explicit positive values still bound a turn.
const EXECUTION_TIMEOUT_MS = 0
const TURN_COMPLETING_NATIVE_EVENTS = new Set(['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'])
// A session start may reuse a full runtime detection this soon after any
// detection (auto-detect, settings refresh, startup prewarm). The manager
// revalidates the runtime config and the executable's mtime/size before reuse.
const RUNTIME_DETECTION_REUSE_MS = 5 * 60_000

function openCodeDetectedVersion(detected) {
  const cliVersion = detected?.cli?.installed === true && typeof detected?.version === 'string' && detected.version.length > 0
    ? detected.version
    : undefined
  return {
    version: cliVersion ?? OPENCODE_SDK_VERSION,
    allowMissingCli: cliVersion === undefined,
  }
}

function copyStateDir(from, to) {
  if (typeof from !== 'string' || typeof to !== 'string' || !fs.existsSync(from)) return false
  fs.mkdirSync(path.dirname(to), { recursive: true })
  const tmp = to + '.tmp-' + process.pid
  fs.rmSync(tmp, { recursive: true, force: true })
  fs.cpSync(from, tmp, { recursive: true })
  fs.rmSync(to, { recursive: true, force: true })
  fs.renameSync(tmp, to)
  return true
}

function toUserMessage(input) {
  if (input !== null && typeof input === 'object' && input.role === 'user' && Array.isArray(input.content)) return input
  return createUserMessage({ content: [{ type: 'text', text: String(input?.text ?? '') }], source: { kind: 'user' } })
}

/** Wrap a shared MODEL_* switch failure in the stable OpenCode binding error. */
function openCodeModelBindingError(error, message) {
  if (error?.code === 'OPENCODE_MODEL_BINDING_FAILED') return error
  const causeCode = typeof error?.code === 'string' && error.code.length > 0
    ? error.code
    : (typeof error?.details?.causeCode === 'string' ? error.details.causeCode : 'MODEL_BINDING_COMMIT_FAILED')
  return openCodeError(
    'OPENCODE_MODEL_BINDING_FAILED',
    redactText(`${message}: ${error?.message ?? error}`, []),
    {
      cause: error,
      details: { ...(error?.details !== null && typeof error?.details === 'object' ? error.details : {}), causeCode },
    },
  )
}

/** Build the native OpenCode model ref; reasoningEffort maps to the model variant (O6). */
function openCodeNativeModelFromConfig({ sdkConfig, spec, selection, config }) {
  const modelRef = String(sdkConfig?.modelRef ?? spec?.generatedConfig?.model ?? '').split('/')
  if (modelRef.length !== 2) return undefined
  const effort = selection?.reasoningEffort ?? config?.parameters?.reasoningEffort ?? config?.metadata?.reasoningEffort
  return {
    providerID: modelRef[0],
    id: modelRef[1],
    ...(typeof effort === 'string' && effort.length > 0 ? { variant: effort } : {}),
  }
}

/** Whether a persisted native session already names the desired provider/model/variant. */
function sameNativeModel(current, desired) {
  if (current === null || typeof current !== 'object') return false
  if (current.providerID !== desired.providerID || current.id !== desired.id) return false
  const currentVariant = typeof current.variant === 'string' && current.variant.length > 0 ? current.variant : undefined
  if (desired.variant === undefined) return currentVariant === undefined || currentVariant === 'default'
  return currentVariant === desired.variant
}

/** Whether two live binding model snapshots describe the same effective config. */
function sameOpenCodeModelConfig(left, right) {
  if (left === undefined || left === null) return right === undefined || right === null
  if (right === undefined || right === null) return false
  return modelConfigFingerprint(left) === modelConfigFingerprint(right)
    && (left.credentials?.secretRef ?? null) === (right.credentials?.secretRef ?? null)
}

/* ------------------------------------------------------------------ */
/* O5 host model catalog + reuse helpers (never persisted)              */
/* ------------------------------------------------------------------ */

const OPENCODE_CATALOG_LIST_TIMEOUT_MS = 1500
const OPENCODE_CATALOG_MAX_MODELS = 64
const OPENCODE_MODEL_ID_UNSAFE = /[\s\0-\x1f"\\]/

function withCatalogTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    timer.unref?.()
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** Best-effort DSH model list for one provider. Missing/broken services yield an empty catalog. */
async function listOpenCodeProviderModelIds(manager, providerId) {
  try {
    const source = manager?.resolver?.source
    if (source === null || source === undefined) return []
    let service
    if (typeof source.listModels === 'function') {
      service = source
    } else {
      const ctx = source.ctx
      const llm = ctx !== null && ctx !== undefined
        ? (typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm)
        : undefined
      if (llm !== null && llm !== undefined && typeof llm.listModels === 'function') service = llm
      else if (typeof source._get === 'function') {
        const fallback = source._get('llm')
        if (fallback !== null && fallback !== undefined && typeof fallback.listModels === 'function') service = fallback
      }
    }
    if (service === undefined) return []
    const listed = await withCatalogTimeout(service.listModels(providerId), OPENCODE_CATALOG_LIST_TIMEOUT_MS)
    if (!Array.isArray(listed)) return []
    const ids = []
    for (const item of listed) {
      const id = typeof item === 'string' ? item : (item?.id ?? item?.modelId)
      const provider = typeof item === 'object' && item !== null ? item.provider : undefined
      if (typeof id !== 'string' || id.length === 0) continue
      if (provider !== undefined && provider !== providerId) continue
      if (ids.includes(id)) continue
      ids.push(id)
    }
    return ids
  } catch {
    return []
  }
}

/** A catalog model may join the host only when endpoint, secretRef and wire protocol match. */
function openCodeSameProviderRoute(current, candidate) {
  if (current === null || typeof current !== 'object') return false
  if (candidate === null || typeof candidate !== 'object') return false
  if (candidate.providerId !== current.providerId) return false
  if (typeof current.endpoint !== 'string' || current.endpoint.length === 0) return false
  if (candidate.endpoint !== current.endpoint) return false
  if (typeof current.credentials?.secretRef !== 'string' || current.credentials.secretRef.length === 0) return false
  if (candidate.credentials?.secretRef !== current.credentials.secretRef) return false
  return (candidate.metadata?.protocol ?? null) === (current.metadata?.protocol ?? null)
}

/**
 * Build the optional O5 model catalog for the current provider from DSH's
 * `llm.listModels()` (best-effort, bounded). Each entry is resolved through the
 * normal DSH resolver so its own limit metadata is written; entries that do not
 * share the provider route are dropped and fall back to the rebuild path.
 */
async function resolveOpenCodeHostModelCatalog(manager, currentConfig) {
  try {
    if (currentConfig === null || typeof currentConfig !== 'object') return []
    const providerId = currentConfig.providerId
    const currentModelId = currentConfig.modelId
    if (typeof providerId !== 'string' || typeof currentModelId !== 'string') return []
    const listed = await listOpenCodeProviderModelIds(manager, providerId)
    const resolveCurrent = manager?.resolver?.resolveCurrent
    if (typeof resolveCurrent !== 'function') return []
    const candidates = listed
      .filter((id) => id !== currentModelId && !OPENCODE_MODEL_ID_UNSAFE.test(id))
      .slice(0, OPENCODE_CATALOG_MAX_MODELS)
    if (candidates.length === 0) return []
    const settled = await Promise.allSettled(candidates.map((modelId) => Promise.resolve().then(
      () => resolveCurrent.call(manager.resolver, { provider: providerId, model: modelId }),
    )))
    const entries = []
    for (let index = 0; index < candidates.length; index += 1) {
      if (settled[index]?.status !== 'fulfilled') continue
      const candidate = settled[index].value
      if (!openCodeSameProviderRoute(currentConfig, candidate)) continue
      entries.push({
        modelId: candidates[index],
        metadata: { ...(candidate.metadata ?? {}) },
        parameters: { ...(candidate.parameters ?? {}) },
      })
    }
    return entries
  } catch {
    // The catalog only enables host reuse; any failure keeps the rebuild path.
    return []
  }
}

/**
 * Build the SDK config with the optional catalog and derive the non-sensitive
 * in-memory host catalog (provider route, written model ids, per-model variant
 * allowlists/limits, secret fingerprint). Nothing here is written to Link.
 */
async function buildOpenCodeSdkConfigWithCatalog({ manager, runtimeId, launchModelConfig, secretValue, runtimeVersion }) {
  const modelCatalog = await resolveOpenCodeHostModelCatalog(manager, launchModelConfig)
  const sdkConfig = manager.adapters.buildSdkConfig(runtimeId, launchModelConfig, {
    secretValue,
    runtimeVersion,
    allowUnverified: manager.allowUnverifiedAdapters === true,
    modelCatalog,
  })
  return { sdkConfig, hostCatalog: openCodeHostCatalogFromSdkConfig(sdkConfig, launchModelConfig, secretValue) }
}

function openCodeHostCatalogFromSdkConfig(sdkConfig, config, secretValue) {
  const modelRef = typeof sdkConfig?.modelRef === 'string' ? sdkConfig.modelRef.split('/') : []
  const providerKey = modelRef.length === 2 ? modelRef[0] : undefined
  if (providerKey === undefined || providerKey.length === 0) return undefined
  const provider = sdkConfig.generatedConfig?.providers?.[providerKey]
  const writtenModels = provider?.models ?? {}
  const entries = Array.isArray(sdkConfig.catalog) && sdkConfig.catalog.length > 0
    ? sdkConfig.catalog
    : [{ modelId: config.modelId }]
  const models = entries.map((entry) => {
    const written = writtenModels[entry.modelId]
    const variantIds = Array.isArray(entry.variantIds)
      ? [...entry.variantIds]
      : (Array.isArray(written?.variants) ? written.variants.map((variant) => variant.id) : [])
    const contextWindow = written?.limit?.context
    const maxTokens = written?.limit?.output
    return {
      modelId: entry.modelId,
      variantIds,
      ...(contextWindow === undefined && maxTokens === undefined ? {} : {
        limit: {
          ...(contextWindow === undefined ? {} : { contextWindow }),
          ...(maxTokens === undefined ? {} : { maxTokens }),
        },
      }),
    }
  })
  return {
    providerId: config.providerId,
    providerKey,
    endpoint: config.endpoint,
    secretRef: config.credentials?.secretRef,
    protocol: config.metadata?.protocol ?? null,
    package: provider?.package,
    catalogModelIds: models.map((model) => model.modelId),
    variantIds: [...new Set(models.flatMap((model) => model.variantIds))],
    models,
    // Hash only: the transient secret value never stays on the context.
    secretFingerprint: typeof secretValue === 'string' && secretValue.length > 0
      ? createHash('sha256').update(secretValue).digest('hex')
      : undefined,
  }
}

function openCodeVariantFromConfig(config, selection) {
  const effort = selection?.reasoningEffort ?? config?.parameters?.reasoningEffort ?? config?.metadata?.reasoningEffort
  return typeof effort === 'string' && effort.length > 0 ? effort : undefined
}

/** Native OpenCode model currently bound in this host (used for rollback). */
function openCodeNativeModelFromBinding(ctx) {
  const providerKey = ctx.hostCatalog?.providerKey
  const binding = ctx.modelBinding
  if (typeof providerKey !== 'string' || providerKey.length === 0) return undefined
  if (binding === null || typeof binding !== 'object') return undefined
  if (typeof binding.modelId !== 'string' || binding.modelId.length === 0) return undefined
  const variant = openCodeVariantFromConfig(binding, undefined)
  return {
    providerID: providerKey,
    id: binding.modelId,
    ...(variant === undefined ? {} : { variant }),
  }
}

/**
 * Decide whether the target selection can reuse the existing embedded host:
 * same provider route + secret value, target model preloaded in the host
 * catalog, target variant in that model's allowlist, and the same limit
 * metadata that was written when the host was created. Anything else rebuilds.
 */
function openCodeHostReuse(ctx, { target, secretValue }) {
  const catalog = ctx.hostCatalog
  const config = target?.config
  if (catalog === undefined || catalog === null || config === undefined || config === null) return undefined
  if (config.providerId !== catalog.providerId) return undefined
  if (config.endpoint !== catalog.endpoint) return undefined
  if ((config.credentials?.secretRef ?? undefined) !== catalog.secretRef) return undefined
  if ((config.metadata?.protocol ?? null) !== catalog.protocol) return undefined
  if (typeof secretValue !== 'string' || secretValue.length === 0) return undefined
  if (createHash('sha256').update(secretValue).digest('hex') !== catalog.secretFingerprint) return undefined
  if (!Array.isArray(catalog.models)) return undefined
  const model = catalog.models.find((item) => item.modelId === config.modelId)
  if (model === undefined) return undefined
  const variant = openCodeVariantFromConfig(config, target.selection)
  if (variant !== undefined && !model.variantIds.includes(variant)) return undefined
  const contextWindow = config.parameters?.contextWindow
  const maxTokens = config.parameters?.maxTokens
  if ((contextWindow ?? undefined) !== (model.limit?.contextWindow ?? undefined)) return undefined
  if ((maxTokens ?? undefined) !== (model.limit?.maxTokens ?? undefined)) return undefined
  return {
    nativeModel: {
      providerID: catalog.providerKey,
      id: config.modelId,
      ...(variant === undefined ? {} : { variant }),
    },
  }
}

function summarizeOpenCodeHostCatalog(catalog) {
  if (catalog === undefined || catalog === null) return null
  return {
    providerId: catalog.providerId,
    providerKey: catalog.providerKey,
    endpoint: catalog.endpoint,
    secretRef: catalog.secretRef,
    protocol: catalog.protocol,
    package: catalog.package,
    catalogModelIds: [...(catalog.catalogModelIds ?? [])],
    variantIds: [...(catalog.variantIds ?? [])],
    models: (catalog.models ?? []).map((model) => ({
      modelId: model.modelId,
      variantIds: [...(model.variantIds ?? [])],
      ...(model.limit === undefined ? {} : { limit: { ...model.limit } }),
    })),
  }
}

/** All per-Session Runtime resources are owned by this context, never globals. */
class OpenCodeRuntimeContext {
  constructor(input) {
    this.dshSessionId = input.dshSessionId
    this.driverId = input.driverId
    this.runtimeId = input.runtimeId
    this.runtimeMode = 'sdk'
    this.sdkVersion = input.sdkVersion ?? OPENCODE_SDK_VERSION
    this.spec = input.spec
    this.sdk = input.sdk
    this.client = input.client
    this.stream = input.stream
    this.nativeSessionId = input.nativeSessionId
    this.modelBinding = input.modelBinding
    // O5: in-memory only (provider route + written model catalog); never persisted.
    this.hostCatalog = input.hostCatalog
    this.secrets = input.spec?.secrets ?? []
    this.bufferedEvents = []
    this.adapter = undefined
    this.onCanonical = undefined
    this.disposeResolve = undefined
    this.disposePromise = new Promise((resolve) => { this.disposeResolve = resolve })
    this.projection = undefined
    this.facade = undefined
    this.disposing = false
    this.disposed = false
    this.exited = false
    this.exitResult = undefined
    this.cleanup = input.cleanup
    this.onDisposed = input.onDisposed
    this.approvalService = input.approvalService
    this.approvalTimeoutMs = input.approvalTimeoutMs
    this.maxParallelToolCalls = input.maxParallelToolCalls ?? 1
    this.context = input.context
    this.approvalBridge = undefined
    this.questionBridge = undefined
    this.hostToolBridge = undefined
    this.inputStaging = new OpenCodeInputStaging()
    this.detaching = false
    this.dshHandle = undefined
    this.creationMeta = undefined
    this.creationAgentOptions = undefined
    this.projectDirectory = input.projectDirectory
    this.stateDir = input.stateDir
    this.dataDir = input.dataDir ?? input.spec?.env?.XDG_DATA_HOME
    this.manager = input.manager
    this.createdBindingPending = input.createdBindingPending === true
    this.runtimeVersion = input.runtimeVersion ?? this.sdkVersion
    this.link = undefined
    this.exitedPromise = Promise.race([
      new Promise(() => {}),
      this.disposePromise.then(() => undefined),
    ])
    this.stream.onEvent = (event) => this.handleNativeEvent(event)
  }

  async handleNativeEvent(event) {
    if (this.adapter !== undefined && TURN_COMPLETING_NATIVE_EVENTS.has(event?.type)) {
      try { await this.runtime?.settleApprovalsBeforeTurnEnd?.() } catch { /* contained */ }
      try { await this.runtime?.settleHostToolsBeforeTurnEnd?.(event?.type) } catch { /* contained */ }
    }
    if (this.adapter !== undefined) this.adapter.ingest(event)
    else this.bufferedEvents.push(event)
  }

  _createHostToolBridge(client) {
    return new HostToolBridge({
      context: this.context,
      facade: this.facade,
      client,
      adapter: this.adapter,
      dshSessionId: this.dshSessionId,
      nativeSessionId: this.nativeSessionId,
      isTurnActive: () => this.runtime?.activeTurnId !== null && this.runtime?.activeTurnId !== undefined,
      getTurnId: () => this.runtime?.activeTurnId ?? null,
      maxParallelToolCalls: this.maxParallelToolCalls,
    })
  }

  attachFacade(facade) {
    this.facade = facade
    this.projection = new DshEventProjection({
      session: facade.session,
      dispatch: facade.dispatch,
      provider: this.modelBinding.providerId,
      model: this.modelBinding.modelId,
      secrets: this.secrets,
    })
    this.adapter = new OpenCodeEventAdapter({
      sessionId: this.dshSessionId,
      driverId: this.driverId,
      nativeSessionId: this.nativeSessionId,
      projection: this.projection,
      autoBoundaries: true,
      onCanonical: this.onCanonical,
    })
    this.approvalBridge = new OpenCodeApprovalBridge({
      client: this.client,
      stream: this.stream,
      adapter: this.adapter,
      facade,
      approval: this.approvalService,
      context: this.context,
      dshSessionId: this.dshSessionId,
      nativeSessionId: this.nativeSessionId,
      timeoutMs: this.approvalTimeoutMs,
      isHostToolPermission: (toolName) => this.hostToolBridge?.isModelToolName(toolName) === true,
    })
    this.questionBridge = new OpenCodeQuestionBridge({
      client: this.client,
      stream: this.stream,
      adapter: this.adapter,
      ctx: facade.ctx ?? this.context,
      facade,
      dshSessionId: this.dshSessionId,
      nativeSessionId: this.nativeSessionId,
      timeoutMs: this.approvalTimeoutMs,
    })
    this.hostToolBridge = this._createHostToolBridge(this.client)
    const buffered = this.bufferedEvents
    this.bufferedEvents = []
    for (const event of buffered) this.adapter.ingest(event)
    return this
  }

  /** Copy the OpenCode SQLite data dir into the durable per-DSH-session store. */
  persistState() {
    const dataDir = this.dataDir ?? this.spec?.env?.XDG_DATA_HOME
    if (typeof dataDir !== 'string' || this.stateDir === undefined) return false
    return copyStateDir(dataDir, this.stateDir)
  }

  dispose() {
    if (this.disposingPromise === undefined) this.disposingPromise = this._disposeOnce()
    return this.disposingPromise
  }

  async _disposeOnce() {
    if (this.disposed) return
    this.disposing = true
    // Close any active DSH turn as disposed before tearing down the process.
    if (this.runtime?.cancelForDispose !== undefined) {
      await Promise.race([
        Promise.resolve(this.runtime.cancelForDispose()).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ])
    }
    try { this.runtime?.abortHttp?.() } catch { /* ignore */ }
    try { await this.approvalBridge?.dispose() } catch { /* ignore */ }
    try { await this.questionBridge?.dispose() } catch { /* ignore */ }
    try { this.inputStaging?.cleanup?.() } catch { /* ignore */ }
    try { await this.hostToolBridge?.dispose() } catch { /* ignore */ }
    try { await this.stream.stop() } catch { /* ignore */ }
    try { this.client.close() } catch { /* ignore */ }
    try { await this.sdk?.close?.() } catch { /* best effort; close failure is reported by owner teardown when fatal */ }
    // Persist OpenCode state before cleanupSpec removes the temp data dir.
    try { this.persistState() } catch { /* best effort */ }
    // On Windows the SQLite DB file handles can linger briefly after close.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try { await this.cleanup?.() } catch { /* best effort */ }
      if (this.spec?.tempDir === undefined || !fs.existsSync(this.spec.tempDir)) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    this.disposed = true
    this.disposeResolve?.()
    try { this.onDisposed?.() } catch { /* ignore */ }
  }
}

class OpenCodeSessionRuntime extends StandardDriverRuntime {
  constructor(context, options = {}) {
    super({ driverId: context.driverId, runtimeId: context.runtimeId, sessionId: context.dshSessionId })
    this.ctx = context
    this.executionTimeoutMs = options.executionTimeoutMs ?? EXECUTION_TIMEOUT_MS
    this.steerTimeoutMs = options.steerTimeoutMs ?? 5000
    this.reconcileTimeoutMs = options.reconcileTimeoutMs ?? 3000
    this.turnCounter = 0
    this.steerSeq = 0
    this.activeTurnId = null
    this.turnClosed = true
    this.turnCompletedByEvent = false
    this.pendingTurn = undefined
    this.turnStarting = false
    this.interruptPromise = undefined
    this.cancelPromise = undefined
    this.pendingInputs = new Map()
    this.inputChain = Promise.resolve()
    this.disposeController = new AbortController()
    context.onCanonical = (canonical) => this._onCanonical(canonical)
  }

  boundMaxTokens() {
    const source = this.ctx?.modelConfig ?? this.ctx?.modelBinding
    if (source === null || typeof source !== 'object') return undefined
    const model = source.model !== null && typeof source.model === 'object' ? source.model : source
    const value = model?.parameters?.maxTokens
    return Number.isSafeInteger(value) && value > 0 ? value : undefined
  }

  _onCanonical(canonical) {
    if (canonical.type === 'user.question.required') {
      void this.ctx.questionBridge?.handleQuestionRequired?.(canonical)?.catch?.(() => {})
      return
    }
    if (canonical.type === 'tool.approval.required') {
      void this.ctx.approvalBridge?.handleApprovalRequired(canonical).catch(() => {})
      return
    }
    if (canonical.type === 'tool.approval.resolved') {
      this.ctx.approvalBridge?.onPermissionReplied(canonical)
      return
    }
    if (canonical.type === 'input.steered') {
      const inboxId = canonical.payload?.inboxId
      for (const item of this.pendingInputs.values()) {
        if (item.inboxId !== inboxId) continue
        item.status = 'delivered'
        item.receipt.resolve(canonical.payload)
      }
      return
    }
    if (canonical.type === 'execution.interrupted') {
      // Wait for turn.completed to close the turn with the authoritative cause;
      // if no turn.completed follows, settle pending here to avoid hanging.
      setTimeout(() => {
        if (this.pendingTurn !== undefined && !this.turnClosed) {
          void this._closeTurnAsync({ kind: 'aborted', reason: { kind: 'user' } })
        }
      }, 100).unref?.()
      return
    }
    if (canonical.type === 'turn.completed') {
      this.turnCompletedByEvent = true
      const reason = canonical.payload?.reason ?? { kind: 'completed' }
      this._settlePending(reason?.kind === 'completed'
        ? { ok: true, reason }
        : { ok: false, reason, error: openCodeError('OPENCODE_EXECUTION_FAILED', 'OpenCode turn ended with ' + String(reason?.kind ?? 'unknown'), { details: { reason } }) })
      return
    }
    if (canonical.type === 'agent.error' || canonical.type === 'session.error') {
      this._settlePending({ ok: false, error: openCodeError('OPENCODE_EXECUTION_FAILED', 'OpenCode execution reported an error', {
        details: { error: String(canonical.payload?.error?.message ?? canonical.payload?.error ?? 'unknown') },
      }) })
    }
  }

  _settlePending(outcome) {
    if (this.pendingTurn === undefined) return
    const pending = this.pendingTurn
    this.pendingTurn = undefined
    if (outcome.error !== undefined) pending.reject(outcome.error)
    else pending.resolve(outcome)
  }

  /** Await approval settlement before a turn-completing native event is projected (B2.2 hard requirement). */
  async settleApprovalsBeforeTurnEnd() {
    if (this.ctx.approvalBridge === undefined) return
    await this.ctx.approvalBridge.settleAll('cancelled', { turnEnded: true })
  }

  /** Wait for in-flight Host Tool calls after OpenCode has stopped the execution. */
  async settleHostToolsBeforeTurnEnd(nativeType) {
    const bridge = this.ctx.hostToolBridge
    if (bridge === undefined) return true
    // interrupted/failed executions must not leave a host tool running; a
    // succeeded execution should normally have no in-flight host calls left.
    if (nativeType !== 'session.execution.succeeded') bridge.abortInFlight('OpenCode ' + nativeType)
    return bridge.waitForQuiescence(15_000)
  }

  /** Settle all in-flight approvals and Host Tools before closing the turn (B2.2/B2.3 hard requirement). */
  async _closeTurnAsync(reason) {
    await this.ctx.approvalBridge?.settleAll('cancelled', { turnClosed: true })
    await this.ctx.questionBridge?.settleAll?.('cancelled', { turnClosed: true })
    const bridge = this.ctx.hostToolBridge
    if (bridge !== undefined) {
      if (reason?.kind !== 'completed') bridge.abortInFlight('turn closing: ' + String(reason?.kind ?? 'unknown'))
      await bridge.waitForQuiescence(15_000)
    }
    this._closeTurn(reason)
  }

  /** Idempotent turn closure: every turn emits exactly one canonical turn.completed. */
  _closeTurn(reason) {
    if (this.activeTurnId === null || this.turnClosed) return
    this.turnClosed = true
    const ctx = this.ctx
    if (!this.turnCompletedByEvent) {
      ctx.adapter?.emitCanonical('turn.completed', { turn: this.activeTurnId, reason }, { runtime: 'opencode', type: 'driver.control' })
    }
    const settled = this.turnCompletedByEvent
    this._settlePending(reason?.kind === 'completed'
      ? { ok: true, reason }
      : { ok: false, reason, error: openCodeError('OPENCODE_EXECUTION_FAILED', 'OpenCode turn ended with ' + String(reason?.kind ?? 'unknown'), { details: { reason } }) })
    if (settled === false && ctx.projection?.openTurn !== null) ctx.projection.endTurn(reason)
  }

  async _nativeActive() {
    try {
      const result = await this.ctx.client.activeSessions()
      return Object.hasOwn(result.json?.data ?? {}, this.ctx.nativeSessionId)
    } catch { return null }
  }

  /** Reconcile DSH state with OpenCode native /api/session/active. */
  async _reconcileState({ expectStopped = false, waitMs = 1000 } = {}) {
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      const active = await this._nativeActive()
      if (active === false) return true
      if (active === null || !expectStopped) return active
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
    this.ctx.adapter?.emitCanonical('driver.raw', {
      nativeType: 'driver.state-mismatch',
      native: { runtime: 'opencode', type: 'driver.state-mismatch', raw: { nativeSessionId: this.ctx.nativeSessionId, active: true } },
    })
    return false
  }

  /**
   * Standard per-turn model preflight hook. A recorded DSH `model/selection`
   * is validated and committed before this turn can issue a prompt; failures
   * leave the previous host/binding untouched. An explicit Binding config
   * refresh (O7) is detected by comparing config fingerprints and rebuilds the
   * host for the already-committed binding without a second commit.
   */
  async prepareTurn(context = {}) {
    const ctx = this.ctx
    if (ctx.disposing || ctx.disposed) throw openCodeError('OPENCODE_DISPOSED', 'OpenCode runtime is disposed')
    const controller = ctx.facade?.model
    let latestBinding
    try {
      latestBinding = await ctx.manager?.getModelBinding?.(ctx.dshSessionId)
    } catch { latestBinding = undefined }
    const pendingSelection = context.effectiveSelection
    if (latestBinding !== undefined && latestBinding !== null
      && !sameOpenCodeModelConfig(ctx.modelBinding, latestBinding.model)) {
      const hasPendingSelection = pendingSelection !== undefined
        && !openCodeSelectionMatchesBinding(ctx.modelBinding, pendingSelection)
      if (!hasPendingSelection) {
        const refreshedSelection = initialOpenCodeModelSelection(latestBinding)
        controller?.adoptBindingSelection?.(refreshedSelection)
        await this._switchModel(refreshedSelection, { binding: latestBinding })
        return { modelBinding: ctx.modelBinding, switched: true, refreshed: true }
      }
    }
    const selection = pendingSelection
    if (selection === undefined || openCodeSelectionMatchesBinding(ctx.modelBinding, selection)) {
      return { modelBinding: ctx.modelBinding }
    }
    await this._switchModel(selection)
    return { modelBinding: ctx.modelBinding, switched: true }
  }

  /**
   * O5 reuse path: the existing embedded host already serves the target
   * provider route with the target model + variant preloaded. Switch the native
   * session model in place, commit the DSH binding afterwards, and update only
   * binding-derived state (no new temp dir, no SQLite copy, no host creation).
   * Commit failure best-effort restores the previous native model so the old
   * host and binding remain usable and the pending selection can retry.
   */
  async _switchModelInPlace(target, reuse, { selection, precommittedBinding, secretValue }) {
    const ctx = this.ctx
    const manager = ctx.manager
    const previousNativeModel = openCodeNativeModelFromBinding(ctx)
    let newBinding
    try {
      try {
        await ctx.client.switchModel(ctx.nativeSessionId, reuse.nativeModel)
      } catch (error) {
        throw openCodeError(
          'OPENCODE_MODEL_BINDING_FAILED',
          redactText('OpenCode native session could not switch model: ' + String(error?.message ?? error), [secretValue]),
          { cause: error, details: { causeCode: 'MODEL_SWITCH_NATIVE_FAILED' } },
        )
      }
      if (precommittedBinding === undefined) {
        let committed
        try {
          committed = await commitModelSwitch({
            manager,
            runtimeId: ctx.runtimeId,
            driverId: ctx.driverId,
            sessionId: ctx.dshSessionId,
            selection,
            config: target.config,
            reason: 'session-model-selection',
            mode: 'switch',
          })
        } catch (error) {
          throw openCodeModelBindingError(error, 'OpenCode Model Binding could not be switched')
        }
        newBinding = committed.model
      } else {
        newBinding = precommittedBinding.model
      }
    } catch (error) {
      // Keep the old host/binding usable: best-effort restore the native model.
      if (previousNativeModel !== undefined) {
        try { await ctx.client.switchModel(ctx.nativeSessionId, previousNativeModel) } catch { /* best effort */ }
      }
      if (error?.code?.startsWith?.('OPENCODE_')) throw error
      throw openCodeModelBindingError(error, 'OpenCode model switch failed')
    }
    // Only binding-derived state changes; host, temp dir, SQLite and stream stay.
    ctx.modelBinding = newBinding
    if (ctx.projection !== undefined) {
      ctx.projection.provider = newBinding.providerId
      ctx.projection.model = newBinding.modelId
    }
    const summary = summarizeOpenCodeModelBinding(newBinding)
    if (ctx.link?.extra !== undefined) {
      if (summary === undefined) delete ctx.link.extra.modelBinding
      else ctx.link.extra.modelBinding = summary
    }
    return { switched: true, reused: true, hostCreated: false, nativeModel: reuse.nativeModel }
  }

  /**
   * Switch the embedded SDK host to a new DSH model binding. O5 reuse runs
   * in place when the target provider route/model/variant is already loaded;
   * otherwise all validation, credential resolution, native host creation and
   * native session model switch are prepared against a fresh isolated copy
   * before the DSH binding is committed; any failure releases new resources
   * and leaves the old host and binding untouched. With `options.binding`, the
   * target binding was already committed by an explicit config refresh: the
   * new host is prepared for that snapshot and swapped without a second write.
   */
  async _switchModel(selection, options = {}) {
    const ctx = this.ctx
    const manager = ctx.manager
    const precommittedBinding = options.binding
    if (manager === null || typeof manager !== 'object') {
      throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'DSH Model Resolver is unavailable for OpenCode model switching', {
        details: { causeCode: 'MODEL_CONFIG_UNAVAILABLE' },
      })
    }
    let target
    try {
      target = await previewModelSwitch({
        manager,
        runtimeId: ctx.runtimeId,
        driverId: ctx.driverId,
        selection: precommittedBinding === undefined ? selection : initialOpenCodeModelSelection(precommittedBinding),
        ...(precommittedBinding === undefined ? {} : {
          currentConfig: {
            ...precommittedBinding.model,
            credentials: { ...(precommittedBinding.model.credentials ?? {}), configured: true },
          },
        }),
        compatibilityOptions: { runtimeVersion: ctx.runtimeVersion },
        requireVerified: true,
      })
    } catch (error) {
      throw openCodeModelBindingError(error, 'OpenCode model switch preflight failed')
    }
    let secretValue
    try {
      secretValue = await resolveModelSwitchCredential({ manager, target })
    } catch (error) {
      throw openCodeModelBindingError(error, 'OpenCode model switch preflight failed')
    }
    // O5: prefer in-place host reuse when the route/model/variant/limit all
    // match the preloaded host catalog; otherwise fall through to safe rebuild.
    const reuse = openCodeHostReuse(ctx, { target, secretValue })
    if (reuse !== undefined) {
      return this._switchModelInPlace(target, reuse, { selection, precommittedBinding, secretValue })
    }
    const launchModelConfig = {
      ...target.config,
      credentials: { ...target.config.credentials, configured: true },
    }
    let spec
    try {
      const detail = await manager.detectRuntime(ctx.runtimeId, { reuseRecentMs: RUNTIME_DETECTION_REUSE_MS })
      const detected = openCodeDetectedVersion(detail)
      spec = await manager.prepareLaunch(ctx.runtimeId, {
        detail,
        modelConfig: launchModelConfig,
        secretValue,
        extraArgs: [],
        cwd: ctx.projectDirectory,
        sessionId: ctx.dshSessionId,
        allowMissingCli: detected.allowMissingCli,
        runtimeVersion: detected.version,
      })
    } catch (error) {
      throw openCodeModelBindingError(error, 'Could not prepare OpenCode model switch launch')
    }
    if (spec.compatibility?.adapterVerified !== true) {
      manager.launcher.cleanupSpec(spec)
      throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode model adapter/version is not verified; refusing to switch', {
        details: { causeCode: 'MODEL_ADAPTER_UNVERIFIED' },
      })
    }
    let sdkConfig
    let hostCatalog
    try {
      const prepared = await buildOpenCodeSdkConfigWithCatalog({
        manager,
        runtimeId: ctx.runtimeId,
        launchModelConfig,
        secretValue,
        runtimeVersion: ctx.runtimeVersion,
      })
      sdkConfig = prepared.sdkConfig
      hostCatalog = prepared.hostCatalog
    } catch (error) {
      manager.launcher.cleanupSpec(spec)
      const causeCode = typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'MODEL_INCOMPATIBLE'
      throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', redactText('Could not prepare OpenCode SDK model config: ' + String(error?.message ?? error), [secretValue]), {
        cause: error,
        details: { causeCode },
      })
    }
    const nativeModel = openCodeNativeModelFromConfig({
      sdkConfig,
      spec,
      selection: target.selection,
      config: launchModelConfig,
    })
    if (nativeModel === undefined) {
      manager.launcher.cleanupSpec(spec)
      throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode SDK model config did not name a provider/model route', {
        details: { causeCode: 'MODEL_CONFIG_UNAVAILABLE' },
      })
    }
    const secrets = spec.secrets ?? []
    if (spec.env !== null && typeof spec.env === 'object') {
      for (const [key, value] of Object.entries(spec.env)) {
        if (secrets.some((secret) => typeof secret === 'string' && secret.length > 0 && value === secret)) delete spec.env[key]
      }
    }
    const dataDir = spec.env?.XDG_DATA_HOME
    const configDir = spec.env?.OPENCODE_CONFIG_DIR
    if (typeof dataDir !== 'string' || typeof configDir !== 'string') {
      manager.launcher.cleanupSpec(spec)
      throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode model switch launch is missing isolated runtime directories')
    }
    let sdk
    let client
    let stream
    let newHostToolBridge
    try {
      // Clone the current live SQLite state into the fresh isolated data dir so
      // the new host opens the same native session and keeps transcript history.
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.mkdirSync(dataDir, { recursive: true })
      if (typeof ctx.dataDir === 'string' && fs.existsSync(ctx.dataDir)) {
        fs.cpSync(ctx.dataDir, dataDir, { recursive: true })
      }
      const openCode = await loadOpenCodeSdk()
      sdk = await openCode.create({
        config: { content: sdkConfig.content, directory: configDir, project: false, claude: false },
        database: { path: path.join(dataDir, 'opencode.db') },
        models: { fetch: false },
        fs: { filewatcher: false, fff: false },
        events: { persist: true },
        instructions: { claude: false },
        log: { level: 'none' },
      })
      sdkConfig.content = ''
      client = new OpenCodeSdkClient({ sdk, cwd: ctx.projectDirectory, version: OPENCODE_SDK_VERSION, secrets })
      const existing = await client.getSession(ctx.nativeSessionId)
      if (existing?.json?.data?.id !== ctx.nativeSessionId) {
        throw new Error('OpenCode native session "' + ctx.nativeSessionId + '" was not found in switched SDK host')
      }
      await client.switchModel(ctx.nativeSessionId, nativeModel)
      stream = new OpenCodeSdkEventStream({ sdk })
      await stream.start()
      if (ctx.hostToolBridge !== undefined && ctx.facade !== undefined) {
        newHostToolBridge = ctx._createHostToolBridge(client)
        await newHostToolBridge.start()
      }
      let newBinding
      if (precommittedBinding === undefined) {
        let committed
        try {
          committed = await commitModelSwitch({
            manager,
            runtimeId: ctx.runtimeId,
            driverId: ctx.driverId,
            sessionId: ctx.dshSessionId,
            selection,
            config: target.config,
            reason: 'session-model-selection',
            mode: 'switch',
          })
        } catch (error) {
          throw openCodeModelBindingError(error, 'OpenCode Model Binding could not be switched')
        }
        newBinding = committed.model
      } else {
        newBinding = precommittedBinding.model
      }
      const old = {
        spec: ctx.spec,
        sdk: ctx.sdk,
        client: ctx.client,
        stream: ctx.stream,
        hostToolBridge: ctx.hostToolBridge,
      }
      // Existing host is idle at preflight; retire it only after commit.
      try { await old.hostToolBridge?.dispose?.() } catch { /* best effort */ }
      try { await old.stream?.stop?.() } catch { /* best effort */ }
      try { old.client?.close?.() } catch { /* ignore */ }
      try { await old.sdk?.close?.() } catch { /* best effort */ }
      ctx.spec = spec
      ctx.sdk = sdk
      ctx.client = client
      ctx.stream = stream
      ctx.secrets = secrets
      ctx.dataDir = dataDir
      ctx.modelBinding = newBinding
      ctx.hostCatalog = hostCatalog
      ctx.cleanup = () => manager.launcher.cleanupSpec(ctx.spec)
      if (ctx.approvalBridge !== undefined) {
        ctx.approvalBridge.client = client
        ctx.approvalBridge.stream = stream
      }
      if (ctx.questionBridge !== undefined) {
        ctx.questionBridge.client = client
        ctx.questionBridge.stream = stream
      }
      ctx.hostToolBridge = newHostToolBridge
      if (ctx.projection !== undefined) {
        ctx.projection.provider = newBinding.providerId
        ctx.projection.model = newBinding.modelId
        ctx.projection.secrets = secrets
      }
      const summary = summarizeOpenCodeModelBinding(newBinding)
      if (ctx.link?.extra !== undefined) {
        if (summary === undefined) delete ctx.link.extra.modelBinding
        else ctx.link.extra.modelBinding = summary
        ctx.link.extra.tempDir = spec.tempDir
        ctx.link.extra.runtimeDataDir = dataDir
      }
      stream.onEvent = (event) => ctx.handleNativeEvent(event)
      manager.launcher.cleanupSpec(old.spec)
    } catch (error) {
      try { await newHostToolBridge?.dispose?.() } catch { /* best effort */ }
      try { await stream?.stop?.() } catch { /* best effort */ }
      try { client?.close?.() } catch { /* ignore */ }
      try { await sdk?.close?.() } catch { /* best effort */ }
      manager.launcher.cleanupSpec(spec)
      if (error?.code?.startsWith?.('OPENCODE_')) throw error
      throw openCodeModelBindingError(error, 'OpenCode model switch failed')
    }
  }

  async send(input) {
    const ctx = this.ctx
    if (ctx.disposing || ctx.disposed) throw openCodeError('OPENCODE_DISPOSED', 'OpenCode runtime is disposed')
    if (ctx.stream.status === 'disconnected') throw openCodeError('OPENCODE_SSE_DISCONNECTED', 'OpenCode event stream is disconnected', { details: { reason: ctx.stream.disconnectReason } })
    if (this.activeTurnId !== null || this.turnStarting) throw openCodeError('OPENCODE_EXECUTION_FAILED', 'An active turn already exists for this session')
    // Flush any deferred Host Tool discovery before marking a turn active: reconnect
    // is forbidden while a turn (and its in-flight tool calls) is running.
    this.turnStarting = true
    try {
      if (ctx.hostToolBridge !== undefined) {
        // A blank-session rebind starts the bridge in the background; await it
        // here so the first turn never prompts without Host Tool discovery.
        // start() resolves immediately once ready and rethrows a create-time
        // failure as the same OPENCODE_HOST_TOOL_BRIDGE_FAILED error.
        await ctx.hostToolBridge.start()
        await ctx.hostToolBridge.waitForReady()
      }
      if (ctx.disposing || ctx.disposed) throw openCodeError('OPENCODE_DISPOSED', 'OpenCode runtime is disposed')
      if (ctx.stream.status === 'disconnected') throw openCodeError('OPENCODE_SSE_DISCONNECTED', 'OpenCode event stream is disconnected', { details: { reason: ctx.stream.disconnectReason } })
    } finally {
      this.turnStarting = false
    }
    const converted = await convertCanonicalInputToOpenCode(input, ctx.facade?.ctx ?? ctx.context, {
      signal: this.disposeController.signal,
      staging: ctx.inputStaging,
    })
    const turn = ++this.turnCounter
    this.activeTurnId = turn
    this.turnClosed = false
    this.turnCompletedByEvent = false
    this.interruptPromise = undefined
    this.cancelPromise = undefined
    this.steerSeq = 0
    this.inputChain = Promise.resolve()
    ctx.adapter?.beginTurn(turn)
    ctx.projection.beginTurn(turn, toUserMessage(input?.message ?? input?.text ?? ''))
    this.pendingTurn = Promise.withResolvers()
    void this.pendingTurn.promise.catch(() => {})
    const id = 'msg_dsh_' + ctx.dshSessionId + '_' + turn
    let timer
    try {
      await this.prepareTurn({
        turn,
        signal: this.disposeController.signal,
        effectiveSelection: ctx.facade?.model?.current?.(),
      })
      await ctx.client.prompt(ctx.nativeSessionId, {
        id,
        text: converted.text,
        delivery: 'steer',
        ...(converted.files.length > 0 ? { files: converted.files } : {}),
      }, { signal: this.disposeController.signal })
      if (Number.isFinite(this.executionTimeoutMs) && this.executionTimeoutMs > 0) {
        timer = setTimeout(() => {
          void this._closeTurnAsync({ kind: 'error', error: { message: 'OpenCode execution timed out', code: 'UNKNOWN' } })
          void this.interrupt().catch(() => {})
        }, this.executionTimeoutMs)
        timer.unref?.()
      }
      await Promise.race([this.pendingTurn.promise, ctx.exitedPromise])
      if (ctx.exited === true && !this.turnCompletedByEvent) {
        throw openCodeError('OPENCODE_EXECUTION_FAILED', 'OpenCode SDK host exited before execution completed')
      }
      if (ctx.projection.openTurn !== null) await this._closeTurnAsync({ kind: 'completed' })
      await this._reconcileState({ expectStopped: true, waitMs: 1000 })
    } catch (error) {
      let reason
      if (ctx.disposing || ctx.disposed) reason = { kind: 'aborted', reason: { kind: 'disposed' } }
      else if (error?.code === 'OPENCODE_SSE_DISCONNECTED') reason = { kind: 'aborted', reason: { kind: 'user' } }
      else reason = { kind: 'error', error: { message: String(error?.message ?? error), code: 'UNKNOWN' } }
      await this._closeTurnAsync(reason)
      if (!ctx.disposing && !ctx.disposed && error?.code !== 'OPENCODE_SSE_DISCONNECTED' && error?.code !== 'OPENCODE_DISPOSED' && error?.code !== 'OPENCODE_MODEL_BINDING_FAILED') {
        void this.interrupt().catch(() => {})
      }
      throw error?.code?.startsWith?.('OPENCODE_') ? error
        : openCodeError('OPENCODE_EXECUTION_FAILED', `OpenCode turn failed: ${String(error?.message ?? error)}`, { cause: error })
    } finally {
      clearTimeout(timer)
      this.pendingTurn = undefined
      this.activeTurnId = null
      this.turnClosed = true
      // The turn boundary is now safe: flush a tools/change that arrived mid-turn.
      if (ctx.hostToolBridge !== undefined) {
        try { await ctx.hostToolBridge.onTurnEnded() } catch { /* discovery failure is recorded on the bridge */ }
      }
      try { ctx.inputStaging?.cleanup?.() } catch { /* best effort */ }
      try { ctx.persistState?.() } catch { /* best effort */ }
    }
  }

  /** Submit a steer or inject input without forging a DSH step boundary. */
  async _submitInput(input, delivery, resume) {
    const ctx = this.ctx
    if (ctx.disposing || ctx.disposed) throw openCodeError('OPENCODE_DISPOSED', 'OpenCode runtime is disposed')
    if (ctx.stream.status === 'disconnected') throw openCodeError('OPENCODE_SSE_DISCONNECTED', 'OpenCode event stream is disconnected', { details: { reason: ctx.stream.disconnectReason } })
    if (this.activeTurnId === null) throw openCodeError('OPENCODE_EXECUTION_FAILED', 'Input delivery requires an active turn')
    const converted = await convertCanonicalInputToOpenCode(input, ctx.facade?.ctx ?? ctx.context, {
      signal: this.disposeController.signal,
      staging: ctx.inputStaging,
    })
    // OpenCode v2.6.7 validates prompt.id with /^msg_/; keep a stable DSH key.
    const id = 'msg_dsh_' + (delivery === 'steer' ? 'steer_' : 'inject_') + ctx.dshSessionId + '_' + this.activeTurnId + '_' + (++this.steerSeq)
    const receipt = Promise.withResolvers()
    void receipt.promise.catch(() => {})
    const item = { id, text: input.text, delivery, status: 'pending', receipt, inboxId: id }
    this.pendingInputs.set(id, item)
    // Track before HTTP so an SSE `session.inbox.delivered` arriving before the
    // HTTP response still resolves the receipt (SSE/HTTP arrival race).
    ctx.adapter?.trackSteer(id, { id, text: input.text, delivery, ordinal: this.steerSeq, turn: this.activeTurnId })
    const timer = setTimeout(() => receipt.reject(openCodeError('OPENCODE_EXECUTION_FAILED', delivery + ' receipt timeout')), this.steerTimeoutMs)
    timer.unref?.()
    try {
      const res = await ctx.client.prompt(ctx.nativeSessionId, {
        id,
        text: converted.text,
        delivery,
        ...(resume === undefined ? {} : { resume }),
        ...(converted.files.length > 0 ? { files: converted.files } : {}),
      }, { signal: this.disposeController.signal })
      const inboxId = res.json?.data?.id ?? id
      item.inboxId = inboxId
      if (inboxId !== id) ctx.adapter?.trackSteer(inboxId, { id, text: input.text, delivery, ordinal: this.steerSeq, turn: this.activeTurnId })
      const settled = await Promise.race([receipt.promise, ctx.exitedPromise])
      if (settled?.code === 'EXTERNAL_EXIT' || ctx.exited === true) {
        throw openCodeError('OPENCODE_EXECUTION_FAILED', 'OpenCode SDK host exited before input delivery')
      }
      if (this.activeTurnId === null && item.status !== 'delivered') throw openCodeError('OPENCODE_EXECUTION_FAILED', 'execution ended before input delivery')
      item.status = 'delivered'
      return { inboxId, delivered: true }
    } catch (error) {
      item.status = 'failed'
      if (item.inboxId !== undefined) {
        ctx.adapter?.untrackSteer(item.inboxId)
        try { await ctx.client.cancelInbox(ctx.nativeSessionId, item.inboxId) } catch { /* best effort */ }
      }
      throw error?.code?.startsWith?.('OPENCODE_') ? error
        : openCodeError('OPENCODE_EXECUTION_FAILED', delivery + ' failed: ' + String(error?.message ?? error), { cause: error })
    } finally {
      clearTimeout(timer)
      void receipt.promise.catch(() => {})
      this.pendingInputs.delete(id)
    }
  }

  /** Serialize submissions so multiple steers preserve DSH call order. */
  _enqueueInput(fn) {
    const result = this.inputChain.then(fn, fn)
    this.inputChain = result.catch(() => {})
    return result
  }

  steer(input) { return this._enqueueInput(() => this._submitInput(input, 'steer', undefined)) }

  inject(input) { return this._enqueueInput(() => this._submitInput(input, 'queue', false)) }

  /** Runtime-level single-flight interrupt; verifies native execution actually stopped. */
  interrupt() {
    if (this.interruptPromise === undefined) this.interruptPromise = this._doInterrupt()
    return this.interruptPromise
  }

  async _doInterrupt() {
    const ctx = this.ctx
    const started = Date.now()
    let httpError
    try {
      const requestPromise = ctx.client.interrupt(ctx.nativeSessionId, { resume: 'false', signal: this.disposeController.signal })
      // Send the OpenCode interrupt and abort host tool signals together; neither
      // path alone covers both native and DSH-executed work.
      ctx.hostToolBridge?.abortInFlight('interrupt requested')
      const res = await requestPromise
      if (res.json?.interrupted === false) httpError = openCodeError('OPENCODE_EXECUTION_FAILED', 'OpenCode reported no active execution to interrupt')
    } catch (error) {
      httpError = error
      ctx.hostToolBridge?.abortInFlight('interrupt requested')
    }
    const since = ctx.stream.status === 'connected' ? ctx.stream.events.length : 0
    const deadline = Date.now() + this.reconcileTimeoutMs
    let confirmed = false
    while (Date.now() < deadline) {
      if (ctx.stream.events.slice(since).some((e) => e.type === 'session.execution.interrupted')) { confirmed = true; break }
      const active = await this._nativeActive()
      if (active === false) { confirmed = true; break }
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
    const hostSettled = ctx.hostToolBridge === undefined ? true : await ctx.hostToolBridge.waitForQuiescence(15_000)
    if (!confirmed) {
      throw openCodeError('OPENCODE_EXECUTION_FAILED', 'Interrupt did not stop OpenCode native execution', { cause: httpError, details: { elapsedMs: Date.now() - started, hostSettled } })
    }
    if (!hostSettled) {
      throw openCodeError('OPENCODE_EXECUTION_FAILED', 'Interrupt did not settle in-flight Host Tool calls', { details: { elapsedMs: Date.now() - started } })
    }
    if (!ctx.stream.events.slice(since).some((e) => e.type === 'session.execution.interrupted')) {
      ctx.adapter?.emitCanonical('execution.interrupted', { turnId: String(this.activeTurnId ?? 0), reason: 'user', requestedBy: 'driver' }, { runtime: 'opencode', type: 'driver.interrupt' })
    }
    return { interrupted: true, elapsedMs: Date.now() - started }
  }

  /** DSH Agent-level cancel: settle inputs, stop runtime, close turn with cause. */
  cancel(cause = { kind: 'user' }, options = {}) {
    if (this.cancelPromise === undefined) this.cancelPromise = this._doCancel(cause, options)
    return this.cancelPromise
  }

  async _doCancel(cause, options) {
    const ctx = this.ctx
    const cancelReason = cause?.kind === 'disposed' ? { kind: 'disposed' }
      : cause?.kind === 'parent' ? { kind: 'parent' }
        : cause?.kind === 'hook' ? { kind: 'hook', reason: String(cause.reason ?? 'cancelled') }
          : { kind: 'user' }
    if (ctx.adapter !== undefined) ctx.adapter.cancelReason = cancelReason
    for (const item of this.pendingInputs.values()) {
      item.status = 'cancelled'
      item.receipt.reject(openCodeError('OPENCODE_DISPOSED', 'Input cancelled'))
      void item.receipt.promise.catch(() => {})
      if (item.inboxId !== undefined) {
        ctx.adapter?.untrackSteer(item.inboxId)
        try { await ctx.client.cancelInbox(ctx.nativeSessionId, item.inboxId) } catch { /* best effort */ }
      }
    }
    this.pendingInputs.clear()
    this.inputChain = Promise.resolve()
    let interruptError
    try { await this.interrupt() } catch (error) { interruptError = error }
    const abortReason = cancelReason
    await this.ctx.approvalBridge?.settleAll('cancelled', { cause: abortReason })
    if (ctx.hostToolBridge !== undefined && !(await ctx.hostToolBridge.waitForQuiescence(15_000))) {
      ctx.adapter?.emitCanonical('driver.raw', {
        nativeType: 'driver.host-tools-unsettled',
        native: { runtime: 'opencode', type: 'driver.host-tools-unsettled', raw: { reason: abortReason, message: 'Host Tool calls did not settle after cancel' } },
      })
    }
    this._closeTurn({ kind: 'aborted', reason: abortReason })
    if (interruptError !== undefined) {
      ctx.adapter?.emitCanonical('driver.raw', {
        nativeType: 'driver.interrupt-failed',
        native: { runtime: 'opencode', type: 'driver.interrupt-failed', raw: { message: String(interruptError?.message ?? interruptError) } },
      })
    }
    return { cancelled: true, cause: abortReason }
  }

  cancelForDispose() {
    return this.cancel({ kind: 'disposed' }, { keepInbox: false })
  }

  abortHttp() {
    try { this.disposeController.abort() } catch { /* ignore */ }
  }

  dispose() {
    // detach keeps the embedded SDK host, stream and native session alive; only
    // the DSH facade registration is torn down by the external handle.
    if (this.ctx.detaching === true) return Promise.resolve()
    return this.ctx.dispose()
  }

  snapshot() {
    return {
      driverId: this.ctx.driverId,
      runtimeId: this.ctx.runtimeId,
      runtimeMode: this.ctx.runtimeMode ?? 'sdk',
      sdkVersion: this.ctx.sdkVersion,
      dshSessionId: this.ctx.dshSessionId,
      nativeSessionId: this.ctx.nativeSessionId,
      sseStatus: this.ctx.stream.status,
      activeTurnId: this.activeTurnId,
      pendingInputs: this.pendingInputs.size,
      canonicalCount: this.ctx.adapter?.canonicalEvents.length ?? 0,
      modelBinding: summarizeOpenCodeModelBinding(this.ctx.modelBinding) ?? null,
      hostCatalog: summarizeOpenCodeHostCatalog(this.ctx.hostCatalog),
      ...(this.ctx.facade?.model?.ignoredPendingSelection === true ? { ignoredPendingSelection: true } : {}),
      approvals: this.ctx.approvalBridge?.snapshot(),
      hostTools: this.ctx.hostToolBridge?.snapshot(),
    }
  }
}
/**
 * Create one OpenCode Driver bound to an M2 AgentRuntimeManager.
 */
function buildOpenCodeDriver(options = {}) {
  const manager = options.manager
  if (manager === null || typeof manager !== 'object') throw new TypeError('createOpenCodeDriver() requires an AgentRuntimeManager')
  const loopCtx = options.loopCtx ?? manager.ctx
  if (loopCtx === undefined || loopCtx === null) throw new TypeError('createOpenCodeDriver() requires loopCtx (the host Cordis context)')
  const driverId = options.driverId ?? OPENCODE_DRIVER_ID
  const runtimeId = options.runtimeId ?? OPENCODE_RUNTIME_ID
  const stateRoot = options.stateRoot ?? path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'agent-runtime-dock', 'opencode-sessions')
  const stateDirFor = (dshSessionId) => path.join(stateRoot, String(dshSessionId).replace(/[^A-Za-z0-9._-]/g, '_'))
  const active = new Map()
  const detached = new Map()
  const lazySessions = new Map()
  const executionTimeoutMs = options.executionTimeoutMs ?? EXECUTION_TIMEOUT_MS
  const maxParallelToolCalls = options.maxParallelToolCalls ?? 1
  const approvalTimeoutMs = options.approvalTimeoutMs

  async function startSessionRuntime({ dshSessionId, meta, agentOptions, managerOptions, resume, precommittedBinding }) {
    const explicitSelection = managerOptions?.modelSelection ?? normalizeOpenCodeSelection(agentOptions)
    const selection = explicitSelection

    // Resolve the runtime version first: OpenCode adapter verification is tied
    // to the detected CLI version and creation preflight must fail before a
    // Binding is committed.
    let detected
    try {
      detected = await manager.detectRuntime(runtimeId, { reuseRecentMs: RUNTIME_DETECTION_REUSE_MS })
    } catch (error) {
      throw openCodeError('OPENCODE_START_FAILED', `Could not detect OpenCode runtime: ${redactText(String(error?.message ?? error), [])}`, { cause: error })
    }
    const detectedRuntime = openCodeDetectedVersion(detected)
    const detectedVersion = detectedRuntime.version

    let preResolvedBinding = precommittedBinding
    let creating = resume === undefined && precommittedBinding === undefined
    if (resume !== undefined) {
      try {
        const resolved = await manager.resolveModelForSession({
          sessionId: dshSessionId,
          runtimeId,
          driverId,
          mode: 'resume',
          ...(selection === undefined ? {} : { selection }),
        })
        preResolvedBinding = resolved?.binding
        if (preResolvedBinding === null || typeof preResolvedBinding !== 'object'
          || preResolvedBinding.model === null || typeof preResolvedBinding.model !== 'object'
          || typeof preResolvedBinding.model.providerId !== 'string' || typeof preResolvedBinding.model.modelId !== 'string') {
          throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode Model Binding resume returned no versioned binding snapshot', {
            details: { causeCode: 'MODEL_BINDING_COMMIT_FAILED' },
          })
        }
      } catch (error) {
        if (error?.code !== 'MODEL_SWITCH_FORBIDDEN') {
          if (error?.code?.startsWith?.('OPENCODE_')) throw error
          throw openCodeModelBindingError(error, 'OpenCode Model Binding resume failed')
        }
        // Legacy state: a blank-session driver rebind (link=opencode) happened
        // before model bindings were flushed to the Session log, so the last
        // persisted binding still names the previous driver. Rebuild it now
        // through the create transaction below.
        creating = true
        preResolvedBinding = undefined
      }
    }

    let target
    let secretValue
    if (creating) {
      try {
        target = await previewModelSwitch({
          manager,
          runtimeId,
          driverId,
          selection,
          compatibilityOptions: { runtimeVersion: detectedVersion },
          requireVerified: true,
        })
      } catch (error) {
        throw openCodeModelBindingError(error, 'OpenCode model binding preflight failed')
      }
      try {
        secretValue = await resolveModelSwitchCredential({ manager, target })
      } catch (error) {
        throw openCodeModelBindingError(error, 'OpenCode model binding preflight failed')
      }
    } else {
      try {
        secretValue = await resolveModelSwitchCredential({
          manager,
          target: {
            config: preResolvedBinding.model,
            secretRef: preResolvedBinding.model.credentials?.secretRef,
          },
        })
      } catch (error) {
        throw openCodeModelBindingError(error, 'OpenCode model binding credential preflight failed')
      }
    }
    const modelConfig = creating ? target.config : preResolvedBinding.model
    const launchModelConfig = {
      ...modelConfig,
      credentials: { ...modelConfig.credentials, configured: secretValue !== undefined || modelConfig.credentials?.configured === true },
    }
    let spec
    try {
      spec = await manager.prepareLaunch(runtimeId, {
        detail: detected,
        modelConfig: launchModelConfig,
        secretValue,
        extraArgs: [],
        cwd: meta?.cwd,
        sessionId: dshSessionId,
        allowMissingCli: detectedRuntime.allowMissingCli,
        runtimeVersion: detectedVersion,
      })
    } catch (error) {
      const code = error?.code === 'MODEL_ADAPTER_UNVERIFIED' || error?.code === 'MODEL_INCOMPATIBLE'
        ? 'OPENCODE_MODEL_BINDING_FAILED'
        : 'OPENCODE_START_FAILED'
      throw openCodeError(code, `Could not prepare OpenCode launch: ${redactText(String(error?.message ?? error), [])}`, {
        cause: error,
        ...(code === 'OPENCODE_MODEL_BINDING_FAILED' && typeof error?.code === 'string' ? { details: { causeCode: error.code } } : {}),
      })
    }
    if (spec.compatibility?.adapterVerified !== true || !OPENCODE_TESTED_VERSIONS.includes(detectedVersion)) {
      await manager.launcher.cleanupSpec(spec)
      throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode adapter/version is not verified; refusing to launch', {
        details: { version: detectedVersion, testedVersions: [...OPENCODE_TESTED_VERSIONS], causeCode: 'MODEL_ADAPTER_UNVERIFIED' },
      })
    }
    const cwd = spec.cwd ?? meta?.cwd ?? spec.tempDir ?? process.cwd()
    const dataDir = spec.env?.XDG_DATA_HOME
    const configDir = spec.env?.OPENCODE_CONFIG_DIR
    if (typeof dataDir !== 'string' || typeof configDir !== 'string') {
      await manager.launcher.cleanupSpec(spec)
      throw openCodeError('OPENCODE_START_FAILED', 'OpenCode SDK launch is missing its isolated runtime directories')
    }
    if (resume !== undefined) {
      // Restore the durable OpenCode data dir (SQLite DB) into this launch's
      // fresh temp data dir before the embedded SDK host opens it.
      const persisted = stateDirFor(dshSessionId)
      try {
        if (!fs.existsSync(path.join(persisted, 'opencode.db'))) {
          throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode native session data is unavailable for this Session', {
            details: { sessionId: dshSessionId, persistedStateDir: persisted },
          })
        }
        fs.rmSync(dataDir, { recursive: true, force: true })
        fs.mkdirSync(dataDir, { recursive: true })
        fs.cpSync(persisted, dataDir, { recursive: true })
      } catch (error) {
        await manager.launcher.cleanupSpec(spec)
        throw error
      }
    }
    const secrets = spec.secrets ?? []
    // Retain the transient secret only for redaction; never leave it in a
    // long-lived launch spec or context field beyond this local list.
    if (spec.env !== null && typeof spec.env === 'object') {
      for (const [key, value] of Object.entries(spec.env)) {
        if (secrets.some((secret) => typeof secret === 'string' && secret.length > 0 && value === secret)) delete spec.env[key]
      }
    }
    let sdk
    let client
    let stream
    try {
      if (!OPENCODE_TESTED_VERSIONS.includes(OPENCODE_SDK_VERSION)) {
        throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', `OpenCode SDK ${OPENCODE_SDK_VERSION} is not in verified versions`, {
          details: { version: OPENCODE_SDK_VERSION, testedVersions: [...OPENCODE_TESTED_VERSIONS], causeCode: 'MODEL_ADAPTER_UNVERIFIED' },
        })
      }
      let sdkConfig
      let hostCatalog
      try {
        const prepared = await buildOpenCodeSdkConfigWithCatalog({
          manager,
          runtimeId,
          launchModelConfig,
          secretValue,
          runtimeVersion: detectedVersion,
        })
        sdkConfig = prepared.sdkConfig
        hostCatalog = prepared.hostCatalog
      } catch (error) {
        const code = error?.code === 'MODEL_ADAPTER_UNVERIFIED' || error?.code === 'MODEL_INCOMPATIBLE'
          ? 'OPENCODE_MODEL_BINDING_FAILED'
          : 'OPENCODE_START_FAILED'
        throw openCodeError(code, `Could not prepare OpenCode SDK config: ${redactText(String(error?.message ?? error), secrets)}`, {
          cause: error,
          ...(code === 'OPENCODE_MODEL_BINDING_FAILED' && typeof error?.code === 'string' ? { details: { causeCode: error.code } } : {}),
        })
      }
      const openCode = await loadOpenCodeSdk()
      sdk = await openCode.create({
        config: { content: sdkConfig.content, directory: configDir, project: false, claude: false },
        database: { path: path.join(dataDir, 'opencode.db') },
        models: { fetch: false },
        fs: { filewatcher: false, fff: false },
        events: { persist: true },
        instructions: { claude: false },
        log: { level: 'none' },
      })
      // Drop the transient SDK config string (contains the credential) as soon
      // as the embedded host has consumed it.
      sdkConfig.content = ''
      client = new OpenCodeSdkClient({ sdk, cwd, version: OPENCODE_SDK_VERSION, secrets })
      const info = await client.getInfo()
      if (info?.status !== 200 || !OPENCODE_TESTED_VERSIONS.includes(info.json?.version)) {
        throw new Error('OpenCode SDK info unavailable or version not verified')
      }
      stream = new OpenCodeSdkEventStream({ sdk })
      const nativeModel = openCodeNativeModelFromConfig({
        sdkConfig,
        spec,
        selection: creating ? target.selection : initialOpenCodeModelSelection(preResolvedBinding),
        config: launchModelConfig,
      })
      let nativeSessionId
      if (resume !== undefined) {
        const existing = await client.getSession(resume.nativeSessionId)
        if (existing?.json?.data?.id !== resume.nativeSessionId) {
          throw new Error('OpenCode native session "' + resume.nativeSessionId + '" was not found after restoring persisted state')
        }
        nativeSessionId = resume.nativeSessionId
        // The persisted native session may still name an older model/variant
        // from its SQLite row; align it with the DSH Session binding before
        // prompting. O6: variant carries reasoningEffort, and skipping when the
        // native session is already aligned avoids resetting its variant.
        if (nativeModel !== undefined && !sameNativeModel(existing?.json?.data?.model, nativeModel)) {
          await client.switchModel(nativeSessionId, nativeModel)
        }
      } else {
        const native = await client.createSession({
          title: 'DSH ' + dshSessionId,
          ...(nativeModel === undefined ? {} : { model: nativeModel }),
          metadata: { dshSessionId, driverId },
        })
        nativeSessionId = native.json?.data?.id
        if (typeof nativeSessionId !== 'string' || !nativeSessionId.startsWith('ses_')) {
          throw new Error('OpenCode did not create a native session')
        }
      }
      let binding
      if (creating) {
        try {
          binding = await commitModelSwitch({
            manager,
            runtimeId,
            driverId,
            sessionId: dshSessionId,
            selection,
            config: target.config,
            mode: 'create',
          })
        } catch (error) {
          throw openCodeModelBindingError(error, 'OpenCode Model Binding could not be committed')
        }
      } else {
        binding = preResolvedBinding
      }
      const context = new OpenCodeRuntimeContext({
        dshSessionId, driverId, runtimeId, spec, sdk, client, stream, nativeSessionId,
        sdkVersion: OPENCODE_SDK_VERSION,
        runtimeVersion: detectedVersion,
        dataDir,
        projectDirectory: cwd,
        stateDir: stateDirFor(dshSessionId),
        modelBinding: binding.model,
        hostCatalog,
        createdBindingPending: creating,
        manager,
        cleanup: () => manager.launcher.cleanupSpec(spec),
        onDisposed: () => active.delete(dshSessionId),
        approvalService: loopCtx.approval,
        approvalTimeoutMs,
        maxParallelToolCalls,
        context: loopCtx,
      })
      context.cleanup = () => manager.launcher.cleanupSpec(context.spec)
      context.stream.onStatus = (status, reason) => {
        if (status === 'disconnected' && !context.disposing && !context.disposed) {
          void Promise.resolve(context.approvalBridge?.settleAll('cancelled', { disconnected: true }))
            .catch(() => {})
            .then(() => context.questionBridge?.settleAll?.('cancelled', { disconnected: true }))
            .catch(() => {})
            .then(() => context.runtime?._closeTurn?.({ kind: 'aborted', reason: { kind: 'user' } }))
          context.runtime?._settlePending?.({
            ok: false,
            reason: { kind: 'aborted', reason: { kind: 'user' } },
            error: openCodeError('OPENCODE_SSE_DISCONNECTED', 'OpenCode SDK event stream disconnected', { details: { reason } }),
          })
        }
      }
      await stream.start()
      return context
    } catch (error) {
      try { await stream?.stop?.() } catch { /* ignore */ }
      try { client?.close?.() } catch { /* ignore */ }
      try { await sdk?.close?.() } catch { /* ignore */ }
      await manager.launcher.cleanupSpec(spec)
      if (creating) {
        try { manager.discardModelBinding?.(dshSessionId) } catch { /* best effort */ }
      }
      if (error?.code === 'DRIVER_RESUME_FAILED') throw error
      if (error?.code === 'OPENCODE_MODEL_BINDING_FAILED') throw error
      throw openCodeError(
        'OPENCODE_START_FAILED',
        `OpenCode SDK host failed to start: ${redactText(String(error?.message ?? error), secrets)}`,
        { cause: error },
      )
    }
  }

  function buildLink(context) {
    return {
      runtimeKind: 'opencode',
      nativeSessionId: context.nativeSessionId,
      nativeCwd: context.spec.cwd,
      nativeFormatVersion: context.sdkVersion ?? OPENCODE_SDK_VERSION,
      extra: {
        driverId: context.driverId,
        runtimeId: context.runtimeId,
        runtimeMode: context.runtimeMode ?? 'sdk',
        sdkVersion: context.sdkVersion ?? OPENCODE_SDK_VERSION,
        dshSessionId: context.dshSessionId,
        nativeSessionId: context.nativeSessionId,
        tempDir: context.spec.tempDir,
        // Connection contract. runtimeDataDir is the live launch's temp data
        // dir; durable SQLite state lives in the per-session stateDir and is
        // restored by startSessionRuntime(resume) after a process restart.
        runtimeDataDir: context.dataDir ?? context.spec?.env?.XDG_DATA_HOME ?? (context.spec?.tempDir === undefined ? undefined : path.join(context.spec.tempDir, 'data')),
        projectDirectory: context.projectDirectory ?? context.spec?.cwd,
        modelBinding: summarizeOpenCodeModelBinding(context.modelBinding) ?? {
          providerId: context.modelBinding.providerId,
          modelId: context.modelBinding.modelId,
          secretRef: context.modelBinding.credentials?.secretRef,
        },
      },
    }
  }

  async function disposeFailedHandle(handle, context, inputData) {
    if (handle !== undefined) {
      try {
        await handle.dispose()
        return
      } catch { /* fall through to context cleanup */ }
    }
    try { await context?.dispose?.() } catch { /* best effort */ }
    if (inputData !== undefined) {
      try { await Promise.resolve(inputData.close?.()) } catch { /* best effort */ }
    }
  }

  function buildLazyLink({ dshSessionId, cwd, binding }) {
    return {
      runtimeKind: 'opencode',
      nativeSessionId: null,
      nativeCwd: cwd,
      nativeFormatVersion: OPENCODE_SDK_VERSION,
      extra: {
        driverId,
        runtimeId,
        runtimeMode: 'sdk',
        sdkVersion: OPENCODE_SDK_VERSION,
        dshSessionId,
        nativeSessionId: null,
        lazy: true,
        projectDirectory: cwd,
        modelBinding: summarizeOpenCodeModelBinding(binding.model) ?? {
          providerId: binding.model.providerId,
          modelId: binding.model.modelId,
          secretRef: binding.model.credentials?.secretRef,
        },
      },
    }
  }

  async function createLazyForSession(ownerCtx, options, inputData) {
    const dshSessionId = options.sessionId ?? inputData?.header?.id
    const meta = options.meta ?? (inputData === undefined ? undefined : { cwd: inputData.header?.cwd })
    const cwd = typeof meta?.cwd === 'string' && meta.cwd.length > 0 ? meta.cwd : process.cwd()
    const selection = options.modelSelection ?? normalizeOpenCodeSelection(options.agentOptions)
    let detectedVersion
    try {
      const detected = await manager.detectRuntime(runtimeId, { reuseRecentMs: RUNTIME_DETECTION_REUSE_MS })
      detectedVersion = openCodeDetectedVersion(detected).version
    } catch (error) {
      throw openCodeError('OPENCODE_START_FAILED', `Could not detect OpenCode runtime: ${redactText(String(error?.message ?? error), [])}`, { cause: error })
    }
    let target
    let binding
    try {
      try {
        target = await previewModelSwitch({
          manager, runtimeId, driverId, selection,
          compatibilityOptions: { runtimeVersion: detectedVersion },
          requireVerified: true,
        })
      } catch (error) {
        throw openCodeModelBindingError(error, 'OpenCode model binding preflight failed')
      }
      try {
        await resolveModelSwitchCredential({ manager, target })
      } catch (error) {
        throw openCodeModelBindingError(error, 'OpenCode model binding credential preflight failed')
      }
      try {
        binding = await commitModelSwitch({
          manager, runtimeId, driverId, sessionId: dshSessionId,
          selection, config: target.config, mode: 'create',
        })
      } catch (error) {
        throw openCodeModelBindingError(error, 'OpenCode Model Binding could not be committed')
      }
    } catch (error) {
      throw error
    }
    const bindingCommitted = true
    const lazyLink = buildLazyLink({ dshSessionId, cwd, binding })
    let handle
    let lazy
    try {
      lazy = {
        ctx: { modelBinding: binding.model, projectDirectory: cwd },
        facade: undefined,
        handle: undefined,
        runtime: undefined,
        link: lazyLink,
        starting: undefined,
        disposed: false,
        get activeTurnId() { return this.runtime?.activeTurnId ?? null },
        async _ensure() {
          if (this.runtime !== undefined) return this.runtime
          if (this.disposed) throw openCodeError('OPENCODE_DISPOSED', 'OpenCode runtime is disposed')
          if (this.starting !== undefined) return this.starting
          const pending = this._start().finally(() => { if (this.starting === pending) this.starting = undefined })
          this.starting = pending
          return pending
        },
        async _start() {
          let context
          try {
            context = await startSessionRuntime({
              dshSessionId,
              meta,
              agentOptions: options.agentOptions,
              managerOptions: options,
              precommittedBinding: binding,
            })
            const runtime = new OpenCodeSessionRuntime(context, { executionTimeoutMs })
            context.runtime = runtime
            context.dshHandle = lazy.handle
            context.disposeAgent = () => lazy.handle?.dispose?.()
            context.creationMeta = meta
            context.creationAgentOptions = options.agentOptions
            context.attachFacade(lazy.facade)
            const startedLink = buildLink(context)
            context.link = startedLink
            const previous = sessionLinkFromEvents(lazy.facade.session?.snapshotEvents?.() ?? [])
            const nextLink = buildDriverLink({
              driverId,
              sessionId: dshSessionId,
              bindingMode: previous?.bindingMode ?? 'created',
              driverLink: startedLink,
              header: lazy.facade.session?.header,
              agentOptions: options.agentOptions,
              previous,
            })
            await new SessionLinkStore({ ctx: loopCtx }).write(lazy.facade, nextLink)
            context.link = nextLink
            lazy.link = nextLink
            lazy.context = context
            lazy.runtime = runtime
            lazy.ctx = context
            lazySessions.delete(dshSessionId)
            active.set(dshSessionId, context)
            void context.hostToolBridge.start().catch(() => { /* send awaits and reports the stored failure */ })
            return runtime
          } catch (error) {
            try { await context?.dispose?.() } catch { /* best effort */ }
            throw error
          }
        },
        async send(input) { const runtime = await this._ensure(); return runtime.send(input) },
        async steer(input) { const runtime = await this._ensure(); return runtime.steer(input) },
        async inject(input) { const runtime = await this._ensure(); return runtime.inject(input) },
        async cancel(cause, cancelOptions) {
          if (this.runtime !== undefined) return this.runtime.cancel(cause, cancelOptions)
          return { cancelled: true }
        },
        async dispose() {
          this.disposed = true
          lazySessions.delete(dshSessionId)
          if (this.starting !== undefined) {
            try { await this.starting } catch { /* best effort */ }
          }
          if (this.runtime !== undefined) return this.runtime.dispose()
          return undefined
        },
        snapshot() {
          if (this.runtime !== undefined) return this.runtime.snapshot()
          return {
            driverId,
            runtimeId,
            runtimeMode: 'sdk',
            sdkVersion: OPENCODE_SDK_VERSION,
            dshSessionId,
            nativeSessionId: null,
            sseStatus: 'not_started',
            activeTurnId: null,
            pendingInputs: 0,
            canonicalCount: 0,
            modelBinding: summarizeOpenCodeModelBinding(binding.model) ?? null,
            lazy: true,
          }
        },
      }
      lazySessions.set(dshSessionId, lazy)
      handle = await createExternalAgentHandle({
        loopCtx,
        ownerCtx,
        sessionId: dshSessionId,
        meta,
        agentOptions: options.agentOptions,
        source: 'startup',
        driverRuntime: lazy,
        driverId,
        link: lazyLink,
        signal: options.signal,
        data: inputData,
        prepareMode: 'create',
        modelController: (facade) => new OpenCodeModelSelectionController({
          facade,
          initialSelection: initialOpenCodeModelSelection(binding),
        }),
      })
      lazy.handle = handle
      lazy.facade = handle.agent
      const flushed = await manager.flushModelBinding?.(handle.agent)
      if (flushed !== true) {
        throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode Model Binding was not persisted to the DSH Session')
      }
      return { ...handle, link: lazyLink, originalHandle: handle, lazy: true }
    } catch (error) {
      if (bindingCommitted) {
        try { manager.discardModelBinding?.(dshSessionId) } catch { /* best effort */ }
      }
      lazySessions.delete(dshSessionId)
      await disposeFailedHandle(handle, lazy ?? { dispose: async () => {} }, inputData)
      throw error
    }
  }

  async function createForSession(ownerCtx, options, inputData, behavior = {}) {
    const dshSessionId = options.sessionId ?? inputData?.header?.id
    const meta = options.meta ?? (inputData === undefined ? undefined : { cwd: inputData.header?.cwd })
    const context = await startSessionRuntime({ dshSessionId, meta, agentOptions: options.agentOptions, managerOptions: options })
    const runtime = new OpenCodeSessionRuntime(context, { executionTimeoutMs })
    context.runtime = runtime
    const link = buildLink(context)
    context.link = link
    let handle
    try {
      handle = await createExternalAgentHandle({
        loopCtx,
        ownerCtx,
        sessionId: dshSessionId,
        meta,
        agentOptions: options.agentOptions,
        source: 'startup',
        driverRuntime: runtime,
        driverId,
        link,
        signal: options.signal,
        data: inputData,
        prepareMode: inputData === undefined ? 'create' : 'create',
        modelController: (facade) => new OpenCodeModelSelectionController({
          facade,
          initialSelection: initialOpenCodeModelSelection(context.modelBinding),
        }),
      })
      context.dshHandle = handle
      context.disposeAgent = () => handle.dispose()
      context.creationMeta = meta
      context.creationAgentOptions = options.agentOptions
      context.attachFacade(handle.agent)
      const flushed = await manager.flushModelBinding?.(handle.agent)
      if (flushed !== true) {
        throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode Model Binding was not persisted to the DSH Session')
      }
      // B2.3.2: start Host Tool discovery before publishing the session runtime.
      // Failure disposes the whole external context in the catch below. A
      // blank-session rebind instead starts it in the background (the Session is
      // already published): waiting for the MCP handshake there dominated the
      // driver-switch latency, and the first send() awaits the same start promise.
      if (behavior.deferHostToolBridgeStart === true) {
        void context.hostToolBridge.start().catch(() => { /* send() reports the stored failure */ })
      } else {
        await context.hostToolBridge.start()
      }
      active.set(dshSessionId, context)
      return { ...handle, link, originalHandle: handle }
    } catch (error) {
      if (context?.createdBindingPending === true) {
        try { manager.discardModelBinding?.(dshSessionId) } catch { /* best effort */ }
      }
      await disposeFailedHandle(handle, context, inputData)
      throw error
    }
  }

  /** Re-publish a live DSH facade over a detached in-process OpenCode runtime. */
  async function reattachDetached(ownerCtx, parked, inputData, options) {
    const sessionId = parked.dshSessionId
    const link = buildLink(parked)
    parked.link = link
    let handle
    try {
      handle = await createExternalAgentHandle({
        loopCtx,
        ownerCtx,
        sessionId,
        meta: parked.creationMeta ?? { cwd: parked.projectDirectory ?? parked.spec?.cwd },
        agentOptions: parked.creationAgentOptions,
        source: 'resume',
        driverRuntime: parked.runtime,
        driverId,
        link,
        signal: options?.signal,
        data: inputData,
        prepareMode: 'restore',
        modelController: (facade) => new OpenCodeModelSelectionController({
          facade,
          initialSelection: initialOpenCodeModelSelection(parked.modelBinding),
        }),
      })
      parked.dshHandle = handle
      parked.disposeAgent = () => handle.dispose()
      parked.attachFacade(handle.agent)
      await parked.hostToolBridge.start()
    } catch (error) {
      await disposeFailedHandle(handle, parked, inputData)
      detached.delete(sessionId)
      parked.facade = undefined
      parked.dshHandle = undefined
      throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode reattach failed: ' + String(error?.message ?? error), {
        details: { sessionId, cause: error?.code },
      })
    }
    detached.delete(sessionId)
    active.set(sessionId, parked)
    return { agent: parked.facade, runtime: parked.runtime, link: buildLink(parked), dispose: () => parked.dispose() }
  }

  /** Restore an OpenCode session after a DSH process restart from durable SQLite state. */
  async function restoreFromPersisted(ownerCtx, options, link) {
    const sessionId = options.resumeSessionId
    const nativeSessionId = link?.nativeSessionId
    const lazyLink = nativeSessionId === null
    if (link === undefined || link === null || link.runtimeKind !== 'opencode'
      || (!lazyLink && (typeof nativeSessionId !== 'string' || !nativeSessionId.startsWith('ses_')))) {
      throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode resume link is missing its native session', {
        details: { sessionId, linkDriverId: link?.driverId, runtimeKind: link?.runtimeKind },
      })
    }
    if (link.dshSessionId !== undefined && link.dshSessionId !== sessionId) {
      throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode resume link belongs to another Session', {
        details: { sessionId, linkDshSessionId: link.dshSessionId },
      })
    }
    const meta = { cwd: link.nativeCwd ?? link.extra?.projectDirectory ?? process.cwd() }
    let data
    try {
      data = await loopCtx.sessionData.open(sessionId, { mode: 'write', signal: options.signal })
    } catch (error) {
      throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode resumed SessionData could not be opened: ' + String(error?.message ?? error), {
        cause: error, details: { sessionId },
      })
    }
    const stateDb = path.join(stateDirFor(sessionId), 'opencode.db')
    if (lazyLink || !fs.existsSync(stateDb)) {
      let blank = false
      try {
        const events = typeof data.snapshotEvents === 'function' ? data.snapshotEvents() : []
        blank = Array.isArray(events) && !events.some((event) => event.type === 'turn/start')
      } catch { /* treat as non-blank */ }
      if (!blank) {
        await Promise.resolve(data.close?.()).catch(() => {})
        throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode native session data is unavailable for this Session', {
          details: { sessionId, nativeSessionId, persistedStateDir: stateDirFor(sessionId) },
        })
      }
      // Blank draft from before durable state existed: there is no conversation
      // to preserve, so start a fresh native session for the same DSH draft.
      try {
        return await createForSession(ownerCtx, { ...options, sessionId }, data)
      } catch (error) {
        await Promise.resolve(data.close?.()).catch(() => {})
        if (error?.code?.startsWith?.('DRIVER_')) throw error
        throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode blank-session recovery failed: ' + String(error?.message ?? error), {
          cause: error, details: { sessionId },
        })
      }
    }
    let context
    try {
      context = await startSessionRuntime({
        dshSessionId: sessionId,
        meta,
        agentOptions: options.agentOptions,
        managerOptions: options,
        resume: { nativeSessionId },
      })
    } catch (error) {
      await Promise.resolve(data.close?.()).catch(() => {})
      if (error instanceof DriverResumeFailedError) throw error
      throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode SDK host restore failed: ' + String(error?.message ?? error), {
        cause: error,
        details: { sessionId, nativeSessionId },
      })
    }
    const runtime = new OpenCodeSessionRuntime(context, { executionTimeoutMs })
    context.runtime = runtime
    const restoredLink = buildLink(context)
    context.link = restoredLink
    let handle
    try {
      handle = await createExternalAgentHandle({
        loopCtx,
        ownerCtx,
        sessionId,
        meta,
        agentOptions: options.agentOptions,
        source: 'resume',
        driverRuntime: runtime,
        driverId,
        link: restoredLink,
        signal: options.signal,
        data,
        prepareMode: 'restore',
        setup: options.setup,
        modelController: (facade) => new OpenCodeModelSelectionController({
          facade,
          initialSelection: initialOpenCodeModelSelection(context.modelBinding),
        }),
      })
      context.dshHandle = handle
      context.disposeAgent = () => handle.dispose()
      context.creationMeta = meta
      context.creationAgentOptions = options.agentOptions
      context.attachFacade(handle.agent)
      // Continue the DSH turn numbering: prompt ids embed the turn number and
      // OpenCode treats a repeated msg_ id as an idempotent duplicate (no run).
      runtime.turnCounter = handle.agent.session.snapshotEvents().filter((event) => event.type === 'turn/start').length
      const flushed = await manager.flushModelBinding?.(handle.agent)
      if (flushed !== true) {
        throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode model binding was not persisted during restore')
      }
      await context.hostToolBridge.start()
      active.set(sessionId, context)
      return { ...handle, link: restoredLink, originalHandle: handle }
    } catch (error) {
      await disposeFailedHandle(handle, context, data)
      throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode session restore failed: ' + String(error?.message ?? error), {
        cause: error, details: { sessionId, nativeSessionId, code: error?.code },
      })
    }
  }

  /**
   * In-process detach: tear down the DSH facade but keep the embedded SDK host,
   * event stream and native session alive for a later resume() in this process.
   * A resume in a new process restores from the durable state dir instead.
   */
  async function detachSession(sessionId) {
    const live = active.get(sessionId)
    if (live === undefined || live.facade === undefined) {
      throw openCodeError('OPENCODE_NOT_ATTACHED', 'OpenCode session is not attached in this process', { details: { sessionId } })
    }
    if (live.runtime?.activeTurnId !== null && live.runtime?.activeTurnId !== undefined) {
      throw openCodeError('OPENCODE_SESSION_BUSY', 'OpenCode session has an active turn and cannot detach', { details: { sessionId } })
    }
    live.detaching = true
    try {
      if (live.dshHandle !== undefined) await live.dshHandle.dispose()
      live.dshHandle = undefined
      live.disposeAgent = undefined
      try { await live.approvalBridge?.dispose() } catch { /* ignore */ }
      try { await live.questionBridge?.dispose() } catch { /* ignore */ }
      try { await live.hostToolBridge?.dispose() } catch { /* ignore */ }
      live.facade = undefined
      active.delete(sessionId)
      detached.set(sessionId, live)
      return {
        detached: true,
        sessionId,
        nativeSessionId: live.nativeSessionId,
        runtimeMode: live.runtimeMode ?? 'sdk',
        sdkVersion: live.sdkVersion,
      }
    } catch (error) {
      live.detaching = false
      throw error
    } finally {
      live.detaching = false
    }
  }

  return {
    manifest: openCodeManifest({ driverId }),

    async createAgent(ownerCtx, options) {
      return createForSession(ownerCtx, options, undefined)
    },

    async resume(ownerCtx, options, context) {
      const sessionId = options.resumeSessionId
      const live = active.get(sessionId)
      if (live !== undefined && live.facade !== undefined) {
        return { agent: live.facade, runtime: live.runtime, link: buildLink(live), dispose: () => live.dispose() }
      }
      const parked = detached.get(sessionId)
      if (parked === undefined) return restoreFromPersisted(ownerCtx, options, context?.link)
      // Verify the native session actually exists through the API, never by PID.
      let native
      try {
        native = await parked.client.getSession(parked.nativeSessionId)
      } catch (error) {
        throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode native session could not be verified: ' + String(error?.message ?? error), {
          details: { sessionId, nativeSessionId: parked.nativeSessionId },
        })
      }
      const info = native?.json?.data
      if (info === undefined || info.id !== parked.nativeSessionId) {
        throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode native session identity mismatch', {
          details: { sessionId, nativeSessionId: parked.nativeSessionId, observed: info?.id },
        })
      }
      let data
      try {
        data = await loopCtx.sessionData.open(sessionId, { mode: 'write', signal: options.signal })
      } catch (error) {
        throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode resumed SessionData could not be opened: ' + String(error?.message ?? error), {
          details: { sessionId },
        })
      }
      return reattachDetached(ownerCtx, parked, data, options)
    },

    /** Explicit in-process detach (see detachSession above). Not part of the v0.1 contract. */
    detachSession,

    async createFromData(ownerCtx, data, options, context) {
      if (options?.mode === 'restore') {
        const sessionId = data?.header?.id
        const live = active.get(sessionId)
        if (live === undefined || live.facade === undefined) {
          await data.close?.().catch(() => {})
          throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode restore from stored data is deferred to M3-C', { details: { sessionId, linkDriverId: context?.link?.driverId } })
        }
        return { agent: live.facade, runtime: live.runtime, link: buildLink(live), dispose: () => live.dispose() }
      }
      return createLazyForSession(
        ownerCtx,
        { sessionId: data.header?.id, meta: { cwd: data.header?.cwd }, agentOptions: options?.agentOptions },
        data,
      )
    },

    async dispose() {
      const activeContexts = [...active.values()]
      const detachedContexts = [...detached.values()]
      const lazies = [...lazySessions.values()]
      active.clear()
      detached.clear()
      lazySessions.clear()
      await Promise.allSettled([
        ...activeContexts.map((item) => (
          typeof item.disposeAgent === 'function' ? item.disposeAgent() : item.dispose()
        )),
        // A detached context has no live DSH facade left; dispose its embedded
        // host directly instead of replaying the already-disposed handle.
        ...detachedContexts.map((item) => item.dispose()),
        ...lazies.map((item) => item.handle?.dispose?.() ?? item.dispose?.()),
      ])
    },

    /** Diagnostics used by tests; not part of the Driver contract. */
    inspect() {
      return {
        activeSessions: active.size,
        detachedSessions: detached.size,
        driverId, runtimeId,
        sessions: [...active.values()].map((item) => item.runtime.snapshot()),
      }
    },
  }
}

/** Standard Agent Driver implementation for OpenCode embedded SDK (inherits StandardAgentDriver). */
export class OpenCodeDriver extends StandardAgentDriver {
  constructor(options = {}) {
    const implementation = buildOpenCodeDriver(options)
    super({
      manifest: implementation.manifest,
      driverId: options.driverId ?? OPENCODE_DRIVER_ID,
      runtimeId: options.runtimeId ?? OPENCODE_RUNTIME_ID,
      loopCtx: options.loopCtx ?? options.manager?.ctx,
      manager: options.manager,
      implementation,
    })
  }

  /** OpenCode-specific in-process detach hook (not part of the v0.1 Driver contract). */
  detachSession(sessionId) {
    return this._implementation.detachSession(sessionId)
  }
}

export function createOpenCodeDriver(options = {}) {
  return new OpenCodeDriver(options)
}
