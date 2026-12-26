/**
 * S2 fail-closed cases: no seam, adapter initialization failure, adapter
 * runtime throw, invalid adapter output and mutated outer request all resolve
 * to HANDOFF_HISTORY_INCOMPATIBLE with zero provider requests. Raw history is
 * never sent to the provider.
 */

import assert from 'node:assert/strict'
import { createOfficialProviderHost, S2_DEFAULT_MODEL, S2_DEFAULT_PROVIDER } from '../provider-wire.mjs'
import {
  createRequestSeamS2,
  evaluateRequestPreparation,
  HANDOFF_HISTORY_INCOMPATIBLE,
} from '../request-seam-s2.mjs'
import { assertLogAppendOnly } from '../../shared/harness/assertions.mjs'
import {
  allS2HostProviderCases,
  allS1FixtureCases,
  expectedProjectionFromEvents,
  nativeOnlyMessages,
} from './fixtures.mjs'
import { clone, executeCase, sha256Json } from './case-utils.mjs'

const COMPLEX_SOURCE_MAP = {
  toolu_read_1: 'claude',
  toolu_bash_1: 'claude',
  toolu_mcp_orphan: 'claude',
  call_shell_1: 'opencode',
  call_mcp_1: 'opencode',
}

function failClosedProfile() {
  return {
    providerKind: 'deepseek-messages',
    targetToolCatalog: ['s1_marker_tool'],
    sourceDriverByToolCall: COMPLEX_SOURCE_MAP,
  }
}

function runFailClosedHostCase(context, spec) {
  const replyText = 'S2_FAILCLOSED_MUST_NOT_BE_SENT'
  return executeCase({
    id: spec.id,
    requirement: 'S2-A7 fail-closed: adapter failure never bypasses to raw history; HANDOFF_HISTORY_INCOMPATIBLE with zero provider requests',
    description: spec.description,
    mode: 'real DSH host + production Native Driver + hardened seam in failure mode + official DeepSeekAdapter + loopback endpoint',
  }, async () => {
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
      seam = createRequestSeamS2(env.host, {
        sessionId: fixture.sessionId,
        targetProfile: failClosedProfile(),
        ...spec.seamOptions,
      })
      assert.equal(seam.ready, spec.expectSeamReady)
      if (!spec.expectSeamReady) {
        assert.equal(seam.state.failed, true)
        assert.equal(seam.state.initError?.code, HANDOFF_HISTORY_INCOMPATIBLE)
      }
      const { setup } = env.host.makePresetSetup()
      handle = await env.host.restore(fixture.sessionId, {
        setup,
        agentOptions: { provider: S2_DEFAULT_PROVIDER, model: S2_DEFAULT_MODEL },
      })
      const derivedBefore = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedBefore, expected.messages)

      handle.agent.followup(env.host.userMessage('S2 fail-closed trigger turn.'))
      await handle.agent.whenIdle()

      // Fail-closed: no provider request reached the local endpoint, raw history never left DSH.
      assert.equal(env.endpoint.state.requests.length, 0, 'provider endpoint must receive zero requests on fail-closed')
      assert.equal(env.endpoint.state.validRequests, 0)
      assert.equal(env.endpoint.state.invalidRequests, 0)
      assert.equal(seam.state.adaptations.length, 0)
      assert.equal(seam.state.dispatched.length, 0)
      assert.equal(seam.state.errors.length >= 1, true)
      assert.equal(seam.state.errors.every((entry2) => entry2.code === HANDOFF_HISTORY_INCOMPATIBLE), true)
      assert.equal(seam.state.errors.some((entry2) => entry2.phase === spec.expectPhase), true)
      assert.equal(seam.state.observations.some((entry2) => entry2.isAgentLoopRequest === true && entry2.sessionId === fixture.sessionId), true)
      assert.equal(seam.state.observations.every((entry2) => entry2.adapterReady === spec.expectSeamReady), true)
      assert.equal(seam.state.observations.length, 1, 'no re-dispatch happens on fail-closed')

      assert.equal(env.host.state.agentErrors.length >= 1, true)
      assert.equal(env.host.state.agentErrors.some((entry2) => String(entry2.message).includes(HANDOFF_HISTORY_INCOMPATIBLE)), true, JSON.stringify(env.host.state.agentErrors))
      const afterEvents = clone(handle.agent.session.snapshotEvents())
      assert.deepEqual(afterEvents.slice(0, beforeEvents.length), beforeEvents)
      const append = assertLogAppendOnly(beforeEvents, afterEvents, `${spec.id} log`)
      const lastEvent = afterEvents.at(-1)
      assert.equal(lastEvent.type, 'turn/end')
      assert.equal(lastEvent.data.reason.kind, 'error')
      assert.equal(String(lastEvent.data.reason.error?.message ?? '').includes(HANDOFF_HISTORY_INCOMPATIBLE), true)
      assert.equal(afterEvents.some((event) => event.type === 'assistant/message' && JSON.stringify(event.data).includes(replyText)), false)
      const appendedText = JSON.stringify(afterEvents.slice(beforeEvents.length))
      assert.equal(appendedText.includes('[历史工具调用（由 '), false)
      assert.equal(appendedText.includes('[历史结果; status='), false)
      assert.equal(appendedText.includes('[unsupported historical content block:'), false)
      const derivedAfter = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedAfter.slice(0, expected.messages.length), expected.messages)
      assert.equal(JSON.stringify(derivedAfter).includes('[历史工具调用（由 '), false)

      evidence = {
        scenario: spec.scenario,
        seamReady: seam.ready,
        seamInitErrorCode: seam.state.initError?.code ?? null,
        errorRecords: seam.state.errors.map((entry2) => ({ phase: entry2.phase, code: entry2.code })),
        providerEndpoint: {
          requestCount: env.endpoint.state.requests.length,
          validRequests: env.endpoint.state.validRequests,
          invalidRequests: env.endpoint.state.invalidRequests,
        },
        seamDispatchedCount: seam.state.dispatched.length,
        adaptationCount: seam.state.adaptations.length,
        observationCount: seam.state.observations.length,
        observation: seam.state.observations.map((entry2) => ({
          isAgentLoopRequest: entry2.isAgentLoopRequest,
          sessionIdMatchesTarget: entry2.sessionId === fixture.sessionId,
          adapterReady: entry2.adapterReady,
          optionsFrozen: entry2.optionsFrozen,
          messagesFrozen: entry2.messagesFrozen,
        })),
        agentErrors: env.host.state.agentErrors.map((entry2) => ({
          turn: entry2.turn,
          step: entry2.step,
          mentionsHandoffIncompatible: String(entry2.message).includes(HANDOFF_HISTORY_INCOMPATIBLE),
        })),
        turnEndReasonKind: lastEvent.data.reason.kind,
        turnEndErrorMentionsHandoffIncompatible: true,
        rawHistoryNeverSentToProvider: true,
        appendOnly: true,
        appendedEventCount: append.appended,
        appendedTypes: afterEvents.slice(beforeEvents.length).map((event) => event.type),
        seedPrefixDigest: sha256Json(afterEvents.slice(0, beforeEvents.length)),
        derivedHistoryOriginalViewPreserved: true,
        adaptedTextPersisted: false,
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

export async function runFailClosedCases(context) {
  const results = []

  results.push(await executeCase({
    id: 'S2-FAILCLOSED-CONTRACT',
    requirement: 'S2-A7 preparation contract: fast path allowed without seam; incompatible history requires available+ready seam else HANDOFF_HISTORY_INCOMPATIBLE; init/adapter failure fail-closed',
    description: 'Contract-level evaluation covers no-seam incompatible, ready seam, not-ready seam, fast path, init throw, adapter throw and invalid adapter output',
    mode: 'pure contract evaluation (hardened adapter wrapper + evaluateRequestPreparation)',
  }, async () => {
    const complexFixture = allS1FixtureCases().find((entry) => entry.id === 'complex').fixture
    const complexMessages = expectedProjectionFromEvents(complexFixture.events).messages
    const profile = failClosedProfile()
    const noSeam = evaluateRequestPreparation({ messages: complexMessages, targetProfile: profile, seamAvailable: false })
    assert.equal(noSeam.allowed, false)
    assert.equal(noSeam.code, HANDOFF_HISTORY_INCOMPATIBLE)
    assert.equal(noSeam.seamRequired, true)
    assert.equal(noSeam.reason, 'seam-unavailable')
    assert.equal(noSeam.adapted, false)

    const withSeam = evaluateRequestPreparation({ messages: complexMessages, targetProfile: profile, seamAvailable: true, seamReady: true })
    assert.equal(withSeam.allowed, true)
    assert.equal(withSeam.code, null)
    assert.equal(withSeam.seamRequired, true)
    assert.equal(withSeam.reason, 'seam-available')

    const seamNotReady = evaluateRequestPreparation({ messages: complexMessages, targetProfile: profile, seamAvailable: true, seamReady: false })
    assert.equal(seamNotReady.allowed, false)
    assert.equal(seamNotReady.code, HANDOFF_HISTORY_INCOMPATIBLE)
    assert.equal(seamNotReady.reason, 'seam-not-ready')

    const fast = evaluateRequestPreparation({
      messages: nativeOnlyMessages(),
      targetProfile: profile,
      seamAvailable: false,
    })
    assert.equal(fast.allowed, true)
    assert.equal(fast.code, null)
    assert.equal(fast.seamRequired, false)
    assert.equal(fast.reason, 'fast-path')
    assert.equal(fast.inspection.stats.adapted, false)

    const initFailure = evaluateRequestPreparation({
      messages: complexMessages,
      targetProfile: profile,
      seamAvailable: true,
      seamReady: true,
      initialize: () => { throw new Error('synthetic init failure') },
    })
    assert.equal(initFailure.allowed, false)
    assert.equal(initFailure.code, HANDOFF_HISTORY_INCOMPATIBLE)
    assert.equal(initFailure.reason, 'adapter-initialization-failed')
    assert.equal(initFailure.initError.code, HANDOFF_HISTORY_INCOMPATIBLE)

    const adapterThrow = evaluateRequestPreparation({
      messages: complexMessages,
      targetProfile: profile,
      seamAvailable: true,
      adapter: () => { throw new Error('synthetic adapter failure') },
    })
    assert.equal(adapterThrow.allowed, false)
    assert.equal(adapterThrow.code, HANDOFF_HISTORY_INCOMPATIBLE)
    assert.equal(adapterThrow.reason, 'adapter-failed')

    const invalidOutput = evaluateRequestPreparation({
      messages: complexMessages,
      targetProfile: profile,
      seamAvailable: true,
      adapter: (messages) => ({ messages: messages.slice(0, -1), stats: {} }),
    })
    assert.equal(invalidOutput.allowed, false)
    assert.equal(invalidOutput.code, HANDOFF_HISTORY_INCOMPATIBLE)
    assert.equal(invalidOutput.reason, 'adapter-failed')

    const fastInitFailure = evaluateRequestPreparation({
      messages: nativeOnlyMessages(),
      targetProfile: profile,
      seamAvailable: true,
      initialize: () => false,
    })
    assert.equal(fastInitFailure.allowed, false)
    assert.equal(fastInitFailure.code, HANDOFF_HISTORY_INCOMPATIBLE)
    assert.equal(fastInitFailure.reason, 'adapter-initialization-failed')

    return {
      noSeamIncompatible: { allowed: false, code: noSeam.code, reason: noSeam.reason, seamRequired: true },
      readySeamIncompatible: { allowed: true, code: null, reason: withSeam.reason, seamRequired: true },
      notReadySeamIncompatible: { allowed: false, code: seamNotReady.code, reason: seamNotReady.reason },
      fastPathWithoutSeam: { allowed: true, code: null, reason: fast.reason, seamRequired: false, adapted: false },
      initFailure: { allowed: false, code: initFailure.code, reason: initFailure.reason, initErrorCode: initFailure.initError.code },
      adapterThrow: { allowed: false, code: adapterThrow.code, reason: adapterThrow.reason },
      invalidAdapterOutput: { allowed: false, code: invalidOutput.code, reason: invalidOutput.reason },
      fastPathWithInitFailure: { allowed: false, code: fastInitFailure.code, reason: fastInitFailure.reason },
      failClosedOnEveryFailurePath: true,
    }
  }, context))

  results.push(await runFailClosedHostCase(context, {
    id: 'S2-FAILCLOSED-INIT-FAILURE',
    scenario: 'adapter-init-failure',
    description: 'Adapter initialization throws: seam stays registered in failed state, real turn fails closed with HANDOFF_HISTORY_INCOMPATIBLE and zero provider requests (no bypass to raw history)',
    expectSeamReady: false,
    expectPhase: 'init',
    seamOptions: {
      initialize: () => { throw new Error('synthetic adapter init failure') },
    },
  }))

  results.push(await runFailClosedHostCase(context, {
    id: 'S2-FAILCLOSED-RUNTIME-THROW',
    scenario: 'adapter-runtime-throw',
    description: 'Adapter throws at request time: real turn fails closed with HANDOFF_HISTORY_INCOMPATIBLE, zero provider requests, derived history unchanged',
    expectSeamReady: true,
    expectPhase: 'request',
    seamOptions: {
      adapter: () => { throw new Error('synthetic adapter runtime failure') },
    },
  }))

  results.push(await runFailClosedHostCase(context, {
    id: 'S2-FAILCLOSED-INVALID-OUTPUT',
    scenario: 'adapter-invalid-output',
    description: 'Adapter returns a result with changed message count: hardened wrapper rejects it, real turn fails closed with HANDOFF_HISTORY_INCOMPATIBLE and zero provider requests',
    expectSeamReady: true,
    expectPhase: 'request',
    seamOptions: {
      adapter: (messages) => ({ messages: messages.slice(0, -1), stats: {} }),
    },
  }))

  results.push(await runFailClosedHostCase(context, {
    id: 'S2-FAILCLOSED-MUTATING-ADAPTER',
    scenario: 'adapter-mutates-frozen-outer',
    description: 'Adapter tries to push into the frozen outer loop messages: mutation throws inside adapter, seam converts to HANDOFF_HISTORY_INCOMPATIBLE and zero provider requests are made',
    expectSeamReady: true,
    expectPhase: 'request',
    seamOptions: {
      adapter: (messages) => {
        messages.push({ id: 'mutated', role: 'user', content: [{ type: 'text', text: 'mutation attempt' }] })
        return { messages, stats: {} }
      },
    },
  }))

  return results
}
