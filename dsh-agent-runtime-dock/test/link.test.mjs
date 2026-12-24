import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SESSION_LINK_RECORD_TYPE,
  assertDriverLink,
  buildDriverLink,
  computeConfigFingerprint,
  createMemoryLinkStore,
  sessionLinkFromEvents,
} from '../src/link.mjs'
import { DriverLinkMismatchError } from '../src/errors.mjs'

test('buildDriverLink fills Dock-owned fields and preserves createdAt on resume', () => {
  const created = buildDriverLink({
    driverId: 'native',
    sessionId: 's-1',
    bindingMode: 'created',
    driverLink: { runtimeKind: 'dsh-native', nativeSessionId: 's-1', nativeCwd: 'C:/work' },
    header: { cwd: 'C:/work' },
    agentOptions: { provider: 'p', model: 'm' },
    now: 100,
  })
  assert.equal(created.version, 1)
  assert.equal(created.dshSessionId, 's-1')
  assert.equal(created.driverId, 'native')
  assert.equal(created.runtimeKind, 'dsh-native')
  assert.equal(created.nativeSessionId, 's-1')
  assert.equal(created.nativeCwd, 'C:/work')
  assert.equal(created.bindingMode, 'created')
  assert.match(created.configFingerprint, /^sha256:[0-9a-f]{64}$/)
  assert.equal(created.createdAt, 100)
  assert.equal(created.lastUsedAt, 100)

  const resumed = buildDriverLink({
    driverId: 'native',
    sessionId: 's-1',
    bindingMode: 'resumed',
    driverLink: { runtimeKind: 'dsh-native', nativeSessionId: 's-1' },
    header: { cwd: 'C:/work' },
    agentOptions: { provider: 'p', model: 'm' },
    previous: created,
    now: 250,
  })
  assert.equal(resumed.createdAt, 100)
  assert.equal(resumed.lastUsedAt, 250)
  assert.equal(resumed.bindingMode, 'resumed')
  assert.equal(resumed.configFingerprint, created.configFingerprint)
})

test('config fingerprint is order-independent and changes with relevant config', () => {
  const a = computeConfigFingerprint({ cwd: 'x', provider: 'p', model: 'm' })
  const b = computeConfigFingerprint({ model: 'm', provider: 'p', cwd: 'x' })
  const c = computeConfigFingerprint({ cwd: 'x', provider: 'p', model: 'other' })
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.equal(computeConfigFingerprint({ cwd: 'x', model: undefined }), computeConfigFingerprint({ cwd: 'x' }))
})

test('assertDriverLink validates required fields, grammar and expected identity', () => {
  const link = buildDriverLink({
    driverId: 'fake',
    sessionId: 's-1',
    bindingMode: 'created',
    driverLink: { runtimeKind: 'fake', nativeSessionId: null },
  })
  assert.equal(assertDriverLink(link), link)
  assert.equal(assertDriverLink(link, { dshSessionId: 's-1', driverId: 'fake', runtimeKind: 'fake' }), link)

  const bad = [
    null,
    { ...link, version: 2 },
    { ...link, dshSessionId: '' },
    { ...link, driverId: '' },
    { ...link, runtimeKind: '' },
    { ...link, nativeSessionId: '' },
    { ...link, bindingMode: 'unknown' },
    { ...link, configFingerprint: '' },
    { ...link, importState: 'bogus' },
    { ...link, createdAt: Number.NaN },
    { ...link, extra: [] },
    { ...link, bad: BigInt(1) },
  ]
  for (const value of bad) {
    assert.throws(() => assertDriverLink(value), DriverLinkMismatchError)
  }
  assert.throws(() => assertDriverLink(link, { dshSessionId: 'other' }), DriverLinkMismatchError)
  assert.throws(() => assertDriverLink(link, { driverId: 'other' }), DriverLinkMismatchError)
  assert.throws(() => assertDriverLink(link, { runtimeKind: 'other' }), DriverLinkMismatchError)
})

test('sessionLinkFromEvents returns the latest ignorable plugin record only', () => {
  assert.equal(sessionLinkFromEvents(undefined), undefined)
  assert.equal(sessionLinkFromEvents([]), undefined)
  const first = { version: 1, driverId: 'a' }
  const second = { version: 1, driverId: 'b' }
  const events = [
    { type: 'user/message', data: {} },
    { type: SESSION_LINK_RECORD_TYPE, ignorable: true, data: first },
    { type: SESSION_LINK_RECORD_TYPE, ignorable: false, data: { version: 1, driverId: 'not-ignorable' } },
    { type: SESSION_LINK_RECORD_TYPE, ignorable: true, data: second },
    { type: 'plugin:other/record', ignorable: true, data: { x: 1 } },
  ]
  assert.deepEqual(sessionLinkFromEvents(events), second)
})

test('memory link store clones records and supports read/write', async () => {
  const store = createMemoryLinkStore()
  assert.equal(await store.read('s-1'), undefined)
  const link = buildDriverLink({
    driverId: 'fake',
    sessionId: 's-1',
    bindingMode: 'created',
    driverLink: { runtimeKind: 'fake', nativeSessionId: null },
  })
  await store.write({}, link)
  const read = await store.read('s-1')
  assert.deepEqual(read, link)
  read.driverId = 'mutated'
  assert.equal((await store.read('s-1')).driverId, 'fake')
})
