/**
 * Pure mapping from ACP session/update notifications to canonical input
 * events. No DSH imports; the projection layer is responsible for DSH event
 * validation, persistence and live notifications.
 */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cloneJson(value, maxDepth = 6) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'object' || maxDepth <= 0) return undefined
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((item) => cloneJson(item, maxDepth - 1)).filter((item) => item !== undefined)
  }
  const out = {}
  for (const [key, item] of Object.entries(value).slice(0, 64)) {
    const cloned = cloneJson(item, maxDepth - 1)
    if (cloned !== undefined) out[key] = cloned
  }
  return out
}

function textBlock(text) {
  return { type: 'text', text: typeof text === 'string' ? text : String(text ?? '') }
}

function toCanonicalBlocksFromToolContent(content) {
  if (!Array.isArray(content)) return []
  const blocks = []
  for (const item of content) {
    if (!isPlainObject(item)) continue
    if (item.type === 'content' && isPlainObject(item.content)) {
      const block = item.content
      if (block.type === 'text' && typeof block.text === 'string') blocks.push(textBlock(block.text))
      else if (block.type === 'image') blocks.push(textBlock('[image ' + String(block.mimeType ?? 'unknown') + ']'))
      else if (block.type === 'audio') blocks.push(textBlock('[audio ' + String(block.mimeType ?? 'unknown') + ']'))
      else if (block.type === 'resource_link') blocks.push(textBlock('[resource_link ' + String(block.uri ?? '') + ']'))
      else if (block.type === 'resource' && typeof block.text === 'string') blocks.push(textBlock(block.text))
      else blocks.push(textBlock(JSON.stringify(block).slice(0, 2000)))
      continue
    }
    if (item.type === 'diff') {
      const path = typeof item.path === 'string' ? item.path : 'unknown'
      blocks.push(textBlock('File diff: ' + path + (typeof item.newText === 'string' ? '\n' + item.newText : '')))
      continue
    }
    if (item.type === 'terminal') {
      blocks.push(textBlock('[terminal ' + String(item.terminalId ?? 'unknown') + ']'))
      continue
    }
    blocks.push(textBlock(JSON.stringify(item).slice(0, 2000)))
  }
  return blocks
}

function toolNameOf(update, state) {
  if (typeof update.title === 'string' && update.title.length > 0) return update.title
  if (typeof update.kind === 'string' && update.kind.length > 0) return update.kind
  const cached = state.toolCalls?.get?.(update.toolCallId)
  return typeof cached === 'string' && cached.length > 0 ? cached : 'acp_tool'
}

export function acpNativeRef(update, id) {
  return {
    runtime: 'acp',
    type: typeof update?.sessionUpdate === 'string' ? update.sessionUpdate : 'unknown',
    ...(typeof id === 'string' && id.length > 0 ? { id } : {}),
  }
}

/**
 * Map one ACP `session/update` params object (notification params, containing
 * `sessionId` and `update`) into zero or more canonical input events.
 *
 * `state` carries the current turn/step and a Map of known tool names:
 *   { turn, step, toolCalls: Map<callId, toolName> }
 */
export function mapAcpUpdate(params, state = {}) {
  if (!isPlainObject(params)) return []
  const update = isPlainObject(params.update) ? params.update : {}
  const type = update.sessionUpdate
  if (typeof type !== 'string' || type.length === 0) return []
  const turn = Number.isSafeInteger(state.turn) ? state.turn : 1
  const step = Number.isSafeInteger(state.step) ? state.step : 1
  const native = acpNativeRef(update, update.toolCallId)
  const wrap = (eventType, payload) => {
    if (eventType === 'driver.raw') {
      const raw = cloneJson(update) ?? {}
      const rawNative = { ...native, raw }
      return {
        type: eventType,
        payload: { ...payload, native: rawNative, turn, step },
        native: rawNative,
      }
    }
    return {
      type: eventType,
      payload: { ...payload, turn, step },
      native,
    }
  }

  if (type === 'agent_message_chunk') {
    const content = isPlainObject(update.content) ? update.content : undefined
    if (content?.type === 'text' && typeof content.text === 'string') {
      return [wrap('agent.message.delta', {
        itemId: typeof state.messageId === 'string' && state.messageId.length > 0 ? state.messageId : `acp_msg_${turn}`,
        delta: content.text,
      })]
    }
    return [wrap('driver.raw', { nativeType: type, native: { ...native, raw: cloneJson(update) ?? {} } })]
  }

  if (type === 'agent_thought_chunk') {
    const content = isPlainObject(update.content) ? update.content : undefined
    if (content?.type === 'text' && typeof content.text === 'string') {
      return [wrap('agent.reasoning.delta', {
        itemId: typeof state.reasoningId === 'string' && state.reasoningId.length > 0 ? state.reasoningId : `acp_reasoning_${turn}`,
        delta: content.text,
      })]
    }
    return [wrap('driver.raw', { nativeType: type, native: { ...native, raw: cloneJson(update) ?? {} } })]
  }

  if (type === 'tool_call') {
    const callId = typeof update.toolCallId === 'string' && update.toolCallId.length > 0 ? update.toolCallId : undefined
    if (callId === undefined) {
      return [wrap('driver.raw', { nativeType: type, native: { ...native, raw: cloneJson(update) ?? {} } })]
    }
    const toolName = toolNameOf(update, state)
    state.toolCalls?.set?.(callId, toolName)
    return [wrap('tool.started', {
      origin: 'native',
      callId,
      toolName,
      arguments: update.rawInput,
      ...(typeof update.kind === 'string' ? { toolKind: update.kind } : {}),
      ...(typeof update.title === 'string' ? { title: update.title } : {}),
    })]
  }

  if (type === 'tool_call_update') {
    const callId = typeof update.toolCallId === 'string' && update.toolCallId.length > 0 ? update.toolCallId : undefined
    if (callId === undefined) {
      return [wrap('driver.raw', { nativeType: type, native: { ...native, raw: cloneJson(update) ?? {} } })]
    }
    const known = state.toolCalls?.has?.(callId) === true
    const toolName = toolNameOf(update, state)
    if (!known) state.toolCalls?.set?.(callId, toolName)
    const started = known
      ? []
      : [wrap('tool.started', {
        origin: 'native',
        callId,
        toolName,
        arguments: update.rawInput,
        ...(typeof update.kind === 'string' ? { toolKind: update.kind } : {}),
        ...(typeof update.title === 'string' ? { title: update.title } : {}),
      })]
    if (update.status === 'completed') {
      return [...started, wrap('tool.completed', {
        origin: 'native',
        callId,
        toolName,
        isError: false,
        content: toCanonicalBlocksFromToolContent(update.content),
        ...(update.rawOutput === undefined ? {} : { structured: cloneJson(update.rawOutput) }),
      })]
    }
    if (update.status === 'failed') {
      const content = toCanonicalBlocksFromToolContent(update.content)
      const message = content.map((block) => block.text).filter(Boolean).join('\n')
        || (typeof update.title === 'string' && update.title.length > 0 ? update.title : 'ACP tool failed')
      return [...started, wrap('tool.failed', {
        origin: 'native',
        callId,
        toolName,
        error: { message: message.slice(0, 4000) },
        ...(content.length > 0 ? { content } : {}),
      })]
    }
    if (update.status === 'pending' || update.status === 'in_progress') {
      return started.length > 0
        ? started
        : [wrap('driver.raw', { nativeType: type, native: { ...native, raw: cloneJson(update) ?? {} } })]
    }
    return [...started, wrap('driver.raw', { nativeType: type, native: { ...native, raw: cloneJson(update) ?? {} } })]
  }

  // Plan, mode, config, commands, metadata, usage, user echo and future
  // variants are preserved as raw events rather than silently dropped.
  return [wrap('driver.raw', {
    nativeType: type,
    native: { ...native, raw: cloneJson(update) ?? {} },
  })]
}

/** Convert a final ACP assistant stream into canonical content blocks. */
export function acpTextOutput(chunks) {
  const text = Array.isArray(chunks) ? chunks.filter((item) => typeof item === 'string').join('') : ''
  return text.length > 0 ? [textBlock(text)] : []
}

/** Extract plain text from ACP prompt content blocks for diagnostics. */
export function acpPromptText(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('')
}

export { toCanonicalBlocksFromToolContent }
