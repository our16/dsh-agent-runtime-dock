/**
 * Deterministic fake for the official `@anthropic-ai/claude-agent-sdk`
 * `query({ prompt, options })` surface. Used ONLY by contract tests so no
 * paid model call or real Claude Code process is needed; the real SDK smoke
 * lives in `claude-real-smoke.mjs` and is never replaced by this fake.
 *
 * The fake preserves the real query shape:
 *   - `prompt` is an AsyncIterable of SDKUserMessage (we keep consuming it
 *     until it ends, exactly like streaming input);
 *   - the returned Query is an AsyncIterable with `interrupt()` / `close()`;
 *   - `options.canUseTool(name, input, options)` is called for tool use and
 *     its PermissionResult decides whether the tool body runs.
 */

import { randomUUID } from 'node:crypto'
import { createSdkMcpServer as officialCreateSdkMcpServer } from '@anthropic-ai/claude-agent-sdk'

export const CLAUDE_TEST_MODEL_SELECTION = Object.freeze({ provider: 'm1-ping', model: 'ping' })
export const CLAUDE_TEST_MODEL_SECRET_REF = 'M4_CLAUDE_TEST_KEY'
export const CLAUDE_TEST_MODEL_SECRET = 'plain-claude-model-secret-9f2c'
export const CLAUDE_TEST_MODEL_ENDPOINT = 'https://api.deepseek.com/anthropic'

/**
 * Install minimal real-DSH services so Claude Model Binding resolves the
 * existing m1-ping test route without touching real credentials. Returns a
 * mutable state object so tests can change selection/endpoint/credential
 * behavior between sessions.
 */
export async function installClaudeTestModelServices(host, options = {}) {
  const state = {
    selection: { ...(options.selection ?? CLAUDE_TEST_MODEL_SELECTION) },
    endpoint: options.endpoint ?? CLAUDE_TEST_MODEL_ENDPOINT,
    secretRef: options.secretRef ?? CLAUDE_TEST_MODEL_SECRET_REF,
    secret: options.secret ?? CLAUDE_TEST_MODEL_SECRET,
    configured: options.configured !== false,
    resolve: options.resolveSecret ?? true,
    maxTokens: options.maxTokens ?? 8192,
    contextWindow: options.contextWindow ?? 200000,
    settingsRevision: 2,
  }
  host.adapter.resolveModel = async (provider, model) => ({
    provider,
    id: model,
    name: 'M4 Claude Test Model',
    context: { contextWindow: state.contextWindow },
    defaultMaxTokens: state.maxTokens,
  })
  host.ctx.llm.registerConfigurableProviders([{
    provider: 'm1-ping',
    displayName: 'M4 Claude Test Provider',
    settingsNs: 'llm-m1-test',
    settingsPath: [],
    defaultBaseURL: state.endpoint,
  }])
  host.ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ ...state.selection }),
  })
  host.ctx.provide('settings', {
    describe: () => [{
      ns: 'llm-m1-test',
      revision: state.settingsRevision,
      value: { apiKeyEnv: state.secretRef, baseURL: state.endpoint },
    }],
  })
  host.ctx.provide('credentials', {
    describe: async (ref) => ({
      configured: ref === state.secretRef && state.configured === true,
      source: 'file',
      writable: true,
      masked: '****',
    }),
    resolve: async (ref) => {
      if (ref !== state.secretRef) return undefined
      if (state.resolve === false) return undefined
      if (typeof state.resolve === 'function') return state.resolve(state)
      return { value: state.secret, source: 'file' }
    },
  })
  return state
}

export function extractPromptText(message) {
  const content = message?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('')
  }
  return ''
}

export function chunkText(text, size = 3) {
  const out = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out
}

function createCall(input, fakeOptions, calls) {
  const options = input.options ?? {}
  const sessionId = typeof options.resume === 'string' && options.resume.length > 0
    ? options.resume
    : typeof options.sessionId === 'string' && options.sessionId.length > 0
      ? options.sessionId
      : 'fake-claude-session'
  const queue = []
  let waiter
  let ended = false
  let failure
  let requestIdCounter = 0
  let uuidCounter = 0

  const call = {
    index: calls.length,
    prompt: input.prompt,
    options,
    sessionId,
    model: typeof options.model === 'string' ? options.model : 'claude-fake-model',
    prompts: [],
    promptText: '',
    firstPrompt: Promise.withResolvers(),
    permissionCalls: [],
    tools: [],
    streamClosed: false,
    closed: false,
    aborted: false,
    interrupted: false,
    interruptCount: 0,
    scriptError: undefined,
    nextUuid() { return 'fake-uuid-' + (++uuidCounter) },
    nextRequestId() { return 'fake-request-' + (++requestIdCounter) },
  }

  function flushWaiter() {
    if (waiter === undefined) return
    if (queue.length > 0) {
      const current = waiter
      waiter = undefined
      current.resolve({ value: queue.shift(), done: false })
      return
    }
    if (failure !== undefined) {
      const current = waiter
      waiter = undefined
      const error = failure
      failure = undefined
      ended = true
      current.reject(error)
      return
    }
    if (ended) {
      const current = waiter
      waiter = undefined
      current.resolve({ value: undefined, done: true })
    }
  }

  call.push = (message) => {
    if (call.closed || call.streamClosed) return false
    const envelope = {
      parent_tool_use_id: null,
      ...message,
      ...(message.uuid === undefined ? { uuid: call.nextUuid() } : {}),
      ...(message.session_id === undefined ? { session_id: call.sessionId } : {}),
    }
    queue.push(envelope)
    flushWaiter()
    return true
  }
  call.end = () => {
    ended = true
    flushWaiter()
  }
  call.fail = (error) => {
    failure = error instanceof Error ? error : new Error(String(error))
    ended = true
    flushWaiter()
  }

  call.pushInit = (overrides = {}) => call.push({
    type: 'system',
    subtype: 'init',
    model: call.model,
    cwd: options.cwd,
    claude_code_version: '2.1.358',
    tools: [],
    mcp_servers: [],
    permissionMode: options.permissionMode ?? 'default',
    apiKeySource: 'none',
    slash_commands: [],
    ...overrides,
  })

  call.streamText = (text, { deltas, index = 0, messageId = 'msg_fake_' + call.index + '_' + uuidCounter } = {}) => {
    const parts = Array.isArray(deltas) ? deltas : chunkText(String(text ?? ''))
    const base = (event) => call.push({ type: 'stream_event', event })
    base({
      type: 'message_start',
      message: {
        id: messageId, type: 'message', role: 'assistant', model: call.model,
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    })
    base({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
    for (const part of parts) {
      base({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: part } })
    }
    base({ type: 'content_block_stop', index })
    base({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } })
    base({ type: 'message_stop' })
    return parts.join('')
  }

  call.streamToolUse = ({ id, name, input, index = 0 }) => {
    const base = (event) => call.push({ type: 'stream_event', event })
    base({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } })
    base({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input ?? {}) } })
    base({ type: 'content_block_stop', index })
  }

  call.pushAssistant = (content, { stopReason = 'end_turn', messageId } = {}) => {
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
    return call.push({
      type: 'assistant',
      message: {
        id: messageId ?? ('msg_fake_' + call.index + '_' + (uuidCounter + 1)),
        type: 'message',
        role: 'assistant',
        model: call.model,
        content: blocks,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 5 },
      },
    })
  }

  call.pushUserToolResult = ({ toolUseId, content, isError = false }) => call.push({
    type: 'user',
    message: {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: content ?? '',
        is_error: isError === true,
      }],
    },
  })

  call.pushResult = (overrides = {}) => {
    const base = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 1,
      duration_api_ms: 1,
      num_turns: 1,
      result: '',
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 5 },
      modelUsage: {},
      permission_denials: [],
    }
    const message = { ...base, ...overrides }
    if (message.session_id === undefined) message.session_id = call.sessionId
    call.push(message)
    return message
  }

  call.pushErrorResult = (overrides = {}) => call.pushResult({
    subtype: 'error_during_execution',
    is_error: true,
    result: undefined,
    errors: ['Claude fake execution failed'],
    ...overrides,
  })

  call.askPermission = async (toolName, toolInput, permissionOptions = {}) => {
    const toolUseID = permissionOptions.toolUseID ?? ('toolu_fake_' + (++uuidCounter))
    const requestId = permissionOptions.requestId ?? ('perm_fake_' + uuidCounter)
    const record = {
      toolName,
      input: toolInput,
      toolUseID,
      requestId,
      options: {
        signal: options.abortController?.signal ?? new AbortController().signal,
        toolUseID,
        ...(permissionOptions.requestId === undefined ? {} : { requestId }),
      },
      result: undefined,
    }
    call.permissionCalls.push(record)
    if (typeof options.canUseTool !== 'function') {
      record.result = { behavior: 'allow', updatedInput: toolInput }
      return record.result
    }
    record.result = await options.canUseTool(toolName, toolInput, record.options)
    return record.result
  }

  /**
   * Simulate one Claude tool call: streams the tool_use block, pushes the
   * assistant tool_use message, asks canUseTool, and (only on allow) runs the
   * provided body and reports its tool_result.
   */
  call.runTool = async (spec = {}) => {
    const id = spec.id ?? ('toolu_fake_' + (++uuidCounter))
    const name = spec.name ?? 'Bash'
    const input = spec.input ?? {}
    const tool = { id, name, input, executed: false, permission: undefined, output: undefined, failed: false }
    call.tools.push(tool)
    call.streamToolUse({ id, name, input })
    call.pushAssistant([{ type: 'tool_use', id, name, input }], { stopReason: 'tool_use' })
    const permission = await call.askPermission(name, input, {
      toolUseID: id,
      ...(spec.requestId === undefined ? {} : { requestId: spec.requestId }),
    })
    tool.permission = permission
    if (permission?.behavior !== 'allow') {
      tool.failed = true
      tool.output = permission?.message ?? 'Denied'
      call.pushUserToolResult({ toolUseId: id, content: tool.output, isError: true })
      return tool
    }
    tool.executed = true
    try {
      if (typeof spec.execute === 'function') tool.output = await spec.execute({ input: permission.updatedInput ?? input, id })
      else tool.output = spec.result ?? 'tool ok'
      if (spec.isError === true) {
        tool.failed = true
        call.pushUserToolResult({ toolUseId: id, content: tool.output, isError: true })
      } else {
        call.pushUserToolResult({ toolUseId: id, content: tool.output, isError: false })
      }
    } catch (error) {
      tool.failed = true
      tool.output = String(error?.message ?? error)
      call.pushUserToolResult({ toolUseId: id, content: tool.output, isError: true })
    }
    return tool
  }

  call.interrupt = async () => {
    call.interruptCount += 1
    call.interrupted = true
    if (typeof fakeOptions.onInterrupt === 'function') {
      return fakeOptions.onInterrupt(call)
    }
    const mode = fakeOptions.interruptMode ?? 'result'
    if (mode === 'result') {
      call.pushErrorResult({ subtype: 'error_during_execution', errors: ['Claude fake interrupted'] })
    } else if (mode === 'end') {
      call.end()
    }
    return { still_queued: [] }
  }

  call.close = () => {
    if (call.closed) return
    call.closed = true
    call.end()
  }

  const query = {
    [Symbol.asyncIterator]() { return this },
    next() {
      if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
      if (failure !== undefined) {
        const error = failure
        failure = undefined
        ended = true
        return Promise.reject(error)
      }
      if (ended) return Promise.resolve({ value: undefined, done: true })
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject }
        flushWaiter()
      })
    },
    return() {
      call.streamClosed = true
      queue.length = 0
      ended = true
      flushWaiter()
      return Promise.resolve({ value: undefined, done: true })
    },
    throw(error) {
      call.streamClosed = true
      ended = true
      return Promise.reject(error)
    },
    interrupt() { return call.interrupt() },
    close() { call.close() },
  }
  call.query = query

  const abortSignal = options.abortController?.signal
  if (abortSignal !== undefined) {
    if (abortSignal.aborted) call.aborted = true
    else abortSignal.addEventListener('abort', () => {
      call.aborted = true
      call.end()
    }, { once: true })
  }

  // Consume the streaming prompt like the real SDK does, keeping it open
  // until the runtime closes the query (the input generator also stays open).
  void (async () => {
    try {
      for await (const message of input.prompt) {
        call.prompts.push(message)
        if (!call.firstPromptSettled) {
          call.firstPromptSettled = true
          call.promptText = extractPromptText(message)
          call.firstPrompt.resolve(message)
        }
        if (typeof fakeOptions.onPrompt === 'function') await fakeOptions.onPrompt(message, call)
      }
    } catch (error) {
      call.promptError = error
    }
  })()

  void (async () => {
    try {
      await call.firstPrompt.promise
      if (typeof fakeOptions.onCall === 'function') {
        await fakeOptions.onCall(call, calls)
        if (!call.closed) call.end()
        return
      }
      if (fakeOptions.autoRespond === false) return
      const reply = typeof fakeOptions.reply === 'function'
        ? fakeOptions.reply(call.promptText, call, calls.length)
        : (fakeOptions.reply ?? 'CLAUDE_FAKE_OK')
      const deltas = typeof fakeOptions.deltas === 'function'
        ? fakeOptions.deltas(call.promptText, call)
        : fakeOptions.deltas
      call.pushInit()
      call.streamText(reply, { ...(deltas === undefined ? {} : { deltas }) })
      call.pushAssistant(reply)
      call.pushResult({ result: reply })
      if (fakeOptions.autoEnd !== false) call.end()
    } catch (error) {
      call.scriptError = error
      call.fail(error)
    }
  })()

  return call
}

/**
 * Create a fake SDK with the official `query({ prompt, options })` signature.
 * Fake options: `reply`, `deltas`, `autoRespond`, `autoEnd`, `onCall`,
 * `onPrompt`, `onInterrupt`, `interruptMode` ('result' | 'end' | 'none').
 */
export function createFakeClaudeSdk(fakeOptions = {}) {
  const calls = []
  const sdk = {
    calls,
    createSdkMcpServer: fakeOptions.createSdkMcpServer ?? officialCreateSdkMcpServer,
    query(input) {
      if (input === null || typeof input !== 'object' || input.prompt === undefined) {
        throw new TypeError('fake Claude SDK query() requires { prompt, options }')
      }
      const call = createCall(input, fakeOptions, calls)
      if (typeof fakeOptions.onQuery === 'function') fakeOptions.onQuery(call, sdk)
      calls.push(call)
      return call.query
    },
  }
  return sdk
}

export { randomUUID as fakeUuid }
