/**
 * S1 fixtures: load shared Claude/OpenCode/mixed/legacy histories and add
 * S1-specific external tool names, reasoning, unknown blocks, orphan tool
 * events and synthetic fact markers. All factories return deep clones.
 */

import {
  claudeHistoryFixture,
  mixedHistoryFixture,
  openCodeHistoryFixture,
  legacyClaudeBindingFixture,
  legacyClaudeLinkFixture,
  legacyOpenCodeLinkFixture,
  S3_CANARIES,
  S3_FIXTURE_BASE_TIME,
} from '../../shared/harness/fixtures.mjs'

export const S1_PRIVATE_MARKERS = Object.freeze({
  history: S3_CANARIES.historyMarkers[0],
  secret: S3_CANARIES.secrets[0],
  reasoning: 'S1_SYNTHETIC_HIDDEN_REASONING_4e2b',
  unknownBlock: 'S1_SYNTHETIC_UNKNOWN_BLOCK_a91c',
  fact: 'S1_FIXTURE_FACT_BLUE_HERON_73C',
})

export const S1_CANARIES = Object.freeze({
  secrets: Object.freeze([...S3_CANARIES.secrets]),
  historyMarkers: Object.freeze([
    ...S3_CANARIES.historyMarkers,
    S1_PRIVATE_MARKERS.reasoning,
    S1_PRIVATE_MARKERS.unknownBlock,
    S1_PRIVATE_MARKERS.fact,
  ]),
})

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function addFactToFirstUser(events, factMarker = S1_PRIVATE_MARKERS.fact) {
  const event = events.find((entry) => entry.type === 'user/message')
  if (event !== undefined) {
    const block = event.data?.content?.find?.((item) => item.type === 'text')
    if (block !== undefined) block.text = `${block.text} Fixture fact to use later: ${factMarker}.`
  }
}

function setPresetHeader(fixture, sessionId) {
  fixture.sessionId = sessionId
  fixture.header = { ...fixture.header, id: sessionId, agentPreset: 's1-spike-preset' }
}

function retargetSingleTool(fixture, { name, callId }) {
  for (const event of fixture.events) {
    if (event.type === 'assistant/message') {
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call') {
          block.name = name
          block.id = callId
        }
      }
    } else if (event.type === 'tool/call') {
      event.data.name = name
      event.data.callId = callId
    } else if (event.type === 'tool/result') {
      event.data.message.source = { kind: 'tool', callId }
      event.data.message.toolCallId = callId
    } else if (event.type.startsWith('plugin:agent-driver/') && event.data?.callId !== undefined) {
      event.data.callId = callId
      event.data.dshCallId = callId
      if (event.data.payload !== undefined) event.data.payload.callId = callId
      if (event.data.payload !== undefined && name !== undefined) event.data.payload.name = name
    }
  }
}

function pushEvent(events, type, data, extra = {}) {
  const last = events.at(-1)
  return [
    ...events,
    {
      seq: events.length,
      time: (last?.time ?? S3_FIXTURE_BASE_TIME) + 1_000,
      type,
      data: clone(data),
      ...extra,
    },
  ]
}

function makeUserMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

function makeToolResultMessage(id, callId, text, isError = false) {
  return {
    id,
    role: 'tool',
    content: [{ type: 'text', text }],
    source: { kind: 'tool', callId },
    toolCallId: callId,
    ...(isError ? { isError: true } : {}),
  }
}

function makeAssistantEvent(turn, step, id, content, provider = 'deepseek-official', model = 'deepseek-flash') {
  return {
    turn,
    step,
    message: {
      id,
      role: 'assistant',
      content,
      source: { kind: 'model', provider, model },
    },
    stream: [],
  }
}

/** Claude external history with Read/Bash/MCP tool names, no request/header. */
export function s1ClaudeFixture() {
  const fixture = claudeHistoryFixture({
    sessionId: 'sess-s1-claude',
    includeSelection: true,
    includeReasoning: false,
  })
  setPresetHeader(fixture, 'sess-s1-claude')
  addFactToFirstUser(fixture.events)
  retargetSingleTool(fixture, { name: 'Read', callId: 'toolu_read_1' })
  return clone(fixture)
}

/** OpenCode external history with shell/file/MCP tool names, no request/header. */
export function s1OpenCodeFixture() {
  const fixture = openCodeHistoryFixture({
    sessionId: 'sess-s1-opencode',
    includeSelection: true,
    includeReasoning: false,
  })
  setPresetHeader(fixture, 'sess-s1-opencode')
  addFactToFirstUser(fixture.events)
  retargetSingleTool(fixture, { name: 'shell', callId: 'call_shell_1' })
  return clone(fixture)
}

/** Mixed Claude -> OpenCode continuous-switch history (external shape: no request/header). */
export function s1MixedFixture() {
  const fixture = mixedHistoryFixture({ sessionId: 'sess-s1-mixed', includeReasoning: false })
  // External histories omit request/header; shared mixed fixture includes a
  // request/header for S3 intent tests, which must be reordered/removed for a
  // valid external DSH surface replay.
  fixture.events = fixture.events
    .filter((event) => event.type !== 'request/header')
    .map((event, index) => ({ ...event, seq: index }))
  setPresetHeader(fixture, 'sess-s1-mixed')
  addFactToFirstUser(fixture.events)
  retargetSingleTool(fixture, { name: 'Read', callId: 'toolu_read_mixed_1' })
  return clone(fixture)
}

/** 1.1.0 legacy external session: no request/header, no model/selection, old link/binding records. */
export function s1LegacyExternalFixture() {
  const fixture = claudeHistoryFixture({
    sessionId: 'sess-s1-legacy-claude',
    includeSelection: false,
    includeReasoning: false,
  })
  setPresetHeader(fixture, 'sess-s1-legacy-claude')
  addFactToFirstUser(fixture.events)
  retargetSingleTool(fixture, { name: 'Read', callId: 'toolu_legacy_read_1' })
  const link = legacyClaudeLinkFixture({
    dshSessionId: 'sess-s1-legacy-claude',
    extra: {
      driverId: 'claude',
      runtimeId: 'claude-code',
      dshSessionId: 'sess-s1-legacy-claude',
      sdkVersion: '0.3.358',
    },
  })
  fixture.events = pushEvent(fixture.events, 'plugin:agent-driver/session-link', link, { ignorable: true })
  const binding = legacyClaudeBindingFixture({ sessionId: 'sess-s1-legacy-claude' })
  fixture.events = pushEvent(fixture.events, 'plugin:agent-runtime-dock/model-binding', binding, { ignorable: true })
  return clone(fixture)
}

/**
 * Complex mixed history: Claude/OpenCode foreign tools, consecutive and orphan
 * tool calls/results, hidden reasoning, unknown block, multiple turns.
 */
export function s1ComplexFixture() {
  const sessionId = 'sess-s1-complex'
  const provider = 'deepseek-official'
  const model = 'deepseek-flash'
  const events = []
  events.push({
    seq: events.length,
    time: S3_FIXTURE_BASE_TIME,
    type: 'model/selection',
    data: { provider, model },
  })
  events.push({ seq: events.length, time: S3_FIXTURE_BASE_TIME + 1_000, type: 'turn/start', data: { turn: 1 } })
  events.push({
    seq: events.length,
    time: S3_FIXTURE_BASE_TIME + 2_000,
    type: 'user/message',
    surfaceOp: 'append',
    data: makeUserMessage(
      'user-complex-1',
      `Claude external turn with foreign tools and an unknown block. Fixture fact to use later: ${S1_PRIVATE_MARKERS.fact}.`,
    ),
  })
  events.push({ seq: events.length, time: S3_FIXTURE_BASE_TIME + 3_000, type: 'step/start', data: { turn: 1, step: 1 } })
  events.push({
    seq: events.length,
    time: S3_FIXTURE_BASE_TIME + 4_000,
    type: 'assistant/message',
    surfaceOp: 'append',
    data: makeAssistantEvent(1, 1, 'assistant-complex-1', [
      { type: 'reasoning', text: `hidden reasoning ${S1_PRIVATE_MARKERS.reasoning}` },
      { type: 'text', text: 'Claude external assistant turn.' },
      { type: 'tool-call', id: 'toolu_read_1', name: 'Read', arguments: '{"path":"README.md"}' },
      { type: 'tool-call', id: 'toolu_bash_1', name: 'Bash', arguments: '{"command":"echo synthetic"}' },
      { type: 'tool-call', id: 'toolu_mcp_orphan', name: 'mcp__docs__search', arguments: '{"query":"synthetic"}' },
      { type: 's1-widget', text: `unknown widget ${S1_PRIVATE_MARKERS.unknownBlock}` },
    ], provider, model),
  })
  for (const call of [
    { callId: 'toolu_read_1', name: 'Read', arguments: '{"path":"README.md"}' },
    { callId: 'toolu_bash_1', name: 'Bash', arguments: '{"command":"echo synthetic"}' },
    { callId: 'toolu_mcp_orphan', name: 'mcp__docs__search', arguments: '{"query":"synthetic"}' },
  ]) {
    events.push({
      seq: events.length,
      time: S3_FIXTURE_BASE_TIME + 5_000 + events.length * 100,
      type: 'tool/call',
      data: { turn: 1, step: 1, ...call },
    })
    events.push({
      seq: events.length,
      time: S3_FIXTURE_BASE_TIME + 5_000 + events.length * 100,
      type: 'plugin:agent-driver/claude-tool',
      ignorable: true,
      data: {
        dshCallId: call.callId,
        callId: call.callId,
        canonical: 'tool.started',
        payload: { callId: call.callId, origin: 'claude', name: call.name },
      },
    })
  }
  events.push({
    seq: events.length,
    time: S3_FIXTURE_BASE_TIME + 9_000,
    type: 'tool/result',
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: makeToolResultMessage('tool-result-read', 'toolu_read_1', `Read result synthetic ${S1_PRIVATE_MARKERS.history}`),
    },
  })
  events.push({
    seq: events.length,
    time: S3_FIXTURE_BASE_TIME + 10_000,
    type: 'tool/result',
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: makeToolResultMessage('tool-result-bash', 'toolu_bash_1', 'Bash result synthetic completed'),
    },
  })
  events.push({
    seq: events.length,
    time: S3_FIXTURE_BASE_TIME + 10_500,
    type: 'tool/result',
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: makeToolResultMessage('tool-result-mcp', 'toolu_mcp_orphan', 'MCP result synthetic completed'),
    },
  })
  events.push({
    seq: events.length,
    time: S3_FIXTURE_BASE_TIME + 11_000,
    type: 'step/end',
    data: { turn: 1, step: 1 },
  })
  events.push({ seq: events.length, time: S3_FIXTURE_BASE_TIME + 12_000, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

  // Turn 2: OpenCode driver tools, orphan result, additional unknown/reasoning.
  events.push({ seq: events.length, time: S3_FIXTURE_BASE_TIME + 13_000, type: 'turn/start', data: { turn: 2 } })
  events.push({
    seq: events.length,
    time: S3_FIXTURE_BASE_TIME + 14_000,
    type: 'user/message',
    surfaceOp: 'append',
    data: makeUserMessage('user-complex-2', 'OpenCode external turn with shell and another foreign tool.'),
  })
  events.push({ seq: events.length, time: S3_FIXTURE_BASE_TIME + 15_000, type: 'step/start', data: { turn: 2, step: 1 } })
  events.push({
    seq: events.length,
    time: S3_FIXTURE_BASE_TIME + 16_000,
    type: 'assistant/message',
    surfaceOp: 'append',
    data: makeAssistantEvent(2, 1, 'assistant-complex-2', [
      { type: 'reasoning', text: `second hidden reasoning ${S1_PRIVATE_MARKERS.reasoning}` },
      { type: 'text', text: 'OpenCode external assistant turn.' },
      { type: 'tool-call', id: 'call_shell_1', name: 'shell', arguments: '{"cmd":"echo ok"}' },
      { type: 'tool-call', id: 'call_mcp_1', name: 'mcp__dsh__lookup', arguments: '{"name":"fixture"}' },
      { type: 'foreign-card', value: 'visible foreign card text' },
    ], provider, model),
  })
  for (const call of [
    { callId: 'call_shell_1', name: 'shell', arguments: '{"cmd":"echo ok"}' },
    { callId: 'call_mcp_1', name: 'mcp__dsh__lookup', arguments: '{"name":"fixture"}' },
  ]) {
    events.push({
      seq: events.length,
      time: S3_FIXTURE_BASE_TIME + 17_000 + events.length * 100,
      type: 'tool/call',
      data: { turn: 2, step: 1, ...call },
    })
    events.push({
      seq: events.length,
      time: S3_FIXTURE_BASE_TIME + 17_000 + events.length * 100,
      type: 'plugin:agent-driver/opencode-tool',
      ignorable: true,
      data: {
        dshCallId: call.callId,
        callId: call.callId,
        canonical: 'tool.started',
        payload: { callId: call.callId, origin: 'opencode', name: call.name },
      },
    })
  }
  events.push({
    seq: events.length,
    time: S3_FIXTURE_BASE_TIME + 19_000,
    type: 'tool/result',
    surfaceOp: 'append',
    data: {
      turn: 2,
      step: 1,
      message: makeToolResultMessage('tool-result-shell', 'call_shell_1', 'Shell result synthetic completed'),
    },
  })
  events.push({
    seq: events.length,
    time: S3_FIXTURE_BASE_TIME + 20_000,
    type: 'tool/result',
    surfaceOp: 'append',
    data: {
      turn: 2,
      step: 1,
      message: makeToolResultMessage('tool-result-lookup', 'call_mcp_1', 'OpenCode MCP lookup result synthetic completed'),
    },
  })
  events.push({ seq: events.length, time: S3_FIXTURE_BASE_TIME + 21_000, type: 'step/end', data: { turn: 2, step: 1 } })
  events.push({ seq: events.length, time: S3_FIXTURE_BASE_TIME + 22_000, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })

  const fixture = {
    sessionId,
    header: { version: 4, id: sessionId, createdAt: S3_FIXTURE_BASE_TIME, isSeeded: false, agentPreset: 's1-spike-preset' },
    events,
  }
  return clone(fixture)
}

export function allS1FixtureCases() {
  return [
    {
      id: 'claude',
      label: 'Claude -> Native',
      fixture: s1ClaudeFixture(),
      sourceDriver: 'claude',
      sourceDriverByCallId: { toolu_read_1: 'claude' },
      expectedTurnCount: 1,
      hasRequestHeader: false,
    },
    {
      id: 'opencode',
      label: 'OpenCode -> Native',
      fixture: s1OpenCodeFixture(),
      sourceDriver: 'opencode',
      sourceDriverByCallId: { call_shell_1: 'opencode' },
      expectedTurnCount: 1,
      hasRequestHeader: false,
    },
    {
      id: 'mixed',
      label: 'Claude/OpenCode mixed -> Native',
      fixture: s1MixedFixture(),
      sourceDriver: 'mixed',
      sourceDriverByCallId: { toolu_read_mixed_1: 'claude' },
      expectedTurnCount: 2,
      hasRequestHeader: false,
    },
    {
      id: 'legacy',
      label: '1.1.0 external legacy without request/header -> Native',
      fixture: s1LegacyExternalFixture(),
      sourceDriver: 'claude',
      sourceDriverByCallId: { toolu_legacy_read_1: 'claude' },
      expectedTurnCount: 1,
      hasRequestHeader: false,
    },
    {
      id: 'complex',
      label: 'Complex foreign tools/reasoning/unknown/orphans -> Native',
      fixture: s1ComplexFixture(),
      sourceDriver: 'mixed',
      sourceDriverByCallId: {
        toolu_read_1: 'claude',
        toolu_bash_1: 'claude',
        toolu_mcp_orphan: 'claude',
        call_shell_1: 'opencode',
        call_mcp_1: 'opencode',
      },
      expectedTurnCount: 2,
      hasRequestHeader: false,
    },
  ]
}

/**
 * Expected `deriveMessages()` and surface seq list from fixture events, used as
 * the independent projection oracle for restore cases.
 */
export function expectedProjectionFromEvents(events) {
  const messages = []
  const surfaceSeqs = []
  let lastTurn = 0
  for (const event of events) {
    if (event.type === 'turn/start') lastTurn = Math.max(lastTurn, event.data.turn)
    if (event.surfaceOp !== 'append') continue
    if (event.type === 'user/message') {
      surfaceSeqs.push(event.seq)
      messages.push(clone(event.data))
    } else if (event.type === 'assistant/message') {
      surfaceSeqs.push(event.seq)
      messages.push(clone(event.data.message))
    } else if (event.type === 'tool/result') {
      surfaceSeqs.push(event.seq)
      messages.push(clone(event.data.message))
    }
  }
  return { messages, surfaceSeqs, lastTurn }
}
