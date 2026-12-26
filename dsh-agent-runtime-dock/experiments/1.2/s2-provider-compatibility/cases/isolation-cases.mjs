/**
 * S2 isolation cases: Request View never pollutes Native Session History,
 * per-session seams do not cross-contaminate, and re-dispatch preserves call
 * configuration with no recursion.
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

const COMPLEX_SOURCE_MAP = {
  toolu_read_1: 'claude',
  toolu_bash_1: 'claude',
  toolu_mcp_orphan: 'claude',
  call_shell_1: 'opencode',
  call_mcp_1: 'opencode',
}

function complexProfile() {
  return {
    providerKind: 'deepseek-messages',
    targetToolCatalog: ['s1_marker_tool'],
    sourceDriverByToolCall: COMPLEX_SOURCE_MAP,
    maxArgsChars: 2000,
    maxResultChars: 8000,
  }
}

export async function runIsolationCases(context) {
  const results = []

  results.push(await executeCase({
    id: 'S2-HISTORY-NONPOLLUTION',
    requirement: 'S2-A5 Request View never pollutes Native Session History; DSH log append-only, deriveMessages original, adapted text never persisted',
    description: 'Complex restored history completes a turn through the seam; persisted prefix unchanged, deriveMessages keeps original reasoning/tool-call blocks, adapted wrappers/placeholders never appear in DSH events',
    mode: 'real DSH host + production Native Driver + hardened seam + official DeepSeekAdapter + loopback endpoint',
  }, async () => {
    const replyText = 'S2_HISTORY_NONPOLLUTION_REPLY_OK'
    const newPrompt = 'S2 history non-pollution continuation prompt.'
    const env = await createOfficialProviderHost({ replyText })
    let seam
    let handle
    let evidence
    try {
      const entry = allS2HostProviderCases().find((item) => item.id === 'complex')
      const fixture = entry.fixture
      const expected = expectedProjectionFromEvents(fixture.events)
      const seeded = await env.host.seedFixture(fixture)
      assert.equal(seeded.eventsMatchSeed, true)
      const seedEvents = await env.host.readPersistedEvents(fixture.sessionId)
      const seedDigest = sha256Json(seedEvents)
      seam = createRequestSeamS2(env.host, { sessionId: fixture.sessionId, targetProfile: complexProfile() })
      assert.equal(seam.ready, true)
      const { setup } = env.host.makePresetSetup()
      handle = await env.host.restore(fixture.sessionId, {
        setup,
        agentOptions: { provider: S2_DEFAULT_PROVIDER, model: S2_DEFAULT_MODEL },
      })
      const restoredEvents = clone(handle.agent.session.snapshotEvents())
      const restoredDigest = sha256Json(restoredEvents)
      const derivedBeforeTurn = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedBeforeTurn, expected.messages)
      assert.equal(JSON.stringify(derivedBeforeTurn).includes(S1_PRIVATE_MARKERS.reasoning), true)
      assert.equal(JSON.stringify(derivedBeforeTurn).includes(S1_PRIVATE_MARKERS.unknownBlock), true)
      assert.equal(JSON.stringify(derivedBeforeTurn).includes('"type":"tool-call"'), true)

      handle.agent.followup(env.host.userMessage(newPrompt))
      await handle.agent.whenIdle()
      assert.equal(env.host.state.agentErrors.length, 0)
      assert.equal(seam.state.errors.length, 0)
      assert.equal(seam.state.adaptations.length, 1)
      const adaptation = seam.state.adaptations[0]
      assert.equal(env.endpoint.state.requests.length, 1)
      const request = env.endpoint.state.requests[0]
      assert.equal(request.valid, true, request.errors.join('; '))

      const afterEvents = clone(handle.agent.session.snapshotEvents())
      assert.deepEqual(afterEvents.slice(0, seedEvents.length), seedEvents, 'seed prefix must be byte/structure-identical')
      const append = assertLogAppendOnly(seedEvents, afterEvents, 'history non-pollution log')
      assert.equal(sha256Json(afterEvents.slice(0, seedEvents.length)), seedDigest)
      assert.deepEqual(restoredEvents.slice(0, seedEvents.length), seedEvents)
      assert.equal(restoredEvents.length, seedEvents.length + 1)
      assert.equal(restoredEvents.at(-1).type, 'session/end-seed')
      assert.equal(restoredEvents.at(-1).surfaceOp, undefined, 'session/end-seed is non-surface')
      const appended = afterEvents.slice(restoredEvents.length)
      const appendedText = JSON.stringify(appended)
      const wholePersistedText = JSON.stringify(afterEvents)
      const adaptedMarkers = [
        '[历史工具调用（由 ',
        '[历史结果; status=',
        '[unsupported historical content block:',
        '[historical assistant message had no compatible visible content]',
      ]
      for (const marker of adaptedMarkers) {
        assert.equal(appendedText.includes(marker), false, `adapted marker must not be persisted: ${marker}`)
        assert.equal(wholePersistedText.includes(marker), false, `adapted marker must not appear anywhere in DSH log: ${marker}`)
      }
      assert.equal(adaptedMarkers.some((marker) => JSON.stringify(adaptation.adaptedRequest.messages).includes(marker)), true, 'adapted view does contain wrappers (proves non-persistence is meaningful)')

      const requestHeaders = appended.filter((event) => event.type === 'request/header')
      assert.equal(requestHeaders.length, 1)
      assert.equal(JSON.stringify(requestHeaders[0]).includes('[历史工具调用（由 '), false)
      assert.equal(JSON.stringify(requestHeaders[0]).includes(S1_PRIVATE_MARKERS.reasoning), false)
      const assistantEvents = appended.filter((event) => event.type === 'assistant/message')
      assert.equal(assistantEvents.length, 1)
      assert.equal(assistantEvents[0].data.message.content.some((block) => block.type === 'text' && block.text === replyText), true)
      const newUserEvents = appended.filter((event) => event.type === 'user/message')
      assert.equal(newUserEvents.some((event) => JSON.stringify(event.data.content).includes(newPrompt)), true)
      assert.equal(newUserEvents.filter((event) => JSON.stringify(event.data.content).includes(newPrompt)).length, 1, 'exactly one real user message contains the new prompt')
      assert.equal(appended.some((event) => event.type === 'turn/start'), true)
      assert.equal(afterEvents.at(-1).type, 'turn/end')
      assert.equal(afterEvents.at(-1).data.reason.kind, 'completed')

      const derivedAfterTurn = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedAfterTurn.slice(0, expected.messages.length), expected.messages, 'durable derived history must equal original projection')
      const durablePrefixText = JSON.stringify(derivedAfterTurn.slice(0, expected.messages.length))
      assert.equal(durablePrefixText.includes('"type":"reasoning"'), true)
      assert.equal(durablePrefixText.includes('"type":"tool-call"'), true)
      assert.equal(durablePrefixText.includes(S1_PRIVATE_MARKERS.reasoning), true)
      assert.equal(durablePrefixText.includes(S1_PRIVATE_MARKERS.unknownBlock), true)
      for (const marker of adaptedMarkers) {
        assert.equal(JSON.stringify(derivedAfterTurn).includes(marker), false)
      }
      assert.equal(JSON.stringify(derivedAfterTurn).includes(replyText), true)

      evidence = {
        sessionIdKind: 'complex',
        eventCounts: {
          seed: seedEvents.length,
          restored: restoredEvents.length,
          afterTurn: afterEvents.length,
          appendedByTurn: appended.length,
          appendedTypes: appended.map((event) => event.type),
        },
        digests: {
          seedDigest,
          restoredDigest,
          postTurnPrefixDigest: sha256Json(afterEvents.slice(0, seedEvents.length)),
          adaptedViewDigest: adaptation.adaptedDigest,
          outerRequestDigest: adaptation.originalDigest,
          derivedPrefixDigest: sha256Json(derivedAfterTurn.slice(0, expected.messages.length)),
        },
        appendOnly: true,
        seedPrefixUnchanged: true,
        restoredOnlyEndSeedAppended: true,
        endSeedIsNonSurface: true,
        deriveMessagesOriginalViewPreserved: true,
        durableReasoningAndUnknownRetained: true,
        durableToolCallBlocksRetained: true,
        adaptedViewContainsWrappers: true,
        adaptedTextPersisted: false,
        requestHeaderCount: 1,
        adaptedTextInRequestHeader: false,
        realNewUserMessageCount: 1,
        replyAppended: true,
        replyDigest: sha256Text(replyText),
        turnEndReason: 'completed',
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
  }, context))

  results.push(await executeCase({
    id: 'S2-SESSION-ISOLATION',
    requirement: 'S2-A6 per-session isolation: only target session loop requests are adapted; other sessions pass through untouched; no cross-session contamination',
    description: 'Two incompatible sessions (Claude and OpenCode fixtures) in one host with per-session seams: session B passes through untouched while only seam A exists, then each seam adapts only its own session; provider requests carry only their own session history',
    mode: 'real DSH host + production Native Driver + two hardened per-session seams + official DeepSeekAdapter + loopback endpoint',
  }, async () => {
    const replyText = 'S2_SESSION_ISOLATION_REPLY_OK'
    const env = await createOfficialProviderHost({ replyText })
    let seamA
    let seamB
    let handleA
    let handleB
    let evidence
    try {
      const entryA = allS2HostProviderCases().find((item) => item.id === 'claude')
      const entryB = allS2HostProviderCases().find((item) => item.id === 'opencode')
      const fixtureA = entryA.fixture
      const fixtureB = entryB.fixture
      const expectedA = expectedProjectionFromEvents(fixtureA.events)
      const expectedB = expectedProjectionFromEvents(fixtureB.events)
      assert.equal((await env.host.seedFixture(fixtureA)).eventsMatchSeed, true)
      assert.equal((await env.host.seedFixture(fixtureB)).eventsMatchSeed, true)
      const beforeA = await env.host.readPersistedEvents(fixtureA.sessionId)
      const beforeB = await env.host.readPersistedEvents(fixtureB.sessionId)

      seamA = createRequestSeamS2(env.host, {
        sessionId: fixtureA.sessionId,
        targetProfile: {
          providerKind: 'deepseek-messages',
          targetToolCatalog: ['s1_marker_tool'],
          sourceDriverByToolCall: entryA.sourceDriverByCallId,
        },
      })
      assert.equal(seamA.ready, true)
      const setupA = env.host.makePresetSetup()
      handleA = await env.host.restore(fixtureA.sessionId, {
        setup: setupA.setup,
        agentOptions: { provider: S2_DEFAULT_PROVIDER, model: S2_DEFAULT_MODEL },
      })
      const setupB = env.host.makePresetSetup()
      handleB = await env.host.restore(fixtureB.sessionId, {
        setup: setupB.setup,
        agentOptions: { provider: S2_DEFAULT_PROVIDER, model: S2_DEFAULT_MODEL },
      })

      // B turn while only A's seam exists: must pass through untouched.
      handleB.agent.followup(env.host.userMessage('S2 isolation B pass-through turn.'))
      await handleB.agent.whenIdle()
      assert.equal(env.host.state.agentErrors.length, 0, JSON.stringify(env.host.state.agentErrors))
      assert.equal(seamA.state.adaptations.length, 0, 'A seam must not adapt B session')
      assert.equal(seamA.state.passthroughs.some((entry) => entry.sessionId === fixtureB.sessionId && entry.isAgentLoopRequest === true), true)
      assert.equal(env.endpoint.state.requests.length, 1)
      const passthroughRequest = env.endpoint.state.requests[0]
      assert.equal(passthroughRequest.valid, true, passthroughRequest.errors.join('; '))
      assert.equal(passthroughRequest.headers.sessionId, fixtureB.sessionId)
      assert.equal(passthroughRequest.summary.toolUseCount, 1, 'unadapted pass-through still carries the raw foreign tool pair')
      assert.deepEqual(passthroughRequest.summary.toolNames, ['shell'])
      assert.equal(passthroughRequest.summary.hasThinkingBlocks, false)

      // A turn: adapted only by A seam.
      handleA.agent.followup(env.host.userMessage('S2 isolation A adapted turn.'))
      await handleA.agent.whenIdle()
      assert.equal(env.host.state.agentErrors.length, 0)
      assert.equal(seamA.state.adaptations.length, 1)
      assert.equal(seamA.state.adaptations[0].outerRequest.sessionId, fixtureA.sessionId)
      assert.equal(env.endpoint.state.requests.length, 2)
      const requestA = env.endpoint.state.requests[1]
      assert.equal(requestA.valid, true, requestA.errors.join('; '))
      assert.equal(requestA.headers.sessionId, fixtureA.sessionId)
      assert.equal(requestA.summary.toolUseCount, 0, 'A request must be adapted (foreign Read tool downgraded)')
      assert.equal(requestA.summary.hasThinkingBlocks, false)

      // Now register B's own seam and run another B turn.
      seamB = createRequestSeamS2(env.host, {
        sessionId: fixtureB.sessionId,
        targetProfile: {
          providerKind: 'deepseek-messages',
          targetToolCatalog: ['s1_marker_tool'],
          sourceDriverByToolCall: entryB.sourceDriverByCallId,
        },
      })
      assert.equal(seamB.ready, true)
      handleB.agent.followup(env.host.userMessage('S2 isolation B adapted turn.'))
      await handleB.agent.whenIdle()
      assert.equal(env.host.state.agentErrors.length, 0)
      assert.equal(seamA.state.adaptations.length, 1, 'A seam must still have adapted only A')
      assert.equal(seamB.state.adaptations.length, 1, 'B seam adapts only B')
      assert.equal(seamB.state.adaptations[0].outerRequest.sessionId, fixtureB.sessionId)
      assert.equal(env.endpoint.state.requests.length, 3)
      const requestB2 = env.endpoint.state.requests[2]
      assert.equal(requestB2.valid, true, requestB2.errors.join('; '))
      assert.equal(requestB2.headers.sessionId, fixtureB.sessionId)
      assert.equal(requestB2.summary.toolUseCount, 0, 'B second turn must be adapted (foreign shell tool downgraded)')
      assert.equal(requestB2.summary.hasThinkingBlocks, false)

      // Cross-contamination checks on wire bodies (booleans only in evidence).
      const aText = requestA.rawBody
      const bPassText = passthroughRequest.rawBody
      const b2Text = requestB2.rawBody
      const aContainsB = aText.includes('call_shell_1') || aText.includes('Shell result synthetic completed') || aText.includes('OpenCode external')
      const b2ContainsA = b2Text.includes('toolu_read_1') || b2Text.includes('Read result synthetic') || b2Text.includes('Claude external')
      const bPassContainsA = bPassText.includes('toolu_read_1') || bPassText.includes('Read result synthetic')
      assert.equal(aContainsB, false, 'A wire must not contain B history')
      assert.equal(b2ContainsA, false, 'B wire must not contain A history')
      assert.equal(bPassContainsA, false, 'B pass-through wire must not contain A history')
      assert.equal(aText.includes('[历史工具调用（由 claude 执行）; callId=toolu_read_1'), true)
      assert.equal(b2Text.includes('[历史工具调用（由 opencode 执行）; callId=call_shell_1'), true)
      assert.equal(bPassText.includes('"name":"shell"'), true, 'B pass-through preserves raw native foreign tool_use')
      assert.equal(bPassText.includes('[历史工具调用（由 '), false, 'pass-through is unadapted')

      // Per-session seams adapted only their own target session.
      assert.equal(seamA.state.adaptations.every((item) => item.outerRequest.sessionId === fixtureA.sessionId), true)
      assert.equal(seamB.state.adaptations.every((item) => item.outerRequest.sessionId === fixtureB.sessionId), true)
      assert.equal(seamA.state.adapterCalls, 1)
      assert.equal(seamB.state.adapterCalls, 1)
      assert.equal(seamA.state.errors.length, 0)
      assert.equal(seamB.state.errors.length, 0)

      // Both session logs remain append-only and re-derived from original durable history.
      const afterA = clone(handleA.agent.session.snapshotEvents())
      const afterB = clone(handleB.agent.session.snapshotEvents())
      assert.deepEqual(afterA.slice(0, beforeA.length), beforeA)
      assert.deepEqual(afterB.slice(0, beforeB.length), beforeB)
      assertLogAppendOnly(beforeA, afterA, 'session A log')
      assertLogAppendOnly(beforeB, afterB, 'session B log')
      const derivedA = clone(handleA.agent.session.deriveMessages())
      const derivedB = clone(handleB.agent.session.deriveMessages())
      assert.deepEqual(derivedA.slice(0, expectedA.messages.length), expectedA.messages)
      assert.deepEqual(derivedB.slice(0, expectedB.messages.length), expectedB.messages)
      assert.equal(JSON.stringify(afterA).includes('[历史工具调用（由 '), false)
      assert.equal(JSON.stringify(afterB).includes('[历史工具调用（由 '), false)

      evidence = {
        sessions: { a: 'claude-fixture', b: 'opencode-fixture' },
        wireRequests: [
          { step: 'b-passthrough', valid: passthroughRequest.valid, toolUseCount: passthroughRequest.summary.toolUseCount, toolNames: passthroughRequest.summary.toolNames, sessionHeaderMatchesB: true, bodyDigest: passthroughRequest.bodyDigest },
          { step: 'a-adapted', valid: requestA.valid, toolUseCount: requestA.summary.toolUseCount, messageCount: requestA.summary.messageCount, sessionHeaderMatchesA: true, bodyDigest: requestA.bodyDigest },
          { step: 'b-adapted', valid: requestB2.valid, toolUseCount: requestB2.summary.toolUseCount, messageCount: requestB2.summary.messageCount, sessionHeaderMatchesB: true, bodyDigest: requestB2.bodyDigest },
        ],
        seamA: {
          targetSession: fixtureA.sessionId,
          adaptationCount: seamA.state.adaptations.length,
          adapterCalls: seamA.state.adapterCalls,
          passthroughCount: seamA.state.passthroughs.length,
          adaptedOnlyTargetSession: true,
          observedOtherSessionPassThrough: true,
        },
        seamB: {
          targetSession: fixtureB.sessionId,
          adaptationCount: seamB.state.adaptations.length,
          adapterCalls: seamB.state.adapterCalls,
          passthroughCount: seamB.state.passthroughs.length,
          adaptedOnlyTargetSession: true,
        },
        crossContamination: {
          aWireContainsBHistory: aContainsB,
          bWireContainsAHistory: b2ContainsA,
          bPassThroughContainsAHistory: bPassContainsA,
          noneContaminated: true,
        },
        logs: {
          sessionAPrefixUnchanged: true,
          sessionBPrefixUnchanged: true,
          appendOnly: true,
          adaptedTextPersistedInA: false,
          adaptedTextPersistedInB: false,
          derivedAOriginalViewPreserved: true,
          derivedBOriginalViewPreserved: true,
        },
        agentErrors: env.host.state.agentErrors.length,
      }
    } finally {
      seamA?.dispose?.()
      seamB?.dispose?.()
      await handleA?.dispose?.().catch(() => {})
      await handleB?.dispose?.().catch(() => {})
      await env.dispose()
    }
    return {
      ...evidence,
      cleanup: {
        endpointClosed: env.endpoint.state.closed,
        tempHomeCleaned: env.host.isolatedHome.cleaned,
      },
    }
  }, context))

  results.push(await executeCase({
    id: 'S2-CONFIG-CONSISTENCY-REDISPATCH',
    requirement: 'S2-A6 outer/inner model/config consistency, exactly one re-dispatch per loop request, no recursion, fresh view per request',
    description: 'Two consecutive turns on a complex restored session: each loop request adapts once and re-dispatches once with identical non-message config; new request object/view per turn; provider wire model/session/tools match outer request',
    mode: 'real DSH host + production Native Driver + hardened seam + official DeepSeekAdapter + loopback endpoint; two turns',
  }, async () => {
    const replyText = 'S2_CONFIG_CONSISTENCY_REPLY_OK'
    const env = await createOfficialProviderHost({ replyText })
    let seam
    let handle
    let evidence
    try {
      const entry = allS2HostProviderCases().find((item) => item.id === 'complex')
      const fixture = entry.fixture
      const expected = expectedProjectionFromEvents(fixture.events)
      assert.equal((await env.host.seedFixture(fixture)).eventsMatchSeed, true)
      const beforeEvents = await env.host.readPersistedEvents(fixture.sessionId)
      seam = createRequestSeamS2(env.host, { sessionId: fixture.sessionId, targetProfile: complexProfile() })
      assert.equal(seam.ready, true)
      const { setup } = env.host.makePresetSetup()
      handle = await env.host.restore(fixture.sessionId, {
        setup,
        agentOptions: { provider: S2_DEFAULT_PROVIDER, model: S2_DEFAULT_MODEL },
      })
      const derivedBefore = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedBefore, expected.messages)

      handle.agent.followup(env.host.userMessage('S2 config consistency turn one.'))
      await handle.agent.whenIdle()
      handle.agent.followup(env.host.userMessage('S2 config consistency turn two.'))
      await handle.agent.whenIdle()
      assert.equal(env.host.state.agentErrors.length, 0, JSON.stringify(env.host.state.agentErrors))
      assert.equal(seam.state.errors.length, 0)
      assert.equal(seam.state.adaptations.length, 2, 'one adaptation per turn')
      assert.equal(seam.state.adapterCalls, 2)
      assert.equal(seam.state.observations.length, 4, 'two observations per turn: outer + inner')
      assert.deepEqual(seam.state.observations.map((entry2) => entry2.isAgentLoopRequest), [true, false, true, false])
      assert.equal(seam.state.observations.every((entry2) => entry2.sessionId === fixture.sessionId), true)
      assert.equal(seam.state.observations.every((entry2) => entry2.optionsFrozen === true && entry2.messagesFrozen === true), true)
      assert.equal(env.endpoint.state.requests.length, 2)

      const [ad1, ad2] = seam.state.adaptations
      assert.notEqual(ad1.outerRequest, ad2.outerRequest, 'each loop request is a new outer request')
      assert.notEqual(ad1.adaptedRequest, ad2.adaptedRequest, 'each request gets a fresh adapted request object')
      assert.notEqual(ad1.adaptedRequest.messages, ad2.adaptedRequest.messages, 'each request gets a fresh message view')
      assert.notEqual(ad1.adaptedRequest, ad1.outerRequest)
      assert.notEqual(ad1.adaptedRequest.messages, ad1.outerRequest.messages)

      const perTurn = []
      for (let index = 0; index < 2; index += 1) {
        const ad = seam.state.adaptations[index]
        const outer = ad.outerRequest
        const adapted = ad.adaptedRequest
        const request = env.endpoint.state.requests[index]
        assert.equal(request.valid, true, request.errors.join('; '))
        const outerConfigDigest = sha256Stable(requestConfigSnapshot(outer))
        const innerConfigDigest = sha256Stable(requestConfigSnapshot(adapted))
        assert.equal(outerConfigDigest, innerConfigDigest)
        assert.equal(outerConfigDigest, ad.configDigest)
        assert.equal(ad.outerIsAgentLoopRequest, true)
        assert.equal(ad.innerIsAgentLoopRequest, false)
        assert.equal(ad.outerFrozen, true)
        assert.equal(ad.outerMessageCount, ad.adaptedMessageCount)
        assert.equal(ad.stats.messagesIn, ad.stats.messagesOut)
        assert.equal(outer.provider, adapted.provider)
        assert.equal(outer.model, adapted.model)
        assert.equal(String(outer.sessionId), String(adapted.sessionId))
        assert.equal(outer.system, adapted.system)
        assert.deepEqual(outer.tools, adapted.tools)
        assert.deepEqual(outer, { ...adapted, messages: outer.messages })
        assert.equal(request.summary.model, outer.model)
        assert.equal(request.headers.sessionId, String(outer.sessionId))
        assert.equal(request.summary.toolDefinitionCount, Array.isArray(outer.tools) ? outer.tools.length : 0)
        assert.equal(request.summary.hasThinkingBlocks, false)
        assert.equal(request.summary.hasUnknownBlocks, false)
        assert.equal(request.summary.toolUseCount, 0)
        const adaptedReplyEvent = handle.agent.session.snapshotEvents().filter((event) => event.type === 'assistant/message').at(-1)
        assert.ok(adaptedReplyEvent !== undefined)
        perTurn.push({
          turn: index + 1,
          outerMessageCount: ad.outerMessageCount,
          adaptedMessageCount: ad.adaptedMessageCount,
          outerDigest: ad.originalDigest,
          adaptedDigest: ad.adaptedDigest,
          nonMessageConfigDigest: outerConfigDigest,
          outerIsAgentLoopRequest: true,
          innerIsAgentLoopRequest: false,
          outerFrozen: true,
          configParity: {
            providerEqual: true,
            modelEqual: true,
            sessionIdEqual: true,
            systemEqual: true,
            toolsEqual: true,
            otherNonMessageFieldsEqual: true,
          },
          providerWire: {
            valid: true,
            bodyDigest: request.bodyDigest,
            model: request.summary.model,
            modelMatchesOuter: request.summary.model === outer.model,
            sessionHeaderMatchesOuter: request.headers.sessionId === String(outer.sessionId),
            toolDefinitionCount: request.summary.toolDefinitionCount,
            toolUseCount: request.summary.toolUseCount,
            hasThinkingBlocks: false,
            hasUnknownBlocks: false,
          },
          replyTextDigest: replyText,
        })
      }

      const afterEvents = clone(handle.agent.session.snapshotEvents())
      assert.deepEqual(afterEvents.slice(0, beforeEvents.length), beforeEvents)
      assertLogAppendOnly(beforeEvents, afterEvents, 'config consistency log')
      const derivedAfter = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedAfter.slice(0, expected.messages.length), expected.messages)
      assert.equal(JSON.stringify(afterEvents).includes('[历史工具调用（由 '), false)

      evidence = {
        turnCount: 2,
        adaptationCount: seam.state.adaptations.length,
        adapterCalls: seam.state.adapterCalls,
        observationPattern: seam.state.observations.map((entry2) => (entry2.isAgentLoopRequest ? 'loop-outer' : 'redispatch-inner')),
        freshViewPerRequest: true,
        noRecursion: true,
        perTurn: perTurn.map((item) => ({
          ...item,
          replyTextDigest: sha256Text(replyText),
        })),
        history: {
          originalPrefixUnchanged: true,
          appendOnly: true,
          deriveMessagesOriginalViewPreserved: true,
          adaptedTextPersisted: false,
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
  }, context))

  return results
}
