/**
 * S1 isolated real-DSH restore host.
 *
 * Mounts the real DSH 0.3.0-rc.5 Context/services (PersistedSessionDataService,
 * SessionStore, AgentRegistry, AgentLoop, JSONL persistence, SystemPrompt,
 * Tools, LLM runtime), captures the official AgentLoop factory and wraps it
 * with the production Native Driver. Fixtures are seeded through the official
 * SessionData create/flush path; restore uses the real
 * createFromData(data, { mode:'restore', setup, agentOptions }) path.
 *
 * The only test replacement is the LLM adapter for synthetic provider routes
 * (deterministic local mock; no real network/credentials). No DSH package or
 * production src file is modified.
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { dshPackagesDir, hasDshPackages, registerDshResolver } from '../../../test-support/dsh.mjs'
import { createIsolatedDshHome } from '../shared/harness/isolated-dsh-home.mjs'
import { captureAgentLoopFactory } from '../../../src/capture.mjs'

export const S1_MOCK_PROVIDER = 's1-mock'
export const S1_MOCK_MODEL = 's1-mock-model'
export const S1_DEFAULT_PROVIDER = 'deepseek-official'
export const S1_DEFAULT_MODEL = 'deepseek-flash'

export function blockedError(message) {
  const error = new Error(message)
  error.code = 'BLOCKED_ENV'
  return error
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

let modulesPromise

export function loadS1DshModules() {
  modulesPromise ??= (async () => {
    const base = dshPackagesDir()
    const mod = (name) => import(pathToFileURL(path.join(base, name, 'lib', 'index.js')).href)
    const { Context } = await mod('cordis')
    const llm = await mod('dsh-llm')
    const dshTools = await mod('dsh-tools')
    const { default: PersistedSessionDataService } = await mod('dsh-session-data-persisted')
    const { default: SessionProjectionRegistry } = await mod('dsh-session-projection')
    const { default: SessionStore } = await mod('dsh-session-store')
    const { default: AgentRegistry } = await mod('dsh-agent')
    const { default: AgentLoop } = await mod('dsh-agent-loop')
    const { default: SystemPrompt } = await mod('dsh-system-prompt')
    const { default: ApprovalService } = await mod('dsh-user-approval')
    const jsonl = await mod('dsh-session-persistence-jsonl')
    const ToolRegistryNative = await mod('dsh-tool-registry-native')
    return {
      Context,
      LlmRuntime: llm.default,
      LlmAdapter: llm.LlmAdapter,
      isAgentLoopRequest: llm.isAgentLoopRequest,
      markAgentLoopRequest: llm.markAgentLoopRequest,
      createUserMessage: llm.createUserMessage,
      dshTools,
      PersistedSessionDataService,
      SessionProjectionRegistry,
      SessionStore,
      AgentRegistry,
      AgentLoop,
      SystemPrompt,
      ApprovalService,
      jsonl,
      ToolRegistryNative,
    }
  })()
  return modulesPromise
}

function mockChunks(text) {
  const value = String(text)
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(value, (character) => ({ type: 'text-delta', index: 0, text: character })),
    { type: 'block-end', index: 0, block: { type: 'text', text: value } },
    { type: 'usage', usage: { inputTokens: 0, outputTokens: value.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

export async function createRestoreHost(options = {}) {
  if (!hasDshPackages()) {
    throw blockedError('DSH 0.3.0-rc.5 packages are unavailable (set DSH_NODE_MODULES)')
  }
  registerDshResolver()
  const D = await loadS1DshModules()
  const isolatedHome = options.isolatedHome ?? createIsolatedDshHome()
  const ownsHome = options.isolatedHome === undefined
  const workspace = path.join(isolatedHome.paths.home, 'workspace')
  fs.mkdirSync(workspace, { recursive: true })

  const state = {
    isolatedHome,
    ownsHome,
    workspace,
    sessionRoot: isolatedHome.paths.sessions,
    modules: D,
    llmCalls: [],
    streamObservations: [],
    agentEvents: [],
    sessionEvents: [],
    agentErrors: [],
    timeline: [],
    currentSetup: undefined,
    replyText: options.replyText ?? 'S1_MOCK_ASSISTANT_OK',
    contexts: [],
  }

  const ctx = new D.Context()
  state.ctx = ctx

  class S1MockAdapter extends D.LlmAdapter {
    providerInfo(provider) {
      return { id: provider, name: 'S1 deterministic mock provider' }
    }

    async resolveModel(provider, model) {
      return {
        provider,
        id: model,
        name: model,
        reasoning: {
          efforts: [
            { id: 'off', name: 'Off' },
            { id: 'low', name: 'Low' },
            { id: 'medium', name: 'Medium' },
            { id: 'high', name: 'High' },
            { id: 'max', name: 'Max' },
          ],
        },
      }
    }

    async *stream(request) {
      const record = {
        index: state.llmCalls.length,
        provider: request.provider,
        model: request.model,
        sessionId: request.sessionId ?? null,
        system: request.system,
        messages: clone(request.messages),
        tools: clone(request.tools ?? []),
        toolHistory: clone(request.toolHistory),
        isAgentLoopRequest: D.isAgentLoopRequest(request),
        optionsFrozen: Object.isFrozen(request),
        messagesFrozen: Object.isFrozen(request.messages),
      }
      state.llmCalls.push(record)
      for (const chunk of mockChunks(state.replyText)) yield chunk
    }
  }
  const services = [
    ['LlmRuntime', D.LlmRuntime, undefined],
    ['PersistedSessionDataService', D.PersistedSessionDataService, undefined],
    ['SessionProjectionRegistry', D.SessionProjectionRegistry, undefined],
    ['SessionStore', D.SessionStore, undefined],
    ['AgentRegistry', D.AgentRegistry, undefined],
    ['SystemPrompt', D.SystemPrompt, { personaPrefix: '' }],
    ['ToolsService', D.dshTools.default ?? D.dshTools.ToolsService, undefined],
    ['ApprovalService', D.ApprovalService, { policy: 'ask' }],
    ['tool-registry-native', D.ToolRegistryNative, undefined],
    ['session-persistence-jsonl', D.jsonl, { root: state.sessionRoot, compression: 'none' }],
  ]
  for (const [name, plugin, config] of services) {
    if (plugin === undefined) throw new Error(`S1 host service plugin missing: ${name}`)
    const fiber = config === undefined ? ctx.plugin(plugin) : ctx.plugin(plugin, config)
    await fiber
    state.contexts.push({ name, fiberState: fiber.state })
  }

  let adapter = new S1MockAdapter()
  let adapterRoutes = [S1_MOCK_PROVIDER, S1_DEFAULT_PROVIDER, ...(options.extraAdapterProviders ?? [])]
  if (typeof options.createAdapter === 'function') {
    adapter = await options.createAdapter({ ctx, modules: D, state })
    adapterRoutes = options.adapterRoutes ?? [S1_DEFAULT_PROVIDER]
  }
  state.adapter = adapter
  state.adapterRegistration = ctx.llm.registerAdapter([...new Set(adapterRoutes)], adapter)

  ctx.on('agent/created', (payload) => {
    state.agentEvents.push({ type: 'agent/created', id: payload.agent.id, source: payload.source })
    state.timeline.push({ name: 'agent:created', sessionId: payload.agent.id })
  })
  ctx.on('agent/disposed', (payload) => {
    state.agentEvents.push({ type: 'agent/disposed', id: payload.id })
    state.timeline.push({ name: 'agent:disposed', sessionId: payload.id })
  })
  ctx.on('session/created', (session) => {
    state.sessionEvents.push({ type: 'session/created', id: session.id })
    state.timeline.push({ name: 'session:created', sessionId: session.id })
  })
  ctx.on('session/disposed', (session) => {
    state.sessionEvents.push({ type: 'session/disposed', id: session.id })
    state.timeline.push({ name: 'session:disposed', sessionId: session.id })
  })
  ctx.on('agent/error', (payload) => {
    state.agentErrors.push({
      turn: payload.turn,
      step: payload.step,
      message: String(payload.error?.message ?? payload.error),
    })
  })

  const loop = await captureAgentLoopFactory(ctx, D.AgentLoop, {
    loopConfig: { maxParallelToolCalls: 1 },
  })
  const nativeModule = await import('../../../src/native-driver.mjs')
  const nativeDriver = nativeModule.createNativeDriver({
    factory: loop.factory,
    version: 's1-spike',
  })
  state.loop = loop
  state.nativeDriver = nativeDriver
  state.nativeDriverConstants = {
    driverId: nativeModule.NATIVE_DRIVER_ID,
    runtimeKind: nativeModule.NATIVE_RUNTIME_KIND,
  }

  const host = {
    state,
    ctx,
    isolatedHome,
    workspace,
    sessionRoot: state.sessionRoot,
    userMessage(text) {
      return D.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    },
    makePresetSetup({ marker = 'S1_PRESET_PERSONA_MARKER', toolName = 's1_marker_tool' } = {}) {
      const info = {
        marker,
        toolName,
        called: false,
        finished: false,
        personaRegistered: false,
        toolRegistered: false,
        alreadyAnnouncedWhenSetupRan: false,
        disposers: [],
      }
      state.currentSetup = info
      const setup = async (agentCtx, agent) => {
        info.called = true
        info.alreadyAnnouncedWhenSetupRan = state.agentEvents.some((event) => event.type === 'agent/created' && event.id === agent.id)
        state.timeline.push({ name: 'setup:start', sessionId: agent.id })
        info.disposers.push(agentCtx.systemPrompt.section({
          name: 's1-persona',
          order: 1000,
          text: `${marker} Synthetic S1 Native restore preset persona.`,
        }))
        info.personaRegistered = true
        info.disposers.push(agentCtx.tools.register(D.dshTools.defineTool({
          name: toolName,
          description: 'S1 synthetic preset marker tool (does not execute external work)',
          parameters: {},
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: async () => ({ marker, ok: true }),
        })))
        info.toolRegistered = true
        info.finished = true
        state.timeline.push({ name: 'setup:end', sessionId: agent.id })
      }
      return { setup, info }
    },
    async seedFixture(fixture) {
      const sessionId = fixture.sessionId
      if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('fixture missing sessionId')
      if (fixture.header?.id !== undefined && fixture.header.id !== sessionId) {
        throw new Error('fixture header id does not match sessionId')
      }
      const events = clone(fixture.events)
      const meta = {
        cwd: workspace,
        createdAt: fixture.header?.createdAt ?? 1_700_000_000_000,
        isSeeded: false,
        ...(fixture.header?.agentPreset === undefined ? {} : { agentPreset: fixture.header.agentPreset }),
      }
      const data = await ctx.sessionData.create(sessionId, meta, { seed: events })
      await data.flush()
      await data.close()
      const stored = await host.readPersistedEvents(sessionId)
      return {
        sessionId,
        seededEventCount: events.length,
        persistedEventCount: stored.length,
        eventsMatchSeed: JSON.stringify(stored) === JSON.stringify(events),
      }
    },
    async readPersistedEvents(sessionId) {
      const data = await ctx.sessionData.open(sessionId, { mode: 'read' })
      try {
        return clone(data.snapshotEvents())
      } finally {
        await data.close?.().catch?.(() => {})
      }
    },
    async openForRestore(sessionId) {
      return await ctx.sessionData.open(sessionId, { mode: 'write' })
    },
    async restore(sessionId, { setup, agentOptions = { provider: S1_MOCK_PROVIDER, model: S1_MOCK_MODEL } } = {}) {
      const data = await host.openForRestore(sessionId)
      const handle = await nativeDriver.createFromData(ctx, data, {
        mode: 'restore',
        setup,
        agentOptions,
      })
      return handle
    },
    async nextTurn(handle, text) {
      const before = state.llmCalls.length
      handle.agent.followup(host.userMessage(text))
      await handle.agent.whenIdle()
      return {
        request: state.llmCalls[before] ?? state.llmCalls.at(-1),
        requestsAdded: state.llmCalls.length - before,
      }
    },
    async dispose() {
      try {
        await state.nativeDriver?.dispose?.().catch?.(() => {})
      } finally {
        try {
          await loop.disposeLoop?.().catch?.(() => {})
        } finally {
          try {
            await ctx.fiber.dispose().catch?.(() => {})
          } finally {
            if (ownsHome) isolatedHome.cleanup()
          }
        }
      }
    },
  }

  return host
}
