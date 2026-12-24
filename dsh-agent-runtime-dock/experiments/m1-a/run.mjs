/**
 * M1-A — Plan C Factory Capture experiment.
 *
 * Runs against the real Cordis runtime and the official DSH 0.3.0-rc.5
 * packages unpacked from the Desktop app.asar. No dependency is vendored into
 * this repository; point DSH_NODE_MODULES at the unpacked `node_modules`
 * directory (or rely on the default local path).
 *
 * Every scenario uses a fresh Cordis Context and a fresh temp directory, and
 * asserts on observable behaviour (events, registry state, effects, persisted
 * sessions). The full structured report is written to `logs/`.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { captureAgentLoopFactory, createAgentsFacade, DELEGATED_AGENTS_METHODS, FactoryCaptureError, FIBER_STATE } from '../../src/capture.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOGS_DIR = path.join(HERE, 'logs')
const DEFAULT_NODE_MODULES = path.join(os.tmpdir(), 'opencode', 'dsh-0.3.0-rc.5-asar', 'dsh', 'node_modules')
const NODE_MODULES = process.env.DSH_NODE_MODULES ?? DEFAULT_NODE_MODULES
const DSH_PACKAGES = path.join(NODE_MODULES, '@deepseek-ai')

const mod = (name) => import(pathToFileURL(path.join(DSH_PACKAGES, name, 'lib', 'index.js')).href)

const { Context } = await mod('cordis')
const { default: LlmRuntime, LlmAdapter, createUserMessage } = await mod('dsh-llm')
const { default: PersistedSessionDataService } = await mod('dsh-session-data-persisted')
const { default: SessionProjectionRegistry } = await mod('dsh-session-projection')
const { default: SessionStore } = await mod('dsh-session-store')
const { default: AgentRegistry } = await mod('dsh-agent')
const { default: SystemPrompt } = await mod('dsh-system-prompt')
const { default: ToolsService } = await mod('dsh-tools')
const jsonl = await mod('dsh-session-persistence-jsonl')
const ToolRegistryNative = await mod('dsh-tool-registry-native')
const { AgentLoop } = await mod('dsh-agent-loop')

function dshVersionOf(name) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(DSH_PACKAGES, name, 'package.json'), 'utf8'))
    return `${manifest.name}@${manifest.version}`
  } catch {
    return `${name}@unknown`
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

class Scenario {
  constructor(name, description) {
    this.name = name
    this.description = description
    this.checks = []
    this.trace = []
    this.error = undefined
  }

  check(id, ok, detail) {
    this.checks.push({ id, ok: Boolean(ok), detail: detail === undefined ? undefined : safe(detail) })
  }

  record(name, detail) {
    this.trace.push({ seq: this.trace.length + 1, name, ...(detail === undefined ? {} : { detail: safe(detail) }) })
  }

  get ok() {
    return this.error === undefined && this.checks.length > 0 && this.checks.every((c) => c.ok)
  }
}

function safe(value) {
  if (value === undefined || value === null) return value
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (value instanceof Error) return { name: value.name, message: value.message, code: value.code, cause: value.cause ? safe(value.cause) : undefined, cause2: value.cause?.cause ? String(value.cause.cause?.message ?? value.cause.cause) : undefined }
  if (Array.isArray(value)) return value.map(safe)
  if (typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'function') { out[k] = '[function]'; continue }
      if (k === 'factory' || k === 'agent' || k === 'session' || k === 'ctx' || k === 'signal' || k === 'fiber') { out[k] = `[${k}]`; continue }
      out[k] = safe(v)
    }
    return out
  }
  return String(value)
}

function effectLabels(effects, out = []) {
  for (const effect of effects ?? []) {
    out.push(effect.label)
    if (effect.children?.length) effectLabels(effect.children, out)
  }
  return out
}

function sameSet(a, b) {
  const x = [...new Set(a)].sort()
  const y = [...new Set(b)].sort()
  return x.length === y.length && x.every((v, i) => v === y[i])
}

function userMessage(text) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}



function appendSetup(scenario, text = 'hello') {
  return (agentCtx, agent) => {
    scenario.record('setup.called', { agentId: agent.id })
    agent.session.append('user/message', userMessage(text), { surfaceOp: 'append' })
  }
}

function pingChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(text, (char) => ({ type: 'text-delta', index: 0, text: char })),
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 0, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

class PingAdapter extends LlmAdapter {
  constructor(host) {
    super()
    this.host = host
  }

  async *stream(options) {
    this.host.llmCalls.push({ provider: options.provider, model: options.model, messages: options.messages.length, sessionId: options.sessionId })
    for (const chunk of pingChunks(this.host.reply)) {
      if (options.signal?.aborted) return
      yield chunk
    }
  }
}

async function createHost(scenario, options = {}) {
  const ctx = new Context()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m1a-'))
  const sessionRoot = path.join(root, 'sessions')
  const host = { ctx, root, sessionRoot, agentEvents: [], sessionEvents: [], llmCalls: [], reply: options.reply ?? 'pong' }
  const services = [
    ['LlmRuntime', LlmRuntime, undefined],
    ['PersistedSessionDataService', PersistedSessionDataService, undefined],
    ['SessionProjectionRegistry', SessionProjectionRegistry, undefined],
    ['SessionStore', SessionStore, undefined],
    ['AgentRegistry', AgentRegistry, undefined],
    ['SystemPrompt', SystemPrompt, { personaPrefix: '' }],
    ['ToolsService', ToolsService, undefined],
    ['tool-registry-native', ToolRegistryNative, undefined],
    ['session-persistence-jsonl', jsonl, { root: sessionRoot, compression: 'none' }],
  ]
  host.fibers = {}
  for (const [name, plugin, config] of services) {
    const fiber = config === undefined ? ctx.plugin(plugin) : ctx.plugin(plugin, config)
    await fiber
    host.fibers[name] = fiber
    scenario.record('host.service', { name, state: fiber.state })
  }
  ctx.on('agent/created', function onAgentCreated(payload) {
    host.agentEvents.push({ type: 'agent/created', id: payload.agent.id, source: payload.source })
    scenario.record('event:agent/created', { id: payload.agent.id, source: payload.source })
  })
  ctx.on('agent/disposed', function onAgentDisposed(payload) {
    host.agentEvents.push({ type: 'agent/disposed', id: payload.agent.id })
    scenario.record('event:agent/disposed', { id: payload.agent.id })
  })
  ctx.on('session/created', function onSessionCreated(session) {
    host.sessionEvents.push({ type: 'session/created', id: session.id })
    scenario.record('event:session/created', { id: session.id })
  })
  ctx.on('session/disposed', function onSessionDisposed(session) {
    host.sessionEvents.push({ type: 'session/disposed', id: session.id })
    scenario.record('event:session/disposed', { id: session.id })
  })
  ctx.on('agent/status', function onAgentStatus(payload) {
    scenario.record('event:agent/status', { id: payload.agent.id, status: payload.status })
  })
  ctx.on('agent/error', function onAgentError(payload) {
    scenario.record('event:agent/error', { turn: payload.turn, step: payload.step, message: String(payload.error?.message ?? payload.error) })
  })
  host.adapterHandle = ctx.llm.registerAdapter(['m1-ping'], new PingAdapter(host))
  host.registered = true
  return host
}

function disposeHost(host) {
  fs.rmSync(host.root, { recursive: true, force: true })
}

/**
 * Mount a Dock plugin that uses the production capture module and registers
 * the single Dock factory on the host registry.
 */
async function mountDock(host, scenario, options = {}) {
  const state = {
    name: options.name ?? 'm1-a-dock',
    routed: [],
    capture: undefined,
    dockFactory: undefined,
    rootSetFactoryCalls: 0,
    rootSetFactorySucceeded: false,
    releaseDisposer: undefined,
    dockCtx: undefined,
    fiber: undefined,
    settled: undefined,
    captureEvents: [],
  }
  const plugin = {
    name: state.name,
    inject: ['agents', 'sessionProjections', 'systemPrompt', 'sessionData'],
    apply(dockCtx) {
      state.dockCtx = dockCtx
      return (async () => {
        const capture = await captureAgentLoopFactory(dockCtx, options.agentLoop ?? AgentLoop, {
          loopConfig: { maxParallelToolCalls: 1 },
          onEvent: (name) => {
            state.captureEvents.push(name)
            scenario.record(`capture:${name}`, { dock: state.name })
          },
        })
        state.capture = capture
        const captured = capture.factory
        const dockFactory = {
          createAgent(ownerCtx, createOptions) {
            state.routed.push({ method: 'createAgent', id: createOptions?.sessionId })
            return captured.createAgent(ownerCtx, createOptions)
          },
          resume(ownerCtx, resumeOptions) {
            state.routed.push({ method: 'resume', id: resumeOptions?.resumeSessionId })
            return captured.resume(ownerCtx, resumeOptions)
          },
          createFromData(ownerCtx, data, fromDataOptions) {
            state.routed.push({ method: 'createFromData', id: data?.header?.id, mode: fromDataOptions?.mode })
            return captured.createFromData(ownerCtx, data, fromDataOptions)
          },
        }
        state.dockFactory = dockFactory
        scenario.record('dock.before-root-setFactory', { dock: state.name })
        state.releaseDisposer = dockCtx.agents.setFactory(dockFactory)
        state.rootSetFactoryCalls += 1
        state.rootSetFactorySucceeded = true
        scenario.record('dock.after-root-setFactory', { dock: state.name })
      })()
    },
  }
  const fiber = host.ctx.plugin(plugin)
  state.fiber = fiber
  try {
    await fiber
    state.settled = { ok: true }
  } catch (error) {
    state.settled = { ok: false, error: safe(error) }
  }
  return state
}

function findIndex(trace, predicate) {
  return trace.findIndex((entry) => predicate(entry))
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

async function s1CaptureAndUniqueness(scenario) {
  const host = await createHost(scenario)
  const { ctx } = host
  try {
    const preRootEffects = effectLabels(ctx.fiber.getEffects())
    scenario.check('pre.agent-loop-not-mounted', !ctx.get('agentLoop'), { value: typeof ctx.get('agentLoop') })

    const dock = await mountDock(host, scenario)
    scenario.record('dock.ready', { state: dock.fiber.state })

    const trace = scenario.trace
    const captureIdx = findIndex(trace, (e) => e.name === 'capture:facade.setFactory')
    const loopActiveIdx = findIndex(trace, (e) => e.name === 'capture:loopFiber.active')
    const rootSetIdx = findIndex(trace, (e) => e.name === 'dock.after-root-setFactory')
    const captureOut = dock.capture

    scenario.check('dock.active', dock.settled.ok && dock.fiber.state === FIBER_STATE.ACTIVE, dock.settled)
    scenario.check('capture.one-setFactory-call', captureOut.controller.captureCount === 1, { captureCount: captureOut.controller.captureCount })
    scenario.check('capture.factory-valid', typeof captureOut.factory?.createAgent === 'function' && typeof captureOut.factory?.resume === 'function' && typeof captureOut.factory?.createFromData === 'function')
    scenario.check('capture.timing.setFactory-before-loop-active', captureIdx > 0 && loopActiveIdx > captureIdx, { captureIdx, loopActiveIdx })
    scenario.check('capture.timing.loop-active-before-root-setFactory', loopActiveIdx > 0 && rootSetIdx > loopActiveIdx, { loopActiveIdx, rootSetIdx })
    scenario.check('capture.root-setFactory-once', dock.rootSetFactoryCalls === 1 && dock.rootSetFactorySucceeded, { calls: dock.rootSetFactoryCalls })
    scenario.check('capture.no-routing-during-capture', dock.routed.length === 0, dock.routed)
    scenario.check('capture.loop-fiber-active', captureOut.loopFiber.state === FIBER_STATE.ACTIVE, { state: captureOut.loopFiber.state })
    scenario.check('isolation.agentLoop-hidden-from-root', !ctx.get('agentLoop'), { rootGet: typeof ctx.get('agentLoop') })
    scenario.check('isolation.agentLoop-visible-in-loop-ctx', Boolean(captureOut.loopCtx.get('agentLoop')))

    const facadeMethods = [...DELEGATED_AGENTS_METHODS, 'setFactory']
    const missing = facadeMethods.filter((name) => typeof captureOut.facade[name] !== 'function')
    scenario.check('facade.complete-surface', missing.length === 0, { delegated: DELEGATED_AGENTS_METHODS.length, missing })

    const loopEffects = effectLabels(captureOut.loopFiber.getEffects())
    scenario.check('effects.loop-registered', loopEffects.includes('ctx.provide("agentLoop")') && loopEffects.includes('agentLoop.transactions()') && loopEffects.includes('agentLoop.setFactory()') && loopEffects.includes('agentLoop.transactions()'), loopEffects)
    scenario.check('effects.loop-projection-handles', loopEffects.filter((l) => l === 'sessionProjections.register()').length === 2, loopEffects)
    scenario.check('effects.loop-prompt-variables', loopEffects.filter((l) => l === 'systemPrompt.variable()').length === 2, loopEffects)

    const dockEffects = effectLabels(dock.fiber.getEffects())
    scenario.check('effects.dock-single-factory-effect', dockEffects.filter((l) => l === 'agents.setFactory()').length === 1 && dockEffects.includes('ctx.plugin()'), dockEffects)

    // A second setFactory on the host registry must be refused by the host.
    let duplicateError
    try {
      ctx.agents.setFactory({ createAgent() {}, resume() {}, createFromData() {} })
    } catch (error) {
      duplicateError = error
    }
    scenario.check('uniqueness.host-registry-rejects-second-factory', /already registered/i.test(String(duplicateError?.message)), { message: duplicateError?.message })
    scenario.check('uniqueness.registry-still-live-and-empty', ctx.agents.list().length === 0)

    // A second setFactory through the capture facade must be refused by the capture module.
    let facadeDupError
    try {
      captureOut.facade.setFactory(captureOut.factory)
    } catch (error) {
      facadeDupError = error
    }
    scenario.check('uniqueness.facade-rejects-second-capture', facadeDupError instanceof FactoryCaptureError && facadeDupError.code === 'FACTORY_CAPTURE_DUPLICATE', { code: facadeDupError?.code, message: facadeDupError?.message })
    scenario.check('uniqueness.facade-keeps-first-factory', captureOut.controller.captured === captureOut.factory)

    // A second Dock plugin on the same host must be rejected and roll back
    // everything it started. On 0.3.0-rc.5 the second isolated AgentLoop is
    // already refused at startup because `systemPrompt.variable("provider")`
    // is a host-global name; a second root factory is refused by the host
    // registry as well. Either way the duplicate Dock must not become active
    // or touch the first Dock's factory.
    const second = await mountDock(host, scenario, { name: 'm1-a-dock-duplicate' })
    const secondErrorText = JSON.stringify(second.settled.error ?? {})
    scenario.check('duplicate-dock.rejected', !second.settled.ok && /already registered/i.test(secondErrorText), second.settled)
    scenario.check('duplicate-dock.not-active', second.fiber.state === FIBER_STATE.FAILED, { state: second.fiber.state })
    scenario.check('duplicate-dock.did-not-reach-root-setFactory', second.rootSetFactoryCalls === 0 && !second.rootSetFactorySucceeded, { calls: second.rootSetFactoryCalls })
    scenario.check('duplicate-dock.no-effects-left', (second.fiber.getEffects?.() ?? []).length === 0, effectLabels(second.fiber.getEffects?.()))
    if (second.capture) {
      scenario.check('duplicate-dock.loop-rolled-back', second.capture.loopFiber.state === FIBER_STATE.DISPOSED && second.capture.controller.releaseCount === 1 && second.capture.controller.captured === undefined, {
        loopState: second.capture.loopFiber.state,
        releaseCount: second.capture.controller.releaseCount,
        captured: second.capture.controller.captured !== undefined,
      })
    } else {
      scenario.check('duplicate-dock.failed-before-capture', second.capture === undefined, { stage: 'capture' })
    }
    scenario.check('duplicate-dock.first-factory-intact', dock.rootSetFactorySucceeded && ctx.agents.list().length === 0 && dock.capture.isCaptured)

    // Root effects unchanged by a failed duplicate.
    const postRootEffects = effectLabels(ctx.fiber.getEffects())
    scenario.check('duplicate-dock.root-effects-clean', postRootEffects.filter((l) => l.startsWith('agentLoop.')).length === 0, { preRootEffects: preRootEffects.filter((l) => l.startsWith('agentLoop.')), postRootEffects })

    // The first Dock can still create an agent after the duplicate attempt.
    const handle = await ctx.agents.create({ sessionId: 'sess-after-duplicate', agentOptions: { provider: 'm1-ping', model: 'ping' } })
    scenario.check('duplicate-dock.first-dock-still-serves', ctx.agents.get('sess-after-duplicate') === handle.agent && dock.routed.at(-1)?.method === 'createAgent', dock.routed)
    await handle.dispose()

    // Unload and verify zero residual.
    await dock.fiber.dispose()
    scenario.record('dock.disposed', { loopState: dock.capture.loopFiber.state })
    scenario.check('unload.capture-released', dock.capture.controller.releaseCount === 1 && dock.capture.controller.captured === undefined && !dock.capture.isCaptured, { releaseCount: dock.capture.controller.releaseCount })
    scenario.check('unload.loop-fiber-disposed', dock.capture.loopFiber.state === FIBER_STATE.DISPOSED, { state: dock.capture.loopFiber.state })
    scenario.check('unload.agentLoop-service-gone', !ctx.get('agentLoop'))
    scenario.check('unload.loop-fiber-effects-empty', (dock.capture.loopFiber.getEffects?.() ?? []).length === 0, effectLabels(dock.capture.loopFiber.getEffects?.()))
    const afterRootEffects = effectLabels(ctx.fiber.getEffects())
    scenario.check('unload.root-agentLoop-effects-gone', afterRootEffects.filter((l) => l.startsWith('agentLoop.')).length === 0, { before: preRootEffects, after: afterRootEffects })
    scenario.check('unload.dock-fiber-no-effects', (dock.fiber.getEffects?.() ?? []).length === 0, effectLabels(dock.fiber.getEffects?.()))
    let afterUnloadError
    try {
      await ctx.agents.create({ sessionId: 'sess-after-unload', agentOptions: {} })
    } catch (error) {
      afterUnloadError = error
    }
    scenario.check('unload.create-rejected-no-factory', /no agent factory registered/i.test(String(afterUnloadError?.message)), { message: afterUnloadError?.message })
    scenario.check('unload.no-agent-created', ctx.agents.list().length === 0)
  } finally {
    await host.ctx.fiber.dispose().catch(() => {})
    disposeHost(host)
  }
}

async function s2CreateTurnDisposeResume(scenario) {
  const host = await createHost(scenario)
  const { ctx } = host
  try {
    const dock = await mountDock(host, scenario)
    scenario.check('dock.active', dock.fiber.state === FIBER_STATE.ACTIVE)

    // --- create ---
    const handle = await ctx.agents.create({
      sessionId: 'sess-lifecycle',
      meta: { cwd: host.root },
      agentOptions: { provider: 'm1-ping', model: 'ping' },
      setup: appendSetup(scenario, 'hello'),
    })
    scenario.record('create.resolved', { id: handle.agent.id })
    scenario.check('create.routed-through-dock', dock.routed.length === 1 && dock.routed[0].method === 'createAgent' && dock.routed[0].id === 'sess-lifecycle', dock.routed)
    scenario.check('create.registry-live', ctx.agents.get('sess-lifecycle') === handle.agent && ctx.agents.list().length === 1)
    const created = host.agentEvents.find((e) => e.type === 'agent/created' && e.id === 'sess-lifecycle')
    scenario.check('create.announced-startup', created?.source === 'startup', created)
    const t = scenario.trace
    const sessionCreatedIdx = findIndex(t, (e) => e.name === 'event:session/created' && e.detail?.id === 'sess-lifecycle')
    const setupIdx = findIndex(t, (e) => e.name === 'setup.called')
    const agentCreatedIdx = findIndex(t, (e) => e.name === 'event:agent/created' && e.detail?.id === 'sess-lifecycle')
    const resolvedIdx = findIndex(t, (e) => e.name === 'create.resolved')
    scenario.check('create.order.session-created-setup-agent-created-resolve', sessionCreatedIdx > 0 && setupIdx > sessionCreatedIdx && agentCreatedIdx > setupIdx && resolvedIdx > agentCreatedIdx, { sessionCreatedIdx, setupIdx, agentCreatedIdx, resolvedIdx })
    const facadeCalls = dock.capture.controller.calls.map((c) => c.method)
    scenario.check('facade.delegates-enter-announce', facadeCalls.includes('enter') && facadeCalls.includes('announce'), { facadeCalls })
    scenario.check('facade.does-not-reenter-factory', !facadeCalls.some((m) => m === 'create' || m === 'resume' || m === 'createFromData' || m === 'register'), { facadeCalls })
    const initialTypes = handle.agent.session.snapshotEvents().map((e) => e.type)
    const initialMessages = handle.agent.session.deriveMessages()
    scenario.check('create.session-has-user-message', initialTypes.includes('user/message') && initialMessages.length === 1, { types: initialTypes, messages: initialMessages.length })
    const liveEffects = effectLabels(ctx.fiber.getEffects())
    const liveLoopEffects = effectLabels(dock.capture.loopFiber.getEffects())
    scenario.check('ownership.lifecycle-effect-on-owner', liveEffects.includes('agentLoop.lifecycle(sess-lifecycle)'), { ownerAgentLoop: liveEffects.filter((l) => l.startsWith('agentLoop.')) })
    scenario.check('ownership.scope-effect-on-captured-loop', liveLoopEffects.includes('agentLoop.scope(sess-lifecycle)'), { loopAgentLoop: liveLoopEffects.filter((l) => l.startsWith('agentLoop.')) })
    scenario.check('create.agent-status-idle', handle.agent.status === 'idle')

    // --- dispose ---
    await handle.dispose()
    scenario.record('dispose.resolved')
    scenario.check('dispose.registry-empty', ctx.agents.get('sess-lifecycle') === undefined && ctx.agents.list().length === 0)
    const eventsAfterDispose = host.agentEvents.map((e) => `${e.type}:${e.id}`)
    scenario.check('dispose.agent-disposed-published', eventsAfterDispose.includes('agent/disposed:sess-lifecycle'), eventsAfterDispose)
    scenario.check('dispose.session-disposed-paired', host.sessionEvents.filter((e) => e.id === 'sess-lifecycle').map((e) => e.type).join(',') === 'session/created,session/disposed', host.sessionEvents)
    const afterDisposeEffects = effectLabels(ctx.fiber.getEffects())
    scenario.check('ownership.lifecycle-effect-removed', !afterDisposeEffects.some((l) => l.startsWith('agentLoop.')), { after: afterDisposeEffects.filter((l) => l.startsWith('agentLoop.')) })
    const afterDisposeLoopEffects = effectLabels(dock.capture.loopFiber.getEffects())
    scenario.check('ownership.scope-effect-removed', !afterDisposeLoopEffects.some((l) => l.startsWith('agentLoop.scope(')), { after: afterDisposeLoopEffects.filter((l) => l.startsWith('agentLoop.')) })
    const persisted = await ctx.sessionPersistence.list()
    scenario.check('persistence.session-stored', persisted.length === 1 && persisted[0].header?.id === 'sess-lifecycle', { count: persisted.length, ids: persisted.map((p) => p.header?.id ?? p.id) })

    // --- resume (seeded session, no turn) ---
    const resumed = await ctx.agents.resume({ resumeSessionId: 'sess-lifecycle', agentOptions: { provider: 'm1-ping', model: 'ping' } })
    scenario.record('resume.resolved', { id: resumed.agent.id })
    scenario.check('resume.routed-through-dock', dock.routed.at(-1)?.method === 'resume' && dock.routed.at(-1)?.id === 'sess-lifecycle', dock.routed)
    const resumeCreated = host.agentEvents.filter((e) => e.type === 'agent/created' && e.id === 'sess-lifecycle').at(-1)
    scenario.check('resume.announced-resume', resumeCreated?.source === 'resume', resumeCreated)
    const resumedTypes = resumed.agent.session.snapshotEvents().map((e) => e.type)
    scenario.check('resume.session-content-preserved', resumed.agent.session.deriveMessages().length === 1 && resumedTypes.includes('user/message') && resumed.agent.session.seq >= 2, { types: resumedTypes, messages: resumed.agent.session.deriveMessages().length, seq: resumed.agent.session.seq })
    scenario.check('resume.same-native-session-id', resumed.agent.id === 'sess-lifecycle' && resumed.agent.session.id === 'sess-lifecycle')
    await resumed.dispose()
    scenario.check('resume.dispose-empty', ctx.agents.list().length === 0)

    // --- fresh session: one turn through the captured AgentLoop (withInitiator + PingAdapter) ---
    // Note on the v4 log format: a turn appends `system/message`, which is only
    // valid as the protected first surface head. A freshly created session gets
    // that head naturally; a session whose first surface event is a raw
    // user/message (the seed above) must be resumed, not extended with turns.
    const turnHandle = await ctx.agents.create({ sessionId: 'sess-turn', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' } })
    scenario.check('turn.created-routed', dock.routed.at(-1)?.method === 'createAgent' && dock.routed.at(-1)?.id === 'sess-turn', dock.routed)
    turnHandle.agent.followup(userMessage('first'))
    await turnHandle.agent.whenIdle()
    scenario.record('turn.idle', { status: turnHandle.agent.status })
    const turnEvents = turnHandle.agent.session.snapshotEvents()
    const turnTypes = turnEvents.map((e) => e.type)
    const needed = ['turn/start', 'step/start', 'system/message', 'user/message', 'assistant/message', 'step/end', 'turn/end']
    scenario.check('turn.events-recorded', needed.every((type) => turnTypes.includes(type)), { types: [...new Set(turnTypes)] })
    const sysIdx = turnTypes.indexOf('system/message')
    const userIdx = turnTypes.indexOf('user/message')
    const assistantIdx = turnTypes.indexOf('assistant/message')
    scenario.check('turn.protected-system-head-first', sysIdx >= 0 && sysIdx < userIdx && userIdx < assistantIdx, { sysIdx, userIdx, assistantIdx })
    const assistant = turnEvents.find((e) => e.type === 'assistant/message')
    const assistantText = assistant?.data?.message?.content?.find((b) => b.type === 'text')?.text
    scenario.check('turn.ping-reply', assistantText === host.reply, { assistantText })
    scenario.check('turn.llm-called-once', host.llmCalls.length === 1 && host.llmCalls[0].provider === 'm1-ping' && host.llmCalls[0].model === 'ping', host.llmCalls)
    const callsAfterTurn = dock.capture.controller.calls.map((c) => c.method)
    scenario.check('facade.withInitiator-delegated-during-turn', callsAfterTurn.includes('withInitiator'), { calls: [...new Set(callsAfterTurn)] })
    const turnEnd = turnEvents.filter((e) => e.type === 'turn/end').at(-1)
    scenario.check('turn.turn-end-completed', turnEnd?.data?.reason?.kind === 'completed', turnEnd?.data)
    await turnHandle.dispose()
    scenario.check('turn.dispose-empty', ctx.agents.list().length === 0)
    const persistedAfterTurn = await ctx.sessionPersistence.list()
    const persistedIds = persistedAfterTurn.map((p) => p.header?.id ?? p.id)
    scenario.check('persistence.two-sessions-stored', persistedAfterTurn.length === 2 && persistedIds.includes('sess-lifecycle') && persistedIds.includes('sess-turn'), { ids: persistedIds })

    // --- resume the turn session: the full turn history and surface are preserved ---
    const resumedTurn = await ctx.agents.resume({ resumeSessionId: 'sess-turn', agentOptions: { provider: 'm1-ping', model: 'ping' } })
    scenario.record('turn.resume.resolved', { id: resumedTurn.agent.id })
    const finalTypes = resumedTurn.agent.session.snapshotEvents().map((e) => e.type)
    const assistantCount = finalTypes.filter((t) => t === 'assistant/message').length
    scenario.check('resume-turn.history-preserved', ['system/message', 'user/message', 'assistant/message', 'turn/end'].every((t) => finalTypes.includes(t)) && assistantCount === 1 && resumedTurn.agent.session.deriveMessages().length >= 2, { types: [...new Set(finalTypes)], messages: resumedTurn.agent.session.deriveMessages().length })
    const lastTurnEnd = resumedTurn.agent.session.snapshotEvents().filter((e) => e.type === 'turn/end').at(-1)
    scenario.check('resume-turn.last-turn-completed-on-disk', lastTurnEnd?.data?.reason?.kind === 'completed', lastTurnEnd?.data)
    resumedTurn.agent.followup(userMessage('second'))
    await resumedTurn.agent.whenIdle()
    scenario.check('resume-turn.second-turn-completes', host.llmCalls.length === 2 && resumedTurn.agent.session.snapshotEvents().filter((e) => e.type === 'assistant/message').length === 2, { llmCalls: host.llmCalls.length })
    await resumedTurn.dispose()
    scenario.check('resume-turn.dispose-empty', ctx.agents.list().length === 0)
    const reopenedTypes = await (async () => {
      const check = await ctx.agents.resume({ resumeSessionId: 'sess-turn', agentOptions: { provider: 'm1-ping', model: 'ping' } })
      const types = check.agent.session.snapshotEvents().map((e) => e.type)
      await check.dispose()
      return types
    })()
    scenario.check('resume-turn.reopen-after-second-turn-valid', reopenedTypes.filter((t) => t === 'assistant/message').length === 2, { assistantMessages: reopenedTypes.filter((t) => t === 'assistant/message').length })

    await dock.fiber.dispose()
    scenario.record('dock.disposed', { loopState: dock.capture.loopFiber.state })
    scenario.check('unload.clean', dock.capture.loopFiber.state === FIBER_STATE.DISPOSED && dock.capture.controller.releaseCount === 1 && !ctx.get('agentLoop'))
  } finally {
    await host.ctx.fiber.dispose().catch(() => {})
    disposeHost(host)
  }
}

async function s3UnloadWithLiveAgentsAndReload(scenario) {
  const host = await createHost(scenario)
  const { ctx } = host
  try {
    const dock = await mountDock(host, scenario, { name: 'm1-a-dock-first' })

    const a = await ctx.agents.create({ sessionId: 'sess-live-a', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' }, setup: appendSetup(scenario, 'alpha') })
    const b = await ctx.agents.create({ sessionId: 'sess-live-b', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' }, setup: appendSetup(scenario, 'beta') })
    scenario.check('pre.two-live-agents', ctx.agents.list().length === 2 && ctx.agents.get('sess-live-a') === a.agent && ctx.agents.get('sess-live-b') === b.agent)

    // Unload the Dock while both agents are live and undisposed.
    await dock.fiber.dispose()
    scenario.record('first-dock.disposed')
    const disposedIds = host.agentEvents.filter((e) => e.type === 'agent/disposed').map((e) => e.id)
    scenario.check('unload.live-agents-cleaned', ctx.agents.list().length === 0 && ctx.agents.get('sess-live-a') === undefined && ctx.agents.get('sess-live-b') === undefined, { list: ctx.agents.list().length })
    scenario.check('unload.live-agents-disposed-events', disposedIds.includes('sess-live-a') && disposedIds.includes('sess-live-b'), { disposedIds })
    const sessionEvents = host.sessionEvents.map((e) => `${e.type}:${e.id}`)
    scenario.check('unload.live-sessions-disposed-paired', sessionEvents.includes('session/disposed:sess-live-a') && sessionEvents.includes('session/disposed:sess-live-b'), { sessionEvents })
    scenario.check('unload.after-live-agents.factory-removed', dock.capture.loopFiber.state === FIBER_STATE.DISPOSED && dock.capture.controller.releaseCount === 1 && !ctx.get('agentLoop'))
    scenario.check('unload.after-live-agents.loop-fiber-effects-empty', (dock.capture.loopFiber.getEffects?.() ?? []).length === 0, effectLabels(dock.capture.loopFiber.getEffects?.()))
    const afterRootEffects = effectLabels(ctx.fiber.getEffects())
    scenario.check('unload.after-live-agents.root-effects-clean', afterRootEffects.filter((l) => l.startsWith('agentLoop.')).length === 0, { labels: afterRootEffects })
    const persisted = await ctx.sessionPersistence.list()
    const persistedIds = persisted.map((p) => p.header?.id ?? p.id).sort()
    scenario.check('unload.live-sessions-persisted', persistedIds.includes('sess-live-a') && persistedIds.includes('sess-live-b'), { persistedIds })

    // Remember handles must not be reused after unload; registry rejects creation.
    let rejected
    try {
      await ctx.agents.create({ sessionId: 'sess-after-unload', agentOptions: {} })
    } catch (error) {
      rejected = error
    }
    scenario.check('unload.create-rejected', /no agent factory registered/i.test(String(rejected?.message)), { message: rejected?.message })

    // --- reload a brand new Dock on the same host ---
    const dock2 = await mountDock(host, scenario, { name: 'm1-a-dock-second' })
    scenario.check('reload.active-and-captured', dock2.fiber.state === FIBER_STATE.ACTIVE && dock2.capture.controller.captureCount === 1 && dock2.rootSetFactorySucceeded)
    scenario.check('reload.facade-new-instance', dock2.capture.facade !== dock.capture.facade && dock2.capture.factory !== dock.capture.factory)
    scenario.check('reload.root-agentLoop-still-hidden', !ctx.get('agentLoop'))

    // Resume a session created by the first Dock instance through the second Dock.
    const resumedA = await ctx.agents.resume({ resumeSessionId: 'sess-live-a', agentOptions: { provider: 'm1-ping', model: 'ping' } })
    scenario.record('reload.resume.resolved', { id: resumedA.agent.id })
    const typesA = resumedA.agent.session.snapshotEvents().map((e) => e.type)
    scenario.check('reload.resumed-session-intact', resumedA.agent.id === 'sess-live-a' && typesA.includes('user/message') && resumedA.agent.session.deriveMessages().length >= 1, { types: typesA })
    scenario.check('reload.resume-routed-through-second-dock', dock2.routed.at(-1)?.method === 'resume' && dock2.routed.at(-1)?.id === 'sess-live-a', dock2.routed)
    const createdB = await ctx.agents.create({ sessionId: 'sess-live-c', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' }, setup: appendSetup(scenario, 'gamma') })
    scenario.check('reload.create-works', ctx.agents.list().length === 2 && ctx.agents.get('sess-live-c') === createdB.agent)

    await resumedA.dispose()
    await createdB.dispose()
    await dock2.fiber.dispose()
    scenario.record('second-dock.disposed')
    scenario.check('reload.unload-clean', dock2.capture.loopFiber.state === FIBER_STATE.DISPOSED && dock2.capture.controller.releaseCount === 1 && !ctx.get('agentLoop') && ctx.agents.list().length === 0)
    const finalRootEffects = effectLabels(ctx.fiber.getEffects())
    scenario.check('reload.root-effects-clean', finalRootEffects.filter((l) => l.startsWith('agentLoop.')).length === 0, { labels: finalRootEffects })
  } finally {
    await host.ctx.fiber.dispose().catch(() => {})
    disposeHost(host)
  }
}

async function s4CreateFromData(scenario) {
  const host = await createHost(scenario)
  const { ctx } = host
  try {
    const dock = await mountDock(host, scenario)

    // --- create mode (the factory owns and closes the handed-over data) ---
    const data = await ctx.sessionData.create('sess-from-data', { cwd: host.root })
    const h1 = await ctx.agents.createFromData(data, {
      mode: 'create',
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    scenario.record('from-data.create.resolved', { id: h1.agent.id })
    scenario.check('from-data.routed', dock.routed.at(-1)?.method === 'createFromData' && dock.routed.at(-1)?.id === 'sess-from-data' && dock.routed.at(-1)?.mode === 'create', dock.routed)
    scenario.check('from-data.create.live', ctx.agents.get('sess-from-data') === h1.agent)
    const createdEv = host.agentEvents.filter((e) => e.type === 'agent/created' && e.id === 'sess-from-data').at(-1)
    scenario.check('from-data.create.announced-startup', createdEv?.source === 'startup', createdEv)
    h1.agent.followup(userMessage('from data'))
    await h1.agent.whenIdle()
    const createdTypes = h1.agent.session.snapshotEvents().map((e) => e.type)
    scenario.check('from-data.create.turn-completed', createdTypes.includes('system/message') && createdTypes.includes('assistant/message') && host.llmCalls.length === 1, { types: [...new Set(createdTypes)] })
    await h1.dispose()
    scenario.check('from-data.create.disposed', ctx.agents.list().length === 0)
    const listed = await ctx.sessionPersistence.list()
    scenario.check('from-data.create.persisted', listed.some((p) => (p.header?.id ?? p.id) === 'sess-from-data'))

    // --- restore mode: reopen the stored data and hand it to the factory ---
    const reopened = await ctx.sessionData.open('sess-from-data', { mode: 'write' })
    const h2 = await ctx.agents.createFromData(reopened, {
      mode: 'restore',
      agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    scenario.record('from-data.restore.resolved', { id: h2.agent.id })
    scenario.check('from-data.restore.routed', dock.routed.at(-1)?.method === 'createFromData' && dock.routed.at(-1)?.mode === 'restore', dock.routed)
    const restoredEv = host.agentEvents.filter((e) => e.type === 'agent/created' && e.id === 'sess-from-data').at(-1)
    scenario.check('from-data.restore.announced-resume', restoredEv?.source === 'resume', restoredEv)
    const restoredEvents = h2.agent.session.snapshotEvents()
    const restoredTypes = restoredEvents.map((e) => e.type)
    scenario.check('from-data.restore.history-preserved', ['system/message', 'user/message', 'assistant/message', 'turn/end'].every((t) => restoredTypes.includes(t)) && h2.agent.session.deriveMessages().length >= 2, { types: [...new Set(restoredTypes)], messages: h2.agent.session.deriveMessages().length })
    const firstReply = restoredEvents.find((e) => e.type === 'assistant/message')?.data?.message?.content?.find((b) => b.type === 'text')?.text
    scenario.check('from-data.restore.reply-content-preserved', firstReply === host.reply, { firstReply })
    // A further turn after restore continues the same session.
    h2.agent.followup(userMessage('after restore'))
    await h2.agent.whenIdle()
    scenario.check('from-data.restore.turn-completes', host.llmCalls.length === 2 && h2.agent.session.snapshotEvents().filter((e) => e.type === 'assistant/message').length === 2, { llmCalls: host.llmCalls.length })
    await h2.dispose()
    scenario.check('from-data.restore.disposed', ctx.agents.list().length === 0)

    // --- failure rollback: setup throws in create mode ---
    const failData = await ctx.sessionData.create('sess-from-data-fail', { cwd: host.root })
    let setupError
    try {
      await ctx.agents.createFromData(failData, {
        mode: 'create',
        agentOptions: { provider: 'm1-ping', model: 'ping' },
        setup: () => { throw new Error('from-data setup boom') },
      })
    } catch (error) {
      setupError = error
    }
    scenario.record('from-data.fail.rejected', { message: setupError?.message })
    scenario.check('from-data.fail.rejects-setup-error', /from-data setup boom/.test(String(setupError?.message)), { message: setupError?.message })
    scenario.check('from-data.fail.no-live-agent', ctx.agents.list().length === 0 && ctx.agents.get('sess-from-data-fail') === undefined)
    scenario.check('from-data.fail.not-announced', !host.agentEvents.some((e) => e.type === 'agent/created' && e.id === 'sess-from-data-fail'), host.agentEvents)
    scenario.check('from-data.fail.session-disposed-pair', host.sessionEvents.filter((e) => e.id === 'sess-from-data-fail').map((e) => e.type).join(',') === 'session/created,session/disposed', host.sessionEvents)
    // The factory is still healthy after the failed createFromData.
    const healthy = await ctx.agents.create({ sessionId: 'sess-healthy-after-fail', agentOptions: { provider: 'm1-ping', model: 'ping' } })
    scenario.check('from-data.fail.loop-still-healthy', ctx.agents.get('sess-healthy-after-fail') === healthy.agent)
    await healthy.dispose()

    await dock.fiber.dispose()
    scenario.check('from-data.unload-clean', dock.capture.loopFiber.state === FIBER_STATE.DISPOSED && dock.capture.controller.releaseCount === 1 && !ctx.get('agentLoop'))
  } finally {
    await host.ctx.fiber.dispose().catch(() => {})
    disposeHost(host)
  }
}

async function s5CreateFailureRollback(scenario) {
  const host = await createHost(scenario)
  const { ctx } = host
  try {
    const dock = await mountDock(host, scenario)
    let error
    try {
      await ctx.agents.create({
        sessionId: 'sess-setup-fail',
        meta: { cwd: host.root },
        agentOptions: { provider: 'm1-ping', model: 'ping' },
        setup: () => { throw new Error('setup boom') },
      })
    } catch (caught) {
      error = caught
    }
    scenario.record('setup-fail.rejected', { message: error?.message })
    scenario.check('setup-fail.rejects-original-error', /setup boom/.test(String(error?.message)), { message: error?.message })
    scenario.check('setup-fail.registry-empty', ctx.agents.list().length === 0 && ctx.agents.get('sess-setup-fail') === undefined)
    scenario.check('setup-fail.not-announced', !host.agentEvents.some((e) => e.type === 'agent/created' && e.id === 'sess-setup-fail'), { agentEvents: host.agentEvents })
    scenario.check('setup-fail.session-disposed-pair', host.sessionEvents.filter((e) => e.id === 'sess-setup-fail').map((e) => e.type).join(',') === 'session/created,session/disposed', { sessionEvents: host.sessionEvents })
    const effects = effectLabels(ctx.fiber.getEffects())
    scenario.check('setup-fail.no-lifecycle-effect-left', effects.filter((l) => l.startsWith('agentLoop.')).length === 0, { labels: effects })
    scenario.check('setup-fail.dock-still-captured', dock.capture.isCaptured && dock.fiber.state === FIBER_STATE.ACTIVE)

    // Unknown resume rejects and leaves the factory intact.
    let resumeError
    try {
      await ctx.agents.resume({ resumeSessionId: 'sess-does-not-exist', agentOptions: {} })
    } catch (caught) {
      resumeError = caught
    }
    scenario.record('resume-unknown.rejected', { name: resumeError?.name, message: resumeError?.message })
    scenario.check('resume-unknown.rejects', resumeError !== undefined && /not found/i.test(String(resumeError?.message)), { name: resumeError?.name, message: resumeError?.message })
    scenario.check('resume-unknown.factory-intact', dock.capture.isCaptured && ctx.agents.list().length === 0)

    // Dock still serves a fresh create.
    const ok = await ctx.agents.create({ sessionId: 'sess-after-fail', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' }, setup: appendSetup(scenario, 'ok') })
    scenario.check('after-fail.create-works', ctx.agents.get('sess-after-fail') === ok.agent)
    await ok.dispose()

    await dock.fiber.dispose()
    scenario.check('setup-fail.unload-clean', dock.capture.loopFiber.state === FIBER_STATE.DISPOSED && dock.capture.controller.releaseCount === 1 && !ctx.get('agentLoop') && ctx.agents.list().length === 0)
  } finally {
    await host.ctx.fiber.dispose().catch(() => {})
    disposeHost(host)
  }
}

async function s6LoopOnlyUnloadFailSafe(scenario) {
  const host = await createHost(scenario)
  const { ctx } = host
  try {
    const dock = await mountDock(host, scenario)
    const handle = await ctx.agents.create({ sessionId: 'sess-loop-unload', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' }, setup: appendSetup(scenario, 'live') })
    scenario.check('pre.agent-live', ctx.agents.get('sess-loop-unload') === handle.agent)

    // Simulate the loop plugin going away on its own (e.g. host reloads it).
    await dock.capture.loopFiber.dispose()
    scenario.record('loop-only.disposed', { dockState: dock.fiber.state })
    scenario.check('loop-unload.loop-disposed', dock.capture.loopFiber.state === FIBER_STATE.DISPOSED)
    scenario.check('loop-unload.capture-released', dock.capture.controller.releaseCount === 1 && dock.capture.controller.captured === undefined && !dock.capture.isCaptured)
    scenario.check('loop-unload.live-agent-cleaned', ctx.agents.list().length === 0 && ctx.agents.get('sess-loop-unload') === undefined, { list: ctx.agents.list().length })
    scenario.check('loop-unload.agent-disposed-event', host.agentEvents.some((e) => e.type === 'agent/disposed' && e.id === 'sess-loop-unload'), { agentEvents: host.agentEvents })
    scenario.check('loop-unload.session-disposed-event', host.sessionEvents.some((e) => e.type === 'session/disposed' && e.id === 'sess-loop-unload'), { sessionEvents: host.sessionEvents })
    scenario.check('loop-unload.agentLoop-service-gone', !ctx.get('agentLoop'))
    scenario.check('loop-unload.dock-fiber-still-active', dock.fiber.state === FIBER_STATE.ACTIVE)

    // The dock's factory slot is still occupied, but the captured factory is dead:
    // create must reject cleanly rather than succeed or hang.
    let createAfterLoopUnload
    try {
      await ctx.agents.create({ sessionId: 'sess-after-loop-unload', agentOptions: { provider: 'm1-ping', model: 'ping' } })
    } catch (error) {
      createAfterLoopUnload = error
    }
    scenario.record('loop-unload.create-after', { ok: createAfterLoopUnload === undefined, message: createAfterLoopUnload?.message })
    scenario.check('loop-unload.create-rejected', createAfterLoopUnload !== undefined, { message: createAfterLoopUnload?.message })
    scenario.check('loop-unload.not-live', ctx.agents.list().length === 0)

    // Unloading the Dock afterwards must complete cleanly and release the slot.
    let disposeError
    try {
      await dock.fiber.dispose()
    } catch (error) {
      disposeError = error
    }
    scenario.record('loop-unload.dock-disposed', { error: disposeError?.message })
    scenario.check('loop-unload.dock-dispose-no-throw', disposeError === undefined, { message: disposeError?.message })
    let afterAll
    try {
      await ctx.agents.create({ sessionId: 'sess-after-all', agentOptions: {} })
    } catch (error) {
      afterAll = error
    }
    scenario.check('loop-unload.slot-released', /no agent factory registered/i.test(String(afterAll?.message)), { message: afterAll?.message })
    const rootEffects = effectLabels(ctx.fiber.getEffects())
    scenario.check('loop-unload.root-effects-clean', rootEffects.filter((l) => l.startsWith('agentLoop.')).length === 0, { labels: rootEffects })
  } finally {
    await host.ctx.fiber.dispose().catch(() => {})
    disposeHost(host)
  }
}

async function s7CaptureFailureModes(scenario) {
  const host = await createHost(scenario)
  const { ctx } = host
  try {
    // 1) Plugin that starts but never calls setFactory.
    const noFactoryLoop = { name: 'm1-a-no-factory-loop', apply() {} }
    let missingError
    try {
      await captureAgentLoopFactory(ctx, noFactoryLoop, { loopConfig: {} })
    } catch (error) {
      missingError = error
    }
    scenario.record('missing.rejected', { code: missingError?.code, message: missingError?.message })
    scenario.check('missing.code', missingError instanceof FactoryCaptureError && missingError.code === 'FACTORY_CAPTURE_MISSING', { code: missingError?.code })
    scenario.check('missing.no-factory-leaked', ctx.agents.list().length === 0)
    scenario.check('missing.no-agentLoop-service', !ctx.get('agentLoop'))

    // 2) Plugin whose start throws.
    const failingLoop = { name: 'm1-a-failing-loop', apply() { throw new Error('loop start boom') } }
    let failedError
    try {
      await captureAgentLoopFactory(ctx, failingLoop, { loopConfig: {} })
    } catch (error) {
      failedError = error
    }
    scenario.record('loop-failed.rejected', { code: failedError?.code, message: failedError?.message })
    scenario.check('loop-failed.code', failedError instanceof FactoryCaptureError && failedError.code === 'FACTORY_CAPTURE_LOOP_FAILED', { code: failedError?.code, message: failedError?.message })

    // 3) Facade validation rejects an incomplete host registry.
    let facadeError
    try {
      createAgentsFacade({ create() {} })
    } catch (error) {
      facadeError = error
    }
    scenario.check('facade.invalid-host-rejected', facadeError instanceof FactoryCaptureError && facadeError.code === 'FACTORY_CAPTURE_INVALID_HOST', { code: facadeError?.code })

    // 4) Facade rejects a factory missing methods.
    let invalidFactoryError
    try {
      const hostAgents = {
        setFactory() { return () => {} },
      }
      for (const method of DELEGATED_AGENTS_METHODS) hostAgents[method] = () => undefined
      const controller = createAgentsFacade(hostAgents)
      controller.facade.setFactory({ createAgent() {} })
    } catch (error) {
      invalidFactoryError = error
    }
    scenario.check('facade.invalid-factory-rejected', invalidFactoryError instanceof FactoryCaptureError && invalidFactoryError.code === 'FACTORY_CAPTURE_INVALID_FACTORY', { code: invalidFactoryError?.code })

    // 5) Host remains healthy for a real mount afterwards.
    const dock = await mountDock(host, scenario)
    scenario.check('recovery.real-capture-after-failures', dock.fiber.state === FIBER_STATE.ACTIVE && dock.capture.isCaptured && dock.rootSetFactorySucceeded)
    const handle = await ctx.agents.create({ sessionId: 'sess-recovered', agentOptions: { provider: 'm1-ping', model: 'ping' } })
    scenario.check('recovery.create-works', ctx.agents.get('sess-recovered') === handle.agent)
    await handle.dispose()
    await dock.fiber.dispose()
    scenario.check('recovery.unload-clean', dock.capture.loopFiber.state === FIBER_STATE.DISPOSED && dock.capture.controller.releaseCount === 1 && !ctx.get('agentLoop'))
  } finally {
    await host.ctx.fiber.dispose().catch(() => {})
    disposeHost(host)
  }
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const scenarios = [
  ['s1-capture-and-uniqueness', 'Capture timing, facade surface, single factory and duplicate Dock rollback', s1CaptureAndUniqueness],
  ['s2-create-turn-dispose-resume', 'create → setup → publish → turn (withInitiator) → dispose → resume → re-resume', s2CreateTurnDisposeResume],
  ['s3-unload-with-live-agents-and-reload', 'Unload with live agents, residual checks, mount a second Dock on the same host', s3UnloadWithLiveAgentsAndReload],
  ['s4-create-from-data', 'createFromData create/restore modes, ownership and setup failure rollback', s4CreateFromData],
  ['s5-create-failure-rollback', 'Failed create setup and unknown resume leave the Dock healthy', s5CreateFailureRollback],
  ['s6-loop-only-unload-failsafe', 'AgentLoop alone is disposed while a Dock and a live agent exist', s6LoopOnlyUnloadFailSafe],
  ['s7-capture-failure-modes', 'Capture module rejects missing/failing loops and invalid facades without leaking state', s7CaptureFailureModes],
]

const results = []
for (const [name, description, run] of scenarios) {
  const scenario = new Scenario(name, description)
  try {
    await run(scenario)
  } catch (error) {
    scenario.error = { name: error?.name, message: error?.message, stack: String(error?.stack ?? error) }
  }
  results.push({ name: scenario.name, description: scenario.description, ok: scenario.ok, checks: scenario.checks, error: scenario.error, trace: scenario.trace })
  const failed = scenario.checks.filter((c) => !c.ok)
  console.log(`${scenario.ok ? 'PASS' : 'FAIL'} ${name} — checks ${scenario.checks.length - failed.length}/${scenario.checks.length}${scenario.error ? ` — ERROR ${scenario.error.message}` : ''}`)
  for (const f of failed) console.log(`   ✗ ${f.id}: ${JSON.stringify(f.detail)}`)
}

const summary = {
  experiment: 'm1-a-factory-capture',
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  modulesBase: NODE_MODULES,
  packages: ['cordis', 'dsh-llm', 'dsh-session-data-persisted', 'dsh-session-projection', 'dsh-session-store', 'dsh-agent', 'dsh-system-prompt', 'dsh-tools', 'dsh-session-persistence-jsonl', 'dsh-agent-loop'].map(dshVersionOf),
  scenarios: results.map((r) => ({ name: r.name, ok: r.ok, error: r.error, checks: r.checks.length, failed: r.checks.filter((c) => !c.ok).map((c) => c.id) })),
  totals: {
    scenarios: results.length,
    scenariosPassed: results.filter((r) => r.ok).length,
    checks: results.reduce((n, r) => n + r.checks.length, 0),
    checksPassed: results.reduce((n, r) => n + r.checks.filter((c) => c.ok).length, 0),
  },
}
summary.ok = summary.totals.scenarios === summary.totals.scenariosPassed && summary.totals.checks === summary.totals.checksPassed

fs.mkdirSync(LOGS_DIR, { recursive: true })
fs.writeFileSync(path.join(LOGS_DIR, 'm1-a-report.json'), JSON.stringify({ summary, scenarios: results }, null, 2) + '\n')

const lines = []
lines.push('M1-A Factory Capture experiment report')
lines.push(`generated: ${summary.generatedAt}`)
lines.push(`node: ${summary.node} (${summary.platform})`)
lines.push(`modules: ${summary.modulesBase}`)
lines.push(`packages: ${summary.packages.join(', ')}`)
lines.push('')
for (const r of results) {
  lines.push(`[${r.ok ? 'PASS' : 'FAIL'}] ${r.name} — ${r.description}`)
  for (const c of r.checks) lines.push(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.id}`)
  if (r.error) lines.push(`  ERROR ${r.error.name}: ${r.error.message}`)
  lines.push('')
}
lines.push(`TOTAL: ${summary.ok ? 'PASS' : 'FAIL'} — scenarios ${summary.totals.scenariosPassed}/${summary.totals.scenarios}, checks ${summary.totals.checksPassed}/${summary.totals.checks}`)
fs.writeFileSync(path.join(LOGS_DIR, 'm1-a-report.txt'), lines.join('\n') + '\n')

console.log(lines.at(-1))
process.exitCode = summary.ok ? 0 : 1
