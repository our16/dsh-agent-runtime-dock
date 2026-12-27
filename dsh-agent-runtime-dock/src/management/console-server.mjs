/**
 * Optional standalone Runtime Management console (HTTP API + static UI).
 *
 * It binds to loopback only and exposes the same safe snapshots as
 * AgentRuntimeManager. It never exposes prepareLaunch() or any secret value.
 * Every /api request must present the configured management token (fail-closed).
 */

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { RuntimeManagementError } from './errors.mjs'
import { redactText } from './runtime-launcher.mjs'
import { buildTranscriptView, buildActivityView } from '../runtime/transcript-projector.mjs'
import { buildCapabilityMatrix, summarizeCapabilityMatrix } from '../runtime/capability-matrix.mjs'
import { buildDockSettingsDescriptor } from './settings-descriptor.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_UI = path.resolve(HERE, '..', '..', 'ui', 'console.html')

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function sendText(res, status, body, contentType) {
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
  })
  res.end(body)
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new RuntimeManagementError('RUNTIME_INVALID', 'request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) return resolve({})
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new RuntimeManagementError('RUNTIME_INVALID', 'request body must be a JSON object'))
          return
        }
        resolve(parsed)
      } catch {
        reject(new RuntimeManagementError('RUNTIME_INVALID', 'request body is not valid JSON'))
      }
    })
    req.on('error', reject)
  })
}

function constantTimeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

function authorized(req, token) {
  if (typeof token !== 'string' || token.length === 0) return false
  const header = req.headers['x-management-token']
  if (constantTimeEqual(header, token)) return true
  const bearer = req.headers.authorization
  return typeof bearer === 'string' && bearer.startsWith('Bearer ') && constantTimeEqual(bearer.slice(7), token)
}
const UI_SECRET_KEY_PATTERN =
  /^(authorization|proxy-authorization|cookie|set-cookie|password|passwd|token|access_token|accessToken|refresh_token|refreshToken|authToken|idToken|apiKey|api_key|secret|secretValue|secretKey|clientSecret|privateKey|private_key)$/i
const UI_SECRET_ENV_PATTERN = /^(ANTHROPIC|OPENAI|DEEPSEEK|GEMINI|.*_API_KEY|.*_TOKEN)$/

/** Deep-redact UI payloads: secret-looking keys and credential/secret strings. */
function redactDeep(value, depth = 0, secrets = []) {
  if (depth > 12) return '[TRUNCATED]'
  if (typeof value === 'string') return redactText(value, secrets)
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1, secrets))
  if (value === null || typeof value !== 'object') return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (key === 'secretRef') { out[key] = item; continue }
    if (/^credentials?$/i.test(key)) {
      out[key] = item !== null && typeof item === 'object' && !Array.isArray(item)
        ? redactDeep(item, depth + 1, secrets)
        : (item === undefined || item === null ? item : '[REDACTED]')
      continue
    }
    if (UI_SECRET_KEY_PATTERN.test(key) || UI_SECRET_ENV_PATTERN.test(key)) {
      out[key] = item === undefined || item === null ? item : '[REDACTED]'
    } else {
      out[key] = redactDeep(item, depth + 1, secrets)
    }
  }
  return out
}

async function resolveSource(source, sessionId) {
  if (source === undefined || source === null) return undefined
  try {
    if (typeof source === 'function') return await source(sessionId)
    if (Array.isArray(source)) return source
    if (typeof source.getEvents === 'function') return await source.getEvents(sessionId)
    if (typeof source.get === 'function') return await source.get(sessionId)
    if (typeof source.listEvents === 'function') return await source.listEvents(sessionId)
  } catch { return undefined }
  return undefined
}

function eventsOf(value) {
  if (Array.isArray(value)) return value
  if (Array.isArray(value?.events)) return value.events
  if (Array.isArray(value?.data?.events)) return value.data.events
  return []
}

function eventSessionId(event) {
  if (event === null || typeof event !== 'object') return undefined
  const id = event.sessionId ?? event.session?.id ?? event.session ?? event.data?.sessionId
    ?? event.data?.session?.id ?? event.data?.session
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

/** Session isolation: only filter when events actually carry session identifiers. */
function eventsForSession(events, sessionId) {
  const list = Array.isArray(events) ? events : []
  if (!sessionId) return list
  const tagged = list.filter((event) => eventSessionId(event) !== undefined)
  if (tagged.length === 0) return list
  return list.filter((event) => eventSessionId(event) === sessionId)
}

function normalizeQuestionOptions(options) {
  if (!Array.isArray(options)) return []
  return options.map((option) => {
    if (option !== null && typeof option === 'object') {
      const label = option.label ?? option.text ?? option.title ?? option.value ?? ''
      return { label: String(label), value: String(option.value ?? label), ...(option.description === undefined ? {} : { description: String(option.description) }) }
    }
    return { label: String(option), value: String(option) }
  })
}

function normalizeQuestionStatus(data) {
  const raw = data?.status ?? data?.state
  const key = typeof raw === 'string' ? raw.toLowerCase() : ''
  if (['answered', 'settled', 'completed', 'submitted', 'resolved'].includes(key)) return 'answered'
  if (['cancelled', 'canceled'].includes(key)) return 'cancelled'
  if (['timeout', 'timedout', 'expired'].includes(key)) return 'timeout'
  if (['open', 'pending', 'asked', 'continued', 'waiting'].includes(key)) return 'open'
  if (data?.answer !== undefined || data?.response !== undefined || data?.answers !== undefined) return 'answered'
  if (data?.cancelled === true || data?.canceled === true) return 'cancelled'
  if (data?.timedOut === true || data?.timeout === true) return 'timeout'
  return key || 'open'
}

function normalizeQuestion(record, origin) {
  const raw = record !== null && typeof record === 'object' ? record : {}
  const data = raw.data !== null && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data : raw
  const sub = Array.isArray(data.questions) ? data.questions : null
  const parts = sub === null ? undefined : sub.map((item, index) => {
    const q = item !== null && typeof item === 'object' ? item : { question: String(item) }
    const options = normalizeQuestionOptions(q.options ?? q.choices)
    return {
      id: q.id ?? q.header ?? `q${index}`,
      header: q.header ?? q.title ?? '',
      prompt: q.question ?? q.prompt ?? q.message ?? q.text ?? '',
      options,
      multiSelect: q.multiSelect === true || q.multiple === true || q.multiple === 'multiple',
      allowText: q.allowText === true || options.length === 0,
    }
  })
  const entry = {
    ...data,
    id: data.id ?? data.requestId ?? data.questionId ?? raw.requestId ?? raw.id ?? null,
    origin,
    status: normalizeQuestionStatus(data),
    prompt: parts === undefined ? (data.prompt ?? data.question ?? data.message ?? data.text ?? '') : parts.map((part) => part.prompt).join('\n'),
    multiSelect: parts === undefined ? (data.multiSelect === true || data.multiple === true || data.mode === 'multiple') : parts.some((part) => part.multiSelect),
    parts,
  }
  if (parts === undefined) entry.options = normalizeQuestionOptions(data.options ?? data.choices)
  if (raw.seq !== undefined) entry.seq = raw.seq
  if (typeof raw.type === 'string') entry.type = raw.type
  return entry
}

/** Safe, redacted projection values from manager snapshots (never file reads). */
async function safeManagerSettings(manager) {
  const values = {}
  try {
    const status = await manager.getModelStatus()
    if (status?.available === true && status.config !== undefined) {
      values.model = {
        available: true,
        providerId: status.config.providerId,
        modelId: status.config.modelId,
        parameters: status.config.parameters ?? {},
        credentialConfigured: status.config.credentials?.configured === true,
        secretRef: status.config.credentials?.secretRef ?? null,
      }
    } else {
      values.model = { available: false, errorCode: status?.error?.code ?? null }
    }
  } catch { values.model = { available: false } }
  try {
    const runtimes = typeof manager.registry?.list === 'function' ? manager.registry.list() : []
    values.runtimes = runtimes.map((item) => {
      const config = item?.config ?? {}
      return {
        id: item.id, name: item.name, enabled: config.enabled !== false,
        customPath: config.customPath ?? null, timeoutMs: config.timeoutMs, exitPolicy: config.exitPolicy,
        extraArgs: Array.isArray(config.extraArgs) ? [...config.extraArgs] : [],
        autoDetectUpdates: config.autoDetectUpdates !== false,
        envOverrideKeys: Object.keys(config.envOverrides ?? {}),
      }
    })
    const first = values.runtimes[0]
    if (first !== undefined) {
      values.runtime = {
        id: first.id, enabled: first.enabled, customPath: first.customPath, timeoutMs: first.timeoutMs,
        exitPolicy: first.exitPolicy, extraArgs: first.extraArgs, autoDetectUpdates: first.autoDetectUpdates,
        envOverrides: Object.fromEntries(first.envOverrideKeys.map((key) => [key, '[REDACTED]'])),
      }
    }
  } catch { /* optional management snapshot */ }
  try {
    const driver = manager.defaultDriver ?? manager.dock?.defaultDriver
    if (typeof driver === 'string') values.dock = { defaultDriver: driver }
  } catch { /* optional dock snapshot */ }
  return values
}

export function createManagementConsole(options) {
  const manager = options.manager
  if (manager === undefined) throw new TypeError('createManagementConsole requires a manager')
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0
  const token = options.token
  const uiPath = options.uiPath ?? DEFAULT_UI
  const secrets = Array.isArray(options.secrets)
    ? options.secrets.filter((item) => typeof item === 'string' && item.length > 0)
    : []
  const injectors = {
    eventSource: options.eventSource,
    drivers: options.drivers,
    capabilityEvidence: options.capabilityEvidence,
    questionSource: options.questionSource,
    settingsDescriptor: options.settingsDescriptor,
  }
  const resolveDrivers = async () => {
    let source = injectors.drivers
    if (source === undefined) source = typeof manager?.dock?.listDrivers === 'function' ? manager.dock.listDrivers() : []
    try { source = typeof source === 'function' ? await source() : source } catch { source = [] }
    return Array.isArray(source) ? source.map((item) => item?.manifest ? item : { manifest: item }) : []
  }
  const matrixOf = async () => {
    let evidence = injectors.capabilityEvidence ?? {}
    try { evidence = typeof evidence === 'function' ? await evidence() : evidence } catch { evidence = {} }
    return buildCapabilityMatrix(await resolveDrivers(), evidence ?? {})
  }
  const eventsOfSession = async (sessionId) => eventsForSession(eventsOf(await resolveSource(injectors.eventSource, sessionId)), sessionId)

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET'
      const url = new URL(req.url ?? '/', `http://${host}`)
      const pathname = url.pathname
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        let html
        try {
          html = fs.readFileSync(uiPath, 'utf8')
        } catch {
          sendText(res, 500, 'Management UI asset is missing', 'text/plain; charset=utf-8')
          return
        }
        sendText(res, 200, html, 'text/html; charset=utf-8')
        return
      }
      if (!pathname.startsWith('/api/management/')) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } })
        return
      }
      if (!authorized(req, token)) {
        sendJson(res, 401, { error: { code: 'CONSOLE_UNAUTHORIZED', message: 'missing or invalid management token' } })
        return
      }
      const rest = pathname.slice('/api/management/'.length).split('/').filter(Boolean)
      if (method === 'GET' && rest.length === 1 && rest[0] === 'model') {
        sendJson(res, 200, await manager.getModelStatus())
        return
      }
      if (method === 'GET' && rest.length === 1 && rest[0] === 'runtimes') {
        const refresh = url.searchParams.get('refresh') === '1'
        if (refresh || manager.lastSnapshot === undefined) {
          sendJson(res, 200, await manager.detectAll())
        } else {
          sendJson(res, 200, manager.lastSnapshot)
        }
        return
      }
      if (method === 'POST' && rest.length === 1 && rest[0] === 'detect') {
        sendJson(res, 200, await manager.detectAll())
        return
      }
      if (rest[0] === 'runtimes' && rest.length >= 2) {
        const runtimeId = decodeURIComponent(rest[1])
        if (method === 'GET' && rest.length === 2) {
          const refresh = url.searchParams.get('refresh') !== '0'
          sendJson(res, 200, await manager.getRuntimeDetail(runtimeId, { refresh }))
          return
        }
        if (method === 'POST' && rest.length === 3 && rest[2] === 'probe') {
          sendJson(res, 200, await manager.detectRuntime(runtimeId))
          return
        }
        if (method === 'POST' && rest.length === 3 && rest[2] === 'enable') {
          const body = await readJsonBody(req)
          if (typeof body.enabled !== 'boolean') {
            sendJson(res, 400, { error: { code: 'RUNTIME_INVALID', message: 'enabled must be a boolean' } })
            return
          }
          manager.setEnabled(runtimeId, body.enabled)
          sendJson(res, 200, await manager.detectRuntime(runtimeId))
          return
        }
        if (method === 'PATCH' && rest.length === 3 && rest[2] === 'config') {
          const body = await readJsonBody(req)
          const updated = manager.updateRuntimeConfig(runtimeId, body)
          sendJson(res, 200, { id: updated.id, config: updated.config })
          return
        }
        if (method === 'POST' && rest.length === 3 && rest[2] === 'test-connection') {
          const body = await readJsonBody(req)
          sendJson(res, 200, await manager.testConnection(runtimeId, body))
          return
        }
        if (method === 'GET' && rest.length === 3 && rest[2] === 'logs') {
          sendJson(res, 200, { runtimeId, logs: manager.getLogs(runtimeId) })
          return
        }
      }
      if (method === 'GET' && rest.length === 1 && rest[0] === 'transcript') {
        const sessionId = url.searchParams.get('sessionId')
        if (!sessionId) { sendJson(res, 400, { error: { code: 'RUNTIME_INVALID', message: 'sessionId is required' } }); return }
        const events = await eventsOfSession(sessionId)
        sendJson(res, 200, redactDeep({
          sessionId, rebuilt: true, source: 'durable-events+plugin-records',
          available: injectors.eventSource !== undefined, ...buildTranscriptView(events),
        }, 0, secrets))
        return
      }
      if (method === 'GET' && rest.length === 1 && rest[0] === 'activity') {
        const sessionId = url.searchParams.get('sessionId')
        if (!sessionId) { sendJson(res, 400, { error: { code: 'RUNTIME_INVALID', message: 'sessionId is required' } }); return }
        const events = await eventsOfSession(sessionId)
        sendJson(res, 200, redactDeep({
          sessionId, rebuilt: true, source: 'durable-events+plugin-records',
          available: injectors.eventSource !== undefined, ...buildActivityView(events),
        }, 0, secrets))
        return
      }
      if (method === 'GET' && rest.length === 1 && rest[0] === 'questions') {
        const sessionId = url.searchParams.get('sessionId')
        if (!sessionId) { sendJson(res, 400, { error: { code: 'RUNTIME_INVALID', message: 'sessionId is required' } }); return }
        const events = await eventsOfSession(sessionId)
        const fromSource = await resolveSource(injectors.questionSource, sessionId)
        const liveRaw = Array.isArray(fromSource) ? fromSource : (Array.isArray(fromSource?.questions) ? fromSource.questions : [])
        const persisted = buildTranscriptView(events).questions.map((question) => normalizeQuestion(question, 'persisted'))
        const live = liveRaw.map((question) => normalizeQuestion(question, 'live'))
        const questionIds = (question) => [question.id, question.requestId, question.questionId].filter((id) => id !== null && id !== undefined)
        const persistedIds = new Set(persisted.flatMap(questionIds))
        const questions = [...persisted, ...live.filter((question) => !questionIds(question).some((id) => persistedIds.has(id)))]
        const matrix = await matrixOf()
        const userQuestionCapability = Object.fromEntries(Object.entries(matrix).map(([driverId, state]) => [driverId,
          (state.supported ?? []).includes('permissions.userQuestions') ? 'supported'
            : (state.partial ?? []).includes('permissions.userQuestions') ? 'partial' : 'unsupported']))
        sendJson(res, 200, redactDeep({
          sessionId, rebuilt: true, available: injectors.questionSource !== undefined || injectors.eventSource !== undefined,
          source: 'durable-events+question-source', questions,
          capability: { 'permissions.userQuestions': userQuestionCapability },
        }, 0, secrets))
        return
      }
      if (method === 'GET' && rest.length === 1 && rest[0] === 'capabilities') {
        const matrix = await matrixOf()
        sendJson(res, 200, redactDeep({
          source: 'buildCapabilityMatrix(manifests, verifiedEvidence)',
          driverCount: Object.keys(matrix).length,
          matrix, summary: summarizeCapabilityMatrix(matrix),
        }, 0, secrets))
        return
      }
      if (method === 'GET' && rest.length === 1 && rest[0] === 'settings') {
        const sessionId = url.searchParams.get('sessionId') || undefined
        const matrix = await matrixOf()
        let supplied = injectors.settingsDescriptor
        try { supplied = typeof supplied === 'function' ? await supplied(matrix) : supplied } catch { supplied = undefined }
        const suppliedValues = supplied !== null && typeof supplied === 'object'
          ? (supplied.values !== null && typeof supplied.values === 'object' && !Array.isArray(supplied.values) ? supplied.values : supplied)
          : {}
        const values = { ...(await safeManagerSettings(manager)), ...suppliedValues }
        const descriptor = buildDockSettingsDescriptor(matrix, values, manager?.ctx)
        const auditEvents = await eventsOfSession(sessionId)
        descriptor.hostToolAudits = buildActivityView(auditEvents).activities.filter((item) => item.type === 'host-tool.audit')
        descriptor.capabilitySummary = summarizeCapabilityMatrix(matrix)
        sendJson(res, 200, redactDeep(descriptor, 0, secrets))
        return
      }
      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'unknown management endpoint' } })
    } catch (error) {
      const status = error instanceof RuntimeManagementError
        ? (error.code === 'RUNTIME_UNKNOWN' ? 404 : error.code === 'CONSOLE_UNAUTHORIZED' ? 401 : 400)
        : 500
      sendJson(res, status, {
        error: {
          code: error?.code ?? 'INTERNAL_ERROR',
          message: redactText(error?.message ?? String(error), secrets),
          ...(error?.details === undefined ? {} : { details: redactDeep(error.details, 0, secrets) }),
        },
      })
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      const address = server.address()
      const actualPort = typeof address === 'object' && address !== null ? address.port : port
      resolve({
        server,
        host,
        port: actualPort,
        url: `http://${host}:${actualPort}/`,
        token,
        close: () => new Promise((done) => {
          server.close(() => done())
          server.closeAllConnections?.()
        }),
      })
    })
  })
}
