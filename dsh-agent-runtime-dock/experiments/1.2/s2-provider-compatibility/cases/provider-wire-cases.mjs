/**
 * S2 provider-wire cases: real DSH host restore + hardened per-session
 * llm/stream seam + official DeepSeek adapter + isolated loopback Messages
 * endpoint. Verifies provider legality, tool downgrade/native pair behavior,
 * call-config parity and history non-pollution end-to-end.
 */

import assert from 'node:assert/strict'
import { createOfficialProviderHost, S2_DEFAULT_MODEL, S2_DEFAULT_PROVIDER } from '../provider-wire.mjs'
import {
  createRequestSeamS2,
  requestConfigSnapshot,
  sha256Stable,
} from '../request-seam-s2.mjs'
import { assertLogAppendOnly } from '../../shared/harness/assertions.mjs'
import {
  allS2HostProviderCases,
  expectedProjectionFromEvents,
  S1_PRIVATE_MARKERS,
} from './fixtures.mjs'
import { clone, executeCase, sha256Json, sha256Text } from './case-utils.mjs'

function replyFor(id) {
  return `S2_WIRE_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_REPLY_OK`
}

function latestSelectedModel(fixture) {
  const selections = fixture.events.filter((event) => event.type === 'model/selection')
  const latest = selections.at(-1)?.data
  return typeof latest?.model === 'string' && latest.model.length > 0 ? latest.model : S2_DEFAULT_MODEL
}

function runHostWireCase(context, entry) {
  const replyText = replyFor(entry.id)
  const selectedModel = latestSelectedModel(entry.fixture)
  return executeCase({
    id: `S2-PROVIDER-WIRE-${entry.id.toUpperCase()}`,
    requirement: 'S2-A1/A2/A3/A4/A5/A6 provider legality, tool pairing/downgrade, reasoning/unknown handling, config parity, history isolation',
    description: `${entry.label}: real DSH host restore + hardened seam + official DeepSeekAdapter + loopback Messages endpoint; wire-valid continuation with unchanged durable history`,
    mode: 'real DSH host + production Native Driver + hardened llm/stream seam + official DeepSeekAdapter + isolated 127.0.0.1 Messages endpoint',
  }, async () => {
    const env = await createOfficialProviderHost({ replyText, model: selectedModel, expectedModel: selectedModel })
    let seam
    let handle
    let evidence
    try {
      const fixture = entry.fixture
      const expected = expectedProjectionFromEvents(fixture.events)
      const seeded = await env.host.seedFixture(fixture)
      assert.equal(seeded.eventsMatchSeed, true, 'fixture seed must persist exactly')
      const beforeEvents = await env.host.readPersistedEvents(fixture.sessionId)
      const beforePrefixDigest = sha256Json(beforeEvents)
      const profile = {
        providerKind: 'deepseek-messages',
        targetToolCatalog: ['s1_marker_tool'],
        sourceDriverByToolCall: entry.sourceDriverByCallId,
        maxArgsChars: 2000,
        maxResultChars: 8000,
      }
      seam = createRequestSeamS2(env.host, { sessionId: fixture.sessionId, targetProfile: profile })
      assert.equal(seam.ready, true, `seam must initialize: ${JSON.stringify(seam.state.initError)}`)
      assert.equal(seam.state.errors.length, 0)
      const { setup, info } = env.host.makePresetSetup()
      handle = await env.host.restore(fixture.sessionId, {
        setup,
        agentOptions: { provider: S2_DEFAULT_PROVIDER, model: selectedModel },
      })
      assert.equal(handle.agent.status, 'idle')
      const derivedBeforeTurn = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedBeforeTurn, expected.messages, 'restored durable history must match fixture projection')

      handle.agent.followup(env.host.userMessage(`S2 provider wire continuation prompt (${entry.id}).`))
      await handle.agent.whenIdle()
      assert.equal(env.host.state.agentErrors.length, 0, `agent errors: ${JSON.stringify(env.host.state.agentErrors)}`)
      assert.equal(seam.state.errors.length, 0)
      assert.equal(seam.state.adaptations.length, 1, 'exactly one adaptation per loop request')
      assert.equal(seam.state.observations.length, 2, 'one outer loop request + one unmarked re-dispatch')
      assert.equal(env.endpoint.state.requests.length, 1)
      const endpointReq = env.endpoint.state.requests[0]
      assert.equal(endpointReq.valid, true, `provider wire rejected: ${endpointReq.errors.join('; ')}`)
      assert.equal(endpointReq.errors.length, 0)
      const wire = endpointReq.summary
      assert.equal(wire.model, selectedModel)
      assert.equal(wire.stream, true)
      assert.equal(wire.hasThinkingBlocks, false, 'wire must not contain thinking blocks')
      assert.equal(wire.hasUnknownBlocks, false, 'wire must not contain unknown blocks')
      assert.equal(wire.toolUseCount, wire.toolResultCount, 'wire tool_use/tool_result pairing must balance')
      assert.equal(endpointReq.headers.sessionId, fixture.sessionId)
      assert.equal(endpointReq.headers.hasApiKeyHeader, true, 'local synthetic key header is present but never logged')

      const adaptation = seam.state.adaptations[0]
      const outer = adaptation.outerRequest
      const adapted = adaptation.adaptedRequest
      assert.equal(adaptation.outerIsAgentLoopRequest, true)
      assert.equal(adaptation.innerIsAgentLoopRequest, false)
      assert.equal(adaptation.outerFrozen, true)
      assert.equal(adaptation.innerFrozen, true)
      assert.equal(adaptation.outerMessageCount, adaptation.adaptedMessageCount)
      assert.notEqual(outer, adapted)
      assert.notEqual(outer.messages, adapted.messages)

      // Call-config parity: only messages differ.
      const outerConfig = requestConfigSnapshot(outer)
      const innerConfig = requestConfigSnapshot(adapted)
      const outerConfigDigest = sha256Stable(outerConfig)
      const innerConfigDigest = sha256Stable(innerConfig)
      assert.equal(outerConfigDigest, innerConfigDigest, 'non-message call config must be identical')
      assert.equal(outerConfigDigest, adaptation.configDigest)
      assert.equal(outer.provider, adapted.provider)
      assert.equal(outer.model, adapted.model)
      assert.equal(String(outer.sessionId), String(adapted.sessionId))
      assert.equal(outer.system, adapted.system)
      assert.deepEqual(outer.tools, adapted.tools)
      assert.equal(sha256Stable(outer.messages), adaptation.originalDigest, 'outer frozen messages must remain unchanged')
      assert.equal(sha256Stable(adapted.messages), adaptation.adaptedDigest, 'provider must receive the adapted view digest')
      assert.equal(wire.model, outer.model)
      assert.equal(endpointReq.headers.sessionId, String(outer.sessionId))
      assert.equal(wire.toolDefinitionCount, Array.isArray(outer.tools) ? outer.tools.length : 0)
      assert.equal(Array.isArray(outer.tools) && outer.tools.some((tool) => tool?.name === info.toolName), true)

      const stats = adaptation.stats
      assert.equal(stats.messagesIn, adaptation.outerMessageCount)
      assert.equal(stats.messagesOut, adaptation.adaptedMessageCount)
      const rawOuterText = JSON.stringify(outer.messages)
      const adaptedText = JSON.stringify(adapted.messages)
      const wireText = endpointReq.rawBody

      if (entry.kind === 'known-target-pair') {
        assert.equal(stats.adapted, false, 'known paired target tool must take the fast path')
        assert.equal(wire.toolUseCount, 1)
        assert.equal(wire.toolResultCount, 1)
        assert.deepEqual(wire.toolNames, ['s1_marker_tool'])
        assert.equal(adaptedText.includes('"type":"tool-call"'), true)
        assert.equal(adaptedText.includes('"role":"tool"'), true)
        assert.equal(wireText.includes('"type":"tool_use"'), true)
        assert.equal(wireText.includes('"type":"tool_result"'), true)
      } else {
        assert.equal(stats.adapted, true)
        assert.equal(stats.foreignToolCalls >= 1, true)
        assert.equal(stats.pairedToolCalls >= 1, true)
        assert.equal(wire.toolUseCount, 0, 'foreign tool pairs must not reach provider as native tool blocks')
        assert.equal(wire.toolResultCount, 0)
        assert.equal(adaptedText.includes('"type":"tool-call"'), false)
        assert.equal(adapted.messages.some((message) => message.role === 'tool'), false)
        assert.equal(adaptedText.includes('[历史工具调用（由 '), true)
        assert.equal(adaptedText.includes('[历史结果; status=completed;'), true)
        assert.equal(adaptedText.includes('"type":"tool-call"'), false)
        assert.equal(wireText.includes('[历史工具调用（由 '), true)
        assert.equal(wireText.includes('"type":"tool_use"'), false)
        assert.equal(wireText.includes('"type":"tool_result"'), false)
      }

      const complexChecks = entry.id === 'complex'
        ? (() => {
          assert.equal(stats.reasoningStripped >= 2, true)
          assert.equal(stats.unknownBlocks >= 2, true)
          assert.equal(rawOuterText.includes(S1_PRIVATE_MARKERS.reasoning), true, 'frozen outer request still holds durable reasoning')
          assert.equal(adaptedText.includes(S1_PRIVATE_MARKERS.reasoning), false, 'hidden reasoning must not enter adapted view')
          assert.equal(wireText.includes(S1_PRIVATE_MARKERS.reasoning), false, 'hidden reasoning must not reach provider wire')
          assert.equal(wireText.includes('"type":"thinking"'), false)
          assert.equal(adaptedText.includes(S1_PRIVATE_MARKERS.unknownBlock), true, 'unknown block readable value stays visible as text')
          assert.equal(wireText.includes(S1_PRIVATE_MARKERS.unknownBlock), true)
          assert.equal(JSON.stringify(derivedBeforeTurn).includes(S1_PRIVATE_MARKERS.reasoning), true)
          return {
            reasoningStripped: stats.reasoningStripped,
            unknownBlocks: stats.unknownBlocks,
            reasoningAbsentFromAdaptedView: true,
            reasoningAbsentFromProviderWire: true,
            reasoningStillInFrozenOuterRequest: true,
            unknownBlockVisibleAsText: true,
          }
        })()
        : undefined

      const afterEvents = clone(handle.agent.session.snapshotEvents())
      assert.deepEqual(afterEvents.slice(0, beforeEvents.length), beforeEvents, 'DSH persisted prefix must stay identical')
      const appendResult = assertLogAppendOnly(beforeEvents, afterEvents, `${entry.id} provider wire log`)
      const appended = afterEvents.slice(beforeEvents.length)
      const appendedText = JSON.stringify(appended)
      assert.equal(appendedText.includes('[历史工具调用（由 '), false, 'adapted call wrapper must not be persisted')
      assert.equal(appendedText.includes('[历史结果; status='), false, 'adapted result wrapper must not be persisted')
      assert.equal(appendedText.includes('[unsupported historical content block:'), false, 'unknown-block placeholder must not be persisted')
      assert.equal(appended.filter((event) => event.type === 'request/header').length, 1)
      assert.equal(appended.filter((event) => event.type === 'request/context').length, 1)
      assert.equal(appended.some((event) => event.type === 'session/end-seed'), true)

      const derivedAfterTurn = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedAfterTurn.slice(0, expected.messages.length), expected.messages, 'durable derived history must keep original external blocks')
      const durablePrefixText = JSON.stringify(derivedAfterTurn.slice(0, expected.messages.length))
      assert.equal(durablePrefixText.includes('"type":"tool-call"'), true)
      assert.equal(durablePrefixText.includes('[历史工具调用（由 '), false)
      if (complexChecks !== undefined) {
        assert.equal(durablePrefixText.includes(S1_PRIVATE_MARKERS.reasoning), true, 'durable derived history still retains reasoning')
      }
      const newAssistant = afterEvents.filter((event) => event.type === 'assistant/message').at(-1)
      assert.equal(newAssistant.data.message.content.some((block) => block.type === 'text' && block.text === replyText), true)
      assert.equal(afterEvents.at(-1).type, 'turn/end')
      assert.equal(afterEvents.at(-1).data.reason.kind, 'completed')
      assert.equal(newAssistant.data.message.source?.provider, S2_DEFAULT_PROVIDER)
      assert.equal(newAssistant.data.message.source?.model, selectedModel)

      evidence = {
        fixtureCase: entry.id,
        kind: entry.kind,
        wire: {
          requestCount: 1,
          valid: true,
          bodyDigest: endpointReq.bodyDigest,
          model: wire.model,
          stream: wire.stream,
          messageCount: wire.messageCount,
          roleCounts: wire.roleCounts,
          blockTypeCounts: wire.blockTypeCounts,
          toolUseCount: wire.toolUseCount,
          toolResultCount: wire.toolResultCount,
          toolNames: wire.toolNames,
          hasThinkingBlocks: wire.hasThinkingBlocks,
          hasUnknownBlocks: wire.hasUnknownBlocks,
          toolDefinitionCount: wire.toolDefinitionCount,
          systemFieldPresent: wire.systemFieldPresent,
          maxTokensPresent: wire.maxTokensPresent,
        },
        seam: {
          adaptationCount: seam.state.adaptations.length,
          observationCount: seam.state.observations.length,
          outerLoopMarked: true,
          innerUnmarked: true,
          outerFrozen: true,
          innerFrozen: true,
          messagesIn: stats.messagesIn,
          messagesOut: stats.messagesOut,
          messagesOutEqualsIn: stats.messagesIn === stats.messagesOut,
          adapted: stats.adapted,
          foreignToolCalls: stats.foreignToolCalls,
          knownToolCalls: stats.knownToolCalls,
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
          originalDigest: adaptation.originalDigest,
          adaptedDigest: adaptation.adaptedDigest,
        },
        configParity: {
          nonMessageConfigDigest: outerConfigDigest,
          outerConfigEqualsInnerConfig: outerConfigDigest === innerConfigDigest,
          providerEqual: outer.provider === adapted.provider,
          modelEqual: outer.model === adapted.model,
          sessionIdEqual: String(outer.sessionId) === String(adapted.sessionId),
          systemEqual: outer.system === adapted.system,
          toolsEqual: JSON.stringify(outer.tools) === JSON.stringify(adapted.tools),
          provider: outer.provider,
          model: outer.model,
          wireModelMatchesOuter: wire.model === outer.model,
          endpointSessionHeaderMatchesOuter: endpointReq.headers.sessionId === String(outer.sessionId),
          toolDefinitionCountMatchesOuter: wire.toolDefinitionCount === (Array.isArray(outer.tools) ? outer.tools.length : 0),
        },
        history: {
          originalPrefixUnchanged: true,
          prefixDigest: beforePrefixDigest,
          appendOnly: true,
          appendedEventCount: appendResult.appended,
          restoredEndSeedAppended: true,
          requestHeaderCount: 1,
          deriveMessagesOriginalViewPreserved: true,
          durableHistoryRetainsToolCallBlocks: true,
          adaptedTextPersisted: false,
          persistedEventCountBefore: beforeEvents.length,
          persistedEventCountAfter: afterEvents.length,
        },
        ...(complexChecks === undefined ? {} : { reasoningAndUnknown: complexChecks }),
        providerReply: {
          replyReceived: true,
          replyDigest: sha256Text(replyText),
          replyTextLength: replyText.length,
          turnEndReason: 'completed',
          assistantProvider: newAssistant.data.message.source?.provider,
          assistantModel: newAssistant.data.message.source?.model,
        },
        agentErrors: env.host.state.agentErrors.length,
      }
    } finally {
      seam?.dispose?.()
      await handle?.dispose?.().catch(() => {})
      await env.dispose()
    }
    return {
      ...evidence,
      cleanup: {
        endpointClosed: env.endpoint.state.closed,
        tempHomeCleaned: env.host.isolatedHome.cleaned,
      },
    }
  }, context)
}

export async function runProviderWireCases(context) {
  const results = []
  for (const entry of allS2HostProviderCases()) {
    results.push(await runHostWireCase(context, entry))
  }
  return results
}
