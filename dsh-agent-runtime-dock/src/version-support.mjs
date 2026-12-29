/**
 * Supported host / CLI version ranges shared by the DSH host gate, driver
 * manifests, management health evaluation and the UI surfaces.
 *
 * Ranges are intentionally conservative: a version is advertised as supported
 * only inside the compatibility window that has actually been verified.
 */

import { parseSemver, satisfiesRange } from './protocol.mjs'

export const DSH_COMPAT_RANGE = '>=0.4.0-rc.1 <0.5.0-0'
export const DSH_TESTED_VERSIONS = Object.freeze(['0.4.0-rc.1'])

export const DSH_VERSION_SUPPORT = Object.freeze({
  label: 'DSH Host',
  range: DSH_COMPAT_RANGE,
  minVersion: '0.4.0-rc.1',
  testedVersions: DSH_TESTED_VERSIONS,
  verified: true,
})

export const CLAUDE_VERSION_SUPPORT = Object.freeze({
  label: 'Claude Code',
  // Version ranges are informational only: any callable Claude Code/SDK is
  // accepted; testedVersions records the version used for acceptance.
  range: '>=0.0.0',
  minVersion: '0.0.0',
  testedVersions: Object.freeze(['2.1.358']),
  verified: true,
})

export const OPENCODE_VERSION_SUPPORT = Object.freeze({
  label: 'OpenCode',
  // Version ranges are informational only: the bundled SDK (or a detected CLI)
  // is invoked whenever available; testedVersions records the acceptance version.
  range: '>=0.0.0',
  minVersion: '0.0.0',
  testedVersions: Object.freeze(['2.6.7']),
  verified: true,
})

export const PI_VERSION_SUPPORT = Object.freeze({
  label: 'Pi',
  range: null,
  minVersion: null,
  testedVersions: Object.freeze([]),
  verified: false,
  note: 'Pi Driver 尚未实现，当前不支持任何版本',
})

export const RUNTIME_VERSION_SUPPORT = Object.freeze({
  'claude-code': CLAUDE_VERSION_SUPPORT,
  opencode: OPENCODE_VERSION_SUPPORT,
  pi: PI_VERSION_SUPPORT,
})

const DRIVER_VERSION_SUPPORT = Object.freeze({
  native: DSH_VERSION_SUPPORT,
  'dsh-native': DSH_VERSION_SUPPORT,
  claude: CLAUDE_VERSION_SUPPORT,
  'claude-code': CLAUDE_VERSION_SUPPORT,
  opencode: OPENCODE_VERSION_SUPPORT,
  pi: PI_VERSION_SUPPORT,
})

function normalizeSupport(support) {
  if (support === null || typeof support !== 'object' || Array.isArray(support)) return undefined
  const range = typeof support.range === 'string' && support.range.trim() !== '' ? support.range.trim() : undefined
  const minVersion = typeof support.minVersion === 'string' && parseSemver(support.minVersion) !== null
    ? support.minVersion
    : undefined
  const testedVersions = Array.isArray(support.testedVersions)
    ? support.testedVersions.filter((item) => typeof item === 'string' && item.trim() !== '')
    : []
  const verified = support.verified !== false
  if (range === undefined && minVersion === undefined && verified) return undefined
  return {
    ...(typeof support.label === 'string' && support.label.length > 0 ? { label: support.label } : {}),
    range: range ?? (minVersion !== undefined ? `>=${minVersion}` : null),
    minVersion: minVersion ?? null,
    testedVersions,
    verified,
    ...(typeof support.note === 'string' && support.note.length > 0 ? { note: support.note } : {}),
  }
}

export function cloneVersionSupport(support) {
  const normalized = normalizeSupport(support)
  if (normalized === undefined) return undefined
  return {
    ...normalized,
    testedVersions: [...normalized.testedVersions],
  }
}

/** Derive normalized support metadata from a runtime definition or manifest. */
export function versionSupportForRuntime(runtime) {
  if (runtime === null || typeof runtime !== 'object') return undefined
  if (runtime.versionSupport !== undefined) return normalizeSupport(runtime.versionSupport)
  if (
    runtime.supportedVersionRange !== undefined ||
    runtime.supportedRange !== undefined ||
    runtime.testedVersions !== undefined ||
    runtime.minVersion !== undefined
  ) {
    return normalizeSupport({
      label: runtime.name ?? runtime.label,
      range: runtime.supportedRange ?? runtime.supportedVersionRange,
      minVersion: runtime.minVersion,
      testedVersions: runtime.testedVersions,
      verified: runtime.verified,
    })
  }
  return undefined
}

/** Derive normalized support metadata for a registered Driver manifest. */
export function versionSupportForDriver(driverId, manifest) {
  const runtime = manifest?.runtime ?? {}
  const runtimeKind = typeof runtime.kind === 'string' ? runtime.kind : undefined
  const known = DRIVER_VERSION_SUPPORT[driverId] ?? (runtimeKind === undefined ? undefined : DRIVER_VERSION_SUPPORT[runtimeKind])
  if (known !== undefined) {
    const normalized = normalizeSupport(known)
    return normalized === undefined ? undefined : { ...normalized, testedVersions: [...normalized.testedVersions] }
  }
  return versionSupportForRuntime({
    ...runtime,
    label: manifest?.displayName ?? manifest?.name ?? driverId,
  })
}

/**
 * Evaluate a detected CLI version against support metadata.
 *
 * `compatible` is `null` when no version could be detected, `false` when the
 * version is out of range (or the runtime is explicitly unverified), and
 * `true` only inside the declared supported range.
 */
export function evaluateVersionSupport(version, support) {
  const normalized = normalizeSupport(support)
  if (normalized === undefined) return undefined
  const actualVersion = typeof version === 'string' && version.trim() !== '' ? version.trim() : null
  const base = {
    ...(normalized.label === undefined ? {} : { label: normalized.label }),
    supportedRange: normalized.range,
    minVersion: normalized.minVersion,
    testedVersions: [...normalized.testedVersions],
    verified: normalized.verified,
    ...(normalized.note === undefined ? {} : { note: normalized.note }),
    actualVersion,
  }
  if (!normalized.verified) {
    return {
      ...base,
      compatible: false,
      status: 'unverified',
      tested: false,
      message: `${normalized.label ?? 'Runtime'} 尚未实现或尚未验证，当前不适配任何版本`,
    }
  }
  if (normalized.range === null) {
    return {
      ...base,
      compatible: null,
      status: 'unknown',
      tested: false,
      message: '未声明支持版本范围',
    }
  }
  if (actualVersion === null || parseSemver(actualVersion) === null) {
    return {
      ...base,
      compatible: null,
      status: 'unknown',
      tested: false,
      message: '无法检测 CLI 版本，无法确认是否适配',
    }
  }
  if (!satisfiesRange(actualVersion, normalized.range)) {
    return {
      ...base,
      compatible: false,
      status: 'incompatible',
      tested: false,
      message: `当前版本 v${actualVersion} 超出支持范围（${normalized.range}），此版本不适配`,
    }
  }
  const tested = normalized.testedVersions.includes(actualVersion)
  return {
    ...base,
    compatible: true,
    status: tested ? 'supported' : 'compatible',
    tested,
    message: tested
      ? `当前版本 v${actualVersion} 在支持范围内（已实机验证）`
      : `当前版本 v${actualVersion} 在支持范围内（该版本未单独实机验证）`,
  }
}
