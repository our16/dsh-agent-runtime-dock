import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { AgentRuntimeDock, createAgentRuntimeDock } from '../src/dock.mjs'
import { createMemoryLinkStore, SESSION_LINK_RECORD_TYPE, buildDriverLink } from '../src/link.mjs'
import {
  DriverInvalidError,
  DriverLinkMismatchError,
  DriverMissingError,
  DriverSwitchForbiddenError,
  DriverUnknownError,
} from '../src/errors.mjs'
import { makeCapabilities, makeDriver } from '../test-support/fixtures.mjs'

function makeFakeHandle(sessionId, { cwd = 'C:/work', driverId } = {}) {
  const events = []
  const agent = {
    id: sessionId,
    session: {
      id: sessionId,
      header: { id: sessionId, cwd, version: 4 },
      snapshotEvents: () => events,
    },
  }
  const state = { disposed: 0 }
  const runtime = {
    send: async () => {},
    interrupt: async () => {},
    dispose: async () => {
      state.disposed += 1
    },
  }
  const handle = {
    agent,
    runtime,
    link: { runtimeKind: `fake-${driverId}`, nativeSessionId: sessionId, nativeCwd: cwd },
    async dispose() {
      state.disposed += 1
    },
  }
  return { handle, state }
}

function makeFakeDriver(id, behavior = {}) {
  const calls = {
    createAgent: [],
    resume: [],
    createFromData: [],
    dispose: 0,
  }
  const handles = []
  const driver = makeDriver({
    id,
    displayName: `Fake ${id}`,
    capabilities: makeCapabilities(),
    methods: {
      async createAgent(ownerCtx, options) {
        calls.createAgent.push({ ownerCtx, options })
        if (behavior.createError) throw behavior.createError
        const created = makeFakeHandle(options.sessionId, { driverId: id, cwd: options.meta?.cwd })
        handles.push(created)
        if (behavior.supplyLink === false) delete created.handle.link
        return created.handle
      },
      async resume(ownerCtx, options, context) {
        calls.resume.push({ ownerCtx, options, context })
        if (behavior.resumeError) throw behavior.resumeError
        const created = makeFakeHandle(options.resumeSessionId, { driverId: id })
        handles.push(created)
        return created.handle
      },
      async createFromData(ownerCtx, data, options, context) {
        calls.createFromData.push({ ownerCtx, data, options, context })
        if (behavior.createFromDataError) throw behavior.createFromDataError
        const created = makeFakeHandle(data.header.id, { driverId: id, cwd: data.header.cwd })
        handles.push(created)
        return created.handle
      },
      async dispose() {
        calls.dispose += 1
      },
    },
  })
  return { driver, calls, handles }
}

function makeData(id, events = []) {
  const state = { closed: 0 }
  const data = {
    header: { id, cwd: 'C:/work', version: 4 },
    snapshotEvents: () => events,
    async close() {
      state.closed += 1
    },
  }
  return { data, state }
}

function makePreviousLink(sessionId, driverId) {
  return buildDriverLink({
    driverId,
    sessionId,
    bindingMode: 'created',
    driverLink: { runtimeKind: `fake-${driverId}`, nativeSessionId: sessionId },
    now: 10,
  })
}

test('case-01: Dock routes createAgent to the configured default and persists a link', async () => {
  const linkStore = createMemoryLinkStore()
  const dock = createAgentRuntimeDock({ defaultDriver: 'alpha', linkStore })
  const alpha = makeFakeDriver('alpha')
  const beta = makeFakeDriver('beta')
  dock.registerDriver(alpha.driver)
  dock.registerDriver(beta.driver)

  assert.equal(dock.factoryAttached, false)
  const handle = await dock.createAgent({}, { sessionId: 's-1', meta: { cwd: 'C:/work' }, agentOptions: { provider: 'p', model: 'm' } })
  assert.equal(alpha.calls.createAgent.length, 1)
  assert.equal(beta.calls.createAgent.length, 0)
  assert.equal(handle.driverId, 'alpha')
  assert.equal(handle.agent.id, 's-1')
  assert.equal(handle.link.driverId, 'alpha')
  assert.equal(handle.link.bindingMode, 'created')
  assert.equal(handle.link.nativeSessionId, 's-1')
  assert.equal(typeof handle.runtime.send, 'function')
  assert.equal(dock.getBinding('s-1'), 'alpha')
  assert.equal(dock.factoryAttached, false)

  const persisted = await linkStore.read('s-1')
  assert.equal(persisted.driverId, 'alpha')
  await handle.dispose()
  assert.equal(alpha.handles[0].state.disposed, 1)
  await handle.dispose()
  assert.equal(alpha.handles[0].state.disposed, 1, 'wrapped handle dispose is idempotent')
})

test('case-02: per-session selection overrides the default; unknown/missing drivers fail clearly', async () => {
  const dock = createAgentRuntimeDock({ defaultDriver: 'alpha' })
  const alpha = makeFakeDriver('alpha')
  const beta = makeFakeDriver('beta')
  dock.registerDriver(alpha.driver)
  assert.equal(dock.getSelectedDriver('s-1'), undefined)

  // Driver not yet registered: selection validates against the registry.
  assert.throws(() => dock.selectDriver('s-2', 'missing'), DriverUnknownError)

  dock.registerDriver(beta.driver)
  dock.selectDriver('s-1', 'beta')
  assert.equal(dock.getSelectedDriver('s-1'), 'beta')
  const handle = await dock.createAgent({}, { sessionId: 's-1' })
  assert.equal(handle.driverId, 'beta')
  assert.equal(alpha.calls.createAgent.length, 0)

  // A bound session cannot switch drivers.
  assert.throws(() => dock.selectDriver('s-1', 'alpha'), DriverSwitchForbiddenError)
  assert.throws(() => dock.clearDriverSelection('s-1'), DriverSwitchForbiddenError)
  // Even if a stale selection reaches the factory, the binding check refuses it.
  dock.sessionDrivers.set('s-1', 'alpha')
  await assert.rejects(() => dock.createAgent({}, { sessionId: 's-1' }), DriverSwitchForbiddenError)
  dock.sessionDrivers.set('s-1', 'beta')
  assert.equal(dock.getSelectedDriver('s-1'), 'beta')

  // A fresh Dock with no default and no selection reports DRIVER_MISSING.
  const bare = createAgentRuntimeDock()
  bare.registerDriver(alpha.driver)
  await assert.rejects(() => bare.createAgent({}, { sessionId: 's-9' }), DriverMissingError)

  // A configured default that is not registered resolves lazily to DRIVER_UNKNOWN.
  const lazy = createAgentRuntimeDock({ defaultDriver: 'later' })
  await assert.rejects(() => lazy.createAgent({}, { sessionId: 's-10' }), DriverUnknownError)
})

test('case-03: create/resume/createFromData handle failures and link-store failures are isolated', async () => {
  const boom = new Error('driver create boom')
  const failing = makeFakeDriver('failing', { createError: boom })
  const dock = createAgentRuntimeDock({ defaultDriver: 'failing' })
  dock.registerDriver(failing.driver)
  await assert.rejects(() => dock.createAgent({}, { sessionId: 's-err' }), (error) => error === boom)
  assert.equal(dock.getBinding('s-err'), undefined)
  assert.equal(await dock.linkStore.read('s-err'), undefined)

  // Invalid handle shape is rejected and labeled DRIVER_INVALID, and a
  // handle that still exposes dispose() is cleaned up.
  let badDisposed = 0
  const bad = makeDriver({ id: 'bad-handle', methods: { createAgent: async () => ({ agent: {}, dispose: async () => { badDisposed += 1 } }) } })
  const dock2 = createAgentRuntimeDock({ defaultDriver: 'bad-handle' })
  dock2.registerDriver(bad)
  await assert.rejects(() => dock2.createAgent({}, { sessionId: 's-bad' }), DriverInvalidError)
  assert.equal(badDisposed, 1)
  let badResumeDisposed = 0
  const badResumeStore = createMemoryLinkStore()
  const badResume = makeDriver({ id: 'bad-resume', methods: { resume: async () => ({ agent: {}, dispose: async () => { badResumeDisposed += 1 } }) } })
  const dockBadResume = createAgentRuntimeDock({ defaultDriver: 'bad-resume', linkStore: badResumeStore })
  dockBadResume.registerDriver(badResume)
  await badResumeStore.write({}, makePreviousLink('s-bad-resume', 'bad-resume'))
  await assert.rejects(() => dockBadResume.resume({}, { resumeSessionId: 's-bad-resume' }), DriverInvalidError)
  assert.equal(badResumeDisposed, 1)

  // A link-store write failure disposes the driver handle and does not bind.
  const alpha = makeFakeDriver('alpha')
  let failWrite = false
  const linkStore = {
    async read() { return undefined },
    async write() {
      if (failWrite) throw new Error('disk full')
    },
  }
  const dock3 = createAgentRuntimeDock({ defaultDriver: 'alpha', linkStore })
  dock3.registerDriver(alpha.driver)
  failWrite = true
  await assert.rejects(() => dock3.createAgent({}, { sessionId: 's-write-fail' }), DriverLinkMismatchError)
  assert.equal(alpha.handles[0].state.disposed, 1)
  assert.equal(dock3.getBinding('s-write-fail'), undefined)
})

test('case-04: resume routes by persisted link, ignores a different default, and refuses explicit switches', async () => {
  const linkStore = createMemoryLinkStore()
  const dock = createAgentRuntimeDock({ defaultDriver: 'alpha', linkStore })
  const alpha = makeFakeDriver('alpha')
  const beta = makeFakeDriver('beta')
  dock.registerDriver(alpha.driver)
  dock.registerDriver(beta.driver)

  await linkStore.write({}, makePreviousLink('s-bound', 'beta'))
  // Default is alpha, persisted link says beta: resume must use beta.
  dock.setDefaultDriver('alpha')
  const resumed = await dock.resume({}, { resumeSessionId: 's-bound' })
  assert.equal(beta.calls.resume.length, 1)
  assert.equal(alpha.calls.resume.length, 0)
  assert.equal(beta.calls.resume[0].context.driverId, 'beta')
  assert.equal(beta.calls.resume[0].context.link.driverId, 'beta')
  assert.equal(resumed.driverId, 'beta')
  assert.equal(resumed.link.bindingMode, 'resumed')
  assert.equal(resumed.link.createdAt, 10)
  assert.ok(resumed.link.lastUsedAt >= 10)
  assert.equal(dock.getBinding('s-bound'), 'beta')

  // Explicit selection conflicting with the link is refused before resume runs.
  linkStore._ = null
  const dock2 = createAgentRuntimeDock({ defaultDriver: 'alpha', linkStore })
  dock2.registerDriver(alpha.driver)
  dock2.registerDriver(beta.driver)
  dock2.selectDriver('s-bound2', 'alpha')
  await linkStore.write({}, makePreviousLink('s-bound2', 'beta'))
  const countBefore = alpha.calls.resume.length + beta.calls.resume.length
  await assert.rejects(() => dock2.resume({}, { resumeSessionId: 's-bound2' }), DriverSwitchForbiddenError)
  assert.equal(alpha.calls.resume.length + beta.calls.resume.length, countBefore)

  // A link naming an unregistered driver fails with DRIVER_UNKNOWN and keeps the link.
  await linkStore.write({}, makePreviousLink('s-orphan', 'claude'))
  await assert.rejects(() => dock.resume({}, { resumeSessionId: 's-orphan' }), DriverUnknownError)
  assert.equal((await linkStore.read('s-orphan')).driverId, 'claude')

  // Unknown session with no link falls back to the default; resume failure leaves no link.
  const failing = makeFakeDriver('alpha', { resumeError: new Error('native missing') })
  const dock3 = createAgentRuntimeDock({ defaultDriver: 'alpha', linkStore })
  dock3.registerDriver(failing.driver)
  await assert.rejects(() => dock3.resume({}, { resumeSessionId: 's-unlinked-fail' }), /native missing/)
  assert.equal(await linkStore.read('s-unlinked-fail'), undefined)
  assert.equal(dock3.getBinding('s-unlinked-fail'), undefined)
})

test('case-05: createFromData routes create/restore, closes data on routing errors, and persists links', async () => {
  const linkStore = createMemoryLinkStore()
  const dock = createAgentRuntimeDock({ defaultDriver: 'alpha', linkStore })
  const alpha = makeFakeDriver('alpha')
  const beta = makeFakeDriver('beta')
  dock.registerDriver(alpha.driver)
  dock.registerDriver(beta.driver)

  const createData = makeData('s-create')
  const h1 = await dock.createFromData({}, createData.data, { mode: 'create', agentOptions: { provider: 'p', model: 'm' } })
  assert.equal(alpha.calls.createFromData.length, 1)
  assert.equal(alpha.calls.createFromData[0].context.driverId, 'alpha')
  assert.equal(h1.link.bindingMode, 'created')
  assert.equal(createData.state.closed, 0, 'the driver/factory owns data after handover')

  // Restore mode reads the persisted link from the data snapshot and routes to beta.
  const previous = makePreviousLink('s-restore', 'beta')
  const restoreEvents = [{ type: SESSION_LINK_RECORD_TYPE, ignorable: true, data: previous }]
  const restoreData = makeData('s-restore', restoreEvents)
  const h2 = await dock.createFromData({}, restoreData.data, { mode: 'restore' })
  assert.equal(beta.calls.createFromData.length, 1)
  assert.equal(beta.calls.createFromData[0].context.driverId, 'beta')
  assert.equal(beta.calls.createFromData[0].context.link.driverId, 'beta')
  assert.equal(h2.link.bindingMode, 'resumed')
  assert.equal(h2.link.createdAt, 10)

  // Restore on an explicitly conflicting selection is refused and data is closed.
  const conflictData = makeData('s-conflict', [{ type: SESSION_LINK_RECORD_TYPE, ignorable: true, data: makePreviousLink('s-conflict', 'beta') }])
  dock.selectDriver('s-conflict', 'alpha')
  await assert.rejects(() => dock.createFromData({}, conflictData.data, { mode: 'restore' }), DriverSwitchForbiddenError)
  assert.equal(conflictData.state.closed, 1)

  // No default and no selection: data is closed and DRIVER_MISSING is raised.
  const bare = createAgentRuntimeDock()
  bare.registerDriver(alpha.driver)
  const missingData = makeData('s-missing')
  await assert.rejects(() => bare.createFromData({}, missingData.data, { mode: 'create' }), DriverMissingError)
  assert.equal(missingData.state.closed, 1)

  // Invalid mode: data is closed.
  const invalidData = makeData('s-invalid')
  await assert.rejects(() => dock.createFromData({}, invalidData.data, { mode: 'bogus' }), TypeError)
  assert.equal(invalidData.state.closed, 1)

  // A link record inside restore data naming an unknown driver fails and closes data.
  const orphanData = makeData('s-orphan-data', [{ type: SESSION_LINK_RECORD_TYPE, ignorable: true, data: makePreviousLink('s-orphan-data', 'ghost') }])
  await assert.rejects(() => dock.createFromData({}, orphanData.data, { mode: 'restore' }), DriverUnknownError)
  assert.equal(orphanData.state.closed, 1)
})

test('case-05b: createFromData closes data on driver preflight failure and invalid handles; live handles keep setup/meta', async () => {
  const failing = makeFakeDriver('failing', { createFromDataError: new Error('preflight boom') })
  const dock = createAgentRuntimeDock({ defaultDriver: 'failing' })
  dock.registerDriver(failing.driver)
  const failData = makeData('s-preflight-fail')
  await assert.rejects(() => dock.createFromData({}, failData.data, { mode: 'create' }), /preflight boom/)
  assert.equal(failData.state.closed, 1, 'driver preflight rejection must not leak the Session write handle')

  const invalidDriver = makeDriver({
    id: 'invalid-handle',
    methods: {
      createFromData: async () => ({ agent: {} }),
    },
  })
  const dock2 = createAgentRuntimeDock({ defaultDriver: 'invalid-handle' })
  dock2.registerDriver(invalidDriver)
  const badData = makeData('s-invalid-handle')
  await assert.rejects(() => dock2.createFromData({}, badData.data, { mode: 'create' }), DriverInvalidError)
  assert.equal(badData.state.closed, 1, 'invalid driver handle must not leak the Session write handle')

  const alpha = makeFakeDriver('alpha')
  const dock3 = createAgentRuntimeDock({ defaultDriver: 'alpha' })
  dock3.registerDriver(alpha.driver)
  const setup = () => {}
  const meta = { cwd: 'C:/tracked' }
  const created = await dock3.createAgent({}, { sessionId: 's-track', meta, setup })
  assert.equal(dock3.liveHandles.get('s-track').setup, setup)
  assert.equal(dock3.liveHandles.get('s-track').meta, meta)
  assert.equal(dock3.liveHandles.get('s-track').handle, created)
  await created.dispose()
  assert.equal(dock3.liveHandles.has('s-track'), false)

  const resumed = await dock3.resume({}, { resumeSessionId: 's-track-resume', setup })
  assert.equal(dock3.liveHandles.get('s-track-resume').setup, setup)
  await resumed.dispose()

  const trackedData = makeData('s-track-data')
  const restored = await dock3.createFromData({}, trackedData.data, { mode: 'create', setup })
  assert.equal(dock3.liveHandles.get('s-track-data').setup, setup)
  await restored.dispose()
})

test('case-06: Dock core is driver-agnostic and contains no direct host factory/append bypass', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const dockSource = fs.readFileSync(path.join(here, '..', 'src', 'dock.mjs'), 'utf8')
  const nativeSource = fs.readFileSync(path.join(here, '..', 'src', 'native-driver.mjs'), 'utf8')
  const pluginSource = fs.readFileSync(path.join(here, '..', 'src', 'plugin.mjs'), 'utf8')
  const entrySource = fs.readFileSync(path.join(here, '..', 'src', 'index.mjs'), 'utf8')
  const bootFactorySource = fs.readFileSync(path.join(here, '..', 'src', 'boot-factory.mjs'), 'utf8')

  // Only the boot-factory helper registers the single host factory, and only once.
  assert.equal((bootFactorySource.match(/ctx\.agents\.setFactory\(bootFactory\)/g) ?? []).length, 1)
  assert.equal(pluginSource.includes('setFactory('), false)
  assert.equal(entrySource.includes('setFactory('), false)
  assert.equal(dockSource.includes('setFactory('), false)
  assert.equal(nativeSource.includes('setFactory('), false)
  assert.equal(nativeSource.includes('ctx.agents'), false)
  assert.equal(dockSource.includes("driverId === 'native'"), false)
  assert.equal(dockSource.includes('dsh-native'), false)

  // Drivers never touch the host's session append or llm directly; the native
  // driver only reaches the captured official factory, which is passed in.
  assert.equal(nativeSource.includes('.append('), false)
  assert.equal(nativeSource.includes('ctx.llm'), false)
  assert.equal(nativeSource.includes('ctx.tools'), false)
})
