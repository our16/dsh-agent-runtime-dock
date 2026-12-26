/**
 * S1 pure Historical Message Compatibility Adapter prototype (RFC §7.3).
 *
 * Request-view only: converts a copy of DSH-derived messages for a target
 * provider profile. It performs no I/O, never mutates the input array or its
 * message objects, never reorders/drops/merges messages, and never exposes
 * reasoning/thinking content. Output is deterministic for the same input and
 * target profile.
 *
 * The generic prototype keeps roles/order/message count; when a historical tool
 * result is downgraded to text (foreign/orphan/unknown tool), its role becomes
 * `user` because a provider cannot accept a `tool` result without a matching
 * target tool_use. The message position and surrounding turn boundaries stay
 * intact.
 */

export const SUPPORTED_BLOCK_TYPES_DEFAULT = Object.freeze(['text'])
export const DEFAULT_MAX_ARGS_CHARS = 2000
export const DEFAULT_MAX_RESULT_CHARS = 8000
export const DEFAULT_MAX_BLOCK_CHARS = 2000

function deepClone(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => deepClone(item))
  const copy = {}
  for (const [key, item] of Object.entries(value)) copy[key] = deepClone(item)
  return copy
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

function safeStringify(value) {
  try {
    const text = stableStringify(value)
    return text === undefined ? String(value) : text
  } catch {
    return String(value)
  }
}

function truncateText(text, maxChars, label, stats) {
  const value = String(text)
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars) || maxChars < 0 || value.length <= maxChars) {
    return value
  }
  if (label === 'args') stats.truncatedArgs += 1
  else stats.truncatedResults += 1
  return `${value.slice(0, maxChars)}\n...[truncated ${label}; originalChars=${value.length}]`
}

function normalizeArguments(raw, maxChars, stats) {
  let rawText
  if (typeof raw === 'string') rawText = raw
  else rawText = safeStringify(raw ?? {})
  let parsed
  let validJson = true
  try {
    parsed = JSON.parse(rawText)
  } catch {
    validJson = false
  }
  let normalized
  if (validJson) normalized = stableStringify(parsed)
  else normalized = JSON.stringify(rawText)
  if (!validJson || normalized !== rawText) stats.normalizedArgs += 1
  return {
    text: truncateText(normalized, maxChars, 'args', stats),
    validJson,
  }
}

function isValidArguments(raw) {
  if (typeof raw !== 'string') return false
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch {
    return false
  }
}

function readableTextOf(block, maxChars) {
  if (typeof block?.text === 'string') return block.text
  if (typeof block?.content === 'string') return block.content
  if (typeof block?.value === 'string') return block.value
  const text = safeStringify(block)
  return typeof maxChars === 'number' ? text.slice(0, maxChars) : text
}

function unknownBlockPlaceholder(block, maxChars) {
  const type = typeof block?.type === 'string' && block.type.length > 0 ? block.type : 'unknown'
  return `[unsupported historical content block: ${type}]\n${readableTextOf(block, maxChars)}`
}

function supportedBlockTypesOf(profile) {
  const value = profile?.supportedBlockTypes
  if (value instanceof Set) return value
  if (Array.isArray(value)) return new Set(value.filter((type) => typeof type === 'string'))
  return new Set(SUPPORTED_BLOCK_TYPES_DEFAULT)
}

function targetToolCatalogOf(profile) {
  const value = profile?.targetToolCatalog
  if (value instanceof Set) return value
  if (Array.isArray(value)) return new Set(value.filter((name) => typeof name === 'string'))
  return new Set()
}

function sourceDriverForCall(profile, message, block, callId) {
  const mapping = profile?.sourceDriverByToolCall
  if (mapping instanceof Map && mapping.has(callId)) return String(mapping.get(callId))
  if (isPlainObject(mapping) && Object.hasOwn(mapping, callId)) return String(mapping[callId])
  if (typeof block?.sourceDriver === 'string' && block.sourceDriver.length > 0) return block.sourceDriver
  if (typeof message?.sourceDriver === 'string' && message.sourceDriver.length > 0) return message.sourceDriver
  if (typeof profile?.sourceDriver === 'string' && profile.sourceDriver.length > 0) return profile.sourceDriver
  return 'unknown'
}

function toolCallIdOf(block, index) {
  if (typeof block?.id === 'string' && block.id.length > 0) return block.id
  if (typeof block?.callId === 'string' && block.callId.length > 0) return block.callId
  return `unknown-call-${index}`
}

function toolResultCallIdOf(message, index) {
  if (typeof message?.toolCallId === 'string' && message.toolCallId.length > 0) return message.toolCallId
  if (typeof message?.source?.callId === 'string' && message.source.callId.length > 0) return message.source.callId
  if (typeof message?.callId === 'string' && message.callId.length > 0) return message.callId
  return `unknown-result-${index}`
}

function newStats() {
  return {
    adapted: false,
    messagesIn: 0,
    messagesOut: 0,
    toolCalls: 0,
    knownToolCalls: 0,
    foreignToolCalls: 0,
    pairedToolCalls: 0,
    orphanCalls: 0,
    orphanResults: 0,
    consecutiveToolCalls: 0,
    reasoningStripped: 0,
    unknownBlocks: 0,
    normalizedArgs: 0,
    truncatedArgs: 0,
    truncatedResults: 0,
    emptyMessagesReplaced: 0,
    malformedMessages: 0,
    degradedCallIds: [],
  }
}

/**
 * @param {object[]} messages DSH deriveMessages() output (array of Message).
 * @param {{
 *   providerKind?: string,
 *   targetToolCatalog?: Iterable<string>,
 *   supportedBlockTypes?: Iterable<string>,
 *   sourceDriver?: string,
 *   sourceDriverByToolCall?: Map<string,string> | Record<string,string>,
 *   maxArgsChars?: number,
 *   maxResultChars?: number,
 *   maxBlockChars?: number,
 * }} targetProfile
 */
export function inspectAndAdapt(messages, targetProfile = {}) {
  if (!Array.isArray(messages)) throw new TypeError('inspectAndAdapt requires a messages array')
  const profile = isPlainObject(targetProfile) ? targetProfile : {}
  const targetTools = targetToolCatalogOf(profile)
  const supportedBlocks = supportedBlockTypesOf(profile)
  const maxArgsChars = Number.isFinite(profile.maxArgsChars) ? profile.maxArgsChars : DEFAULT_MAX_ARGS_CHARS
  const maxResultChars = Number.isFinite(profile.maxResultChars) ? profile.maxResultChars : DEFAULT_MAX_RESULT_CHARS
  const maxBlockChars = Number.isFinite(profile.maxBlockChars) ? profile.maxBlockChars : DEFAULT_MAX_BLOCK_CHARS
  const stats = newStats()
  stats.messagesIn = messages.length

  const isReasoningType = (type) => type === 'reasoning' || type === 'thinking'
  const isSupportedContentBlock = (block) => isPlainObject(block)
    && typeof block.type === 'string'
    && (block.type === 'text' || supportedBlocks.has(block.type))

  // Structural validation + call/result pairing, all read-only.
  let structurallyValid = true
  const callRecords = []
  const callById = new Map()
  const resultRecords = []
  const resultByCallId = new Map()
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex]
    if (!isPlainObject(message) || typeof message.role !== 'string' || !Array.isArray(message.content)) {
      structurallyValid = false
      continue
    }
    if (message.content.length === 0) structurallyValid = false
    let callCountInMessage = 0
    for (let blockIndex = 0; blockIndex < message.content.length; blockIndex += 1) {
      const block = message.content[blockIndex]
      if (!isPlainObject(block) || typeof block.type !== 'string') {
        structurallyValid = false
        continue
      }
      if (block.type === 'tool-call') {
        callCountInMessage += 1
        const callId = toolCallIdOf(block, callRecords.length)
        const name = typeof block.name === 'string' ? block.name : ''
        const record = {
          messageIndex,
          blockIndex,
          callId,
          name,
          arguments: block.arguments,
          sourceDriver: sourceDriverForCall(profile, message, block, callId),
          known: targetTools.has(name),
          validArgs: isValidArguments(block.arguments),
          paired: false,
          resultIndex: -1,
          resultBlock: undefined,
        }
        callRecords.push(record)
        if (!callById.has(callId)) callById.set(callId, [])
        callById.get(callId).push(record)
        if (!record.known || !record.validArgs) structurallyValid = false
      }
    }
    if (callCountInMessage > 1) stats.consecutiveToolCalls += callCountInMessage - 1
    if (message.role === 'tool') {
      const callId = toolResultCallIdOf(message, messageIndex)
      const record = { messageIndex, callId, matchedCall: undefined }
      resultRecords.push(record)
      if (!resultByCallId.has(callId)) resultByCallId.set(callId, [])
      resultByCallId.get(callId).push(record)
    }
  }
  for (const call of callRecords) {
    const candidates = resultByCallId.get(call.callId) ?? []
    const result = candidates.find((entry) => entry.matchedCall === undefined)
    if (result !== undefined) {
      result.matchedCall = call
      call.paired = true
      call.resultIndex = result.messageIndex
      call.resultBlock = result
    }
  }
  for (const result of resultRecords) {
    if (result.matchedCall === undefined) structurallyValid = false
  }
  for (const call of callRecords) {
    if (!call.paired) structurallyValid = false
  }
  const callByMessageBlock = new Map()
  for (const call of callRecords) {
    if (!callByMessageBlock.has(call.messageIndex)) callByMessageBlock.set(call.messageIndex, new Map())
    callByMessageBlock.get(call.messageIndex).set(call.blockIndex, call)
  }

  // Check fast path over content blocks (reasoning/unknown/unsupported/bad tool
  // calls force adaptation).
  let fastPath = structurallyValid
  if (fastPath) {
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
      const message = messages[messageIndex]
      if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'tool'
        && message.role !== 'system' && message.role !== 'developer') {
        fastPath = false
        break
      }
      for (let blockIndex = 0; blockIndex < message.content.length; blockIndex += 1) {
        const block = message.content[blockIndex]
        if (!isPlainObject(block) || typeof block.type !== 'string') {
          fastPath = false
          break
        }
        if (isReasoningType(block.type)) {
          fastPath = false
          break
        }
        if (block.type === 'tool-call') {
          if (message.role !== 'assistant') {
            fastPath = false
            break
          }
          const call = callByMessageBlock.get(messageIndex)?.get(blockIndex)
          if (call === undefined || !call.known || !call.paired || !call.validArgs) {
            fastPath = false
            break
          }
          continue
        }
        if (block.type === 'tool-addition' || block.type === 'tool-removal') {
          if (message.role !== 'developer') {
            fastPath = false
            break
          }
          continue
        }
        if (!isSupportedContentBlock(block)) {
          fastPath = false
          break
        }
      }
      if (!fastPath) break
    }
  }

  if (fastPath) {
    stats.toolCalls = callRecords.length
    stats.knownToolCalls = callRecords.length
    stats.pairedToolCalls = callRecords.length
    stats.messagesOut = messages.length
    stats.adapted = false
    return { messages: deepClone(messages), stats }
  }

  stats.adapted = true
  const degradedCallIds = new Set()
  const output = []
  const resultByMessageIndex = new Map(resultRecords.map((entry) => [entry.messageIndex, entry]))
  const convertedCallIds = new Set()
  for (const call of callRecords) {
    stats.toolCalls += 1
    if (call.known) stats.knownToolCalls += 1
    else stats.foreignToolCalls += 1
    if (call.paired) stats.pairedToolCalls += 1
    else stats.orphanCalls += 1
    const leaveNative = call.known && call.validArgs && call.paired
    if (!leaveNative) convertedCallIds.add(call.callId)
  }

  const placeholderForEmpty = (role) => `[historical ${role} message had no compatible visible content]`

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const original = messages[messageIndex]
    if (!isPlainObject(original) || typeof original.role !== 'string' || !Array.isArray(original.content)) {
      stats.malformedMessages += 1
      const role = original?.role === 'assistant' ? 'assistant' : 'user'
      output.push({
        id: `s1-malformed-${messageIndex}`,
        role,
        source: role === 'assistant' ? { kind: 'model', provider: 'unknown', model: 'unknown' } : { kind: 'user' },
        content: [{ type: 'text', text: `[malformed historical message at index ${messageIndex}; preserved as text placeholder]` }],
      })
      continue
    }
    const copy = deepClone(original)
    if (copy.role === 'assistant') {
      const newContent = []
      const callMap = callByMessageBlock.get(messageIndex) ?? new Map()
      for (let blockIndex = 0; blockIndex < copy.content.length; blockIndex += 1) {
        const block = copy.content[blockIndex]
        if (!isPlainObject(block) || typeof block.type !== 'string') {
          stats.unknownBlocks += 1
          newContent.push({ type: 'text', text: unknownBlockPlaceholder(block, maxBlockChars) })
          continue
        }
        if (isReasoningType(block.type)) {
          stats.reasoningStripped += 1
          continue
        }
        if (block.type === 'tool-call') {
          const call = callMap.get(blockIndex)
          const callId = call?.callId ?? toolCallIdOf(block, blockIndex)
          const leaveNative = call !== undefined && call.known && call.validArgs && call.paired
          if (leaveNative) {
            newContent.push(block)
            continue
          }
          const sourceDriver = call?.sourceDriver ?? sourceDriverForCall(profile, copy, block, callId)
          const normalized = normalizeArguments(block.arguments, maxArgsChars, stats)
          const statusLabel = call?.paired ? 'historical-paired' : 'unknown'
          const header = `[历史工具调用（由 ${sourceDriver} 执行）; callId=${callId}; status=${statusLabel}]\n${typeof block.name === 'string' ? block.name : 'unknown'}(${normalized.text})`
          newContent.push({ type: 'text', text: header })
          if (call !== undefined) degradedCallIds.add(callId)
          continue
        }
        if (isSupportedContentBlock(block)) {
          newContent.push(block)
          continue
        }
        stats.unknownBlocks += 1
        newContent.push({ type: 'text', text: unknownBlockPlaceholder(block, maxBlockChars) })
      }
      if (newContent.length === 0) {
        stats.emptyMessagesReplaced += 1
        newContent.push({ type: 'text', text: placeholderForEmpty('assistant') })
      }
      copy.content = newContent
      output.push(copy)
      continue
    }

    if (copy.role === 'tool') {
      const resultRecord = resultByMessageIndex.get(messageIndex)
      const call = resultRecord?.matchedCall
      const callId = resultRecord?.callId ?? toolResultCallIdOf(copy, messageIndex)
      const converted = call === undefined || convertedCallIds.has(call.callId)
      // Extract visible result text, stripping reasoning and replacing unknown
      // blocks. Status is derived from the original durable tool message.
      const resultParts = []
      for (const block of copy.content) {
        if (!isPlainObject(block) || typeof block.type !== 'string') {
          stats.unknownBlocks += 1
          resultParts.push(unknownBlockPlaceholder(block, maxBlockChars))
          continue
        }
        if (isReasoningType(block.type)) {
          stats.reasoningStripped += 1
          continue
        }
        if (block.type === 'text') {
          resultParts.push(block.text)
          continue
        }
        if (isSupportedContentBlock(block)) {
          resultParts.push(readableTextOf(block, maxBlockChars))
          continue
        }
        stats.unknownBlocks += 1
        resultParts.push(unknownBlockPlaceholder(block, maxBlockChars))
      }
      const resultText = truncateText(resultParts.join('\n'), maxResultChars, 'result', stats)
      if (converted) {
        const isOrphan = call === undefined
        if (isOrphan) stats.orphanResults += 1
        const status = isOrphan ? 'unknown' : (copy.isError === true ? 'error' : 'completed')
        const sourceDriver = call?.sourceDriver ?? sourceDriverForCall(profile, copy, undefined, callId)
        output.push({
          id: copy.id ?? `s1-tool-result-${messageIndex}`,
          role: 'user',
          source: { kind: 'user' },
          content: [{
            type: 'text',
            text: `[历史结果; status=${status}; callId=${callId}; sourceDriver=${sourceDriver}]\n${resultText}`,
          }],
        })
        continue
      }
      // Native target tool result: keep role tool/toolCallId; normalize content
      // blocks only if needed (reasoning/unknown were stripped above).
      copy.content = resultParts.length === 0 ? [{ type: 'text', text: placeholderForEmpty('tool') }] : [{ type: 'text', text: resultText }]
      if (copy.isError === true) copy.isError = true
      output.push(copy)
      continue
    }

    // user / system / developer
    const newContent = []
    for (const block of copy.content) {
      if (!isPlainObject(block) || typeof block.type !== 'string') {
        stats.unknownBlocks += 1
        newContent.push({ type: 'text', text: unknownBlockPlaceholder(block, maxBlockChars) })
        continue
      }
      if (isReasoningType(block.type)) {
        stats.reasoningStripped += 1
        continue
      }
      if (block.type === 'tool-addition' || block.type === 'tool-removal') {
        if (copy.role === 'developer') {
          newContent.push(block)
          continue
        }
        stats.unknownBlocks += 1
        newContent.push({ type: 'text', text: unknownBlockPlaceholder(block, maxBlockChars) })
        continue
      }
      if (isSupportedContentBlock(block)) {
        newContent.push(block)
        continue
      }
      stats.unknownBlocks += 1
      newContent.push({ type: 'text', text: unknownBlockPlaceholder(block, maxBlockChars) })
    }
    if (newContent.length === 0) {
      stats.emptyMessagesReplaced += 1
      newContent.push({ type: 'text', text: placeholderForEmpty(copy.role) })
    }
    copy.content = newContent
    output.push(copy)
  }

  stats.messagesOut = output.length
  stats.degradedCallIds = [...degradedCallIds]
  return { messages: output, stats }
}

/** Safe stats projection for evidence/report (no message/result text). */
export function summarizeAdaptation(result) {
  const stats = result.stats
  return {
    adapted: stats.adapted,
    messagesIn: stats.messagesIn,
    messagesOut: stats.messagesOut,
    toolCalls: stats.toolCalls,
    knownToolCalls: stats.knownToolCalls,
    foreignToolCalls: stats.foreignToolCalls,
    pairedToolCalls: stats.pairedToolCalls,
    orphanCalls: stats.orphanCalls,
    orphanResults: stats.orphanResults,
    consecutiveToolCalls: stats.consecutiveToolCalls,
    reasoningStripped: stats.reasoningStripped,
    unknownBlocks: stats.unknownBlocks,
    normalizedArgs: stats.normalizedArgs,
    truncatedArgs: stats.truncatedArgs,
    truncatedResults: stats.truncatedResults,
    emptyMessagesReplaced: stats.emptyMessagesReplaced,
    malformedMessages: stats.malformedMessages,
    degradedCallIds: [...stats.degradedCallIds],
  }
}
