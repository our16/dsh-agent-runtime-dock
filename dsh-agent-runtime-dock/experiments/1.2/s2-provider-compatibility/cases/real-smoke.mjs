/**
 * S2 real provider smoke (honest gate):
 * - Runs ONLY when an ephemeral test credential is explicitly provided via
 *   `S2_REAL_SMOKE_API_KEY` (optional `S2_REAL_SMOKE_BASE_URL`,
 *   `S2_REAL_SMOKE_MODEL`). It never reads production profiles, session DBs,
 *   ambient provider keys or S1 credentials.
 * - When unavailable, the cases are BLOCKED (credential unavailable), never PASS.
 * - Evidence records model/request/response/usage/cleanup metadata only; never
 *   the key or raw history/reply content.
 */

import assert from 'node:assert/strict'
import { createRestoreHost } from '../../s1-native-history-restore/restore-host.mjs'
import { createOfficialDeepSeekAdapterForEndpoint, S2_DEFAULT_MODEL, S2_DEFAULT_PROVIDER } from '../provider-wire.mjs'
import { createRequestSeamS2 } from '../request-seam-s2.mjs'
import { assertLogAppendOnly } from '../../shared/harness/assertions.mjs'
import {
  allS2HostProviderCases,
  expectedProjectionFromEvents,
  S1_PRIVATE_MARKERS,
} from './fixtures.mjs'
import { clone, executeCase, sha256Text } from './case-utils.mjs'

const CREDENTIAL_ENV = 'S2_REAL_SMOKE_API_KEY'
const BASE_URL_ENV = 'S2_REAL_SMOKE_BASE_URL'
const MODEL_ENV = 'S2_REAL_SMOKE_MODEL'
const DEFAULT_BASE_URL = 'https://api.deepseek.com/anthropic'

function urlHostOf(baseURL) {
  try {
    return new URL(baseURL).host
  } catch {
    return 'invalid-endpoint'
  }
}

function runRealSmokeCase(context, fixtureId) {
  return executeCase({
    id: `S2-REAL-SMOKE-${fixtureId.toUpperCase()}`,
    requirement: 'S2-A8 real provider smoke (explicit ephemeral credential only; honest BLOCKED otherwise)',
    description: `${fixtureId} -> Native real provider smoke with explicit ephemeral S2_REAL_SMOKE_API_KEY: restored history through hardened seam + official DeepSeekAdapter; model recalls fixture fact and continues`,
    mode: 'real DSH host + production Native Driver + hardened seam + official DeepSeekAdapter against real endpoint (only with S2_REAL_SMOKE_API_KEY)',
  }, async () => {
    const apiKey = process.env[CREDENTIAL_ENV]
    if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
      return {
        caseStatus: 'BLOCKED',
        reason: 'credential unavailable',
        evidence: {
          fixture: fixtureId,
          status: 'BLOCKED',
          reason: 'credential unavailable',
          credentialProvided: false,
          credentialEnvVar: CREDENTIAL_ENV,
          productionCredentialsRead: false,
          realProviderRequests: 0,
          cost: { currency: null, amount: null, note: 'no provider request was made; no cost incurred' },
          cleanup: { tempHomeCreated: false, endpointNotUsed: true },
          note: 'No ephemeral S2_REAL_SMOKE_API_KEY was explicitly provided; real provider smoke was not run and is not claimed as PASS.',
        },
      }
    }
    const baseURL = (process.env[BASE_URL_ENV] ?? DEFAULT_BASE_URL).trim()
    const model = (process.env[MODEL_ENV] ?? S2_DEFAULT_MODEL).trim()
    const host = await createRestoreHost({
      createAdapter: ({ ctx }) => createOfficialDeepSeekAdapterForEndpoint({
        ctx,
        baseURL,
        apiKey: apiKey.trim(),
        model,
      }),
      adapterRoutes: [S2_DEFAULT_PROVIDER],
    })
    let handle
    let seam
    let evidence
    try {
      const entry = allS2HostProviderCases().find((item) => item.id === fixtureId)
      const fixture = entry.fixture
      const expected = expectedProjectionFromEvents(fixture.events)
      assert.equal((await host.seedFixture(fixture)).eventsMatchSeed, true)
      const beforeEvents = await host.readPersistedEvents(fixture.sessionId)
      seam = createRequestSeamS2(host, {
        sessionId: fixture.sessionId,
        targetProfile: {
          providerKind: 'deepseek-messages',
          targetToolCatalog: ['s1_marker_tool'],
          sourceDriverByToolCall: entry.sourceDriverByCallId,
        },
      })
      assert.equal(seam.ready, true)
      const { setup } = host.makePresetSetup()
      handle = await host.restore(fixture.sessionId, {
        setup,
        agentOptions: { provider: S2_DEFAULT_PROVIDER, model },
      })
      assert.equal(handle.agent.status, 'idle')
      const derivedBefore = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedBefore, expected.messages)

      const prompt = 'Without using tools, reply with the exact fixture fact token from the earlier conversation and confirm you can continue this session.'
      handle.agent.followup(host.userMessage(prompt))
      await handle.agent.whenIdle()
      assert.equal(host.state.agentErrors.length, 0, `agent errors: ${JSON.stringify(host.state.agentErrors)}`)
      assert.equal(seam.state.errors.length, 0)
      assert.equal(seam.state.adaptations.length >= 1, true)

      const afterEvents = clone(handle.agent.session.snapshotEvents())
      assert.deepEqual(afterEvents.slice(0, beforeEvents.length), beforeEvents)
      const append = assertLogAppendOnly(beforeEvents, afterEvents, 'real smoke log')
      assert.equal(afterEvents.at(-1).type, 'turn/end')
      assert.equal(afterEvents.at(-1).data.reason.kind, 'completed')
      const assistantEvents = afterEvents.filter((event) => event.type === 'assistant/message')
      assert.equal(assistantEvents.length >= expected.messages.filter((message) => message.role === 'assistant').length + 1, true)
      const lastAssistantEvent = assistantEvents.at(-1)
      const lastAssistant = lastAssistantEvent.data.message
      const replyText = lastAssistant.content.filter((block) => block.type === 'text').map((block) => block.text).join('')
      assert.equal(replyText.includes(S1_PRIVATE_MARKERS.fact), true, 'real provider reply must reference the restored fixture history fact')
      const derivedAfter = clone(handle.agent.session.deriveMessages())
      assert.deepEqual(derivedAfter.slice(0, expected.messages.length), expected.messages)
      const appendedText = JSON.stringify(afterEvents.slice(beforeEvents.length))
      assert.equal(appendedText.includes('[历史工具调用（由 '), false)
      const usageRaw = lastAssistantEvent.data.usage ?? lastAssistant.usage ?? null
      const usage = usageRaw === null
        ? { recorded: false }
        : {
          recorded: true,
          inputTokens: Number.isFinite(usageRaw.inputTokens) ? usageRaw.inputTokens : null,
          outputTokens: Number.isFinite(usageRaw.outputTokens) ? usageRaw.outputTokens : null,
          totalTokens: Number.isFinite(usageRaw.totalTokens) ? usageRaw.totalTokens : null,
        }
      evidence = {
        fixture: fixtureId,
        status: 'PASS',
        credentialProvided: true,
        credentialEnvVar: CREDENTIAL_ENV,
        credentialPersisted: false,
        credentialValueLogged: false,
        productionCredentialsRead: false,
        provider: S2_DEFAULT_PROVIDER,
        model,
        adapter: 'official @deepseek-ai/dsh-llm-deepseek DeepSeekAdapter',
        baseURLHost: urlHostOf(baseURL),
        realProviderRequests: seam.state.adaptations.length,
        seamStats: seam.state.adaptations[0]?.stats ?? null,
        replyReferencedHistoryFact: true,
        replyTextDigest: sha256Text(replyText),
        replyTextLength: replyText.length,
        usage,
        cost: {
          currency: null,
          amount: null,
          pricingIncluded: false,
          note: 'Provider pricing was not available in the response; token usage is recorded above and no currency estimate is fabricated.',
        },
        turnEndReason: 'completed',
        originalLogPrefixUnchanged: true,
        appendOnly: true,
        appendedEventCount: append.appended,
        deriveMessagesOriginalViewPreserved: true,
        adaptedTextPersisted: false,
        errors: host.state.agentErrors.length,
      }
    } finally {
      seam?.dispose?.()
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
      if (evidence !== undefined) {
        evidence.cleanup = { tempHomeCleaned: host.isolatedHome.cleaned === true }
      }
    }
    return evidence
  }, context)
}

export async function runRealSmokeCases(context) {
  return [
    await runRealSmokeCase(context, 'claude'),
    await runRealSmokeCase(context, 'opencode'),
  ]
}
