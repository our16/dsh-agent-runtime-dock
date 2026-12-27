/**
 * Claude Driver (M4-L1): one DSH Session bound to one Claude Agent SDK
 * session, using the official `@anthropic-ai/claude-agent-sdk` `query()` API.
 *
 * The driver reuses the shared ExternalAgentFacade, DSH SessionStore and
 * Scope lifecycle. Claude Code authentication is owned by the official SDK /
 * Claude Code itself; this driver never reads, stores or logs credentials.
 * DSH ApprovalService is the sole approval authority for native tool calls.
 */

import { randomUUID } from 'node:crypto'
import { createExternalAgentHandle } from '../../runtime/external-agent-facade.mjs'
import { DriverResumeFailedError } from '../../errors.mjs'
import { SESSION_LINK_VERSION, sessionLinkFromEvents } from '../../link.mjs'
import { MODEL_BINDING_VERSION } from '../../management/model-binding.mjs'
import {
  claudeManifest,
  CLAUDE_DRIVER_ID,
  CLAUDE_RUNTIME_ID,
  CLAUDE_RUNTIME_KIND,
  CLAUDE_SDK_VERSION,
  CLAUDE_TESTED_VERSIONS,
} from './capabilities.mjs'
import { ClaudeSdkClient } from './sdk-client.mjs'
import { ClaudeDshEventProjection, ClaudeEventAdapter } from './event-adapter.mjs'
import { ClaudeApprovalBridge } from './approval-bridge.mjs'
import { ClaudeQuestionBridge } from './question-bridge.mjs'
import { resolveClaudeExtensions } from './extensions.mjs'
import { ClaudeSessionRuntime } from './session.mjs'
import { StandardAgentDriver } from '../standard-driver.mjs'
import { claudeError, redactClaudeText, sanitizeClaudeCause } from './errors.mjs'
import {
  assertClaudeModelConfigInputs,
  buildClaudeTurnLaunch,
  claudeSelectionMatchesBinding,
  extractClaudeExtraEnv,
  normalizeClaudeSelection,
  preflightClaudeModelBinding,
  summarizeClaudeModelBinding,
  switchClaudeModelBinding,
} from './model-binding.mjs'
import { ClaudeModelSelectionController, initialClaudeModelSelection } from './model-selection.mjs'
import { modelConfigFingerprint } from '../../management/model-switch.mjs'

// Long autonomous turns may run for hours; no overall turn timeout by default.
// Callers can still opt into a hard bound with a positive
// claude.executionTimeoutMs (milliseconds).
const DEFAULT_EXECUTION_TIMEOUT_MS = 0

/** All per-Session Runtime resources are owned by this context, never globals. */
class ClaudeRuntimeContext {
  constructor(input) {
    this.dshSessionId = input.dshSessionId
    this.driverId = input.driverId
    this.runtimeId = input.runtimeId
    this.nativeSessionId = input.nativeSessionId
    this.sessionEstablished = input.sessionEstablished === true
    this.cwd = input.cwd
    this.modelBinding = input.modelBinding
    this.modelConfig = input.modelConfig
    this.manager = input.manager
    this.extraEnv = input.extraEnv ?? {}
    this.configuredMcpServers = input.configuredMcpServers ?? {}
    this.model = input.modelBinding?.model?.modelId
    this.sdkClient = input.sdkClient
    this.approvalService = input.approvalService
    this.approvalTimeoutMs = input.approvalTimeoutMs
    this.context = input.context
    this.onDisposed = input.onDisposed
    this.onCanonical = undefined
    this.facade = undefined
    this.projection = undefined
    this.adapter = undefined
    this.approvalBridge = undefined
    this.questionBridge = undefined
    this.questionTimeoutMs = input.questionTimeoutMs
    this.hostToolTurn = undefined
    this.runtime = undefined
    this.link = undefined
    this.observedVersion = undefined
    this.observedModel = undefined
    this.disposing = false
    this.disposed = false
    this.disposePromise = undefined
  }

  attachFacade(facade) {
    this.facade = facade
    this.projection = new ClaudeDshEventProjection({
      session: facade.session,
      dispatch: facade.dispatch,
      provider: this.modelBinding?.model?.providerId ?? 'anthropic',
      model: this.model ?? 'claude',
    })
    this.adapter = new ClaudeEventAdapter({
      sessionId: this.dshSessionId,
      driverId: this.driverId,
      nativeSessionId: this.nativeSessionId,
      projection: this.projection,
      autoBoundaries: true,
      onCanonical: this.onCanonical,
    })
    this.questionBridge = new ClaudeQuestionBridge({
      ctx: facade.ctx ?? this.context,
      agent: facade,
      adapter: this.adapter,
      dshSessionId: this.dshSessionId,
      timeoutMs: this.questionTimeoutMs,
    })
    this.approvalBridge = new ClaudeApprovalBridge({
      adapter: this.adapter,
      facade,
      approval: this.approvalService,
      context: this.context,
      dshSessionId: this.dshSessionId,
      nativeSessionId: this.nativeSessionId,
      timeoutMs: this.approvalTimeoutMs,
      questionBridge: this.questionBridge,
    })
    return this
  }

  _applyModelBinding(binding, config) {
    this.modelBinding = binding
    this.modelConfig = config
    this.model = binding?.model?.modelId
    const summary = summarizeClaudeModelBinding(binding)
    if (this.link?.extra !== undefined) {
      if (summary === undefined) delete this.link.extra.modelBinding
      else this.link.extra.modelBinding = summary
    }
    if (this.projection !== undefined) {
      if (typeof binding?.model?.providerId === 'string') this.projection.provider = binding.model.providerId
      if (typeof binding?.model?.modelId === 'string') this.projection.model = binding.model.modelId
    }
  }

  /**
   * Build the transient per-turn SDK launch from the frozen Session binding.
   * A recorded Session selection is validated and switched at this next-turn
   * preflight only; a failed switch never mutates the current binding. The
   * credential is resolved only here, immediately before a query starts.
   */
  async createModelLaunch() {
    const controller = this.facade?.model
    let selection = controller?.current?.()
    // Explicit Binding config refresh (O7): a newer committed snapshot with the
    // same selection must be applied before building this turn launch. Adopt it
    // only when no pending in-process selection differs from the live binding.
    let latestBinding
    try {
      latestBinding = await this.manager?.getModelBinding?.(this.dshSessionId)
    } catch { latestBinding = undefined }
    if (latestBinding !== undefined && latestBinding !== null
      && !sameClaudeModelConfig(this.modelBinding, latestBinding)) {
      const hasPendingSelection = selection !== undefined && !claudeSelectionMatchesBinding(this.modelBinding, selection)
      if (!hasPendingSelection) {
        controller?.adoptBindingSelection?.(initialClaudeModelSelection(latestBinding))
        this._applyModelBinding(latestBinding, {
          ...latestBinding.model,
          credentials: { ...(latestBinding.model.credentials ?? {}), configured: true },
        })
        selection = controller?.current?.()
      }
    }
    if (selection !== undefined && !claudeSelectionMatchesBinding(this.modelBinding, selection)) {
      const switched = await switchClaudeModelBinding({
        manager: this.manager,
        runtimeId: this.runtimeId,
        driverId: this.driverId,
        sessionId: this.dshSessionId,
        selection,
        baseEnv: process.env,
        extraEnv: this.extraEnv,
      })
      this._applyModelBinding(switched.binding, switched.config)
      return switched.launch
    }
    return buildClaudeTurnLaunch({
      manager: this.manager,
      runtimeId: this.runtimeId,
      config: this.modelConfig,
      baseEnv: process.env,
      extraEnv: this.extraEnv,
    })
  }

  dispose() {
    if (this.disposePromise === undefined) this.disposePromise = this._disposeOnce()
    return this.disposePromise
  }

  async _disposeOnce() {
    if (this.disposed) return
    this.disposing = true
    if (this.runtime?.cancelForDispose !== undefined) {
      await Promise.race([
        Promise.resolve(this.runtime.cancelForDispose()).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ])
    }
    try { await this.approvalBridge?.dispose() } catch { /* ignore */ }
    try { await this.questionBridge?.dispose() } catch { /* ignore */ }
    try { await this.sdkClient?.close() } catch { /* ignore */ }
    this.disposed = true
    try { this.onDisposed?.() } catch { /* ignore */ }
  }
}

function buildLink(context) {
  const modelBinding = summarizeClaudeModelBinding(context.modelBinding)
  return {
    runtimeKind: CLAUDE_RUNTIME_KIND,
    nativeSessionId: context.nativeSessionId,
    nativeCwd: context.cwd,
    nativeFormatVersion: CLAUDE_TESTED_VERSIONS[0],
    extra: {
      driverId: context.driverId,
      runtimeId: context.runtimeId,
      dshSessionId: context.dshSessionId,
      nativeSessionId: context.nativeSessionId,
      sdkVersion: CLAUDE_SDK_VERSION,
      ...(modelBinding === undefined ? {} : { modelBinding }),
    },
  }
}

function defaultCwd(meta) {
  return typeof meta?.cwd === 'string' && meta.cwd.length > 0 ? meta.cwd : process.cwd()
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether two committed binding snapshots carry the same effective model config. */
function sameClaudeModelConfig(leftBinding, rightBinding) {
  const left = leftBinding?.model
  const right = rightBinding?.model
  if (left === undefined || left === null) return right === undefined || right === null
  if (right === undefined || right === null) return false
  return modelConfigFingerprint(left) === modelConfigFingerprint(right)
    && (left.credentials?.secretRef ?? null) === (right.credentials?.secretRef ?? null)
}

function attachCleanupFailure(error, cleanupFailure) {
  if (cleanupFailure === undefined || error === null || typeof error !== 'object') return
  const safeCleanup = sanitizeClaudeCause(cleanupFailure)
  try {
    error.cleanupError = safeCleanup
    error.details = {
      ...(error.details ?? {}),
      cleanupFailed: true,
      ...(safeCleanup?.code === undefined ? {} : { cleanupCauseCode: safeCleanup.code }),
    }
  } catch { /* diagnostics are best effort */ }
}

function resumeFailed(sessionId, message, cause) {
  return new DriverResumeFailedError(
    'DRIVER_RESUME_FAILED: ' + redactClaudeText(message),
    {
      ...(cause === undefined ? {} : { cause: sanitizeClaudeCause(cause) }),
      details: {
        sessionId,
        ...(typeof cause?.code === 'string' && cause.code.length > 0 ? { causeCode: cause.code } : {}),
      },
    },
  )
}

/**
 * Create one Claude Driver bound to the DSH host loop context.
 *
 * `sdk` is injectable so deterministic contract tests can supply a fake
 * official-SDK shape without pretending to be the real SDK in acceptance runs.
 */
function buildClaudeDriver(options = {}) {
  const loopCtx = options.loopCtx ?? options.manager?.ctx
  if (loopCtx === undefined || loopCtx === null) {
    throw new TypeError('createClaudeDriver() requires loopCtx (the host Cordis context)')
  }
  const driverId = options.driverId ?? CLAUDE_DRIVER_ID
  const runtimeId = options.runtimeId ?? CLAUDE_RUNTIME_ID
  const manager = options.manager
  const active = new Map()
  const executionTimeoutMs = options.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS
  const approvalTimeoutMs = options.approvalTimeoutMs
  const hostToolDrainTimeoutMs = options.hostToolDrainTimeoutMs
  const hostToolMaxParallelToolCalls = options.hostToolMaxParallelToolCalls
  const injectedSdk = options.sdk
  const driverModel = typeof options.model === 'string' && options.model.length > 0 ? options.model : undefined
  const rawQueryOptions = options.queryOptions !== undefined && typeof options.queryOptions === 'object' && options.queryOptions !== null
    ? options.queryOptions
    : {}
  const extraEnv = extractClaudeExtraEnv(rawQueryOptions.env)
  const steerTimeoutMs = options.steerTimeoutMs ?? rawQueryOptions.steerTimeoutMs
  const questionTimeoutMs = options.questionTimeoutMs ?? rawQueryOptions.questionTimeoutMs
  const defaults = {
    cwd: undefined,
    permissionMode: options.permissionMode ?? 'default',
    settingSources: Array.isArray(options.settingSources) ? options.settingSources : [],
    includePartialMessages: options.includePartialMessages !== false,
    ...rawQueryOptions,
  }
  // Model/auth configuration comes only from DSH Model Binding. Conflicting
  // driver/queryOptions model fields are rejected during Session create below;
  // non-model queryOptions continue to pass through. The child env is built
  // per turn from process.env + non-reserved extraEnv + adapter env.
  delete defaults.model
  delete defaults.effort
  delete defaults.thinking
  delete defaults.env
  delete defaults.steerTimeoutMs
  delete defaults.questionTimeoutMs

  async function createForSession(ownerCtx, sessionOptions, inputData) {
    const dshSessionId = sessionOptions.sessionId ?? inputData?.header?.id
    if (typeof dshSessionId !== 'string' || dshSessionId.length === 0) {
      throw new TypeError('Claude Driver createAgent() requires a sessionId')
    }
    assertClaudeModelConfigInputs({
      driverModel,
      queryOptions: rawQueryOptions,
      agentOptions: sessionOptions.agentOptions,
    })
    const selection = normalizeClaudeSelection(sessionOptions.agentOptions)
    const meta = sessionOptions.meta ?? (inputData === undefined ? undefined : { cwd: inputData.header?.cwd })
    const cwd = defaultCwd(meta)

    // Preflight (resolve DSH config -> adapter compatibility -> credential ->
    // SDK launch -> commit binding) happens before any SDK/DSH Session resource
    // is created. A failure here never publishes an Agent or starts a query.
    let preflight
    try {
      preflight = await preflightClaudeModelBinding({
        manager,
        runtimeId,
        driverId,
        sessionId: dshSessionId,
        selection,
        baseEnv: process.env,
        extraEnv,
      })
    } catch (error) {
      try { manager?.discardModelBinding?.(dshSessionId) } catch { /* best effort */ }
      throw error
    }

    const sdkClient = new ClaudeSdkClient({
      sdk: injectedSdk,
      defaults: { ...defaults, cwd },
      onStderr: (chunk) => {
        // Stderr is bounded and exact-secret redacted by ClaudeSdkClient.
        try { sessionOptions.onStderr?.(chunk) } catch { /* contained */ }
      },
    })
    let context
    let handle
    let bindingFlushed = false
    try {
      const configuredExtensions = resolveClaudeExtensions({
        settingSources: defaults.settingSources,
        hooks: defaults.hooks,
        mcpServers: defaults.mcpServers,
        plugins: defaults.plugins,
        cwd,
      })
      await sdkClient.start()
      const nativeSessionId = randomUUID()
      context = new ClaudeRuntimeContext({
        dshSessionId,
        driverId,
        runtimeId,
        nativeSessionId,
        cwd,
        modelBinding: preflight.binding,
        modelConfig: preflight.config,
        manager,
        extraEnv,
        sdkClient,
        configuredMcpServers: configuredExtensions.mcpServers ?? {},
        approvalService: loopCtx.approval,
        approvalTimeoutMs,
        questionTimeoutMs,
        context: loopCtx,
        onDisposed: () => active.delete(dshSessionId),
      })
      const runtime = new ClaudeSessionRuntime(context, {
        executionTimeoutMs,
        ...(steerTimeoutMs === undefined ? {} : { steerTimeoutMs }),
        ...(hostToolDrainTimeoutMs === undefined ? {} : { hostToolDrainTimeoutMs }),
        ...(hostToolMaxParallelToolCalls === undefined ? {} : { hostToolMaxParallelToolCalls }),
      })
      context.runtime = runtime
      const link = buildLink(context)
      context.link = link
      handle = await createExternalAgentHandle({
        loopCtx,
        ownerCtx,
        sessionId: dshSessionId,
        meta,
        agentOptions: sessionOptions.agentOptions,
        source: 'startup',
        driverRuntime: runtime,
        driverId,
        link,
        signal: sessionOptions.signal,
        data: inputData,
        prepareMode: 'create',
        setup: sessionOptions.setup,
        modelController: (facade) => new ClaudeModelSelectionController({
          facade,
          initialSelection: initialClaudeModelSelection(preflight.binding),
        }),
      })
      context.attachFacade(handle.agent)
      try {
        const flushed = await manager?.flushModelBinding?.(handle.agent)
        if (flushed !== true) {
          throw claudeError(
            'CLAUDE_MODEL_BINDING_FAILED',
            'Claude Model Binding was not persisted to the DSH Session',
            { details: { causeCode: 'MODEL_BINDING_PERSIST_FAILED' } },
          )
        }
        bindingFlushed = true
      } catch (error) {
        if (error?.code === 'CLAUDE_MODEL_BINDING_FAILED') throw error
        throw claudeError(
          'CLAUDE_MODEL_BINDING_FAILED',
          redactClaudeText('Claude Model Binding could not be persisted to the DSH Session: ' + (error?.message ?? error)),
          {
            cause: sanitizeClaudeCause(error),
            details: { causeCode: 'MODEL_BINDING_PERSIST_FAILED' },
          },
        )
      }
      // Full agent teardown (facade dispose -> runtime dispose -> context
      // dispose + DSH detach/close) for driver-level disposal.
      context.disposeAgent = () => handle.dispose()
      active.set(dshSessionId, context)
      return { ...handle, link, originalHandle: handle }
    } catch (error) {
      let cleanupFailure
      if (handle !== undefined) {
        try { await handle.dispose() } catch (failure) { cleanupFailure = failure }
      } else {
        try { await context?.dispose() } catch (failure) { cleanupFailure = failure }
        if (inputData !== undefined) {
          try { await Promise.resolve(inputData.close?.()) } catch (failure) { cleanupFailure ??= failure }
        }
      }
      if (!bindingFlushed) {
        try { manager?.discardModelBinding?.(dshSessionId) } catch { /* best effort */ }
      }
      if (cleanupFailure !== undefined) attachCleanupFailure(error, cleanupFailure)
      throw error
    }
  }

  function liveReattach(sessionId) {
    const live = active.get(sessionId)
    if (live === undefined || live.facade === undefined) return undefined
    return {
      agent: live.facade,
      runtime: live.runtime,
      link: buildLink(live),
      dispose: () => live.dispose(),
    }
  }

  function validateResumeLink(link, sessionId) {
    if (!isPlainObject(link) || link.version !== SESSION_LINK_VERSION) {
      throw resumeFailed(sessionId, 'Claude resume requires a persisted versioned Session link')
    }
    if (link.dshSessionId !== sessionId) {
      throw resumeFailed(sessionId, `Claude resume link belongs to session "${String(link.dshSessionId)}"`)
    }
    if (link.runtimeKind !== CLAUDE_RUNTIME_KIND) {
      throw resumeFailed(sessionId, `Claude resume link runtime "${String(link.runtimeKind)}" does not match "${CLAUDE_RUNTIME_KIND}"`)
    }
    if (typeof link.nativeSessionId !== 'string' || link.nativeSessionId.length === 0) {
      throw resumeFailed(sessionId, 'Claude resume link is missing nativeSessionId')
    }
    return link
  }

  async function restoreFromData(ownerCtx, inputData, sessionOptions, resumeLink) {
    const sessionId = inputData?.header?.id ?? resumeLink?.dshSessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      await Promise.resolve(inputData?.close?.()).catch(() => {})
      throw resumeFailed(String(sessionId), 'Claude resume requires a session id')
    }
    let data = inputData
    let dataPassed = false
    let context
    let handle
    let bindingFlushed = false
    let bindingPending = false
    const closeInput = async () => {
      if (data !== undefined) {
        try { await Promise.resolve(data.close?.()) } catch { /* caller owns cleanup diagnostics */ }
      }
    }
    try {
      const resumedLink = validateResumeLink(resumeLink, sessionId)
      if (manager === null || typeof manager !== 'object' || typeof manager.getModelBinding !== 'function') {
        throw new Error('DSH Model Binding store is unavailable for Claude resume')
      }
      let existingBinding
      try {
        existingBinding = await manager.getModelBinding(sessionId)
      } catch (error) {
        throw new Error('persisted Claude model binding is invalid: ' + (error?.message ?? error))
      }
      if (existingBinding === undefined) {
        throw new Error('no persisted Claude model binding exists for this Session')
      }
      if (existingBinding.version !== MODEL_BINDING_VERSION) {
        throw new Error(`unsupported persisted Claude model binding version ${String(existingBinding.version)}`)
      }
      let resolved
      try {
        resolved = await manager.resolveModelForSession({
          sessionId,
          runtimeId,
          driverId,
          mode: 'resume',
        })
      } catch (error) {
        throw new Error('DSH model binding is not compatible with the Claude runtime: ' + (error?.message ?? error))
      }
      const binding = resolved?.binding
      if (!isPlainObject(binding) || !isPlainObject(binding.model) || binding.version !== MODEL_BINDING_VERSION) {
        throw new Error('DSH model binding resume returned no supported versioned binding snapshot')
      }
      bindingPending = true
      const summary = summarizeClaudeModelBinding(binding)
      if (summary === undefined) throw new Error('persisted Claude model binding has no valid model summary')
      const modelConfig = {
        ...binding.model,
        credentials: { ...(binding.model.credentials ?? {}), configured: true },
      }
      // Validate credentials/SDK mapping before publishing a resumed Agent.
      await buildClaudeTurnLaunch({
        manager,
        runtimeId,
        config: modelConfig,
        baseEnv: process.env,
        extraEnv,
      })

      const cwd = defaultCwd({ cwd: data?.header?.cwd ?? resumedLink.nativeCwd })
      const sdkClient = new ClaudeSdkClient({
        sdk: injectedSdk,
        defaults: { ...defaults, cwd },
        onStderr: (chunk) => {
          try { sessionOptions?.onStderr?.(chunk) } catch { /* contained */ }
        },
      })
      const configuredExtensions = resolveClaudeExtensions({
        settingSources: defaults.settingSources,
        hooks: defaults.hooks,
        mcpServers: defaults.mcpServers,
        plugins: defaults.plugins,
        cwd,
      })
      await sdkClient.start()
      context = new ClaudeRuntimeContext({
        dshSessionId: sessionId,
        driverId,
        runtimeId,
        nativeSessionId: resumedLink.nativeSessionId,
        sessionEstablished: true,
        cwd,
        modelBinding: binding,
        modelConfig,
        manager,
        extraEnv,
        sdkClient,
        configuredMcpServers: configuredExtensions.mcpServers ?? {},
        approvalService: loopCtx.approval,
        approvalTimeoutMs,
        questionTimeoutMs,
        context: loopCtx,
        onDisposed: () => active.delete(sessionId),
      })
      const runtime = new ClaudeSessionRuntime(context, {
        executionTimeoutMs,
        ...(steerTimeoutMs === undefined ? {} : { steerTimeoutMs }),
        ...(hostToolDrainTimeoutMs === undefined ? {} : { hostToolDrainTimeoutMs }),
        ...(hostToolMaxParallelToolCalls === undefined ? {} : { hostToolMaxParallelToolCalls }),
      })
      context.runtime = runtime
      const link = buildLink(context)
      context.link = link
      dataPassed = true
      handle = await createExternalAgentHandle({
        loopCtx,
        ownerCtx,
        sessionId,
        meta: { cwd },
        agentOptions: sessionOptions?.agentOptions,
        source: 'resume',
        driverRuntime: runtime,
        driverId,
        link,
        signal: sessionOptions?.signal,
        data,
        prepareMode: 'restore',
        setup: sessionOptions?.setup,
        modelController: (facade) => new ClaudeModelSelectionController({
          facade,
          initialSelection: initialClaudeModelSelection(binding),
        }),
      })
      data = undefined // handle owns the restored SessionData now
      context.attachFacade(handle.agent)
      // Continue DSH turn numbering: DSH validates that the next turn/start
      // opens nextTurn, while a fresh runtime would reset its counter to 0 and
      // emit turn:1 again after resume (corrupting the session log).
      runtime.turnCounter = handle.agent.session.snapshotEvents().filter((event) => event.type === 'turn/start').length
      const flushed = await manager?.flushModelBinding?.(handle.agent)
      if (flushed !== true) {
        throw claudeError(
          'CLAUDE_MODEL_BINDING_FAILED',
          'Claude Model Binding was not persisted to the resumed DSH Session',
          { details: { causeCode: 'MODEL_BINDING_PERSIST_FAILED' } },
        )
      }
      bindingFlushed = true
      context.disposeAgent = () => handle.dispose()
      active.set(sessionId, context)
      return { ...handle, link, originalHandle: handle }
    } catch (error) {
      let cleanupFailure
      if (handle !== undefined) {
        try { await handle.dispose() } catch (failure) { cleanupFailure = failure }
      } else {
        if (!dataPassed) {
          try { await closeInput() } catch (failure) { cleanupFailure = failure }
        }
        try { await context?.dispose() } catch (failure) { cleanupFailure ??= failure }
      }
      if (bindingPending && !bindingFlushed) {
        try { manager?.discardModelBinding?.(sessionId) } catch { /* best effort */ }
      }
      const wrapped = error?.code === 'DRIVER_RESUME_FAILED'
        ? error
        : resumeFailed(sessionId, 'Claude native session could not be resumed: ' + (error?.message ?? error), error)
      attachCleanupFailure(wrapped, cleanupFailure)
      throw wrapped
    }
  }

  return {
    manifest: claudeManifest({ driverId }),

    async createAgent(ownerCtx, sessionOptions) {
      return createForSession(ownerCtx, sessionOptions ?? {}, undefined)
    },

    async resume(ownerCtx, sessionOptions, context) {
      const sessionId = sessionOptions.resumeSessionId
      const live = liveReattach(sessionId)
      if (live !== undefined) return live
      const link = validateResumeLink(context?.link, sessionId)
      let data
      try {
        if (typeof loopCtx.sessionData?.open !== 'function') {
          throw new Error('DSH sessionData.open is unavailable')
        }
        data = await loopCtx.sessionData.open(sessionId, { mode: 'write', signal: sessionOptions.signal })
      } catch (error) {
        throw resumeFailed(
          sessionId,
          'Claude resumed SessionData could not be opened: ' + (error?.message ?? error),
          error,
        )
      }
      return restoreFromData(ownerCtx, data, sessionOptions, link)
    },

    async createFromData(ownerCtx, data, sessionOptions, context) {
      if (sessionOptions?.mode === 'restore') {
        const sessionId = data?.header?.id ?? data?.id
        const live = liveReattach(sessionId)
        if (live !== undefined) {
          // The live facade keeps its own SessionData; this fresh restore
          // handle is redundant and must not leak.
          await Promise.resolve(data.close?.()).catch(() => {})
          return live
        }
        let link = context?.link
        if (link === undefined && typeof data?.snapshotEvents === 'function') {
          try { link = sessionLinkFromEvents(data.snapshotEvents()) } catch { link = undefined }
        }
        return restoreFromData(ownerCtx, data, sessionOptions, link)
      }
      return createForSession(ownerCtx, {
        sessionId: data.header?.id,
        meta: { cwd: data.header?.cwd },
        agentOptions: sessionOptions?.agentOptions,
        setup: sessionOptions?.setup,
      }, data)
    },

    async dispose() {
      const contexts = [...active.values()]
      active.clear()
      await Promise.allSettled(contexts.map((item) => (
        typeof item.disposeAgent === 'function' ? item.disposeAgent() : item.dispose()
      )))
    },

    /** Diagnostics used by tests; not part of the Driver contract. */
    inspect() {
      return {
        activeSessions: active.size,
        driverId,
        runtimeId,
        sessions: [...active.values()].map((item) => item.runtime.snapshot()),
      }
    },
  }
}

/** Standard Agent Driver implementation for Claude Code (inherits StandardAgentDriver). */
export class ClaudeDriver extends StandardAgentDriver {
  constructor(options = {}) {
    const implementation = buildClaudeDriver(options)
    super({
      manifest: implementation.manifest,
      driverId: options.driverId ?? CLAUDE_DRIVER_ID,
      runtimeId: options.runtimeId ?? CLAUDE_RUNTIME_ID,
      loopCtx: options.loopCtx ?? options.manager?.ctx,
      manager: options.manager,
      implementation,
    })
  }
}

export function createClaudeDriver(options = {}) {
  return new ClaudeDriver(options)
}
