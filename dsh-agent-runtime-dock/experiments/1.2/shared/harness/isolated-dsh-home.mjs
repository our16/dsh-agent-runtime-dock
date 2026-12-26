/**
 * Isolated temporary DSH_HOME harness for 1.2 spikes.
 *
 * The harness never mutates process.env and never reads/writes the real
 * `~/.dsh` profile or persisted credentials. All paths are created under the
 * OS temporary directory and removed on cleanup. Path guards are pure path
 * checks so a production path can be rejected without touching it.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export class IsolatedHomeViolationError extends Error {
  constructor(message) {
    super(message)
    this.name = 'IsolatedHomeViolationError'
    this.code = 'DSH_HOME_NOT_ISOLATED'
  }
}

function comparable(value, platform = process.platform) {
  const normalized = path.resolve(value)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

function stripTrailingSeparator(value) {
  const root = path.parse(value).root
  return value.length > root.length ? value.replace(/[\\/]+$/, '') : value
}

export function isPathInside(candidate, root, { allowEqual = true } = {}) {
  const candidateCmp = comparable(candidate)
  const rootCmp = stripTrailingSeparator(comparable(root))
  if (candidateCmp === rootCmp) return allowEqual
  const rel = path.relative(rootCmp, candidateCmp)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

export function productionDshRoots(options = {}) {
  const roots = []
  const home = options.userHome ?? os.homedir()
  if (typeof home === 'string' && home.length > 0) {
    roots.push(path.resolve(home, '.dsh'))
  }
  const envHome = options.envDshHome ?? process.env.DSH_HOME
  if (typeof envHome === 'string' && envHome.trim().length > 0) {
    roots.push(path.resolve(envHome))
  }
  return [...new Set(roots)]
}

/**
 * Reject the real user `.dsh`/profile tree and any non-temp DSH_HOME.
 * Throws before filesystem access.
 */
export function assertSafeDshHomePath(candidate, options = {}) {
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    throw new IsolatedHomeViolationError('isolated DSH_HOME path must be a non-empty string')
  }
  const resolved = path.resolve(candidate)
  for (const forbidden of productionDshRoots(options)) {
    if (isPathInside(resolved, forbidden) || isPathInside(forbidden, resolved)) {
      throw new IsolatedHomeViolationError('refusing to use the production ~/.dsh profile or production DSH_HOME')
    }
  }
  const tempBase = path.resolve(options.tempBase ?? os.tmpdir())
  if (!isPathInside(tempBase, os.tmpdir(), { allowEqual: true }) && options.allowNonTempBase !== true) {
    throw new IsolatedHomeViolationError('isolated temp base must itself be under the OS temp directory')
  }
  if (!isPathInside(resolved, tempBase, { allowEqual: false })) {
    throw new IsolatedHomeViolationError('isolated DSH_HOME must be inside the OS temporary directory')
  }
  return resolved
}

export function redactTempPath(targetPath, root) {
  if (typeof targetPath !== 'string' || typeof root !== 'string') return '<temp-root>'
  const absoluteTarget = path.resolve(targetPath)
  const absoluteRoot = path.resolve(root)
  const relative = path.relative(absoluteRoot, absoluteTarget)
  if (relative === '') return '<temp-root>'
  if (relative.startsWith('..') || path.isAbsolute(relative)) return '<outside-temp-root>'
  return path.join('<temp-root>', relative).replace(/\\/g, '/')
}

/**
 * Create a fresh isolated temporary DSH home and child-only env snapshot.
 *
 * @param {{ userHome?: string, tempBase?: string, envDshHome?: string }} options
 */
export function createIsolatedDshHome(options = {}) {
  const tempBase = path.resolve(options.tempBase ?? os.tmpdir())
  assertSafeDshHomePath(path.join(tempBase, 'probe-placeholder'), options)
  const root = fs.mkdtempSync(path.join(tempBase, 'dsh-spike-1.2-'))
  const home = assertSafeDshHomePath(path.join(root, 'dsh-home'), options)
  const paths = {
    root,
    home,
    sessions: path.join(home, 'sessions'),
    profiles: path.join(home, 'profiles'),
    xdgConfig: path.join(root, 'xdg', 'config'),
    xdgData: path.join(root, 'xdg', 'data'),
    xdgCache: path.join(root, 'xdg', 'cache'),
    xdgState: path.join(root, 'xdg', 'state'),
  }
  for (const directory of [home, paths.sessions, paths.profiles, paths.xdgConfig, paths.xdgData, paths.xdgCache, paths.xdgState]) {
    fs.mkdirSync(directory, { recursive: true })
  }

  const env = Object.freeze({
    ...process.env,
    DSH_HOME: home,
    DSH_SPIKE_ISOLATED: '1',
    DSH_SPIKE_TEMP_ROOT: root,
    XDG_CONFIG_HOME: paths.xdgConfig,
    XDG_DATA_HOME: paths.xdgData,
    XDG_CACHE_HOME: paths.xdgCache,
    XDG_STATE_HOME: paths.xdgState,
  })

  let cleaned = false

  const assertInside = (candidate) => {
    if (typeof candidate !== 'string' || candidate.length === 0) {
      throw new IsolatedHomeViolationError('path must be a non-empty string')
    }
    if (!isPathInside(path.resolve(candidate), root, { allowEqual: true })) {
      throw new IsolatedHomeViolationError('path escapes the isolated temporary spike root')
    }
    return path.resolve(candidate)
  }

  const cleanup = () => {
    if (cleaned) return true
    assertSafeDshHomePath(home, options)
    if (!isPathInside(root, os.tmpdir(), { allowEqual: false })) {
      throw new IsolatedHomeViolationError('refusing to clean up a path outside the OS temporary directory')
    }
    if (!isPathInside(home, root, { allowEqual: false })) {
      throw new IsolatedHomeViolationError('refusing to clean up an invalid isolated home')
    }
    fs.rmSync(root, { recursive: true, force: true })
    cleaned = true
    return true
  }

  return {
    root,
    home,
    paths,
    env,
    childEnv() {
      return { ...env }
    },
    assertInside,
    redact(candidate) {
      return redactTempPath(candidate, root)
    },
    cleanup,
    get cleaned() {
      return cleaned
    },
  }
}
