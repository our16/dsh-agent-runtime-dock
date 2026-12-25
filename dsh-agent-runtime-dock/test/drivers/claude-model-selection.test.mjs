import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()

const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const { MODEL_BINDING_RECORD_TYPE, sessionModelBindingFromEvents } = await import('../../src/management/model-binding.mjs')
const dshTools = await import('@deepseek-ai/dsh-tools')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function setupHost({ fakeOptions = {}, modelOptions = {} } = {}) {
  const host = await createTestHost()
  const modelState = await installClaudeTestModelServices(host, modelOptions)
  const sdk = createFakeClaudeSdk(fakeOptions)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-l22-p2-'))
  const mounted = await host.mountPlugin({
    claude: { sdk },
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  return { host, root, sdk, modelState, dock: host.ctx.get('agentRuntimeDock'), manager: host.ctx.get('agentRuntimeManagement') }
}

async function createSession(host, dock, id, model = 'ping') {
  dock.selectDriver(id, 'claude')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model },
  })
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(15)
  }
  return predicate()
}

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}

dshTest('P2 selection: controller records model/selection synchronously and current follows it', async () => {
  const { host, dock } = await setupHost()
  let handle
  try {
    handle = await createSession(host, dock, 'sess-p2-record')
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'ping' })
    assert.equal(eventsOf(handle.agent, 'model/selection').length, 0)

    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'other-model' })
    assert.equal(eventsOf(handle.agent, 'model/selection').length, 1)
    assert.deepEqual(eventsOf(handle.agent, 'model/selection')[0].data, { provider: 'm1-ping', model: 'other-model' })

    // Selecting the already recorded value is a no-op.
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    assert.equal(eventsOf(handle.agent, 'model/selection').length, 1)

    assert.throws(
      () => handle.agent.model.select({ provider: 'm1-ping' }),
      (error) => error?.code === 'CLAUDE_MODEL_BINDING_FAILED' && error?.details?.causeCode === 'MODEL_SELECTION_INVALID',
    )
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'other-model' })
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('P2 switch: next turn validates and commits switched binding; default changes do not override it', async () => {
  const { host, sdk, dock, manager, modelState } = await setupHost()
  let handle
  try {
    handle = await createSession(host, dock, 'sess-p2-switch')
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })

    handle.agent.followup(host.userMessage('P2 switch turn 1'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.model, 'other-model')

    const binding = await manager.getModelBinding('sess-p2-switch')
    assert.equal(binding.bindingMode, 'switched')
    assert.equal(binding.model.modelId, 'other-model')
    assert.equal(handle.link.extra.modelBinding.modelId, 'other-model')
    assert.equal(handle.runtime.snapshot().modelBinding.modelId, 'other-model')
    const records = handle.agent.session.snapshotEvents().filter((event) => event.type === MODEL_BINDING_RECORD_TYPE)
    assert.equal(records.length, 2, 'created record + switched record')
    assert.equal(sessionModelBindingFromEvents(handle.agent.session.snapshotEvents()).model.modelId, 'other-model')
    const assistants = eventsOf(handle.agent, 'assistant/message')
    assert.equal(assistants.at(-1).data.message.source.model, 'other-model')
    assert.equal(assistants.at(-1).data.message.source.provider, 'm1-ping')

    // Changing DSH's default selection must not rewrite the existing Session binding.
    modelState.selection = { provider: 'm1-ping', model: 'third-model' }
    handle.agent.followup(host.userMessage('P2 switch turn 2'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.model, 'other-model')
    assert.equal((await manager.getModelBinding('sess-p2-switch')).model.modelId, 'other-model')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('P2 active turn: select during a running query applies only to the next turn (no mid-turn switch)', async () => {
  const gate = Promise.withResolvers()
  const { host, sdk, dock } = await setupHost({
    fakeOptions: {
      autoRespond: false,
      onCall: async (call, calls) => {
        await call.firstPrompt.promise
        call.pushInit()
        call.streamText('ACTIVE_TURN')
        call.pushAssistant('ACTIVE_TURN')
        if (calls.length === 1) await gate.promise
        call.pushResult({ result: 'ACTIVE_TURN' })
        call.end()
      },
    },
  })
  let handle
  try {
    handle = await createSession(host, dock, 'sess-p2-active')
    handle.agent.followup(host.userMessage('P2 slow turn'))
    assert.equal(await waitFor(() => sdk.calls.length === 1 && handle.agent.status === 'running'), true)
    handle.agent.model.select({ provider: 'm1-ping', model: 'next-model' })
    assert.equal(handle.agent.status, 'running')
    gate.resolve()
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.model, 'ping')

    handle.agent.followup(host.userMessage('P2 next turn'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.model, 'next-model')
    assert.equal(handle.runtime.snapshot().modelBinding.modelId, 'next-model')
  } finally {
    gate.resolve()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('P2 failed switch: old binding preserved, turn fails before SDK query/Host Tool, then switching back recovers', async () => {
  const { host, sdk, dock, manager } = await setupHost()
  const toolCalls = []
  const unregister = host.ctx.tools.register(dshTools.defineTool({
    name: 'p2_probe',
    description: 'Probe that must not run when model switch preflight fails',
    parameters: { text: { type: 'string' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: String(value?.echo ?? '') }] },
    execute: async (args) => { toolCalls.push(args); return { echo: args.text } },
  }))
  let handle
  try {
    handle = await createSession(host, dock, 'sess-p2-fail')
    // Effort is unsupported in P2 (models.effort remains false), so this
    // selection is recordable but fails at next-turn preflight.
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model', reasoningEffort: 'high' })
    handle.agent.followup(host.userMessage('P2 incompatible switch'))
    await handle.agent.whenIdle()

    assert.equal(toolCalls.length, 0)
    assert.equal(sdk.calls.length, 0)
    const ends = eventsOf(handle.agent, 'turn/end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].data.reason.kind, 'error')
    assert.equal(ends[0].data.reason.error.code, 'CLAUDE_MODEL_BINDING_FAILED')
    assert.match(host.agentErrors.at(-1).message, /not compatible|CHECK_PARAMETERS|reasoning/i)
    assert.equal((await manager.getModelBinding('sess-p2-fail')).model.modelId, 'ping')
    assert.equal(handle.link.extra.modelBinding.modelId, 'ping')
    assert.equal(handle.runtime.snapshot().modelBinding.modelId, 'ping')

    // Selecting a compatible model again recovers the next turn; old history is intact.
    handle.agent.model.select({ provider: 'm1-ping', model: 'ping' })
    handle.agent.followup(host.userMessage('P2 recover'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.model, 'ping')
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 2)
    assert.equal(eventsOf(handle.agent, 'assistant/message').length, 1)
  } finally {
    unregister?.()
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('P2 isolation: selecting/switching Session A never changes Session B; disposing A leaves B intact', async () => {
  const { host, sdk, dock, manager } = await setupHost()
  let a
  let b
  try {
    a = await createSession(host, dock, 'sess-p2-a', 'ping')
    b = await createSession(host, dock, 'sess-p2-b', 'b-model')
    assert.equal((await manager.getModelBinding('sess-p2-a')).model.modelId, 'ping')
    assert.equal((await manager.getModelBinding('sess-p2-b')).model.modelId, 'b-model')

    a.agent.model.select({ provider: 'm1-ping', model: 'a-next' })
    a.agent.followup(host.userMessage('A turn'))
    await a.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.model, 'a-next')
    assert.equal((await manager.getModelBinding('sess-p2-a')).model.modelId, 'a-next')
    assert.equal((await manager.getModelBinding('sess-p2-b')).model.modelId, 'b-model')
    assert.deepEqual(b.agent.model.current(), { provider: 'm1-ping', model: 'b-model' })

    b.agent.followup(host.userMessage('B turn'))
    await b.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.model, 'b-model')
    assert.equal(sdk.calls[1].options.env.ANTHROPIC_BASE_URL !== undefined, true)

    await a.dispose()
    a = undefined
    b.agent.followup(host.userMessage('B after A dispose'))
    await b.agent.whenIdle()
    assert.equal(sdk.calls.length, 3)
    assert.equal(sdk.calls[2].options.model, 'b-model')
  } finally {
    await a?.dispose?.().catch(() => {})
    await b?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('P2 reattach: same-process resume preserves binding and explicit selection', async () => {
  const { host, sdk, dock } = await setupHost()
  let handle
  try {
    handle = await createSession(host, dock, 'sess-p2-resume')
    handle.agent.model.select({ provider: 'm1-ping', model: 'resume-model' })
    handle.agent.followup(host.userMessage('before resume'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls[0].options.model, 'resume-model')

    const resumed = await dock.resume(host.ctx, { resumeSessionId: 'sess-p2-resume' })
    assert.equal(resumed.agent, handle.agent)
    assert.equal(resumed.link.extra.modelBinding.modelId, 'resume-model')
    resumed.agent.followup(host.userMessage('after resume'))
    await resumed.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.model, 'resume-model')
    assert.deepEqual(resumed.agent.model.current(), { provider: 'm1-ping', model: 'resume-model' })
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
