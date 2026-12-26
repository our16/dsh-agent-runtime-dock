/**
 * S2 fixtures: reuse S1 fixtures read-only, add a target-tool native-pair
 * fixture, and provide pure edge-case message arrays for adapter and provider
 * wire probes. All factories return fresh deep clones.
 */

import {
  allS1FixtureCases,
  expectedProjectionFromEvents,
  S1_CANARIES,
  S1_PRIVATE_MARKERS,
  s1ClaudeFixture,
} from '../../s1-native-history-restore/cases/fixtures.mjs'

export const S2_PRIVATE_MARKERS = Object.freeze({
  ...S1_PRIVATE_MARKERS,
  localFakeKey: 's2-local-mock-key-not-a-credential',
  extraReasoning: 'S2_SYNTHETIC_HIDDEN_REASONING_c7d1',
  extraUnknown: 'S2_SYNTHETIC_UNKNOWN_BLOCK_e4a8',
  extraFact: 'S2_FIXTURE_FACT_EMBER_FALCON_51Q',
})

export const S2_CANARIES = Object.freeze({
  secrets: Object.freeze([...S1_CANARIES.secrets, S2_PRIVATE_MARKERS.localFakeKey]),
  historyMarkers: Object.freeze([
    ...S1_CANARIES.historyMarkers,
    S2_PRIVATE_MARKERS.extraReasoning,
    S2_PRIVATE_MARKERS.extraUnknown,
    S2_PRIVATE_MARKERS.extraFact,
  ]),
})

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function retargetTool(fixture, { name, callId }) {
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
      if (event.data.payload !== undefined) {
        event.data.payload.callId = callId
        if (name !== undefined) event.data.payload.name = name
      }
    }
  }
}

/** S1 Claude fixture retargeted to a known target tool pair (fast path). */
export function s2TargetToolFixture() {
  const fixture = s1ClaudeFixture()
  fixture.sessionId = 'sess-s2-target-tool'
  fixture.header = { ...fixture.header, id: 'sess-s2-target-tool', agentPreset: 's1-spike-preset' }
  retargetTool(fixture, { name: 's1_marker_tool', callId: 'call_marker_1' })
  return clone(fixture)
}

export function allS2HostProviderCases() {
  return [
    ...allS1FixtureCases().map((entry) => ({
      id: entry.id,
      label: entry.label,
      fixture: entry.fixture,
      sourceDriverByCallId: entry.sourceDriverByCallId,
      kind: 'incompatible-foreign',
    })),
    {
      id: 'target-tool',
      label: 'Known target tool pair -> Native (fast path)',
      fixture: s2TargetToolFixture(),
      sourceDriverByCallId: { call_marker_1: 'claude' },
      kind: 'known-target-pair',
    },
  ]
}

export function messageById(messages, id) {
  return messages.find((message) => message.id === id)
}

/** Pure edge-case matrix: foreign pair, reasoning, unknown block, native pair. */
export function mixedEdgeMessages() {
  return clone([
    {
      id: 'e-user-1',
      role: 'user',
      content: [{ type: 'text', text: `Edge prompt with fact ${S2_PRIVATE_MARKERS.extraFact}.` }],
      source: { kind: 'user' },
    },
    {
      id: 'e-assistant-1',
      role: 'assistant',
      content: [
        { type: 'reasoning', text: `hidden ${S2_PRIVATE_MARKERS.extraReasoning}` },
        { type: 'text', text: 'Calling a foreign tool and a target tool.' },
        { type: 'tool-call', id: 'edge_foreign_1', name: 'Read', arguments: '{"path":"README.md"}' },
        { type: 'tool-call', id: 'edge_native_1', name: 's1_marker_tool', arguments: '{"a":1}' },
        { type: 's2-widget', value: `visible widget ${S2_PRIVATE_MARKERS.extraUnknown}` },
      ],
      source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
    },
    {
      id: 'e-result-foreign-1',
      role: 'tool',
      content: [{ type: 'text', text: 'foreign result ok' }],
      source: { kind: 'tool', callId: 'edge_foreign_1' },
      toolCallId: 'edge_foreign_1',
    },
    {
      id: 'e-result-native-1',
      role: 'tool',
      content: [{ type: 'text', text: 'native result ok' }],
      source: { kind: 'tool', callId: 'edge_native_1' },
      toolCallId: 'edge_native_1',
    },
    {
      id: 'e-assistant-2',
      role: 'assistant',
      content: [{ type: 'text', text: 'Final answer text.' }],
      source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
    },
  ])
}

/** Pure edge-case matrix: orphans, consecutive calls, non-JSON args, malformed/empty/reasoning-only. */
export function orphanMalformedMessages() {
  return clone([
    {
      id: 'o-user-1',
      role: 'user',
      content: [{ type: 'text', text: 'Orphan and malformed edge matrix.' }],
      source: { kind: 'user' },
    },
    {
      id: 'o-assistant-1',
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'orphan_call_1', name: 'shell', arguments: '{"cmd":"echo orphan"}' },
      ],
      source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
    },
    {
      id: 'o-tool-result-orphan',
      role: 'tool',
      content: [{ type: 'text', text: 'result with no call' }],
      source: { kind: 'tool', callId: 'missing_call_1' },
      toolCallId: 'missing_call_1',
    },
    {
      id: 'o-assistant-reasoning-only',
      role: 'assistant',
      content: [{ type: 'reasoning', text: 'only hidden reasoning remains here' }],
      source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
    },
    {
      id: 'o-assistant-consecutive',
      role: 'assistant',
      content: [
        { type: 'text', text: 'Two calls in one step.' },
        { type: 'tool-call', id: 'consec_1', name: 'Read', arguments: 'not-json{' },
        { type: 'tool-call', id: 'consec_2', name: 'mcp__docs__search', arguments: '["array-not-object"]' },
      ],
      source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
    },
    {
      id: 'o-result-consec-1',
      role: 'tool',
      content: [{ type: 'text', text: 'first consecutive result' }],
      source: { kind: 'tool', callId: 'consec_1' },
      toolCallId: 'consec_1',
    },
    {
      id: 'o-result-consec-2',
      role: 'tool',
      content: [{ type: 'text', text: 'second consecutive result' }],
      source: { kind: 'tool', callId: 'consec_2' },
      toolCallId: 'consec_2',
      isError: true,
    },
    {
      id: 'o-malformed',
      role: 'assistant',
      content: 'this-content-is-not-an-array',
      source: { kind: 'model', provider: 'unknown', model: 'unknown' },
    },
    {
      id: 'o-user-empty',
      role: 'user',
      content: [],
      source: { kind: 'user' },
    },
    {
      id: 'o-assistant-final',
      role: 'assistant',
      content: [{ type: 'text', text: 'closing visible text' }],
      source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
    },
  ])
}

/** Input for truncation/determinism checks (long args + long result). */
export function longContentMessages() {
  const longArgs = JSON.stringify({ path: 'deep/path', payload: 'A'.repeat(400) })
  const longResult = `RESULT_HEAD_${'B'.repeat(600)}_RESULT_TAIL`
  return clone([
    {
      id: 'l-user-1',
      role: 'user',
      content: [{ type: 'text', text: `Long content prompt ${S2_PRIVATE_MARKERS.extraFact}.` }],
      source: { kind: 'user' },
    },
    {
      id: 'l-assistant-1',
      role: 'assistant',
      content: [
        { type: 'text', text: 'Calling foreign tool with long args.' },
        { type: 'tool-call', id: 'long_call_1', name: 'Bash', arguments: longArgs },
      ],
      source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
    },
    {
      id: 'l-tool-result-1',
      role: 'tool',
      content: [{ type: 'text', text: longResult }],
      source: { kind: 'tool', callId: 'long_call_1' },
      toolCallId: 'long_call_1',
    },
    {
      id: 'l-assistant-2',
      role: 'assistant',
      content: [{ type: 'text', text: 'Long content done.' }],
      source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
    },
  ])
}

/** Native-only fast-path message list. */
export function nativeOnlyMessages() {
  return clone([
    {
      id: 'n-user-1',
      role: 'user',
      content: [{ type: 'text', text: 'Native fast path prompt.' }],
      source: { kind: 'user' },
    },
    {
      id: 'n-assistant-1',
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'native_call_1', name: 's1_marker_tool', arguments: '{"x":1}' }],
      source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
    },
    {
      id: 'n-tool-result-1',
      role: 'tool',
      content: [{ type: 'text', text: 'native ok' }],
      source: { kind: 'tool', callId: 'native_call_1' },
      toolCallId: 'native_call_1',
    },
    {
      id: 'n-assistant-2',
      role: 'assistant',
      content: [{ type: 'text', text: 'native final' }],
      source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
    },
  ])
}

export {
  allS1FixtureCases,
  expectedProjectionFromEvents,
  S1_PRIVATE_MARKERS,
}
