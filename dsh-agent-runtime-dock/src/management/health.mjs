/**
 * Runtime health state machine.
 *
 * The eight public states deliberately separate installation, executability,
 * authentication and model compatibility. A file merely existing is never
 * reported as `ready`.
 */

import {
  cloneVersionSupport,
  evaluateVersionSupport,
  versionSupportForRuntime,
} from '../version-support.mjs'

export const RUNTIME_STATUS = Object.freeze({
  NOT_INSTALLED: 'not_installed',
  DETECTED: 'detected',
  VERSION_INCOMPATIBLE: 'version_incompatible',
  AUTHENTICATION_UNKNOWN: 'authentication_unknown',
  AUTHENTICATION_REQUIRED: 'authentication_required',
  MODEL_INCOMPATIBLE: 'model_incompatible',
  READY: 'ready',
  RUNTIME_ERROR: 'runtime_error',
})

export const RUNTIME_STATUSES = Object.freeze(Object.values(RUNTIME_STATUS))

function normalizeAuth(auth) {
  if (auth === 'authenticated' || auth === 'required' || auth === 'unknown') return auth
  if (auth !== null && typeof auth === 'object') {
    if (auth.status === 'authenticated' || auth.status === 'required' || auth.status === 'unknown') {
      return auth.status
    }
  }
  return 'unknown'
}

function normalizeModelCompatibility(model) {
  if (model === null || typeof model !== 'object') {
    return { status: 'pending', reasons: [{ code: 'MODEL_NOT_CHECKED', message: 'model compatibility has not been checked yet' }] }
  }
  const status = model.status ?? (model.compatible === true ? 'compatible' : model.compatible === false ? 'incompatible' : 'pending')
  return {
    status,
    reasons: Array.isArray(model.reasons) ? model.reasons : [],
    checks: model.checks,
    ...(model.adapterVerified === undefined ? {} : { adapterVerified: model.adapterVerified }),
    ...(model.unverifiedReason === undefined ? {} : { unverifiedReason: model.unverifiedReason }),
  }
}

/**
 * @param {{
 *   runtime: object,
 *   config?: object,
 *   discovery: object,
 *   probe?: object,
 *   version?: string,
 *   auth?: 'authenticated'|'required'|'unknown'|{status:string},
 *   model?: {status:'compatible'|'incompatible'|'pending'|'error', reasons?: object[], checks?: object[]},
 *   driverRegistered?: boolean,
 *   now?: () => number,
 * }} input
 */
export function evaluateRuntimeHealth(input) {
  const runtime = input.runtime
  const config = input.config ?? {}
  const discovery = input.discovery
  const probe = input.probe
  const versionSupport = cloneVersionSupport(runtime.versionSupport ?? versionSupportForRuntime(runtime))
  let versionCompatibility = versionSupport === undefined
    ? undefined
    : evaluateVersionSupport(input.version, versionSupport)
  const reasons = []
  const checks = {
    installed: false,
    executable: false,
    version: false,
    authentication: { status: normalizeAuth(input.auth), ok: false },
    model: normalizeModelCompatibility(input.model),
    driver: { registered: Boolean(input.driverRegistered) },
    ...(versionSupport === undefined ? {} : { versionSupport }),
  }
  const result = (status, ready = false) => ({
    runtimeId: runtime.id,
    status,
    ready: Boolean(ready) && config.enabled !== false,
    enabled: config.enabled !== false,
    version: input.version,
    executablePath: discovery?.selectedPath,
    executableSource: discovery?.selectedSource,
    executableKind: discovery?.executableKind,
    driverRegistered: Boolean(input.driverRegistered),
    ...(versionSupport === undefined ? {} : { versionSupport }),
    ...(versionCompatibility === undefined ? {} : { versionCompatibility }),
    checks,
    reasons,
    lastCheckedAt: (input.now ?? Date.now)(),
  })

  if (!discovery?.found) {
    reasons.push({ code: 'CLI_NOT_FOUND', message: 'no supported executable was found on PATH, global package directories, custom path or registry' })
    return result(RUNTIME_STATUS.NOT_INSTALLED, false)
  }
  checks.installed = true

  if (probe === undefined) {
    reasons.push({ code: 'PROBE_NOT_RUN', message: 'executable was discovered but version/execution probing has not run' })
    return result(RUNTIME_STATUS.DETECTED, false)
  }
  if (!probe.ok) {
    checks.executable = false
    const code = probe.timedOut ? 'CLI_PROBE_TIMEOUT' : (probe.error?.code ?? 'CLI_PROBE_FAILED')
    reasons.push({ code, message: probe.error?.message ?? `version probe exited with code ${String(probe.code)}` })
    return result(RUNTIME_STATUS.RUNTIME_ERROR, false)
  }
  checks.executable = true

  if (input.version === undefined) {
    reasons.push({ code: 'VERSION_UNKNOWN', message: 'version probe succeeded but no semver version was reported' })
    return result(RUNTIME_STATUS.DETECTED, false)
  }
  checks.version = true
  if (versionSupport !== undefined) {
    versionCompatibility = evaluateVersionSupport(input.version, versionSupport)
    if (versionCompatibility?.compatible === false) {
      reasons.push({
        code: 'VERSION_INCOMPATIBLE',
        message: versionCompatibility.message,
        supportedRange: versionCompatibility.supportedRange,
        actualVersion: versionCompatibility.actualVersion,
      })
      return result(RUNTIME_STATUS.VERSION_INCOMPATIBLE, false)
    }
  }

  const auth = normalizeAuth(input.auth)
  checks.authentication.status = auth
  if (auth === 'required') {
    reasons.push({ code: 'AUTHENTICATION_REQUIRED', message: 'the Runtime reported that authentication is required' })
    return result(RUNTIME_STATUS.AUTHENTICATION_REQUIRED, false)
  }

  const model = checks.model
  if (model.status === 'incompatible') {
    reasons.push(...(model.reasons.length > 0 ? model.reasons : [{ code: 'MODEL_INCOMPATIBLE', message: 'the DSH model configuration is not compatible with this Runtime' }]))
    return result(RUNTIME_STATUS.MODEL_INCOMPATIBLE, false)
  }
  if (model.status !== 'compatible') {
    reasons.push(...(model.reasons.length > 0
      ? model.reasons
      : [{ code: model.status === 'error' ? 'MODEL_CHECK_ERROR' : 'MODEL_COMPATIBILITY_PENDING', message: 'model compatibility is not verified' }]))
    return result(RUNTIME_STATUS.DETECTED, false)
  }
  if (model.adapterVerified === false) {
    reasons.push({
      code: 'MODEL_ADAPTER_UNVERIFIED',
      message: model.unverifiedReason ?? 'the model adapter for this Runtime has not been verified against a real Runtime',
    })
    return result(RUNTIME_STATUS.DETECTED, false)
  }

  if (auth !== 'authenticated') {
    reasons.push({
      code: 'AUTHENTICATION_UNKNOWN',
      message: 'authentication could not be confirmed non-invasively; run an explicit connection test',
    })
    return result(RUNTIME_STATUS.AUTHENTICATION_UNKNOWN, false)
  }
  checks.authentication.ok = true

  if (!checks.driver.registered) {
    reasons.push({ code: 'DRIVER_NOT_REGISTERED', message: 'CLI and model are ready, but no Driver is registered for this Runtime' })
    return result(RUNTIME_STATUS.DETECTED, false)
  }
  const errors = discovery.errors ?? []
  if (errors.length > 0) {
    reasons.push(...errors)
    return result(RUNTIME_STATUS.RUNTIME_ERROR, false)
  }

  return result(RUNTIME_STATUS.READY, true)
}

/** Summarize a list of evaluated runtime health objects for the overview page. */
export function summarizeRuntimes(healthList) {
  const runtimes = healthList.length
  const available = healthList.filter((item) => item.status !== RUNTIME_STATUS.NOT_INSTALLED).length
  const ready = healthList.filter((item) => item.status === RUNTIME_STATUS.READY).length
  return {
    runtimes,
    available,
    ready,
    pending: runtimes - ready,
  }
}
