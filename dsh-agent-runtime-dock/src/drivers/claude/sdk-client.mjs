/**
 * Minimal wrapper around the official `@anthropic-ai/claude-agent-sdk`
 * `query()` API (pinned 0.3.358). The SDK can be injected for deterministic
 * contract tests; production uses the official package lazily so importing the
 * driver module does not spawn or authenticate anything.
 */

import { claudeError, redactClaudeText, sanitizeClaudeCause } from './errors.mjs'

/** Lazy loader for the official SDK (keeps bare module import side-effect free). */
export async function loadOfficialClaudeSdk() {
  return import('@anthropic-ai/claude-agent-sdk')
}

/**
 * One user message as a streaming-input AsyncIterable. Streaming input keeps
 * the SDK's control requests (interrupt/close/canUseTool) available for the
 * turn, so after yielding the message the generator stays open until the
 * query record aborts its input signal.
 */
export async function* singleUserPrompt(text, options = {}) {
  yield {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: String(text ?? '') }] },
    parent_tool_use_id: null,
  }
  const signal = options.signal
  if (signal === undefined) return
  if (signal.aborted) return
  await new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function collectEnvSecrets(env) {
  if (!isPlainObject(env)) return []
  const values = []
  for (const key of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
    const value = env[key]
    if (typeof value === 'string' && value.length > 0) values.push(value)
  }
  return [...new Set(values)]
}

/**
 * Diagnostic copy of SDK options. Env values (which may contain credentials
 * or host secrets) are replaced with `[REDACTED]` while key names remain
 * visible for auditing. Never call this to build the options passed to SDK.
 */
export function sanitizeClaudeQueryOptionsForDiagnostics(options = {}) {
  const copy = { ...options }
  if (isPlainObject(copy.env)) {
    copy.env = Object.fromEntries(Object.keys(copy.env).map((key) => [key, '[REDACTED]']))
  }
  return copy
}

/**
 * Pure builder for the SDK `Options` object. Only verified SDK fields are set;
 * no credentials are read or written here.
 */
export function buildClaudeQueryOptions(input = {}) {
  const options = {
    cwd: input.cwd,
    permissionMode: input.permissionMode ?? 'default',
    settingSources: Array.isArray(input.settingSources) ? [...input.settingSources] : [],
    includePartialMessages: input.includePartialMessages !== false,
  }
  if (isPlainObject(input.mcpServers) && Object.keys(input.mcpServers).length > 0) {
    options.mcpServers = { ...input.mcpServers }
  }
  if (Array.isArray(input.allowedTools)) {
    const allowedTools = input.allowedTools.filter((name) => typeof name === 'string' && name.length > 0)
    if (allowedTools.length > 0) options.allowedTools = allowedTools
  }
  if (input.abortController !== undefined) options.abortController = input.abortController
  if (typeof input.canUseTool === 'function') options.canUseTool = input.canUseTool
  if (typeof input.model === 'string' && input.model.length > 0) options.model = input.model
  if (typeof input.effort === 'string' && input.effort.length > 0) options.effort = input.effort
  if (isPlainObject(input.thinking)) options.thinking = { ...input.thinking }
  if (Array.isArray(input.tools)) {
    options.tools = input.tools.filter((name) => typeof name === 'string')
  } else if (isPlainObject(input.tools)
    && input.tools.type === 'preset' && input.tools.preset === 'claude_code') {
    options.tools = { type: 'preset', preset: 'claude_code' }
  }
  if (input.systemPrompt !== undefined) options.systemPrompt = input.systemPrompt
  if (typeof input.resume === 'string' && input.resume.length > 0) options.resume = input.resume
  else if (typeof input.sessionId === 'string' && input.sessionId.length > 0) options.sessionId = input.sessionId
  if (input.env !== undefined && input.env !== null && typeof input.env === 'object') options.env = { ...input.env }
  if (input.extraArgs !== undefined && input.extraArgs !== null && typeof input.extraArgs === 'object') {
    options.extraArgs = { ...input.extraArgs }
  }
  if (typeof input.pathToClaudeCodeExecutable === 'string' && input.pathToClaudeCodeExecutable.length > 0) {
    options.pathToClaudeCodeExecutable = input.pathToClaudeCodeExecutable
  }
  if (Number.isInteger(input.maxTurns) && input.maxTurns > 0) options.maxTurns = input.maxTurns
  if (typeof input.stderr === 'function') options.stderr = input.stderr
  return options
}

export class ClaudeSdkClient {
  constructor(options = {}) {
    this.sdk = options.sdk
    this.defaults = { ...(options.defaults ?? {}) }
    this.onStderr = options.onStderr
    this.started = false
    this.closed = false
    this.activeQueries = new Set()
    this.stderrLog = ''
  }

  async start() {
    if (this.started) return this
    if (this.sdk === undefined || this.sdk === null) {
      try {
        this.sdk = await loadOfficialClaudeSdk()
      } catch (error) {
        throw claudeError('CLAUDE_SDK_UNAVAILABLE', 'The official @anthropic-ai/claude-agent-sdk could not be loaded: ' + redactClaudeText(error?.message ?? error), { cause: error })
      }
    }
    if (typeof this.sdk?.query !== 'function') {
      throw claudeError('CLAUDE_SDK_UNAVAILABLE', 'Injected Claude SDK does not expose query()')
    }
    this.started = true
    return this
  }

  /**
   * Construct one official SDK in-process MCP server for a turn. The SDK
   * exposes createSdkMcpServer() alongside query(); production loads the
   * official package lazily in start().
   */
  createSdkMcpServer(options) {
    if (typeof this.sdk?.createSdkMcpServer !== 'function') {
      throw claudeError('CLAUDE_HOST_TOOL_BRIDGE_FAILED', 'The Claude SDK does not expose createSdkMcpServer()')
    }
    return this.sdk.createSdkMcpServer(options)
  }

  /**
   * Start one per-turn SDK query. Returns a record owning the Query object.
   */
  async startQuery(input = {}) {
    if (!this.started) await this.start()
    if (this.closed) throw claudeError('CLAUDE_DISPOSED', 'Claude SDK client is closed')
    const abortController = input.abortController ?? new AbortController()
    const inputAbort = new AbortController()
    const options = buildClaudeQueryOptions({
      ...this.defaults,
      abortController,
      canUseTool: input.canUseTool ?? this.defaults.canUseTool,
      resume: input.resume,
      sessionId: input.sessionId,
      mcpServers: input.mcpServers,
      allowedTools: input.allowedTools,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
      ...(input.thinking === undefined ? {} : { thinking: input.thinking }),
      ...(input.env === undefined ? {} : { env: input.env }),
    })
    const secretValues = collectEnvSecrets(options.env)
    options.stderr = (chunk) => {
      const text = redactClaudeText(String(chunk ?? ''), secretValues)
      this.stderrLog = redactClaudeText(this.stderrLog + text, secretValues).slice(-16_384)
      try { this.onStderr?.(text) } catch { /* diagnostics are contained */ }
    }
    let query
    try {
      query = this.sdk.query({ prompt: singleUserPrompt(input.text ?? '', { signal: inputAbort.signal }), options })
    } catch (error) {
      inputAbort.abort()
      const message = redactClaudeText(error?.message ?? error, secretValues)
      throw claudeError('CLAUDE_START_FAILED', 'Claude SDK query() failed to start: ' + message, {
        cause: sanitizeClaudeCause(error, secretValues),
      })
    }
    if (query === null || query === undefined || typeof query[Symbol.asyncIterator] !== 'function') {
      inputAbort.abort()
      throw claudeError('CLAUDE_START_FAILED', 'Claude SDK query() did not return an AsyncIterable')
    }
    const record = {
      query,
      turn: input.turn,
      // Diagnostic options never retain the raw child env (which may hold
      // credentials). The real options object is passed to SDK.query() above.
      options: sanitizeClaudeQueryOptionsForDiagnostics(options),
      abortController,
      inputAbort,
      closed: false,
      startedAt: Date.now(),
    }
    Object.defineProperty(record, 'redactText', {
      enumerable: false,
      value: (value) => redactClaudeText(value, secretValues),
    })
    Object.defineProperty(record, 'sanitizeCause', {
      enumerable: false,
      value: (error) => sanitizeClaudeCause(error, secretValues),
    })
    this.activeQueries.add(record)
    if (typeof query.interrupt === 'function') {
      // Keep Query prototype calls bound to the real Query object.
      record.interrupt = () => query.interrupt()
    }
    record.close = () => {
      if (record.closed) return
      record.closed = true
      try { inputAbort.abort() } catch { /* ignore */ }
      try { query.close?.() } catch { /* ignore */ }
    }
    return record
  }

  releaseQuery(record) {
    if (record === undefined || record === null) return
    this.activeQueries.delete(record)
  }

  async close() {
    this.closed = true
    const records = [...this.activeQueries]
    for (const record of records) {
      try { record.close?.() } catch { /* best effort */ }
      this.activeQueries.delete(record)
    }
  }
}
