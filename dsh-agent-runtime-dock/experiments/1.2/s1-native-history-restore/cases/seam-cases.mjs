/**
 * S1 request-view seam cases: real-host prototype via public llm/stream
 * waterfall re-dispatch, plus fail-closed preparation decision simulation.
 */

import assert from 'node:assert/strict'
import { createRestoreHost } from '../restore-host.mjs'
import { createRequestSeam, evaluateHistoryPreparation, S1_REQUEST_SEAM_FINDING } from '../request-seam-spike.mjs'
import { assertLogAppendOnly } from '../../shared/harness/assertions.mjs'
import {
  allS1FixtureCases,
  expectedProjectionFromEvents,
  S1_PRIVATE_MARKERS,
} from './fixtures.mjs'
import { clone, executeCase, sha256Json, summarizeRequest } from './case-utils.mjs'

const REPLY_TEXT = 'S1_SEAM_MOCK_REPLY_OK'
const NEW_TURN_PROMPT = 'Request-view seam continuation prompt: use the fixture history.'

export async function runSeamCases(context) {
  const results = []

  results.push(await executeCase({
    id: 'S1-SEAM-01-REQUEST-VIEW',
    requirement: 'S1-A4 / RFC §7.3, §15 S1-5 request-view seam available + real host prototype',
    description: 'Public llm/stream waterfall re-dispatch adapts a restored complex history request in memory; provider sees adapted view while DSH log/deriveMessages stay unchanged',
    mode: 'real DSH host + production Native Driver + public ctx.on("llm/stream")/ctx.llm.stream re-dispatch + inspectAndAdapt',
  }, async () => {
    const host = await createRestoreHost({ replyText: REPLY_TEXT })
    let handle
    let seam
    try {
      const fixtureCase = allS1FixtureCases().find((entry) => entry.id === 'complex')
      const fixture = fixtureCase.fixture
      const expected = expectedProjectionFromEvents(fixture.events)
      const profile = {
        providerKind: 'native-mock',
        targetToolCatalog: ['s1_marker_tool'],
        sourceDriverByToolCall: fixtureCase.sourceDriverByCallId,
        maxArgsChars: 2000,
        maxResultChars: 8000,
      }
      const seeded = await host.seedFixture(fixture)
      assert.equal(seeded.eventsMatchSeed, true)
      const beforeEvents = await host.readPersistedEvents(fixture.sessionId)
      const { setup } = host.makePresetSetup()
      seam = createRequestSeam(host, { sessionId: fixture.sessionId, targetProfile: profile })
      handle = await host.restore(fixture.sessionId, { setup })
      assert.equal(handle.agent.status, 'idle')
      const derivedBeforeTurn = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedBeforeTurn, expected.messages)

      const turn = await host.nextTurn(handle, NEW_TURN_PROMPT)
      assert.equal(turn.requestsAdded, 1)
      const providerRequest = turn.request
      assert.ok(providerRequest !== undefined)
      assert.equal(seam.state.errors.length, 0)
      assert.equal(seam.state.adaptations.length, 1)
      assert.equal(seam.state.dispatched.length, 1)
      assert.equal(seam.state.observations.length, 2, 'one outer loop request + one adapted re-dispatch')

      const [outerObservation, innerObservation] = seam.state.observations
      assert.equal(outerObservation.isAgentLoopRequest, true)
      assert.equal(outerObservation.sessionId, fixture.sessionId)
      assert.equal(outerObservation.optionsFrozen, true)
      assert.equal(outerObservation.messagesFrozen, true)
      assert.equal(innerObservation.isAgentLoopRequest, false)
      assert.equal(innerObservation.sessionId, fixture.sessionId)

      const adaptation = seam.state.adaptations[0]
      const originalRequest = adaptation.request
      assert.equal(Object.isFrozen(originalRequest), true, 'loop request is frozen and cannot be rewritten in place')
      assert.equal(Object.isFrozen(originalRequest.messages), true)
      assert.throws(() => { originalRequest.messages.push({ role: 'user', content: [] }) }, TypeError)
      assert.equal(sha256Json(originalRequest.messages), adaptation.originalDigest, 'original loop request must remain unchanged')
      assert.equal(originalRequest.isAgentLoopRequest, undefined)
      assert.equal(JSON.stringify(originalRequest.messages).includes(S1_PRIVATE_MARKERS.reasoning), true, 'original frozen request still holds the durable reasoning block (only the new request view is adapted)')
      assert.equal(sha256Json(providerRequest.messages), adaptation.adaptedDigest, 'provider must receive exactly the adapted request view')
      assert.equal(providerRequest.isAgentLoopRequest, false, 'provider receives a new hand-built request (not the marked loop object)')
      assert.equal(providerRequest.messages.length, originalRequest.messages.length)
      assert.equal(adaptation.stats.adapted, true)
      assert.equal(adaptation.stats.messagesIn, adaptation.stats.messagesOut)
      assert.equal(adaptation.stats.reasoningStripped >= 2, true)
      assert.equal(adaptation.stats.unknownBlocks >= 2, true)
      assert.equal(adaptation.stats.foreignToolCalls >= 5, true)

      const adaptedText = providerRequest.messages.flatMap((message) => message.content)
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
      const adaptedBlockTypes = providerRequest.messages.flatMap((message) => message.content.map((block) => block.type))
      assert.equal(adaptedText.includes('[历史工具调用（由 claude 执行）'), true)
      assert.equal(adaptedText.includes('[历史工具调用（由 opencode 执行）'), true)
      assert.equal(adaptedText.includes('[历史结果; status=completed; callId=toolu_read_1; sourceDriver=claude]'), true)
      assert.equal(adaptedText.includes('[历史结果; status=completed; callId=call_shell_1; sourceDriver=opencode]'), true)
      assert.equal(adaptedText.includes('visible foreign card text'), true)
      assert.equal(adaptedText.includes(S1_PRIVATE_MARKERS.reasoning), false, 'hidden reasoning must not reach the provider request view')
      assert.equal(adaptedBlockTypes.includes('reasoning'), false)
      assert.equal(adaptedBlockTypes.includes('thinking'), false)
      assert.equal(adaptedBlockTypes.includes('tool-call'), false)
      assert.equal(adaptedBlockTypes.includes('s1-widget'), false)
      assert.equal(adaptedBlockTypes.includes('foreign-card'), false)
      assert.equal(providerRequest.messages.some((message) => message.role === 'tool'), false)

      const afterTurnEvents = clone(handle.agent.session.snapshotEvents())
      assert.deepEqual(afterTurnEvents.slice(0, beforeEvents.length), beforeEvents, 'DSH log prefix must stay identical')
      assertLogAppendOnly(beforeEvents, afterTurnEvents, 'seam request-view log')
      const derivedAfterTurn = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedAfterTurn.slice(0, expected.messages.length), expected.messages, 'deriveMessages must remain the original durable view')
      assert.equal(JSON.stringify(derivedAfterTurn.slice(0, expected.messages.length)).includes(S1_PRIVATE_MARKERS.reasoning), true, 'durable derived history still retains the original reasoning block for UI/transcript')
      const newAssistant = afterTurnEvents.filter((event) => event.type === 'assistant/message').at(-1)
      assert.equal(newAssistant.data.message.content.some((block) => block.type === 'text' && block.text === REPLY_TEXT), true)
      assert.equal(host.state.agentErrors.length, 0)

      return {
        seamFinding: S1_REQUEST_SEAM_FINDING,
        lifecycle: {
          observations: seam.summary().observations,
          originalLoopRequestFrozen: true,
          originalLoopRequestUnchanged: true,
          providerReceivedAdaptedRequest: true,
          providerRequestMessageCount: providerRequest.messages.length,
          providerRequestBlockSummary: summarizeRequest(providerRequest).blockSummary,
        },
        adaptation: seam.summary().adaptations[0],
        log: {
          originalPrefixUnchanged: true,
          appendOnly: true,
          deriveMessagesOriginalViewPreserved: true,
          durableReasoningBlockRetainedInDerivedHistory: true,
          eventCountBefore: beforeEvents.length,
          eventCountAfter: afterTurnEvents.length,
          prefixDigest: sha256Json(afterTurnEvents.slice(0, beforeEvents.length)),
        },
        providerRequestSummary: summarizeRequest(providerRequest),
        assistantReplyReceived: true,
        dshPackagesModified: false,
        monkeyPatchUsed: false,
      }
    } finally {
      seam?.dispose?.()
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }, context))

  results.push(await executeCase({
    id: 'S1-SEAM-02-FAIL-CLOSED-CONTRACT',
    requirement: 'S1-A4 / task 4.4 fail-closed HANDOFF_HISTORY_INCOMPATIBLE preparation decision',
    description: 'Preparation contract simulation uses pure adapter inspect result: fast path passes without seam; incompatible history fails closed when no seam, allowed with seam',
    mode: 'contract simulation only (pure inspectAndAdapt + evaluateHistoryPreparation)',
  }, async () => {
    const fixtureCase = allS1FixtureCases().find((entry) => entry.id === 'complex')
    const complexMessages = expectedProjectionFromEvents(fixtureCase.fixture.events).messages
    const incompatibleProfile = {
      providerKind: 'native-mock',
      targetToolCatalog: ['s1_marker_tool'],
      sourceDriverByToolCall: fixtureCase.sourceDriverByCallId,
    }
    const noSeam = evaluateHistoryPreparation({ messages: complexMessages, targetProfile: incompatibleProfile, seamAvailable: false })
    assert.equal(noSeam.allowed, false)
    assert.equal(noSeam.code, 'HANDOFF_HISTORY_INCOMPATIBLE')
    assert.equal(noSeam.seamRequired, true)
    assert.equal(noSeam.stats.adapted, true)

    const withSeam = evaluateHistoryPreparation({ messages: complexMessages, targetProfile: incompatibleProfile, seamAvailable: true })
    assert.equal(withSeam.allowed, true)
    assert.equal(withSeam.code, null)
    assert.equal(withSeam.seamRequired, true)

    const knownMessages = [
      {
        id: 'u1', role: 'user', content: [{ type: 'text', text: 'fast path' }], source: { kind: 'user' },
      },
      {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'known_call', name: 's1_marker_tool', arguments: '{"a":1}' }],
        source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
      },
      {
        id: 'r1',
        role: 'tool',
        content: [{ type: 'text', text: 'ok' }],
        source: { kind: 'tool', callId: 'known_call' },
        toolCallId: 'known_call',
      },
    ]
    const fast = evaluateHistoryPreparation({
      messages: knownMessages,
      targetProfile: { providerKind: 'native-mock', targetToolCatalog: ['s1_marker_tool'] },
      seamAvailable: false,
    })
    assert.equal(fast.allowed, true)
    assert.equal(fast.code, null)
    assert.equal(fast.seamRequired, false)
    assert.equal(fast.stats.adapted, false)

    return {
      incompatibleWithoutSeam: {
        allowed: noSeam.allowed,
        code: noSeam.code,
        seamRequired: noSeam.seamRequired,
        stats: {
          adapted: noSeam.stats.adapted,
          foreignToolCalls: noSeam.stats.foreignToolCalls,
          reasoningStripped: noSeam.stats.reasoningStripped,
          unknownBlocks: noSeam.stats.unknownBlocks,
        },
      },
      incompatibleWithSeam: { allowed: withSeam.allowed, code: withSeam.code, seamRequired: withSeam.seamRequired },
      fastPath: { allowed: fast.allowed, code: fast.code, seamRequired: fast.seamRequired, adapted: fast.stats.adapted },
      failClosedBehavior: 'when no request-view seam is available, preparation rejects incompatible history with HANDOFF_HISTORY_INCOMPATIBLE instead of dropping history or mutating the log',
    }
  }, context))

  return results
}
