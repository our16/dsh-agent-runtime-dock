import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RuntimeLauncher } from '../../src/management/runtime-launcher.mjs'
import {
  OWNERSHIP_MARKER_FILE,
  OWNERSHIP_PLUGIN,
  OWNERSHIP_SCHEMA_VERSION,
  cleanupSessionState,
  digestSessionId,
  gcStaleTempDirs,
  gcStateRoot,
  removeWithRetry,
  resolveStateDir,
} from '../../src/management/state-gc.mjs'
import { hasDshPackages, registerDshResolver } from '../../test-support/dsh.mjs'
import { createTestHost } from '../../test-support/l1-host.mjs'

if (hasDshPackages()) registerDshResolver()

const NOW = 1_800_000_000_000
const TTL = 60_000
const DEAD_PID = 999_999
const ALIVE_PID = 4_242

function tmpRoot(prefix = 'dsh-state-gc-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeMarker(dir, overrides = {}) {
  fs.mkdirSync(dir, { recursive: true })
  const marker = {
    schema: OWNERSHIP_SCHEMA_VERSION,
    plugin: OWNERSHIP_PLUGIN,
    pid: DEAD_PID,
    createdAt: NOW - 120_000,
    sessionIdDigest: null,
    ...overrides,
  }
  fs.writeFileSync(path.join(dir, OWNERSHIP_MARKER_FILE), JSON.stringify(marker))
  return marker
}

function ageEntry(target, ageMs) {
  const when = new Date(NOW - ageMs)
  fs.utimesSync(target, when, when)
}

function isValidMarkerFile(dir) {
  return fs.existsSync(path.join(dir, OWNERSHIP_MARKER_FILE))
}

test('O8: launcher temp dirs carry a non-sensitive ownership marker with a one-way session digest', () => {
  const root = tmpRoot()
  const launcher = new RuntimeLauncher({ tempRoot: path.join(root, 'tmp'), now: () => NOW })
  const rawSessionId = 'session-raw-secret-123'
  try {
    const dir = launcher.createTempDir({ sessionId: rawSessionId })
    const markerPath = path.join(dir, OWNERSHIP_MARKER_FILE)
    assert.equal(fs.existsSync(markerPath), true)
    const text = fs.readFileSync(markerPath, 'utf8')
    const marker = JSON.parse(text)
    assert.equal(marker.plugin, OWNERSHIP_PLUGIN)
    assert.equal(marker.schema, OWNERSHIP_SCHEMA_VERSION)
    assert.equal(marker.pid, process.pid)
    assert.equal(marker.createdAt, NOW)
    assert.equal(marker.sessionIdDigest, digestSessionId(rawSessionId))
    assert.equal(text.includes(rawSessionId), false, 'raw session id must not be written into the marker')
    assert.equal(/\.tmp-/.test(dir), false)

    // prepareLaunch forwards an explicit sessionId (or ownerSessionId) to createTempDir.
    const adapter = { requiresTempDir: true, buildLaunchConfig: () => ({ args: [], env: {}, files: [] }) }
    const spec = launcher.prepareLaunch({
      runtimeId: 'fake', executable: process.execPath, adapter, sessionId: 'session-prepared-456',
      modelConfig: { providerId: 'p', modelId: 'm' }, runtimeConfig: {}, env: process.env,
    })
    const prepared = JSON.parse(fs.readFileSync(path.join(spec.tempDir, OWNERSHIP_MARKER_FILE), 'utf8'))
    assert.equal(prepared.sessionIdDigest, digestSessionId('session-prepared-456'))
    launcher.cleanupSpec(spec)
    assert.equal(fs.existsSync(spec.tempDir), false)
  } finally {
    launcher.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('O8: startup temp GC removes only stale marker-owned dirs with dead owners; fresh/unmarked/foreign/alive/active are kept', async () => {
  const root = tmpRoot()
  try {
    const stale = path.join(root, 'dsh-runtime-launch-stale')
    writeMarker(stale)
    fs.writeFileSync(path.join(stale, 'config.json'), '{}')
    const fresh = path.join(root, 'dsh-runtime-launch-fresh')
    writeMarker(fresh, { createdAt: NOW - 30_000 })
    const future = path.join(root, 'dsh-runtime-launch-future')
    writeMarker(future, { createdAt: NOW + 10_000_000 })
    const alive = path.join(root, 'dsh-runtime-launch-alive')
    writeMarker(alive, { pid: ALIVE_PID })
    const active = path.join(root, 'dsh-runtime-launch-active')
    writeMarker(active)
    const unmarked = path.join(root, 'dsh-runtime-launch-unmarked')
    fs.mkdirSync(unmarked)
    fs.writeFileSync(path.join(unmarked, 'notes.txt'), 'keep')
    const foreign = path.join(root, 'dsh-runtime-launch-foreign')
    writeMarker(foreign, { plugin: 'other-plugin' })
    const invalid = path.join(root, 'dsh-runtime-launch-invalid')
    fs.mkdirSync(invalid)
    fs.writeFileSync(path.join(invalid, OWNERSHIP_MARKER_FILE), '{not-json')
    const badSchema = path.join(root, 'dsh-runtime-launch-bad-schema')
    writeMarker(badSchema, { schema: 99 })
    // Unrelated OS temp entries are never inspected, even when they carry a
    // stale plugin marker inside.
    const unrelated = path.join(root, 'other-app-cache')
    writeMarker(unrelated)
    const strayFile = path.join(root, 'not-a-dir.txt')
    fs.writeFileSync(strayFile, 'x')

    const report = await gcStaleTempDirs(root, {
      now: NOW, ttlMs: TTL, skipTempDirs: [active],
      isProcessAlive: (pid) => pid === ALIVE_PID,
    })
    assert.deepEqual(report.removed.map((item) => item.name), ['dsh-runtime-launch-stale'])
    assert.equal(fs.existsSync(stale), false)
    for (const kept of [fresh, future, alive, active, unmarked, foreign, invalid, badSchema, unrelated, strayFile]) {
      assert.equal(fs.existsSync(kept), true, 'must keep ' + path.basename(kept))
    }
    assert.equal(report.kept.some((item) => item.name === 'other-app-cache'), false, 'unrelated temp entries are skipped without report rows')
    const reasons = Object.fromEntries(report.kept.map((item) => [item.name, item.reason]))
    assert.equal(reasons['dsh-runtime-launch-fresh'], 'within-ttl')
    assert.equal(reasons['dsh-runtime-launch-future'], 'within-ttl')
    assert.equal(reasons['dsh-runtime-launch-alive'], 'owner-alive')
    assert.equal(reasons['dsh-runtime-launch-active'], 'active-launch')
    assert.equal(reasons['dsh-runtime-launch-unmarked'], 'no-marker')
    assert.equal(reasons['dsh-runtime-launch-foreign'], 'foreign-plugin')
    assert.equal(reasons['dsh-runtime-launch-invalid'], 'marker-invalid')
    assert.equal(reasons['dsh-runtime-launch-bad-schema'], 'marker-invalid')
    assert.equal(report.failed.length, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('O8: startup stateRoot GC cleans stale .tmp-<pid> and unreferenced empty dirs, but never non-empty or referenced session state', async () => {
  const root = tmpRoot()
  const stateRoot = path.join(root, 'opencode-sessions')
  const outside = path.join(root, 'outside')
  try {
    fs.mkdirSync(stateRoot, { recursive: true })
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'do-not-delete')

    const staleTmp = path.join(stateRoot, 'session-a.tmp-111')
    fs.mkdirSync(staleTmp); fs.writeFileSync(path.join(staleTmp, 'opencode.db'), 'partial')
    ageEntry(staleTmp, 120_000)
    const freshTmp = path.join(stateRoot, 'session-b.tmp-222')
    fs.mkdirSync(freshTmp); ageEntry(freshTmp, 10_000)
    const aliveTmp = path.join(stateRoot, 'session-c.tmp-333')
    fs.mkdirSync(aliveTmp); ageEntry(aliveTmp, 120_000)
    const liveState = path.join(stateRoot, 'session-live')
    fs.mkdirSync(liveState); fs.writeFileSync(path.join(liveState, 'opencode.db'), 'db')
    const referencedEmpty = path.join(stateRoot, 'session-referenced')
    fs.mkdirSync(referencedEmpty)
    const goneEmpty = path.join(stateRoot, 'session-gone')
    fs.mkdirSync(goneEmpty)
    const strayFile = path.join(stateRoot, 'README.txt')
    fs.writeFileSync(strayFile, 'keep')
    const link = path.join(stateRoot, 'session-link.tmp-444')
    let linked = false
    try {
      fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
      linked = true
    } catch { /* symlink creation may be unavailable in a locked-down environment */ }

    const referenced = new Set(['session-referenced'])
    const report = await gcStateRoot(stateRoot, {
      now: NOW, ttlMs: TTL,
      isProcessAlive: (pid) => pid === 333,
      isSessionReferenced: async (name) => referenced.has(name),
    })
    const removedNames = report.removed.map((item) => item.name).sort()
    assert.deepEqual(removedNames, ['session-a.tmp-111', 'session-gone'])
    assert.equal(fs.existsSync(staleTmp), false)
    assert.equal(fs.existsSync(goneEmpty), false)
    for (const kept of [freshTmp, aliveTmp, liveState, referencedEmpty, strayFile]) {
      assert.equal(fs.existsSync(kept), true, 'must keep ' + path.basename(kept))
    }
    assert.equal(fs.readFileSync(path.join(outside, 'sentinel.txt'), 'utf8'), 'do-not-delete')
    if (linked) assert.equal(fs.existsSync(link), true)
    const reasons = Object.fromEntries(report.kept.map((item) => [item.name, item.reason]))
    assert.equal(reasons['session-b.tmp-222'], 'within-ttl')
    assert.equal(reasons['session-c.tmp-333'], 'owner-alive')
    assert.equal(reasons['session-live'], 'non-empty')
    assert.equal(reasons['session-referenced'], 'session-referenced')
    assert.equal(reasons['README.txt'], 'not-a-directory')
    if (linked) assert.equal(reasons['session-link.tmp-444'], 'symlink')
    assert.equal(report.failed.length, 0)
    // Without a session-reference resolver, empty session dirs fail closed (kept).
    fs.mkdirSync(path.join(stateRoot, 'session-no-resolver'))
    const conservative = await gcStateRoot(stateRoot, { now: NOW, ttlMs: TTL, isProcessAlive: () => false })
    assert.equal(conservative.removed.some((item) => item.name === 'session-no-resolver'), false)
    assert.equal(fs.existsSync(path.join(stateRoot, 'session-no-resolver')), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('O8: controlled cleanup deletes only when DSH session is absent AND no live handle exists; unknowns fail closed and cleanup failure is contained', async () => {
  const root = tmpRoot()
  const stateRoot = path.join(root, 'opencode-sessions')
  try {
    const makeState = (name) => {
      const dir = path.join(stateRoot, name)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'opencode.db'), 'sqlite')
      return dir
    }
    const deletable = makeState('session-delete')
    const live = makeState('session-live')
    const existing = makeState('session-exists')
    const unknown = makeState('session-unknown')
    const throwing = makeState('session-throwing')
    const failing = makeState('session-failing')

    const removed = await cleanupSessionState({ stateRoot, sessionId: 'session-delete', dshSessionExists: false, hasLiveHandle: false })
    assert.equal(removed.removed, true)
    assert.equal(fs.existsSync(deletable), false)

    const liveResult = await cleanupSessionState({ stateRoot, sessionId: 'session-live', dshSessionExists: false, hasLiveHandle: () => true })
    assert.equal(liveResult.removed, false)
    assert.equal(liveResult.kept, true)
    assert.equal(liveResult.reason, 'live-handle')
    assert.equal(fs.existsSync(live), true)

    const existsResult = await cleanupSessionState({ stateRoot, sessionId: 'session-exists', dshSessionExists: async () => true, hasLiveHandle: false })
    assert.equal(existsResult.removed, false)
    assert.equal(existsResult.reason, 'session-exists')
    assert.equal(fs.existsSync(existing), true)

    const unknownResult = await cleanupSessionState({ stateRoot, sessionId: 'session-unknown', dshSessionExists: false })
    assert.equal(unknownResult.removed, false)
    assert.equal(unknownResult.refused, true)
    assert.equal(unknownResult.code, 'STATE_GC_SESSION_UNKNOWN')
    assert.equal(fs.existsSync(unknown), true)

    // Predicates that do not return a definite boolean fail closed (no deletion).
    const undecidedResult = await cleanupSessionState({ stateRoot, sessionId: 'session-unknown', dshSessionExists: () => undefined, hasLiveHandle: false })
    assert.equal(undecidedResult.removed, false)
    assert.equal(undecidedResult.refused, true)
    assert.equal(undecidedResult.code, 'STATE_GC_SESSION_UNKNOWN')
    assert.equal(fs.existsSync(unknown), true)

    const throwingResult = await cleanupSessionState({
      stateRoot, sessionId: 'session-throwing',
      dshSessionExists: () => { throw new Error('session store unavailable') }, hasLiveHandle: false,
    })
    assert.equal(throwingResult.removed, false)
    assert.equal(throwingResult.refused, true)
    assert.equal(throwingResult.code, 'STATE_GC_SESSION_UNKNOWN')
    assert.equal(fs.existsSync(throwing), true)

    const missingResult = await cleanupSessionState({ stateRoot, sessionId: 'session-not-created', dshSessionExists: false, hasLiveHandle: false })
    assert.equal(missingResult.removed, false)
    assert.equal(missingResult.reason, 'state-dir-missing')

    // Best-effort: removal failure is reported, never thrown; caller can keep its main error.
    let attempts = 0
    const failed = await cleanupSessionState({
      stateRoot, sessionId: 'session-failing', dshSessionExists: false, hasLiveHandle: false,
      retries: 2, retryDelayMs: 0, sleep: async () => {},
      rmImpl: () => { attempts += 1; throw Object.assign(new Error('locked'), { code: 'EBUSY' }) },
    })
    assert.equal(failed.removed, false)
    assert.equal(failed.failed, true)
    assert.equal(failed.code, 'STATE_GC_REMOVE_FAILED')
    assert.equal(failed.attempts, 3)
    assert.equal(attempts, 3)
    assert.equal(fs.existsSync(failing), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('O8: controlled cleanup rejects path traversal and symlink escapes before deleting anything', async () => {
  const root = tmpRoot()
  const stateRoot = path.join(root, 'opencode-sessions')
  const outside = path.join(root, 'outside-victim')
  try {
    fs.mkdirSync(stateRoot, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'sentinel')
    assert.equal(resolveStateDir(stateRoot, 'session-ok'), path.join(path.resolve(stateRoot), 'session-ok'))
    for (const bad of ['../outside-victim', '..', '.', 'a/b', 'a\\b', '', 'session/../../outside-victim']) {
      assert.throws(() => resolveStateDir(stateRoot, bad), (error) => error?.code === 'STATE_GC_PATH_INVALID', 'should reject ' + JSON.stringify(bad))
    }
    const traversal = await cleanupSessionState({ stateRoot, sessionId: '../outside-victim', dshSessionExists: false, hasLiveHandle: false })
    assert.equal(traversal.removed, false)
    assert.equal(traversal.refused, true)
    assert.equal(traversal.code, 'STATE_GC_PATH_INVALID')
    assert.equal(fs.existsSync(path.join(outside, 'sentinel.txt')), true)

    const link = path.join(stateRoot, 'session-link')
    let linked = false
    try {
      fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
      linked = true
    } catch { /* platform without symlink permission */ }
    if (linked) {
      const symlinkResult = await cleanupSessionState({ stateRoot, sessionId: 'session-link', dshSessionExists: false, hasLiveHandle: false })
      assert.equal(symlinkResult.removed, false)
      assert.equal(symlinkResult.refused, true)
      assert.equal(symlinkResult.code, 'STATE_GC_PATH_INVALID')
      assert.equal(fs.existsSync(link), true, 'the link itself must not be removed')
      assert.equal(fs.existsSync(path.join(outside, 'sentinel.txt')), true, 'symlink target must stay intact')
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('O8: removal retries transient Windows handle errors (EBUSY) and stops after the retry budget; non-transient errors do not retry', async () => {
  const delays = []
  let calls = 0
  const flaky = await removeWithRetry('C:\\fake\\dir', {
    retries: 4, retryDelayMs: 25,
    sleep: async (ms) => { delays.push(ms) },
    rmImpl: () => { calls += 1; if (calls <= 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' }) },
  })
  assert.deepEqual(flaky, { removed: true, attempts: 3 })
  assert.deepEqual(delays, [25, 25])

  const nonTransientDelays = []
  let nonTransientCalls = 0
  const nonTransient = await removeWithRetry('C:\\fake\\dir', {
    retries: 4, retryDelayMs: 10,
    sleep: async (ms) => { nonTransientDelays.push(ms) },
    rmImpl: () => { nonTransientCalls += 1; throw Object.assign(new Error('invalid'), { code: 'EINVAL' }) },
  })
  assert.equal(nonTransient.removed, false)
  assert.equal(nonTransient.attempts, 1)
  assert.equal(nonTransient.error.code, 'EINVAL')
  assert.equal(nonTransientCalls, 1)
  assert.deepEqual(nonTransientDelays, [])

  const exhaustedDelays = []
  let exhaustedCalls = 0
  const exhausted = await removeWithRetry('C:\\fake\\dir', {
    retries: 2, retryDelayMs: 10,
    sleep: async (ms) => { exhaustedDelays.push(ms) },
    rmImpl: () => { exhaustedCalls += 1; throw Object.assign(new Error('still busy'), { code: 'EPERM' }) },
  })
  assert.equal(exhausted.removed, false)
  assert.equal(exhausted.attempts, 3)
  assert.equal(exhausted.error.code, 'EPERM')
  assert.equal(exhaustedCalls, 3)
  assert.deepEqual(exhaustedDelays, [10, 10])

  // A stateRoot GC with a persistently locked stale tmp dir reports failure and leaves the dir intact.
  const root = tmpRoot()
  try {
    const stateRoot = path.join(root, 'opencode-sessions')
    const locked = path.join(stateRoot, 'session-locked.tmp-777')
    fs.mkdirSync(locked, { recursive: true })
    ageEntry(locked, 120_000)
    const report = await gcStateRoot(stateRoot, {
      now: NOW, ttlMs: TTL, isProcessAlive: () => false, retries: 2, retryDelayMs: 5, sleep: async () => {},
      rmImpl: () => { throw Object.assign(new Error('handle held'), { code: 'EBUSY' }) },
    })
    assert.equal(report.removed.length, 0)
    assert.equal(report.failed.length, 1)
    assert.equal(report.failed[0].name, 'session-locked.tmp-777')
    assert.equal(report.failed[0].attempts, 3)
    assert.equal(report.failed[0].error.code, 'EBUSY')
    assert.equal(fs.existsSync(locked), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('O8: RuntimeLauncher.startupGc combines temp/state GC and skips this launcher\'s own active temp dirs', async () => {
  const root = tmpRoot()
  const tempRoot = path.join(root, 'tmp')
  const stateRoot = path.join(root, 'opencode-sessions')
  const launcher = new RuntimeLauncher({ tempRoot, now: () => NOW })
  try {
    fs.mkdirSync(stateRoot, { recursive: true })
    const stale = path.join(tempRoot, 'dsh-runtime-launch-stale')
    writeMarker(stale)
    const adapter = { requiresTempDir: true, buildLaunchConfig: () => ({ args: [], env: {}, files: [] }) }
    const activeSpec = launcher.prepareLaunch({
      runtimeId: 'fake', executable: process.execPath, adapter, sessionId: 'session-active',
      modelConfig: { providerId: 'p', modelId: 'm' }, runtimeConfig: {}, env: process.env,
    })
    // Make the active dir look stale on disk; the launcher's live tempDirs set must still protect it.
    writeMarker(activeSpec.tempDir, { createdAt: NOW - 600_000, pid: DEAD_PID })
    const staleTmp = path.join(stateRoot, 'session-x.tmp-555')
    fs.mkdirSync(staleTmp, { recursive: true }); ageEntry(staleTmp, 120_000)

    const report = await launcher.startupGc({
      stateRoot, ttlMs: TTL, isProcessAlive: () => false, isSessionReferenced: async () => false, sleep: async () => {},
    })
    assert.equal(report.ok, true)
    assert.deepEqual(report.tempDirs.removed.map((item) => item.name), ['dsh-runtime-launch-stale'])
    assert.equal(fs.existsSync(stale), false)
    assert.equal(fs.existsSync(activeSpec.tempDir), true)
    assert.ok(report.tempDirs.kept.some((item) => item.reason === 'active-launch'))
    assert.deepEqual(report.stateRoot.removed.map((item) => item.name), ['session-x.tmp-555'])
    assert.equal(fs.existsSync(staleTmp), false)
    launcher.cleanupSpec(activeSpec)
    assert.equal(fs.existsSync(activeSpec.tempDir), false)
  } finally {
    launcher.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('O8: plugin startup wires startup GC using an isolated gc.tempRoot/stateFile', { skip: hasDshPackages() ? false : 'DSH packages not available' }, async () => {
  const root = tmpRoot('dsh-gc-plugin-')
  const host = await createTestHost()
  try {
    const stateFile = path.join(root, 'runtimes.json')
    const stateRoot = path.join(root, 'opencode-sessions')
    const gcTempRoot = path.join(root, 'gc-temp')
    fs.mkdirSync(stateRoot, { recursive: true })
    fs.mkdirSync(gcTempRoot, { recursive: true })
    const old = Date.now() - 3_600_000
    const stale = path.join(gcTempRoot, 'dsh-runtime-launch-stale')
    writeMarker(stale, { createdAt: old })
    const fresh = path.join(gcTempRoot, 'dsh-runtime-launch-fresh')
    writeMarker(fresh, { createdAt: Date.now() })
    const unmarked = path.join(gcTempRoot, 'dsh-runtime-launch-unmarked')
    fs.mkdirSync(unmarked)
    const staleTmp = path.join(stateRoot, 'session-plugin.tmp-555')
    fs.mkdirSync(staleTmp, { recursive: true })
    const staleMoment = new Date(Date.now() - 3_600_000)
    fs.utimesSync(staleTmp, staleMoment, staleMoment)
    const emptyGone = path.join(stateRoot, 'session-empty-unreferenced')
    fs.mkdirSync(emptyGone)
    const nonEmpty = path.join(stateRoot, 'session-keep')
    fs.mkdirSync(nonEmpty); fs.writeFileSync(path.join(nonEmpty, 'opencode.db'), 'db')

    const mounted = await host.mountPlugin({
      management: {
        stateFile, autoDetectOnStart: false, console: { enabled: false },
        gc: { enabled: true, tempRoot: gcTempRoot, ttlMs: 60_000 },
      },
    })
    assert.equal(mounted.error, undefined)
    assert.equal(fs.existsSync(stale), false, 'stale marker-owned temp dir should be collected at plugin startup')
    assert.equal(fs.existsSync(fresh), true)
    assert.equal(fs.existsSync(unmarked), true)
    assert.equal(fs.existsSync(staleTmp), false, 'stale .tmp-<pid> state dir should be collected')
    assert.equal(fs.existsSync(emptyGone), false, 'unreferenced empty session dir should be collected')
    assert.equal(fs.existsSync(nonEmpty), true, 'non-empty session state must never be removed by startup GC')
    assert.equal(isValidMarkerFile(fresh), true)
  } finally {
    await host.dispose().catch(() => {})
    fs.rmSync(root, { recursive: true, force: true })
  }
})