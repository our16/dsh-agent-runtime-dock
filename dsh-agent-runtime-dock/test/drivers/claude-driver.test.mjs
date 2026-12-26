import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
if (hasDshPackages()) registerDshResolver()
const { createTestHost } = await import('../../test-support/l1-host.mjs')
const {
  createFakeClaudeSdk,
  extractPromptText,
  installClaudeTestModelServices,
  CLAUDE_TEST_MODEL_SECRET,
  CLAUDE_TEST_MODEL_ENDPOINT,
} = await import('../../test-support/claude.mjs')
const { SESSION_LINK_RECORD_TYPE } = await import('../../src/link.mjs')
const { validateDriverManifest, validateCanonicalEvent, deriveCompatLevel } = await import('../../src/protocol.mjs')
const {
  claudeManifest,
  claudeCapabilities,
  CLAUDE_DRIVER_ID,
  CLAUDE_RUNTIME_KIND,
  CLAUDE_SDK_VERSION,
} = await import('../../src/drivers/claude/capabilities.mjs')
const { buildClaudeQueryOptions, singleUserPrompt, ClaudeSdkClient } = await import('../../src/drivers/claude/sdk-client.mjs')
const { CLAUDE_LIFECYCLE_RECORD_TYPE, CLAUDE_RAW_RECORD_TYPE } = await import('../../src/drivers/claude/event-adapter.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}
function assistantText(agent) {
  return eventsOf(agent, 'assistant/message')
    .map((event) => event.data.message.content.filter((c) => c.type === 'text').map((c) => c.text).join(''))
    .join('')
}
async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return predicate()
}

async function setupHost(fakeOptions = {}, pluginOptions = {}) {
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4claude-'))
  const mounted = await host.mountPlugin({
    claude: {
      sdk,
      ...(pluginOptions.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: pluginOptions.approvalTimeoutMs }),
      ...(pluginOptions.executionTimeoutMs === undefined ? {} : { executionTimeoutMs: pluginOptions.executionTimeoutMs }),
      ...(pluginOptions.claude ?? {}),
    },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const dock = host.ctx.get('agentRuntimeDock')
  return { host, dock, sdk, root, driver: dock.getDriver('claude') }
}

async function createClaudeSession(host, dock, id, meta = { cwd: host.root }) {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({ sessionId: id, meta, agentOptions: { provider: 'm1-ping', model: 'ping' } })
}

/* ------------------------------------------------------------------ */
/* Unit contract checks (no host)                                     */
/* ------------------------------------------------------------------ */

test('M4 Claude manifest: L2 contract valid and capabilities honestly declared', () => {
  const manifest = claudeManifest()
  assert.deepEqual(validateDriverManifest(manifest), [])
  assert.equal(manifest.id, CLAUDE_DRIVER_ID)
  assert.equal(manifest.compatLevel, 'L2')
  assert.equal(manifest.runtime.kind, CLAUDE_RUNTIME_KIND)
  assert.equal(deriveCompatLevel(manifest.capabilities), 'L2')
  const caps = claudeCapabilities()
  assert.equal(caps.permissions.approval, true)
  assert.equal(caps.tools.hostBridge, 'full')
  assert.equal(caps.tools.parallelCalls, false)
  assert.equal(caps.tools.additionalContexts, false)
  assert.equal(caps.tools.nativeTools, true)
  assert.equal(caps.lifecycle.steer, true)
  assert.equal(caps.lifecycle.inject, true)
  assert.equal(caps.lifecycle.interrupt, true)
  assert.equal(caps.permissions.userQuestions, true)
  assert.equal(caps.permissions.callIdCorrelation, true)
  assert.equal(caps.input.images, true)
  assert.equal(caps.input.attachments, true)
  assert.ok(caps.input.mediaTypes.includes('image/png'))
  assert.ok(caps.input.mediaTypes.includes('application/pdf'))
  assert.equal(caps.models.selection, true)
  assert.equal(caps.models.dynamicDirectory, false)
  assert.equal(caps.models.effort, true)
  assert.equal(deriveCompatLevel(caps), 'L2')
  assert.equal(caps.native.mcpServers, false)
  assert.equal(caps.native.hooks, false)
  assert.equal(caps.native.configSources, false)
  assert.equal(caps.native.uiActivityProjection, true)
  assert.equal(caps.interaction.steerModes, 'current-turn')
  assert.equal(caps.interaction.questionModes, 'blocking')
  assert.equal(caps.transcript.alignment, 'aligned')
  assert.equal(caps.transcript.independentRebuild, true)
  assert.equal(caps.extension.hostToolBridge, 'full')
  assert.equal(caps.extension.hooks, 'partial')
  assert.equal(caps.extension.mcpServers, 'partial')
  assert.equal(caps.extension.plugins, 'partial')
  assert.equal(manifest.compatLevel, 'L2')
  assert.equal(deriveCompatLevel(caps), 'L2', 'userQuestions=true with full host bridge derives L2')
  assert.equal(CLAUDE_SDK_VERSION, '0.3.358')
})

test('M4 Claude sdk-client: query options, streaming prompt lifetime, client start/close', async () => {
  const options = buildClaudeQueryOptions({
    cwd: 'C:\\work',
    canUseTool: () => {},
    includePartialMessages: true,
    permissionMode: 'default',
    settingSources: [],
    sessionId: 'session-a',
    resume: 'session-b',
  })
  assert.equal(options.cwd, 'C:\\work')
  assert.equal(options.permissionMode, 'default')
  assert.deepEqual(options.settingSources, [])
  assert.equal(options.includePartialMessages, true)
  assert.equal(options.resume, 'session-b')
  assert.equal(options.sessionId, undefined, 'resume wins over sessionId')
  assert.equal(typeof options.canUseTool, 'function')

  const abort = new AbortController()
  const prompt = singleUserPrompt('hello', { signal: abort.signal })
  const first = await prompt.next()
  assert.equal(first.done, false)
  assert.equal(extractPromptText(first.value), 'hello')
  let finished = false
  const second = prompt.next().then((result) => { finished = true; return result })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(finished, false, 'streaming prompt stays open for control requests')
  abort.abort()
  assert.equal((await second).done, true)

  const calls = []
  const client = new ClaudeSdkClient({
    sdk: {
      query(input) {
        const call = { input, closed: false }
        calls.push(call)
        return Object.assign((async function* () {})(), {
          close() { call.closed = true },
          async interrupt() { return { still_queued: [] } },
        })
      },
    },
    defaults: { cwd: 'C:\\work' },
  })
  await assert.doesNotReject(() => client.start())
  const record = await client.startQuery({ text: 'hi', turn: 1, sessionId: 'sess-1' })
  assert.equal(calls.length, 1)
  assert.equal(record.options.sessionId, 'sess-1')
  assert.equal(record.options.permissionMode, 'default')
  await client.close()
  assert.equal(calls[0].closed, true)
  assert.equal(client.closed, true)
})

/* ------------------------------------------------------------------ */
/* C01: registration & routing                                        */
/* ------------------------------------------------------------------ */

dshTest('C01 registration/routing: claude driver registered, default native unchanged, explicit select routes claude only', async () => {
  const { host, dock, sdk, driver } = await setupHost()
  let handle
  let native
  try {
    assert.equal(dock.getDefaultDriver(), 'native')
    const ids = dock.listDrivers().map((item) => item.id)
    assert.ok(ids.includes('native'))
    assert.ok(ids.includes('claude'))
    assert.equal(driver.manifest.compatLevel, 'L2')
    assert.deepEqual(validateDriverManifest(driver.manifest), [])

    handle = await createClaudeSession(host, dock, 'sess-claude-c01')
    assert.equal(handle.driverId, 'claude')
    assert.equal(handle.agent.driverId, 'claude')
    assert.equal(host.ctx.agents.get('sess-claude-c01'), handle.agent)
    assert.equal(handle.agent.status, 'idle')
    assert.equal(handle.link.driverId, 'claude')
    assert.equal(handle.link.runtimeKind, 'claude-code')
    assert.equal(handle.link.extra.driverId, 'claude')
    assert.equal(handle.link.extra.runtimeId, 'claude-code')
    assert.equal(handle.link.extra.dshSessionId, 'sess-claude-c01')
    assert.equal(handle.link.extra.sdkVersion, '0.3.358')
    assert.match(handle.link.nativeSessionId, /^[0-9a-f-]{36}$/)
    assert.equal(handle.link.extra.nativeSessionId, handle.link.nativeSessionId)
    assert.equal(handle.link.nativeFormatVersion, '2.1.358')
    const linkRecords = eventsOf(handle.agent, SESSION_LINK_RECORD_TYPE)
    assert.equal(linkRecords.length, 1)
    assert.equal(linkRecords[0].ignorable, true)
    assert.equal(linkRecords[0].data.nativeSessionId, handle.link.nativeSessionId)

    // Session route selection is sticky: switching to another driver is refused.
    assert.throws(() => dock.selectDriver('sess-claude-c01', 'opencode'), /cannot switch/)

    // Default routing still picks Native, which keeps its own model loop.
    native = await host.ctx.agents.create({
      sessionId: 'sess-native-c01', meta: { cwd: host.root }, agentOptions: { provider: 'm1-ping', model: 'ping' },
    })
    assert.equal(native.driverId, 'native')
    native.agent.followup(host.userMessage('native still works'))
    await native.agent.whenIdle()
    assert.equal(assistantText(native.agent), 'pong')
    assert.equal(sdk.calls.length, 0, 'Native turn must not call the Claude SDK')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await native?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

/* ------------------------------------------------------------------ */
/* C02: create / dispose / create failure cleanup                     */
/* ------------------------------------------------------------------ */

dshTest('C02 create/dispose: publish, idempotent dispose, live reattach, create failure cleanup', async () => {
  const { host, dock, driver } = await setupHost()
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-c02')
    assert.equal(handle.agent.status, 'idle')
    assert.equal(handle.agent.scope, handle.agent.driverRuntime.ctx.facade?.scope ?? handle.agent.scope)
    const sessionId = handle.link.nativeSessionId

    // Same-process live reattach returns the same facade and does not spawn a new query.
    const resumed = await dock.resume(host.ctx, { resumeSessionId: 'sess-claude-c02' })
    assert.equal(resumed.agent, handle.agent)
    assert.equal(resumed.link.nativeSessionId, sessionId)

    assert.equal(driver.inspect().activeSessions, 1)
    const snapshot = driver.inspect().sessions[0]
    assert.equal(snapshot.dshSessionId, 'sess-claude-c02')
    assert.equal(snapshot.nativeSessionId, sessionId)
    assert.equal(snapshot.queryActive, false)

    const disposedA = handle.dispose()
    const disposedB = handle.dispose()
    await Promise.all([disposedA, disposedB])
    assert.equal(host.ctx.agents.get('sess-claude-c02'), undefined)
    assert.equal(driver.inspect().activeSessions, 0)
    assert.equal(host.sessionEvents.filter((e) => e.type === 'session/disposed' && e.id === 'sess-claude-c02').length, 1)
    await handle.dispose()
    handle = undefined

    // Cross-process restore is covered by claude-resume.test.mjs (M4-L2.3).
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }

  // Create failure: invalid SDK must fail closed and leave no active session/agent.
  const sdk = {}
  const host2 = await createTestHost()
  await installClaudeTestModelServices(host2)
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4claude-fail-'))
  try {
    const mounted = await host2.mountPlugin({
      claude: { sdk },
      management: { stateFile: path.join(root2, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
    })
    assert.equal(mounted.error, undefined)
    const dock2 = host2.ctx.get('agentRuntimeDock')
    dock2.selectDriver('sess-claude-bad-sdk', 'claude')
    await assert.rejects(
      () => host2.ctx.agents.create({ sessionId: 'sess-claude-bad-sdk', meta: { cwd: host2.root }, agentOptions: {} }),
      (error) => error?.code === 'CLAUDE_SDK_UNAVAILABLE',
    )
    assert.equal(host2.ctx.agents.get('sess-claude-bad-sdk'), undefined)
    assert.equal(dock2.getDriver('claude').inspect().activeSessions, 0)
  } finally {
    await host2.dispose()
    fs.rmSync(root2, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* C03: single-turn text streaming projection + multi-turn resume     */
/* ------------------------------------------------------------------ */

dshTest('C03 text turn: stream events project to DSH user/assistant/step/turn, no duplicate, no native model call', async () => {
  const { host, dock, sdk, driver } = await setupHost({
    reply: 'CLAUDE_FAKE_OK',
    deltas: ['CLAUDE_', 'FAKE_', 'OK'],
  })
  let handle
  const streamFrames = []
  const statusEvents = []
  host.ctx.on('agent/assistant-stream', (payload) => streamFrames.push(payload.frame))
  host.ctx.on('agent/status', (payload) => statusEvents.push({ id: payload.agent.id, status: payload.status }))
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-c03')
    const dir = fs.mkdtempSync(path.join(host.root, 'cwd-'))
    handle.agent.session.append('user/message', host.userMessage('setup-note'), { surfaceOp: 'append' })

    handle.agent.followup(host.userMessage('C03_TEXT hello claude'))
    await handle.agent.whenIdle()

    assert.equal(handle.agent.status, 'idle')
    assert.equal(host.llmCalls.length, 0, 'official DSH AgentLoop must not issue a model request')
    assert.equal(host.agentErrors.length, 0)
    assert.equal(sdk.calls.length, 1)
    const call = sdk.calls[0]
    assert.equal(call.prompts.length, 1)
    assert.equal(extractPromptText(call.prompts[0]), 'C03_TEXT hello claude')
    assert.equal(call.options.cwd, host.root)
    assert.equal(call.options.includePartialMessages, true)
    assert.equal(call.options.permissionMode, 'default')
    assert.deepEqual(call.options.settingSources, [])
    assert.equal(typeof call.options.canUseTool, 'function')
    assert.match(call.options.sessionId, /^[0-9a-f-]{36}$/)
    assert.equal(call.options.resume, undefined, 'first turn uses explicit sessionId, not resume')
    assert.equal(call.options.model, 'ping', 'M4-L2.2 maps the DSH-bound modelId into SDK options.model')
    assert.equal(call.options.env.ANTHROPIC_BASE_URL, CLAUDE_TEST_MODEL_ENDPOINT)
    assert.equal(call.options.env.ANTHROPIC_AUTH_TOKEN, CLAUDE_TEST_MODEL_SECRET)
    assert.equal(call.options.env.ANTHROPIC_API_KEY, CLAUDE_TEST_MODEL_SECRET)
    assert.equal(call.options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '8192')
    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path')
    assert.equal(call.options.env[pathKey], process.env[pathKey], 'SDK env must preserve process.env')
    assert.equal(JSON.stringify(handle.link).includes(CLAUDE_TEST_MODEL_SECRET), false)
    assert.equal(call.options.pathToClaudeCodeExecutable, undefined)
    assert.equal(call.interrupted, false)
    assert.equal(call.closed, true)
    assert.equal(call.aborted, false)
    assert.equal(call.options.abortController.signal.aborted, false)

    assert.equal(assistantText(handle.agent), 'CLAUDE_FAKE_OK')
    assert.equal(eventsOf(handle.agent, 'turn/start').length, 1)
    assert.equal(eventsOf(handle.agent, 'user/message').length, 2, 'one setup message + one turn message')
    assert.equal(eventsOf(handle.agent, 'step/start').length, 1)
    assert.equal(eventsOf(handle.agent, 'step/end').length, 1)
    assert.equal(eventsOf(handle.agent, 'assistant/message').length, 1)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end')[0].data.reason, { kind: 'completed' })
    const lifecycle = handle.agent.session.snapshotEvents().filter((e) => e.type === CLAUDE_LIFECYCLE_RECORD_TYPE)
    assert.ok(lifecycle.some((e) => e.data.kind === 'turn.completed' && e.data.reason.kind === 'completed'))

    assert.deepEqual(streamFrames.map((frame) => frame.type), ['start', 'chunk', 'chunk', 'chunk', 'end'])
    assert.equal(streamFrames.filter((f) => f.type === 'chunk').map((f) => f.chunk.text).join(''), 'CLAUDE_FAKE_OK')
    assert.equal(streamFrames.at(-1).outcome.kind, 'committed')

    const statuses = statusEvents.filter((e) => e.id === 'sess-claude-c03').map((e) => e.status)
    assert.deepEqual(statuses, ['running', 'idle'])

    const adapter = handle.runtime.ctx.adapter
    assert.ok(adapter.canonicalEvents.length > 0)
    for (const envelope of adapter.canonicalEvents) {
      assert.equal(validateCanonicalEvent(envelope).ok, true)
      assert.equal(envelope.sessionId, 'sess-claude-c03')
      assert.equal(envelope.driverId, 'claude')
    }
    const types = adapter.canonicalEvents.map((e) => e.type)
    assert.ok(types.includes('agent.message.delta'))
    assert.ok(types.includes('agent.message.completed'))
    assert.equal(types.filter((t) => t === 'turn.completed').length, 1)
    assert.equal(types.filter((t) => t === 'agent.message.completed').length, 1)

    // Real system/init session id is observed and kept in sync.
    assert.equal(call.sessionId, handle.runtime.snapshot().nativeSessionId)
    assert.equal(handle.runtime.snapshot().observedVersion, '2.1.358')
    assert.equal(handle.runtime.snapshot().observedModel, 'ping')
    assert.deepEqual(handle.runtime.snapshot().modelBinding, handle.link.extra.modelBinding)
    assert.equal(handle.runtime.snapshot().modelBinding.providerId, 'm1-ping')
    assert.equal(handle.runtime.snapshot().modelBinding.modelId, 'ping')
    // Recorded raw init plugin record exists and contains no credentials.
    const rawInit = handle.agent.session.snapshotEvents().filter((e) => e.type === CLAUDE_RAW_RECORD_TYPE)
    assert.ok(rawInit.some((e) => e.data.type === 'system.init'))
    assert.equal(JSON.stringify(handle.agent.session.snapshotEvents()).includes('sk-ant'), false)

    // Turn 2 resumes the same native session; turn 1 still has exactly one assistant message.
    const beforeAssistant = eventsOf(handle.agent, 'assistant/message').length
    handle.agent.followup(host.userMessage('C03_TEXT second turn'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    const second = sdk.calls[1]
    assert.equal(second.options.resume, call.options.sessionId)
    assert.equal(second.options.sessionId, undefined, 'later turns resume instead of passing sessionId')
    assert.equal(extractPromptText(second.prompts[0]), 'C03_TEXT second turn')
    assert.equal(eventsOf(handle.agent, 'curl/end').length, 0)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 2)
    assert.equal(eventsOf(handle.agent, 'turn/start').length, 2)
    assert.equal(eventsOf(handle.agent, 'assistant/message').length, beforeAssistant + 1)
    assert.equal(eventsOf(handle.agent, 'assistant/message')[0].data.message.content[0].text, 'CLAUDE_FAKE_OK')
    assert.equal(handle.runtime.snapshot().turnCounter, 2)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('C03 steer/inject: current-turn pushable SDKUserMessage stream, priorities, receipts and idle behavior', async () => {
  const gate = Promise.withResolvers()
  const { host, dock, sdk } = await setupHost({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      call.streamText('SLOW_', { deltas: ['SLOW_'] })
      await gate.promise
      call.streamText('DONE', { deltas: ['DONE'], index: 1 })
      call.pushAssistant('SLOW_DONE')
      call.pushResult({ result: 'SLOW_DONE' })
      call.end()
    },
  })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-steer')
    handle.agent.followup(host.userMessage('C03 slow turn'))
    assert.ok(await waitFor(() => sdk.calls.length === 1 && handle.agent.status === 'running'))
    assert.equal(extractPromptText(sdk.calls[0].prompts[0]), 'C03 slow turn')
    handle.agent.steer(host.userMessage('mid-turn steer'))
    assert.ok(await waitFor(() => sdk.calls[0].prompts.length === 2))
    handle.agent.inject(host.userMessage('mid-turn inject'))
    assert.ok(await waitFor(() => sdk.calls[0].prompts.length === 3))
    const [, steerMsg, injectMsg] = sdk.calls[0].prompts
    assert.equal(extractPromptText(steerMsg), 'mid-turn steer')
    assert.equal(extractPromptText(injectMsg), 'mid-turn inject')
    assert.equal(steerMsg.priority, 'now', 'steer pushes with priority now into the active query')
    assert.equal(injectMsg.priority, 'later', 'inject pushes with priority later into the active query')
    assert.deepEqual(steerMsg.origin, { kind: 'human' })
    assert.deepEqual(injectMsg.origin, { kind: 'human' })
    const steeredEvents = handle.runtime.ctx.adapter.canonicalEvents.filter((e) => e.type === 'input.steered')
    assert.equal(steeredEvents.length, 2)
    assert.deepEqual(steeredEvents.map((e) => e.payload.mode), ['steer', 'inject'])
    assert.deepEqual(steeredEvents.map((e) => e.payload.priority), ['now', 'later'])
    assert.deepEqual(steeredEvents.map((e) => e.payload.steerSeq), [1, 2])
    assert.ok(steeredEvents.every((e) => e.payload.turnId === '1' && e.payload.status === 'acknowledged' && typeof e.payload.requestId === 'string'))
    const controlSteer = handle.agent.session.snapshotEvents()
      .filter((e) => e.type === 'plugin:agent-driver/control' && e.data?.canonical === 'input.steered')
    assert.equal(controlSteer.length, 2)
    const interactionSnapshot = handle.runtime.snapshot()
    assert.equal(interactionSnapshot.steerSeq, 2)
    assert.deepEqual(interactionSnapshot.interactions.map((i) => i.status), ['delivered', 'delivered'])
    // 1.4 O3: maintenance is implemented by the facade; it refuses only when
    // the agent is not truly idle (a turn is active here).
    assert.throws(() => handle.agent.runMaintenance(async () => {}), (error) => error?.code === 'AGENT_BUSY')
    // P2: model selection is recorded synchronously; it must not disturb the running turn.
    assert.doesNotThrow(() => handle.agent.model.select({ provider: 'm1-ping', model: 'ping' }))
    gate.resolve()
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].prompts.length, 3, 'steer/inject reached the same active query only')
    assert.equal(extractPromptText(sdk.calls[0].prompts[0]), 'C03 slow turn')
    assert.equal(assistantText(handle.agent), 'SLOW_DONE')
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end')[0].data.reason, { kind: 'completed' })

    // After the turn ends the old prompt stream is closed: a direct runtime steer
    // must reject and must not reach the next turn's query.
    await assert.rejects(
      () => handle.runtime.steer({ message: host.userMessage('late steer') }),
      (error) => error?.code === 'DRIVER_CAPABILITY_UNSUPPORTED',
    )
    // Steer while idle degenerates to a normal followup in the Facade.
    handle.agent.steer(host.userMessage('idle steer becomes followup'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    assert.equal(extractPromptText(sdk.calls[1].prompts[0]), 'idle steer becomes followup')
    assert.equal(sdk.calls[1].prompts.length, 1, 'late steer did not leak into the next turn')
  } finally {
    gate.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

/* ------------------------------------------------------------------ */
/* C04: SDK errors / exit without completed                           */
/* ------------------------------------------------------------------ */

dshTest('C04 SDK result error: failed turn, agent/error once, no completed, returns to idle, recovers on next turn', async () => {
  const { host, dock, sdk } = await setupHost({
    onCall: async (call) => {
      await call.firstPrompt.promise
      call.pushInit()
      if (call.promptText.includes('C04_FAIL')) {
        call.pushErrorResult({ errors: ['C04_RESULT_FAILURE sk-ant-secret-should-not-leak'] })
        call.end()
        return
      }
      call.streamText('C04_RECOVERED')
      call.pushAssistant('C04_RECOVERED')
      call.pushResult({ result: 'C04_RECOVERED' })
      call.end()
    },
  })
  let handle
  try {
    handle = await createClaudeSession(host, dock, 'sess-claude-c04-result')
    handle.agent.followup(host.userMessage('C04_FAIL force result error'))
    await handle.agent.whenIdle()
    assert.equal(handle.agent.status, 'idle')
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'error')
    assert.ok(String(ends[0].data.reason.error?.message ?? '').includes('C04_RESULT_FAILURE'))
    assert.equal(ends.some((e) => e.data.reason.kind === 'completed'), false)
    const agentErrors = host.agentErrors.filter((e) => String(e.message).includes('C04_RESULT_FAILURE'))
    assert.equal(agentErrors.length, 1, 'projection reports the SDK error once; Facade must not duplicate it')
    assert.equal(eventsOf(handle.agent, 'assistant/message').length, 0)
    assert.equal(eventsOf(handle.agent, 'step/end').length, 1)
    const adapter = handle.runtime.ctx.adapter
    assert.equal(adapter.canonicalEvents.filter((e) => e.type === 'agent.error').length, 1)
    assert.equal(adapter.canonicalEvents.filter((e) => e.type === 'turn.completed').length, 1)
    assert.equal(JSON.stringify(handle.agent.session.snapshotEvents()).includes('sk-ant-secret-should-not-leak'), false, 'SDK error text must be redacted')

    // Same DSH session can run another turn after the failed one.
    handle.agent.followup(host.userMessage('C04_OK try again'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    assert.equal(assistantText(handle.agent), 'C04_RECOVERED')
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 2)
    assert.deepEqual(eventsOf(handle.agent, 'turn/end')[1].data.reason, { kind: 'completed' })
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('C04 SDK iterator throw / stream ends without result / query() throw: failed, idle, no completed', async () => {
  const cases = [
    {
      id: 'throw',
      fake: {
        onCall: async (call) => {
          await call.firstPrompt.promise
          call.pushInit()
          call.fail(new Error('C04_TRANSPORT_BOOM'))
        },
      },
      expect: (host) => host.agentErrors.some((e) => String(e.message).includes('C04_TRANSPORT_BOOM')),
    },
    {
      id: 'no-result',
      fake: {
        onCall: async (call) => {
          await call.firstPrompt.promise
          call.pushInit()
          call.end()
        },
      },
      expect: (host) => host.agentErrors.some((e) => String(e.message).includes('ended without a result')),
    },
  ]
  for (const item of cases) {
    const { host, dock } = await setupHost(item.fake)
    let handle
    try {
      handle = await createClaudeSession(host, dock, 'sess-claude-c04-' + item.id)
      handle.agent.followup(host.userMessage('C04_' + item.id))
      await handle.agent.whenIdle()
      assert.equal(handle.agent.status, 'idle', item.id + ' must return to idle')
      const ends = eventsOf(handle.agent, 'turn/end')
      assert.equal(ends.length, 1, item.id + ' emits exactly one turn/end')
      assert.equal(ends[0].data.reason.kind, 'error')
      assert.equal(eventsOf(handle.agent, 'turn/end').some((e) => e.data.reason.kind === 'completed'), false)
      assert.equal(item.expect(host), true, item.id + ' error is reported')
      assert.equal(handle.runtime.snapshot().activeTurnId, null)
      assert.equal(handle.runtime.snapshot().queryActive, false)
    } finally {
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }

  // query() throws synchronously inside the SDK: start failure, no turn completed.
  const host = await createTestHost()
  await installClaudeTestModelServices(host)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4claude-c04q-'))
  let handle
  try {
    const mounted = await host.mountPlugin({
      claude: { sdk: { query() { throw new Error('C04_QUERY_START_BOOM') } } },
      management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
    })
    assert.equal(mounted.error, undefined)
    const dock = host.ctx.get('agentRuntimeDock')
    handle = await createClaudeSession(host, dock, 'sess-claude-c04-query')
    handle.agent.followup(host.userMessage('C04_QUERY_START_BOOM'))
    await handle.agent.whenIdle()
    assert.equal(handle.agent.status, 'idle')
    assert.ok(host.agentErrors.some((e) => String(e.message).includes('C04_QUERY_START_BOOM')))
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'error')
    assert.equal(handle.runtime.snapshot().queryActive, false)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ */
/* C11: multi-session isolation                                       */
/* ------------------------------------------------------------------ */

dshTest('C11 multi-session isolation: two Claude sessions stay separate; disposing A leaves B working', async () => {
  const { host, dock, sdk, driver } = await setupHost({
    reply: (prompt) => 'REPLY:' + prompt,
  })
  let a
  let b
  try {
    a = await createClaudeSession(host, dock, 'sess-claude-iso-a')
    b = await createClaudeSession(host, dock, 'sess-claude-iso-b')
    assert.notEqual(a.link.nativeSessionId, b.link.nativeSessionId)
    assert.equal(driver.inspect().activeSessions, 2)

    a.agent.followup(host.userMessage('ISO_A one'))
    b.agent.followup(host.userMessage('ISO_B one'))
    await Promise.all([a.agent.whenIdle(), b.agent.whenIdle()])

    assert.equal(sdk.calls.length, 2)
    const callA = sdk.calls.find((call) => extractPromptText(call.prompts[0]) === 'ISO_A one')
    const callB = sdk.calls.find((call) => extractPromptText(call.prompts[0]) === 'ISO_B one')
    assert.ok(callA && callB)
    assert.equal(callA.options.sessionId, a.link.nativeSessionId)
    assert.equal(callB.options.sessionId, b.link.nativeSessionId)
    assert.notEqual(callA.options.sessionId, callB.options.sessionId)
    assert.equal(assistantText(a.agent), 'REPLY:ISO_A one')
    assert.equal(assistantText(b.agent), 'REPLY:ISO_B one')
    assert.equal(eventsOf(a.agent, 'turn/end').length, 1)
    assert.equal(eventsOf(b.agent, 'turn/end').length, 1)
    assert.equal(eventsOf(a.agent, 'assistant/message').length, 1)
    assert.equal(eventsOf(b.agent, 'assistant/message').length, 1)
    for (const envelope of a.runtime.ctx.adapter.canonicalEvents) assert.equal(envelope.sessionId, 'sess-claude-iso-a')
    for (const envelope of b.runtime.ctx.adapter.canonicalEvents) assert.equal(envelope.sessionId, 'sess-claude-iso-b')

    await a.dispose()
    assert.equal(host.ctx.agents.get('sess-claude-iso-a'), undefined)
    assert.equal(host.ctx.agents.get('sess-claude-iso-b'), b.agent)
    assert.equal(driver.inspect().activeSessions, 1)
    assert.equal(b.agent.status, 'idle')

    b.agent.followup(host.userMessage('ISO_B two'))
    await b.agent.whenIdle()
    assert.equal(sdk.calls.length, 3)
    const callB2 = sdk.calls[2]
    assert.equal(callB2.options.resume, b.link.nativeSessionId)
    assert.equal(eventsOf(b.agent, 'turn/end').length, 2)
    assert.deepEqual(eventsOf(b.agent, 'turn/end')[1].data.reason, { kind: 'completed' })
    a = undefined
  } finally {
    await a?.dispose?.().catch(() => {})
    await b?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
