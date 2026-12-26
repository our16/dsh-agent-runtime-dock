import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'

if (hasDshPackages()) registerDshResolver()

const { createTestHost } = await import('../../test-support/l1-host.mjs')
const { createFakeClaudeSdk, installClaudeTestModelServices } = await import('../../test-support/claude.mjs')
const { MODEL_BINDING_RECORD_TYPE } = await import('../../src/management/model-binding.mjs')
const { sessionLinkFromEvents } = await import('../../src/link.mjs')

const available = hasDshPackages()
const dshTest = (name, fn) => test(name, { skip: available ? false : 'DSH packages not available' }, fn)

async function setupHost() {
  const host = await createTestHost()
  const modelState = await installClaudeTestModelServices(host)
  const sdk = createFakeClaudeSdk()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m4-l23-'))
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

function eventsOf(agent, type) {
  return agent.session.snapshotEvents().filter((event) => event.type === type)
}

dshTest('L2.3 resume: cross-process restore uses persisted link/binding, resumes native SDK session and preserves history', async () => {
  const { host, sdk, dock, manager } = await setupHost()
  let handle
  let resumed
  try {
    handle = await createSession(host, dock, 'sess-l23-resume')
    const originalAgent = handle.agent
    handle.agent.followup(host.userMessage('L2.3 first turn'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 1)
    assert.equal(sdk.calls[0].options.resume, undefined)
    const nativeSessionId = handle.link.nativeSessionId
    assert.match(nativeSessionId, /^[0-9a-f-]{36}$/)
    assert.equal(eventsOf(handle.agent, 'assistant/message').length, 1)
    assert.equal(eventsOf(handle.agent, 'turn/end').length, 1)

    await handle.dispose()
    handle = undefined
    assert.equal(host.ctx.agents.get('sess-l23-resume'), undefined)
    assert.equal(dock.getDriver('claude').inspect().activeSessions, 0)

    resumed = await dock.resume(host.ctx, { resumeSessionId: 'sess-l23-resume' })
    assert.notEqual(resumed.agent, originalAgent)
    assert.equal(resumed.link.nativeSessionId, nativeSessionId)
    assert.equal(resumed.link.driverId, 'claude')
    assert.equal(resumed.link.extra.modelBinding.modelId, 'ping')
    assert.equal(dock.getDriver('claude').inspect().activeSessions, 1)
    assert.equal((await manager.getModelBinding('sess-l23-resume')).version, 1)
    assert.equal((await manager.getModelBinding('sess-l23-resume')).model.modelId, 'ping')
    // Restored DSH Session history is intact.
    assert.equal(eventsOf(resumed.agent, 'assistant/message').length, 1)
    assert.equal(eventsOf(resumed.agent, 'turn/end').length, 1)
    assert.deepEqual(resumed.agent.model.current(), { provider: 'm1-ping', model: 'ping' })

    resumed.agent.followup(host.userMessage('L2.3 second turn after resume'))
    await resumed.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.resume, nativeSessionId)
    assert.equal(sdk.calls[1].options.sessionId, undefined, 'resumed first turn must use resume, not establish a new session')
    assert.equal(sdk.calls[1].options.model, 'ping')
    assert.equal(sdk.calls[1].options.env.ANTHROPIC_BASE_URL, 'https://api.deepseek.com/anthropic')
    assert.equal(eventsOf(resumed.agent, 'assistant/message').length, 2)
    assert.equal(eventsOf(resumed.agent, 'turn/end').length, 2)
    assert.deepEqual(eventsOf(resumed.agent, 'turn/start').map((event) => event.data.turn), [1, 2], 'resumed turn numbering must continue instead of restarting at 1')
    assert.deepEqual(eventsOf(resumed.agent, 'step/start').map((event) => event.data.turn), [1, 2])
    const records = resumed.agent.session.snapshotEvents().filter((event) => event.type === MODEL_BINDING_RECORD_TYPE)
    assert.equal(records.at(-1).data.version, 1)
    assert.equal(records.at(-1).data.model.modelId, 'ping')
  } finally {
    await resumed?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.3 resume: persisted switched model binding is preserved across restore', async () => {
  const { host, sdk, dock, manager } = await setupHost()
  let handle
  try {
    handle = await createSession(host, dock, 'sess-l23-binding', 'ping')
    handle.agent.model.select({ provider: 'm1-ping', model: 'resumed-model', reasoningEffort: 'high' })
    handle.agent.followup(host.userMessage('L2.3 switch then dispose'))
    await handle.agent.whenIdle()
    const nativeSessionId = handle.link.nativeSessionId
    assert.equal(sdk.calls[0].options.model, 'resumed-model')
    assert.equal((await manager.getModelBinding('sess-l23-binding')).model.modelId, 'resumed-model')
    await handle.dispose()
    handle = undefined

    handle = await dock.resume(host.ctx, { resumeSessionId: 'sess-l23-binding' })
    assert.equal(handle.link.extra.modelBinding.modelId, 'resumed-model')
    assert.equal(handle.link.extra.modelBinding.reasoningEffort, 'high')
    assert.deepEqual(handle.agent.model.current(), { provider: 'm1-ping', model: 'resumed-model', reasoningEffort: 'high' })
    handle.agent.followup(host.userMessage('L2.3 continue bound model'))
    await handle.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.model, 'resumed-model')
    assert.equal(sdk.calls[1].options.effort, 'high')
    assert.equal(sdk.calls[1].options.resume, nativeSessionId)
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.3 resume: missing or invalid persisted binding fails explicitly without starting a query or replacing the link', async () => {
  const { host, sdk, dock, manager } = await setupHost()
  let handle
  try {
    handle = await createSession(host, dock, 'sess-l23-nobind')
    const originalBinding = await manager.getModelBinding('sess-l23-nobind')
    await handle.dispose()
    handle = undefined

    const originalGet = manager.getModelBinding.bind(manager)
    manager.getModelBinding = async () => undefined
    await assert.rejects(
      () => dock.resume(host.ctx, { resumeSessionId: 'sess-l23-nobind' }),
      (error) => error?.code === 'DRIVER_RESUME_FAILED' && /no persisted Claude model binding/i.test(error.message),
    )
    assert.equal(host.ctx.agents.get('sess-l23-nobind'), undefined)
    assert.equal(dock.getDriver('claude').inspect().activeSessions, 0)
    assert.equal(sdk.calls.length, 0)

    manager.getModelBinding = async () => ({ ...originalBinding, version: 999 })
    await assert.rejects(
      () => dock.resume(host.ctx, { resumeSessionId: 'sess-l23-nobind' }),
      (error) => error?.code === 'DRIVER_RESUME_FAILED' && /unsupported persisted Claude model binding version/i.test(error.message),
    )
    assert.equal(host.ctx.agents.get('sess-l23-nobind'), undefined)
    assert.equal(dock.getDriver('claude').inspect().activeSessions, 0)
    manager.getModelBinding = originalGet
  } finally {
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})

dshTest('L2.3 createFromData restore: restores Claude session from persisted SessionData and resumes on next turn', async () => {
  const { host, sdk, dock } = await setupHost()
  let handle
  let restored
  try {
    handle = await createSession(host, dock, 'sess-l23-data')
    const originalAgent = handle.agent
    handle.agent.followup(host.userMessage('L2.3 before data restore'))
    await handle.agent.whenIdle()
    const nativeSessionId = handle.link.nativeSessionId
    await handle.dispose()
    handle = undefined

    const data = await host.ctx.sessionData.open('sess-l23-data', { mode: 'write' })
    assert.ok(sessionLinkFromEvents(data.snapshotEvents()))
    restored = await dock.createFromData(host.ctx, data, { mode: 'restore' })
    assert.notEqual(restored.agent, originalAgent)
    assert.equal(restored.link.nativeSessionId, nativeSessionId)
    assert.equal(restored.link.driverId, 'claude')
    restored.agent.followup(host.userMessage('L2.3 after data restore'))
    await restored.agent.whenIdle()
    assert.equal(sdk.calls.length, 2)
    assert.equal(sdk.calls[1].options.resume, nativeSessionId)
    assert.equal(eventsOf(restored.agent, 'assistant/message').length, 2)
  } finally {
    await restored?.dispose?.().catch(() => {})
    await handle?.dispose?.().catch(() => {})
    await host.dispose()
  }
})
