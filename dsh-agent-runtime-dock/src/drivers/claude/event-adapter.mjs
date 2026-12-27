/**
 * Three-layer event mapping: Claude Agent SDK message → Canonical Event → DSH Projection.
 *
 * Layer 1 (`mapClaudeSdkMessage`) is pure and preserves original native payloads.
 * Layer 2 uses `normalizeCanonicalEvent` for contract-compliant envelopes.
 * Layer 3 (`ClaudeDshEventProjection`) writes only DSH 0.4 known event types
 * and `plugin:` records; unknown SDK messages become `driver.raw` and never
 * forge a DSH type.
 */

import { createAssistantMessage, createToolResultMessage, AssistantStreamAccumulator, BlockAssembler } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { normalizeCanonicalEvent, validateCanonicalEvent } from '../../protocol.mjs'
import { projectToolResult, stringifyToolArguments } from '../../runtime/tool-projection.mjs'

export const CLAUDE_RAW_RECORD_TYPE = 'plugin:agent-driver/claude-raw'
export const CLAUDE_TOOL_RECORD_TYPE = 'plugin:agent-driver/claude-tool'
export const CLAUDE_LIFECYCLE_RECORD_TYPE = 'plugin:agent-driver/claude-lifecycle'
export const CLAUDE_CONTROL_RECORD_TYPE = 'plugin:agent-driver/control'
export const CLAUDE_QUESTION_RECORD_TYPE = 'plugin:agent-driver/question'

function cloneJson(value, maxDepth = 6) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'object' || maxDepth <= 0) return undefined
  if (Array.isArray(value)) return value.slice(0, 64).map((item) => cloneJson(item, maxDepth - 1)).filter((item) => item !== undefined)
  const out = {}
  for (const [key, item] of Object.entries(value).slice(0, 64)) {
    const cloned = cloneJson(item, maxDepth - 1)
    if (cloned !== undefined) out[key] = cloned
  }
  return out
}

/** Strip inline base64 payloads before any SDK raw frame becomes a durable record. */
function sanitizeNativeRaw(value, depth = 0) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (depth > 10 || typeof value !== 'object') return undefined
  if (Array.isArray(value)) return value.slice(0, 256).map((item) => sanitizeNativeRaw(item, depth + 1)).filter((item) => item !== undefined)
  const out = {}
  for (const [key, item] of Object.entries(value).slice(0, 128)) {
    if (key === 'data' && typeof item === 'string' && item.length > 128 && /^[A-Za-z0-9+/=\r\n]+$/.test(item)) {
      out[key] = '[REDACTED_BASE64]'
      continue
    }
    const sanitized = sanitizeNativeRaw(item, depth + 1)
    if (sanitized !== undefined) out[key] = sanitized
  }
  return out
}

function mediaBlockSummary(block) {
  if (block === null || typeof block !== 'object') return undefined
  if (block.type !== 'image' && block.type !== 'document') return undefined
  const source = block.source ?? {}
  return {
    blockType: block.type,
    sourceType: source.type ?? null,
    ...(source.media_type === undefined ? {} : { mediaType: source.media_type }),
    ...(typeof source.data === 'string' ? { bytes: Buffer.from(source.data, 'base64').byteLength } : {}),
  }
}

function redactText(value, secrets = []) {
  let text = String(value ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('[REDACTED]')
  }
  return text.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
}

function redact(value, secrets = []) {
  let text = JSON.stringify(value ?? null)
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('[REDACTED]')
  }
  text = text.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
  return text.slice(0, 16000)
}

function sanitizeSecrets(value, secrets = [], depth = 0) {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') return redactText(value, secrets)
  if (depth > 10) return undefined
  if (Array.isArray(value)) return value.slice(0, 256).map((item) => sanitizeSecrets(item, secrets, depth + 1))
  if (typeof value !== 'object') return String(value)
  const out = {}
  for (const [key, item] of Object.entries(value).slice(0, 128)) {
    const sanitized = sanitizeSecrets(item, secrets, depth + 1)
    if (sanitized !== undefined) out[key] = sanitized
  }
  return out
}

function stringifyToolResult(content) {
  if (typeof content === 'string') return redactText(content)
  if (Array.isArray(content)) {
    return redactText(content.map((block) => {
      if (block?.type === 'text') return String(block.text ?? '')
      return block?.type === undefined ? '' : `[${String(block.type)}]`
    }).join(''))
  }
  return content === undefined ? '' : redactText(redact(content))
}

function messageNativeType(message) {
  if (message?.type === 'system') return message.subtype ? `system.${message.subtype}` : 'system'
  if (message?.type === 'stream_event') return 'stream_event'
  if (message?.type === 'result') return message.subtype ? `result.${message.subtype}` : 'result'
  return typeof message?.type === 'string' && message.type.length > 0 ? message.type : 'unknown'
}

/**
 * API message id shared by every per-content-block `assistant` event of one
 * SDK response. With includePartialMessages, Claude Code streams one assistant
 * event for each completed block (same message.id, stop_reason still null),
 * interleaved with that response's stream events.
 */
function claudeAssistantResponseId(message) {
  const id = message?.message?.id
  if (typeof id === 'string' && id.length > 0) return id
  const uuid = message?.uuid
  return typeof uuid === 'string' && uuid.length > 0 ? uuid : undefined
}

/**
 * Whether an SDK result is a non-terminal boundary inside the same DSH turn:
 * - `task-notification`: at resume Claude Code replays unfinished background
 *   tasks as a system turn and emits its own `result` before processing the
 *   queued user prompt;
 * - `queued_turn_count > 0`: a steered user message is waiting in the SDK
 *   command queue. The CLI aborts the current stream and emits another result
 *   for that queued turn without further input.
 * Ending the DSH turn (and closing the query) on either result silently drops
 * the user's prompt.
 */
export function isClaudeNonTerminalResult(message) {
  if (message?.type !== 'result') return false
  if (message.origin?.kind === 'task-notification') return true
  const queuedPending = Number.isInteger(message.queued_turn_count) && message.queued_turn_count > 0
  if (!queuedPending) return false
  const isError = message.is_error === true || (typeof message.subtype === 'string' && message.subtype !== 'success')
  if (!isError) return true
  // A second priority-now steer pushed while Claude Code is already between
  // the aborted stream and the queued prompt makes the CLI emit an
  // `error_during_execution` result with `queued_turn_count > 0`
  // (`terminal_reason: 'aborted_streaming'`, `origin: { kind: 'human' }`,
  // typically "[ede_diagnostic] result_type=user ..."). The queued human turn
  // (and its real result) still follows in the same query; closing the DSH
  // turn on this intermediate result would surface a false failure and drop it.
  return message.subtype === 'error_during_execution'
    && (message.terminal_reason === 'aborted_streaming' || message.origin?.kind === 'human')
}

/** Convert an SDK tool_result content value into canonical ContentBlock[]. */
export function toCanonicalClaudeContent(value) {
  if (typeof value === 'string') return value.length === 0 ? [] : [{ type: 'text', text: value }]
  if (!Array.isArray(value)) return []
  const blocks = []
  for (const item of value) {
    if (item !== null && typeof item === 'object' && typeof item.type === 'string') {
      blocks.push(item)
    } else {
      blocks.push({ type: 'text', text: JSON.stringify(item) })
    }
  }
  return blocks
}

export function claudeNativeRef(message) {
  const id = typeof message?.uuid === 'string' && message.uuid.length > 0 ? message.uuid : undefined
  return {
    runtime: 'claude',
    type: messageNativeType(message),
    ...(id === undefined ? {} : { id }),
    raw: sanitizeNativeRaw(message) ?? {},
  }
}

/**
 * Layer 1: map one Claude SDK message to zero or more canonical inputs.
 * Pure: no host state is mutated here. `state` supplies read-only context:
 *   turn, step, interrupted, cancelReason, toolCallIds(Map), toolNames(Map),
 *   streamToolBlocks(Map<number, {nativeId, callId, name}>, currentMessageId, currentToolCallId)
 */
export function mapClaudeSdkMessage(message, state = {}) {
  if (message === null || typeof message !== 'object' || typeof message.type !== 'string') return []
  const turn = state.turn ?? 1
  const step = state.step ?? 1
  const native = claudeNativeRef(message)
  const wrap = (type, payload) => ({ type, payload, native })

  if (message.type === 'stream_event') {
    const event = message.event ?? {}
    const index = event.index
    switch (event.type) {
      case 'message_start':
        return []
      case 'content_block_start':
        return []
      case 'content_block_stop':
        return []
      case 'message_delta':
      case 'message_stop':
      case 'ping':
        return []
      case 'content_block_delta': {
        const delta = event.delta ?? {}
        const block = state.streamToolBlocks?.get?.(index)
        if (delta.type === 'text_delta') {
          return [wrap('agent.message.delta', {
            itemId: state.currentMessageId ?? message.uuid ?? null,
            delta: String(delta.text ?? ''),
            blockIndex: index,
            turn,
            step,
          })]
        }
        if (delta.type === 'thinking_delta') {
          return [wrap('agent.reasoning.delta', {
            itemId: state.currentMessageId ?? message.uuid ?? null,
            delta: String(delta.thinking ?? ''),
            blockIndex: index,
            turn,
            step,
          })]
        }
        if (delta.type === 'input_json_delta') {
          const tool = block ?? {
            callId: state.currentToolCallId ?? null,
            nativeId: state.currentToolNativeId ?? null,
          }
          return [wrap('tool.arguments.delta', {
            callId: tool.callId ?? null,
            nativeCallId: tool.nativeId ?? null,
            delta: String(delta.partial_json ?? ''),
            turn,
            step,
          })]
        }
        return [wrap('driver.raw', { nativeType: `stream_event.delta.${String(delta.type ?? 'unknown')}`, native })]
      }
      default:
        return [wrap('driver.raw', { nativeType: `stream_event.${String(event.type ?? 'unknown')}`, native })]
    }
  }

  if (message.type === 'assistant') {
    const content = Array.isArray(message.message?.content) ? message.message.content : []
    const out = []
    content.forEach((block, index) => {
      if (block?.type === 'text') {
        if (typeof block.text === 'string' && block.text.length > 0) {
          out.push(wrap('agent.message.completed', {
            itemId: message.uuid ?? ('claude_msg_' + turn + '_' + step),
            content: [{ type: 'text', text: block.text }],
            turn,
            step,
          }))
        }
        return
      }
      if (block?.type === 'thinking') {
        if (typeof block.thinking === 'string' && block.thinking.length > 0) {
          out.push(wrap('agent.reasoning.completed', {
            itemId: message.uuid ?? ('claude_reasoning_' + turn + '_' + step),
            content: [{ type: 'text', text: block.thinking }],
            turn,
            step,
          }))
        }
        return
      }
      if (block?.type === 'tool_use') {
        const nativeId = typeof block.id === 'string' && block.id.length > 0 ? block.id : String(message.uuid ?? 'tool') + '_' + index
        const callId = 'claude_' + nativeId
        out.push(wrap('tool.started', {
          origin: 'native',
          callId,
          nativeCallId: block.id ?? null,
          toolName: typeof block.name === 'string' && block.name.length > 0 ? block.name : 'unknown',
          arguments: cloneJson(block.input) ?? {},
          turn,
          step,
        }))
        return
      }
      const media = mediaBlockSummary(block)
      if (media !== undefined) {
        out.push(wrap('driver.raw', { nativeType: `assistant.block.${media.blockType}`, media, native }))
      } else {
        out.push(wrap('driver.raw', { nativeType: `assistant.block.${String(block?.type ?? 'unknown')}`, native }))
      }
    })
    return out
  }

  if (message.type === 'user') {
    const content = Array.isArray(message.message?.content) ? message.message.content : []
    const out = []
    for (const block of content) {
      const media = mediaBlockSummary(block)
      if (media !== undefined) {
        out.push(wrap('driver.raw', { nativeType: `user.block.${media.blockType}`, media, native }))
      }
      if (block?.type !== 'tool_result') continue
      const nativeId = typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined
      const callId = (nativeId === undefined ? undefined : state.toolCallIds?.get?.(nativeId)) ?? (nativeId === undefined ? undefined : 'claude_' + nativeId)
      const toolName = (nativeId === undefined ? undefined : state.toolNames?.get?.(nativeId)) ?? 'unknown'
      if (block.is_error === true) {
        out.push(wrap('tool.failed', {
          origin: 'native',
          callId: callId ?? ('claude_tool_' + turn + '_' + step + '_' + index),
          nativeCallId: nativeId ?? null,
          toolName,
          error: { message: stringifyToolResult(block.content) },
          turn,
          step,
        }))
      } else {
        out.push(wrap('tool.completed', {
          origin: 'native',
          callId: callId ?? ('claude_tool_' + turn + '_' + step + '_' + index),
          nativeCallId: nativeId ?? null,
          toolName,
          isError: false,
          content: toCanonicalClaudeContent(block.content),
          turn,
          step,
        }))
      }
    }
    // Non-tool-result user messages are SDK echoes / synthetic context, not new
    // DSH user messages. They are intentionally ignored.
    return out
  }

  if (message.type === 'system') {
    if (message.subtype === 'permission_denied') {
      const nativeId = typeof message.tool_use_id === 'string' ? message.tool_use_id : undefined
      const callId = (nativeId === undefined ? undefined : state.toolCallIds?.get?.(nativeId)) ?? (nativeId === undefined ? undefined : 'claude_' + nativeId)
      return [wrap('tool.failed', {
        origin: 'native',
        callId: callId ?? null,
        nativeCallId: nativeId ?? null,
        toolName: typeof message.tool_name === 'string' ? message.tool_name : 'unknown',
        error: { message: redactText(String(message.message ?? 'Claude permission denied')) },
        turn,
        step,
      })]
    }
    return [wrap('driver.raw', { nativeType: messageNativeType(message), native })]
  }

  if (message.type === 'result') {
    if (state.interrupted === true) {
      return [
        wrap('execution.interrupted', {
          turnId: String(turn),
          reason: state.cancelReason?.kind ?? 'user',
          requestedBy: 'driver',
        }),
        wrap('turn.completed', {
          turn,
          reason: { kind: 'aborted', reason: state.cancelReason ?? { kind: 'user' } },
        }),
      ]
    }
    const isError = message.is_error === true || (typeof message.subtype === 'string' && message.subtype !== 'success')
    if (isError) {
      const errors = Array.isArray(message.errors) ? message.errors.filter((item) => typeof item === 'string' && item.length > 0) : []
      const errorMessage = redactText(errors.join('; ')) || `Claude result error (${String(message.subtype ?? 'unknown')})`
      return [
        wrap('agent.error', {
          turn,
          step,
          error: {
            message: errorMessage,
            code: 'CLAUDE_EXECUTION_FAILED',
            ...(typeof message.subtype === 'string' ? { subtype: message.subtype } : {}),
          },
        }),
        wrap('turn.completed', {
          turn,
          reason: {
            kind: 'error',
            error: { message: errorMessage, code: 'CLAUDE_EXECUTION_FAILED' },
          },
        }),
      ]
    }
    return [wrap('turn.completed', { turn, reason: { kind: 'completed' } })]
  }

  return [wrap('driver.raw', { nativeType: messageNativeType(message), native })]
}

/**
 * Layer 3: project canonical events into the live DSH Session log and
 * agent-scoped notifications. Only known DSH event types are appended.
 */
export class ClaudeDshEventProjection {
  constructor(options) {
    this.session = options.session
    this.dispatch = options.dispatch
    this.provider = options.provider ?? 'anthropic'
    this.model = options.model ?? 'claude'
    this.appendRecord = options.appendRecord ?? ((type, data) => appendPluginRecord(this.session, type, data))
    this.secrets = options.secrets ?? []
    this.turn = 0
    this.step = 0
    this.openTurn = null
    this.openStep = null
    this.attemptCounter = 0
    this.revision = 0
    this.stream = undefined
    this.pendingBlocks = []
    this.pendingToolCalls = new Map()
    this.pendingToolResults = new Map()
    this.activeToolCalls = new Map()
    this.assistantCommittedInStep = false
    this.recorded = []
  }

  _record(type, data) {
    const safe = sanitizeSecrets(data, this.secrets)
    this.appendRecord(type, safe)
    this.recorded.push({ type, data: safe })
  }

  /** Open a DSH turn and append the user's message before handing off to the SDK. */
  beginTurn(turn, userMessage) {
    this.turn = turn
    this.step = 1
    this.pendingBlocks = []
    this.pendingToolCalls = new Map()
    this.pendingToolResults = new Map()
    this.activeToolCalls = new Map()
    this.assistantCommittedInStep = false
    this.openTurn = turn
    this.openStep = 1
    this.session.append('turn/start', { turn })
    this.session.append('user/message', userMessage, { surfaceOp: 'append' })
    this.session.append('step/start', { turn, step: 1 })
  }

  /** Close the currently open DSH turn/step with a durable reason. */
  endTurn(reason = { kind: 'completed' }) {
    this._settleActiveToolCalls('Tool call was interrupted before a result was recorded')
    this.pendingToolCalls = new Map()
    this.pendingToolResults = new Map()
    if (this.openStep !== null) {
      this.session.append('step/end', { turn: this.turn, step: this.openStep })
      this.openStep = null
    }
    if (this.openTurn !== null) {
      this.session.append('turn/end', { turn: this.openTurn, reason })
      this.openTurn = null
    }
    this.assistantCommittedInStep = false
  }

  /** Close the prior response's DSH step when a new SDK assistant response starts. */
  beforeSdkAssistantResponse() {
    if (this.openTurn === null || !this.assistantCommittedInStep) return
    this._settleActiveToolCalls('Tool call did not produce a result before the next response')
    if (this.openStep !== null) {
      this.session.append('step/end', { turn: this.turn, step: this.openStep })
      this.openStep = null
    }
    this.step += 1
    this.openStep = this.step
    this.session.append('step/start', { turn: this.turn, step: this.step })
    this.assistantCommittedInStep = false
  }

  /** Commit one SDK assistant response immediately so its tool cards can go live. */
  afterSdkAssistantResponse() {
    if (this.openTurn === null) return
    if (this._commitStream(this.turn, this.step) !== null) this.assistantCommittedInStep = true
  }

  /** Whether the open assistant response has mapped blocks/tool calls awaiting commit. */
  hasPendingAssistantResponse() {
    return this.pendingBlocks.length > 0 || this.pendingToolCalls.size > 0
  }

  _startStream(turn, step) {
    if (this.stream !== undefined) return this.stream
    const attemptId = `${this.session.id}:${++this.attemptCounter}`
    const stream = {
      attemptId,
      index: 0,
      accumulator: new AssistantStreamAccumulator(),
      assembler: new BlockAssembler(),
      emit: (frame) => this.dispatch?.emit('agent/assistant-stream', { frame }),
    }
    this.stream = stream
    stream.emit({ type: 'start', attemptId, revision: ++this.revision, turn, step })
    return stream
  }

  _pushDelta(delta, turn, step, kind = 'text', blockIndex = 0) {
    if (typeof delta !== 'string' || delta.length === 0) return
    const stream = this._startStream(turn, step)
    const chunk = kind === 'reasoning'
      ? { type: 'reasoning-delta', index: blockIndex, text: delta }
      : { type: 'text-delta', index: blockIndex, text: delta }
    const timed = stream.accumulator.push({ time: Date.now(), chunk })
    stream.assembler.push(timed.chunk)
    stream.emit({
      type: 'chunk', attemptId: stream.attemptId, revision: ++this.revision,
      index: stream.index++, time: timed.time, chunk: timed.chunk,
    })
  }

  _recordToolStart(payload) {
    const callId = typeof payload.callId === 'string' && payload.callId.length > 0 ? payload.callId : undefined
    if (callId === undefined || this.pendingToolCalls.has(callId)) return
    const name = typeof payload.toolName === 'string' && payload.toolName.length > 0 ? payload.toolName : 'unknown'
    this.pendingToolCalls.set(callId, { callId, name, arguments: stringifyToolArguments(payload.arguments) })
  }

  _toolResultRecord(payload, isError) {
    return projectToolResult(payload, isError)
  }

  _appendToolResult(call, result) {
    const message = createToolResultMessage({ callId: call.callId, content: [{ type: 'text', text: result.text }], isError: result.isError })
    this.session.append('tool/result', { turn: call.turn, step: call.step, message }, { surfaceOp: 'append' })
  }

  /** Close an advertised tool call that never produced a result (abort/timeout). */
  _settleActiveToolCalls(text) {
    if (this.activeToolCalls.size === 0) return
    for (const call of this.activeToolCalls.values()) {
      this._appendToolResult(call, { isError: true, text })
    }
    this.activeToolCalls = new Map()
  }

  _recordToolResult(payload, isError) {
    const callId = payload.callId
    if (typeof callId !== 'string' || callId.length === 0) return
    const result = this._toolResultRecord(payload, isError)
    const active = this.activeToolCalls.get(callId)
    if (active !== undefined) {
      // The call was advertised + tool/call was appended when the SDK response
      // settled: append the result now so the card updates live.
      this._appendToolResult(active, result)
      this.activeToolCalls.delete(callId)
      return
    }
    if (this.pendingToolCalls.has(callId) && !this.pendingToolResults.has(callId)) {
      this.pendingToolResults.set(callId, result)
    }
  }

  /**
   * Commit the current assistant response as one DSH assistant/message and
   * immediately advertise + append all pending tool calls. Called after every
   * SDK assistant message (not at turn end), so tool cards appear live.
   */
  _commitStream(turn, step) {
    const toolCalls = [...this.pendingToolCalls.values()]
    if (this.pendingBlocks.length === 0 && this.stream === undefined && toolCalls.length === 0) return null
    const stream = this._startStream(turn, step)
    if (this.pendingBlocks.length > 0 && stream.index === 0) {
      this.pendingBlocks.forEach((block, index) => this._pushDelta(block.text, turn, step, block.type, index))
    }
    const content = []
    for (const block of stream.assembler.blocks()) {
      if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string' && block.text.length > 0) {
        content.push({ type: block.type, text: block.text })
      }
    }
    // DSH's format validator only accepts tool/call for calls advertised in
    // this step's assistant/message tool-call blocks.
    for (const call of toolCalls) {
      content.push({ type: 'tool-call', id: call.callId, name: call.name, arguments: call.arguments })
    }
    const message = createAssistantMessage({
      content,
      source: { provider: this.provider, model: this.model },
    })
    const event = this.session.append('assistant/message', {
      turn,
      step,
      message,
      stream: stream.accumulator.snapshot(),
    }, { surfaceOp: 'append' })
    stream.emit({
      type: 'end', attemptId: stream.attemptId, revision: ++this.revision,
      index: stream.index, outcome: { kind: 'committed', eventType: 'assistant/message', seq: event.seq },
    })
    this.stream = undefined
    this.pendingBlocks = []
    for (const call of toolCalls) {
      this.session.append('tool/call', { turn, step, callId: call.callId, name: call.name, arguments: call.arguments })
      const early = this.pendingToolResults.get(call.callId)
      const activeCall = { ...call, turn, step }
      if (early !== undefined) this._appendToolResult(activeCall, early)
      else this.activeToolCalls.set(call.callId, activeCall)
    }
    this.pendingToolCalls = new Map()
    this.pendingToolResults = new Map()
    return event
  }

  apply(canonical) {
    const payload = canonical.payload ?? {}
    const native = canonical.native
    switch (canonical.type) {
      case 'agent.status.changed':
        this.dispatch?.emit('agent/status', { status: payload.status })
        return
      case 'turn.started':
        this.turn = payload.turn ?? ++this.turn
        this.step = 0
        this.openStep = null
        this.openTurn = this.turn
        this.session.append('turn/start', { turn: this.turn })
        this._record(CLAUDE_LIFECYCLE_RECORD_TYPE, { kind: 'turn.started', turn: this.turn, native })
        return
      case 'step.started':
        this.step = payload.step ?? ++this.step
        this.openStep = this.step
        this.session.append('step/start', { turn: this.turn, step: this.step })
        return
      case 'agent.message.delta':
        this._pushDelta(payload.delta, this.turn, this.step, 'text', Number.isSafeInteger(payload.blockIndex) ? payload.blockIndex : 0)
        return
      case 'agent.message.completed': {
        for (const block of (Array.isArray(payload.content) ? payload.content : [])) {
          if ((block?.type === 'text' || block?.type === 'reasoning') && typeof block.text === 'string' && block.text.length > 0) {
            this.pendingBlocks.push({ type: block.type, text: block.text })
          }
        }
        return
      }
      case 'agent.reasoning.delta':
        this._pushDelta(payload.delta, this.turn, this.step, 'reasoning', Number.isSafeInteger(payload.blockIndex) ? payload.blockIndex : 0)
        return
      case 'agent.reasoning.completed': {
        const text = Array.isArray(payload.content)
          ? payload.content.filter((block) => typeof block?.text === 'string').map((block) => block.text).join('')
          : ''
        if (text.length > 0) this.pendingBlocks.push({ type: 'reasoning', text })
        return
      }
      case 'tool.arguments.delta':
      case 'tool.started':
      case 'tool.completed':
      case 'tool.failed':
        if (canonical.type === 'tool.started') this._recordToolStart(payload)
        else if (canonical.type === 'tool.completed') this._recordToolResult(payload, false)
        else if (canonical.type === 'tool.failed') this._recordToolResult(payload, true)
        this._record(CLAUDE_TOOL_RECORD_TYPE, { canonical: canonical.type, native, payload: cloneJson(payload) ?? {} })
        this._record(CLAUDE_CONTROL_RECORD_TYPE, { canonical: canonical.type, native, payload: JSON.parse(redact(cloneJson(payload) ?? {}, this.secrets)) })
        return
      case 'tool.approval.required':
      case 'tool.approval.resolved':
      case 'input.steered':
      case 'execution.interrupted':
        this._record(CLAUDE_CONTROL_RECORD_TYPE, { canonical: canonical.type, native, payload: JSON.parse(redact(cloneJson(payload) ?? {}, this.secrets)) })
        return
      case 'user.question.required': {
        const safe = JSON.parse(redact(cloneJson(payload) ?? {}, this.secrets))
        this._record(CLAUDE_CONTROL_RECORD_TYPE, { canonical: canonical.type, native, payload: safe })
        this._record(CLAUDE_QUESTION_RECORD_TYPE, { kind: canonical.type, ...safe })
        return
      }
      case 'user.question.answered':
        {
          const safe = JSON.parse(redact(cloneJson(payload) ?? {}, this.secrets))
          this._record(CLAUDE_CONTROL_RECORD_TYPE, { canonical: canonical.type, native, payload: safe })
          this._record(CLAUDE_QUESTION_RECORD_TYPE, { kind: canonical.type, ...safe })
        }
        return
      case 'agent.error':
        this.dispatch?.emit('agent/error', { turn: this.turn, step: this.step, error: payload.error })
        return
      case 'turn.completed':
        if (this.openStep !== null) this._commitStream(this.turn, this.step)
        this._settleActiveToolCalls('Tool call was interrupted before a result was recorded')
        if (this.openStep !== null) {
          this.session.append('step/end', { turn: this.turn, step: this.openStep })
          this.openStep = null
        }
        if (this.openTurn !== null) {
          this.session.append('turn/end', { turn: this.openTurn, reason: payload.reason ?? { kind: 'completed' } })
          this.openTurn = null
        }
        this.assistantCommittedInStep = false
        this._record(CLAUDE_LIFECYCLE_RECORD_TYPE, { kind: 'turn.completed', reason: payload.reason, native })
        // Lifecycle/reason records are stored redacted so step/turn reasons never leak credentials.
        return
      case 'driver.raw':
      default: {
        const record = { type: native?.type ?? 'unknown', data: redact(native?.raw ?? payload, this.secrets) }
        if (native?.id !== undefined) record.id = native.id
        this._record(CLAUDE_RAW_RECORD_TYPE, record)
        return
      }
    }
  }
}

/**
 * Layer 2+3 orchestrator: consumes SDK messages, emits canonical envelopes,
 * and projects them into a DSH Session.
 */
export class ClaudeEventAdapter {
  constructor(options) {
    this.sessionId = options.sessionId
    this.driverId = options.driverId
    this.nativeSessionId = options.nativeSessionId ?? null
    this.projection = options.projection
    this.onCanonical = options.onCanonical
    this.autoBoundaries = options.autoBoundaries === true
    this.seq = 0
    this.state = {
      turn: 0,
      step: 1,
      interrupted: false,
      cancelReason: undefined,
      toolCallIds: new Map(),
      toolNames: new Map(),
      streamToolBlocks: new Map(),
      currentMessageId: null,
      currentToolCallId: null,
      currentToolNativeId: null,
      assistantResponseId: undefined,
    }
    this.canonicalEvents = []
    this.lastTurnCompleted = false
    this.resolvedApprovals = new Set()
    this.invalidCanonicalEvents = []
  }

  beginTurn(turn) {
    this.state.turn = turn
    this.state.step = 1
    this.state.interrupted = false
    this.state.cancelReason = undefined
    this.state.streamToolBlocks.clear()
    this.state.currentMessageId = null
    this.state.currentToolCallId = null
    this.state.currentToolNativeId = null
    this.state.assistantResponseId = undefined
    this.lastTurnCompleted = false
  }

  markInterrupted(cancelReason = { kind: 'user' }) {
    this.state.interrupted = true
    this.state.cancelReason = cancelReason
  }

  /** Keep a non-terminal result in the raw diagnostic log without closing the DSH turn. */
  recordNonTerminalResult(message) {
    try {
      this._trackMessage(message)
      this.emitCanonical('driver.raw', { nativeType: 'result.nonterminal' }, claudeNativeRef(message))
    } catch { /* diagnostics are best effort */ }
  }

  /** Emit a contract-canonical event not caused by an SDK frame. */
  emitCanonical(type, payload, native = { runtime: 'claude', type: 'driver.control' }) {
    if (type === 'turn.completed' && this.lastTurnCompleted) return undefined
    if (type === 'tool.approval.resolved') {
      const key = payload?.nativeRequestId ?? payload?.requestId
      if (typeof key === 'string') {
        if (this.resolvedApprovals.has(key)) return undefined
        this.resolvedApprovals.add(key)
      }
    }
    const envelope = normalizeCanonicalEvent({ type, payload, native }, {
      sessionId: this.sessionId,
      driverId: this.driverId,
      nativeSessionId: this.nativeSessionId,
      seq: this.seq++,
      runtimeKind: 'claude',
    })
    const validation = validateCanonicalEvent(envelope)
    if (!validation.ok) {
      this.invalidCanonicalEvents.push({ code: validation.code ?? 'CANONICAL_EVENT_INVALID', eventType: envelope.type, validationErrors: validation.validationErrors ?? validation.issues })
      return undefined
    }
    this.canonicalEvents.push(envelope)
    if (type === 'turn.completed') this.lastTurnCompleted = true
    try { this.projection?.apply(envelope) } catch { /* contained */ }
    try { this.onCanonical?.(envelope) } catch { /* contained */ }
    return envelope
  }

  _trackMessage(message) {
    if (message?.type === 'stream_event') {
      const event = message.event ?? {}
      if (event.type === 'message_start') {
        this.state.currentMessageId = event.message?.id ?? message.uuid ?? null
      }
      if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
        const nativeId = typeof event.content_block.id === 'string' ? event.content_block.id : undefined
        const callId = nativeId === undefined ? undefined : 'claude_' + nativeId
        const entry = { nativeId, callId, name: event.content_block.name }
        this.state.streamToolBlocks.set(event.index, entry)
        if (nativeId !== undefined) {
          this.state.toolCallIds.set(nativeId, callId)
          this.state.toolNames.set(nativeId, entry.name)
        }
        this.state.currentToolCallId = callId
        this.state.currentToolNativeId = nativeId
      }
      if (event.type === 'content_block_stop') {
        this.state.streamToolBlocks.delete(event.index)
      }
      return
    }
    if (message?.type === 'assistant') {
      for (const block of message.message?.content ?? []) {
        if (block?.type === 'tool_use' && typeof block.id === 'string') {
          const callId = 'claude_' + block.id
          this.state.toolCallIds.set(block.id, callId)
          this.state.toolNames.set(block.id, block.name ?? 'unknown')
        }
      }
      return
    }
    if (message?.type === 'result') {
      this.state.streamToolBlocks.clear()
      this.state.currentToolCallId = null
      this.state.currentToolNativeId = null
    }
  }

  ingest(message) {
    this._trackMessage(message)
    const flushAssistant = () => {
      if (this.projection?.hasPendingAssistantResponse?.() !== true) return
      try { this.projection?.afterSdkAssistantResponse?.() } catch { /* contained */ }
    }
    const isAssistant = message?.type === 'assistant'
    if (isAssistant) {
      const responseId = claudeAssistantResponseId(message)
      const sameResponse = responseId !== undefined && responseId === this.state.assistantResponseId
      if (!sameResponse) {
        // A new API response starts a fresh DSH step. Flush the previous
        // response's accumulated blocks/tool calls into its own step first.
        flushAssistant()
        try { this.projection?.beforeSdkAssistantResponse?.() } catch { /* contained */ }
        this.state.assistantResponseId = responseId
      }
      this.state.step = this.projection?.step ?? this.state.step
    } else if (message?.type === 'user' || message?.type === 'result') {
      // Tool results / the final result end the open assistant response. Flush
      // before mapping so advertised tool calls precede their results.
      flushAssistant()
    } else if (message?.type === 'stream_event' && message.event?.type === 'message_stop') {
      // End of the API message stream: commit its accumulated blocks and all
      // tool calls of this response together as one DSH assistant message.
      flushAssistant()
    }
    const inputs = mapClaudeSdkMessage(message, this.state)
    const results = []
    for (const input of inputs) {
      if (this.autoBoundaries && (input.type === 'turn.started' || input.type === 'step.started')) continue
      if (input.type === 'turn.completed') {
        if (this.lastTurnCompleted) continue
        this.lastTurnCompleted = true
      }
      let envelope
      try {
        envelope = normalizeCanonicalEvent(input, {
          sessionId: this.sessionId,
          driverId: this.driverId,
          nativeSessionId: this.nativeSessionId,
          seq: this.seq++,
          runtimeKind: 'claude',
        })
      } catch {
        continue
      }
      const validation = validateCanonicalEvent(envelope)
      if (!validation.ok) {
        this.invalidCanonicalEvents.push({ code: validation.code ?? 'CANONICAL_EVENT_INVALID', eventType: envelope.type, validationErrors: validation.validationErrors ?? validation.issues })
        continue
      }
      this.canonicalEvents.push(envelope)
      try { this.projection?.apply(envelope) } catch { /* projection failures never break the query pump */ }
      try { this.onCanonical?.(envelope) } catch { /* contained */ }
      results.push(envelope)
    }
    if (isAssistant && message.message?.stop_reason !== null && message.message?.stop_reason !== undefined) {
      // A complete (non-streamed) assistant message signals its end through
      // stop_reason. Streaming per-block events keep stop_reason null; they
      // settle together at message_stop or the next user/result boundary.
      try { this.projection?.afterSdkAssistantResponse?.() } catch { /* contained */ }
      this.state.step = this.projection?.step ?? this.state.step
    }
    return results
  }
}
