import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CANONICAL_EVENT_TYPES,
  COMPAT_LEVELS,
  CONTRACT_VERSION,
  DOCK_SERVICE_NAME,
  DRIVER_HOST_PERMISSIONS,
  L3_NATIVE_REQUIREMENTS,
  assertCanonicalEvent,
  assertContractRange,
  compareSemver,
  deriveCompatLevel,
  isCanonicalEventType,
  isPluginRecordType,
  normalizeCanonicalEvent,
  parseSemver,
  satisfiesContractRange,
  satisfiesRange,
  validateCanonicalEvent,
  validateCapabilities,
  validateDriver,
  validateDriverManifest,
} from '../src/protocol.mjs'
import {
  CompatLevelMismatchError,
  ContractVersionUnsupportedError,
  DriverInvalidError,
  ERROR_CODES,
} from '../src/errors.mjs'
import {
  makeCapabilities,
  makeDriver,
  makeL2Capabilities,
  makeL3Capabilities,
} from '../test-support/fixtures.mjs'

/* ------------------------------------------------------------------ */
/* Constants & semver                                                   */
/* ------------------------------------------------------------------ */

test('contract constants: L0 is not a driver level', () => {
  assert.equal(CONTRACT_VERSION, '0.1.0')
  assert.equal(DOCK_SERVICE_NAME, 'agentRuntimeDock')
  assert.deepEqual([...COMPAT_LEVELS], ['L1', 'L2', 'L3'])
  assert.equal(COMPAT_LEVELS.includes('L0'), false)
  // B2.1 added input.steered and execution.interrupted (27 -> 29).
  assert.equal(CANONICAL_EVENT_TYPES.length, 29)
  assert.equal(new Set(CANONICAL_EVENT_TYPES).size, CANONICAL_EVENT_TYPES.length)
  assert.equal(L3_NATIVE_REQUIREMENTS.length, 6)
  assert.equal(DRIVER_HOST_PERMISSIONS.includes('session.pluginRecord'), true)
})

test('semver parsing and comparison', () => {
  assert.deepEqual(parseSemver('1.2.3'), { major: 1, minor: 2, patch: 3, prerelease: [] })
  assert.equal(parseSemver('1.2'), null)
  assert.equal(parseSemver('v1.2.3'), null)
  assert.equal(parseSemver('01.2.3'), null)
  assert.equal(parseSemver(null), null)
  assert.equal(compareSemver('0.1.0-alpha', '0.1.0'), -1)
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0)
  assert.equal(compareSemver('1.0.1', '1.0.0'), 1)
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1)
  assert.equal(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10'), -1)
  assert.throws(() => compareSemver('nope', '1.0.0'), TypeError)
})

test('contract ranges: caret, tilde, comparators, OR alternatives', () => {
  assert.equal(satisfiesContractRange('0.1.0', '^0.1.0'), true)
  assert.equal(satisfiesContractRange('0.1.9', '^0.1.0'), true)
  assert.equal(satisfiesContractRange('0.2.0', '^0.1.0'), false)
  assert.equal(satisfiesContractRange('0.0.5', '^0.0.5'), true)
  assert.equal(satisfiesContractRange('0.0.6', '^0.0.5'), false)
  assert.equal(satisfiesContractRange('1.5.0', '^1.2.3'), true)
  assert.equal(satisfiesContractRange('2.0.0', '^1.2.3'), false)
  assert.equal(satisfiesContractRange('0.1.9', '~0.1.0'), true)
  assert.equal(satisfiesContractRange('0.2.0', '~0.1.0'), false)
  assert.equal(satisfiesContractRange('0.1.5', '>=0.1.0 <0.2.0'), true)
  assert.equal(satisfiesContractRange('0.2.0', '>=0.1.0 <0.2.0'), false)
  assert.equal(satisfiesContractRange('0.1.0', '0.1.0'), true)
  assert.equal(satisfiesContractRange('0.1.1', '0.1.0'), false)
  assert.equal(satisfiesContractRange('0.1.0', '0.2.0 || 0.1.0'), true)
  assert.equal(satisfiesContractRange('0.1.0', 'not-a-range'), false)
  assert.equal(satisfiesContractRange('0.1.0', ''), false)
  assert.equal(satisfiesContractRange('0.1.0', '>=0.1 <0.2'), false, 'partial versions are unsupported')
  assert.equal(satisfiesRange('0.1.0', '^0.1.0'), true)
})

test('assertContractRange accepts supported ranges and rejects others', () => {
  assert.equal(assertContractRange('^0.1.0'), true)
  assert.throws(
    () => assertContractRange('^9.0.0'),
    (error) =>
      error instanceof ContractVersionUnsupportedError &&
      error.code === 'CONTRACT_VERSION_UNSUPPORTED' &&
      error.details.range === '^9.0.0',
  )
})

/* ------------------------------------------------------------------ */
/* Capabilities, manifest, driver                                       */
/* ------------------------------------------------------------------ */

test('capabilities validation: baseline is valid; malformed shapes report paths', () => {
  assert.deepEqual(validateCapabilities(makeCapabilities()), [])

  const capabilities = makeCapabilities()
  capabilities.session.create = 'yes'
  capabilities.session.forkNative = 'magic'
  delete capabilities.session.resume
  capabilities.tools.hostBridge = 'partial'
  capabilities.input.mediaTypes = ['image/png', '']
  capabilities.models.effort = 'high'
  capabilities.extra = {}
  capabilities.native.unknownFlag = true

  const issues = validateCapabilities(capabilities)
  const paths = issues.map((issue) => issue.path)
  assert.ok(paths.includes('capabilities.session.create'))
  assert.ok(paths.includes('capabilities.session.forkNative'))
  assert.ok(paths.includes('capabilities.session.resume'))
  assert.ok(paths.includes('capabilities.tools.hostBridge'))
  assert.ok(paths.includes('capabilities.input.mediaTypes'))
  assert.ok(paths.includes('capabilities.models.effort'))
  assert.ok(paths.includes('capabilities.extra'))
  assert.ok(paths.includes('capabilities.native.unknownFlag'))
})

test('capabilities validation: canonical events and text input are mandatory', () => {
  const notCanonical = makeCapabilities({ events: { canonical: false } })
  const notText = makeCapabilities({ input: { text: false } })
  assert.deepEqual(validateCapabilities(notCanonical).map((i) => i.path), ['capabilities.events.canonical'])
  assert.deepEqual(validateCapabilities(notText).map((i) => i.path), ['capabilities.input.text'])
  assert.equal(validateCapabilities(null)[0].path, 'capabilities')
})

test('deriveCompatLevel: L0 when L1 prerequisites are missing', () => {
  assert.equal(deriveCompatLevel(null), 'L0')
  assert.equal(deriveCompatLevel(makeCapabilities({ session: { createFromData: false } })), 'L0')
  assert.equal(deriveCompatLevel(makeCapabilities({ session: { resume: false } })), 'L0')
  assert.equal(deriveCompatLevel(makeCapabilities({ session: { create: false } })), 'L0')
  assert.equal(deriveCompatLevel(makeCapabilities({ events: { canonical: false } })), 'L0')
})

test('deriveCompatLevel: L1, L2 and static L3 ceiling', () => {
  assert.equal(deriveCompatLevel(makeCapabilities()), 'L1')
  assert.equal(deriveCompatLevel(makeCapabilities({ tools: { hostBridge: 'full' } })), 'L1')
  assert.equal(deriveCompatLevel(makeCapabilities({ tools: { hostBridge: 'declared' } })), 'L1')

  assert.equal(deriveCompatLevel(makeL2Capabilities()), 'L2')
  assert.equal(deriveCompatLevel(makeL2Capabilities({ permissions: { userQuestions: false } })), 'L1')
  assert.equal(deriveCompatLevel(makeL2Capabilities({ permissions: { callIdCorrelation: false } })), 'L1')
  assert.equal(deriveCompatLevel(makeL2Capabilities({ permissions: { approval: false } })), 'L1')
  assert.equal(deriveCompatLevel(makeL2Capabilities({ tools: { hostBridge: 'none' } })), 'L1')

  assert.equal(deriveCompatLevel(makeL3Capabilities()), 'L3')
  // One missing native flag keeps the static ceiling at L2.
  assert.equal(deriveCompatLevel(makeL3Capabilities({ native: { hooks: false } })), 'L2')
})

test('validateDriverManifest: valid manifest has no issues', () => {
  const driver = makeDriver()
  assert.deepEqual(validateDriverManifest(driver.manifest), [])
})

test('validateDriverManifest: identity, version, range, level and runtime checks', () => {
  const manifest = {
    ...makeDriver().manifest,
    id: 'Bad ID',
    displayName: '   ',
    version: '1.2',
    contractVersion: '^9.0.0',
    compatLevel: 'L9',
    runtime: { kind: '', minVersion: 'latest', testedVersions: ['1.0.0', ''] },
    permissions: ['session.read', 'root.everything', 'session.read'],
  }
  const issues = validateDriverManifest(manifest)
  const byPath = Object.fromEntries(issues.map((issue) => [issue.path, issue.code]))
  assert.equal(byPath['manifest.id'], 'INVALID')
  assert.equal(byPath['manifest.displayName'], 'INVALID')
  assert.equal(byPath['manifest.version'], 'INVALID')
  assert.equal(byPath['manifest.contractVersion'], 'CONTRACT_VERSION_UNSUPPORTED')
  assert.equal(byPath['manifest.compatLevel'], 'INVALID')
  assert.equal(byPath['manifest.runtime.kind'], 'INVALID')
  assert.equal(byPath['manifest.runtime.minVersion'], 'INVALID')
  assert.equal(byPath['manifest.runtime.testedVersions'], 'INVALID')
  assert.equal(byPath['manifest.permissions[1]'], 'INVALID')
  assert.equal(byPath['manifest.permissions[2]'], 'INVALID')
  assert.equal(validateDriverManifest('not-a-manifest')[0].path, 'manifest')
})

test('validateDriver: accepts a complete L1 driver', () => {
  const driver = makeDriver()
  const result = validateDriver(driver)
  assert.equal(result.driver, driver)
  assert.equal(result.manifest.id, 'fake-driver')
  assert.equal(result.derivedLevel, 'L1')
  assert.deepEqual(result.warnings, [])
})

test('validateDriver: requires all three factory methods, dispose and a valid initialize', () => {
  const driver = makeDriver()
  delete driver.createFromData
  driver.resume = null
  driver.dispose = 'nope'
  driver.initialize = {}

  assert.throws(
    () => validateDriver(driver),
    (error) => {
      assert.ok(error instanceof DriverInvalidError)
      assert.equal(error.code, 'DRIVER_INVALID')
      const paths = error.details.issues.map((issue) => issue.path)
      assert.ok(paths.includes('createFromData'))
      assert.ok(paths.includes('resume'))
      assert.ok(paths.includes('dispose'))
      assert.ok(paths.includes('initialize'))
      return true
    },
  )
  assert.throws(() => validateDriver(null), DriverInvalidError)
  assert.throws(() => validateDriver([]), DriverInvalidError)
})

test('validateDriver: rejects an unsupported contract range with an explicit issue code', () => {
  const driver = makeDriver({ contractVersion: '^9.0.0' })
  assert.throws(
    () => validateDriver(driver),
    (error) => {
      assert.ok(error instanceof DriverInvalidError)
      assert.equal(error.code, 'DRIVER_INVALID')
      assert.ok(
        error.details.issues.some(
          (issue) => issue.path === 'manifest.contractVersion' && issue.code === 'CONTRACT_VERSION_UNSUPPORTED',
        ),
      )
      return true
    },
  )
})

test('validateDriver: claimed level above derived level is rejected by default', () => {
  const driver = makeDriver({
    compatLevel: 'L2',
    capabilities: makeCapabilities(),
  })
  assert.throws(
    () => validateDriver(driver),
    (error) => {
      assert.ok(error instanceof CompatLevelMismatchError)
      assert.equal(error.code, 'COMPAT_LEVEL_MISMATCH')
      assert.equal(error.details.driverId, 'fake-driver')
      assert.equal(error.details.declaredLevel, 'L2')
      assert.equal(error.details.derivedLevel, 'L1')
      return true
    },
  )
})

test('validateDriver: warn policy records mismatch; under-claiming is allowed', () => {
  const overclaim = makeDriver({ compatLevel: 'L3', capabilities: makeCapabilities() })
  const warned = validateDriver(overclaim, { levelMismatchPolicy: 'warn' })
  assert.equal(warned.derivedLevel, 'L1')
  assert.equal(warned.warnings.length, 1)
  assert.equal(warned.warnings[0].code, 'COMPAT_LEVEL_MISMATCH')

  const underclaim = makeDriver({ compatLevel: 'L1', capabilities: makeL2Capabilities() })
  const result = validateDriver(underclaim)
  assert.equal(result.derivedLevel, 'L2')
  assert.deepEqual(result.warnings, [])

  assert.throws(() => validateDriver(makeDriver(), { levelMismatchPolicy: 'ignore' }), TypeError)
})

/* ------------------------------------------------------------------ */
/* Canonical events                                                     */
/* ------------------------------------------------------------------ */

const EVENT_CONTEXT = Object.freeze({
  sessionId: 'dsh-session-1',
  driverId: 'fake-driver',
  nativeSessionId: 'native-1',
  seq: 7,
  turnId: 't-2',
  step: 1,
  eventId: 'evt-fixed',
  timestamp: 1_700_000_000_000,
  runtimeKind: 'fake',
})

test('normalizeCanonicalEvent: fills the complete envelope for a known event', () => {
  const native = { runtime: 'fake', type: 'message_delta', id: 'n-1', raw: { d: 'hi' } }
  const envelope = normalizeCanonicalEvent(
    { type: 'agent.message.delta', payload: { itemId: 'm1', delta: 'hi' }, native },
    EVENT_CONTEXT,
  )
  assert.deepEqual(envelope, {
    version: 1,
    eventId: 'evt-fixed',
    sessionId: 'dsh-session-1',
    driverId: 'fake-driver',
    nativeSessionId: 'native-1',
    turnId: 't-2',
    step: 1,
    seq: 7,
    timestamp: 1_700_000_000_000,
    type: 'agent.message.delta',
    payload: { itemId: 'm1', delta: 'hi' },
    native,
  })
  assert.equal(Object.isFrozen(envelope), false)
})

test('normalizeCanonicalEvent: generates unique ids/timestamps and omits absent optional fields', () => {
  const context = {
    sessionId: 's',
    driverId: 'fake-driver',
    nativeSessionId: null,
    seq: 0,
  }
  const first = normalizeCanonicalEvent({ type: 'agent.idle', payload: {} }, context)
  const second = normalizeCanonicalEvent({ type: 'agent.idle', payload: {} }, context)
  assert.equal(typeof first.eventId, 'string')
  assert.notEqual(first.eventId, second.eventId)
  assert.equal(typeof first.timestamp, 'number')
  assert.equal(Number.isFinite(first.timestamp), true)
  assert.equal('turnId' in first, false)
  assert.equal('step' in first, false)
  assert.equal('native' in first, false)
  assert.equal(validateCanonicalEvent(first).ok, true)
})

test('normalizeCanonicalEvent: unknown event types become driver.raw with raw preserved', () => {
  const envelope = normalizeCanonicalEvent(
    { type: 'vendor/thing', payload: { secret: 'raw-value' } },
    { ...EVENT_CONTEXT, step: undefined, turnId: undefined, timestamp: undefined, eventId: undefined },
  )
  assert.equal(envelope.type, 'driver.raw')
  assert.equal(envelope.payload.nativeType, 'vendor/thing')
  assert.equal(envelope.payload.native.runtime, 'fake')
  assert.equal(envelope.payload.native.type, 'vendor/thing')
  assert.deepEqual(envelope.payload.native.raw, { secret: 'raw-value' })
  assert.equal(envelope.native, envelope.payload.native)
  assert.equal('step' in envelope, false)
  assert.equal('turnId' in envelope, false)
  assert.equal(validateCanonicalEvent(envelope).ok, true)
})

test('normalizeCanonicalEvent: unknown event keeps an explicit native reference', () => {
  const native = { runtime: 'claude-code', type: 'stream_event', id: 'n-9', raw: { any: 1 } }
  const envelope = normalizeCanonicalEvent(
    { type: 'claude/odd-event', payload: { ignored: true }, native },
    { sessionId: 's', driverId: 'claude', nativeSessionId: 'c1', seq: 3 },
  )
  assert.equal(envelope.type, 'driver.raw')
  assert.equal(envelope.native, native)
  assert.equal(envelope.payload.nativeType, 'stream_event')
  assert.equal(envelope.payload.native, native)
})

test('normalizeCanonicalEvent: rejects invalid context, payload and native references', () => {
  const input = { type: 'agent.idle', payload: {} }
  assert.throws(() => normalizeCanonicalEvent(null, EVENT_CONTEXT), TypeError)
  assert.throws(() => normalizeCanonicalEvent(input, null), TypeError)
  assert.throws(() => normalizeCanonicalEvent(input, { ...EVENT_CONTEXT, sessionId: '' }), TypeError)
  assert.throws(() => normalizeCanonicalEvent(input, { ...EVENT_CONTEXT, driverId: '' }), TypeError)
  assert.throws(() => normalizeCanonicalEvent(input, { ...EVENT_CONTEXT, nativeSessionId: '' }), TypeError)
  assert.throws(() => normalizeCanonicalEvent(input, { ...EVENT_CONTEXT, seq: -1 }), TypeError)
  assert.throws(() => normalizeCanonicalEvent(input, { ...EVENT_CONTEXT, seq: 1.5 }), TypeError)
  assert.throws(() => normalizeCanonicalEvent(input, { ...EVENT_CONTEXT, eventId: '' }), TypeError)
  assert.throws(() => normalizeCanonicalEvent(input, { ...EVENT_CONTEXT, timestamp: Number.NaN }), TypeError)
  assert.throws(() => normalizeCanonicalEvent(input, { ...EVENT_CONTEXT, turnId: '' }), TypeError)
  assert.throws(() => normalizeCanonicalEvent(input, { ...EVENT_CONTEXT, step: -2 }), TypeError)
  assert.throws(() => normalizeCanonicalEvent({ type: 'agent.idle', payload: null }, EVENT_CONTEXT), TypeError)
  assert.throws(() => normalizeCanonicalEvent({ type: 42, payload: {} }, EVENT_CONTEXT), TypeError)
  assert.throws(
    () => normalizeCanonicalEvent({ type: 'agent.idle', payload: {}, native: { runtime: '', type: '' } }, EVENT_CONTEXT),
    TypeError,
  )
  assert.doesNotThrow(() => normalizeCanonicalEvent({ type: 'agent.idle', payload: {} }, EVENT_CONTEXT))
})

test('validateCanonicalEvent: reports every envelope violation; assert throws DriverInvalidError', () => {
  const envelope = normalizeCanonicalEvent(
    { type: 'tool.completed', payload: { origin: 'host', callId: 'call_1', toolName: 'read', isError: false, content: [{ type: 'text', text: 'ok' }] } },
    EVENT_CONTEXT,
  )
  assert.deepEqual(validateCanonicalEvent(envelope), { ok: true, issues: [] })
  assert.equal(assertCanonicalEvent(envelope), envelope)

  const broken = {
    ...envelope,
    version: 2,
    eventId: '',
    sessionId: '',
    driverId: 5,
    nativeSessionId: '',
    seq: -3,
    timestamp: Number.POSITIVE_INFINITY,
    turnId: '',
    step: 1.2,
    type: 'not/an-event',
    payload: [],
    native: { runtime: '', type: 7, id: '' },
  }
  const result = validateCanonicalEvent(broken)
  assert.equal(result.ok, false)
  const paths = result.issues.map((issue) => issue.path)
  for (const expected of [
    'version',
    'eventId',
    'sessionId',
    'driverId',
    'nativeSessionId',
    'seq',
    'timestamp',
    'turnId',
    'step',
    'type',
    'payload',
    'native.runtime',
    'native.type',
    'native.id',
  ]) {
    assert.ok(paths.includes(expected), `expected issue at ${expected}`)
  }
  assert.equal(validateCanonicalEvent('nope').ok, false)
  assert.throws(
    () => assertCanonicalEvent(broken),
    (error) => error instanceof DriverInvalidError && error.code === 'DRIVER_INVALID',
  )
})

test('event/plugin record helpers and error catalog', () => {
  assert.equal(isCanonicalEventType('agent.message.delta'), true)
  assert.equal(isCanonicalEventType('relay-claude/activity'), false)
  assert.equal(isPluginRecordType('plugin:agent-driver/activity'), true)
  assert.equal(isPluginRecordType('plugin:'), false)
  assert.equal(isPluginRecordType('relay-claude/activity'), false)
  assert.equal(isPluginRecordType(undefined), false)
  assert.equal(ERROR_CODES.length, 18)
  assert.equal(new Set(ERROR_CODES).size, ERROR_CODES.length)
})
