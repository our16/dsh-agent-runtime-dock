import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CLAUDE_VERSION_SUPPORT,
  DSH_COMPAT_RANGE,
  DSH_VERSION_SUPPORT,
  OPENCODE_VERSION_SUPPORT,
  PI_VERSION_SUPPORT,
  RUNTIME_VERSION_SUPPORT,
  cloneVersionSupport,
  evaluateVersionSupport,
  versionSupportForDriver,
  versionSupportForRuntime,
} from '../../src/version-support.mjs'
import { RuntimeRegistry } from '../../src/management/runtime-registry.mjs'
import { RUNTIME_STATUS, evaluateRuntimeHealth } from '../../src/management/health.mjs'
import { claudeManifest, CLAUDE_TESTED_VERSIONS } from '../../src/drivers/claude/capabilities.mjs'
import { openCodeManifest, OPENCODE_TESTED_VERSIONS } from '../../src/drivers/opencode/capabilities.mjs'
import { openCodeModelAdapter } from '../../src/management/model-adapters.mjs'

const FOUND = {
  found: true,
  selectedPath: '/bin/runtime',
  selectedSource: 'path',
  executableKind: 'binary',
  candidates: [],
  duplicates: [],
  searchedDirs: [],
  warnings: [],
  errors: [],
}

test('version-support: declares conservative host and CLI support ranges', () => {
  assert.equal(DSH_COMPAT_RANGE, '>=0.3.0-rc.5 <0.4.0-0')
  assert.equal(DSH_VERSION_SUPPORT.range, DSH_COMPAT_RANGE)
  assert.equal(CLAUDE_VERSION_SUPPORT.range, '>=2.1.0 <2.2.0-0')
  assert.equal(OPENCODE_VERSION_SUPPORT.range, '>=2.6.7 <2.7.0-0')
  assert.equal(PI_VERSION_SUPPORT.verified, false)
  assert.equal(RUNTIME_VERSION_SUPPORT['claude-code'], CLAUDE_VERSION_SUPPORT)
  assert.equal(RUNTIME_VERSION_SUPPORT.opencode, OPENCODE_VERSION_SUPPORT)
  assert.equal(RUNTIME_VERSION_SUPPORT.pi, PI_VERSION_SUPPORT)
})

test('version-support: driver manifests and package metadata stay aligned', () => {
  const claude = claudeManifest()
  assert.equal(claude.runtime.minVersion, CLAUDE_VERSION_SUPPORT.minVersion)
  assert.deepEqual(claude.runtime.testedVersions, [...CLAUDE_VERSION_SUPPORT.testedVersions])
  assert.deepEqual([...CLAUDE_TESTED_VERSIONS], [...CLAUDE_VERSION_SUPPORT.testedVersions])

  const opencode = openCodeManifest()
  assert.equal(opencode.runtime.minVersion, OPENCODE_VERSION_SUPPORT.minVersion)
  assert.deepEqual(opencode.runtime.testedVersions, [...OPENCODE_VERSION_SUPPORT.testedVersions])
  assert.deepEqual([...OPENCODE_TESTED_VERSIONS], [...OPENCODE_VERSION_SUPPORT.testedVersions])
  assert.deepEqual(openCodeModelAdapter.testedVersions, [...OPENCODE_VERSION_SUPPORT.testedVersions])

  assert.equal(versionSupportForDriver('claude', claude).range, CLAUDE_VERSION_SUPPORT.range)
  assert.equal(versionSupportForDriver('opencode', opencode).range, OPENCODE_VERSION_SUPPORT.range)
  assert.equal(versionSupportForDriver('native', { runtime: { kind: 'dsh-native' } }).range, DSH_COMPAT_RANGE)
  assert.equal(versionSupportForDriver('pi', {}).verified, false)
})

test('version-support: evaluateVersionSupport reports supported, untested, incompatible and unknown versions', () => {
  const tested = evaluateVersionSupport('2.1.358', CLAUDE_VERSION_SUPPORT)
  assert.equal(tested.compatible, true)
  assert.equal(tested.status, 'supported')
  assert.equal(tested.tested, true)

  const untested = evaluateVersionSupport('2.1.0', CLAUDE_VERSION_SUPPORT)
  assert.equal(untested.compatible, true)
  assert.equal(untested.status, 'compatible')
  assert.equal(untested.tested, false)
  assert.match(untested.message, /未单独实机验证/)

  for (const version of ['2.0.9', '2.2.0-0', '2.2.0', '3.0.0']) {
    const result = evaluateVersionSupport(version, CLAUDE_VERSION_SUPPORT)
    assert.equal(result.compatible, false, version)
    assert.equal(result.status, 'incompatible', version)
    assert.match(result.message, /超出支持范围/)
    assert.match(result.message, /不适配/)
    assert.equal(result.supportedRange, CLAUDE_VERSION_SUPPORT.range)
  }

  for (const version of ['2.6.6', '2.7.0-0', '2.7.0']) {
    assert.equal(evaluateVersionSupport(version, OPENCODE_VERSION_SUPPORT).compatible, false, version)
  }
  assert.equal(evaluateVersionSupport('2.6.7', OPENCODE_VERSION_SUPPORT).status, 'supported')
  assert.equal(evaluateVersionSupport('2.6.8', OPENCODE_VERSION_SUPPORT).status, 'compatible')

  const unknown = evaluateVersionSupport(undefined, CLAUDE_VERSION_SUPPORT)
  assert.equal(unknown.compatible, null)
  assert.equal(unknown.status, 'unknown')

  const pi = evaluateVersionSupport('1.0.0', PI_VERSION_SUPPORT)
  assert.equal(pi.compatible, false)
  assert.equal(pi.status, 'unverified')
  assert.match(pi.message, /不适配/)
})

test('version-support: runtime registry snapshots expose cloned support metadata', () => {
  const registry = new RuntimeRegistry()
  const claude = registry.snapshot('claude-code')
  assert.equal(claude.minVersion, '2.1.0')
  assert.deepEqual(claude.versionSupport, cloneVersionSupport(CLAUDE_VERSION_SUPPORT))
  assert.equal(claude.versionSupport.range, CLAUDE_VERSION_SUPPORT.range)
  assert.notEqual(claude.versionSupport.testedVersions, CLAUDE_VERSION_SUPPORT.testedVersions)

  const opencode = registry.snapshot('opencode')
  assert.equal(opencode.versionSupport.range, OPENCODE_VERSION_SUPPORT.range)
  const pi = registry.snapshot('pi')
  assert.equal(pi.versionSupport.verified, false)

  const custom = new RuntimeRegistry({
    definitions: [{
      id: 'custom', name: 'Custom Runtime', runtimeMode: 'cli',
      minVersion: '1.0.0', testedVersions: ['1.0.0'],
    }],
  })
  const customSnapshot = custom.snapshot('custom')
  assert.equal(customSnapshot.versionSupport.range, '>=1.0.0')
  assert.equal(versionSupportForRuntime({ supportedRange: '>=2.0.0 <3.0.0-0' }).range, '>=2.0.0 <3.0.0-0')
})

test('version-support: health marks out-of-range CLI versions incompatible with an explicit hint', () => {
  const registry = new RuntimeRegistry()
  const claude = registry.snapshot('claude-code')
  const readyModel = { status: 'compatible', compatible: true, adapterVerified: true, reasons: [] }

  const outOfRange = evaluateRuntimeHealth({
    runtime: claude, discovery: FOUND, probe: { ok: true, code: 0 }, version: '2.2.0',
    auth: 'authenticated', model: readyModel, driverRegistered: true,
  })
  assert.equal(outOfRange.status, RUNTIME_STATUS.VERSION_INCOMPATIBLE)
  assert.equal(outOfRange.ready, false)
  assert.equal(outOfRange.versionSupport.range, CLAUDE_VERSION_SUPPORT.range)
  assert.equal(outOfRange.versionCompatibility.status, 'incompatible')
  assert.match(outOfRange.versionCompatibility.message, /此版本不适配/)
  assert.ok(outOfRange.reasons.some((reason) => reason.code === 'VERSION_INCOMPATIBLE' && /不适配/.test(reason.message)))

  const inRange = evaluateRuntimeHealth({
    runtime: claude, discovery: FOUND, probe: { ok: true, code: 0 }, version: '2.1.0',
    auth: 'authenticated', model: readyModel, driverRegistered: true,
  })
  assert.equal(inRange.status, RUNTIME_STATUS.READY)
  assert.equal(inRange.versionCompatibility.status, 'compatible')

  const pi = evaluateRuntimeHealth({
    runtime: registry.snapshot('pi'), discovery: FOUND, probe: { ok: true, code: 0 }, version: '1.0.0',
    auth: 'authenticated', model: readyModel, driverRegistered: false,
  })
  assert.equal(pi.status, RUNTIME_STATUS.VERSION_INCOMPATIBLE)
  assert.match(pi.versionCompatibility.message, /不适配/)
})
