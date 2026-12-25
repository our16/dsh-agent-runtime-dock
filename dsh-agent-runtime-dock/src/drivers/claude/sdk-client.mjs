/**
 * Minimal wrapper around the official `@anthropic-ai/claude-agent-sdk`
 * `query()` API (pinned 0.3.358). The SDK can be injected for deterministic
 * contract tests; production uses the official package lazily so importing the
 * driver module does not spawn or authenticate anything.
 */

import { claudeError, redactClaudeText, sanitizeClaudeCause } from './errors.mjs'
import { resolveClaudeExtensions } from './extensions.mjs'

/** Lazy loader for the official SDK (keeps bare module import side-effect free). */
export async function loadOfficialClaudeSdk() {
  return import('@anthropic-ai/claude-agent-sdk')
}

export const CLAUDE_PROMPT_PRIORITIES = Object.freeze(['now', 'next', 'later'])

/**
 * Pushable AsyncIterable<SDKUserMessage> for one active SDK query.
 * The first yield is the initial prompt; subsequent SDKUserMessages are pushed
 * with priority ('now' for steer, 'later' for inject) and origin metadata.
 * Closing the stream or aborting its signal settles every pending push so a
 * turn can never leave a dangling mid-turn interaction.
 */
export class ClaudePromptStream {
  constructor(initialContent, options = {}) {
    const content = Array.isArray(initialContent)
      ? initialContent
      : [{ type: 'text', text: String(initialContent ?? '') }]
    if (content.length === 0) throw new TypeError('ClaudePromptStream requires initial content')
    this.initialMessage = {
      type: 'user',
      message: { role: 'user', content: [...content] },
      parent_tool_use_id: null,
    }
    this.signal = options.signal
    this.queue = []
    this.deliveries = []
    this.waiter = undefined
    this.sentInitial = false
    this.closed = false
    this.closeReason = undefined
    this.onAbort = () => this.close('aborted')
    if (this.signal !== undefined) {
      if (this.signal.aborted) this.close('aborted')
      else this.signal.addEventListener('abort', this.onAbort, { once: true })
    }
  }

  push(content, options = {}) {
    const priority = options.priority ?? 'now'
    if (!CLAUDE_PROMPT_PRIORITIES.includes(priority)) {
      throw new TypeError('Claude prompt priority must be one of ' + CLAUDE_PROMPT_PRIORITIES.join(', '))
    }
    if (this.closed) {
      return Promise.reject(new Error('Claude prompt stream is closed: ' + String(this.closeReason)))
    }
    const blocks = Array.isArray(content) ? content : [{ type: 'text', text: String(content ?? '') }]
    if (blocks.length === 0) return Promise.reject(new Error('Claude prompt push requires content'))
    const message = {
      type: 'user',
      message: { role: 'user', content: [...blocks] },
      parent_tool_use_id: null,
      priority,
      ...(options.origin === undefined ? {} : { origin: options.origin }),
    }
    const ack = Promise.withResolvers()
    const delivery = { message, priority, metadata: { ...(options.metadata ?? {}) }, ack }
    this.queue.push(delivery)
    this._flush()
    return ack.promise.then(() => delivery)
  }

  _shift() {
    const delivery = this.queue.shift()
    this.deliveries.push(delivery.metadata)
    delivery.ack.resolve(delivery)
    return { value: delivery.message, done: false }
  }

  /** Remove a not-yet-pulled delivery (deadline/abort) so it can never reach the SDK late. */
  cancelPending(predicate) {
    const removed = []
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      const delivery = this.queue[index]
      if (predicate(this.queue[index].metadata, delivery.message) !== true) continue
      this.queue.splice(index, 1)
      delivery.ack.reject(new Error('Claude prompt delivery cancelled'))
      removed.push(delivery.metadata)
    }
    return removed.length
  }

  _flush() {
    if (this.waiter === undefined) return
    if (this.queue.length > 0) {
      const waiter = this.waiter
      this.waiter = undefined
      waiter.resolve(this._shift())
      return
    }
    if (this.closed) {
      const waiter = this.waiter
      this.waiter = undefined
      waiter.resolve({ value: undefined, done: true })
    }
  }

  close(reason = 'closed') {
    if (this.closed) return
    this.closed = true
    this.closeReason = reason
    for (const delivery of this.queue.splice(0)) {
      delivery.ack.reject(new Error('Claude prompt stream closed: ' + reason))
    }
    this._flush()
    if (this.signal !== undefined) this.signal.removeEventListener('abort', this.onAbort)
  }

  [Symbol.asyncIterator]() { return this }
  next() {
    if (!this.sentInitial) {
      this.sentInitial = true
      return Promise.resolve({ value: this.initialMessage, done: false })
    }
    if (this.queue.length > 0) return Promise.resolve(this._shift())
    if (this.closed) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve) => { this.waiter = { resolve }; this._flush() })
  }
  return() {
    this.close('return')
    return Promise.resolve({ value: undefined, done: true })
  }
}

/** One user message as a streaming-input AsyncIterable (legacy text helper). */
export function singleUserPrompt(text, options = {}) {
  return new ClaudePromptStream([{ type: 'text', text: String(text ?? '') }], options)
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
  if (isPlainObject(copy.mcpServers)) {
    copy.mcpServers = Object.fromEntries(Object.entries(copy.mcpServers).map(([name, server]) => [
      name,
      isPlainObject(server) ? {
        ...server,
        ...(isPlainObject(server.env) ? { env: Object.fromEntries(Object.keys(server.env).map((key) => [key, '[REDACTED]'])) } : {}),
        ...(isPlainObject(server.headers) ? { headers: Object.fromEntries(Object.keys(server.headers).map((key) => [key, '[REDACTED]'])) } : {}),
      } : server,
    ]))
  }
  if (isPlainObject(copy.hooks)) {
    copy.hooks = Object.fromEntries(Object.keys(copy.hooks).map((event) => [event, '[HOOKS_REDACTED]']))
  }
  return copy
}

/**
 * Pure builder for the SDK `Options` object. Only verified SDK fields are set;
 * no credentials are read or written here.
 */
export function buildClaudeQueryOptions(input = {}) {
  const extensions = resolveClaudeExtensions({
    ...input,
    mcpServers: isPlainObject(input.mcpServers) ? input.mcpServers : undefined,
    hooks: isPlainObject(input.hooks) ? input.hooks : undefined,
    plugins: Array.isArray(input.plugins) ? input.plugins : undefined,
  })
  const options = {
    cwd: input.cwd,
    permissionMode: input.permissionMode ?? 'default',
    settingSources: extensions.settingSources,
    includePartialMessages: input.includePartialMessages !== false,
  }
  if (extensions.mcpServers !== undefined && Object.keys(extensions.mcpServers).length > 0) {
    options.mcpServers = extensions.mcpServers
  }
  if (extensions.hooks !== undefined) {
    options.hooks = extensions.hooks
  }
  if (extensions.plugins !== undefined) {
    options.plugins = extensions.plugins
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
    const promptStream = input.prompt && typeof input.prompt[Symbol.asyncIterator] === 'function'
      ? input.prompt
      : new ClaudePromptStream(input.content ?? input.text ?? '', { signal: inputAbort.signal })
    let query
    try {
      query = this.sdk.query({ prompt: promptStream, options })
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
      promptStream,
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
      try { promptStream.close?.('query-closed') } catch { /* ignore */ }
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
