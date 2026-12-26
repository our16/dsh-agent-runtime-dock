/**
 * Runtime compatibility gate for the DSH host.
 *
 * The Dock relies on DSH 0.3 internal contracts, so it must only load inside a
 * host whose core package version is within the supported compatibility range.
 * Detection prefers the running host install (DSH_INSTALL_DIR / app.asar) over
 * the resolved module copy so a host upgrade cannot be masked by the plugin's
 * own dependency tree. Unknown or unparseable versions fail closed.
 *
 * The upper bound uses `<0.4.0-0` so 0.4.0 prereleases are rejected as well.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hostPackageRoots } from './dsh-packages.mjs'
import { parseSemver, satisfiesRange } from './protocol.mjs'
import { DSH_COMPAT_RANGE } from './version-support.mjs'

export { DSH_COMPAT_RANGE }
export const DSH_CORE_PACKAGE = '@deepseek-ai/dsh-agent-loop'

export class DshHostVersionError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'DshHostVersionError'
    this.code = details.code ?? 'DSH_VERSION_UNSUPPORTED'
    this.details = {
      packageName: details.packageName ?? DSH_CORE_PACKAGE,
      hostVersion: details.hostVersion,
      range: details.range ?? DSH_COMPAT_RANGE,
      source: details.source,
      reason: details.reason,
    }
  }
}

function readPackageJson(packageJsonPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

function readPackageVersionNearEntry(entryUrl, packageName) {
  let current
  try {
    current = path.dirname(fileURLToPath(entryUrl))
  } catch {
    return undefined
  }
  while (true) {
    const packageJsonPath = path.join(current, 'package.json')
    const pkg = readPackageJson(packageJsonPath)
    if (pkg?.name === packageName && typeof pkg.version === 'string' && pkg.version.trim() !== '') {
      return { version: pkg.version, packageJsonPath }
    }
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/**
 * Locate the running host's DSH core version.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   resourcesPath?: string,
 *   resolveEntry?: (specifier: string) => string,
 * }} [options]
 */
export function resolveHostDshVersion(options = {}) {
  const packageName = options.packageName ?? DSH_CORE_PACKAGE
  const bareName = packageName.startsWith('@deepseek-ai/')
    ? packageName.slice('@deepseek-ai/'.length)
    : packageName

  let brokenHostInstall = false
  for (const root of hostPackageRoots(options)) {
    const packageJsonPath = path.join(root, bareName, 'package.json')
    if (!fs.existsSync(packageJsonPath)) continue
    const pkg = readPackageJson(packageJsonPath)
    if (pkg?.name === packageName && typeof pkg.version === 'string' && pkg.version.trim() !== '') {
      return { version: pkg.version, packageName, source: 'host-install', packageJsonPath }
    }
    brokenHostInstall = true
  }
  if (brokenHostInstall) {
    return { version: undefined, packageName, source: 'host-install', invalidManifest: true }
  }

  let entryUrl
  try {
    entryUrl = options.resolveEntry !== undefined
      ? options.resolveEntry(packageName)
      : import.meta.resolve(packageName)
  } catch {
    entryUrl = undefined
  }
  if (typeof entryUrl === 'string') {
    const found = readPackageVersionNearEntry(entryUrl, packageName)
    if (found !== undefined) {
      return {
        version: found.version,
        packageName,
        source: 'resolved-module',
        packageJsonPath: found.packageJsonPath,
      }
    }
  }
  return { version: undefined, packageName, source: 'unresolved' }
}

/** Evaluate host compatibility without throwing. */
export function inspectDshCompatibility(options = {}) {
  const range = options.range ?? DSH_COMPAT_RANGE
  const host = options.hostVersion !== undefined
    ? {
        version: options.hostVersion,
        packageName: options.packageName ?? DSH_CORE_PACKAGE,
        source: 'explicit',
      }
    : resolveHostDshVersion(options)
  const parsed = parseSemver(host.version)
  let reason
  if (parsed === null) reason = 'unknown-version'
  else if (!satisfiesRange(host.version, range)) reason = 'out-of-range'
  return {
    ...host,
    range,
    compatible: reason === undefined,
    ...(reason === undefined ? {} : { reason }),
  }
}

/** Throw unless the running DSH host is inside the supported range. */
export function assertDshHostCompatible(options = {}) {
  const result = inspectDshCompatibility(options)
  if (result.compatible) return result
  const unknown = result.reason === 'unknown-version'
  const code = unknown ? 'DSH_VERSION_UNKNOWN' : 'DSH_VERSION_UNSUPPORTED'
  const found = result.version === undefined
    ? 'an unknown version'
    : `version "${String(result.version)}"`
  throw new DshHostVersionError(
    `dsh-agent-runtime-dock cannot load: ${result.packageName} ${found} is not supported (required range: ${result.range})`,
    { ...result, hostVersion: result.version, code },
  )
}
