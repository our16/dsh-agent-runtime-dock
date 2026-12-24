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

const STARTUP_TIMEOUT_MS = 20_000
const EXECUTION_TIMEOUT_MS = 120_000
const MAX_STARTUP_LOG = 16_384

async function allocateFreePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise((resolve) => server.close(() => resolve()))
  return port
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
    this.stream.onEvent = (event) => {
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
    const buffered = this.bufferedEvents
    this.bufferedEvents = []
    for (const event of buffered) this.adapter.ingest(event)
    return this
  }

  dispose() {
    if (this.disposingPromise === undefined) this.disposingPromise = this._disposeOnce()
    return this.disposingPromise
  }

  async _disposeOnce() {
    if (this.disposed) return
    this.disposing = true
    try { await this.stream.stop() } catch { /* ignore */ }
    try { this.client.close() } catch { /* ignore */ }
    try { killProcessTree(this.child) } catch { /* ignore */ }
    if (this.child !== undefined && this.child.exitCode === null) {
      await Promise.race([
        new Promise((resolve) => this.child.once('close', resolve)),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ])
    }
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
    this.turnCounter = 0
    this.pendingTurn = undefined
    context.onCanonical = (canonical) => this._onCanonical(canonical)
  }

  _onCanonical(canonical) {
    if (this.pendingTurn === undefined) return
    if (canonical.type === 'turn.completed') {
      const pending = this.pendingTurn
      this.pendingTurn = undefined
      pending.resolve({ kind: 'completed', reason: canonical.payload?.reason })
    } else if (canonical.type === 'agent.error' || canonical.type === 'session.error') {
      this._failPending(openCodeError('OPENCODE_EXECUTION_FAILED', 'OpenCode execution reported an error', {
        details: { error: String(canonical.payload?.error?.message ?? canonical.payload?.error ?? 'unknown') },
      }))
    }
  }

  _failPending(error) {
    if (this.pendingTurn === undefined) return
    const pending = this.pendingTurn
    this.pendingTurn = undefined
    pending.reject(error)
  }

  async send(input) {
    const ctx = this.ctx
    if (ctx.disposing || ctx.disposed) throw openCodeError('OPENCODE_DISPOSED', 'OpenCode runtime is disposed')
    if (ctx.stream.status === 'disconnected') throw openCodeError('OPENCODE_SSE_DISCONNECTED', 'OpenCode event stream is disconnected', { details: { reason: ctx.stream.disconnectReason } })
    const turn = ++this.turnCounter
    ctx.projection.beginTurn(turn, toUserMessage(input?.message ?? input?.text ?? ''))
    const since = ctx.stream.events.length
    let pending
    try {
      pending = Promise.withResolvers()
      this.pendingTurn = pending
      await ctx.client.prompt(ctx.nativeSessionId, { text: input.text, delivery: 'steer' })
      const timer = setTimeout(() => {
        this._failPending(openCodeError('OPENCODE_EXECUTION_FAILED', 'OpenCode execution timed out', { details: { timeoutMs: this.executionTimeoutMs } }))
      }, this.executionTimeoutMs)
      timer.unref?.()
      const settled = await Promise.race([pending.promise, ctx.exitedPromise])
      clearTimeout(timer)
      if (settled?.code === 'EXTERNAL_EXIT') {
        throw openCodeError('OPENCODE_EXECUTION_FAILED', 'OpenCode server exited before execution completed', { details: { code: settled.exitCode } })
      }
      if (ctx.projection.openTurn !== null) {
        ctx.projection.endTurn(ctx.disposing || ctx.disposed
          ? { kind: 'aborted', reason: { kind: 'disposed' } }
          : { kind: 'completed' })
      }
    } catch (error) {
      // Keep the OpenCode native execution state aligned with DSH: a timed-out
      // or disconnected turn must not leave the native session running. On
      // process death the request fails harmlessly.
      if (error?.code === 'OPENCODE_EXECUTION_FAILED' || error?.code === 'OPENCODE_SSE_DISCONNECTED') {
        void Promise.resolve(ctx.client?.interrupt?.(ctx.nativeSessionId)).catch(() => {})
      }
      if (ctx.projection.openTurn !== null) {
        ctx.projection.endTurn(error?.code === 'OPENCODE_SSE_DISCONNECTED'
          ? { kind: 'aborted', reason: { kind: 'user' } }
          : { kind: 'error', error: { message: String(error?.message ?? error), code: 'UNKNOWN' } })
      }
      throw error?.code?.startsWith?.('OPENCODE_') ? error
        : openCodeError('OPENCODE_EXECUTION_FAILED', `OpenCode turn failed: ${String(error?.message ?? error)}`, { cause: error })
    } finally {
      this.pendingTurn = undefined
    }
  }

  async interrupt() {
    if (this.ctx.disposing || this.ctx.disposed) return
    await this.ctx.client.interrupt(this.ctx.nativeSessionId)
  }

  dispose() {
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
      canonicalCount: this.ctx.adapter?.canonicalEvents.length ?? 0,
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
  const active = new Map()
  const executionTimeoutMs = options.executionTimeoutMs ?? EXECUTION_TIMEOUT_MS

  async function startSessionRuntime({ dshSessionId, meta, agentOptions, managerOptions }) {
    const binding = await manager.resolveModelForSession({
      sessionId: dshSessionId,
      runtimeId,
      driverId,
      mode: 'create',
      ...(managerOptions?.modelSelection === undefined ? {} : { selection: managerOptions.modelSelection }),
    })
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
      const native = await client.createSession({
        title: 'DSH ' + dshSessionId,
        ...(nativeModel === undefined ? {} : { model: nativeModel }),
        metadata: { dshSessionId, driverId },
      })
      const nativeSessionId = native.json?.data?.id
      if (typeof nativeSessionId !== 'string' || !nativeSessionId.startsWith('ses_')) {
        throw new Error('OpenCode did not create a native session')
      }
      const context = new OpenCodeRuntimeContext({
        dshSessionId, driverId, runtimeId, spec, child, port, baseUrl, password, client, stream, nativeSessionId,
        modelBinding: modelConfig,
        cleanup: () => manager.launcher.cleanupSpec(spec),
        onDisposed: () => active.delete(dshSessionId),
      })
      context.stdoutLog = stdoutLog
      context.stderrLog = stderrLog
      context.exitedPromise = Promise.race([
        new Promise((resolve) => child.once('exit', (exitCode, signal) => { context.exited = true; resolve({ code: 'EXTERNAL_EXIT', exitCode, signal }) })),
        context.disposePromise.then(() => undefined),
      ])
      context.stream.onStatus = (status, reason) => {
        if (status === 'disconnected' && !context.disposing && !context.disposed) {
          context.runtime?.failPending?.(openCodeError('OPENCODE_SSE_DISCONNECTED', 'OpenCode SSE stream disconnected', { details: { reason } }))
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
      context.attachFacade(handle.agent)
      active.set(dshSessionId, context)
      return { ...handle, link, originalHandle: handle }
    } catch (error) {
      await context.dispose()
      throw error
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
      if (live === undefined || live.facade === undefined) {
        throw new DriverResumeFailedError('DRIVER_RESUME_FAILED: OpenCode cross-process native session restore is deferred to M3-C', {
          details: { sessionId, linkDriverId: context?.link?.driverId },
        })
      }
      return { agent: live.facade, runtime: live.runtime, link: buildLink(live), dispose: () => live.dispose() }
    },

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
      const contexts = [...active.values()]
      active.clear()
      await Promise.allSettled(contexts.map((item) => item.dispose()))
    },

    /** Diagnostics used by tests; not part of the Driver contract. */
    inspect() {
      return { activeSessions: active.size, driverId, runtimeId, sessions: [...active.values()].map((item) => item.runtime.snapshot()) }
    },
  }
}