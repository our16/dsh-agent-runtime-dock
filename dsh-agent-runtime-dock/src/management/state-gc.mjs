/**
 * State GC — safe, ownership-based cleanup for plugin temp and OpenCode state dirs.
 *
 * Safety invariants:
 *   - A temp dir is only deleted when it carries a valid ownership marker written
 *     by this plugin, is older than the TTL, and its owner process is gone.
 *   - Unmarked / foreign / fresh / owner-alive dirs are never deleted.
 *   - State `.tmp-<pid>` dirs are only deleted when older than the TTL and their
 *     creating process is gone; non-empty session state dirs are never removed by
 *     startup GC; empty session dirs are removed only when a resolver explicitly
 *     reports them unreferenced by any DSH Session or live handle.
 *   - All deletions stay inside the provided root; symlinks/junctions are never
 *     followed or removed. Cleanup is best-effort and reports failures without
 *     throwing into the caller's main error path.
 *   - Windows transient handle errors (EBUSY/EPERM/EACCES/ENOTEMPTY) are retried.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const OWNERSHIP_MARKER_FILE = '.dsh-runtime-dock-owner.json'
export const OWNERSHIP_SCHEMA_VERSION = 1
export const OWNERSHIP_PLUGIN = 'agent-runtime-dock'
export const DEFAULT_GC_TTL_MS = 60 * 60 * 1000
export const DEFAULT_GC_RETRIES = 4
export const DEFAULT_GC_RETRY_DELAY_MS = 100
// RuntimeLauncher.createTempDir() creates every temp dir with this prefix.
// Limiting the startup scan to it avoids enumerating the whole OS temp dir
// (tens of thousands of unrelated entries) on every DSH start.
const LAUNCHER_TEMP_DIR_PREFIX = 'dsh-runtime-launch-'
const TRANSIENT_REMOVE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE'])

export class StateGcError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'StateGcError'
    this.code = code
    this.details = details
  }
}

function isNonEmptyString(value) { return typeof value === 'string' && value.length > 0 }
function errorInfo(error) {
  return { code: typeof error?.code === 'string' ? error.code : undefined, message: String(error?.message ?? error).slice(0, 300) }
}

/** Non-reversible short digest; the raw session id never enters a marker. */
export function digestSessionId(sessionId) {
  if (!isNonEmptyString(sessionId)) return null
  return crypto.createHash('sha256').update(String(sessionId), 'utf8').digest('hex').slice(0, 16)
}

/** Build the non-sensitive ownership marker payload for a temp dir. */
export function buildOwnershipMarker(options = {}) {
  const pid = options.pid ?? process.pid
  const createdAt = options.createdAt ?? Date.now()
  return {
    schema: OWNERSHIP_SCHEMA_VERSION,
    plugin: OWNERSHIP_PLUGIN,
    pid,
    createdAt,
    sessionIdDigest: digestSessionId(options.sessionId),
  }
}

/** Write the ownership marker into a launcher temp dir (no secrets, no raw ids). */
export function writeOwnershipMarker(dir, options = {}) {
  if (!isNonEmptyString(dir)) throw new StateGcError('STATE_GC_PATH_INVALID', 'ownership marker requires a directory')
  const marker = buildOwnershipMarker(options)
  const markerPath = path.join(dir, OWNERSHIP_MARKER_FILE)
  fs.writeFileSync(markerPath, JSON.stringify(marker) + '\n', { encoding: 'utf8', mode: 0o600 })
  try { fs.chmodSync(markerPath, 0o600) } catch { /* Windows */ }
  return marker
}

/** Process liveness probe with conservative EPERM handling and PID-reuse safety. */
export function isProcessAliveDefault(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Remove a path with bounded retries for transient Windows handle errors.
 * Never throws; returns an outcome the GC can report.
 */
export async function removeWithRetry(target, options = {}) {
  if (!isNonEmptyString(target)) return { removed: false, attempts: 0, error: { message: 'invalid target' } }
  const retries = Number.isSafeInteger(options.retries) && options.retries >= 0 ? options.retries : DEFAULT_GC_RETRIES
  const retryDelayMs = Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 0 ? options.retryDelayMs : DEFAULT_GC_RETRY_DELAY_MS
  const rmImpl = typeof options.rmImpl === 'function' ? options.rmImpl : (p, o) => fs.rmSync(p, o)
  const sleep = typeof options.sleep === 'function' ? options.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const transientCodes = options.transientCodes instanceof Set ? options.transientCodes : TRANSIENT_REMOVE_CODES
  let attempts = 0
  let lastError
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    attempts += 1
    try {
      rmImpl(target, { recursive: true, force: true, maxRetries: 0 })
      return { removed: true, attempts }
    } catch (error) {
      lastError = error
      const transient = transientCodes.has(error?.code)
      if (!transient || attempt >= retries) break
      try { await sleep(retryDelayMs) } catch { /* ignore sleep failure */ }
    }
  }
  return { removed: false, attempts, error: errorInfo(lastError) }
}

function isDirectoryNotSymlink(target) {
  try {
    const stat = fs.lstatSync(target)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch { return false }
}

function readMarker(tempRoot, name) {
  const dir = path.join(tempRoot, name)
  const markerPath = path.join(dir, OWNERSHIP_MARKER_FILE)
  let stat
  try { stat = fs.lstatSync(markerPath) } catch { return { reason: 'no-marker' } }
  if (stat.isSymbolicLink() || !stat.isFile()) return { reason: 'marker-invalid' }
  let marker
  try { marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) } catch { return { reason: 'marker-invalid' } }
  if (marker === null || typeof marker !== 'object' || Array.isArray(marker)) return { reason: 'marker-invalid' }
  if (marker.plugin !== OWNERSHIP_PLUGIN) return { reason: 'foreign-plugin' }
  if (marker.schema !== OWNERSHIP_SCHEMA_VERSION) return { reason: 'marker-invalid' }
  if (!Number.isSafeInteger(marker.pid) || marker.pid <= 0) return { reason: 'marker-invalid' }
  if (!Number.isFinite(marker.createdAt) || marker.createdAt <= 0) return { reason: 'marker-invalid' }
  return { marker, dir }
}

function emptyReport() { return { scanned: 0, removed: [], kept: [], failed: [] } }

/**
 * Startup GC for launcher temp dirs. Only marker-owned stale dirs whose owner
 * process is gone are removed. Everything else is reported as kept.
 */
export async function gcStaleTempDirs(tempRoot, options = {}) {
  const report = emptyReport()
  if (!isNonEmptyString(tempRoot)) return report
  const root = path.resolve(tempRoot)
  if (!isDirectoryNotSymlink(root)) return report
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : DEFAULT_GC_TTL_MS
  const now = typeof options.now === 'function' ? options.now() : (options.now ?? Date.now())
  const isProcessAlive = typeof options.isProcessAlive === 'function' ? options.isProcessAlive : isProcessAliveDefault
  const skip = new Set()
  for (const dir of options.skipTempDirs ?? []) {
    if (isNonEmptyString(dir)) skip.add(path.resolve(dir))
  }
  let entries
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return report }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (!entry.name.startsWith(LAUNCHER_TEMP_DIR_PREFIX)) continue
    const dir = path.resolve(root, entry.name)
    if (dir === root || !dir.startsWith(root + path.sep)) continue
    if (!isDirectoryNotSymlink(dir)) { report.kept.push({ name: entry.name, reason: 'symlink' }); continue }
    report.scanned += 1
    if (skip.has(dir)) { report.kept.push({ name: entry.name, reason: 'active-launch' }); continue }
    const read = readMarker(root, entry.name)
    if (read.reason !== undefined) { report.kept.push({ name: entry.name, reason: read.reason }); continue }
    const { marker } = read
    let alive = true
    try { alive = isProcessAlive(marker.pid) !== false } catch { alive = true }
    if (alive) { report.kept.push({ name: entry.name, reason: 'owner-alive', pid: marker.pid }); continue }
    const ageMs = now - marker.createdAt
    if (!(ageMs > ttlMs)) { report.kept.push({ name: entry.name, reason: 'within-ttl', ageMs }); continue }
    const result = await removeWithRetry(dir, options)
    if (result.removed) report.removed.push({ name: entry.name, pid: marker.pid, ageMs, attempts: result.attempts })
    else report.failed.push({ name: entry.name, pid: marker.pid, ageMs, attempts: result.attempts, error: result.error })
  }
  return report
}

/**
 * Startup GC for the plugin-owned OpenCode state root.
 *   - `<session>.tmp-<pid>`: stale (TTL exceeded) and creator process gone.
 *   - non-empty session state dirs: never removed here (only controlled cleanup).
 *   - empty session dirs: removed only when isSessionReferenced(name) === false.
 */
export async function gcStateRoot(stateRoot, options = {}) {
  const report = emptyReport()
  if (!isNonEmptyString(stateRoot)) return report
  const root = path.resolve(stateRoot)
  if (!isDirectoryNotSymlink(root)) return report
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : DEFAULT_GC_TTL_MS
  const now = typeof options.now === 'function' ? options.now() : (options.now ?? Date.now())
  const isProcessAlive = typeof options.isProcessAlive === 'function' ? options.isProcessAlive : isProcessAliveDefault
  let entries
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return report }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) { report.kept.push({ name: entry.name, reason: 'symlink' }); continue }
    if (!entry.isDirectory()) { report.kept.push({ name: entry.name, reason: 'not-a-directory' }); continue }
    const dir = path.resolve(root, entry.name)
    if (dir === root || !dir.startsWith(root + path.sep)) { report.kept.push({ name: entry.name, reason: 'path-outside-root' }); continue }
    if (!isDirectoryNotSymlink(dir)) { report.kept.push({ name: entry.name, reason: 'symlink' }); continue }
    report.scanned += 1
    const tmpMatch = /^(.+)\.tmp-(\d+)$/.exec(entry.name)
    if (tmpMatch !== null) {
      const pid = Number(tmpMatch[2])
      let mtimeMs
      try { mtimeMs = fs.lstatSync(dir).mtimeMs } catch { report.kept.push({ name: entry.name, reason: 'stat-failed' }); continue }
      const ageMs = now - mtimeMs
      if (!(ageMs > ttlMs)) { report.kept.push({ name: entry.name, reason: 'within-ttl', ageMs }); continue }
      let alive = true
      try { alive = isProcessAlive(pid) !== false } catch { alive = true }
      if (alive) { report.kept.push({ name: entry.name, reason: 'owner-alive', pid }); continue }
      const result = await removeWithRetry(dir, options)
      if (result.removed) report.removed.push({ name: entry.name, kind: 'tmp', pid, ageMs, attempts: result.attempts })
      else report.failed.push({ name: entry.name, kind: 'tmp', pid, ageMs, attempts: result.attempts, error: result.error })
      continue
    }
    let children
    try { children = fs.readdirSync(dir) } catch { report.kept.push({ name: entry.name, reason: 'read-failed' }); continue }
    if (children.length > 0) { report.kept.push({ name: entry.name, reason: 'non-empty', entries: children.length }); continue }
    let referenced = true
    if (typeof options.isSessionReferenced === 'function') {
      try { referenced = (await options.isSessionReferenced(entry.name)) !== false } catch { referenced = true }
    }
    if (referenced) { report.kept.push({ name: entry.name, reason: 'session-referenced' }); continue }
    const result = await removeWithRetry(dir, options)
    if (result.removed) report.removed.push({ name: entry.name, kind: 'empty-session-dir', attempts: result.attempts })
    else report.failed.push({ name: entry.name, kind: 'empty-session-dir', attempts: result.attempts, error: result.error })
  }
  return report
}

/** Run both startup GC phases; failures are contained per directory. */
export async function runStartupGc(options = {}) {
  const tempRoot = options.tempRoot
  const stateRoot = options.stateRoot
  const tempDirs = await gcStaleTempDirs(tempRoot, options)
  const state = stateRoot === undefined ? emptyReport() : await gcStateRoot(stateRoot, options)
  return { ok: tempDirs.failed.length === 0 && state.failed.length === 0, tempDirs, stateRoot: state }
}

/**
 * Resolve one session's state dir under stateRoot. Rejects traversal inputs:
 * raw CRUD ids with separators, '.'/'..', empty names, or anything resolving
 * outside stateRoot. Mirrors the Driver's allowlisted character replacement.
 */
export function resolveStateDir(stateRoot, sessionId) {
  if (!isNonEmptyString(stateRoot)) throw new StateGcError('STATE_GC_PATH_INVALID', 'stateRoot is required')
  if (!isNonEmptyString(sessionId)) throw new StateGcError('STATE_GC_PATH_INVALID', 'sessionId is required')
  if (/[\\/\0]/.test(sessionId) || sessionId === '.' || sessionId === '..') {
    throw new StateGcError('STATE_GC_PATH_INVALID', 'refusing a session id that could escape the state root')
  }
  const name = sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
  if (name.length === 0 || name === '.' || name === '..') throw new StateGcError('STATE_GC_PATH_INVALID', 'invalid state dir name')
  const root = path.resolve(stateRoot)
  const candidate = path.resolve(root, name)
  if (candidate === root || !candidate.startsWith(root + path.sep)) throw new StateGcError('STATE_GC_PATH_INVALID', 'state dir resolves outside the state root')
  return candidate
}

function realPathInside(root, target) {
  const rootReal = fs.realpathSync(root)
  const targetReal = fs.realpathSync(target)
  const norm = (value) => process.platform === 'win32' ? value.toLowerCase() : value
  const rootNorm = norm(rootReal)
  const targetNorm = norm(targetReal)
  return targetNorm !== rootNorm && targetNorm.startsWith(rootNorm + path.sep)
}

async function resolveFlag(value, sessionId) {
  if (typeof value === 'function') {
    const result = await value(sessionId)
    return typeof result === 'boolean' ? result : undefined
  }
  if (typeof value === 'boolean') return value
  return undefined
}

/**
 * Controlled cleanup entry for one session state dir.
 * Deletes ONLY when the caller proves both: no live handle and the DSH Session
 * no longer exists. Unknown predicates fail closed. Never throws for FS/path
 * failures; returns a report the caller can log without masking its main error.
 */
export async function cleanupSessionState(options = {}) {
  const sessionId = options.sessionId
  const report = { sessionId, removed: false, refused: false, stateDir: undefined }
  let stateDir
  try { stateDir = resolveStateDir(options.stateRoot, sessionId) } catch (error) {
    return { ...report, refused: true, code: error?.code ?? 'STATE_GC_PATH_INVALID', error: String(error?.message ?? error) }
  }
  report.stateDir = stateDir
  try {
    let live
    let exists
    try {
      live = await resolveFlag(options.hasLiveHandle ?? options.liveHandle ?? options.isLiveHandle, sessionId)
      exists = await resolveFlag(options.dshSessionExists ?? options.sessionExists, sessionId)
    } catch {
      return { ...report, refused: true, code: 'STATE_GC_SESSION_UNKNOWN', error: 'session reference predicate failed' }
    }
    if (live === undefined || exists === undefined) {
      return { ...report, refused: true, code: 'STATE_GC_SESSION_UNKNOWN', error: 'hasLiveHandle and dshSessionExists must both be explicitly resolved (boolean or function)' }
    }
    if (live) return { ...report, kept: true, reason: 'live-handle' }
    if (exists) return { ...report, kept: true, reason: 'session-exists' }
    let rootStat
    try { rootStat = fs.lstatSync(path.resolve(options.stateRoot)) } catch { return { ...report, kept: true, reason: 'state-root-missing' } }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { ...report, refused: true, code: 'STATE_GC_PATH_INVALID', error: 'state root is not a real directory' }
    let dirStat
    try { dirStat = fs.lstatSync(stateDir) } catch (error) {
      if (error?.code === 'ENOENT') return { ...report, kept: true, reason: 'state-dir-missing' }
      return { ...report, failed: true, code: 'STATE_GC_REMOVE_FAILED', error: errorInfo(error) }
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { ...report, refused: true, code: 'STATE_GC_PATH_INVALID', error: 'state dir is a symlink or not a directory' }
    let inside = false
    try { inside = realPathInside(options.stateRoot, stateDir) } catch { inside = false }
    if (!inside) return { ...report, refused: true, code: 'STATE_GC_PATH_INVALID', error: 'state dir real path is outside the state root' }
    const result = await removeWithRetry(stateDir, options)
    if (result.removed) return { ...report, removed: true, attempts: result.attempts }
    return { ...report, failed: true, code: 'STATE_GC_REMOVE_FAILED', attempts: result.attempts, error: result.error }
  } catch (error) {
    return { ...report, failed: true, code: 'STATE_GC_REMOVE_FAILED', error: errorInfo(error) }
  }
}
