/**
 * S1 real-DSH host restore cases: seed official JSONL fixture log, restore via
 * Native Driver createFromData(mode:'restore', setup), verify deriveMessages/
 * surface/turn/seq/resume/setup, append-only history, and a continued mock turn.
 */

import assert from 'node:assert/strict'
import { createRestoreHost } from '../restore-host.mjs'
import { assertLogAppendOnly } from '../../shared/harness/assertions.mjs'
import { allS1FixtureCases, expectedProjectionFromEvents } from './fixtures.mjs'
import { clone, executeCase, sha256Json, summarizeRequest } from './case-utils.mjs'

const NEW_TURN_PROMPT = 'Next turn: state the fixture fact recorded in the earlier conversation and continue the session.'
const REPLY_TEXT = 'S1_MOCK_ASSISTANT_OK'

function surfaceMessages(events) {
  return events
    .filter((event) => event.surfaceOp === 'append'
      && (event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'tool/result'))
    .map((event) => ({
      seq: event.seq,
      type: event.type,
      data: clone(event.data),
    }))
}

function runRestoreCase(context, fixtureCase) {
  return executeCase({
    id: `S1-RESTORE-${fixtureCase.id.toUpperCase()}`,
    requirement: 'S1-A1/S1-A2 / RFC §15 S1-1..3 real DSH restore, deriveMessages, continue turn, append-only',
    description: `${fixtureCase.label}: real DSH host restore through Native Driver, preset/setup mount, deriveMessages/surface consistency, new turn, original log unchanged`,
    mode: 'real DSH 0.3.0-rc.5 host/persistence/AgentRegistry/AgentLoop + production Native Driver + deterministic mock LLM',
  }, async () => {
    const host = await createRestoreHost({ replyText: REPLY_TEXT })
    let handle
    try {
      const fixture = fixtureCase.fixture
      const expected = expectedProjectionFromEvents(fixture.events)
      const seeded = await host.seedFixture(fixture)
      assert.equal(seeded.eventsMatchSeed, true, 'official persistence must store the seeded events verbatim')
      const beforeEvents = await host.readPersistedEvents(fixture.sessionId)
      assert.deepEqual(beforeEvents, fixture.events)
      const beforeDigest = sha256Json(beforeEvents)

      const { setup, info } = host.makePresetSetup()
      handle = await host.restore(fixture.sessionId, { setup })
      assert.equal(handle.agent.id, fixture.sessionId)
      assert.equal(handle.link.runtimeKind, host.state.nativeDriverConstants.runtimeKind)
      assert.equal(handle.link.nativeSessionId, fixture.sessionId)
      assert.equal(handle.agent.session.header.agentPreset, 's1-spike-preset')
      assert.equal(handle.agent.status, 'idle')

      // Setup/preset ran after session publication and before agent announcement.
      assert.equal(info.called, true)
      assert.equal(info.finished, true)
      assert.equal(info.personaRegistered, true)
      assert.equal(info.toolRegistered, true)
      assert.equal(info.alreadyAnnouncedWhenSetupRan, false)
      const timelineNames = host.state.timeline.map((entry) => entry.name)
      const sessionCreatedIndex = timelineNames.indexOf('session:created')
      const setupStartIndex = timelineNames.indexOf('setup:start')
      const setupEndIndex = timelineNames.indexOf('setup:end')
      const agentCreatedIndex = timelineNames.indexOf('agent:created')
      assert.ok(sessionCreatedIndex >= 0 && setupStartIndex > sessionCreatedIndex)
      assert.ok(setupEndIndex > setupStartIndex && agentCreatedIndex > setupEndIndex)

      const afterRestoreEvents = clone(handle.agent.session.snapshotEvents())
      assert.ok(afterRestoreEvents.every((event, index) => event.seq === index), 'restored event seq must be contiguous from 0')
      assertLogAppendOnly(beforeEvents, afterRestoreEvents, `${fixtureCase.id} restore`)
      assert.deepEqual(afterRestoreEvents.slice(0, beforeEvents.length), beforeEvents, 'pre-existing events must be untouched by restore')
      assert.equal(afterRestoreEvents.at(-1).type, 'session/end-seed', 'restore appends the ordinary resume marker')
      assert.equal(afterRestoreEvents.at(-1).data?.inherited, undefined)
      const appendedByRestore = afterRestoreEvents.slice(beforeEvents.length)
      const restoreSurfaceEvents = appendedByRestore.filter((event) => event.surfaceOp === 'append')
      assert.equal(restoreSurfaceEvents.length, 0, 'restore must not append surface/message events')

      const derivedBeforeTurn = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedBeforeTurn, expected.messages, 'deriveMessages must match fixture projection after restore')
      const surfaceSeqs = handle.agent.session.surface.nodes.map(Number)
      assert.deepEqual(surfaceSeqs, expected.surfaceSeqs, 'surface seq list must match fixture projection')
      const turnBoundaryBefore = host.ctx.agents.turnBoundaryOf(handle.agent.session)
      assert.equal(turnBoundaryBefore.openTurnStartSeq, null)
      assert.equal(turnBoundaryBefore.lastTurn, expected.lastTurn)
      assert.equal(host.state.agentErrors.length, 0)

      // Continue with one new user turn through the deterministic mock provider.
      const turn = await host.nextTurn(handle, NEW_TURN_PROMPT)
      assert.equal(turn.requestsAdded, 1, 'new turn must produce exactly one mock provider request')
      const request = turn.request
      assert.ok(request !== undefined)
      assert.equal(request.isAgentLoopRequest, true)
      assert.equal(request.optionsFrozen, true)
      assert.equal(request.messagesFrozen, true)
      assert.equal(request.messages.length >= expected.messages.length + 1, true)
      assert.deepEqual(
        request.messages.slice(0, expected.messages.length),
        expected.messages,
        'provider request must begin with the restored history in order',
      )
      const newRequestMessages = request.messages.slice(expected.messages.length)
      assert.equal(
        newRequestMessages.some((message) => message.role === 'user'
          && message.content.some((block) => block.type === 'text' && block.text.includes(NEW_TURN_PROMPT))),
        true,
        'new user prompt must appear in the request after the restored history',
      )
      const requestToolNames = (request.tools ?? []).map((tool) => tool.name)
      assert.equal(requestToolNames.includes(info.toolName), true, 'preset setup tool must be mounted on the restored Agent')
      assert.equal(JSON.stringify(request.messages).includes(info.marker), true, 'preset persona marker must reach the request system prompt')

      const afterTurnEvents = clone(handle.agent.session.snapshotEvents())
      assert.ok(afterTurnEvents.every((event, index) => event.seq === index), 'post-turn event seq must be contiguous')
      assertLogAppendOnly(beforeEvents, afterTurnEvents, `${fixtureCase.id} after new turn`)
      assert.deepEqual(afterTurnEvents.slice(0, beforeEvents.length), beforeEvents, 'original fixture log must remain structurally identical')
      assert.equal(afterTurnEvents.length > afterRestoreEvents.length, true)
      const appendedAfterRestore = afterTurnEvents.slice(beforeEvents.length)
      const newTypes = appendedAfterRestore.map((event) => event.type)
      assert.ok(newTypes.includes('turn/start'))
      assert.ok(newTypes.includes('user/message'))
      assert.ok(newTypes.includes('assistant/message'))
      assert.ok(newTypes.includes('turn/end'))
      const newTurnStart = appendedAfterRestore.find((event) => event.type === 'turn/start')
      assert.equal(newTurnStart.data.turn, expected.lastTurn + 1)
      const agentCreated = host.state.agentEvents.find((event) => event.type === 'agent/created' && event.id === fixture.sessionId)
      assert.equal(agentCreated?.source, 'resume', 'restored Agent must be announced with resume source')
      const newRequestHeader = appendedAfterRestore.find((event) => event.type === 'request/header')
      assert.ok(newRequestHeader !== undefined)
      // External/legacy fixture logs omit request/header; the Native loop logs
      // its first header as reason:'initial' because no baseline header exists.
      assert.equal(newRequestHeader.data.reason, 'initial')
      const newAssistant = appendedAfterRestore.filter((event) => event.type === 'assistant/message')
      assert.equal(newAssistant.length, 1)
      const newAssistantText = newAssistant[0].data.message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('')
      assert.equal(newAssistantText, REPLY_TEXT)
      const newTurnEnd = appendedAfterRestore.filter((event) => event.type === 'turn/end').at(-1)
      assert.equal(newTurnEnd.data.reason.kind, 'completed')
      const newTurnBoundary = host.ctx.agents.turnBoundaryOf(handle.agent.session)
      assert.equal(newTurnBoundary.openTurnStartSeq, null)
      assert.equal(newTurnBoundary.lastTurn, expected.lastTurn + 1)

      // Only normal new-turn messages: exactly one real user prompt is added;
      // no fabricated user-visible history messages are inserted.
      const newUserEvents = appendedAfterRestore.filter((event) => event.type === 'user/message')
      const realUserMessages = newUserEvents.filter((event) => event.data?.source?.kind === 'user')
      assert.equal(realUserMessages.length, 1)
      assert.equal(realUserMessages[0].data.content.some((block) => block.type === 'text' && block.text.includes(NEW_TURN_PROMPT)), true)
      const newUserMessagesBySource = {}
      for (const event of newUserEvents) {
        const kind = typeof event.data?.source?.kind === 'string' ? event.data.source.kind : 'unknown'
        newUserMessagesBySource[kind] = (newUserMessagesBySource[kind] ?? 0) + 1
      }
      assert.equal(newUserEvents.every((event) => event.seq >= beforeEvents.length), true)
      const beforeSurface = surfaceMessages(beforeEvents)
      const afterSurface = surfaceMessages(afterTurnEvents)
      assert.deepEqual(afterSurface.slice(0, beforeSurface.length), beforeSurface, 'original surface events must stay identical and ordered')

      const derivedAfterTurn = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedAfterTurn.slice(0, expected.messages.length), expected.messages, 'prior derived history must stay identical after new turn')
      assert.equal(derivedAfterTurn.at(-1)?.role, 'assistant')
      assert.equal(derivedAfterTurn.at(-1)?.content?.some((block) => block.type === 'text' && block.text === REPLY_TEXT), true)
      assert.equal(host.state.agentErrors.length, 0)

      const prefixDigest = sha256Json(afterTurnEvents.slice(0, beforeEvents.length))
      return {
        fixture: fixtureCase.id,
        sessionId: fixture.sessionId,
        seededEventCount: seeded.persistedEventCount,
        originalEventsDigest: beforeDigest,
        originalPrefixAfterTurnDigest: prefixDigest,
        originalPrefixUnchanged: prefixDigest === beforeDigest,
        appendOnly: true,
        restoredEventCount: afterRestoreEvents.length,
        appendedEventTypes: newTypes,
        restoreSurfaceEventsAppended: 0,
        setup: {
          calledBeforeAgentAnnounce: true,
          personaRegistered: info.personaRegistered,
          toolRegistered: info.toolRegistered,
          personaMarkerReachedRequest: true,
          toolPresentInRequest: true,
          headerAgentPreset: handle.agent.session.header.agentPreset,
        },
        projection: {
          deriveMessagesMatched: true,
          surfaceSeqsMatched: true,
          lastTurnBefore: turnBoundaryBefore.lastTurn,
          lastTurnAfter: newTurnBoundary.lastTurn,
          resumeMarkerAppended: true,
          agentCreatedSource: agentCreated.source,
          firstNativeRequestHeaderReason: newRequestHeader.data.reason,
          priorHeaderPresentInFixture: false,
          surfaceHistoryPreserved: true,
        },
        continuedTurn: {
          requestsAdded: turn.requestsAdded,
          priorHistoryInRequest: true,
          newUserPromptInRequest: true,
          newUserVisibleMessagesAdded: realUserMessages.length,
          newUserMessagesBySource,
          assistantReplyTextReceived: true,
          replyMatchesExpected: true,
          errors: host.state.agentErrors.length,
        },
        requestSummary: summarizeRequest(request),
      }
    } finally {
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }, context)
}

export async function runRestoreCases(context) {
  const results = []
  for (const fixtureCase of allS1FixtureCases()) {
    results.push(await runRestoreCase(context, fixtureCase))
  }
  return results
}
