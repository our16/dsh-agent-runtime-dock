/**
 * Host API behind the native DSH Settings section and session driver chip.
 * Mounted on ctx.webServer as an anonymous loopback prefix route by plugin.mjs.
 * Writes go through the Dock selection API only; the Dock keeps enforcing the
 * blank-session-only rule (DRIVER_SWITCH_FORBIDDEN for bound sessions).
 */
import fs from 'node:fs'
import path from 'node:path'
import { versionSupportForDriver } from '../version-support.mjs'

export const UI_API_PREFIX = '/agent-runtime-dock/api'
export const UI_CONFIG_FILENAME = 'ui-config.json'
const UI_CONFIG_VERSION = 1

export function uiConfigPathFromStateFile(stateFile) {
  return path.join(path.dirname(stateFile), UI_CONFIG_FILENAME)
}

export function readUiConfig(configPath) {
  if (typeof configPath !== 'string' || configPath.length === 0) return {}
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed
  } catch { return {} }
}

export function writeUiConfig(configPath, data) {
  if (typeof configPath !== 'string' || configPath.length === 0) return
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  const tmp = configPath + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, configPath)
}

function featureSummary(capabilities) {
  const caps = capabilities ?? {}
  const features = []
  if (caps.lifecycle?.steer === true) features.push('steer')
  if (caps.lifecycle?.inject === true) features.push('inject')
  if (caps.lifecycle?.interrupt === true) features.push('interrupt')
  if (caps.permissions?.approval === true) features.push('approval')
  if (caps.permissions?.userQuestions === true) features.push('questions')
  if (caps.input?.images === true) features.push('images')
  if (caps.input?.attachments === true) features.push('attachments')
  if (caps.tools?.hostBridge === 'full') features.push('host-tools')
  if (caps.models?.selection === true) features.push('model-select')
  if (caps.transcript?.independentRebuild === true) features.push('transcript')
  return features
}

export function driverEntries(dock) {
  let list = []
  try { list = dock.listDrivers() ?? [] } catch { list = [] }
  return list.map((entry) => {
    // listDrivers() returns only a summary; the manifest (capabilities,
    // runtime kind) is on the registered driver object.
    const manifest = dock.getDriver?.(entry.id)?.manifest ?? entry?.manifest ?? entry ?? {}
    const versionSupport = versionSupportForDriver(entry.id, manifest)
    return {
      id: entry.id,
      displayName: manifest.displayName ?? manifest.name ?? entry.id,
      compatLevel: manifest.compatLevel ?? entry.compatLevel ?? null,
      version: manifest.version ?? entry.version ?? null,
      runtimeKind: manifest.runtime?.kind ?? entry.runtimeKind ?? null,
      features: featureSummary(manifest.capabilities),
      ...(versionSupport === undefined ? {} : { versionSupport }),
    }
  })
}

export function buildUiState(dock, sessionId, options = {}) {
  const drivers = driverEntries(dock)
  const defaultDriver = dock.getDefaultDriver?.() ?? null
  const sessionDrivers = {}
  if (dock.sessionDrivers && typeof dock.sessionDrivers.forEach === 'function') {
    for (const [key, value] of dock.sessionDrivers) sessionDrivers[key] = value
  }
  let session = null
  if (typeof sessionId === 'string' && sessionId.length > 0) {
    const selected = dock.getSelectedDriver?.(sessionId) ?? null
    const binding = dock.getBinding?.(sessionId) ?? null
    const blank = options.blank === true
    // When a host hook supplied the blankness of the durable event log, a
    // non-blank (historical) session stays locked even though its persisted
    // link has not been loaded into `bindings` yet. Otherwise the chip would
    // wrongly appear switchable for every cold historical session.
    const knownBlank = options.knownBlank === true
    session = {
      id: sessionId,
      selectedDriver: selected,
      bindingDriver: binding,
      effectiveDriver: binding ?? selected ?? defaultDriver ?? null,
      blank,
      locked: knownBlank ? !blank : (binding !== null && binding !== undefined && !blank),
    }
  }
  return { drivers, defaultDriver, sessionDrivers, session }
}

function codedError(code, message) {
  return Object.assign(new Error(message), { code })
}

function assertKnownDriver(dock, driverId) {
  if (typeof driverId !== 'string' || driverId.length === 0) {
    throw codedError('UI_API_INVALID', 'driverId must be a non-empty string')
  }
  const known = driverEntries(dock).some((driver) => driver.id === driverId)
  if (!known) throw codedError('DRIVER_UNKNOWN', `Driver "${driverId}" is not registered`)
}

export function persistUiConfig(dock, configPath) {
  const sessionDrivers = {}
  if (dock.sessionDrivers && typeof dock.sessionDrivers.forEach === 'function') {
    for (const [key, value] of dock.sessionDrivers) sessionDrivers[key] = value
  }
  writeUiConfig(configPath, {
    version: UI_CONFIG_VERSION,
    defaultDriver: dock.getDefaultDriver?.() ?? null,
    sessionDrivers,
    updatedAt: new Date().toISOString(),
  })
}

/** Restore the UI-owned default/session selections at plugin startup. */
export async function seedDockFromUiConfig(dock, configPath) {
  const config = readUiConfig(configPath)
  if (typeof config.defaultDriver === 'string' && config.defaultDriver.length > 0) {
    dock.setDefaultDriver(config.defaultDriver)
  }
  const saved = config.sessionDrivers !== null && typeof config.sessionDrivers === 'object' ? config.sessionDrivers : {}
  for (const [sessionId, driverId] of Object.entries(saved)) {
    if (typeof sessionId !== 'string' || typeof driverId !== 'string') continue
    // Never restore a selection that conflicts with the persisted link: the
    // next resume would fail with DRIVER_SWITCH_FORBIDDEN on a session the
    // user can no longer open.
    try {
      const link = await dock.linkStore?.read?.(sessionId)
      if (link !== undefined && link !== null && typeof link.driverId === 'string' && link.driverId !== driverId) {
        if (dock.sessionDrivers && typeof dock.sessionDrivers.delete === 'function') dock.sessionDrivers.delete(sessionId)
        continue
      }
    } catch { /* no readable link: keep the tentative selection */ }
    try { dock.selectDriver(sessionId, driverId) } catch { /* stale selection is ignored */ }
  }
}

export function setUiDefaultDriver(dock, configPath, driverId) {
  assertKnownDriver(dock, driverId)
  dock.setDefaultDriver(driverId)
  persistUiConfig(dock, configPath)
  return buildUiState(dock)
}

export async function setUiSessionDriver(dock, configPath, sessionId, driverId, hooks = {}) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw codedError('UI_API_INVALID', 'sessionId must be a non-empty string')
  }
  if (driverId === null || driverId === undefined || driverId === '') {
    dock.clearDriverSelection(sessionId)
  } else {
    assertKnownDriver(dock, driverId)
    const binding = dock.getBinding?.(sessionId) ?? null
    if (binding !== null && binding !== driverId) {
      // Only the host hook can decide whether this bound session is still
      // blank (it owns the session event log). A non-blank session is
      // rejected inside the hook without touching its agent.
      if (typeof hooks.rebind !== 'function') {
        const error = codedError('DRIVER_SWITCH_FORBIDDEN', `Session "${sessionId}" is bound to driver "${binding}" and cannot switch to "${driverId}" (rebind=undefined)`)
        error.details = { sessionId, binding, driverId, rebindHook: false }
        throw error
      }
      await hooks.rebind(sessionId, driverId)
      // The persisted link is now the source of truth. Keeping a sessionDrivers
      // entry across a restart can conflict with the link if its write was lost.
      if (dock.sessionDrivers && typeof dock.sessionDrivers.delete === 'function') dock.sessionDrivers.delete(sessionId)
    } else {
      // An unbound historical session must not accept a driver selection:
      // its persisted link is only loaded on resume, and a stale selection
      // would either misroute resume or make the chip lie. Without a host
      // blankness hook (pure unit callers) keep the legacy permissive path.
      if (typeof hooks.isBlank === 'function' && (await hooks.isBlank(sessionId)) !== true) {
        const error = codedError('DRIVER_SWITCH_FORBIDDEN', `Session "${sessionId}" is not blank and cannot switch to "${driverId}"`)
        error.details = { sessionId, driverId, blank: false }
        throw error
      }
      const selected = dock.getSelectedDriver?.(sessionId)
      if (selected !== undefined && selected !== null && selected !== driverId) dock.clearDriverSelection(sessionId)
      dock.selectDriver(sessionId, driverId)
    }
  }
  persistUiConfig(dock, configPath)
  if (typeof hooks.buildState === 'function') return await hooks.buildState(sessionId)
  return buildUiState(dock, sessionId)
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw codedError('UI_API_INVALID', 'request body is too large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    return parsed
  } catch { throw codedError('UI_API_INVALID', 'request body must be a JSON object') }
}

/** HTTP handler for the `/agent-runtime-dock/api` prefix route. */
export function createAgentRuntimeDockUiApi({ dock, configPath, isBlank, rebind }) {
  const hooks = { isBlank, rebind }
  const stateFor = async (sessionId) => {
    let blank = false
    if (typeof isBlank === 'function' && typeof sessionId === 'string' && sessionId.length > 0) {
      try { blank = (await isBlank(sessionId)) === true } catch { blank = false }
    }
    return buildUiState(dock, sessionId, { blank, knownBlank: typeof isBlank === 'function' })
  }
  return async function handleUiRequest(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const rest = url.pathname.startsWith(UI_API_PREFIX)
        ? url.pathname.slice(UI_API_PREFIX.length).replace(/^\/+/, '')
        : url.pathname.replace(/^\/+/, '')
      if (req.method === 'GET' && rest === 'state') {
        sendJson(res, 200, await stateFor(url.searchParams.get('sessionId') || undefined))
        return
      }
      if (req.method === 'POST' && rest === 'default-driver') {
        const body = await readJsonBody(req)
        sendJson(res, 200, setUiDefaultDriver(dock, configPath, body.driverId))
        return
      }
      if (req.method === 'POST' && rest === 'session-driver') {
        const body = await readJsonBody(req)
        sendJson(res, 200, await setUiSessionDriver(dock, configPath, body.sessionId, body.driverId ?? null, { ...hooks, buildState: stateFor }))
        return
      }
      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'unknown agent-runtime-dock UI endpoint' } })
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'INTERNAL_ERROR'
      const status = code === 'DRIVER_SWITCH_FORBIDDEN' ? 409 : code === 'DRIVER_UNKNOWN' || code === 'UI_API_INVALID' ? 400 : 500
      sendJson(res, status, { error: { code, message: String(error?.message ?? error), ...(error?.details === undefined ? {} : { details: error.details }) } })
    }
  }
}
