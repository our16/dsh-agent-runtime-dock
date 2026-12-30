/**
 * ACP Driver: one DSH Session bound to one native ACP session through an
 * AcpCoreManager. The ACP process/connection is shared across main sessions
 * and one-shot Subagent runs for the same Core.
 */

import { createExternalAgentHandle } from '../../runtime/external-agent-facade.mjs'
import { DriverResumeFailedError } from '../../errors.mjs'
import { assertDriverLink, sessionLinkFromEvents } from '../../link.mjs'
import { StandardAgentDriver } from '../standard-driver.mjs'
import { acpError, ACP_ERROR_CODES } from './errors.mjs'
import { resolveAcpExtensions } from './profile.mjs'
import { acpManifest, ACP_RUNTIME_ID, ACP_RUNTIME_KIND } from './capabilities.mjs'
import { AcpRuntimeContext, AcpSessionRuntime } from './session.mjs'
import { AcpHostToolBridge } from './host-tool-bridge.mjs'
import { createPluginRecordAppender } from '../../session-store-host.mjs'
import { AcpModelSelectionController, initialAcpModelSelection } from './model-selection.mjs'

const DEFAULT_CWD = () => process.cwd()
const SECRET_ENV_KEY = /(?:key|token|secret|password|credential|auth)/i

function defaultCwd(meta) {
  return typeof meta?.cwd === 'string' && meta.cwd.length > 0 ? meta.cwd : DEFAULT_CWD()
}

function secretValues(core) {
  const out = []
  for (const [key, value] of Object.entries(core?.env ?? {})) {
    if (SECRET_ENV_KEY.test(key) && typeof value === 'string' && value.length >= 4) out.push(value)
  }
  return out
}

function buildAcpLink(context) {
  return {
    runtimeKind: ACP_RUNTIME_KIND,
    nativeSessionId: context.nativeSessionId ?? null,
    nativeCwd: context.cwd,
    nativeFormatVersion: '1',
    extra: {
      coreId: context.coreId,
      driverId: context.driverId,
      dshSessionId: context.dshSessionId,
      nativeSessionId: context.nativeSessionId ?? null,
      protocolVersion: context.manager?.connection?.negotiatedProtocolVersion ?? context.manager?.core?.protocolVersion,
    },
  }
}

function resumeFailed(sessionId, message, cause) {
  return new DriverResumeFailedError(message, {
    cause,
    details: { sessionId, driverId: 'acp' },
  })
}

function applyModelState(context, result) {
  const models = result?.models
  if (models !== null && typeof models === 'object' && !Array.isArray(models)) {
    if (Array.isArray(models.availableModels)) context.availableModels = models.availableModels
    if (typeof models.currentModelId === 'string') context.currentModelId = models.currentModelId
  }
}

async function applyConfigOptions(connection, sessionId, core) {
  const entries = Object.entries(core?.configOptions ?? {})
  for (const [configId, value] of entries) {
    await connection.setConfigOption(sessionId, configId, value)
  }
}

async function startHostToolBridge(loopCtx, facade, dshSessionId, connection, core) {
  if (loopCtx?.tools === undefined || typeof loopCtx.tools.getAll !== 'function') return undefined
  if (connection?.capabilities === undefined) return undefined
  try {
    const bridge = new AcpHostToolBridge({
      context: loopCtx,
      facade,
      dshSessionId,
      nativeSessionId: null,
      maxParallelToolCalls: core?.maxParallelToolCalls ?? 1,
    })
    await bridge.start()
    return bridge
  } catch {
    return undefined
  }
}

function mcpServersFor(extensions, connection, bridge) {
  const servers = Array.isArray(extensions?.mcpServers) ? extensions.mcpServers.map((item) => ({ ...item })) : []
  if (bridge !== undefined && connection?.capabilities !== undefined) {
    // ACP mandates stdio; HTTP is optional. Prefer HTTP when advertised.
    const transport = connection.capabilities?.mcpCapabilities?.http === true ? 'http' : 'stdio'
    servers.push(bridge.mcpServerDescriptor(transport))
  }
  return servers
}

export function buildAcpDriver(options = {}) {
  const { core, manager, loopCtx } = options
  if (core === undefined || manager === undefined) {
    throw new TypeError('buildAcpDriver requires core and manager')
  }
  const driverId = options.driverId ?? core.id
  const runtimeId = options.runtimeId ?? ACP_RUNTIME_ID
  const extensions = resolveAcpExtensions(core)
  const active = new Map()

  function contextFor(sessionId) {
    return active.get(sessionId)
  }

  function liveReattach(sessionId) {
    const live = contextFor(sessionId)
    if (live === undefined || live.facade === undefined) return undefined
    return {
      agent: live.facade,
      runtime: live.runtime,
      link: buildAcpLink(live),
      dispose: () => live.dispose(),
    }
  }

  function modelController(sessionOptions) {
    const initialSelection = initialAcpModelSelection(sessionOptions?.agentOptions)
    return (facade) => new AcpModelSelectionController({
      facade,
      ...(initialSelection === undefined ? {} : { initialSelection }),
    })
  }

  async function copyResultModelState(context, result) {
    applyModelState(context, result)
  }

  async function createForSession(ownerCtx, sessionOptions = {}, inputData) {
    const dshSessionId = sessionOptions.sessionId ?? inputData?.header?.id
    if (typeof dshSessionId !== 'string' || dshSessionId.length === 0) {
      throw new TypeError('ACP Driver createAgent() requires a sessionId')
    }
    const meta = sessionOptions.meta ?? (inputData === undefined ? undefined : { cwd: inputData.header?.cwd })
    const cwd = defaultCwd(meta)
    let connection
    try {
      connection = await manager.ensureReady()
    } catch (error) {
      throw acpError(
        ACP_ERROR_CODES.CONNECTION_FAILED,
        'ACP Core could not start: ' + String(error?.message ?? error),
        { cause: error, details: { sessionId: dshSessionId, coreId: core.id } },
      )
    }
    let context
    let handle
    try {
      context = new AcpRuntimeContext({
        dshSessionId,
        driverId,
        coreId: core.id,
        runtimeId,
        manager,
        nativeSessionId: null,
        cwd,
        approvalService: loopCtx?.approval,
        context: loopCtx,
        secrets: secretValues(core),
        hooks: extensions.hooks,
        onDisposed: () => active.delete(dshSessionId),
      })
      const runtime = new AcpSessionRuntime(context, {
        executionTimeoutMs: core.timeouts?.executionMs ?? 0,
        cancelTimeoutMs: core.timeouts?.cancelMs ?? 2000,
      })
      context.runtime = runtime
      const link = buildAcpLink(context)
      context.link = link
      handle = await createExternalAgentHandle({
        loopCtx,
        ownerCtx,
        sessionId: dshSessionId,
        meta,
        agentOptions: sessionOptions.agentOptions ?? {},
        source: 'startup',
        driverRuntime: runtime,
        driverId,
        link,
        signal: sessionOptions.signal,
        data: inputData,
        prepareMode: 'create',
        setup: sessionOptions.setup,
        modelController: modelController(sessionOptions),
      })
      const bridge = await startHostToolBridge(loopCtx, handle.agent, dshSessionId, connection, core)
      context.hostToolBridge = bridge
      const mcpServers = mcpServersFor(extensions, connection, bridge)
      const opened = await manager.openSession({ cwd, mcpServers, signal: sessionOptions.signal })
      context.nativeSessionId = opened.sessionId
      link.nativeSessionId = opened.sessionId
      if (link.extra !== undefined) link.extra.nativeSessionId = opened.sessionId
      if (bridge !== undefined) bridge.nativeSessionId = opened.sessionId
      await copyResultModelState(context, opened.result)
      await applyConfigOptions(connection, opened.sessionId, core)
      context.appendRecord = await createPluginRecordAppender(handle.agent.session)
      context.attachFacade(handle.agent)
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
      if (cleanupFailure !== undefined && error !== null && typeof error === 'object') error.cleanupFailure = cleanupFailure
      if (String(error?.code ?? '').startsWith('ACP_')) throw error
      throw acpError(
        ACP_ERROR_CODES.SESSION_CREATE_FAILED,
        'ACP session could not be attached to DSH: ' + String(error?.message ?? error),
        { cause: error, details: { sessionId: dshSessionId, coreId: core.id } },
      )
    }
  }

  async function restoreFromData(ownerCtx, data, sessionOptions = {}, link) {
    const sessionId = data?.header?.id ?? data?.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TypeError('ACP Driver restore requires a sessionId')
    }
    const cwd = typeof data?.header?.cwd === 'string' && data.header.cwd.length > 0
      ? data.header.cwd
      : defaultCwd(sessionOptions.meta)
    const nativeSessionId = link?.nativeSessionId
    if (typeof nativeSessionId !== 'string' || nativeSessionId.length === 0) {
      await Promise.resolve(data.close?.()).catch(() => {})
      throw resumeFailed(sessionId, 'ACP session link has no native session id', undefined)
    }
    let connection
    try {
      connection = await manager.ensureReady()
    } catch (error) {
      await Promise.resolve(data.close?.()).catch(() => {})
      throw resumeFailed(sessionId, 'ACP Core could not start for resume: ' + String(error?.message ?? error), error)
    }
    let dataPassed = false
    let context
    let handle
    try {
      context = new AcpRuntimeContext({
        dshSessionId: sessionId,
        driverId,
        coreId: core.id,
        runtimeId,
        manager,
        nativeSessionId,
        cwd,
        approvalService: loopCtx?.approval,
        context: loopCtx,
        secrets: secretValues(core),
        hooks: extensions.hooks,
        onDisposed: () => active.delete(sessionId),
      })
      const runtime = new AcpSessionRuntime(context, {
        executionTimeoutMs: core.timeouts?.executionMs ?? 0,
        cancelTimeoutMs: core.timeouts?.cancelMs ?? 2000,
      })
      context.runtime = runtime
      const restoredLink = buildAcpLink(context)
      context.link = restoredLink
      dataPassed = true
      handle = await createExternalAgentHandle({
        loopCtx,
        ownerCtx,
        sessionId,
        meta: { cwd },
        agentOptions: sessionOptions.agentOptions ?? {},
        source: 'resume',
        driverRuntime: runtime,
        driverId,
        link: restoredLink,
        signal: sessionOptions.signal,
        data,
        prepareMode: 'restore',
        setup: sessionOptions.setup,
        modelController: modelController(sessionOptions),
      })
      data = undefined
      const bridge = await startHostToolBridge(loopCtx, handle.agent, sessionId, connection, core)
      context.hostToolBridge = bridge
      const mcpServers = mcpServersFor(extensions, connection, bridge)
      const resumed = await manager.resumeSession({
        sessionId: nativeSessionId,
        cwd,
        mcpServers,
        signal: sessionOptions.signal,
      })
      if (bridge !== undefined) bridge.nativeSessionId = nativeSessionId
      await copyResultModelState(context, resumed.result)
      await applyConfigOptions(connection, nativeSessionId, core)
      context.appendRecord = await createPluginRecordAppender(handle.agent.session)
      context.attachFacade(handle.agent)
      runtime.turnCounter = handle.agent.session.snapshotEvents().filter((event) => event.type === 'turn/start').length
      context.disposeAgent = () => handle.dispose()
      active.set(sessionId, context)
      return { ...handle, link: restoredLink, originalHandle: handle }
    } catch (error) {
      let cleanupFailure
      if (handle !== undefined) {
        try { await handle.dispose() } catch (failure) { cleanupFailure = failure }
      } else {
        if (!dataPassed) {
          try { await Promise.resolve(data?.close?.()) } catch (failure) { cleanupFailure = failure }
        }
        if (context === undefined) {
          try { await manager.closeSession(nativeSessionId, { closeNative: true }) } catch (failure) { cleanupFailure ??= failure }
        } else {
          try { await context.dispose() } catch (failure) { cleanupFailure ??= failure }
        }
      }
      if (cleanupFailure !== undefined && error !== null && typeof error === 'object') error.cleanupFailure = cleanupFailure
      if (error?.code === 'DRIVER_RESUME_FAILED') throw error
      throw resumeFailed(sessionId, 'ACP session restore failed: ' + String(error?.message ?? error), error)
    }
  }

  return {
    manifest: acpManifest({ core, driverId }),

    async createAgent(ownerCtx, sessionOptions) {
      return createForSession(ownerCtx, sessionOptions ?? {}, undefined)
    },

    async resume(ownerCtx, sessionOptions, context) {
      const sessionId = sessionOptions?.resumeSessionId
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new TypeError('ACP Driver resume() requires a resumeSessionId')
      }
      const live = liveReattach(sessionId)
      if (live !== undefined) return live
      let link = context?.link
      let data
      try {
        if (link === undefined && typeof loopCtx.sessionData?.open !== 'function') {
          throw new Error('DSH sessionData.open is unavailable')
        }
        data = await loopCtx.sessionData.open(sessionId, { mode: 'write', signal: sessionOptions.signal })
        if (link === undefined && typeof data?.snapshotEvents === 'function') {
          try { link = sessionLinkFromEvents(data.snapshotEvents()) } catch { link = undefined }
        }
      } catch (error) {
        throw resumeFailed(sessionId, 'ACP resumed SessionData could not be opened: ' + String(error?.message ?? error), error)
      }
      try {
        if (link === undefined) throw new Error('persisted driver link is missing')
        assertDriverLink(link, { dshSessionId: sessionId, driverId })
      } catch (error) {
        await Promise.resolve(data?.close?.()).catch(() => {})
        throw resumeFailed(sessionId, 'ACP resume link is invalid: ' + String(error?.message ?? error), error)
      }
      return restoreFromData(ownerCtx, data, sessionOptions, link)
    },

    async createFromData(ownerCtx, data, sessionOptions, context) {
      if (sessionOptions?.mode === 'restore') {
        const sessionId = data?.header?.id ?? data?.id
        const live = liveReattach(sessionId)
        if (live !== undefined) {
          await Promise.resolve(data?.close?.()).catch(() => {})
          return live
        }
        let link = context?.link
        if (link === undefined && typeof data?.snapshotEvents === 'function') {
          try { link = sessionLinkFromEvents(data.snapshotEvents()) } catch { link = undefined }
        }
        if (link === undefined) {
          await Promise.resolve(data?.close?.()).catch(() => {})
          throw resumeFailed(sessionId, 'ACP restore has no persisted driver link', undefined)
        }
        try {
          assertDriverLink(link, { dshSessionId: sessionId, driverId })
        } catch (error) {
          await Promise.resolve(data?.close?.()).catch(() => {})
          throw resumeFailed(sessionId, 'ACP restore link is invalid: ' + String(error?.message ?? error), error)
        }
        return restoreFromData(ownerCtx, data, sessionOptions, link)
      }
      return createForSession(ownerCtx, {
        sessionId: data?.header?.id,
        meta: { cwd: data?.header?.cwd },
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
      try { await manager.dispose() } catch { /* ignore */ }
    },

    inspect() {
      return {
        activeSessions: active.size,
        driverId,
        runtimeId,
        coreId: core.id,
        sessions: [...active.values()].map((item) => item.runtime.snapshot()),
        manager: manager.inspect?.(),
      }
    },
  }
}

export class AcpDriver extends StandardAgentDriver {
  constructor(options = {}) {
    const implementation = buildAcpDriver({
      core: options.core,
      manager: options.manager,
      loopCtx: options.loopCtx,
      driverId: options.driverId,
      runtimeId: options.runtimeId,
    })
    super({
      manifest: implementation.manifest,
      driverId: options.driverId ?? options.core?.id ?? 'acp',
      runtimeId: options.runtimeId ?? ACP_RUNTIME_ID,
      loopCtx: options.loopCtx,
      manager: options.manager,
      implementation,
    })
  }
}

export function createAcpDriver(options = {}) {
  return new AcpDriver(options)
}
