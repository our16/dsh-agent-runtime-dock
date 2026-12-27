/**
 * DSH 0.4 host boundary adaptation tests:
 *   - Factory Capture accepts the 0.4 `AgentRegistry` surface (no `register`)
 *     and the single `AgentFactory.start(ownerCtx, request)` shape.
 *   - Dock.start maps AgentStartRequest kinds onto internal driver methods.
 *   - Native Driver maps its driver calls onto `factory.start` requests and
 *     rejects the retired data-restore mode.
 *   - ExternalAgentFacade implements `Agent.wake()`.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DELEGATED_AGENTS_METHODS,
  FactoryCaptureError,
  createAgentsFacade,
} from '../src/capture.mjs'
import { createAgentRuntimeDock } from '../src/dock.mjs'
import { createMemoryLinkStore } from '../src/link.mjs'
import { DriverCapabilityUnsupportedError } from '../src/errors.mjs'
import { createNativeDriver } from '../src/native-driver.mjs'
import { createQuestionBridge } from '../src/runtime/question-bridge.mjs'
import { isClaudeNonTerminalResult } from '../src/drivers/claude/event-adapter.mjs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

/* ------------------------------------------------------------------ */
/* Factory Capture 0.4 surface                                          */
/* ------------------------------------------------------------------ */

function makeHostAgents04() {
  const calls = []
  const host = {
    calls,
    turnBoundaryOf: () => { calls.push('turnBoundaryOf') },
    currentInitiator: () => undefined,
    requireInitiator: () => { throw new Error('no initiator') },
    withInitiator: (_agent, operation) => operation(),
    withoutInitiator: (operation) => operation(),
    create: async () => { throw new Error('host create') },
    resume: async () => { throw new Error('host resume') },
    createFromData: async () => { throw new Error('host createFromData') },
    enter: () => () => {},
    announce: async () => {},
    get: () => undefined,
    list: () => [],
    setFactory(factory) {
      if (host.factory !== undefined) throw new Error('already registered')
      host.factory = factory
      return () => { if (host.factory === factory) host.factory = undefined }
    },
  }
  return host
}

test('capture 0.4: facade delegates the 0.4 registry surface without register()', () => {
  assert.equal(DELEGATED_AGENTS_METHODS.includes('register'), false)
  const host = makeHostAgents04()
  const controller = createAgentsFacade(host)
  assert.equal(controller.methods.includes('register'), false)
  assert.equal(controller.methods.includes('start'), false)
  assert.equal(controller.methods.includes('setFactory'), true)
  for (const method of DELEGATED_AGENTS_METHODS) {
    assert.equal(typeof controller.facade[method], 'function', method)
  }
  assert.equal(controller.facade.turnBoundaryOf({}), undefined)
  assert.equal(controller.facade.withInitiator({}, () => 'ok'), 'ok')
  assert.equal(controller.facade.withoutInitiator(() => 'ok2'), 'ok2')
  assert.deepEqual(host.calls, ['turnBoundaryOf'])
})

test('capture 0.4: setFactory accepts only start() factories and releases the capture', () => {
  const host = makeHostAgents04()
  const controller = createAgentsFacade(host)

  assert.throws(
    () => controller.facade.setFactory({ createAgent() {}, resume() {}, createFromData() {} }),
    (error) => error instanceof FactoryCaptureError && error.code === 'FACTORY_CAPTURE_INVALID_FACTORY',
  )
  const factory = { start: async () => ({}) }
  const release = controller.facade.setFactory(factory)
  assert.equal(controller.captured, factory)
  assert.equal(controller.captureCount, 2, 'counts every setFactory attempt')
  assert.equal(host.factory, undefined, 'the capture facade must not forward setFactory to the host registry')
  release()
  assert.equal(controller.captured, undefined)
  assert.equal(controller.releaseCount, 1)
})

test('capture 0.4: host registry missing a delegated method fails closed', () => {
  const host = makeHostAgents04()
  delete host.enter
  assert.throws(
    () => createAgentsFacade(host),
    (error) => error instanceof FactoryCaptureError && error.code === 'FACTORY_CAPTURE_INVALID_HOST',
  )
})

/* ------------------------------------------------------------------ */
/* Dock.start host adapter                                              */
/* ------------------------------------------------------------------ */

function makeFakeHandle(sessionId, driverId) {
  const state = { disposed: 0 }
  return {
    handle: {
      agent: {
        id: sessionId,
        session: {
          id: sessionId,
          header: { id: sessionId, cwd: 'C:/work', version: 4 },
          snapshotEvents: () => [],
        },
      },
      runtime: { send: async () => {}, interrupt: async () => {}, dispose: async () => {} },
      link: { runtimeKind: `fake-${driverId}`, nativeSessionId: sessionId, nativeCwd: 'C:/work' },
      async dispose() { state.disposed += 1 },
    },
    state,
  }
}

function makeFakeDriver(id, behavior = {}) {
  const calls = { createAgent: [], resume: [], createFromData: [], dispose: 0 }
  const driver = {
    manifest: {
      id,
      displayName: `Fake ${id}`,
      version: '0.1.0',
      contractVersion: '^0.1.0',
      compatLevel: 'L1',
      capabilities: {
        session: { create: true, resume: true, createFromData: true, importNative: false, forkNative: 'unsupported', listNative: false, deleteNative: false },
        events: { canonical: true, persistedPluginRecords: false, nativeToolActivity: false },
        tools: { hostBridge: 'none', nativeTools: false, parallelCalls: false, additionalContexts: false },
        permissions: { approval: false, callIdCorrelation: false, policyMapping: false, userQuestions: false },
        input: { text: true, images: false, attachments: false },
        models: { selection: false, dynamicDirectory: false },
        lifecycle: { interrupt: true, steer: false, followupQueue: false, maintenance: false, cancelOnDispose: true },
        native: { configSources: false, plugins: false, hooks: false, mcpServers: false, redaction: false, uiActivityProjection: false },
      },
    },
    async createAgent(ownerCtx, options) {
      calls.createAgent.push({ ownerCtx, options })
      if (behavior.createError) throw behavior.createError
      return makeFakeHandle(options.sessionId, id).handle
    },
    async resume(ownerCtx, options, context) {
      calls.resume.push({ ownerCtx, options, context })
      if (behavior.resumeError) throw behavior.resumeError
      return makeFakeHandle(options.resumeSessionId, id).handle
    },
    async createFromData(ownerCtx, data, options, context) {
      calls.createFromData.push({ ownerCtx, data, options, context })
      if (behavior.createFromDataError) throw behavior.createFromDataError
      return makeFakeHandle(data.header.id, id).handle
    },
    async dispose() { calls.dispose += 1 },
  }
  return { driver, calls }
}

function makeFakeData(id) {
  const state = { closed: 0 }
  return {
    data: {
      header: { id, cwd: 'C:/work', version: 4 },
      snapshotEvents: () => [],
      async close() { state.closed += 1 },
    },
    state,
  }
}

test('dock.start: maps AgentStartRequest create/resume/data onto internal driver methods', async () => {
  const dock = createAgentRuntimeDock({ defaultDriver: 'alpha', linkStore: createMemoryLinkStore() })
  const alpha = makeFakeDriver('alpha')
  dock.registerDriver(alpha.driver)
  const owner = { owner: true }
  const setup = () => {}

  const created = await dock.start(owner, {
    kind: 'create',
    sessionId: 'sess-create',
    meta: { cwd: 'C:/work' },
    agentOptions: { provider: 'p', model: 'm' },
    setup,
  })
  assert.equal(created.agent.id, 'sess-create')
  assert.equal(alpha.calls.createAgent.length, 1)
  assert.equal(alpha.calls.createAgent[0].ownerCtx, owner)
  assert.deepEqual(alpha.calls.createAgent[0].options, {
    sessionId: 'sess-create',
    meta: { cwd: 'C:/work' },
    agentOptions: { provider: 'p', model: 'm' },
    setup,
  })

  const resumed = await dock.start(owner, {
    kind: 'resume',
    sessionId: 'sess-resume',
    agentOptions: { provider: 'p', model: 'm' },
    setup,
  })
  assert.equal(resumed.agent.id, 'sess-resume')
  assert.equal(alpha.calls.resume.length, 1)
  assert.deepEqual(alpha.calls.resume[0].options, {
    resumeSessionId: 'sess-resume',
    agentOptions: { provider: 'p', model: 'm' },
    setup,
  })
  assert.equal(alpha.calls.resume[0].context.driverId, 'alpha')

  const { data, state } = makeFakeData('sess-data')
  const fromData = await dock.start(owner, {
    kind: 'data',
    data,
    agentOptions: { provider: 'p', model: 'm' },
    setup,
  })
  assert.equal(fromData.agent.id, 'sess-data')
  assert.equal(state.closed, 0)
  assert.equal(alpha.calls.createFromData.length, 1)
  assert.equal(alpha.calls.createFromData[0].data, data)
  assert.deepEqual(alpha.calls.createFromData[0].options, {
    mode: 'create',
    agentOptions: { provider: 'p', model: 'm' },
    setup,
  })
  assert.equal(alpha.calls.createFromData[0].context.driverId, 'alpha')
})

test('dock.start: rejects malformed requests and closes handed-over data on data failure', async () => {
  const dock = createAgentRuntimeDock({ defaultDriver: 'alpha', linkStore: createMemoryLinkStore() })
  const alpha = makeFakeDriver('alpha', { createFromDataError: Object.assign(new Error('preflight'), { code: 'DRIVER_CREATE_FAILED' }) })
  dock.registerDriver(alpha.driver)

  await assert.rejects(() => dock.start({}, null), TypeError)
  await assert.rejects(() => dock.start({}, { kind: 'bogus' }), TypeError)
  await assert.rejects(() => dock.start({}, { kind: 'create' }), TypeError)
  await assert.rejects(() => dock.start({}, { kind: 'resume' }), TypeError)
  await assert.rejects(() => dock.start({}, { kind: 'data' }), TypeError)

  const { data, state } = makeFakeData('sess-fail')
  await assert.rejects(
    () => dock.start({}, { kind: 'data', data, agentOptions: {} }),
    /preflight/,
  )
  assert.equal(state.closed, 1, 'failed data handover must close the SessionData exactly once')
})

/* ------------------------------------------------------------------ */
/* Native Driver 0.4 factory.start adapter                              */
/* ------------------------------------------------------------------ */

test('native driver: maps driver methods onto captured factory.start', async () => {
  const requests = []
  let disposed = 0
  const officialHandle = {
    agent: {
      id: 'sess-native',
      session: { id: 'sess-native', header: { id: 'sess-native', cwd: 'C:/work', version: 4 }, snapshotEvents: () => [] },
    },
    dispose: async () => { disposed += 1 },
  }
  const driver = createNativeDriver({
    factory: {
      start: async (ownerCtx, request) => {
        requests.push({ ownerCtx, request })
        return officialHandle
      },
    },
  })
  const owner = { owner: true }
  const setup = () => {}

  const created = await driver.createAgent(owner, {
    sessionId: 'sess-native',
    meta: { cwd: 'C:/work' },
    agentOptions: { provider: 'p', model: 'm' },
    setup,
  })
  assert.equal(requests[0].ownerCtx, owner)
  assert.deepEqual(requests[0].request, {
    kind: 'create',
    sessionId: 'sess-native',
    meta: { cwd: 'C:/work' },
    agentOptions: { provider: 'p', model: 'm' },
    setup,
  })
  assert.equal(created.agent.id, 'sess-native')
  assert.equal(created.link.runtimeKind, 'dsh-native')
  await created.dispose()
  assert.equal(disposed, 1)

  const resumed = await driver.resume(owner, {
    resumeSessionId: 'sess-native',
    agentOptions: { provider: 'p', model: 'm' },
    setup,
  })
  assert.deepEqual(requests[1].request, {
    kind: 'resume',
    sessionId: 'sess-native',
    agentOptions: { provider: 'p', model: 'm' },
    setup,
  })
  assert.equal(resumed.agent.id, 'sess-native')

  const data = { header: { id: 'sess-native' } }
  await driver.createFromData(owner, data, { mode: 'create', agentOptions: { provider: 'p', model: 'm' } })
  assert.deepEqual(requests[2].request, {
    kind: 'data',
    data,
    agentOptions: { provider: 'p', model: 'm' },
  })

  await assert.rejects(
    () => driver.createFromData(owner, data, { mode: 'restore' }),
    (error) => error instanceof DriverCapabilityUnsupportedError && error.code === 'DRIVER_CAPABILITY_UNSUPPORTED',
  )
  assert.equal(requests.length, 3, 'retired restore mode must not call the official factory')
  assert.equal(driver.manifest.runtime.minVersion, '0.4.0-rc.1')
  assert.deepEqual(driver.manifest.runtime.testedVersions, ['0.4.0-rc.1'])
})

/* ------------------------------------------------------------------ */
/* ExternalAgentFacade.wake()                                           */
/* ------------------------------------------------------------------ */

function makeFakeSession() {
  const events = []
  const appends = []
  return {
    id: 'sess-wake',
    seq: 0,
    appends,
    snapshotEvents(from = 0) { return events.slice(from) },
    append(type, data, options) {
      const event = { type, data, options, seq: events.length, time: Date.now() }
      events.push(event)
      appends.push({ type, data, options })
      this.seq = events.length
      return event
    },
  }
}

function makeFacade(options = {}) {
  const calls = []
  const gate = Promise.withResolvers()
  const runtime = {
    calls,
    gate,
    async send(input) {
      calls.push(input.text)
      if (options.blockSend) await gate.promise
    },
    async steer(input) { calls.push('steer:' + input.text) },
    async inject(input) { calls.push('inject:' + input.text) },
    async dispose() {},
  }
  const ctx = { events: { dispatch: () => [] }, logger: { warn() {}, error() {} } }
  return {
    facade: new ExternalAgentFacade({
      loopCtx: ctx,
      session: makeFakeSession(),
      agentOptions: {},
      driverRuntime: runtime,
      driverId: 'fake-wake',
    }),
    calls,
    gate,
  }
}

const { ExternalAgentFacade } = await import('../src/runtime/external-agent-facade.mjs')

function userMessage(id, text) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' }, id })
}

test('wake: no-op when empty or disposed; starts a turn for pending inbox input', async () => {
  const { facade, calls } = makeFacade()
  facade.wake()
  assert.deepEqual(calls, [])
  assert.equal(facade.status, 'idle')

  facade.inbox.append('next-turn', userMessage('m1', 'hello'))
  assert.deepEqual(calls, [])
  facade.wake()
  await facade.whenIdle()
  assert.deepEqual(calls, ['hello'])
  assert.equal(facade.status, 'idle')

  await facade.dispose()
  facade.wake()
  assert.deepEqual(calls, ['hello'])
})

test('wake: latches behind maintenance and runs pending input once the task settles', async () => {
  const { facade, calls, gate } = makeFacade()
  const maintenance = facade.runMaintenance(async () => {
    await gate.promise
    return 'done'
  })
  facade.inbox.append('next-turn', userMessage('m1', 'after-maintenance'))
  facade.wake()
  assert.equal(facade.status, 'idle', 'maintenance keeps public status idle')
  assert.deepEqual(calls, [], 'wake must latch while maintenance owns the phase')
  gate.resolve('release')
  assert.equal(await maintenance, 'done')
  await facade.whenIdle()
  assert.deepEqual(calls, ['after-maintenance'])
  await facade.dispose()
})


/* ------------------------------------------------------------------ */
/* Question bridge: inject-free service resolution (real 0.4 Cordis)   */
/* ------------------------------------------------------------------ */

test('question bridge: resolves userQuestions through ctx.get without inject', async () => {
  const calls = []
  const service = {
    async ask(payload) {
      calls.push(payload)
      return { answers: [{ id: 'q_0', selected: ['正常显示'] }] }
    },
  }
  const ctx = {
    get(name) { return name === 'userQuestions' ? service : undefined },
    get userQuestions() { throw new Error('cannot get property "userQuestions" without inject') },
  }
  const bridge = createQuestionBridge({ ctx, agent: { id: 'sess-q' } })
  const result = await bridge.ask({
    requestId: 'req-q',
    questions: [{ id: 'q_0', question: 'Q?', options: [{ label: '正常显示' }] }],
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].agent.id, 'sess-q')
  assert.deepEqual(result.answers, [{ id: 'q_0', selected: ['正常显示'] }])
})

/* ------------------------------------------------------------------ */
/* Claude non-terminal results                                         */
/* ------------------------------------------------------------------ */

test('isClaudeNonTerminalResult: queued prompts keep the query open, including aborted_streaming errors', () => {
  assert.equal(isClaudeNonTerminalResult({
    type: 'result', subtype: 'success', is_error: false, queued_turn_count: 1,
  }), true)
  assert.equal(isClaudeNonTerminalResult({
    type: 'result', subtype: 'success', is_error: false, queued_turn_count: 0,
  }), false)
  assert.equal(isClaudeNonTerminalResult({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'],
    stop_reason: null,
    terminal_reason: 'aborted_streaming',
    queued_turn_count: 1,
    origin: { kind: 'human' },
  }), true, 'a second priority-now steer emits an intermediate error result with a queued human turn')
  assert.equal(isClaudeNonTerminalResult({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    terminal_reason: 'aborted_streaming',
    queued_turn_count: 0,
  }), false, 'a terminal error result still fails the turn')
  assert.equal(isClaudeNonTerminalResult({
    type: 'result',
    subtype: 'error_max_turns',
    is_error: true,
    queued_turn_count: 1,
  }), false)
  assert.equal(isClaudeNonTerminalResult({
    type: 'result', subtype: 'success', is_error: false, origin: { kind: 'task-notification' }, queued_turn_count: 0,
  }), true)
})

test('question bridge: 0.4 host ask keys the Client card by wait.callId instead of timeoutMs', async () => {
  const seen = []
  const service = {
    async ask(payload) {
      seen.push(payload)
      if (payload.wait !== undefined) return { answers: [{ id: 'q_0', selected: ['正常显示'] }] }
      return { answers: [] }
    },
  }
  const bridge = createQuestionBridge({ ctx: { get: () => service }, agent: { id: 'sess-q2' }, defaultTimeoutMs: 5000 })
  await bridge.ask({
    requestId: 'req-keyed',
    callId: 'call_1',
    questions: [{ id: 'q_0', question: 'Q?', options: [{ label: '正常显示' }] }],
  })
  assert.equal(seen[0].wait.callId, 'call_1')
  assert.equal(seen[0].timeoutMs, undefined)
  await bridge.ask({
    requestId: 'req-unkeyed',
    questions: [{ id: 'q_0', question: 'Q?', options: [{ label: '正常显示' }] }],
  })
  assert.equal(seen[1].wait, undefined)
  assert.equal(typeof seen[1].timeoutMs, 'number')
})


/* ------------------------------------------------------------------ */
/* Steered messages must be visible in the DSH transcript              */
/* ------------------------------------------------------------------ */

async function waitForFacade(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  return predicate()
}

test('facade: next-step steer/inject deliveries append user/message once after claim', async () => {
  const { facade, calls, gate } = makeFacade({ blockSend: true })
  const primary = userMessage('msg-primary', 'primary')
  const steered = userMessage('msg-steer', 'steered')
  const injected = userMessage('msg-inject', 'injected')

  // An idle steer becomes the primary message sent through send(); its
  // user/message is the Driver beginTurn projection's responsibility.
  facade.steer(primary)
  assert.deepEqual(calls, ['primary'])
  assert.equal(facade.session.appends.filter((entry) => entry.type === 'user/message').length, 0)

  facade.steer(steered)
  facade.inject(injected)
  assert.equal(await waitForFacade(() => calls.includes('steer:steered') && calls.includes('inject:injected')), true)

  const userMessages = facade.session.appends.filter((entry) => entry.type === 'user/message')
  assert.equal(userMessages.length, 2, 'only next-step deliveries are appended by the facade')
  assert.deepEqual(userMessages.map((entry) => entry.data.id), [steered.id, injected.id])
  for (const entry of userMessages) assert.deepEqual(entry.options, { surfaceOp: 'append' })
  assert.deepEqual(facade.inbox.nextStep, [])

  gate.resolve()
  await facade.whenIdle()
  assert.equal(facade.session.appends.filter((entry) => entry.type === 'user/message').length, 2, 'settling the turn never duplicates the messages')
  await facade.dispose()
})
