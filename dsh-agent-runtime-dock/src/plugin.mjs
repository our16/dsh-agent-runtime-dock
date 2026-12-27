/**
 * DSH 0.3 Cordis plugin entry for the Agent Runtime Dock (M1).
 *
 * Lifecycle:
 *   1. Capture the official AgentLoop factory through an isolated facade.
 *   2. Register the Native Driver as an ordinary driver.
 *   3. Register the Dock itself as the single `ctx.agents` factory.
 *
 * Unloading the plugin disposes the captured AgentLoop (which owns live agent
 * teardown), releases the captured factory, removes the root factory slot, and
 * drops all in-memory routing state.
 */

import os from 'node:os'
import path from 'node:path'
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop'
import { createAgentRuntimeDock } from './dock.mjs'
import { assertDshHostCompatible } from './dsh-compat.mjs'
import { DOCK_SERVICE_NAME } from './protocol.mjs'
import { captureAgentLoopFactory } from './capture.mjs'
import { createNativeDriver } from './native-driver.mjs'
import { SessionLinkStore } from './link-store.mjs'
import { AgentRuntimeManager } from './management/manager.mjs'
import { JsonRuntimeConfigStore, RuntimeRegistry } from './management/runtime-registry.mjs'
import { SessionModelBindingStore } from './management/session-model-binding-store.mjs'
import { createManagementConsole } from './management/console-server.mjs'
import { createAgentRuntimeDockUiApi, seedDockFromUiConfig, UI_API_PREFIX, uiConfigPathFromStateFile } from './management/ui-api.mjs'
import { createOpenCodeDriver, loadOpenCodeSdk } from './drivers/opencode/index.mjs'
import { createClaudeDriver } from './drivers/claude/index.mjs'

export const name = 'agent-runtime-dock'
export const inject = Object.freeze([
  'agents',
  'sessions',
  'llm',
  'tools',
  'systemPrompt',
  'sessionProjections',
  'sessionData',
  'approval',
])

export async function apply(ctx, config = {}) {
  // Defense in depth for direct `./plugin` entry imports: never register any
  // service, driver, or factory on an unsupported DSH host.
  assertDshHostCompatible()
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('agent-runtime-dock config must be an object')
  }
  // Eager OpenCode warm-up is on by default in production; node:test opts in.
  const openCodePrewarmConfig = config.openCode?.prewarm
  const openCodePrewarmEnabled = openCodePrewarmConfig === true
    || (openCodePrewarmConfig !== false && process.env.NODE_TEST_CONTEXT === undefined)
  const nativeDriverId = config.nativeDriverId ?? config.native?.driverId ?? 'native'
  const linkStore = new SessionLinkStore({ ctx })
  const dock = createAgentRuntimeDock({
    contractVersion: config.contractVersion,
    levelMismatchPolicy: config.levelMismatchPolicy,
    sessionDrivers: config.sessionDrivers,
    linkStore,
  })

  let capture
  let nativeDriver
  let manager
  let consoleHandle
  let startupDetection
  let openCodeDriver
  let claudeDriver
  try {
    capture = await captureAgentLoopFactory(ctx, AgentLoop, {
      loopConfig: { maxParallelToolCalls: config.maxParallelToolCalls ?? 1 },
      onEvent: (event, detail) => {
        if (typeof config.onCaptureEvent === 'function') {
          try {
            config.onCaptureEvent(event, detail)
          } catch {
            // Diagnostic callback failures must never break plugin startup.
          }
        }
      },
    })

    nativeDriver = createNativeDriver({
      factory: capture.factory,
      driverId: nativeDriverId,
      runtimeKind: config.native?.runtimeKind,
      version: config.version,
    })
    dock.registerDriver(nativeDriver)

    const defaultDriver = config.defaultDriver ?? nativeDriverId
    dock.setDefaultDriver(defaultDriver)

    if (typeof ctx.provide === 'function') {
      ctx.provide(DOCK_SERVICE_NAME, dock)
    }

    // M2 Runtime Management layer (CLI discovery, health, model resolver,
    // launcher, session model binding). It stays optional/soft-failing when
    // DSH services such as agentDefaultModel/settings are absent.
    const managementConfig = config.management ?? {}
    const stateFile = managementConfig.stateFile ?? (
      managementConfig.persist === false
        ? undefined
        : path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'agent-runtime-dock', 'runtimes.json')
    )
    const runtimeRegistry = new RuntimeRegistry({
      configStore: stateFile === undefined ? undefined : new JsonRuntimeConfigStore(stateFile),
    })
    const bindingStore = new SessionModelBindingStore({
      ctx,
      getAgent: (sessionId) => ctx.get('agents')?.get?.(sessionId),
    })
    manager = new AgentRuntimeManager({
      ctx,
      registry: runtimeRegistry,
      bindingStore,
      listRegisteredDrivers: () => dock.listDrivers().map((driver) => driver.id),
      allowUnverifiedAdapters: managementConfig.allowUnverifiedAdapters === true,
    })
    dock.management = manager
    const openCodeDriverId = config.openCode?.driverId ?? 'opencode'
    const openCodeStateRoot = stateFile === undefined ? undefined : path.join(path.dirname(stateFile), 'opencode-sessions')
    openCodeDriver = createOpenCodeDriver({
      manager,
      loopCtx: ctx,
      driverId: openCodeDriverId,
      runtimeId: 'opencode',
      stateRoot: openCodeStateRoot,
      approvalTimeoutMs: config.openCode?.approvalTimeoutMs,
      executionTimeoutMs: config.openCode?.executionTimeoutMs,
      maxParallelToolCalls: config.openCode?.maxParallelToolCalls ?? config.maxParallelToolCalls ?? 1,
    })
    dock.registerDriver(openCodeDriver)
    ctx.effect(() => () => openCodeDriver.dispose(), 'agentRuntimeDock.openCodeDriver.dispose()')
    // Startup GC (O8): remove only plugin-owned stale launch temp dirs and
    // OpenCode state leftovers; live/valid sessions and unmarked dirs are kept.
    // Under node:test the default is disabled so tests never touch real user
    // dirs unless they opt in with an isolated gc.tempRoot; production runs it.
    const gcConfig = managementConfig.gc ?? {}
    const gcEnabled = gcConfig.enabled === true || (gcConfig.enabled !== false && process.env.NODE_TEST_CONTEXT === undefined)
    if (gcEnabled) {
      try {
        await manager.launcher.startupGc({
          tempRoot: typeof gcConfig.tempRoot === 'string' && gcConfig.tempRoot.length > 0 ? gcConfig.tempRoot : manager.launcher.tempRoot,
          stateRoot: openCodeStateRoot,
          ...(gcConfig.ttlMs === undefined ? {} : { ttlMs: gcConfig.ttlMs }),
          isSessionReferenced: (sessionId) => {
            try {
              if (dock.liveHandles?.has?.(sessionId)) return true
              if (ctx.agents?.get?.(sessionId) !== undefined) return true
              if (ctx.sessions?.get?.(sessionId) !== undefined) return true
              return false
            } catch { return true }
          },
        })
      } catch { /* best-effort startup GC must never break plugin startup */ }
    }
    const claudeDriverId = config.claude?.driverId ?? 'claude'
    claudeDriver = createClaudeDriver({
      manager,
      loopCtx: ctx,
      driverId: claudeDriverId,
      runtimeId: 'claude-code',
      sdk: config.claude?.sdk,
      approvalTimeoutMs: config.claude?.approvalTimeoutMs,
      executionTimeoutMs: config.claude?.executionTimeoutMs,
      ...(config.claude?.model === undefined ? {} : { model: config.claude.model }),
      ...(config.claude?.permissionMode === undefined ? {} : { permissionMode: config.claude.permissionMode }),
      ...(config.claude?.includePartialMessages === undefined ? {} : { includePartialMessages: config.claude.includePartialMessages }),
      ...(config.claude?.queryOptions === undefined ? {} : { queryOptions: config.claude.queryOptions }),
    })
    dock.registerDriver(claudeDriver)
    ctx.effect(() => () => claudeDriver.dispose(), 'agentRuntimeDock.claudeDriver.dispose()')

    // Native DSH UI backend. UI-owned selections persist next to the
    // management state file and are restored before the UI is served.
    const uiConfigPath = stateFile === undefined ? undefined : uiConfigPathFromStateFile(stateFile)
    if (uiConfigPath !== undefined) {
      try { await seedDockFromUiConfig(dock, uiConfigPath) } catch { /* stale UI config must not break startup */ }
    }
    const sessionIsBlank = async (sessionId) => {
      try {
        const agent = ctx.agents?.get?.(sessionId)
        if (agent === undefined) return false
        if (agent.status === 'running') return false
        const session = agent.session
        // Prefer the durable event log: a session is blank iff no turn has
        // ever started. This avoids stale/absent projection state after a
        // createFromData rebind.
        if (typeof session?.snapshotEvents === 'function') {
          return !session.snapshotEvents().some((event) => event?.type === 'turn/start')
        }
        const boundary = ctx.agents.turnBoundaryOf(session)
        return boundary.openTurnStartSeq === null && boundary.lastTurn === 0
      } catch { return false }
    }
    const forbiddenSwitch = (sessionId, driverId) => Object.assign(
      new Error('Session "' + sessionId + '" is bound and cannot switch to driver "' + driverId + '"'),
      { code: 'DRIVER_SWITCH_FORBIDDEN' },
    )
    const rebindBlankSession = async (sessionId, driverId) => {
      const record = dock.liveHandles?.get?.(sessionId)
      if (record === undefined || !(await sessionIsBlank(sessionId))) throw forbiddenSwitch(sessionId, driverId)
      // Dispose the live agent (removes its session from the host store), then
      // recreate it on the same session id/data under the newly selected driver.
      await record.handle.dispose()
      let data
      try {
        data = await ctx.sessionData.open(sessionId, { mode: 'write' })
      } catch (error) {
        throw Object.assign(new Error('blank rebind could not reopen session data: ' + String(error?.message ?? error)), { code: 'DRIVER_SWITCH_FORBIDDEN', cause: error })
      }
      const previousSelection = dock.getSelectedDriver(sessionId)
      const rollbackDriverId = previousSelection ?? dock.getBinding?.(sessionId) ?? dock.getDefaultDriver?.()
      dock.sessionDrivers.set(sessionId, driverId)
      try {
        // The session data writer flushes its own buffered events; calling
        // data.flush() again here re-appends the same batch and triggers an
        // append-seq mismatch (expected N+2, got N). Do not flush manually.
        await ctx.agents.createFromData(data, {
          mode: 'create',
          agentOptions: record.agentOptions,
          setup: record.setup,
        })
      } catch (error) {
        // DSH's client removes its per-session projection store when a Session
        // is disposed; after a successful rollback the recreated Session needs
        // a fresh client projection store too (otherwise the model picker stays
        // on the pre-switch model). Report that only a reload can refresh it.
        let rollbackRecreated = false
        // The factory owns `data`, but close defensively in case a driver
        // rejected in preflight before closing it; otherwise the rollback open
        // below fails with SessionAlreadyOwnedError and strands the session.
        await Promise.resolve(data.close?.()).catch(() => {})
        if (rollbackDriverId !== undefined) dock.sessionDrivers.set(sessionId, rollbackDriverId)
        else dock.sessionDrivers.delete(sessionId)
        // Best-effort rollback to the previous driver so the blank session is
        // not stranded without a live Agent or an open write lease.
        try {
          const retry = await ctx.sessionData.open(sessionId, { mode: 'write' })
          await ctx.agents.createFromData(retry, {
            mode: 'create',
            agentOptions: record.agentOptions,
            setup: record.setup,
          })
          rollbackRecreated = ctx.agents?.get?.(sessionId) !== undefined
        } catch { /* original error wins */ }
        if (previousSelection === undefined) dock.sessionDrivers.delete(sessionId)
        else dock.sessionDrivers.set(sessionId, previousSelection)
        if (error !== null && typeof error === 'object') {
          try {
            const existingDetails = error.details !== null && typeof error.details === 'object' ? error.details : {}
            error.details = { ...existingDetails, sessionId, driverId, sessionRecreated: rollbackRecreated }
          } catch { /* diagnostics flag is best-effort; the original error wins */ }
        }
        throw error
      }
    }
    // The client polls this UI state right after the session view has loaded.
    // Use that signal (not plugin startup) to warm the OpenCode runtime
    // detection: spawning `opencode --version` while DSH was still loading its
    // plugins delayed the first paint. It runs once in the background; the
    // manager's recent-detection cache lets the first switch reuse the result.
    let openCodeDetectionWarmup
    const warmOpenCodeDetection = () => {
      if (openCodeDetectionWarmup !== undefined) return
      openCodeDetectionWarmup = true
      try {
        void manager.detectRuntime('opencode').catch(() => { /* the first real switch re-detects */ })
      } catch { /* best effort */ }
    }
    try {
      if (typeof ctx.inject === 'function') {
        ctx.inject(['webServer'], (webCtx) => {
          const webServer = webCtx.webServer
          if (webServer === undefined || typeof webServer.register !== 'function') return
          const handler = createAgentRuntimeDockUiApi({
            dock, configPath: uiConfigPath, isBlank: sessionIsBlank, rebind: rebindBlankSession,
            onStateRequest: () => { if (openCodePrewarmEnabled) warmOpenCodeDetection() },
          })
          const dispose = webServer.register({ kind: 'prefix', path: UI_API_PREFIX, auth: 'anonymous', handler })
          webCtx.effect(() => () => { try { dispose() } catch { /* ignore */ } }, 'agentRuntimeDock.uiApi.dispose()')
        })
      }
    } catch { /* UI API is optional; never break the Dock on non-web profiles */ }

    if (typeof ctx.provide === 'function') {
      ctx.provide('agentRuntimeManagement', manager)
    }
    ctx.effect(() => () => {
      try { consoleHandle?.close?.() } catch { /* ignore */ }
      manager?.dispose()
    }, 'agentRuntimeDock.management.dispose()')

    if (managementConfig.console?.enabled === true) {
      consoleHandle = await createManagementConsole({
        manager,
        host: managementConfig.console.host ?? '127.0.0.1',
        port: managementConfig.console.port ?? 0,
        token: managementConfig.console.token,
        // Stage D: unified Harness views are rebuilt from durable session
        // events and registered driver manifests, never from UI state.
        eventSource: (sessionId) => {
          try {
            const agent = ctx.agents?.get?.(sessionId)
            const session = agent?.session ?? ctx.sessions?.get?.(sessionId)
            if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents()
            if (Array.isArray(session?.events)) return session.events
          } catch { /* read-only projection must not break the console */ }
          return []
        },
        drivers: () => dock.listDrivers(),
        capabilityEvidence: managementConfig.capabilityEvidence,
      })
      if (typeof ctx.provide === 'function') {
        ctx.provide('agentRuntimeConsole', {
          url: consoleHandle.url,
          host: consoleHandle.host,
          port: consoleHandle.port,
        })
      }
    }
    if (managementConfig.autoDetectOnStart === true) {
      startupDetection = manager.detectAll().catch(() => undefined)
      void startupDetection
    }

    // Dispose live native sessions through the driver before the captured loop
    // itself tears down. Handle disposal is memoized by the official loop, so
    // this cooperates with FactoryOwnership cleanup rather than racing it.
    ctx.effect(() => () => nativeDriver.dispose(), 'agentRuntimeDock.nativeDriver.dispose()')

    // The Dock becomes the ONE factory on the host registry. This call
    // registers its own Cordis effect on this plugin context.
    ctx.agents.setFactory(dock)
    dock.factoryAttached = true

    // Warm the embedded OpenCode SDK import in the background so the first
    // blank-session switch to OpenCode does not wait ~2s for the dynamic
    // import. The host creation itself stays lazy (no host/DB/temp dir is
    // created here), and failures are ignored so the first real use retries.
    // Disabled under node:test by default; tests opt in with openCode.prewarm.
    if (openCodePrewarmEnabled) {
      const configuredDelay = Number(config.openCode?.prewarmDelayMs)
      const delay = Number.isFinite(configuredDelay) && configuredDelay >= 0 ? configuredDelay : 800
      const prewarmTimer = setTimeout(() => {
        try {
          void loadOpenCodeSdk().catch(() => { /* first real OpenCode use retries */ })
        } catch { /* best effort */ }
      }, delay)
      prewarmTimer.unref?.()
      ctx.effect(() => () => { try { clearTimeout(prewarmTimer) } catch { /* ignore */ } }, 'agentRuntimeDock.openCodePrewarm.dispose()')
    }

    ctx.effect(
      () => () => {
        dock.factoryAttached = false
        dock.dispose()
      },
      'agentRuntimeDock.dispose()',
    )
    // Cordis treats a plugin apply() return value as an effect; return nothing.
  } catch (error) {
    dock.factoryAttached = false
    try { await consoleHandle?.close?.() } catch { /* ignore */ }
    manager?.dispose()
    await capture?.disposeLoop?.().catch(() => {})
    if (nativeDriver !== undefined) {
      await Promise.resolve(nativeDriver.dispose()).catch(() => {})
    }
    await Promise.resolve(openCodeDriver?.dispose?.()).catch(() => {})
    await Promise.resolve(claudeDriver?.dispose?.()).catch(() => {})
    dock.dispose()
    throw error
  }
}
