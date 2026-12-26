/**
 * C4 Transcript / Activity independent rebuild from durable DSH events and
 * ignorable plugin audit records. UI state is never the source of truth.
 */

export const HOST_TOOL_AUDIT_RECORD_TYPES = Object.freeze([
  'plugin:agent-driver/opencode-raw',
  'plugin:agent-driver/opencode-tool',
  'plugin:agent-driver/claude-raw',
  'plugin:agent-driver/claude-tool',
  'plugin:agent-driver/control',
  'plugin:agent-runtime-dock/model-binding',
  'plugin:agent-driver/session-link',
])

function recordsOf(events) {
  return (Array.isArray(events) ? events : [])
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event && typeof event === 'object')
}

function hostToolAuditRecords(events) {
  return recordsOf(events)
    .filter(({ event }) => HOST_TOOL_AUDIT_RECORD_TYPES.includes(event.type))
    .map(({ event, index }) => ({ seq: event.seq ?? index, type: event.type, data: event.data ?? event }))
}

/** Rebuild conversation transcript: user/assistant messages, tool calls and results, questions. */
function toolResultOf(data) {
  if (data.result !== undefined) return data.result
  const content = data.message !== null && typeof data.message === 'object'
    ? data.message.content
    : data.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((block) => typeof block?.text === 'string'
      ? block.text
      : (typeof block?.type === 'string' ? '[' + block.type + ']' : JSON.stringify(block))).join('')
  }
  return data.message ?? data.content
}

export function buildTranscriptView(events = []) {
  const messages = []
  const toolCalls = new Map()
  const questions = []
  for (const { event, index } of recordsOf(events)) {
    const type = event.type
    const data = event.data ?? event
    const seq = event.seq ?? index
    if (type === 'user/message') {
      messages.push({ seq, role: 'user', message: data.message ?? data, id: data.id })
    } else if (type === 'assistant/message') {
      messages.push({ seq, role: 'assistant', message: data.message ?? data, id: data.id })
    } else if (type === 'tool/call' || type === 'tool/result') {
      const callId = type === 'tool/result'
        ? (data.callId ?? data.toolCallId ?? data.message?.toolCallId)
        : data.callId
      const entry = toolCalls.get(callId) ?? { callId, name: data.name, arguments: data.arguments, seq }
      if (type === 'tool/call') {
        entry.callSeq = seq
        entry.name = data.name ?? entry.name
        entry.arguments = data.arguments ?? entry.arguments
      } else {
        entry.resultSeq = seq
        entry.result = toolResultOf(data)
        entry.isError = Boolean(data.isError ?? data.message?.isError)
      }
      toolCalls.set(callId, entry)
    } else if (type === 'approval/asked' || type === 'approval/decided') {
      const callId = data.callId
      const entry = toolCalls.get(callId) ?? { callId, seq }
      entry[type === 'approval/asked' ? 'approvalAskedSeq' : 'approvalDecidedSeq'] = seq
      entry.approval = data
      toolCalls.set(callId, entry)
    } else if (type === 'plugin:agent-driver/question' || type === 'user/question') {
      questions.push({ seq, ...data })
    }
  }
  const hostToolAudits = hostToolAuditRecords(events)
  return { messages, toolCalls: [...toolCalls.values()], questions, hostToolAudits, eventCount: events.length }
}

/** Rebuild activity timeline: turn/step lifecycle, plugin audits, errors and control events. */
export function buildActivityView(events = []) {
  const activities = []
  for (const { event, index } of recordsOf(events)) {
    const type = event.type
    const data = event.data ?? event
    const seq = event.seq ?? index
    if (type === 'turn/start' || type === 'turn/end' || type === 'step/start' || type === 'step/end'
      || type === 'agent/status' || type === 'agent/error' || type === 'agent/inbox/inserted'
      || type === 'agent/inbox/spliced' || type === 'model/selection' || type === 'approval/asked'
      || type === 'approval/decided' || type === 'plugin:agent-driver/control') {
      activities.push({ seq, type, turn: data.turn, step: data.step, reason: data.reason, data })
    } else if (HOST_TOOL_AUDIT_RECORD_TYPES.includes(type)) {
      activities.push({ seq, type: 'host-tool.audit', recordType: type, data })
    }
  }
  return { activities, eventCount: events.length }
}

/**
 * Correlate host tool audits by explicit DSH ID only. Never infer by FIFO, name,
 * or order from a Runtime-native tool id such as Claude toolu_*.
 */
export function correlateHostToolAudit(events, dshCallId) {
  if (typeof dshCallId !== 'string' || dshCallId.length === 0) return []
  return hostToolAuditRecords(events).filter((record) => {
    const d = record.data ?? {}
    return d.dshCallId === dshCallId || d.callId === dshCallId
  })
}
