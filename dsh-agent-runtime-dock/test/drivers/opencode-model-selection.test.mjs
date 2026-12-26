import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'
import { createMockLlm, FAKE_SECRET, OPENCODE_EXE, hasOpenCode } from '../../test-support/opencode.mjs'
import { MODEL_BINDING_RECORD_TYPE, sessionModelBindingFromEvents } from '../../src/management/model-binding.mjs'

const available = hasDshPackages() && hasOpenCode()
if (hasDshPackages()) registerDshResolver()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages or OpenCode 2.6.7 not available' }, fn)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}

async function setupHost(mockUrl) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-opencode-model-'))
  const host = await createTestHost()
  host.ctx.llm.registerConfigurableProviders([
    { provider: 'm1-ping', displayName: 'M1 Mock', settingsNs: 'llm-m1-test', settingsPath: [], defaultBaseURL: mockUrl },
  ])
  host.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'm1-ping', model: 'ping' }) })
  host.ctx.provide('settings', { describe: () => [{ ns: 'llm-m1-test', revision: 1, value: { apiKeyEnv: 'M1_DSH_KEY' } }] })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({ configured: ref === 'M1_DSH_KEY', source: 'file', writable: true, masked: '****' }),
    resolve: async (ref) => (ref === 'M1_DSH_KEY' ? { value: FAKE_SECRET, source: 'file' } : undefined),
  })
  const mounted = await host.mountPlugin({
    management: { stateFile: path.join(root, 'runtimes.json'), autoDetectOnStart: false, console: { enabled: false } },
  })
  assert.equal(mounted.error, undefined)
  const manager = host.ctx.get('agentRuntimeManagement')
  manager.updateRuntimeConfig('opencode', { customPath: OPENCODE_EXE, enabled: true })
  const detail = await manager.detectRuntime('opencode')
  assert.equal(detail.version, '2.6.7')
  return { host, manager, dock: host.ctx.get('agentRuntimeDock'), root }
}

async function createSession(host, dock, id, model = 'ping') {
  dock.selectDriver(id, 'opencode')
  return host.ctx.agents.create({
    sessionId: id,
    meta: { cwd: host.root },
    agentOptions: { provider: 'm1-ping', model },
  })
}

dshTest('OpenCode model selection: select records model/selection and switches the next turn model (mocked LLM)', async () => {
  const mock = await createMockLlm()
  const { host, dock, manager } = await setupHost(mock.url)
  let handle
  try {
    handle = await createSession(host, dock, 'sess-oc-model-switch')
    assert.equal(handle.agent.model.current().model, 'ping')
    assert.ok(handle.runtime.snapshot().modelBinding)

    handle.agent.followup(host.userMessage('OPENCODE_MODEL_TURN_1'))
    await handle.agent.whenIdle()
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping'])

    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model' })
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'other-model' })
    assert.equal(eventsOf(handle.agent, 'model/selection').length, 1)
    assert.deepEqual(eventsOf(handle.agent, 'model/selection')[0].data, { provider: 'm1-ping', model: 'other-model' })
    assert.equal(mock.requests.length, 1, 'select must not issue a model request')

    handle.agent.followup(host.userMessage('OPENCODE_MODEL_TURN_2'))
    await handle.agent.whenIdle()
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'other-model'])
    const binding = await manager.getModelBinding('sess-oc-model-switch')
    assert.equal(binding.bindingMode, 'switched')
    assert.equal(binding.model.modelId, 'other-model')
    assert.equal(handle.link.extra.modelBinding.modelId, 'other-model')
    assert.equal(handle.runtime.snapshot().modelBinding.modelId, 'other-model')
    assert.equal(handle.runtime.ctx.projection.model, 'other-model')
    const assistants = eventsOf(handle.agent, 'assistant/message')
    assert.equal(assistants.length, 2)
    assert.equal(assistants.at(-1).data.message.source.model, 'other-model')
    assert.equal(sessionModelBindingFromEvents(handle.agent.session.snapshotEvents()).model.modelId, 'other-model')
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('OpenCode model selection: failed switch is fail-closed, keeps old host/binding, and recovers', async () => {
  const mock = await createMockLlm()
  const { host, dock, manager } = await setupHost(mock.url)
  let handle
  try {
    handle = await createSession(host, dock, 'sess-oc-model-fail')
    handle.agent.followup(host.userMessage('OPENCODE_BEFORE'))
    await handle.agent.whenIdle()
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping'])

    // OpenCode adapter currently rejects reasoningEffort; select must record but fail at next-turn preflight.
    handle.agent.model.select({ provider: 'm1-ping', model: 'other-model', reasoningEffort: 'ultra' })
    handle.agent.followup(host.userMessage('OPENCODE_BAD_SELECT'))
    await handle.agent.whenIdle()
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping'], 'failed switch must not issue a model request')
    const failedEnd = eventsOf(handle.agent, 'turn/end').at(-1)
    assert.equal(failedEnd.data.reason.kind, 'error')
    assert.equal((await manager.getModelBinding('sess-oc-model-fail')).model.modelId, 'ping')
    assert.equal(handle.link.extra.modelBinding.modelId, 'ping')
    assert.equal(handle.runtime.snapshot().modelBinding.modelId, 'ping')
    assert.equal(handle.runtime.ctx.projection.model, 'ping')
    assert.ok(host.agentErrors.some((error) => /incompatible|not compatible|unsupported|reasoning/i.test(error.message)))

    handle.agent.model.select({ provider: 'm1-ping', model: 'ping' })
    handle.agent.followup(host.userMessage('OPENCODE_RECOVER'))
    await handle.agent.whenIdle()
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'ping'])
    assert.equal(eventsOf(handle.agent, 'turn/end').at(-1).data.reason.kind, 'completed')
  } finally {
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('OpenCode model selection survives dispose and cross-process-style restore', async () => {
  const mock = await createMockLlm()
  const { host, dock, manager } = await setupHost(mock.url)
  let handle
  let resumed
  try {
    const sessionId = 'sess-oc-model-restore'
    handle = await createSession(host, dock, sessionId)
    handle.agent.model.select({ provider: 'm1-ping', model: 'restored-model' })
    handle.agent.followup(host.userMessage('OPENCODE_BEFORE_RESTORE'))
    await handle.agent.whenIdle()
    assert.deepEqual(mock.requests.map((request) => request.model), ['restored-model'])
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'restored-model')
    await handle.dispose()
    handle = undefined

    resumed = await dock.resume(host.ctx, { resumeSessionId: sessionId })
    assert.deepEqual(resumed.agent.model.current(), { provider: 'm1-ping', model: 'restored-model' })
    resumed.agent.followup(host.userMessage('OPENCODE_AFTER_RESTORE'))
    await resumed.agent.whenIdle()
    assert.deepEqual(mock.requests.map((request) => request.model), ['restored-model', 'restored-model'])
    assert.equal((await manager.getModelBinding(sessionId)).model.modelId, 'restored-model')
  } finally {
    await resumed?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})

dshTest('OpenCode model selection during an active turn applies only to the next turn; selection is isolated per Session', async () => {
  const mock = await createMockLlm({ script: (prompt) => ({ deltas: [prompt.includes('SLOW') ? 'SLOW_OK' : 'OK'], tools: [], delayMs: prompt.includes('SLOW') ? 800 : 0 }) })
  const { host, dock, manager } = await setupHost(mock.url)
  let a
  let b
  try {
    a = await createSession(host, dock, 'sess-oc-active-a')
    b = await createSession(host, dock, 'sess-oc-active-b', 'b-model')
    a.agent.followup(host.userMessage('OPENCODE_SLOW active A'))
    const deadline = Date.now() + 5000
    while (mock.requests.length === 0 && Date.now() < deadline) await sleep(20)
    assert.equal(mock.requests.length, 1)
    a.agent.model.select({ provider: 'm1-ping', model: 'next-model' })
    await a.agent.whenIdle()
    assert.equal(mock.requests[0].model, 'ping')
    a.agent.followup(host.userMessage('OPENCODE_NEXT'))
    await a.agent.whenIdle()
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'next-model'])
    assert.equal((await manager.getModelBinding('sess-oc-active-a')).model.modelId, 'next-model')
    assert.equal((await manager.getModelBinding('sess-oc-active-b')).model.modelId, 'b-model')
    b.agent.followup(host.userMessage('OPENCODE_B'))
    await b.agent.whenIdle()
    assert.deepEqual(mock.requests.map((request) => request.model), ['ping', 'next-model', 'b-model'])
  } finally {
    await a?.dispose?.().catch(() => {})
    await b?.dispose?.().catch(() => {})
    await mock.close()
    await host.dispose()
  }
})
