/**
 * Shared real-DSH 0.4 test host for the M1 L1 conformance suite.
 * Not a test file itself (no *.test.mjs suffix).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { dshPackagesDir } from './dsh.mjs'

let modulesPromise

export function loadDshModules() {
  modulesPromise ??= (async () => {
    const base = dshPackagesDir()
    const mod = (name) => import(pathToFileURL(path.join(base, name, 'lib', 'index.js')).href)
    const { Context } = await mod('cordis')
    const llm = await mod('dsh-llm')
    const { default: PersistedSessionDataService } = await mod('dsh-session-data-persisted')
    const { default: SessionProjectionRegistry } = await mod('dsh-session-projection')
    const { default: SessionStore } = await mod('dsh-session-store')
    const { default: AgentRegistry } = await mod('dsh-agent')
    const { default: SystemPrompt } = await mod('dsh-system-prompt')
    const { default: ToolsService } = await mod('dsh-tools')
    const { default: ApprovalService } = await mod('dsh-user-approval')
    const jsonl = await mod('dsh-session-persistence-jsonl')
    const ToolRegistryNative = await mod('dsh-tool-registry-native')
    return {
      Context,
      LlmRuntime: llm.default,
      LlmAdapter: llm.LlmAdapter,
      createUserMessage: llm.createUserMessage,
      PersistedSessionDataService,
      SessionProjectionRegistry,
      SessionStore,
      AgentRegistry,
      SystemPrompt,
      ToolsService,
      ApprovalService,
      jsonl,
      ToolRegistryNative,
    }
  })()
  return modulesPromise
}

export function userMessage(createUserMessage, text) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

export function pingChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(text, (c) => ({ type: 'text-delta', index: 0, text: c })),
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 0, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

export async function createTestHost({ reply = 'pong' } = {}) {
  const D = await loadDshModules()
  const ctx = new D.Context()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-l1-'))
  const sessionRoot = path.join(root, 'sessions')
  const state = {
    D,
    ctx,
    root,
    sessionRoot,
    reply,
    llmCalls: [],
    trace: [],
    agentEvents: [],
    sessionEvents: [],
    agentErrors: [],
    fibers: {},
  }
  const record = (name, detail) => state.trace.push({ name, ...(detail === undefined ? {} : { detail }) })

  class PingAdapter extends D.LlmAdapter {
    constructor() {
      super()
      this.blockNext = false
      this.started = undefined
    }
    armBlock() {
      const deferred = Promise.withResolvers()
      this.blockNext = true
      this.started = deferred.promise
      this.releaseStarted = () => deferred.resolve()
    }
    async *stream(options) {
      state.llmCalls.push({ provider: options.provider, model: options.model, messages: options.messages.length, blocked: this.blockNext })
      if (this.blockNext) {
        this.blockNext = false
        this.releaseStarted?.()
        await new Promise((resolve, reject) => {
          if (options.signal?.aborted) return resolve()
          options.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        if (options.signal?.aborted) return
      }
      for (const chunk of pingChunks(reply)) {
        if (options.signal?.aborted) return
        yield chunk
      }
    }
  }
  state.adapter = new PingAdapter()

  const services = [
    ['LlmRuntime', D.LlmRuntime, undefined],
    ['PersistedSessionDataService', D.PersistedSessionDataService, undefined],
    ['SessionProjectionRegistry', D.SessionProjectionRegistry, undefined],
    ['SessionStore', D.SessionStore, undefined],
    ['AgentRegistry', D.AgentRegistry, undefined],
    ['SystemPrompt', D.SystemPrompt, { personaPrefix: '' }],
    ['ToolsService', D.ToolsService, undefined],
    ['ApprovalService', D.ApprovalService, { policy: 'ask' }],
    ['tool-registry-native', D.ToolRegistryNative, undefined],
    ['session-persistence-jsonl', D.jsonl, { root: sessionRoot, compression: 'none' }],
  ]
  for (const [name, plugin, config] of services) {
    const fiber = config === undefined ? ctx.plugin(plugin) : ctx.plugin(plugin, config)
    await fiber
    state.fibers[name] = fiber
    record('service.active', { name, state: fiber.state })
  }
  ctx.llm.registerAdapter(['m1-ping'], state.adapter)

  ctx.on('agent/created', (payload) => {
    state.agentEvents.push({ type: 'agent/created', id: payload.agent.id, source: payload.source })
    record('event:agent/created', { id: payload.agent.id, source: payload.source })
  })
  ctx.on('agent/disposed', (payload) => {
    state.agentEvents.push({ type: 'agent/disposed', id: payload.agent.id })
    record('event:agent/disposed', { id: payload.agent.id })
  })
  ctx.on('session/created', (session) => {
    state.sessionEvents.push({ type: 'session/created', id: session.id })
    record('event:session/created', { id: session.id })
  })
  ctx.on('session/disposed', (session) => {
    state.sessionEvents.push({ type: 'session/disposed', id: session.id })
    record('event:session/disposed', { id: session.id })
  })
  ctx.on('agent/error', (payload) => {
    state.agentErrors.push({ turn: payload.turn, step: payload.step, message: String(payload.error?.message ?? payload.error) })
    record('event:agent/error', { turn: payload.turn, step: payload.step, message: String(payload.error?.message ?? payload.error) })
  })

  state.record = record
  state.userMessage = (text) => userMessage(D.createUserMessage, text)
  state.summaryKeys = () => [...ctx.sessionProjections.summaryKeys()].sort()

  state.mountPlugin = async (config = {}) => {
    const dockModule = await import('../src/index.mjs')
    const fiber = ctx.plugin(dockModule, { maxParallelToolCalls: 1, ...config })
    try {
      await fiber
      record('plugin.mounted', { state: fiber.state })
      return { fiber, error: undefined }
    } catch (error) {
      record('plugin.failed', { message: error?.message })
      return { fiber, error }
    }
  }

  state.dispose = async () => {
    await ctx.fiber.dispose().catch(() => {})
    fs.rmSync(root, { recursive: true, force: true })
  }
  return state
}

export function setupAppendingUser(host, text = 'hello') {
  return (agentCtx, agent) => {
    host.record('setup.called', { id: agent.id })
    agent.session.append('user/message', host.userMessage(text), { surfaceOp: 'append' })
  }
}

export function effectLabels(effects, out = []) {
  for (const effect of effects ?? []) {
    out.push(effect.label)
    if (effect.children?.length) effectLabels(effect.children, out)
  }
  return out
}

/** A second ordinary driver that delegates to the Native Driver for routing tests. */
export function makeDelegatingDriver(nativeDriver, id = 'alias') {
  const calls = { createAgent: 0, resume: 0, createFromData: 0, dispose: 0 }
  const wrap = (handle) => ({
    ...handle,
    link: {
      ...handle.link,
      runtimeKind: `alias-${id}`,
      config: { alias: id },
    },
  })
  return {
    calls,
    driver: {
      manifest: {
        id,
        displayName: `Alias ${id}`,
        version: '0.1.0',
        contractVersion: '^0.1.0',
        compatLevel: 'L1',
        capabilities: structuredClone(nativeDriver.manifest.capabilities),
        runtime: { kind: `alias-${id}`, testedVersions: ['0.4.0-rc.1'] },
      },
      async createAgent(ownerCtx, options) {
        calls.createAgent += 1
        return wrap(await nativeDriver.createAgent(ownerCtx, options))
      },
      async resume(ownerCtx, options, context) {
        calls.resume += 1
        return wrap(await nativeDriver.resume(ownerCtx, options, context))
      },
      async createFromData(ownerCtx, data, options, context) {
        calls.createFromData += 1
        return wrap(await nativeDriver.createFromData(ownerCtx, data, options, context))
      },
      async dispose() {
        calls.dispose += 1
      },
    },
  }
}
