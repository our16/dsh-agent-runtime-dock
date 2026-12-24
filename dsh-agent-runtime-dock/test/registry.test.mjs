import test from 'node:test'
import assert from 'node:assert/strict'

import {
  AgentRuntimeDock,
  CONTRACT_VERSION,
  DriverDuplicateError,
  DriverInvalidError,
  DriverRegistry,
  DriverUnknownError,
  createAgentRuntimeDock,
} from '../src/index.mjs'
import {
  makeCapabilities,
  makeDriver,
  makeL2Capabilities,
  makeL3Capabilities,
} from '../test-support/fixtures.mjs'

test('register, list, inspect, get, require and unregister', () => {
  const registry = new DriverRegistry()
  assert.equal(registry.contractVersion, CONTRACT_VERSION)
  assert.equal(registry.levelMismatchPolicy, 'reject')
  assert.equal(registry.size, 0)
  assert.deepEqual(registry.list(), [])

  const zeta = makeDriver({ id: 'zeta-driver', displayName: 'Zeta', runtime: { kind: 'zeta' } })
  const alpha = makeDriver({
    id: 'alpha-driver',
    displayName: 'Alpha',
    runtime: undefined,
    capabilities: makeL2Capabilities(),
  })
  const disposeZeta = registry.register(zeta)
  assert.equal(typeof disposeZeta, 'function')
  registry.register(alpha)

  assert.equal(registry.size, 2)
  assert.equal(registry.has('zeta-driver'), true)
  assert.equal(registry.get('zeta-driver'), zeta)
  assert.equal(registry.require('zeta-driver'), zeta)
  assert.equal(registry.get('missing'), undefined)

  assert.equal(registry.inspect('alpha-driver').derivedLevel, 'L2')
  assert.equal(registry.inspect('alpha-driver').manifest.compatLevel, 'L2')
  assert.deepEqual(registry.inspect('alpha-driver').warnings, [])
  assert.equal(registry.inspect('missing'), undefined)

  assert.deepEqual(registry.list(), [
    {
      id: 'alpha-driver',
      displayName: 'Alpha',
      version: '0.1.0',
      compatLevel: 'L2',
      derivedLevel: 'L2',
    },
    {
      id: 'zeta-driver',
      displayName: 'Zeta',
      version: '0.1.0',
      compatLevel: 'L1',
      derivedLevel: 'L1',
      runtimeKind: 'zeta',
    },
  ])

  assert.equal(disposeZeta(), true)
  assert.equal(disposeZeta(), false, 'disposer is idempotent')
  assert.equal(registry.has('zeta-driver'), false)
  assert.equal(registry.unregister('zeta-driver'), false)
  assert.equal(registry.unregister('alpha-driver'), true)
  assert.equal(registry.size, 0)
})

test('duplicate driver ids are rejected and keep the original registration', () => {
  const registry = new DriverRegistry()
  const first = makeDriver({ id: 'claude', displayName: 'First' })
  const second = makeDriver({ id: 'claude', displayName: 'Second' })
  const disposeFirst = registry.register(first)

  assert.throws(
    () => registry.register(second),
    (error) => {
      assert.ok(error instanceof DriverDuplicateError)
      assert.equal(error.code, 'DRIVER_DUPLICATE')
      assert.equal(error.details.driverId, 'claude')
      return true
    },
  )
  assert.equal(registry.get('claude'), first)
  assert.equal(registry.list().length, 1)
  assert.equal(disposeFirst(), true)
})

test('an obsolete disposer never removes a replacement registration', () => {
  const registry = new DriverRegistry()
  const first = makeDriver({ id: 'claude', displayName: 'First' })
  const second = makeDriver({ id: 'claude', displayName: 'Second' })
  const disposeFirst = registry.register(first)
  assert.equal(disposeFirst(), true)
  registry.register(second)

  assert.equal(disposeFirst(), false)
  assert.equal(registry.get('claude'), second)
  assert.equal(registry.list().length, 1)
})

test('invalid drivers are rejected without mutating the registry', () => {
  const registry = new DriverRegistry()
  const invalid = makeDriver({ id: 'broken' })
  delete invalid.createFromData

  assert.throws(
    () => registry.register(invalid),
    (error) => {
      assert.ok(error instanceof DriverInvalidError)
      assert.equal(error.code, 'DRIVER_INVALID')
      assert.ok(error.details.issues.some((issue) => issue.path === 'createFromData'))
      return true
    },
  )
  assert.equal(registry.size, 0)
  assert.equal(registry.has('broken'), false)
})

test('require() throws DriverUnknownError with helpful details', () => {
  const registry = new DriverRegistry()
  registry.register(makeDriver({ id: 'claude' }))
  assert.throws(
    () => registry.require('opencode'),
    (error) => {
      assert.ok(error instanceof DriverUnknownError)
      assert.equal(error.code, 'DRIVER_UNKNOWN')
      assert.equal(error.details.driverId, 'opencode')
      assert.deepEqual(error.details.registered, ['claude'])
      return true
    },
  )
})

test('claimed levels: default rejects, warn policy accepts and records warnings', () => {
  const overclaim = () => makeDriver({ id: 'overclaim', compatLevel: 'L3', capabilities: makeCapabilities() })

  const strict = new DriverRegistry()
  assert.throws(() => strict.register(overclaim()), (error) => error.code === 'COMPAT_LEVEL_MISMATCH')
  assert.equal(strict.size, 0)

  const lenient = new DriverRegistry({ levelMismatchPolicy: 'warn' })
  lenient.register(overclaim())
  assert.equal(lenient.size, 1)
  const info = lenient.inspect('overclaim')
  assert.equal(info.derivedLevel, 'L1')
  assert.equal(info.warnings.length, 1)
  assert.equal(info.warnings[0].code, 'COMPAT_LEVEL_MISMATCH')
  assert.equal(info.manifest.compatLevel, 'L3', 'manifest keeps the driver declaration')
})

test('derived level reflects capabilities in list() and accepts L2/L3 fixtures', () => {
  const registry = new DriverRegistry()
  registry.register(makeDriver({ id: 'l1-driver' }))
  registry.register(makeDriver({ id: 'l2-driver', capabilities: makeL2Capabilities() }))
  registry.register(makeDriver({ id: 'l3-driver', capabilities: makeL3Capabilities() }))

  const byId = Object.fromEntries(registry.list().map((summary) => [summary.id, summary]))
  assert.equal(byId['l1-driver'].compatLevel, 'L1')
  assert.equal(byId['l1-driver'].derivedLevel, 'L1')
  assert.equal(byId['l2-driver'].compatLevel, 'L2')
  assert.equal(byId['l2-driver'].derivedLevel, 'L2')
  assert.equal(byId['l3-driver'].compatLevel, 'L3')
  assert.equal(byId['l3-driver'].derivedLevel, 'L3')
  assert.equal(registry.size, 3)
})

test('registry instances are isolated and validate constructor options', () => {
  const first = new DriverRegistry()
  const second = new DriverRegistry()
  first.register(makeDriver({ id: 'shared' }))
  assert.equal(first.has('shared'), true)
  assert.equal(second.has('shared'), false)

  second.register(makeDriver({ id: 'shared', capabilities: makeL2Capabilities() }))
  assert.equal(first.list()[0].derivedLevel, 'L1')
  assert.equal(second.list()[0].derivedLevel, 'L2')

  assert.throws(() => new DriverRegistry({ contractVersion: 'latest' }), TypeError)
  assert.throws(() => new DriverRegistry({ levelMismatchPolicy: 'ignore' }), TypeError)
})

test('registry can target another host contract version', () => {
  const registry = new DriverRegistry({ contractVersion: '0.2.0' })
  assert.equal(registry.contractVersion, '0.2.0')
  assert.throws(
    () => registry.register(makeDriver({ id: 'old-contract', contractVersion: '^0.1.0' })),
    (error) =>
      error instanceof DriverInvalidError &&
      error.details.issues.some((issue) => issue.code === 'CONTRACT_VERSION_UNSUPPORTED'),
  )
  registry.register(makeDriver({ id: 'new-contract', contractVersion: '^0.2.0' }))
  assert.equal(registry.has('new-contract'), true)
})

test('AgentRuntimeDock facade is a pure registry placeholder with factoryAttached=false', () => {
  const dock = createAgentRuntimeDock()
  assert.ok(dock instanceof AgentRuntimeDock)
  assert.equal(dock.serviceName, 'agentRuntimeDock')
  assert.equal(dock.contractVersion, '0.1.0')
  assert.equal(dock.factoryAttached, false, 'M0 must not claim to own the AgentFactory')

  const driver = makeDriver({ id: 'claude', displayName: 'Claude Code' })
  const dispose = dock.registerDriver(driver)
  assert.equal(dock.getDriver('claude'), driver)
  assert.equal(dock.requireDriver('claude'), driver)
  assert.deepEqual(dock.listDrivers().map((item) => item.id), ['claude'])
  assert.equal(dispose(), true)
  assert.equal(dock.listDrivers().length, 0)
})
