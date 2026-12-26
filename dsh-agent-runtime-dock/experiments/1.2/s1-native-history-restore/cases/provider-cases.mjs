/**
 * S1 always-run local mock provider acceptance checks: Claude->Native,
 * OpenCode->Native and mixed history through the real DSH Native loop + seam.
 */

import assert from 'node:assert/strict'
import { createRestoreHost } from '../restore-host.mjs'
import { createRequestSeam } from '../request-seam-spike.mjs'
import { assertLogAppendOnly } from '../../shared/harness/assertions.mjs'
import { allS1FixtureCases, expectedProjectionFromEvents } from './fixtures.mjs'
import { clone, executeCase, sha256Json, summarizeRequest } from './case-utils.mjs'

const REPLY_TEXT = 'S1_PROVIDER_MOCK_REPLY_OK'
const NEW_TURN_PROMPT = 'Provider mock continuation: answer using the restored history.'

function runMockProviderCase(context, fixtureId) {
  return executeCase({
    id: `S1-PROVIDER-MOCK-${fixtureId.toUpperCase()}`,
    requirement: 'S1-A5 / task 5.1 local mock provider adapted request structure and continued turn',
    description: `${fixtureId} -> Native local mock: provider receives adapted in-memory request view and the session continues a new turn without log mutation`,
    mode: 'real DSH host + Native Driver + public llm/stream seam + deterministic mock provider',
  }, async () => {
    const host = await createRestoreHost({ replyText: REPLY_TEXT })
    let handle
    let seam
    try {
      const fixtureCase = allS1FixtureCases().find((entry) => entry.id === fixtureId)
      const fixture = fixtureCase.fixture
      const expected = expectedProjectionFromEvents(fixture.events)
      const seeded = await host.seedFixture(fixture)
      assert.equal(seeded.eventsMatchSeed, true)
      const beforeEvents = await host.readPersistedEvents(fixture.sessionId)
      const { setup, info } = host.makePresetSetup()
      seam = createRequestSeam(host, {
        sessionId: fixture.sessionId,
        targetProfile: {
          providerKind: 'native-mock',
          targetToolCatalog: ['s1_marker_tool'],
          sourceDriverByToolCall: fixtureCase.sourceDriverByCallId,
          maxArgsChars: 2000,
          maxResultChars: 8000,
        },
      })
      handle = await host.restore(fixture.sessionId, { setup })
      const derivedBeforeTurn = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedBeforeTurn, expected.messages)
      const turn = await host.nextTurn(handle, NEW_TURN_PROMPT)
      assert.equal(turn.requestsAdded, 1)
      const request = turn.request
      assert.ok(request !== undefined)
      assert.equal(seam.state.errors.length, 0)
      assert.equal(seam.state.adaptations.length, 1)
      const adaptation = seam.state.adaptations[0]
      assert.equal(adaptation.stats.adapted, true)
      assert.equal(adaptation.stats.messagesIn, adaptation.stats.messagesOut)
      assert.equal(adaptation.stats.foreignToolCalls >= 1, true)
      assert.equal(adaptation.stats.pairedToolCalls >= 1, true)
      assert.equal(request.isAgentLoopRequest, false)
      assert.equal(sha256Json(request.messages), adaptation.adaptedDigest)
      assert.equal(JSON.stringify(request.messages.slice(0, expected.messages.length)).includes('"type":"tool-call"'), false, 'foreign tool-call blocks must be converted in the request view')
      assert.equal(request.messages.some((message) => message.role === 'tool'), false, 'foreign tool results are downgraded to user historical text in the request view')
      const text = request.messages.flatMap((message) => message.content)
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
      const sourceDriver = fixtureId === 'claude' ? 'claude' : fixtureId === 'opencode' ? 'opencode' : 'claude'
      assert.equal(text.includes(`[历史工具调用（由 ${sourceDriver} 执行）`), true)
      assert.equal(text.includes('[历史结果; status=completed;'), true)
      assert.equal(text.includes('Read({"path":"README.md"})') || text.includes('shell({"path":"README.md"})'), true)
      assert.equal(
        request.messages.slice(expected.messages.length).some((message) => message.role === 'user'
          && message.content.some((block) => block.type === 'text' && block.text.includes(NEW_TURN_PROMPT))),
        true,
      )
      assert.equal((request.tools ?? []).some((tool) => tool.name === info.toolName), true)

      const afterTurnEvents = clone(handle.agent.session.snapshotEvents())
      assert.deepEqual(afterTurnEvents.slice(0, beforeEvents.length), beforeEvents)
      assertLogAppendOnly(beforeEvents, afterTurnEvents, `${fixtureId} provider mock log`)
      const derivedAfterTurn = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedAfterTurn.slice(0, expected.messages.length), expected.messages, 'durable derived history keeps original tool-call blocks')
      assert.equal(JSON.stringify(derivedAfterTurn.slice(0, expected.messages.length)).includes('"type":"tool-call"'), true)
      const newAssistant = afterTurnEvents.filter((event) => event.type === 'assistant/message').at(-1)
      assert.equal(newAssistant.data.message.content.some((block) => block.type === 'text' && block.text === REPLY_TEXT), true)
      assert.equal(host.state.agentErrors.length, 0)

      return {
        fixture: fixtureId,
        seamStats: adaptation.stats,
        providerRequestSummary: summarizeRequest(request),
        adaptedRequestReceivedByMockProvider: true,
        foreignToolBlocksInProviderRequest: 0,
        historicalTextBlocksPresent: true,
        sourceDriverAttributionPresent: true,
        newUserPromptPresent: true,
        continuationReplyReceived: true,
        originalLogPrefixUnchanged: true,
        appendOnly: true,
        durableDerivedHistoryUnchanged: true,
        durableHistoryRetainsToolCallBlocks: true,
        eventCountBefore: beforeEvents.length,
        eventCountAfter: afterTurnEvents.length,
        originalPrefixDigest: sha256Json(afterTurnEvents.slice(0, beforeEvents.length)),
        errors: host.state.agentErrors.length,
      }
    } finally {
      seam?.dispose?.()
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }, context)
}

export async function runProviderCases(context) {
  return [
    await runMockProviderCase(context, 'claude'),
    await runMockProviderCase(context, 'opencode'),
    await runMockProviderCase(context, 'mixed'),
  ]
}
