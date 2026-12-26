/**
 * S1 Historical Message Compatibility Adapter prototype cases (RFC §7.3/§7.4).
 */

import assert from 'node:assert/strict'
import { inspectAndAdapt, summarizeAdaptation } from '../compat-adapter-spike.mjs'
import { expectedProjectionFromEvents, allS1FixtureCases, S1_PRIVATE_MARKERS } from './fixtures.mjs'
import { clone, executeCase, sha256Json } from './case-utils.mjs'

function userMessage(id, content) {
  return {
    id,
    role: 'user',
    content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
    source: { kind: 'user' },
  }
}

function assistantMessage(id, content) {
  return {
    id,
    role: 'assistant',
    content,
    source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
  }
}

function toolMessage(id, callId, text, isError = false) {
  return {
    id,
    role: 'tool',
    content: [{ type: 'text', text }],
    source: { kind: 'tool', callId },
    toolCallId: callId,
    ...(isError ? { isError: true } : {}),
  }
}

function toolCall(id, name, args) {
  return { type: 'tool-call', id, name, arguments: args }
}

function flattenText(messages) {
  return messages.flatMap((message) => message.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value)) deepFreeze(child)
  return value
}

function complexProfile() {
  return {
    providerKind: 'native-mock',
    targetToolCatalog: ['s1_marker_tool'],
    sourceDriverByToolCall: {
      toolu_read_1: 'claude',
      toolu_bash_1: 'claude',
      toolu_mcp_orphan: 'claude',
      call_shell_1: 'opencode',
      call_mcp_1: 'opencode',
    },
    maxArgsChars: 2000,
    maxResultChars: 8000,
  }
}

export async function runCompatCases(context) {
  const results = []

  results.push(await executeCase({
    id: 'S1-COMPAT-FAST-PATH',
    requirement: 'S1-A3 / RFC §7.3 fast path (known paired tools + supported blocks)',
    description: 'Known target tool pair with supported blocks returns deep-equal messages, adapted:false, no mutation',
    mode: 'pure inspectAndAdapt prototype',
  }, async () => {
    const input = [
      userMessage('u1', 'Known tool pair prompt'),
      assistantMessage('a1', [
        { type: 'text', text: 'Calling known tool.' },
        toolCall('call_known_1', 's1_marker_tool', '{"b":2,"a":1}'),
      ]),
      toolMessage('r1', 'call_known_1', 'known result text'),
      assistantMessage('a2', [{ type: 'text', text: 'Done.' }]),
    ]
    const before = clone(input)
    const result = inspectAndAdapt(input, {
      providerKind: 'native-mock',
      targetToolCatalog: ['s1_marker_tool'],
      supportedBlockTypes: ['text'],
    })
    assert.equal(result.stats.adapted, false)
    assert.deepEqual(result.messages, input)
    assert.equal(result.messages === input, false)
    assert.deepEqual(input, before)
    assert.equal(result.stats.toolCalls, 1)
    assert.equal(result.stats.knownToolCalls, 1)
    assert.equal(result.stats.pairedToolCalls, 1)
    assert.equal(result.stats.reasoningStripped, 0)
    assert.equal(result.stats.foreignToolCalls, 0)
    return {
      adapted: result.stats.adapted,
      outputDeepEqualsInput: true,
      stats: summarizeAdaptation(result),
      inputUnchanged: true,
    }
  }, context))

  results.push(await executeCase({
    id: 'S1-COMPAT-FOREIGN-TOOL-PAIRS',
    requirement: 'S1-A3 / RFC §7.3 paired foreign tool calls/results -> historical text blocks',
    description: 'Claude Read/Bash/MCP and OpenCode shell tools paired with results become source-attributed historical text blocks; roles/order/count preserved',
    mode: 'pure inspectAndAdapt prototype',
  }, async () => {
    const input = [
      userMessage('u1', `Claude external tool prompt ${S1_PRIVATE_MARKERS.fact}`),
      assistantMessage('a1', [
        { type: 'text', text: 'Claude using Read.' },
        toolCall('toolu_read_1', 'Read', '{"path":"README.md"}'),
      ]),
      toolMessage('r1', 'toolu_read_1', 'Read result synthetic text'),
      assistantMessage('a2', [
        toolCall('toolu_bash_1', 'Bash', '{"command":"echo hi"}'),
        toolCall('toolu_mcp_1', 'mcp__docs__search', '{"query":"fixture"}'),
      ]),
      toolMessage('r2', 'toolu_bash_1', 'Bash result synthetic'),
      toolMessage('r3', 'toolu_mcp_1', 'MCP result synthetic'),
      assistantMessage('a3', [
        toolCall('call_shell_1', 'shell', '{"cmd":"echo opencode"}'),
      ]),
      toolMessage('r4', 'call_shell_1', 'OpenCode shell failed', true),
      assistantMessage('a4', [{ type: 'text', text: 'OpenCode final answer.' }]),
    ]
    const before = clone(input)
    const result = inspectAndAdapt(input, {
      providerKind: 'native-mock',
      targetToolCatalog: ['s1_marker_tool'],
      sourceDriverByToolCall: {
        toolu_read_1: 'claude',
        toolu_bash_1: 'claude',
        toolu_mcp_1: 'claude',
        call_shell_1: 'opencode',
      },
    })
    assert.equal(result.stats.adapted, true)
    assert.equal(result.messages.length, input.length)
    assert.equal(result.stats.messagesIn, input.length)
    assert.equal(result.stats.messagesOut, input.length)
    assert.equal(result.stats.foreignToolCalls, 4)
    assert.equal(result.stats.pairedToolCalls, 4)
    assert.equal(result.stats.orphanCalls, 0)
    assert.equal(result.stats.orphanResults, 0)
    assert.deepEqual(result.stats.degradedCallIds, ['toolu_read_1', 'toolu_bash_1', 'toolu_mcp_1', 'call_shell_1'])
    // Original assistant roles/order stay; downgraded tool results become
    // provider-valid user text messages at the same positions (never dropped).
    assert.deepEqual(
      result.messages.map((message) => message.role),
      ['user', 'assistant', 'user', 'assistant', 'user', 'user', 'assistant', 'user', 'assistant'],
    )
    assert.equal(result.messages.filter((message) => message.role === 'assistant').length, input.filter((message) => message.role === 'assistant').length)
    const text = flattenText(result.messages)
    assert.equal(text.includes('[历史工具调用（由 claude 执行）'), true)
    assert.equal(text.includes('[历史工具调用（由 opencode 执行）'), true)
    assert.equal(text.includes('Read({"path":"README.md"})'), true)
    assert.equal(text.includes('Bash({"command":"echo hi"})'), true)
    assert.equal(text.includes('mcp__docs__search({"query":"fixture"})'), true)
    assert.equal(text.includes('[历史结果; status=completed; callId=toolu_read_1; sourceDriver=claude]'), true)
    assert.equal(text.includes('Read result synthetic text'), true)
    assert.equal(text.includes('[历史结果; status=completed; callId=toolu_bash_1; sourceDriver=claude]'), true)
    assert.equal(text.includes('[历史结果; status=completed; callId=toolu_mcp_1; sourceDriver=claude]'), true)
    assert.equal(text.includes('[历史结果; status=error; callId=call_shell_1; sourceDriver=opencode]'), true)
    assert.equal(text.includes('OpenCode shell failed'), true)
    // No foreign native tool-call blocks or role=tool messages remain.
    const blockTypes = result.messages.flatMap((message) => message.content.map((block) => block.type))
    assert.equal(blockTypes.includes('tool-call'), false)
    assert.equal(blockTypes.includes('reasoning'), false)
    assert.equal(result.messages.some((message) => message.role === 'tool'), false)
    assert.deepEqual(input, before)
    return {
      stats: summarizeAdaptation(result),
      messageCountPreserved: true,
      assistantRoleCountPreserved: true,
      rolesInOrder: result.messages.map((message) => message.role),
      sourceDriversPresent: { claude: true, opencode: true },
      statusesPresent: { completed: true, error: true },
      argsAndResultsRetained: true,
      nativeForeignToolBlocksRemaining: 0,
      inputUnchanged: true,
      outputDigest: sha256Json(result.messages),
    }
  }, context))

  results.push(await executeCase({
    id: 'S1-COMPAT-NORMALIZATION-UNKNOWN-REASONING',
    requirement: 'S1-A3 / RFC §7.3/§7.4 arg normalization, truncation, unknown blocks, reasoning removal',
    description: 'Non-JSON args normalized, long args/results truncated deterministically, unknown blocks preserved as text, reasoning/thinking removed, reasoning-only turn preserved',
    mode: 'pure inspectAndAdapt prototype',
  }, async () => {
    const longArgs = JSON.stringify({ command: 'x'.repeat(400) })
    const longResult = `long result ${'y'.repeat(400)}`
    const input = [
      userMessage('u1', [
        { type: 'text', text: 'Prompt with unknown block' },
        { type: 's1-widget', text: 'visible unknown widget text' },
      ]),
      assistantMessage('a1', [
        { type: 'reasoning', text: `hidden reasoning ${S1_PRIVATE_MARKERS.reasoning}` },
        { type: 'thinking', text: `hidden thinking ${S1_PRIVATE_MARKERS.reasoning}` },
        { type: 'text', text: 'Visible assistant text' },
        toolCall('call_bad_args', 'legacy_tool', 'not-json raw args'),
        toolCall('call_long_args', 'long_tool', longArgs),
        { type: 'foreign-card', value: 'visible foreign card text' },
      ]),
      toolMessage('r1', 'call_bad_args', 'bad args result'),
      toolMessage('r2', 'call_long_args', longResult),
      assistantMessage('a_reasoning_only', [
        { type: 'reasoning', text: `reasoning only ${S1_PRIVATE_MARKERS.reasoning}` },
      ]),
    ]
    const before = clone(input)
    const profile = {
      providerKind: 'native-mock',
      targetToolCatalog: [],
      sourceDriverByToolCall: { call_bad_args: 'claude' },
      maxArgsChars: 90,
      maxResultChars: 120,
    }
    const result = inspectAndAdapt(input, profile)
    const rendered = JSON.stringify(result.messages)
    const text = flattenText(result.messages)
    assert.equal(result.messages.length, input.length)
    assert.equal(result.stats.reasoningStripped, 3)
    assert.equal(rendered.includes(S1_PRIVATE_MARKERS.reasoning), false, 'hidden reasoning must never appear in adapted output')
    assert.deepEqual(result.messages.flatMap((message) => message.content.map((block) => block.type)).filter((type) => type === 'reasoning' || type === 'thinking'), [])
    assert.equal(result.stats.unknownBlocks, 2)
    assert.equal(text.includes('[unsupported historical content block: s1-widget]'), true)
    assert.equal(text.includes('visible unknown widget text'), true)
    assert.equal(text.includes('[unsupported historical content block: foreign-card]'), true)
    assert.equal(text.includes('visible foreign card text'), true)
    assert.equal(result.stats.normalizedArgs >= 1, true)
    assert.equal(text.includes('not-json raw args'), true)
    assert.equal(text.includes(JSON.stringify('not-json raw args')), true)
    assert.equal(result.stats.truncatedArgs, 1)
    assert.equal(text.includes('[truncated args; originalChars='), true)
    assert.equal(result.stats.truncatedResults, 1)
    assert.equal(text.includes('[truncated result; originalChars='), true)
    assert.equal(result.stats.emptyMessagesReplaced, 1)
    const reasoningOnlyOutput = result.messages[4]
    assert.equal(reasoningOnlyOutput.role, 'assistant')
    assert.equal(reasoningOnlyOutput.content.some((block) => block.type === 'text' && block.text.includes('no compatible visible content')), true)
    assert.equal(text.includes('由 unknown 执行'), true)
    assert.deepEqual(input, before)
    return {
      stats: summarizeAdaptation(result),
      reasoningNeverInOutput: true,
      unknownBlocksConverted: 2,
      readableUnknownTextPreserved: true,
      nonJsonArgsNormalized: true,
      longArgsTruncated: true,
      longResultTruncated: true,
      reasoningOnlyMessagePreserved: true,
      inputUnchanged: true,
      outputDigest: sha256Json(result.messages),
    }
  }, context))

  results.push(await executeCase({
    id: 'S1-COMPAT-ORPHANS-EDGE',
    requirement: 'S1-A3 / RFC §7.3-7.4 orphan calls/results, consecutive calls, malformed projection',
    description: 'Orphan call/result, consecutive tool calls, malformed message and empty content produce unknown/text placeholders with stats and never drop a message',
    mode: 'pure inspectAndAdapt prototype',
  }, async () => {
    const input = [
      userMessage('u1', 'Edge-case prompt'),
      assistantMessage('a_consecutive', [
        toolCall('call_pair_a', 'shell', '{"cmd":"a"}'),
        toolCall('call_pair_b', 'Read', '{"path":"b"}'),
      ]),
      toolMessage('r_a', 'call_pair_a', 'pair a result'),
      toolMessage('r_b', 'call_pair_b', 'pair b result'),
      assistantMessage('a_orphan_call', [
        toolCall('call_orphan_call', 'mcp__docs__search', '{"query":"no result"}'),
      ]),
      toolMessage('r_orphan', 'call_orphan_result', 'orphan result text'),
      { id: 'malformed', role: 'user', content: 'not-an-array' },
      assistantMessage('a_empty', []),
      userMessage('u_reasoning_only', [{ type: 'reasoning', text: 'only hidden reasoning' }]),
    ]
    const before = clone(input)
    const result = inspectAndAdapt(input, {
      providerKind: 'native-mock',
      targetToolCatalog: [],
      sourceDriverByToolCall: { call_pair_a: 'opencode', call_pair_b: 'claude' },
    })
    assert.equal(result.messages.length, input.length)
    assert.equal(result.stats.messagesOut, input.length)
    assert.equal(result.stats.orphanCalls, 1)
    assert.equal(result.stats.orphanResults, 1)
    assert.equal(result.stats.consecutiveToolCalls, 1)
    assert.equal(result.stats.malformedMessages, 1)
    assert.equal(result.stats.emptyMessagesReplaced, 2)
    const text = flattenText(result.messages)
    assert.equal(text.includes('[历史工具调用（由 opencode 执行）; callId=call_pair_a; status=historical-paired]'), true)
    assert.equal(text.includes('[历史工具调用（由 claude 执行）; callId=call_pair_b; status=historical-paired]'), true)
    assert.equal(text.includes('[历史结果; status=completed; callId=call_pair_a; sourceDriver=opencode]'), true)
    assert.equal(text.includes('[历史结果; status=completed; callId=call_pair_b; sourceDriver=claude]'), true)
    assert.equal(text.includes('[历史工具调用（由 unknown 执行）; callId=call_orphan_call; status=unknown]'), true)
    assert.equal(text.includes('[历史结果; status=unknown; callId=call_orphan_result; sourceDriver=unknown]'), true)
    assert.equal(text.includes('orphan result text'), true)
    assert.equal(text.includes('malformed historical message at index 6'), true)
    assert.equal(text.includes('no compatible visible content'), true)
    assert.equal(result.messages[1].role, 'assistant')
    assert.equal(result.messages[2].role, 'user')
    assert.equal(result.messages[3].role, 'user')
    assert.equal(result.messages[4].role, 'assistant')
    assert.equal(result.messages[5].role, 'user')
    assert.equal(result.messages[6].role, 'user')
    assert.equal(result.messages[7].role, 'assistant')
    assert.equal(result.messages[8].role, 'user')
    assert.equal(result.messages.every((message) => Array.isArray(message.content) && message.content.length > 0), true)
    assert.deepEqual(input, before)
    return {
      stats: summarizeAdaptation(result),
      allMessagesPreserved: true,
      orphanCallPlaceholderUnknown: true,
      orphanResultPlaceholderUnknown: true,
      consecutiveToolCallsPreserved: true,
      malformedMessagePlaceholder: true,
      emptyContentPlaceholder: true,
      noPairSplit: true,
      inputUnchanged: true,
      outputDigest: sha256Json(result.messages),
    }
  }, context))

  results.push(await executeCase({
    id: 'S1-COMPAT-DETERMINISM-PURITY',
    requirement: 'S1-A3 / task 3.6-3.7 determinism, target catalog difference, no in-place mutation, no I/O',
    description: 'Same complex input/profile twice gives deep-equal output/stats; different target catalog changes view; frozen input untouched and pure function has no I/O side effects',
    mode: 'pure inspectAndAdapt prototype on complex fixture projection',
  }, async () => {
    const fixtureCase = allS1FixtureCases().find((entry) => entry.id === 'complex')
    const input = expectedProjectionFromEvents(fixtureCase.fixture.events).messages
    const before = clone(input)
    deepFreeze(input)
    const profile = complexProfile()
    const first = inspectAndAdapt(input, profile)
    const second = inspectAndAdapt(input, profile)
    assert.deepEqual(first.messages, second.messages)
    assert.deepEqual(first.stats, second.stats)
    assert.deepEqual(input, before)
    assert.equal(first.stats.adapted, true)
    assert.equal(first.stats.messagesOut, input.length)
    assert.equal(first.stats.reasoningStripped >= 1, true)
    assert.equal(first.stats.unknownBlocks >= 2, true)
    assert.equal(first.stats.foreignToolCalls >= 5, true)
    assert.equal(JSON.stringify(first.messages).includes(S1_PRIVATE_MARKERS.reasoning), false)

    // Same history, larger target tool catalog: foreign Claude/OpenCode tools
    // stay native while reasoning/unknown blocks still trigger adaptation.
    const widerProfile = {
      ...profile,
      targetToolCatalog: ['s1_marker_tool', 'Read', 'Bash', 'mcp__docs__search', 'shell', 'mcp__dsh__lookup'],
    }
    const wider = inspectAndAdapt(input, widerProfile)
    assert.equal(wider.stats.adapted, true)
    assert.equal(wider.stats.foreignToolCalls, 0)
    assert.equal(JSON.stringify(wider.messages) !== JSON.stringify(first.messages), true)
    assert.equal(JSON.stringify(wider.stats) !== JSON.stringify(first.stats), true)
    assert.equal(JSON.stringify(wider.messages).includes(S1_PRIVATE_MARKERS.reasoning), false)

    // Key-order normalization is deterministic for text arguments.
    const argsA = inspectAndAdapt([
      assistantMessage('a', [toolCall('c1', 'legacy', '{"b":2,"a":1}')]),
    ], { targetToolCatalog: [], maxArgsChars: 500 })
    const argsB = inspectAndAdapt([
      assistantMessage('a', [toolCall('c1', 'legacy', '{"a":1,"b":2}')]),
    ], { targetToolCatalog: [], maxArgsChars: 500 })
    assert.equal(flattenText(argsA.messages), flattenText(argsB.messages))

    return {
      deterministicSameInput: true,
      frozenInputUnchanged: true,
      stats: summarizeAdaptation(first),
      widerCatalogStats: summarizeAdaptation(wider),
      targetCatalogChangesOutput: true,
      targetCatalogChangesStats: true,
      reasonKeyOrderNormalized: true,
      outputDigest: sha256Json(first.messages),
      widerOutputDigest: sha256Json(wider.messages),
    }
  }, context))

  return results
}
