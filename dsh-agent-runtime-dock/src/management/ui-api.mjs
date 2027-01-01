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

export function persistUiConfig(dock, configPath, options = {}) {
  const sessionDrivers = {}
  if (dock.sessionDrivers && typeof dock.sessionDrivers.forEach === 'function') {
    for (const [key, value] of dock.sessionDrivers) sessionDrivers[key] = value
  }
  const existing = readUiConfig(configPath)
  const subagentEnabled = options.subagentEnabled ?? existing.subagentEnabled
  writeUiConfig(configPath, {
    version: UI_CONFIG_VERSION,
    defaultDriver: dock.getDefaultDriver?.() ?? null,
    sessionDrivers,
    ...(subagentEnabled !== null && typeof subagentEnabled === 'object' && !Array.isArray(subagentEnabled)
      ? { subagentEnabled }
      : {}),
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

export async function setUiSubagentEnabled(dock, configPath, driverId, enabled, hooks = {}) {
  assertKnownDriver(dock, driverId)
  const supported = hooks.subagent?.supported?.()
  if (supported !== undefined && !supported.has(driverId)) {
    throw codedError('UI_API_INVALID', `Driver "${driverId}" does not support subagent selection`)
  }
  const existing = readUiConfig(configPath)
  const subagentEnabled = {
    ...(existing.subagentEnabled !== null && typeof existing.subagentEnabled === 'object' && !Array.isArray(existing.subagentEnabled)
      ? existing.subagentEnabled
      : {}),
    [driverId]: enabled !== false,
  }
  if (typeof hooks.subagent?.setEnabled === 'function') {
    await hooks.subagent.setEnabled(driverId, enabled !== false)
  }
  persistUiConfig(dock, configPath, { subagentEnabled })
  return subagentEnabled
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

const PROTOCOL_LABELS = Object.freeze({
  'anthropic-messages': 'Anthropic Messages',
  'openai-completions': 'OpenAI Completions',
  'openai-responses': 'OpenAI Responses',
  'google-generative-ai': 'Google Generative AI',
})

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function pushUnique(list, value) {
  if (typeof value === 'string' && value.length > 0 && !list.includes(value)) list.push(value)
}

/** Collect non-sensitive diagnostic facts from an error and its cause/details chain. */
function collectUiErrorFacts(error) {
  const facts = {
    codes: [], reasons: [], reasonMessages: [], unsupportedParameters: [],
    providerId: undefined, modelId: undefined, endpoint: undefined, protocol: undefined,
    secretRef: undefined, reasoningEffort: undefined, driverId: undefined, boundDriverId: undefined,
  }
  const seen = new Set()
  const readCompatibility = (compat) => {
    if (!isPlainObject(compat)) return
    if (Array.isArray(compat.reasons)) {
      for (const reason of compat.reasons) {
        if (typeof reason === 'string') pushUnique(facts.reasons, reason)
        else if (isPlainObject(reason)) {
          pushUnique(facts.reasons, reason.code)
          pushUnique(facts.reasonMessages, reason.message)
        }
      }
    }
    if (Array.isArray(compat.unsupportedParameters)) {
      for (const item of compat.unsupportedParameters) pushUnique(facts.unsupportedParameters, item)
    }
  }
  const readBinding = (value) => {
    if (!isPlainObject(value)) return
    const model = isPlainObject(value.model) ? value.model : value
    if (typeof model.providerId === 'string') facts.providerId ??= model.providerId
    if (typeof model.modelId === 'string') facts.modelId ??= model.modelId
    if (typeof model.endpoint === 'string') facts.endpoint ??= model.endpoint
    if (typeof model.metadata?.protocol === 'string') facts.protocol ??= model.metadata.protocol
    if (typeof model.parameters?.reasoningEffort === 'string') facts.reasoningEffort ??= model.parameters.reasoningEffort
    if (typeof model.metadata?.reasoningEffort === 'string') facts.reasoningEffort ??= model.metadata.reasoningEffort
    if (typeof model.credentials?.secretRef === 'string') facts.secretRef ??= model.credentials.secretRef
    if (typeof value.driverId === 'string') facts.boundDriverId ??= value.driverId
    if (typeof value.runtimeId === 'string') facts.boundDriverId ??= value.runtimeId
  }
  const visit = (current, depth) => {
    if (!isPlainObject(current) || seen.has(current) || depth > 6) return
    seen.add(current)
    pushUnique(facts.codes, current.code)
    if (isPlainObject(current.details)) {
      const details = current.details
      pushUnique(facts.codes, details.causeCode)
      pushUnique(facts.codes, details.cause)
      if (typeof details.providerId === 'string') facts.providerId ??= details.providerId
      if (typeof details.modelId === 'string') facts.modelId ??= details.modelId
      if (typeof details.secretRef === 'string') facts.secretRef ??= details.secretRef
      if (typeof details.driverId === 'string') facts.driverId ??= details.driverId
      readCompatibility({ reasons: details.reasons })
      if (isPlainObject(details.compatibility)) readCompatibility(details.compatibility)
      if (details.binding !== undefined) readBinding(details.binding)
      if (details.modelConfig !== undefined) readBinding(details.modelConfig)
    }
    if (isPlainObject(current.compatibility)) readCompatibility(current.compatibility)
    if (current.binding !== undefined) readBinding(current.binding)
    if (current.modelConfig !== undefined) readBinding(current.modelConfig)
    if (current.cause !== undefined && typeof current.cause === 'object') visit(current.cause, depth + 1)
  }
  visit(error, 0)
  for (const message of facts.reasonMessages) {
    const params = /unsupported model parameters:\s*([^\n]+)/i.exec(message)
    if (params) for (const item of params[1].split(',')) pushUnique(facts.unsupportedParameters, item.trim())
    const effort = /reasoningEffort\s+"([^"]+)"/i.exec(message)
    if (effort) facts.reasoningEffort ??= effort[1]
  }
  return facts
}

function inferUiErrorDriver(facts) {
  if (facts.codes.some((code) => code.startsWith('CLAUDE_'))) return 'claude'
  if (facts.codes.some((code) => code.startsWith('OPENCODE_'))) return 'opencode'
  const bound = facts.boundDriverId ?? facts.driverId
  if (bound === 'claude' || bound === 'claude-code') return 'claude'
  if (bound === 'opencode') return 'opencode'
  if (bound === 'native') return 'native'
  return undefined
}

function driverDisplayName(driver) {
  if (driver === 'claude') return 'Claude Code'
  if (driver === 'opencode') return 'OpenCode'
  if (driver === 'native') return 'dsh'
  return '所选驱动'
}

/**
 * Build a readable, actionable Chinese hint for a failed Agent Runtime UI API
 * call (driver switch / default driver). Never includes secret values.
 */
export function buildUiApiErrorHint(error) {
  const facts = collectUiErrorFacts(error)
  const hasCode = (code) => facts.codes.includes(code)
  const hasReason = (reason) => facts.reasons.includes(reason)
  const driver = inferUiErrorDriver(facts)
  const driverName = driverDisplayName(driver)
  const label = facts.providerId && facts.modelId
    ? `${facts.providerId}/${facts.modelId}`
    : (facts.modelId ?? facts.providerId ?? '当前 DSH 模型')
  const protocolLabel = facts.protocol === undefined ? undefined : (PROTOCOL_LABELS[facts.protocol] ?? facts.protocol)

  if (hasCode('DRIVER_SWITCH_FORBIDDEN')) {
    return '当前会话已经开始或不是空白会话，驱动已锁定，不能切换。只有尚未发送消息的空白新会话可以切换 Agent Loop 驱动；如需使用其他驱动，请新建会话后重试。'
  }
  if (hasCode('MODEL_SWITCH_FORBIDDEN')) {
    return '不能在切换 Agent Loop 驱动的同时切换模型。请新建空白会话后重试，或先在 DSH 模型选择器中确认模型与目标驱动兼容。'
  }
  if (hasCode('DRIVER_UNKNOWN')) return '所选驱动未注册或当前不可用。请刷新页面后重新选择驱动。'
  if (hasCode('UI_API_INVALID')) return '请求参数无效。请刷新页面后重试。'

  if (hasCode('MODEL_SECRET_UNAVAILABLE') || hasReason('CHECK_CREDENTIAL') || /credential/i.test(String(error?.message ?? ''))) {
    const ref = facts.secretRef === undefined ? '' : `（${facts.secretRef}）`
    return `当前 DSH 模型的凭证不可用${ref}：凭证引用缺失、未配置或无法解析。请到 DSH 设置 → 模型/凭证中为该 Provider 配置对应的 API Key，然后重试。`
  }
  if (hasCode('MODEL_CONFIG_UNAVAILABLE')) {
    return `无法读取当前 DSH 模型配置${facts.providerId || facts.modelId ? `（${label}）` : ''}。请确认 DSH 模型选择器中已选择有效模型，并检查该 Provider 的 endpoint/baseURL 配置；或到 DSH 模型选择器改用其他模型后重试。`
  }
  if (hasReason('MODEL_ADAPTER_UNKNOWN')) {
    return `没有为 ${driverName} 注册模型适配器，无法切换。请改用 dsh 驱动，或重新加载插件后重试。`
  }
  if (hasCode('MODEL_ADAPTER_UNVERIFIED') || hasReason('MODEL_ADAPTER_UNVERIFIED') || /not verified|unverified/i.test(String(error?.message ?? ''))) {
    return '所选驱动或运行时当前不可用或未通过适配检查，已拒绝启动。请确认运行时可以正常调用，或改用 dsh 驱动后重试。'
  }
  if (hasCode('MODEL_BINDING_COMMIT_FAILED') || hasCode('MODEL_BINDING_PERSIST_FAILED')) {
    return '模型绑定未能保存到当前 DSH 会话。请重试；若持续失败，请检查 DSH 会话存储状态，或改用 dsh 驱动。'
  }

  const parameterIssue = hasReason('CHECK_PARAMETERS') || hasReason('CHECK_REASONING_EFFORT') || facts.unsupportedParameters.length > 0
  const endpointOrProviderIssue = hasReason('CHECK_ENDPOINT') || hasReason('CHECK_PROVIDER') || hasReason('CHECK_MODEL_ID')
    || hasReason('CHECK_CONTEXT_WINDOW') || hasReason('CHECK_TOOLCALLS') || hasReason('CHECK_STREAMING')
  if (parameterIssue) {
    const params = facts.unsupportedParameters.length > 0
      ? facts.unsupportedParameters
      : (hasReason('CHECK_REASONING_EFFORT') ? ['reasoningEffort'] : [])
    const paramText = params.length > 0 ? params.join(', ') : '模型参数'
    const effortText = facts.reasoningEffort === undefined ? '' : `（当前 reasoningEffort=${facts.reasoningEffort}）`
    return `当前 DSH 模型 ${label} 的参数不被 ${driverName} 支持：${paramText}${effortText}。请在 DSH 模型选择器改用不带这些参数（或调整/降低 reasoningEffort）的模型，或改选 dsh 驱动后重试。`
  }
  if (endpointOrProviderIssue || hasCode('MODEL_INCOMPATIBLE')) {
    const detail = `${facts.endpoint === undefined ? '' : `，endpoint：${facts.endpoint}`}${protocolLabel === undefined ? '' : `，协议：${protocolLabel}`}`
    if (driver === 'claude') {
      if (hasReason('CHECK_PROVIDER')) {
        return `当前 DSH 模型 ${label} 的 Provider 不受 Claude Code 支持。请到 DSH 模型选择器改用 Anthropic Messages 协议模型（如 deepseek-official，或 opencode-go 的 minimax-m3 等 /anthropic 端点模型），或改选 OpenCode / dsh 驱动后重试。`
      }
      const endpointHint = hasReason('CHECK_ENDPOINT')
        ? '请确认 DSH 中该模型的 baseURL 是有效的 http(s) 地址；Claude Code 会基于该 baseURL 请求 /v1/messages（Anthropic 消息格式），具体连通性由实际网关响应决定。'
        : ''
      return `当前 DSH 模型 ${label}${detail} 无法由 Claude Code 按 Anthropic Messages 协议访问。deepseek-official 等 Anthropic 端点模型可直接使用；opencode-go 的官方端点会自动经 OpenCode Go 的 Anthropic 网关（Console 协议转译），无需改用其他模型；若 opencode-go 配置了自定义 baseURL，请移除后重试。${endpointHint}也可改选 OpenCode / dsh 驱动后重试。`
    }
    if (hasReason('CHECK_ENDPOINT') && facts.endpoint === undefined) {
      return `无法为当前 DSH 模型 ${label} 解析可用的 endpoint${protocolLabel === undefined ? '' : `（协议：${protocolLabel}）`}。请检查 DSH 中该 Provider 的 endpoint/baseURL 配置，或到 DSH 模型选择器改用其他模型；也可改选 dsh 驱动后重试。`
    }
    if (hasReason('CHECK_ENDPOINT')) {
      return `当前 DSH 模型 ${label}${detail} 的 endpoint 不被 ${driverName} 支持。请到 DSH 模型选择器改用兼容模型（Claude Code 需要 Anthropic Messages 协议端点；OpenCode 需可用的 http(s) endpoint），或改选 dsh 驱动后重试。`
    }
    if (hasReason('CHECK_PROVIDER')) {
      return `当前 DSH 模型 ${label} 的 Provider 不受 ${driverName} 支持。请到 DSH 模型选择器改用受支持的 Provider/模型，或改选 dsh 驱动后重试。`
    }
    if (hasReason('CHECK_CONTEXT_WINDOW')) {
      return `当前 DSH 模型 ${label} 的上下文窗口低于 ${driverName} 的要求。请到 DSH 模型选择器改用上下文更大的模型，或改选 dsh 驱动后重试。`
    }
    if (hasReason('CHECK_MODEL_ID')) {
      return `当前 DSH 模型 ID（${label}）无效或包含不支持的字符。请到 DSH 模型选择器改用其他模型，或改选 dsh 驱动后重试。`
    }
    return `当前 DSH 模型 ${label}${detail} 与 ${driverName} 不兼容。请到 DSH 模型选择器改用兼容模型（Claude Code 需要 Anthropic Messages 协议端点；OpenCode 需可用的 http(s) endpoint），或改选 dsh 驱动后重试。`
  }
  if (facts.reasons.some((reason) => reason.startsWith('CHECK_'))) {
    return `当前 DSH 模型 ${label} 未通过 ${driverName} 的兼容性检查（${facts.reasons.join(', ')}）。请到 DSH 模型选择器改用兼容模型，或改选 dsh 驱动后重试。`
  }
  return '操作失败。请查看错误信息后重试；若与驱动/模型切换有关，请确认当前 DSH 模型（provider/model/endpoint）、凭证配置与所选驱动是否兼容，或改用 dsh 驱动。'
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

function assertSameOriginJsonPost(req) {
  if (req.method !== 'POST') return
  const headers = req.headers ?? {}
  const site = headers['sec-fetch-site']
  if (typeof site === 'string' && site.length > 0 && site !== 'same-origin' && site !== 'none') {
    throw codedError('UI_API_FORBIDDEN', 'cross-site write requests are not allowed')
  }
  if (site !== 'same-origin') {
    const origin = headers.origin
    if (typeof origin === 'string' && origin.length > 0) {
      let originHost
      try { originHost = new URL(origin).host } catch { originHost = undefined }
      const host = headers.host
      if (originHost === undefined || typeof host !== 'string' || originHost !== host) {
        throw codedError('UI_API_FORBIDDEN', 'cross-origin write requests are not allowed')
      }
    }
  }
  const contentType = headers['content-type']
  if (typeof contentType === 'string' && contentType.length > 0 && !/^application\/json\b/i.test(contentType)) {
    throw codedError('UI_API_FORBIDDEN', 'write requests must use application/json')
  }
}

/** HTTP handler for the `/agent-runtime-dock/api` prefix route. */
export function createAgentRuntimeDockUiApi({ dock, configPath, isBlank, rebind, onStateRequest, driverInstalled, subagent }) {
  const hooks = { isBlank, rebind, onStateRequest, driverInstalled, subagent }
  const stateFor = async (sessionId) => {
    let blank = false
    if (typeof isBlank === 'function' && typeof sessionId === 'string' && sessionId.length > 0) {
      try { blank = (await isBlank(sessionId)) === true } catch { blank = false }
    }
    const state = buildUiState(dock, sessionId, { blank, knownBlank: typeof isBlank === 'function' })
    if (typeof driverInstalled === 'function') {
      try {
        const installed = await driverInstalled(state.drivers)
        if (installed !== null && typeof installed === 'object') {
          state.drivers = state.drivers.map((driver) => ({
            ...driver,
            installed: installed[driver.id] === true,
          }))
        }
      } catch { /* runtime detection is optional for the settings view */ }
    }
    if (hooks.subagent !== undefined) {
      try {
        const supported = hooks.subagent.supported?.()
        const supportedSet = supported instanceof Set ? supported : new Set(Array.isArray(supported) ? supported : [])
        state.drivers = state.drivers.map((driver) => ({
          ...driver,
          subagentSupported: supportedSet.has(driver.id),
          ...(supportedSet.has(driver.id)
            ? { subagentEnabled: hooks.subagent.isEnabled?.(driver.id) !== false }
            : {}),
        }))
      } catch { /* subagent switch state is optional */ }
    }
    return state
  }
  return async function handleUiRequest(req, res) {
    try {
      assertSameOriginJsonPost(req)
      const url = new URL(req.url ?? '/', 'http://localhost')
      const rest = url.pathname.startsWith(UI_API_PREFIX)
        ? url.pathname.slice(UI_API_PREFIX.length).replace(/^\/+/, '')
        : url.pathname.replace(/^\/+/, '')
      if (req.method === 'GET' && rest === 'state') {
        sendJson(res, 200, await stateFor(url.searchParams.get('sessionId') || undefined))
        // The client's first state poll means the session UI is up; callers may
        // use it to warm caches without competing with host plugin startup.
        try { hooks.onStateRequest?.() } catch { /* optional warm-up hook */ }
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
      if (req.method === 'POST' && rest === 'subagent-enabled') {
        const body = await readJsonBody(req)
        await setUiSubagentEnabled(dock, configPath, body.driverId, body.enabled !== false, { ...hooks })
        sendJson(res, 200, await stateFor())
        return
      }
      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'unknown agent-runtime-dock UI endpoint' } })
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'INTERNAL_ERROR'
      const status = code === 'UI_API_FORBIDDEN' ? 403 : code === 'DRIVER_SWITCH_FORBIDDEN' ? 409 : code === 'DRIVER_UNKNOWN' || code === 'UI_API_INVALID' ? 400 : 500
      const hint = buildUiApiErrorHint(error)
      const details = isPlainObject(error?.details) ? { ...error.details, hint } : error?.details
      sendJson(res, status, { error: { code, message: String(error?.message ?? error), hint, ...(details === undefined ? {} : { details }) } })
    }
  }
}
