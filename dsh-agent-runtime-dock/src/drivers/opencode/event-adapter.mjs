/**
 * Three-layer event mapping: OpenCode Native Event → Canonical Event → DSH Projection.
 *
 * Layer 1 (`mapOpenCodeEvent`) is pure and preserves original native payloads.
 * Layer 2 uses `normalizeCanonicalEvent` for contract-compliant envelopes.
 * Layer 3 (`DshEventProjection`) writes only DSH 0.4 known event types and
 * ignorable `plugin:` records; unknown native events never forge a DSH type.
 */

import { createAssistantMessage, createToolResultMessage, AssistantStreamAccumulator, BlockAssembler } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { normalizeCanonicalEvent, validateCanonicalEvent } from '../../protocol.mjs'
import { projectToolResult, stringifyToolArguments } from '../../runtime/tool-projection.mjs'

export const OPENCODE_RAW_RECORD_TYPE = 'plugin:agent-driver/opencode-raw'
export const OPENCODE_TOOL_RECORD_TYPE = 'plugin:agent-driver/opencode-tool'
export const OPENCODE_LIFECYCLE_RECORD_TYPE = 'plugin:agent-driver/opencode-lifecycle'
export const OPENCODE_CONTROL_RECORD_TYPE = 'plugin:agent-driver/control'
export const OPENCODE_QUESTION_RECORD_TYPE = 'plugin:agent-driver/question'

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

function redact(value, secrets = []) {
  let text = JSON.stringify(value ?? null)
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('[REDACTED]')
  }
  text = text.replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,})\b/g, '[REDACTED]')
  // Native inbox events may echo staged file attachments as inline data: URLs.
  text = text.replace(/data:[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, 'data:[REDACTED_BASE64]')
  text = text.replace(/"(data|base64|b64)":\s*"[A-Za-z0-9+/=]{40,}"/g, '"$1":"[REDACTED_BASE64]"')
  text = text.replace(/\\"(data|base64|b64)\\":\\"[A-Za-z0-9+/=]{40,}\\"/g, '\\"$1\\":\\"[REDACTED_BASE64]\\"')
  return text.slice(0, 16000)
}

function abortedReasonFromOpenCode(reason) {
  if (reason === 'shutdown') return { kind: 'aborted', reason: { kind: 'disposed' } }
  if (reason === 'superseded') return { kind: 'aborted', reason: { kind: 'parent' } }
  return { kind: 'aborted', reason: { kind: 'user' } }
}

export function nativeRef(event) {
  return { runtime: 'opencode', type: event.type, ...(event.id === undefined ? {} : { id: String(event.id) }) }
}

/**
 * Layer 1: map one OpenCode native SSE event to zero or more canonical inputs.
 * Pure: no host state is mutated here.
 */
function canonicalTurnId(turn) {
  return String(turn ?? 1)
}

/** Convert OpenCode Tool.Content[] into canonical ContentBlock[] (text blocks; file results become explicit text placeholders). */
export function toCanonicalContentBlocks(content) {
  if (typeof content === 'string') return content.length === 0 ? [] : [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return []
  const blocks = []
  for (const item of content) {
    if (item === null || typeof item !== 'object') continue
    if (item.type === 'text' && typeof item.text === 'string') {
      blocks.push({ type: 'text', text: item.text })
    } else if (item.type === 'file') {
      blocks.push({ type: 'text', text: '[opencode file result: ' + String(item.name ?? item.uri ?? 'unnamed') + ' (' + String(item.mime ?? 'unknown') + ')]' })
    } else {
      blocks.push({ type: 'text', text: JSON.stringify(item) })
    }
  }
  return blocks
}

/** session.text.ended → canonical agent.message.completed (content block array, never text). */
export function normalizeMessageCompleted(event, state = {}) {
  const data = event?.data ?? {}
  const text = typeof data.text === 'string' ? data.text : ''
  const itemId = typeof data.assistantMessageID === 'string' && data.assistantMessageID.length > 0
    ? data.assistantMessageID
    : 'opencode_msg_' + canonicalTurnId(state.turn ?? 1) + '_' + String(state.step ?? 1)
  return {
    type: 'agent.message.completed',
    payload: {
      itemId,
      content: [{ type: 'text', text }],
      turn: state.turn ?? 1,
      step: state.step ?? 1,
    },
  }
}

/** session.tool.called/success/failed → canonical tool.started/completed/failed (arguments/content/isError). */
export function normalizeToolEvent(event, state = {}) {
  const data = event?.data ?? {}
  const turn = state.turn ?? 1
  const step = state.step ?? 1
  const callId = typeof data.id === 'string' && data.id.length > 0 ? data.id : undefined
  const cachedName = state.toolNames?.get?.(data.id)
  const toolName = typeof data.name === 'string' && data.name.length > 0
    ? data.name
    : (typeof cachedName === 'string' && cachedName.length > 0 ? cachedName : 'unknown')
  if (event.type === 'session.tool.called') {
    return { type: 'tool.started', payload: { origin: 'native', callId, toolName, arguments: data.input, turn, step } }
  }
  if (event.type === 'session.tool.success') {
    return {
      type: 'tool.completed',
      payload: { origin: 'native', callId, toolName, isError: false, content: toCanonicalContentBlocks(data.content), turn, step },
    }
  }
  if (event.type === 'session.tool.failed') {
    const raw = data.error
    const error = typeof raw === 'string'
      ? { message: raw }
      : (raw !== null && typeof raw === 'object' && typeof raw.message === 'string'
        ? raw
        : { message: 'OpenCode tool failed' })
    return {
      type: 'tool.failed',
      payload: {
        origin: 'native', callId, toolName, error, turn, step,
        ...(Array.isArray(data.content) ? { content: toCanonicalContentBlocks(data.content) } : {}),
      },
    }
  }
  return undefined
}

/** form.created → canonical user.question.required (AskUserQuestionItem[], not raw OpenCode Form.Fields). */
export function normalizeQuestionEvent(event, state = {}) {
  const form = event?.data?.form ?? {}
  const fields = Array.isArray(form.fields) ? form.fields : []
  const questions = fields.map((field, index) => {
    const id = String(field?.key ?? field?.id ?? ('q_' + index))
    const question = String(field?.title ?? field?.question ?? field?.key ?? '')
    const options = Array.isArray(field?.options) && field.options.length > 0
      ? field.options.map((option) => ({
        label: String(option?.label ?? option?.value ?? ''),
        ...(typeof option?.description === 'string' ? { description: option.description } : {}),
      }))
      : undefined
    return {
      id,
      question,
      ...(typeof field?.description === 'string' && field.description.length > 0 ? { detail: field.description } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(field?.type === 'multiselect' ? { multiSelect: true } : {}),
    }
  })
  return {
    type: 'user.question.required',
    payload: {
      requestId: typeof form.id === 'string' ? form.id : undefined,
      questions,
      turn: state.turn ?? 1,
    },
  }
}

export function mapOpenCodeEvent(event, state = {}) {
  if (event === null || typeof event !== 'object' || typeof event.type !== 'string') return []
  const data = event.data ?? {}
  const native = { ...nativeRef(event), raw: cloneJson(event) ?? {} }
  const turn = state.turn ?? 1
  const step = state.step ?? 1
  const wrap = (type, payload) => ({ type, payload, native })
  switch (event.type) {
    case 'session.execution.started':
      return [wrap('turn.started', { turn })]
    case 'session.step.started':
      return [wrap('step.started', { turn, step })]
    case 'session.text.delta':
      return [wrap('agent.message.delta', { itemId: data.assistantMessageID, delta: data.delta ?? '', turn, step })]
    case 'session.text.ended': {
      const completed = normalizeMessageCompleted(event, state)
      return [wrap(completed.type, completed.payload)]
    }
    case 'session.reasoning.started':
      return []
    case 'session.reasoning.delta':
      return [wrap('agent.reasoning.delta', {
        itemId: typeof data.assistantMessageID === 'string' && data.assistantMessageID.length > 0
          ? data.assistantMessageID
          : 'opencode_reasoning_' + turn + '_' + step,
        delta: typeof data.delta === 'string' ? data.delta : '',
        ...(Number.isSafeInteger(data.ordinal) ? { blockIndex: data.ordinal } : {}),
        turn,
        step,
      })]
    case 'session.reasoning.ended':
      return [wrap('agent.reasoning.completed', {
        itemId: typeof data.assistantMessageID === 'string' && data.assistantMessageID.length > 0
          ? data.assistantMessageID
          : 'opencode_reasoning_' + turn + '_' + step,
        content: [{ type: 'text', text: typeof data.text === 'string' ? data.text : '' }],
        turn,
        step,
      })]
    case 'session.tool.called':
    case 'session.tool.success':
    case 'session.tool.failed': {
      const toolEvent = normalizeToolEvent(event, state)
      return toolEvent === undefined ? [wrap('driver.raw', { nativeType: event.type, native })] : [wrap(toolEvent.type, toolEvent.payload)]
    }
    case 'session.execution.succeeded':
      return [wrap('turn.completed', { turn, reason: { kind: 'completed' } })]
    case 'session.execution.failed':
      return [
        wrap('agent.error', { turn, step, error: data.error ?? { message: 'OpenCode execution failed', code: 'OPENCODE_EXECUTION_FAILED' } }),
        wrap('turn.completed', { turn, reason: { kind: 'error', error: { message: String(data.error?.message ?? 'OpenCode execution failed'), code: 'UNKNOWN' } } }),
      ]
    case 'session.execution.interrupted': {
      const reason = state.cancelReason === undefined
        ? abortedReasonFromOpenCode(data.reason)
        : { kind: 'aborted', reason: state.cancelReason }
      return [
        wrap('execution.interrupted', { turnId: canonicalTurnId(turn), reason: String(data.reason ?? 'user'), requestedBy: 'runtime' }),
        wrap('turn.completed', { turn, reason }),
      ]
    }
    case 'session.inbox.delivered': {
      const steer = state.trackedSteers?.get(data.inboxID)
      if (steer === undefined) return [wrap('driver.raw', { nativeType: event.type, native })]
      return [wrap('input.steered', {
        turnId: canonicalTurnId(turn),
        steerSeq: steer.ordinal,
        mode: steer.delivery === 'steer' ? 'steer' : 'inject',
        status: 'acknowledged',
        inboxId: data.inboxID,
        text: steer.text,
        delivery: steer.delivery,
        ordinal: steer.ordinal,
        turn,
      })]
    }
    case 'permission.asked':
      return [wrap('tool.approval.required', { requestId: data.id, toolName: data.action, origin: 'native', input: data.resources })]
    case 'permission.replied':
      return [wrap('tool.approval.resolved', { requestId: data.requestID, nativeReply: data.reply, origin: 'native' })]
    case 'form.created': {
      const questionEvent = normalizeQuestionEvent(event, state)
      return [wrap(questionEvent.type, questionEvent.payload)]
    }
    default:
      return [wrap('driver.raw', { nativeType: event.type, native })]
  }
}

/**
 * Layer 3: project canonical events into the live DSH Session log and
 * agent-scoped notifications. Only known DSH event types are appended.
 */
export class DshEventProjection {
  constructor(options) {
    this.session = options.session
    this.dispatch = options.dispatch
    this.provider = options.provider ?? 'opencode'
    this.model = options.model ?? 'unknown'
    this.appendRecord = options.appendRecord ?? ((type, data) => appendPluginRecord(this.session, type, data))
    this.recordTypes = Object.freeze({
      raw: options.recordTypes?.raw ?? OPENCODE_RAW_RECORD_TYPE,
      tool: options.recordTypes?.tool ?? OPENCODE_TOOL_RECORD_TYPE,
      lifecycle: options.recordTypes?.lifecycle ?? OPENCODE_LIFECYCLE_RECORD_TYPE,
      control: options.recordTypes?.control ?? OPENCODE_CONTROL_RECORD_TYPE,
      question: options.recordTypes?.question ?? OPENCODE_QUESTION_RECORD_TYPE,
    })
    this.secrets = options.secrets ?? []
    this.turn = 0
    this.step = 0
    this.openTurn = null
    this.openStep = null
    this.attemptCounter = 0
    this.revision = 0
    this.stream = undefined
    this.blockIndexes = new Map()
    this.pendingBlocks = []
    this.pendingToolCalls = new Map()
    this.pendingToolResults = new Map()
    this.activeToolCalls = new Map()
    this.assistantCommittedInStep = false
    this.recorded = []
  }

  _record(type, data) {
    this.appendRecord(type, data)
    this.recorded.push({ type, data })
  }

  _safePayload(payload) {
    const cloned = cloneJson(payload) ?? {}
    try {
      return JSON.parse(redact(cloned, this.secrets))
    } catch {
      // redact() bounds long strings; keep a valid, explicitly truncated
      // record instead of dropping the whole audit event on JSON.parse.
      return { truncated: true, preview: redact(cloned, this.secrets).slice(0, 2000) }
    }
  }

  /** Open a DSH turn and append the user's message before handing off to OpenCode. */
  beginTurn(turn, userMessage) {
    this.turn = turn
    this.step = 1
    this.blockIndexes = new Map()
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

  /** Native session.step.started: open the next DSH step (first one is already opened by beginTurn). */
  beforeNativeStep() {
    if (this.openTurn === null) return
    if (this.openStep === null) {
      this.step += 1
      this.openStep = this.step
      this.session.append('step/start', { turn: this.turn, step: this.step })
      this.assistantCommittedInStep = false
      return
    }
    if (this.assistantCommittedInStep) {
      this._settleActiveToolCalls('Tool call did not produce a result before the next step')
      this.session.append('step/end', { turn: this.turn, step: this.openStep })
      this.openStep = null
      this.step += 1
      this.openStep = this.step
      this.session.append('step/start', { turn: this.turn, step: this.step })
      this.assistantCommittedInStep = false
    }
  }

  /** Native session.step.streamed: the step's text/tool-call input is complete; commit it live. */
  afterNativeStepStreamed() {
    if (this.openTurn === null || this.openStep === null) return
    if (this._commitStream(this.turn, this.step) !== null) this.assistantCommittedInStep = true
  }

  /** Native session.step.ended: commit any trailing content, then close the DSH step. */
  afterNativeStepEnded() {
    if (this.openTurn === null || this.openStep === null) return
    this._commitStream(this.turn, this.step)
    this._settleActiveToolCalls('Tool call was interrupted before a result was recorded')
    this.session.append('step/end', { turn: this.turn, step: this.openStep })
    this.openStep = null
    this.assistantCommittedInStep = false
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

  _blockIndex(kind, nativeIndex) {
    const key = kind + ':' + (Number.isSafeInteger(nativeIndex) ? nativeIndex : 0)
    if (!this.blockIndexes.has(key)) this.blockIndexes.set(key, this.blockIndexes.size)
    return this.blockIndexes.get(key)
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
      // The assistant/message + tool/call were already appended when the step's
      // streamed input completed: append the result now so the card updates live.
      this._appendToolResult(active, result)
      this.activeToolCalls.delete(callId)
      return
    }
    if (this.pendingToolCalls.has(callId) && !this.pendingToolResults.has(callId)) {
      this.pendingToolResults.set(callId, result)
    }
  }

  /**
   * OpenCode emits `session.text.ended` per text block. The response is
   * committed at `session.step.streamed` (or the latest step.ended / turn end):
   * assistant/message content gets its tool-call blocks, then each tool/call is
   * appended immediately so cards appear while the turn is still running.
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
        this._record(this.recordTypes.lifecycle, { kind: 'turn.started', turn: this.turn, native })
        return
      case 'step.started':
        this.step = payload.step ?? ++this.step
        this.openStep = this.step
        this.session.append('step/start', { turn: this.turn, step: this.step })
        return
      case 'agent.message.delta':
        this._pushDelta(payload.delta, this.turn, this.step, 'text', this._blockIndex('text', payload.blockIndex))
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
        this._pushDelta(payload.delta, this.turn, this.step, 'reasoning', this._blockIndex('reasoning', payload.blockIndex))
        return
      case 'agent.reasoning.completed': {
        const text = Array.isArray(payload.content)
          ? payload.content.filter((block) => typeof block?.text === 'string').map((block) => block.text).join('')
          : ''
        if (text.length > 0) this.pendingBlocks.push({ type: 'reasoning', text })
        return
      }
      case 'tool.started':
      case 'tool.completed':
      case 'tool.failed':
      case 'tool.approval.required':
        if (canonical.type === 'tool.started') this._recordToolStart(payload)
        else if (canonical.type === 'tool.completed') this._recordToolResult(payload, false)
        else if (canonical.type === 'tool.failed') this._recordToolResult(payload, true)
        this._record(this.recordTypes.tool, {
          canonical: canonical.type,
          native,
          payload: this._safePayload(payload),
        })
        return
      case 'user.question.required': {
        const safe = this._safePayload(payload)
        this._record(this.recordTypes.control, { canonical: canonical.type, native, payload: safe })
        this._record(this.recordTypes.question, { kind: canonical.type, ...safe })
        return
      }
      case 'user.question.answered': {
        const safe = this._safePayload(payload)
        this._record(this.recordTypes.control, { canonical: canonical.type, native, payload: safe })
        this._record(this.recordTypes.question, { kind: canonical.type, ...safe })
        return
      }
      case 'tool.approval.resolved':
      case 'input.steered':
      case 'execution.interrupted':
        this._record(this.recordTypes.control, {
          canonical: canonical.type,
          native,
          payload: this._safePayload(payload),
        })
        return
      case 'agent.error':
        this.dispatch?.emit('agent/error', { turn: this.turn, step: this.step, error: payload.error })
        return
      case 'turn.completed':
        if (this.openStep !== null) {
          this._commitStream(this.turn, this.step)
          this._settleActiveToolCalls('Tool call was interrupted before a result was recorded')
          this.session.append('step/end', { turn: this.turn, step: this.openStep })
          this.openStep = null
        }
        if (this.openTurn !== null) {
          this.session.append('turn/end', { turn: this.openTurn, reason: payload.reason ?? { kind: 'completed' } })
          this.openTurn = null
        }
        this.assistantCommittedInStep = false
        this._record(this.recordTypes.lifecycle, { kind: 'turn.completed', reason: payload.reason, native })
        return
      case 'driver.raw':
      default: {
        // Omit an absent native id: DSH appendPluginRecord rejects an own
        // `id: undefined` as non-lossless JSON, which silently dropped generic
        // driver.raw records emitted without a native event id.
        const record = { type: native?.type ?? 'unknown', data: redact(native?.raw ?? payload, this.secrets) }
        if (native?.id !== undefined) record.id = native.id
        this._record(this.recordTypes.raw, record)
        return
      }
    }
  }
}

/**
 * Layer 2+3 orchestrator: consumes native SSE events, emits canonical
 * envelopes, and projects them into a DSH Session.
 */
export class OpenCodeEventAdapter {
  constructor(options) {
    this.sessionId = options.sessionId
    this.driverId = options.driverId
    this.nativeSessionId = options.nativeSessionId ?? null
    this.projection = options.projection
    this.onCanonical = options.onCanonical
    this.autoBoundaries = options.autoBoundaries === true
    this.seq = 0
    this.state = { turn: 0, step: 1 }
    this.canonicalEvents = []
    this.trackedSteers = new Map()
    this.toolNames = new Map()
    this.lastTurnCompleted = false
    this.resolvedApprovals = new Set()
    this.invalidCanonicalEvents = []
    this.cancelReason = undefined
  }

  trackSteer(inboxId, meta) { this.trackedSteers.set(inboxId, meta) }

  untrackSteer(inboxId) { this.trackedSteers.delete(inboxId) }

  beginTurn(turn) {
    this.state.turn = turn
    this.state.step = 1
    this.lastTurnCompleted = false
    this.cancelReason = undefined
  }

  /** Emit a contract-canonical event not caused by an OpenCode native SSE frame. */
  emitCanonical(type, payload, native = { runtime: 'opencode', type: 'driver.control' }) {
    if (type === 'tool.approval.resolved') {
      const key = payload?.nativeRequestId ?? payload?.requestId
      if (typeof key === 'string' && this.resolvedApprovals.has(key)) return undefined
      if (typeof key === 'string') this.resolvedApprovals.add(key)
    }
    const envelope = normalizeCanonicalEvent({ type, payload, native }, {
      sessionId: this.sessionId,
      driverId: this.driverId,
      nativeSessionId: this.nativeSessionId,
      seq: this.seq++,
      runtimeKind: 'opencode',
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

  ingest(event) {
    const sessionID = typeof event?.data?.sessionID === 'string'
      ? event.data.sessionID
      : (event?.type === 'form.created' && typeof event?.data?.form?.sessionID === 'string'
        ? event.data.form.sessionID
        : undefined)
    if (typeof sessionID !== 'string') return []
    if (this.nativeSessionId !== null && sessionID !== this.nativeSessionId) return []
    if (event?.type === 'session.step.started') {
      try { this.projection?.beforeNativeStep?.() } catch { /* contained */ }
      this.state.step = this.projection?.step ?? this.state.step
    } else if (event?.type === 'session.step.streamed') {
      try { this.projection?.afterNativeStepStreamed?.() } catch { /* contained */ }
    } else if (event?.type === 'session.step.ended') {
      try { this.projection?.afterNativeStepEnded?.() } catch { /* contained */ }
    }
    if (event?.type === 'session.tool.input.started' && typeof event.data?.id === 'string' && typeof event.data?.name === 'string') {
      this.toolNames.set(event.data.id, event.data.name)
    }
    const inputs = mapOpenCodeEvent(event, {
      ...this.state,
      trackedSteers: this.trackedSteers,
      toolNames: this.toolNames,
      ...(this.cancelReason === undefined ? {} : { cancelReason: this.cancelReason }),
    })
    const results = []
    for (const input of inputs) {
      if (this.autoBoundaries && (input.type === 'turn.started' || input.type === 'step.started')) continue
      if (input.type === 'tool.approval.resolved') {
        const key = input.payload?.nativeRequestId ?? (input.payload?.origin === 'native' ? input.payload?.requestId : undefined)
        if (typeof key === 'string' && this.resolvedApprovals.has(key)) continue
        if (typeof key === 'string') this.resolvedApprovals.add(key)
      }
      if (input.type === 'turn.completed') {
        if (this.lastTurnCompleted) continue
        this.lastTurnCompleted = true
      }
      if (input.type === 'turn.started') this.state.turn += 1
      if (input.type === 'step.started') this.state.step = input.payload.step ?? 1
      const envelope = normalizeCanonicalEvent(input, {
        sessionId: this.sessionId,
        driverId: this.driverId,
        nativeSessionId: this.nativeSessionId,
        seq: this.seq++,
        runtimeKind: 'opencode',
      })
      const validation = validateCanonicalEvent(envelope)
      if (!validation.ok) {
        this.invalidCanonicalEvents.push({ code: validation.code ?? 'CANONICAL_EVENT_INVALID', eventType: envelope.type, validationErrors: validation.validationErrors ?? validation.issues })
        continue
      }
      this.canonicalEvents.push(envelope)
      try { this.projection?.apply(envelope) } catch { /* projection failures never break the SSE pump */ }
      try { this.onCanonical?.(envelope) } catch { /* contained */ }
      results.push(envelope)
    }
    return results
  }
}