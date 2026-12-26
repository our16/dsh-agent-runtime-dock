/**
 * OpenCode Driver (M3-B1): one private `opencode serve` process per DSH Session.
 *
 * All model configuration comes from the M2 Session Model Binding →
 * Model Resolver → OpenCode Model Adapter → Runtime Launcher chain. The
 * Driver never chooses a model, never reads DSH credentials itself, and
 * never lets the official DSH AgentLoop execute a second model request.
 */

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { buildSpawnSpec } from '../../management/cli-discovery.mjs'
import { killProcessTree, redactText } from '../../management/runtime-launcher.mjs'
import { createExternalAgentHandle } from '../../runtime/external-agent-facade.mjs'
import { DriverCapabilityUnsupportedError, DriverResumeFailedError } from '../../errors.mjs'
import { openCodeManifest, OPENCODE_DRIVER_ID, OPENCODE_RUNTIME_ID, OPENCODE_TESTED_VERSIONS } from './capabilities.mjs'
import { openCodeError } from './errors.mjs'
import { OpenCodeApiClient } from './api-client.mjs'
import { OpenCodeEventStream } from './event-stream.mjs'
import { DshEventProjection, OpenCodeEventAdapter } from './event-adapter.mjs'
import { OpenCodeApprovalBridge } from './approval-bridge.mjs'
import { HostToolBridge } from './host-tool-bridge.mjs'
import { OpenCodeQuestionBridge } from './question-bridge.mjs'
import { OpenCodeInputStaging, convertCanonicalInputToOpenCode } from './input-adapter.mjs'

const STARTUP_TIMEOUT_MS = 20_000
const EXECUTION_TIMEOUT_MS = 30 * 60_000
const TURN_COMPLETING_NATIVE_EVENTS = new Set(['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'])
const MAX_STARTUP_LOG = 16_384

async function allocateFreePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise((resolve) => server.close(() => resolve()))
  return port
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

function redactStartup(text, secrets) {
  return redactText(String(text ?? '').slice(0, MAX_STARTUP_LOG), secrets)
}

/** All per-Session Runtime resources are owned by this context, never globals. */
class OpenCodeRuntimeContext {
  constructor(input) {
    this.dshSessionId = input.dshSessionId
    this.driverId = input.driverId
    this.runtimeId = input.runtimeId
    this.spec = input.spec
    this.child = input.child
    this.port = input.port
    this.baseUrl = input.baseUrl
    this.password = input.password
    this.client = input.client
    this.stream = input.stream
    this.nativeSessionId = input.nativeSessionId
    this.modelBinding = input.modelBinding
    this.serverPid = input.child.pid
    this.secrets = input.spec.secrets ?? []
    this.stdoutLog = ''
    this.stderrLog = ''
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
    this.stream.onEvent = async (event) => {
      if (this.adapter !== undefined && TURN_COMPLETING_NATIVE_EVENTS.has(event?.type)) {
        try { await this.runtime?.settleApprovalsBeforeTurnEnd?.() } catch { /* contained */ }
        try { await this.runtime?.settleHostToolsBeforeTurnEnd?.(event?.type) } catch { /* contained */ }
      }
      if (this.adapter !== undefined) this.adapter.ingest(event)
      else this.bufferedEvents.push(event)
    }
    this.child?.once?.('exit', () => { this.exited = true })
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
    this.hostToolBridge = new HostToolBridge({
      context: this.context,
      facade,
      client: this.client,
      adapter: this.adapter,
      dshSessionId: this.dshSessionId,
      nativeSessionId: this.nativeSessionId,
      isTurnActive: () => this.runtime?.activeTurnId !== null && this.runtime?.activeTurnId !== undefined,
      getTurnId: () => this.runtime?.activeTurnId ?? null,
      maxParallelToolCalls: this.maxParallelToolCalls,
    })
    const buffered = this.bufferedEvents
    this.bufferedEvents = []
    for (const event of buffered) this.adapter.ingest(event)
    return this
  }

  /** Copy the OpenCode SQLite data dir into the durable per-DSH-session store. */
  persistState() {
    const dataDir = this.spec?.env?.XDG_DATA_HOME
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
    try { killProcessTree(this.child) } catch { /* ignore */ }
    if (this.child !== undefined && this.child.exitCode === null) {
      await Promise.race([
        new Promise((resolve) => this.child.once('close', resolve)),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ])
    }
    // Persist OpenCode state before cleanupSpec removes the temp data dir.
    try { this.persistState() } catch { /* best effort */ }
    // On Windows the SQLite DB / log handles can linger briefly after taskkill.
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

class OpenCodeSessionRuntime {
  constructor(context, options = {}) {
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

  async send(input) {
    const ctx = this.ctx
    if (ctx.disposing || ctx.disposed) throw openCodeError('OPENCODE_DISPOSED', 'OpenCode runtime is disposed')
    if (ctx.stream.status === 'disconnected') throw openCodeError('OPENCODE_SSE_DISCONNECTED', 'OpenCode event stream is disconnected', { details: { reason: ctx.stream.disconnectReason } })
    if (this.activeTurnId !== null || this.turnStarting) throw openCodeError('OPENCODE_EXECUTION_FAILED', 'An active turn already exists for this session')
    // Flush any deferred Host Tool discovery before marking a turn active: reconnect
    // is forbidden while a turn (and its in-flight tool calls) is running.
    this.turnStarting = true
    try {
      if (ctx.hostToolBridge !== undefined) await ctx.hostToolBridge.waitForReady()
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
      await ctx.client.prompt(ctx.nativeSessionId, {
        id,
        text: converted.text,
        delivery: 'steer',
        ...(converted.files.length > 0 ? { files: converted.files } : {}),
      }, { signal: this.disposeController.signal })
      timer = setTimeout(() => {
        void this._closeTurnAsync({ kind: 'error', error: { message: 'OpenCode execution timed out', code: 'UNKNOWN' } })
        void this.interrupt().catch(() => {})
      }, this.executionTimeoutMs)
      timer.unref?.()
      await Promise.race([this.pendingTurn.promise, ctx.exitedPromise])
      if (ctx.exited === true && !this.turnCompletedByEvent) {
        throw openCodeError('OPENCODE_EXECUTION_FAILED', 'OpenCode server exited before execution completed')
      }
      if (ctx.projection.openTurn !== null) await this._closeTurnAsync({ kind: 'completed' })
      await this._reconcileState({ expectStopped: true, waitMs: 1000 })
    } catch (error) {
      let reason
      if (ctx.disposing || ctx.disposed) reason = { kind: 'aborted', reason: { kind: 'disposed' } }
      else if (error?.code === 'OPENCODE_SSE_DISCONNECTED') reason = { kind: 'aborted', reason: { kind: 'user' } }
      else reason = { kind: 'error', error: { message: String(error?.message ?? error), code: 'UNKNOWN' } }
      await this._closeTurnAsync(reason)
      if (!ctx.disposing && !ctx.disposed && error?.code !== 'OPENCODE_SSE_DISCONNECTED' && error?.code !== 'OPENCODE_DISPOSED') {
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
        throw openCodeError('OPENCODE_EXECUTION_FAILED', 'OpenCode server exited before input delivery')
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
    const kind = cause?.kind ?? 'user'
    const abortReason = kind === 'disposed' ? { kind: 'disposed' }
      : kind === 'parent' ? { kind: 'parent' }
        : kind === 'hook' ? { kind: 'hook', reason: String(cause.reason ?? 'cancelled') }
          : { kind: 'user' }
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
    // detach keeps the OpenCode server, stream and native session alive; only
    // the DSH facade registration is torn down by the external handle.
    if (this.ctx.detaching === true) return Promise.resolve()
    return this.ctx.dispose()
  }

  snapshot() {
    return {
      driverId: this.ctx.driverId,
      runtimeId: this.ctx.runtimeId,
      dshSessionId: this.ctx.dshSessionId,
      nativeSessionId: this.ctx.nativeSessionId,
      serverPid: this.ctx.serverPid,
      port: this.ctx.port,
      sseStatus: this.ctx.stream.status,
      activeTurnId: this.activeTurnId,
      pendingInputs: this.pendingInputs.size,
      canonicalCount: this.ctx.adapter?.canonicalEvents.length ?? 0,
      approvals: this.ctx.approvalBridge?.snapshot(),
      hostTools: this.ctx.hostToolBridge?.snapshot(),
    }
  }
}
/**
 * Create one OpenCode Driver bound to an M2 AgentRuntimeManager.
 */
export function createOpenCodeDriver(options = {}) {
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
  const executionTimeoutMs = options.executionTimeoutMs ?? EXECUTION_TIMEOUT_MS
  const maxParallelToolCalls = options.maxParallelToolCalls ?? 1
  const approvalTimeoutMs = options.approvalTimeoutMs

  async function startSessionRuntime({ dshSessionId, meta, agentOptions, managerOptions, resume }) {
    const selection = managerOptions?.modelSelection === undefined ? {} : { selection: managerOptions.modelSelection }
    let binding
    if (resume === undefined) {
      binding = await manager.resolveModelForSession({ sessionId: dshSessionId, runtimeId, driverId, mode: 'create', ...selection })
    } else {
      try {
        binding = await manager.resolveModelForSession({ sessionId: dshSessionId, runtimeId, driverId, mode: 'resume', ...selection })
      } catch (error) {
        if (error?.code !== 'MODEL_SWITCH_FORBIDDEN') throw error
        // Legacy state: a blank-session driver rebind (link=opencode) happened
        // before model bindings were flushed to the Session log, so the last
        // persisted binding still names the previous driver. Rebuild it now.
        binding = await manager.resolveModelForSession({ sessionId: dshSessionId, runtimeId, driverId, mode: 'create', ...selection })
      }
    }
    const modelConfig = binding.binding.model
    const secretRef = modelConfig.credentials?.secretRef
    let secretValue
    if (typeof secretRef === 'string' && secretRef.length > 0) {
      secretValue = typeof manager.resolver?.resolveSecret === 'function' ? await manager.resolver.resolveSecret(secretRef) : undefined
      if (secretValue === undefined) throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'DSH credential for the bound model is not configured', { details: { secretRef } })
    }
    const launchModelConfig = {
      ...modelConfig,
      credentials: { ...modelConfig.credentials, configured: secretValue !== undefined || modelConfig.credentials?.configured === true },
    }
    let spec
    let detectedVersion
    try {
      const detail = await manager.detectRuntime(runtimeId)
      detectedVersion = detail.version
      spec = await manager.prepareLaunch(runtimeId, {
        detail,
        modelConfig: launchModelConfig,
        secretValue,
        extraArgs: [],
        cwd: meta?.cwd,
      })
    } catch (error) {
      const code = error?.code === 'MODEL_ADAPTER_UNVERIFIED' || error?.code === 'MODEL_INCOMPATIBLE'
        ? 'OPENCODE_MODEL_BINDING_FAILED'
        : 'OPENCODE_START_FAILED'
      throw openCodeError(code, `Could not prepare OpenCode launch: ${String(error?.message ?? error)}`, { cause: error })
    }
    if (spec.compatibility?.adapterVerified !== true || !OPENCODE_TESTED_VERSIONS.includes(detectedVersion)) {
      await manager.launcher.cleanupSpec(spec)
      throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode adapter/version is not verified; refusing to launch', {
        details: { version: detectedVersion, testedVersions: [...OPENCODE_TESTED_VERSIONS] },
      })
    }
    if (resume !== undefined) {
      // Restore the durable OpenCode data dir (SQLite DB) into this launch's
      // fresh temp data dir before the server opens it.
      const persisted = stateDirFor(dshSessionId)
      const dataDir = spec.env?.XDG_DATA_HOME
      try {
        if (typeof dataDir !== 'string' || !fs.existsSync(path.join(persisted, 'opencode.db'))) {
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
    const port = await allocateFreePort()
    const baseUrl = 'http://127.0.0.1:' + port
    const spawnSpec = buildSpawnSpec(spec.executable, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
      platform: manager.platform, env: spec.env,
    })
    const cwd = spec.cwd ?? meta?.cwd ?? spec.tempDir ?? process.cwd()
    let child
    try {
      child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd, env: spec.env, windowsHide: true,
        windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
        shell: false, stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      await manager.launcher.cleanupSpec(spec)
      throw openCodeError('OPENCODE_START_FAILED', `Could not start OpenCode server: ${String(error?.message ?? error)}`, { cause: error })
    }
    const startup = Promise.withResolvers()
    let password = ''
    const secrets = spec.secrets ?? []
    let stdoutLog = ''
    let stderrLog = ''
    child.stdout?.on('data', (chunk) => {
      stdoutLog = redactStartup(stdoutLog + chunk.toString('utf8'), secrets)
      const match = chunk.toString('utf8').match(/server password\s+(\S+)/)
      if (match) password = match[1].trim()
    })
    child.stderr?.on('data', (chunk) => { stderrLog = redactStartup(stderrLog + chunk.toString('utf8'), secrets) })
    child.once('error', (error) => startup.reject(error))
    child.once('exit', (code, signal) => startup.reject(Object.assign(new Error('OpenCode server exited early'), { code, signal })))
    void startup.promise.catch(() => {})
    const startupTimer = setTimeout(() => startup.reject(new Error('OpenCode server startup timed out')), STARTUP_TIMEOUT_MS)
    startupTimer.unref?.()
    let client
    try {
      for (let i = 0; i < 100 && password === ''; i++) {
        if (child.exitCode !== null) break
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      if (password === '') throw new Error('OpenCode server password not observed')
      client = new OpenCodeApiClient({ baseUrl, password })
      let info
      for (let i = 0; i < 60; i++) {
        try { info = await client.getInfo(); if (info.status === 200) break } catch { /* not ready */ }
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      if (info?.status !== 200 || !OPENCODE_TESTED_VERSIONS.includes(info.json?.version)) {
        throw new Error('OpenCode server info unavailable or version not verified')
      }
      clearTimeout(startupTimer)
      const stream = new OpenCodeEventStream({ client })
      await stream.start()
      const modelRef = String(spec.generatedConfig?.model ?? '').split('/')
      const nativeModel = modelRef.length === 2 ? { providerID: modelRef[0], id: modelRef[1] } : undefined
      let nativeSessionId
      if (resume !== undefined) {
        const existing = await client.getSession(resume.nativeSessionId)
        if (existing?.json?.data?.id !== resume.nativeSessionId) {
          throw new Error('OpenCode native session "' + resume.nativeSessionId + '" was not found after restoring persisted state')
        }
        nativeSessionId = resume.nativeSessionId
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
      const context = new OpenCodeRuntimeContext({
        dshSessionId, driverId, runtimeId, spec, child, port, baseUrl, password, client, stream, nativeSessionId,
        projectDirectory: cwd,
        stateDir: stateDirFor(dshSessionId),
        modelBinding: modelConfig,
        cleanup: () => manager.launcher.cleanupSpec(spec),
        onDisposed: () => active.delete(dshSessionId),
        approvalService: loopCtx.approval,
        approvalTimeoutMs,
        maxParallelToolCalls,
        context: loopCtx,
      })
      context.stdoutLog = stdoutLog
      context.stderrLog = stderrLog
      context.exitedPromise = Promise.race([
        new Promise((resolve) => child.once('exit', (exitCode, signal) => { context.exited = true; resolve({ code: 'EXTERNAL_EXIT', exitCode, signal }) })),
        context.disposePromise.then(() => undefined),
      ])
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
            error: openCodeError('OPENCODE_SSE_DISCONNECTED', 'OpenCode SSE stream disconnected', { details: { reason } }),
          })
        }
      }
      return context
    } catch (error) {
      clearTimeout(startupTimer)
      try { client?.close() } catch { /* ignore */ }
      killProcessTree(child)
      await manager.launcher.cleanupSpec(spec)
      throw openCodeError('OPENCODE_START_FAILED', `OpenCode server failed to become ready: ${String(error?.message ?? error)}`, {
        details: { stdout: stdoutLog.slice(-2000), stderr: stderrLog.slice(-2000) }, cause: error,
      })
    }
  }

  function buildLink(context) {
    return {
      runtimeKind: 'opencode',
      nativeSessionId: context.nativeSessionId,
      nativeCwd: context.spec.cwd,
      nativeFormatVersion: '2.6.7',
      extra: {
        driverId: context.driverId,
        runtimeId: context.runtimeId,
        dshSessionId: context.dshSessionId,
        nativeSessionId: context.nativeSessionId,
        serverPid: context.serverPid,
        port: context.port,
        tempDir: context.spec.tempDir,
        // Connection contract. runtimeDataDir is the live launch's temp data
        // dir; durable SQLite state lives in the per-session stateDir and is
        // restored by startSessionRuntime(resume) after a process restart.
        runtimeDataDir: context.spec?.env?.XDG_DATA_HOME ?? (context.spec?.tempDir === undefined ? undefined : path.join(context.spec.tempDir, 'data')),
        projectDirectory: context.projectDirectory ?? context.spec?.cwd,
        serverEndpoint: 'http://127.0.0.1:' + String(context.port),
        modelBinding: {
          providerId: context.modelBinding.providerId,
          modelId: context.modelBinding.modelId,
          secretRef: context.modelBinding.credentials?.secretRef,
        },
      },
    }
  }

  async function createForSession(ownerCtx, options, inputData) {
    const dshSessionId = options.sessionId ?? inputData?.header?.id
    const meta = options.meta ?? (inputData === undefined ? undefined : { cwd: inputData.header?.cwd })
    const context = await startSessionRuntime({ dshSessionId, meta, agentOptions: options.agentOptions, managerOptions: options })
    const runtime = new OpenCodeSessionRuntime(context, { executionTimeoutMs })
    context.runtime = runtime
    const link = buildLink(context)
    try {
      const handle = await createExternalAgentHandle({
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
      })
      context.dshHandle = handle
      context.creationMeta = meta
      context.creationAgentOptions = options.agentOptions
      context.attachFacade(handle.agent)
      const flushed = await manager.flushModelBinding?.(handle.agent)
      if (flushed !== true) {
        throw openCodeError('OPENCODE_MODEL_BINDING_FAILED', 'OpenCode Model Binding was not persisted to the DSH Session')
      }
      // B2.3.2: start Host Tool discovery before publishing the session runtime.
      // Failure disposes the whole external context in the catch below.
      await context.hostToolBridge.start()
      active.set(dshSessionId, context)
      return { ...handle, link, originalHandle: handle }
    } catch (error) {
      await context.dispose()
      throw error
    }
  }

  /** Re-publish a live DSH facade over a detached in-process OpenCode runtime. */
  async function reattachDetached(ownerCtx, parked, inputData, options) {
    const sessionId = parked.dshSessionId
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
        link: buildLink(parked),
        signal: options?.signal,
        data: inputData,
        prepareMode: 'restore',
      })
      parked.dshHandle = handle
      parked.attachFacade(handle.agent)
      await parked.hostToolBridge.start()
    } catch (error) {
      await Promise.resolve(inputData?.close?.()).catch(() => {})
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
    if (link === undefined || link === null || link.runtimeKind !== 'opencode' || typeof nativeSessionId !== 'string' || !nativeSessionId.startsWith('ses_')) {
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
    if (!fs.existsSync(stateDb)) {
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
      throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode server restore failed: ' + String(error?.message ?? error), {
        cause: error,
        details: { sessionId, nativeSessionId },
      })
    }
    const runtime = new OpenCodeSessionRuntime(context, { executionTimeoutMs })
    context.runtime = runtime
    const restoredLink = buildLink(context)
    try {
      const handle = await createExternalAgentHandle({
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
      })
      context.dshHandle = handle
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
      await Promise.resolve(data?.close?.()).catch(() => {})
      await context.dispose()
      throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode session restore failed: ' + String(error?.message ?? error), {
        cause: error, details: { sessionId, nativeSessionId, code: error?.code },
      })
    }
  }

  /**
   * In-process detach: tear down the DSH facade but keep the OpenCode server,
   * SSE stream and native session alive for a later resume() in this process.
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
      try { await live.approvalBridge?.dispose() } catch { /* ignore */ }
      try { await live.questionBridge?.dispose() } catch { /* ignore */ }
      try { await live.hostToolBridge?.dispose() } catch { /* ignore */ }
      live.facade = undefined
      active.delete(sessionId)
      detached.set(sessionId, live)
      return { detached: true, sessionId, nativeSessionId: live.nativeSessionId, serverPid: live.serverPid }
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
      return createForSession(ownerCtx, { sessionId: data.header?.id, meta: { cwd: data.header?.cwd }, agentOptions: options?.agentOptions }, data)
    },

    async dispose() {
      const contexts = [...active.values(), ...detached.values()]
      active.clear()
      detached.clear()
      await Promise.allSettled(contexts.map((item) => item.dispose()))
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