/**
 * S2 direct provider-wire edge cases: already-adapted edge message lists are
 * sent through the official DeepSeek adapter to the isolated loopback Messages
 * endpoint. Covers orphans, malformed/empty/reasoning-only messages, unknown
 * blocks, consecutive calls, non-JSON arguments, truncation and native fast
 * path.
 */

import assert from 'node:assert/strict'
import { createHardenedAdapter, sha256Stable } from '../request-seam-s2.mjs'
import { runDirectProviderWireProbe } from '../provider-wire.mjs'
import {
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

function summarizeChunks(chunks, replyText) {
  const blockEnd = chunks.find((chunk) => chunk?.type === 'block-end' && chunk?.block?.type === 'text')
  const finish = chunks.find((chunk) => chunk?.type === 'finish')
  return {
    chunkCount: chunks.length,
    chunkTypes: chunks.map((chunk) => chunk?.type ?? 'unknown'),
    finishKind: finish?.reason?.kind ?? null,
    replyTextReceived: blockEnd?.block?.text === replyText,
    replyTextLength: typeof blockEnd?.block?.text === 'string' ? blockEnd.block.text.length : 0,
  }
}

function wireEvidence(probe, replyText) {
  const request = probe.request
  assert.ok(request !== null && request !== undefined, 'local endpoint must receive one request')
  assert.equal(request.valid, true, `provider wire rejected: ${request.errors.join('; ')}`)
  assert.equal(request.errors.length, 0)
  const chunks = summarizeChunks(probe.chunks, replyText)
  assert.equal(chunks.finishKind, 'stop')
  assert.equal(chunks.replyTextReceived, true)
  assert.equal(probe.endpointClosed, true)
  return {
    wire: {
      valid: request.valid,
      errors: [...request.errors],
      bodyDigest: request.bodyDigest,
      model: request.summary.model,
      messageCount: request.summary.messageCount,
      roleCounts: request.summary.roleCounts,
      blockTypeCounts: request.summary.blockTypeCounts,
      toolUseCount: request.summary.toolUseCount,
      toolResultCount: request.summary.toolResultCount,
      toolNames: [...request.summary.toolNames],
      hasThinkingBlocks: request.summary.hasThinkingBlocks,
      hasUnknownBlocks: request.summary.hasUnknownBlocks,
      toolDefinitionCount: request.summary.toolDefinitionCount,
      systemFieldPresent: request.summary.systemFieldPresent,
    },
    stream: chunks,
    endpointClosed: probe.endpointClosed,
  }
}

export async function runEdgeCases(context) {
  const results = []

  results.push(await executeCase({
    id: 'S2-PROVIDER-WIRE-EDGE-MIXED',
    requirement: 'S2-A2/A3 mixed edge: foreign pair downgrade, native pair retention, reasoning exclusion, unknown block placeholder, provider accepted',
    description: 'Adapted mixed edge messages (foreign Read pair + native s1_marker_tool pair + reasoning + unknown block) are accepted by official DeepSeekAdapter and loopback wire validator',
    mode: 'hardened adapter (S1 inspectAndAdapt rules) + official DeepSeekAdapter + isolated 127.0.0.1 Messages endpoint',
  }, async () => {
    const replyText = 'S2_EDGE_MIXED_REPLY_OK'
    const messages = mixedEdgeMessages()
    const inputDigestBefore = sha256Json(messages)
    const profile = { providerKind: 'deepseek-messages', targetToolCatalog: ['s1_marker_tool'] }
    const hardened = createHardenedAdapter({ targetProfile: profile })
    assert.equal(hardened.ready, true)
    const adapted = hardened.adapt(messages)
    const stats = adapted.stats
    assert.equal(stats.adapted, true)
    assert.equal(stats.messagesIn, 5)
    assert.equal(stats.messagesOut, 5)
    assert.equal(stats.toolCalls, 2)
    assert.equal(stats.knownToolCalls, 1)
    assert.equal(stats.foreignToolCalls, 1)
    assert.equal(stats.pairedToolCalls, 2)
    assert.equal(stats.reasoningStripped, 1)
    assert.equal(stats.unknownBlocks, 1)
    assert.equal(stats.orphanCalls, 0)
    assert.equal(stats.orphanResults, 0)
    assert.equal(stats.malformedMessages, 0)
    assert.deepEqual(stats.degradedCallIds, ['edge_foreign_1'])
    assert.equal(sha256Json(messages), inputDigestBefore, 'adapter must not mutate input')

    const out = adapted.messages
    assert.equal(out.length, messages.length)
    assert.deepEqual(out.map((message) => message.role), ['user', 'assistant', 'user', 'tool', 'assistant'])
    assert.deepEqual(out[1].content.map((block) => block.type), ['text', 'text', 'tool-call', 'text'])
    assert.equal(out[3].toolCallId, 'edge_native_1')
    const adaptedText = JSON.stringify(out)
    assert.equal(adaptedText.includes(S2_PRIVATE_MARKERS.extraReasoning), false, 'reasoning must be stripped')
    assert.equal(adaptedText.includes(S2_PRIVATE_MARKERS.extraReasoning), false)
    assert.equal(adaptedText.includes(S1_PRIVATE_MARKERS.reasoning), false)
    assert.equal(adaptedText.includes(S2_PRIVATE_MARKERS.extraUnknown), true, 'unknown block readable content is visible text')
    assert.equal(adaptedText.includes('"type":"s2-widget"'), false)
    assert.equal(adaptedText.includes('"type":"reasoning"'), false)
    assert.equal(adaptedText.includes('callId=edge_foreign_1; status=historical-paired'), true)
    assert.equal(adaptedText.includes('callId=edge_foreign_1; sourceDriver=unknown'), true)

    const probe = await runDirectProviderWireProbe({ messages: out, replyText })
    const wire = wireEvidence(probe, replyText)
    assert.equal(wire.wire.toolUseCount, 1)
    assert.equal(wire.wire.toolResultCount, 1)
    assert.deepEqual(wire.wire.toolNames, ['s1_marker_tool'])
    assert.equal(wire.wire.hasThinkingBlocks, false)
    assert.equal(wire.wire.hasUnknownBlocks, false)
    assert.equal(probe.request.rawBody.includes(S2_PRIVATE_MARKERS.extraReasoning), false)
    assert.equal(probe.request.rawBody.includes('"type":"thinking"'), false)
    assert.equal(probe.request.rawBody.includes(S2_PRIVATE_MARKERS.extraUnknown), true)
    assert.equal(probe.request.rawBody.includes('edge_native_1'), true)

    return {
      adapter: {
        ready: true,
        adapted: stats.adapted,
        messagesIn: stats.messagesIn,
        messagesOut: stats.messagesOut,
        toolCalls: stats.toolCalls,
        knownToolCalls: stats.knownToolCalls,
        foreignToolCalls: stats.foreignToolCalls,
        pairedToolCalls: stats.pairedToolCalls,
        reasoningStripped: stats.reasoningStripped,
        unknownBlocks: stats.unknownBlocks,
        degradedCallIds: [...stats.degradedCallIds],
        outputRoles: out.map((message) => message.role),
        outputBlockTypesByMessage: out.map((message) => message.content.map((block) => block.type)),
        inputUnchanged: true,
        inputDigest: inputDigestBefore,
        adaptedDigest: sha256Stable(out),
        reasoningAbsent: true,
        unknownVisibleAsText: true,
      },
      ...wire,
    }
  }, context))

  results.push(await executeCase({
    id: 'S2-PROVIDER-WIRE-EDGE-ORPHAN-MALFORMED',
    requirement: 'S2-A2/A3 orphans, consecutive calls, non-JSON args, malformed/empty/reasoning-only messages preserved and provider accepted',
    description: 'Edge message list with orphan call/result, consecutive calls, non-JSON/array args, malformed message, empty message and reasoning-only message adapts to provider-valid text and completes wire request',
    mode: 'hardened adapter (S1 inspectAndAdapt rules) + official DeepSeekAdapter + isolated 127.0.0.1 Messages endpoint',
  }, async () => {
    const replyText = 'S2_EDGE_ORPHAN_REPLY_OK'
    const messages = freezeDeep(orphanMalformedMessages())
    const inputDigestBefore = sha256Json(messages)
    const profile = { providerKind: 'deepseek-messages', targetToolCatalog: ['s1_marker_tool'] }
    const hardened = createHardenedAdapter({ targetProfile: profile })
    const adapted = hardened.adapt(messages)
    const stats = adapted.stats
    assert.equal(stats.adapted, true)
    assert.equal(stats.messagesIn, 10)
    assert.equal(stats.messagesOut, 10)
    assert.equal(stats.toolCalls, 3)
    assert.equal(stats.knownToolCalls, 0)
    assert.equal(stats.foreignToolCalls, 3)
    assert.equal(stats.pairedToolCalls, 2)
    assert.equal(stats.orphanCalls, 1)
    assert.equal(stats.orphanResults, 1)
    assert.equal(stats.consecutiveToolCalls, 1)
    assert.equal(stats.reasoningStripped, 1)
    assert.equal(stats.normalizedArgs, 1)
    assert.equal(stats.emptyMessagesReplaced, 2)
    assert.equal(stats.malformedMessages, 1)
    assert.deepEqual(stats.degradedCallIds, ['orphan_call_1', 'consec_1', 'consec_2'])
    assert.equal(sha256Json(messages), inputDigestBefore, 'frozen input must stay unchanged')

    const out = adapted.messages
    assert.equal(out.length, 10)
    assert.deepEqual(out.map((message) => message.role), [
      'user', 'assistant', 'user', 'assistant', 'assistant', 'user', 'user', 'assistant', 'user', 'assistant',
    ])
    assert.equal(out.some((message) => message.role === 'tool'), false)
    const outText = JSON.stringify(out)
    assert.equal(outText.includes('"type":"tool-call"'), false)
    assert.equal(outText.includes('"type":"reasoning"'), false)
    assert.equal(out[2].content[0].text.includes('[历史结果; status=unknown; callId=missing_call_1; sourceDriver=unknown]'), true)
    assert.equal(out[3].content[0].text, '[historical assistant message had no compatible visible content]')
    assert.equal(out[4].content.some((block) => block.type === 'text' && block.text.includes('callId=consec_1; status=historical-paired')), true)
    assert.equal(out[4].content.some((block) => block.type === 'text' && block.text.includes('callId=consec_2; status=historical-paired')), true)
    assert.equal(out[4].content.some((block) => block.type === 'text' && block.text.includes('Read("not-json{")')), true)
    assert.equal(out[4].content.some((block) => block.type === 'text' && block.text.includes('mcp__docs__search(["array-not-object"])')), true)
    assert.equal(out[5].content[0].text.includes('[历史结果; status=completed; callId=consec_1;'), true)
    assert.equal(out[6].content[0].text.includes('[历史结果; status=error; callId=consec_2;'), true)
    assert.equal(out[7].content[0].text.includes('[malformed historical message at index 7; preserved as text placeholder]'), true)
    assert.equal(out[8].content[0].text.includes('[historical user message had no compatible visible content]'), true)
    assert.equal(outText.includes('only hidden reasoning remains here'), false)

    const probe = await runDirectProviderWireProbe({ messages: out, replyText })
    const wire = wireEvidence(probe, replyText)
    assert.equal(wire.wire.toolUseCount, 0)
    assert.equal(wire.wire.toolResultCount, 0)
    assert.equal(wire.wire.hasThinkingBlocks, false)
    assert.equal(wire.wire.hasUnknownBlocks, false)
    assert.equal(probe.request.rawBody.includes('only hidden reasoning remains here'), false)
    assert.equal(probe.request.rawBody.includes('malformed historical message at index 7'), true)
    assert.equal(probe.request.rawBody.includes('callId=missing_call_1'), true)

    return {
      adapter: {
        adapted: true,
        messagesIn: stats.messagesIn,
        messagesOut: stats.messagesOut,
        toolCalls: stats.toolCalls,
        foreignToolCalls: stats.foreignToolCalls,
        pairedToolCalls: stats.pairedToolCalls,
        orphanCalls: stats.orphanCalls,
        orphanResults: stats.orphanResults,
        consecutiveToolCalls: stats.consecutiveToolCalls,
        reasoningStripped: stats.reasoningStripped,
        normalizedArgs: stats.normalizedArgs,
        emptyMessagesReplaced: stats.emptyMessagesReplaced,
        malformedMessages: stats.malformedMessages,
        degradedCallIds: [...stats.degradedCallIds],
        outputRoles: out.map((message) => message.role),
        outputBlockTypesByMessage: out.map((message) => message.content.map((block) => block.type)),
        noToolRoleRemains: true,
        noToolCallBlocksRemain: true,
        inputUnchanged: true,
        inputDigest: inputDigestBefore,
        adaptedDigest: sha256Stable(out),
      },
      ...wire,
    }
  }, context))

  results.push(await executeCase({
    id: 'S2-PROVIDER-WIRE-EDGE-LONG-TRUNCATION',
    requirement: 'S2-A2/A4 long args/results truncated deterministically and provider accepted',
    description: 'Long foreign tool arguments/result are truncated with visible markers, output is deterministic and accepted by the official adapter/wire validator',
    mode: 'hardened adapter with truncation limits + official DeepSeekAdapter + isolated 127.0.0.1 Messages endpoint',
  }, async () => {
    const replyText = 'S2_EDGE_LONG_REPLY_OK'
    const messages = longContentMessages()
    const inputDigestBefore = sha256Json(messages)
    const profile = {
      providerKind: 'deepseek-messages',
      targetToolCatalog: ['s1_marker_tool'],
      maxArgsChars: 80,
      maxResultChars: 120,
      maxBlockChars: 60,
    }
    const hardened = createHardenedAdapter({ targetProfile: profile })
    const first = hardened.adapt(messages)
    const second = hardened.adapt(messages)
    assert.deepEqual(first.messages, second.messages, 'same input/profile must be deterministic')
    assert.deepEqual(first.stats, second.stats)
    assert.equal(first.stats.truncatedArgs, 1)
    assert.equal(first.stats.truncatedResults, 1)
    assert.equal(first.stats.messagesIn, 4)
    assert.equal(first.stats.messagesOut, 4)
    assert.equal(sha256Json(messages), inputDigestBefore, 'input unchanged')
    const outText = JSON.stringify(first.messages)
    assert.equal(outText.includes('[truncated args; originalChars='), true)
    assert.equal(outText.includes('[truncated result; originalChars='), true)
    assert.equal(outText.includes('_RESULT_TAIL'), false, 'tail beyond deterministic truncation is cut')

    const probe = await runDirectProviderWireProbe({ messages: first.messages, replyText })
    const wire = wireEvidence(probe, replyText)
    assert.equal(wire.wire.toolUseCount, 0)
    assert.equal(wire.wire.toolResultCount, 0)
    assert.equal(probe.request.rawBody.includes('[truncated args; originalChars='), true)
    assert.equal(probe.request.rawBody.includes('[truncated result; originalChars='), true)

    return {
      adapter: {
        deterministic: true,
        adapted: first.stats.adapted,
        messagesIn: first.stats.messagesIn,
        messagesOut: first.stats.messagesOut,
        truncatedArgs: first.stats.truncatedArgs,
        truncatedResults: first.stats.truncatedResults,
        normalizedArgs: first.stats.normalizedArgs,
        inputUnchanged: true,
        outputDigest: sha256Stable(first.messages),
        statsDigest: sha256Stable(first.stats),
        truncationMarkersVisible: true,
      },
      ...wire,
    }
  }, context))

  results.push(await executeCase({
    id: 'S2-PROVIDER-WIRE-EDGE-NATIVE-FASTPATH',
    requirement: 'S2-A2/A4 known paired target tool fast path preserved and provider accepted as native tool_use/tool_result',
    description: 'Native-only known paired target tool messages pass through the adapter unchanged (fast path, deep-equal clone) and complete a provider wire request with paired native tool blocks',
    mode: 'hardened adapter fast path + official DeepSeekAdapter + isolated 127.0.0.1 Messages endpoint',
  }, async () => {
    const replyText = 'S2_EDGE_NATIVE_REPLY_OK'
    const messages = freezeDeep(nativeOnlyMessages())
    const inputDigestBefore = sha256Json(messages)
    const profile = { providerKind: 'deepseek-messages', targetToolCatalog: ['s1_marker_tool'] }
    const hardened = createHardenedAdapter({ targetProfile: profile })
    const adapted = hardened.adapt(messages)
    assert.equal(adapted.stats.adapted, false)
    assert.equal(adapted.stats.messagesIn, 4)
    assert.equal(adapted.stats.messagesOut, 4)
    assert.equal(adapted.stats.knownToolCalls, 1)
    assert.equal(adapted.stats.pairedToolCalls, 1)
    assert.deepEqual(adapted.messages, messages)
    assert.notEqual(adapted.messages, messages, 'fast path must return a new view, not the input reference')
    assert.notEqual(adapted.messages[1], messages[1])
    assert.equal(sha256Json(messages), inputDigestBefore)

    const probe = await runDirectProviderWireProbe({ messages: adapted.messages, replyText })
    const wire = wireEvidence(probe, replyText)
    assert.equal(wire.wire.toolUseCount, 1)
    assert.equal(wire.wire.toolResultCount, 1)
    assert.deepEqual(wire.wire.toolNames, ['s1_marker_tool'])
    assert.equal(probe.request.rawBody.includes('"type":"tool_use"'), true)
    assert.equal(probe.request.rawBody.includes('"type":"tool_result"'), true)
    assert.equal(probe.request.rawBody.includes('"name":"s1_marker_tool"'), true)

    return {
      adapter: {
        adapted: false,
        fastPath: true,
        messagesIn: adapted.stats.messagesIn,
        messagesOut: adapted.stats.messagesOut,
        knownToolCalls: adapted.stats.knownToolCalls,
        pairedToolCalls: adapted.stats.pairedToolCalls,
        outputDeepEqualsInput: true,
        outputIsNewReference: true,
        inputUnchanged: true,
        inputDigest: inputDigestBefore,
        adaptedDigest: sha256Stable(adapted.messages),
      },
      ...wire,
    }
  }, context))

  return results
}
