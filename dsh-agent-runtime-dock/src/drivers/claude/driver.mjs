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
import { ClaudeSessionRuntime } from './session.mjs'

const DEFAULT_EXECUTION_TIMEOUT_MS = 120_000

/** All per-Session Runtime resources are owned by this context, never globals. */
class ClaudeRuntimeContext {
  constructor(input) {
    this.dshSessionId = input.dshSessionId
    this.driverId = input.driverId
    this.runtimeId = input.runtimeId
    this.nativeSessionId = input.nativeSessionId
    this.sessionEstablished = false
    this.cwd = input.cwd
    this.model = input.model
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
      provider: 'anthropic',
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
    this.approvalBridge = new ClaudeApprovalBridge({
      adapter: this.adapter,
      facade,
      approval: this.approvalService,
      context: this.context,
      dshSessionId: this.dshSessionId,
      nativeSessionId: this.nativeSessionId,
      timeoutMs: this.approvalTimeoutMs,
    })
    return this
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
    try { await this.sdkClient?.close() } catch { /* ignore */ }
    this.disposed = true
    try { this.onDisposed?.() } catch { /* ignore */ }
  }
}

function buildLink(context) {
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
      ...(context.model === undefined ? {} : { model: context.model }),
    },
  }
}

function defaultCwd(meta) {
  return typeof meta?.cwd === 'string' && meta.cwd.length > 0 ? meta.cwd : process.cwd()
}

/**
 * Create one Claude Driver bound to the DSH host loop context.
 *
 * `sdk` is injectable so deterministic contract tests can supply a fake
 * official-SDK shape without pretending to be the real SDK in acceptance runs.
 */
export function createClaudeDriver(options = {}) {
  const loopCtx = options.loopCtx ?? options.manager?.ctx
  if (loopCtx === undefined || loopCtx === null) {
    throw new TypeError('createClaudeDriver() requires loopCtx (the host Cordis context)')
  }
  const driverId = options.driverId ?? CLAUDE_DRIVER_ID
  const runtimeId = options.runtimeId ?? CLAUDE_RUNTIME_ID
  const active = new Map()
  const executionTimeoutMs = options.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS
  const approvalTimeoutMs = options.approvalTimeoutMs
  const hostToolDrainTimeoutMs = options.hostToolDrainTimeoutMs
  const hostToolMaxParallelToolCalls = options.hostToolMaxParallelToolCalls
  const injectedSdk = options.sdk
  const defaults = {
    cwd: undefined,
    permissionMode: options.permissionMode ?? 'default',
    settingSources: Array.isArray(options.settingSources) ? options.settingSources : [],
    includePartialMessages: options.includePartialMessages !== false,
    ...(typeof options.model === 'string' && options.model.length > 0 ? { model: options.model } : {}),
    ...(options.queryOptions !== undefined && typeof options.queryOptions === 'object' ? options.queryOptions : {}),
  }

  async function createForSession(ownerCtx, sessionOptions, inputData) {
    const dshSessionId = sessionOptions.sessionId ?? inputData?.header?.id
    if (typeof dshSessionId !== 'string' || dshSessionId.length === 0) {
      throw new TypeError('Claude Driver createAgent() requires a sessionId')
    }
    const meta = sessionOptions.meta ?? (inputData === undefined ? undefined : { cwd: inputData.header?.cwd })
    const cwd = defaultCwd(meta)
    const sdkClient = new ClaudeSdkClient({
      sdk: injectedSdk,
      defaults: { ...defaults, cwd },
      onStderr: (chunk) => {
        // Stderr is bounded/redacted by ClaudeSdkClient; keep only diagnostics.
        try { sessionOptions.onStderr?.(chunk) } catch { /* contained */ }
      },
    })
    let context
    let handle
    try {
      await sdkClient.start()
      const nativeSessionId = randomUUID()
      context = new ClaudeRuntimeContext({
        dshSessionId,
        driverId,
        runtimeId,
        nativeSessionId,
        cwd,
        model: defaults.model,
        sdkClient,
        approvalService: loopCtx.approval,
        approvalTimeoutMs,
        context: loopCtx,
        onDisposed: () => active.delete(dshSessionId),
      })
      const runtime = new ClaudeSessionRuntime(context, {
        executionTimeoutMs,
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
      })
      context.attachFacade(handle.agent)
      // Full agent teardown (facade dispose -> runtime dispose -> context
      // dispose + DSH detach/close) for driver-level disposal.
      context.disposeAgent = () => handle.dispose()
      active.set(dshSessionId, context)
      return { ...handle, link, originalHandle: handle }
    } catch (error) {
      if (handle !== undefined) {
        try { await handle.dispose() } catch { /* ignore */ }
      } else {
        await context?.dispose().catch(() => {})
        if (inputData !== undefined) await Promise.resolve(inputData.close?.()).catch(() => {})
      }
      throw error
    }
  }

  function reattach(sessionId, context) {
    const live = active.get(sessionId)
    if (live === undefined || live.facade === undefined) {
      throw new DriverResumeFailedError(
        'DRIVER_RESUME_FAILED: Claude cross-process native session restore is deferred to a later milestone',
        { details: { sessionId, linkDriverId: context?.link?.driverId } },
      )
    }
    return {
      agent: live.facade,
      runtime: live.runtime,
      link: buildLink(live),
      dispose: () => live.dispose(),
    }
  }

  return {
    manifest: claudeManifest({ driverId }),

    async createAgent(ownerCtx, sessionOptions) {
      return createForSession(ownerCtx, sessionOptions ?? {}, undefined)
    },

    async resume(ownerCtx, sessionOptions, context) {
      const sessionId = sessionOptions.resumeSessionId
      return reattach(sessionId, context)
    },

    async createFromData(ownerCtx, data, sessionOptions, context) {
      if (sessionOptions?.mode === 'restore') {
        const sessionId = data?.header?.id
        try {
          const live = reattach(sessionId, context)
          // The live facade keeps its own SessionData; this fresh restore
          // handle is redundant and must not leak.
          await Promise.resolve(data.close?.()).catch(() => {})
          return live
        } catch (error) {
          await data.close?.().catch(() => {})
          throw error
        }
      }
      return createForSession(ownerCtx, {
        sessionId: data.header?.id,
        meta: { cwd: data.header?.cwd },
        agentOptions: sessionOptions?.agentOptions,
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
