/**
 * S2 pure adapter semantics matrix (reusing S1 inspectAndAdapt rules):
 * pairing/downgrade, reasoning exclusion, unknown blocks, orphans/malformed,
 * ordering/turn boundaries, determinism and immutability. No I/O.
 */

import assert from 'node:assert/strict'
import { inspectAndAdapt, summarizeAdaptation } from '../../s1-native-history-restore/compat-adapter-spike.mjs'
import { createHardenedAdapter, sha256Stable } from '../request-seam-s2.mjs'
import {
  allS1FixtureCases,
  expectedProjectionFromEvents,
  longContentMessages,
  mixedEdgeMessages,
  nativeOnlyMessages,
  orphanMalformedMessages,
  S2_PRIVATE_MARKERS,
  S1_PRIVATE_MARKERS,
} from './fixtures.mjs'
import { clone, executeCase, sha256Json } from './case-utils.mjs'

function freezeDeep(value) {
  if (value === null || typeof value !== 'object') return value
  for (const key of Object.keys(value)) freezeDeep(value[key])
  return Object.freeze(value)
}

const COMPLEX_PROFILE = Object.freeze({
  providerKind: 'deepseek-messages',
  targetToolCatalog: ['s1_marker_tool'],
  sourceDriverByToolCall: {
    toolu_read_1: 'claude',
    toolu_bash_1: 'claude',
    toolu_mcp_orphan: 'claude',
    call_shell_1: 'opencode',
    call_mcp_1: 'opencode',
  },
})

export async function runCompatCases(context) {
  const results = []

  results.push(await executeCase({
    id: 'S2-COMPAT-PAIRING-DOWNGRADE',
    requirement: 'S2-A2/A4 paired foreign tool calls/results downgraded with source driver/callId/args/result/status; order and count preserved',
    description: 'Complex mixed Claude/OpenCode history: 5 foreign paired tools downgrade to historical text; reasoning excluded; unknown blocks become visible placeholders; no tool-call/tool role remains',
    mode: 'pure adapter (S1 inspectAndAdapt rules) on S1 complex fixture projection',
  }, async () => {
    const fixture = allS1FixtureCases().find((entry) => entry.id === 'complex').fixture
    const input = freezeDeep(expectedProjectionFromEvents(fixture.events).messages)
    const inputDigestBefore = sha256Json(input)
    const inputRoles = input.map((message) => message.role)
    const result = inspectAndAdapt(input, COMPLEX_PROFILE)
    const stats = result.stats
    const out = result.messages

    assert.equal(stats.adapted, true)
    assert.equal(stats.messagesIn, 9)
    assert.equal(stats.messagesOut, 9)
    assert.equal(stats.toolCalls, 5)
    assert.equal(stats.knownToolCalls, 0)
    assert.equal(stats.foreignToolCalls, 5)
    assert.equal(stats.pairedToolCalls, 5)
    assert.equal(stats.orphanCalls, 0)
    assert.equal(stats.orphanResults, 0)
    assert.equal(stats.consecutiveToolCalls, 3)
    assert.equal(stats.reasoningStripped, 2)
    assert.equal(stats.unknownBlocks, 2)
    assert.deepEqual(stats.degradedCallIds, [
      'toolu_read_1', 'toolu_bash_1', 'toolu_mcp_orphan', 'call_shell_1', 'call_mcp_1',
    ])
    assert.equal(sha256Json(input), inputDigestBefore, 'frozen input must stay unchanged')

    assert.equal(out.length, input.length)
    assert.deepEqual(inputRoles, ['user', 'assistant', 'tool', 'tool', 'tool', 'user', 'assistant', 'tool', 'tool'])
    assert.deepEqual(out.map((message) => message.role), ['user', 'assistant', 'user', 'user', 'user', 'user', 'assistant', 'user', 'user'])
    assert.equal(out.some((message) => message.role === 'tool'), false)
    const outText = JSON.stringify(out)
    assert.equal(outText.includes('"type":"tool-call"'), false)
    assert.equal(outText.includes('"type":"reasoning"'), false)
    assert.equal(outText.includes('"type":"thinking"'), false)
    assert.equal(outText.includes(S1_PRIVATE_MARKERS.reasoning), false, 'hidden reasoning must not appear')
    assert.equal(outText.includes(S1_PRIVATE_MARKERS.unknownBlock), true, 'unknown block readable value is preserved as text')
    assert.equal(outText.includes('"type":"foreign-card"'), false)
    assert.equal(outText.includes('[unsupported historical content block: foreign-card]'), true)
    assert.equal(outText.includes('visible foreign card text'), true)

    const assistant1Blocks = out[1].content
    assert.equal(assistant1Blocks.every((block) => block.type === 'text'), true)
    assert.equal(assistant1Blocks[0].text, 'Claude external assistant turn.')
    assert.equal(assistant1Blocks.some((block) => block.text.includes('[历史工具调用（由 claude 执行）; callId=toolu_read_1; status=historical-paired]') && block.text.includes('Read({"path":"README.md"})')), true)
    assert.equal(assistant1Blocks.some((block) => block.text.includes('[历史工具调用（由 claude 执行）; callId=toolu_bash_1; status=historical-paired]') && block.text.includes('Bash({"command":"echo synthetic"})')), true)
    assert.equal(assistant1Blocks.some((block) => block.text.includes('callId=toolu_mcp_orphan; status=historical-paired') && block.text.includes('mcp__docs__search({"query":"synthetic"})')), true)
    assert.equal(assistant1Blocks.some((block) => block.text.includes('[unsupported historical content block: s1-widget]')), true)

    const resultTexts = [
      out[2].content[0].text,
      out[3].content[0].text,
      out[4].content[0].text,
      out[7].content[0].text,
      out[8].content[0].text,
    ]
    assert.equal(resultTexts[0].includes('[历史结果; status=completed; callId=toolu_read_1; sourceDriver=claude]'), true)
    assert.equal(resultTexts[1].includes('[历史结果; status=completed; callId=toolu_bash_1; sourceDriver=claude]'), true)
    assert.equal(resultTexts[2].includes('[历史结果; status=completed; callId=toolu_mcp_orphan; sourceDriver=claude]'), true)
    assert.equal(resultTexts[3].includes('[历史结果; status=completed; callId=call_shell_1; sourceDriver=opencode]'), true)
    assert.equal(resultTexts[4].includes('[历史结果; status=completed; callId=call_mcp_1; sourceDriver=opencode]'), true)
    assert.equal(resultTexts[0].includes('Read result synthetic'), true)
    assert.equal(resultTexts[3].includes('Shell result synthetic completed'), true)
    assert.equal(out[2].source?.kind, 'user')
    assert.equal(out[2].role, 'user')

    const assistant2Blocks = out[6].content
    assert.equal(assistant2Blocks[0].text, 'OpenCode external assistant turn.')
    assert.equal(assistant2Blocks.some((block) => block.text.includes('[历史工具调用（由 opencode 执行）; callId=call_shell_1; status=historical-paired]') && block.text.includes('shell({"cmd":"echo ok"})')), true)
    assert.equal(assistant2Blocks.some((block) => block.text.includes('callId=call_mcp_1; status=historical-paired') && block.text.includes('mcp__dsh__lookup({"name":"fixture"})')), true)
    assert.equal(assistant2Blocks.some((block) => block.text.includes('[unsupported historical content block: foreign-card]')), true)

    return {
      fixture: 'complex',
      stats: summarizeAdaptation(result),
      inputRoleSequence: inputRoles,
      outputRoleSequence: out.map((message) => message.role),
      messagesOutEqualsIn: true,
      outputBlockTypesByAssistant: [assistant1Blocks.map((block) => block.type), assistant2Blocks.map((block) => block.type)],
      allForeignPairsDowngraded: true,
      sourceDriversAttributed: ['claude', 'opencode'],
      resultStatuses: ['completed', 'completed', 'completed', 'completed', 'completed'],
      reasoningAbsent: true,
      unknownBlocksVisibleAsText: true,
      inputUnchanged: true,
      inputDigest: inputDigestBefore,
      outputDigest: sha256Stable(out),
    }
  }, context))

  results.push(await executeCase({
    id: 'S2-COMPAT-ORPHANS-MALFORMED-DETAIL',
    requirement: 'S2-A2/A3/A4 orphan calls/results, consecutive calls, non-JSON args, malformed/empty/reasoning-only preserved at exact positions',
    description: 'Pure adapter maps 10 edge messages position-for-position: orphan call/result marked unknown, consecutive calls paired, non-JSON/array args normalized, malformed and empty messages text placeholders, reasoning-only placeholder',
    mode: 'pure adapter (S1 inspectAndAdapt rules) on frozen edge message matrix',
  }, async () => {
    const input = freezeDeep(orphanMalformedMessages())
    const inputDigestBefore = sha256Json(input)
    const result = inspectAndAdapt(input, { providerKind: 'deepseek-messages', targetToolCatalog: ['s1_marker_tool'] })
    const stats = result.stats
    const out = result.messages
    assert.equal(stats.messagesIn, 10)
    assert.equal(stats.messagesOut, 10)
    assert.equal(stats.toolCalls, 3)
    assert.equal(stats.foreignToolCalls, 3)
    assert.equal(stats.pairedToolCalls, 2)
    assert.equal(stats.orphanCalls, 1)
    assert.equal(stats.orphanResults, 1)
    assert.equal(stats.consecutiveToolCalls, 1)
    assert.equal(stats.reasoningStripped, 1)
    assert.equal(stats.normalizedArgs, 1)
    assert.equal(stats.emptyMessagesReplaced, 2)
    assert.equal(stats.malformedMessages, 1)
    assert.equal(sha256Json(input), inputDigestBefore)

    assert.deepEqual(out.map((message) => message.role), [
      'user', 'assistant', 'user', 'assistant', 'assistant', 'user', 'user', 'assistant', 'user', 'assistant',
    ])
    assert.equal(out[0].content[0].text, 'Orphan and malformed edge matrix.')
    assert.equal(out[1].content[0].text.includes('[历史工具调用（由 unknown 执行）; callId=orphan_call_1; status=unknown]'), true)
    assert.equal(out[1].content[0].text.includes('callId=orphan_call_1; status=unknown'), true)
    assert.equal(out[2].content[0].text.includes('[历史结果; status=unknown; callId=missing_call_1; sourceDriver=unknown]'), true)
    assert.equal(out[3].content[0].text, '[historical assistant message had no compatible visible content]')
    assert.equal(out[4].content.some((block) => block.text.includes('callId=consec_1; status=historical-paired') && block.text.includes('Read("not-json{")')), true)
    assert.equal(out[4].content.some((block) => block.text.includes('callId=consec_2; status=historical-paired') && block.text.includes('mcp__docs__search(["array-not-object"])')), true)
    assert.equal(out[5].content[0].text.includes('[历史结果; status=completed; callId=consec_1; sourceDriver=unknown]'), true)
    assert.equal(out[6].content[0].text.includes('[历史结果; status=error; callId=consec_2; sourceDriver=unknown]'), true)
    assert.equal(out[7].content[0].text, '[malformed historical message at index 7; preserved as text placeholder]')
    assert.equal(out[8].content[0].text, '[historical user message had no compatible visible content]')
    assert.equal(out[9].content[0].text, 'closing visible text')
    assert.equal(out.some((message) => message.role === 'tool'), false)
    const outText = JSON.stringify(out)
    assert.equal(outText.includes('"type":"tool-call"'), false)
    assert.equal(outText.includes('"type":"reasoning"'), false)
    assert.equal(outText.includes('only hidden reasoning remains here'), false)

    return {
      stats: summarizeAdaptation(result),
      inputRoleSequence: input.map((message) => message.role),
      outputRoleSequence: out.map((message) => message.role),
      outputLengths: out.map((message) => message.content.length),
      allMessagesNonEmpty: out.every((message) => Array.isArray(message.content) && message.content.length > 0),
      positionsPreserved: true,
      orphanStatusMarkedUnknown: true,
      consecutiveCallsPaired: true,
      nonJsonArgsNormalized: true,
      malformedPreservedAtIndex7: true,
      emptyUserReplacedAtIndex8: true,
      reasoningOnlyPlaceholderAtIndex3: true,
      inputUnchanged: true,
      outputDigest: sha256Stable(out),
    }
  }, context))

  results.push(await executeCase({
    id: 'S2-COMPAT-REASONING-UNKNOWN-ALL-ROLES',
    requirement: 'S2-A3 reasoning/thinking excluded from every role; unknown blocks in user/assistant/tool become visible text placeholders',
    description: 'Reasoning/thinking in user, assistant, tool and reasoning-only messages are stripped; unknown blocks in all roles become readable placeholders; downgraded tool result role becomes user',
    mode: 'pure adapter (S1 inspectAndAdapt rules) on synthetic all-role edge messages',
  }, async () => {
    const input = freezeDeep([
      {
        id: 'all-user',
        role: 'user',
        content: [
          { type: 'reasoning', text: 'user-hidden-reasoning-marker' },
          { type: 'text', text: 'user visible text' },
          { type: 'mystery-user', value: 'user-unknown-readable' },
        ],
        source: { kind: 'user' },
      },
      {
        id: 'all-assistant',
        role: 'assistant',
        content: [
          { type: 'thinking', text: 'assistant-hidden-thinking-marker' },
          { type: 'text', text: 'assistant visible text' },
          { type: 'tool-call', id: 'all_call_1', name: 'Read', arguments: '{"path":"a.txt"}' },
          { type: 'mystery-assistant', text: 'assistant-unknown-readable' },
        ],
        source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
      },
      {
        id: 'all-tool',
        role: 'tool',
        content: [
          { type: 'reasoning', text: 'tool-hidden-reasoning-marker' },
          { type: 'text', text: 'tool result visible' },
          { type: 'mystery-tool', value: 'tool-unknown-readable' },
        ],
        source: { kind: 'tool', callId: 'all_call_1' },
        toolCallId: 'all_call_1',
      },
      {
        id: 'all-reasoning-only',
        role: 'assistant',
        content: [{ type: 'reasoning', text: 'reasoning-only-hidden-marker' }],
        source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
      },
    ])
    const result = inspectAndAdapt(input, { providerKind: 'deepseek-messages', targetToolCatalog: [] })
    const stats = result.stats
    const out = result.messages
    assert.equal(stats.messagesIn, 4)
    assert.equal(stats.messagesOut, 4)
    assert.equal(stats.reasoningStripped, 4)
    assert.equal(stats.unknownBlocks, 3)
    assert.equal(stats.emptyMessagesReplaced, 1)
    assert.equal(stats.malformedMessages, 0)
    assert.equal(stats.orphanResults, 0)
    assert.deepEqual(out.map((message) => message.role), ['user', 'assistant', 'user', 'assistant'])
    const outText = JSON.stringify(out)
    for (const marker of [
      'user-hidden-reasoning-marker',
      'assistant-hidden-thinking-marker',
      'tool-hidden-reasoning-marker',
      'reasoning-only-hidden-marker',
    ]) {
      assert.equal(outText.includes(marker), false, `hidden reasoning marker must be stripped: ${marker}`)
    }
    assert.equal(outText.includes('"type":"reasoning"'), false)
    assert.equal(outText.includes('"type":"thinking"'), false)
    assert.equal(outText.includes('user visible text'), true)
    assert.equal(outText.includes('assistant visible text'), true)
    assert.equal(outText.includes('tool result visible'), true)
    assert.equal(outText.includes('user-unknown-readable'), true)
    assert.equal(outText.includes('assistant-unknown-readable'), true)
    assert.equal(outText.includes('tool-unknown-readable'), true)
    assert.equal(out[0].content.some((block) => block.text.includes('[unsupported historical content block: mystery-user]')), true)
    assert.equal(out[1].content.some((block) => block.text.includes('[unsupported historical content block: mystery-assistant]')), true)
    assert.equal(out[2].content[0].text.includes('[历史结果; status=completed; callId=all_call_1; sourceDriver=unknown]'), true)
    assert.equal(out[2].content[0].text.includes('[unsupported historical content block: mystery-tool]'), true)
    assert.equal(out[3].content[0].text, '[historical assistant message had no compatible visible content]')
    assert.equal(out[2].role, 'user')

    return {
      stats: summarizeAdaptation(result),
      outputRoleSequence: out.map((message) => message.role),
      outputBlockTypesByMessage: out.map((message) => message.content.map((block) => block.type)),
      hiddenReasoningMarkersStripped: 4,
      unknownBlocksReplaced: 3,
      reasoningOnlyMessageReplaced: true,
      toolResultDowngradedToUserText: true,
      outputDigest: sha256Stable(out),
    }
  }, context))

  results.push(await executeCase({
    id: 'S2-COMPAT-ORDER-TURN-BOUNDARY',
    requirement: 'S2-A4 semantic content, ordering and turn boundaries preserved across multi-turn mixed history',
    description: 'Complex two-turn history keeps every message position and turn boundary: turn-1 and turn-2 user/assistant texts stay at their original indices, downgraded tool results stay at their original indices in order',
    mode: 'pure adapter (S1 inspectAndAdapt rules) with index-by-index semantic mapping',
  }, async () => {
    const fixture = allS1FixtureCases().find((entry) => entry.id === 'complex').fixture
    const input = expectedProjectionFromEvents(fixture.events).messages
    const result = inspectAndAdapt(input, COMPLEX_PROFILE)
    const out = result.messages
    assert.equal(out.length, 9)
    assert.equal(out[0].content[0].text.includes(S1_PRIVATE_MARKERS.fact), true)
    assert.equal(out[0].content[0].text.includes('Claude external turn'), true)
    assert.equal(out[5].content[0].text, 'OpenCode external turn with shell and another foreign tool.')
    assert.equal(out[1].content.some((block) => block.type === 'text' && block.text === 'Claude external assistant turn.'), true)
    assert.equal(out[6].content.some((block) => block.type === 'text' && block.text === 'OpenCode external assistant turn.'), true)
    const resultCallIds = [out[2], out[3], out[4], out[7], out[8]].map((message) => message.content[0].text)
    for (const [index, callId] of [[0, 'toolu_read_1'], [1, 'toolu_bash_1'], [2, 'toolu_mcp_orphan'], [3, 'call_shell_1'], [4, 'call_mcp_1']]) {
      assert.equal(resultCallIds[index].includes(`callId=${callId}`), true, `result at position ${index} keeps callId ${callId}`)
    }
    // No cross-turn merging: message 5 remains a separate user message after the turn-1 results.
    assert.equal(out[5].role, 'user')
    assert.equal(out[4].role, 'user')
    assert.equal(JSON.stringify(out[5]).includes('toolu_read_1'), false)
    assert.equal(JSON.stringify(out[4]).includes('OpenCode external turn'), false)
    assert.equal(JSON.stringify(out).includes('"role":"tool"'), false)

    return {
      messagesIn: result.stats.messagesIn,
      messagesOut: result.stats.messagesOut,
      inputRoleSequence: input.map((message) => message.role),
      outputRoleSequence: out.map((message) => message.role),
      turn1UserIndex: 0,
      turn1AssistantIndex: 1,
      turn1ResultIndices: [2, 3, 4],
      turn2UserIndex: 5,
      turn2AssistantIndex: 6,
      turn2ResultIndices: [7, 8],
      turnBoundaryPreserved: true,
      orderPreserved: true,
      noCrossTurnMerge: true,
      outputDigest: sha256Stable(out),
    }
  }, context))

  results.push(await executeCase({
    id: 'S2-COMPAT-DETERMINISM-PURITY',
    requirement: 'S2-A4 deterministic output, immutable input, stable argument key order, target catalog sensitivity',
    description: 'Same input+profile gives deep-equal output/stats; frozen input unchanged; output is a new reference; argument key order normalized; expanding target tool catalog changes adaptation',
    mode: 'pure adapter (S1 inspectAndAdapt rules) twice on frozen inputs + catalog comparison',
  }, async () => {
    const input = freezeDeep([...mixedEdgeMessages(), ...longContentMessages()])
    const inputDigestBefore = sha256Json(input)
    const profile = freezeDeep({
      providerKind: 'deepseek-messages',
      targetToolCatalog: ['s1_marker_tool'],
      maxArgsChars: 120,
      maxResultChars: 200,
    })
    const first = inspectAndAdapt(input, profile)
    const second = inspectAndAdapt(input, profile)
    assert.deepEqual(first.messages, second.messages)
    assert.deepEqual(first.stats, second.stats)
    assert.notEqual(first.messages, second.messages)
    assert.notEqual(first.messages[0], second.messages[0])
    assert.equal(sha256Json(input), inputDigestBefore)
    assert.equal(JSON.stringify(input).includes('"type":"reasoning"'), true, 'frozen input still contains reasoning')

    const expanded = inspectAndAdapt(input, {
      providerKind: 'deepseek-messages',
      targetToolCatalog: ['s1_marker_tool', 'Read'],
      maxArgsChars: 120,
      maxResultChars: 200,
    })
    const baseReadCalls = inspectAndAdapt(mixedEdgeMessages(), { providerKind: 'deepseek-messages', targetToolCatalog: ['s1_marker_tool'] })
    const expandedReadCalls = inspectAndAdapt(mixedEdgeMessages(), { providerKind: 'deepseek-messages', targetToolCatalog: ['s1_marker_tool', 'Read'] })
    assert.equal(baseReadCalls.stats.foreignToolCalls, 1)
    assert.equal(expandedReadCalls.stats.foreignToolCalls, 0)
    assert.equal(expandedReadCalls.stats.knownToolCalls, 2)
    assert.notDeepEqual(baseReadCalls.messages, expandedReadCalls.messages)
    assert.notDeepEqual(expanded.messages, first.messages)

    // Argument key order normalization: two inputs differing only in key order
    // produce the same historical call text.
    const argsOrderA = JSON.stringify([{
      id: 'ka', role: 'assistant',
      content: [{ type: 'tool-call', id: 'k1', name: 'Read', arguments: '{"b":2,"a":1}' }],
      source: { kind: 'model', provider: 'p', model: 'm' },
    }])
    const argsOrderB = JSON.stringify([{
      id: 'kb', role: 'assistant',
      content: [{ type: 'tool-call', id: 'k1', name: 'Read', arguments: '{"a":1,"b":2}' }],
      source: { kind: 'model', provider: 'p', model: 'm' },
    }])
    const normA = inspectAndAdapt(JSON.parse(argsOrderA), { targetToolCatalog: [] })
    const normB = inspectAndAdapt(JSON.parse(argsOrderB), { targetToolCatalog: [] })
    assert.equal(normA.messages[0].content[0].text, normB.messages[0].content[0].text)

    const fast = inspectAndAdapt(freezeDeep(nativeOnlyMessages()), { targetToolCatalog: ['s1_marker_tool'] })
    assert.equal(fast.stats.adapted, false)

    return {
      deterministicOutput: true,
      deterministicStats: true,
      outputIsNewReference: true,
      frozenInputUnchanged: true,
      inputDigest: inputDigestBefore,
      outputDigest: sha256Stable(first.messages),
      statsDigest: sha256Stable(first.stats),
      baseReadTool: { foreignToolCalls: baseReadCalls.stats.foreignToolCalls, knownToolCalls: baseReadCalls.stats.knownToolCalls },
      expandedTargetCatalog: { foreignToolCalls: expandedReadCalls.stats.foreignToolCalls, knownToolCalls: expandedReadCalls.stats.knownToolCalls },
      targetCatalogChangesAdaptation: true,
      argumentKeyOrderNormalized: true,
      fastPathAdapted: false,
    }
  }, context))

  return results
}
