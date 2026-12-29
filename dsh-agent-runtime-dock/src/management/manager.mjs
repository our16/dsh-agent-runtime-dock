/**
 * AgentRuntimeManager — the M2 Management API.
 *
 * Orchestrates, but does not merge responsibilities:
 *   RuntimeRegistry (management config)
 *   CLI discovery + Runtime health checks
 *   DSH Model Resolver + Driver-specific Model Adapters
 *   Session Model Binding policy
 *   Runtime Launcher (process lifecycle)
 *
 * All snapshots returned from public methods are safe for UI/API transport:
 * they never contain model credential values. Secret values exist only in
 * launcher child environments for the duration of a process.
 */

import fs from 'node:fs'
import { RuntimeManagementError } from './errors.mjs'
import { RuntimeRegistry } from './runtime-registry.mjs'
import { detectRuntimeCli, discoverRuntime } from './cli-discovery.mjs'
import { RUNTIME_STATUS, evaluateRuntimeHealth, summarizeRuntimes } from './health.mjs'
import { DshModelSource, RuntimeModelResolver, describeModelConfig } from './model-resolver.mjs'
import { BUILTIN_MODEL_ADAPTERS, ModelAdapterRegistry } from './model-adapters.mjs'
import { MemoryModelBindingStore, ModelBindingService, buildModelBinding } from './model-binding.mjs'
import {
  modelSelectionFromBinding,
  normalizeModelSwitchSelection,
  previewModelSwitch,
  resolveModelSwitchCredential,
} from './model-switch.mjs'
import { RuntimeLauncher, redactText } from './runtime-launcher.mjs'
import { cloneVersionSupport, evaluateVersionSupport } from '../version-support.mjs'

function fail(code, message, details, cause) {
  throw new RuntimeManagementError(code, message, { details, cause })
}

export class AgentRuntimeManager {
  constructor(options = {}) {
    this.ctx = options.ctx
    this.dock = options.dock
    this.now = options.now ?? Date.now
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.registry = options.registry ?? new RuntimeRegistry(options.registryOptions)
    this.adapters = options.adapters ?? new ModelAdapterRegistry(options.modelAdapters ?? BUILTIN_MODEL_ADAPTERS)
    this.resolver = options.resolver ?? new RuntimeModelResolver({ source: options.modelSource ?? new DshModelSource(options.ctx, { env: options.env }), now: this.now })
    this.launcher = options.launcher ?? new RuntimeLauncher({
      platform: this.platform,
      env: this.env,
      tempRoot: options.tempRoot,
      now: this.now,
    })
    this.bindingStore = options.bindingStore ?? new MemoryModelBindingStore()
    this.bindingService = options.bindingService ?? new ModelBindingService({
      store: this.bindingStore,
      resolver: this.resolver,
      adapters: this.adapters,
      now: this.now,
      credentialStatus: options.credentialStatus,
    })
    this.listRegisteredDrivers = options.listRegisteredDrivers ?? (() => [])
    this.runProbe = options.runProbe ?? detectRuntimeCli
    this.authProbe = options.authProbe
    this.allowUnverifiedAdapters = options.allowUnverifiedAdapters === true
    this.logLimit = options.logLimit ?? 100
    this.logs = new Map()
    this.cache = new Map()
    this.recentDetections = new Map()
    this.disposed = false
  }

  /* ---------------------------------------------------------------- */
  /* Diagnostics / logs                                               */
  /* ---------------------------------------------------------------- */

  _log(runtimeId, level, message, meta) {
    const entry = {
      time: this.now(),
      level,
      runtimeId,
      message: redactText(message),
      ...(meta === undefined ? {} : { meta: JSON.parse(JSON.stringify(meta)) }),
    }
    const list = this.logs.get(runtimeId) ?? []
    list.push(entry)
    if (list.length > this.logLimit) list.splice(0, list.length - this.logLimit)
    this.logs.set(runtimeId, list)
    return entry
  }

  getLogs(runtimeId) {
    return [...(this.logs.get(runtimeId) ?? [])]
  }

  /**
   * Remember a full detection briefly so session starts do not spawn the CLI
   * version probe again right after a health check, settings refresh or the
   * plugin's startup warm-up. Reuse also requires the runtime config and the
   * executable's mtime/size to be unchanged, so upgrading the binary or
   * editing its settings still forces a fresh detection.
   */
  _rememberRuntimeDetection(runtimeId, detail) {
    const executablePath = detail?.cli?.installed === true ? detail.cli.executablePath : undefined
    if (detail?.version === undefined || typeof executablePath !== 'string' || executablePath.length === 0) return
    try {
      const stat = fs.statSync(executablePath)
      // Read the config after recordDetection(): it may persist `knownPath`.
      const configKey = JSON.stringify(this.registry.snapshot(runtimeId).config ?? null)
      this.recentDetections.set(runtimeId, {
        at: this.now(), configKey, detail: structuredClone(detail), executablePath, mtimeMs: stat.mtimeMs, size: stat.size,
      })
    } catch { /* the executable disappeared: nothing to reuse */ }
  }

  _reuseRuntimeDetection(runtimeId, reuseMs) {
    const cached = this.recentDetections.get(runtimeId)
    const configKey = JSON.stringify(this.registry.snapshot(runtimeId).config ?? null)
    if (cached === undefined || cached.configKey !== configKey) return undefined
    const age = this.now() - cached.at
    if (!(age >= 0 && age <= reuseMs)) return undefined
    try {
      const stat = fs.statSync(cached.executablePath)
      if (stat.mtimeMs !== cached.mtimeMs || stat.size !== cached.size) return undefined
    } catch { return undefined }
    return structuredClone(cached.detail)
  }

  /* ---------------------------------------------------------------- */
  /* Model resolution                                                 */
  /* ---------------------------------------------------------------- */

  async _resolveCurrentModelSafe() {
    try {
      const config = await this.resolver.resolveCurrent()
      return { ok: true, config }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: error?.code ?? 'MODEL_CONFIG_UNAVAILABLE',
          message: error?.message ?? String(error),
        },
      }
    }
  }

  _adapterFor(snapshot) {
    return this.adapters.get(snapshot.adapterId ?? snapshot.id)
  }

  _modelCompatibility(snapshot, resolved, options = {}) {
    const adapter = this._adapterFor(snapshot)
    if (!resolved.ok) {
      return {
        status: 'pending',
        compatible: false,
        adapterVerified: false,
        reasons: [{ code: resolved.error.code ?? 'MODEL_CONFIG_UNAVAILABLE', message: resolved.error.message }],
        checks: [],
        unsupportedParameters: [],
      }
    }
    const compatibility = this.adapters.checkCompatibility(snapshot.adapterId ?? snapshot.id, resolved.config, options)
    return {
      status: compatibility.compatible ? 'compatible' : 'incompatible',
      ...compatibility,
    }
  }

  async getModelStatus() {
    const resolved = await this._resolveCurrentModelSafe()
    const snapshots = this.registry.list()
    const runtimeCompatibility = {}
    for (const snapshot of snapshots) {
      const detectedVersion = this.registry.getDetection(snapshot.id)?.version
      const compatibility = this._modelCompatibility(snapshot, resolved, { runtimeVersion: detectedVersion })
      runtimeCompatibility[snapshot.id] = {
        status: compatibility.status,
        compatible: compatibility.compatible === true,
        adapterVerified: compatibility.adapterVerified === true,
        ...(compatibility.unverifiedReason === undefined ? {} : { unverifiedReason: compatibility.unverifiedReason }),
        reasons: compatibility.reasons ?? [],
        unsupportedParameters: compatibility.unsupportedParameters ?? [],
      }
    }
    const adapterSummaries = this.adapters.describe()
    if (!resolved.ok) {
      return {
        available: false,
        error: resolved.error,
        config: undefined,
        runtimeCompatibility,
        adapters: adapterSummaries,
        source: 'dsh',
      }
    }
    return {
      available: true,
      config: describeModelConfig(resolved.config),
      runtimeCompatibility,
      adapters: adapterSummaries,
      source: 'dsh',
    }
  }

  /* ---------------------------------------------------------------- */
  /* Runtime detection / health                                       */
  /* ---------------------------------------------------------------- */

  async _authFor(snapshot, context) {
    if (typeof this.authProbe !== 'function') return { status: 'unknown' }
    try {
      const result = await this.authProbe({ runtime: snapshot, config: snapshot.config, ...context })
      if (typeof result === 'string') return { status: result }
      if (result !== null && typeof result === 'object' && ['authenticated', 'required', 'unknown'].includes(result.status)) {
        return result
      }
      return { status: 'unknown' }
    } catch (error) {
      return { status: 'unknown', reason: `auth probe failed: ${error?.message ?? error}` }
    }
  }

  /** Whether the runtime executable is installed (no version/probe execution). */
  isRuntimeInstalled(runtimeId) {
    try {
      const snapshot = this.registry.snapshot(runtimeId)
      if (snapshot?.cli === undefined) return false
      const discovery = discoverRuntime({
        runtime: snapshot,
        config: snapshot.config,
        env: this.env,
        platform: this.platform,
      })
      return discovery?.found === true
    } catch {
      return false
    }
  }

  async detectRuntime(runtimeId, options = {}) {
    if (this.disposed) fail('LAUNCH_FAILED', 'runtime manager is disposed')
    const snapshot = this.registry.snapshot(runtimeId)
    const runtime = {
      ...snapshot,
      minVersion: snapshot.minVersion,
    }
    const reuseRecentMs = Number(options.reuseRecentMs)
    if (Number.isFinite(reuseRecentMs) && reuseRecentMs > 0) {
      const reusable = this._reuseRuntimeDetection(runtimeId, reuseRecentMs)
      if (reusable !== undefined) {
        this._log(runtimeId, 'info', `detected: reused recent detection version=${reusable.version ?? 'unknown'}`, { version: reusable.version, reused: true })
        return reusable
      }
    }
    const runProbeFlag = options.runProbe !== false
    const timeoutMs = options.timeoutMs ?? snapshot.config.timeoutMs ?? 10_000
    let detection = { discovery: { runtimeId, found: false, candidates: [], duplicates: [], searchedDirs: [], warnings: [], errors: [], supported: Boolean(snapshot.cli) }, probe: undefined, version: undefined }
    if (snapshot.cli !== undefined) {
      try {
        if (runProbeFlag && typeof this.runProbe === 'function' && this.runProbe !== detectRuntimeCli) {
          detection = await this.runProbe({
            runtime, config: snapshot.config, env: this.env, platform: this.platform,
            timeoutMs, signal: options.signal, cwd: options.cwd,
          })
        } else {
          detection = await detectRuntimeCli({
            runtime, config: snapshot.config, env: this.env, platform: this.platform,
            timeoutMs, signal: options.signal, cwd: options.cwd,
            runProbe: runProbeFlag ? undefined : () => undefined,
          })
          if (!runProbeFlag) detection.probe = undefined
        }
      } catch (error) {
        detection = {
          discovery: { runtimeId, found: false, candidates: [], duplicates: [], searchedDirs: [], warnings: [], errors: [{ code: error?.code ?? 'CLI_DISCOVERY_FAILED', message: error?.message ?? String(error) }], supported: true },
          probe: undefined,
          version: undefined,
        }
      }
    }
    const discovery = detection.discovery ?? { runtimeId, found: false, candidates: [], duplicates: [], searchedDirs: [], warnings: [], errors: [], supported: false }
    if (snapshot.cli !== undefined) this.registry.recordDetection(runtimeId, discovery)

    const resolved = await this._resolveCurrentModelSafe()
    const model = this._modelCompatibility(snapshot, resolved, { runtimeVersion: detection.version })
    const driverRegistered = Array.isArray(this.listRegisteredDrivers())
      ? this.listRegisteredDrivers().includes(snapshot.driverId)
      : Boolean(this.listRegisteredDrivers()?.(snapshot.driverId))
    const auth = await this._authFor(snapshot, { discovery, probe: detection.probe, version: detection.version })
    const health = evaluateRuntimeHealth({
      runtime,
      config: snapshot.config,
      discovery,
      probe: detection.probe,
      version: detection.version,
      auth: auth.status,
      model,
      driverRegistered,
      now: this.now,
    })
    if (auth.reason) health.reasons.push({ code: 'AUTH_PROBE_NOTE', message: auth.reason })
    if (discovery.warnings?.length) health.reasons.push(...discovery.warnings)
    if (!snapshot.config.enabled) {
      health.reasons.push({ code: 'RUNTIME_DISABLED', message: 'Runtime is disabled in management settings' })
    }

    const detail = {
      id: snapshot.id,
      name: snapshot.name,
      description: snapshot.description,
      driverId: snapshot.driverId,
      adapterId: snapshot.adapterId,
      runtimeMode: snapshot.runtimeMode,
      supportedModes: snapshot.supportedModes,
      capabilities: snapshot.capabilities,
      enabled: snapshot.config.enabled,
      version: health.version,
      versionSupport: health.versionSupport ?? cloneVersionSupport(snapshot.versionSupport),
      versionCompatibility: health.versionCompatibility ?? evaluateVersionSupport(health.version ?? detection.version, health.versionSupport ?? snapshot.versionSupport),
      status: health.status,
      ready: health.ready,
      driver: { id: snapshot.driverId, registered: driverRegistered },
      cli: {
        installed: discovery.found === true,
        executablePath: discovery.selectedPath,
        source: discovery.selectedSource,
        kind: discovery.executableKind,
        candidates: discovery.candidates ?? [],
        duplicates: discovery.duplicates ?? [],
        warnings: discovery.warnings ?? [],
        errors: discovery.errors ?? [],
      },
      authentication: {
        status: auth.status,
        ...(auth.reason === undefined ? {} : { note: auth.reason }),
      },
      model: {
        available: resolved.ok,
        ...(resolved.ok ? { config: describeModelConfig(resolved.config) } : { error: resolved.error }),
        compatibility: {
          status: model.status,
          compatible: model.compatible === true,
          adapterVerified: model.adapterVerified === true,
          ...(model.unverifiedReason === undefined ? {} : { unverifiedReason: model.unverifiedReason }),
          reasons: model.reasons ?? [],
          checks: model.checks ?? [],
          unsupportedParameters: model.unsupportedParameters ?? [],
        },
      },
      adapter: (() => {
        const adapter = this._adapterFor(snapshot)
        return adapter?.describe?.()
      })(),
      config: snapshot.config,
      health,
      diagnostics: {
        logs: this.getLogs(runtimeId),
        duplicates: discovery.duplicates ?? [],
      },
      lastCheckedAt: health.lastCheckedAt,
    }
    this._log(runtimeId, 'info', `detected: status=${health.status} version=${health.version ?? 'unknown'}`, {
      executable: discovery.selectedPath,
      status: health.status,
      version: health.version,
      candidates: discovery.candidates?.length ?? 0,
    })
    detail.diagnostics.logs = this.getLogs(runtimeId)
    this.cache.set(runtimeId, detail)
    if (runProbeFlag) this._rememberRuntimeDetection(runtimeId, detail)
    return detail
  }

  async detectAll(options = {}) {
    const runtimes = []
    for (const snapshot of this.registry.list()) {
      try {
        runtimes.push(await this.detectRuntime(snapshot.id, options))
      } catch (error) {
        const versionSupport = cloneVersionSupport(snapshot.versionSupport)
        runtimes.push({
          id: snapshot.id,
          name: snapshot.name,
          status: RUNTIME_STATUS.RUNTIME_ERROR,
          ready: false,
          error: { code: error?.code, message: error?.message ?? String(error) },
          ...(versionSupport === undefined ? {} : { versionSupport }),
          lastCheckedAt: this.now(),
        })
      }
    }
    const result = {
      generatedAt: this.now(),
      summary: summarizeRuntimes(runtimes),
      runtimes,
    }
    this.lastSnapshot = result
    return result
  }

  listRuntimeSummaries() {
    const source = this.lastSnapshot?.runtimes ?? this.registry.list().map((snapshot) => ({
      id: snapshot.id,
      name: snapshot.name,
      status: 'not_installed',
      ready: false,
      enabled: snapshot.config.enabled,
      versionSupport: cloneVersionSupport(snapshot.versionSupport),
    }))
    return source
  }

  async getRuntimeDetail(runtimeId, options = {}) {
    if (!options.refresh && this.cache.has(runtimeId)) return this.cache.get(runtimeId)
    return this.detectRuntime(runtimeId, options)
  }

  updateRuntimeConfig(runtimeId, patch) {
    const config = this.registry.updateConfig(runtimeId, patch)
    this.cache.delete(runtimeId)
    this.recentDetections.delete(runtimeId)
    this._log(runtimeId, 'info', 'runtime management configuration updated', { keys: Object.keys(patch ?? {}) })
    return { id: runtimeId, config }
  }

  setEnabled(runtimeId, enabled) {
    return this.updateRuntimeConfig(runtimeId, { enabled })
  }

  /* ---------------------------------------------------------------- */
  /* Launch + connection probe                                        */
  /* ---------------------------------------------------------------- */

  async _launchInput(runtimeId, options = {}) {
    const detail = options.detail ?? await this.detectRuntime(runtimeId)
    if (options.allowMissingCli !== true && (!detail.cli?.installed || !detail.cli?.executablePath)) {
      fail('CLI_NOT_FOUND', `Runtime "${runtimeId}" has no installed executable`, { runtimeId })
    }
    if (detail.enabled === false) {
      fail('RUNTIME_NOT_ENABLED', `Runtime "${runtimeId}" is disabled`, { runtimeId })
    }
    const snapshot = this.registry.snapshot(runtimeId)
    const adapter = this._adapterFor(snapshot)
    if (adapter === undefined) fail('MODEL_INCOMPATIBLE', `no model adapter for Runtime "${runtimeId}"`)
    const modelConfig = options.modelConfig ?? (await this.resolver.resolveCurrent(options.selection))
    const runtimeVersion = typeof options.runtimeVersion === 'string' && options.runtimeVersion.length > 0
      ? options.runtimeVersion
      : detail.version
    const compatibility = adapter.checkCompatibility(modelConfig, { runtimeVersion })
    if (!compatibility.compatible) {
      fail('MODEL_INCOMPATIBLE', `DSH model is not compatible with Runtime "${runtimeId}"`, { runtimeId, compatibility })
    }
    if (compatibility.adapterVerified === false && options.allowUnverified !== true && !this.allowUnverifiedAdapters) {
      fail('MODEL_ADAPTER_UNVERIFIED', compatibility.unverifiedReason ?? `adapter for "${runtimeId}" is unverified`)
    }
    let secretValue = options.secretValue
    if (secretValue === undefined) {
      const secretRef = modelConfig.credentials?.secretRef
      if (typeof secretRef === 'string' && secretRef.length > 0) {
        secretValue = await this.resolver.resolveSecret(secretRef)
        if (secretValue === undefined) {
          fail('MODEL_SECRET_UNAVAILABLE', `DSH credential reference "${secretRef}" is not configured`, { runtimeId, secretRef })
        }
      }
    }
    return { detail, snapshot, adapter, modelConfig, secretValue, compatibility }
  }

  async _prepareLaunch(runtimeId, options = {}) {
    const { detail, snapshot, adapter, modelConfig, secretValue } = await this._launchInput(runtimeId, options)
    const executable = detail.cli?.executablePath
      ?? (options.allowMissingCli === true ? 'embedded-sdk' : undefined)
    const runtimeVersion = typeof options.runtimeVersion === 'string' && options.runtimeVersion.length > 0
      ? options.runtimeVersion
      : detail.version
    const spec = this.launcher.prepareLaunch({
      runtimeId,
      executable,
      adapter,
      modelConfig,
      secretValue,
      runtimeConfig: snapshot.config,
      extraArgs: options.extraArgs,
      allowUnverified: options.allowUnverified === true || this.allowUnverifiedAdapters,
      runtimeVersion,
      env: options.env ?? this.env,
      cwd: options.cwd,
      // O8: non-sensitive session digest for the temp-dir ownership marker.
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    })
    this._log(runtimeId, 'info', 'launch specification prepared', {
      adapter: adapter.id,
      args: spec.args.length,
      tempConfig: spec.tempDir !== undefined,
      appliedParameters: spec.appliedParameters?.map((item) => item.name) ?? [],
      unsupportedParameters: spec.unsupportedParameters ?? [],
    })
    return spec
  }

  /** Internal: secret-bearing launch spec. Never expose over the Management HTTP API. */
  async prepareLaunch(runtimeId, options = {}) {
    return this._prepareLaunch(runtimeId, options)
  }

  /** Internal: launch a Runtime process; returns a launcher handle without env/secret fields. */
  async launchRuntime(runtimeId, options = {}) {
    const spec = await this._prepareLaunch(runtimeId, options)
    const timeoutMs = options.timeoutMs ?? this.registry.getConfig(runtimeId).timeoutMs
    const handle = this.launcher.launch(spec, {
      timeoutMs,
      stdin: options.stdin,
      signal: options.signal,
      onStdout: options.onStdout,
      onStderr: options.onStderr,
    })
    this._log(runtimeId, 'info', `process started pid=${handle.pid}`, { pid: handle.pid })
    void handle.exited.then((result) => {
      this._log(runtimeId, result.ok ? 'info' : 'warn', `process exited code=${result.code ?? 'null'} timedOut=${result.timedOut}`, {
        pid: handle.pid,
        code: result.code,
        timedOut: result.timedOut,
      })
    })
    return handle
  }

  async testConnection(runtimeId, options = {}) {
    const detail = await this.detectRuntime(runtimeId, { runProbe: true, signal: options.signal })
    if (!detail.cli.installed || !detail.cli.executablePath) {
      return { ok: false, runtimeId, stage: 'cli', status: detail.status, reasons: detail.health.reasons }
    }
    const snapshot = this.registry.snapshot(runtimeId)
    if (!snapshot.config.connectionProbeArgs) {
      const configured = snapshot.cli?.versionArgs
      if (!Array.isArray(configured)) {
        return { ok: false, runtimeId, stage: 'launch', reasons: [{ code: 'CONNECTION_PROBE_UNSUPPORTED', message: 'no connection probe arguments are configured for this Runtime' }] }
      }
    }
    let spec
    try {
      spec = await this._prepareLaunch(runtimeId, {
        ...options,
        detail,
        allowUnverified: options.allowUnverified === true,
        extraArgs: [],
      })
      // A runtime launch test must not append the adapter's model flag to a
      // version probe (for example `claude --version --model ...`).
      spec.args = [...(snapshot.config.connectionProbeArgs ?? snapshot.cli?.versionArgs ?? []), ...(options.extraArgs ?? [])]
    } catch (error) {
      this._log(runtimeId, 'warn', `connection test could not prepare launch: ${error?.code ?? 'ERROR'} ${error?.message ?? error}`)
      return {
        ok: false,
        runtimeId,
        stage: error?.code === 'MODEL_INCOMPATIBLE' ? 'model' : error?.code === 'MODEL_ADAPTER_UNVERIFIED' ? 'adapter' : 'launch',
        error: { code: error?.code, message: error?.message ?? String(error) },
        reasons: error?.details?.compatibility?.reasons ?? [],
      }
    }
    const handle = this.launcher.launch(spec, {
      timeoutMs: options.timeoutMs ?? snapshot.config.timeoutMs,
      signal: options.signal,
    })
    const result = await handle.exited
    this._log(runtimeId, result.ok ? 'info' : 'warn', `connection probe ${result.ok ? 'passed' : 'failed'} code=${result.code ?? 'null'}`, {
      pid: result.pid,
      timedOut: result.timedOut,
      code: result.code,
    })
    return {
      ok: result.ok === true && !result.timedOut,
      runtimeId,
      stage: 'runtime',
      exitCode: result.code,
      signal: result.signal,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      stdout: result.stdout,
      stderr: result.stderr,
      note: 'This verifies executable launch with DSH model configuration; it does not make a model API request.',
    }
  }

  /* ---------------------------------------------------------------- */
  /* Session model binding                                            */
  /* ---------------------------------------------------------------- */

  async resolveModelForSession(input) {
    return this.bindingService.resolveForSession(input)
  }

  async getModelBinding(sessionId) {
    return this.bindingService.getBinding(sessionId)
  }

  async switchSessionModel(input) {
    return this.bindingService.switchModel(input)
  }

  /**
   * Explicitly refresh an existing Session Model Binding from the current DSH
   * model configuration (1.4 O7). Default resume never calls this: it is an
   * opt-in operation for endpoint/parameter/credential-reference changes. The
   * provider/model identity must stay the same; changing the model must use an
   * explicit model switch instead.
   */
  async refreshSessionModelBinding(input = {}) {
    const { sessionId, runtimeId, driverId, selection } = input
    if (typeof sessionId !== 'string' || sessionId.length === 0) fail('MODEL_BINDING_MISSING', 'sessionId is required')
    if (typeof runtimeId !== 'string' || runtimeId.length === 0 || typeof driverId !== 'string' || driverId.length === 0) {
      fail('MODEL_BINDING_MISSING', 'runtimeId and driverId are required')
    }
    const existing = await this.bindingService.getBinding(sessionId)
    if (existing === undefined) fail('MODEL_BINDING_MISSING', `Session "${sessionId}" has no model binding to refresh`)
    if (existing.runtimeId !== runtimeId || existing.driverId !== driverId) {
      fail('MODEL_SWITCH_FORBIDDEN', `Session "${sessionId}" is bound to ${existing.runtimeId}/${existing.driverId}; refusing to refresh on ${runtimeId}/${driverId}`, {
        sessionId,
        bound: { runtimeId: existing.runtimeId, driverId: existing.driverId },
        requested: { runtimeId, driverId },
      })
    }
    const targetSelection = selection === undefined ? modelSelectionFromBinding(existing) : normalizeModelSwitchSelection(selection)
    if (targetSelection === undefined
      || targetSelection.provider !== existing.model.providerId
      || targetSelection.model !== existing.model.modelId) {
      fail('MODEL_SWITCH_FORBIDDEN', `explicit binding refresh must keep provider/model ${existing.model.providerId}/${existing.model.modelId}; use an explicit model switch to change models`, {
        sessionId,
        bound: { providerId: existing.model.providerId, modelId: existing.model.modelId },
        ...(targetSelection === undefined ? {} : { requested: { providerId: targetSelection.provider, modelId: targetSelection.model } }),
      })
    }
    const target = await previewModelSwitch({
      manager: this,
      runtimeId,
      driverId,
      selection: targetSelection,
      ...(input.runtimeVersion === undefined ? {} : { compatibilityOptions: { runtimeVersion: input.runtimeVersion } }),
    })
    // Refresh must not commit a binding whose credential cannot actually be resolved.
    await resolveModelSwitchCredential({ manager: this, target })
    const now = this.now()
    const binding = buildModelBinding({
      sessionId,
      runtimeId,
      driverId,
      modelConfig: target.config,
      bindingMode: 'switched',
      previous: existing,
      now,
      refreshReason: 'explicit-config-refresh',
    })
    const written = await this.bindingService.store.write(JSON.parse(JSON.stringify(binding)))
    return {
      binding: JSON.parse(JSON.stringify(written ?? binding)),
      source: 'refresh',
      switched: true,
      refreshReason: 'explicit-config-refresh',
      previousRevision: existing.model.source?.revision,
      compatibility: target.compatibility,
    }
  }

  /** Persist the pending binding once the live DSH Agent/Session exists. */
  flushModelBinding(agent) {
    return typeof this.bindingStore?.flush === 'function' ? this.bindingStore.flush(agent) : false
  }

  /** Drop an unflushed pending binding after a failed Session create. */
  discardModelBinding(sessionId) {
    return typeof this.bindingStore?.discard === 'function' ? this.bindingStore.discard(sessionId) : false
  }

  /* ---------------------------------------------------------------- */
  /* Cleanup                                                          */
  /* ---------------------------------------------------------------- */

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.cache.clear()
    this.recentDetections.clear()
    this.launcher.dispose()
  }
}

export function createAgentRuntimeManager(options = {}) {
  return new AgentRuntimeManager(options)
}
