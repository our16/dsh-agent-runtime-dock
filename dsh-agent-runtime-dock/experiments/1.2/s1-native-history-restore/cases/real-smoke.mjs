/**
 * S1 real provider smoke (honest gate):
 * - Only runs when an EPHEMERAL test credential is explicitly provided via
 *   `S1_REAL_SMOKE_API_KEY` (or explicit S1_REAL_SMOKE_* test env). It never
 *   reads production profile/session DB or ambient provider credentials.
 * - If unavailable, the case is BLOCKED (credential unavailable), never PASS.
 * - When available, the real DSH Native loop uses the official DeepSeek
 *   Messages adapter with the ephemeral in-memory key in an isolated temp home
 *   and verifies the model can use a restored history fact to continue.
 */

import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { dshPackagesDir } from '../../../../test-support/dsh.mjs'
import { createRestoreHost, S1_DEFAULT_MODEL } from '../restore-host.mjs'
import { assertLogAppendOnly } from '../../shared/harness/assertions.mjs'
import { allS1FixtureCases, expectedProjectionFromEvents, S1_PRIVATE_MARKERS } from './fixtures.mjs'
import { clone, executeCase, sha256Json } from './case-utils.mjs'

const CREDENTIAL_ENV = 'S1_REAL_SMOKE_API_KEY'
const BASE_URL_ENV = 'S1_REAL_SMOKE_BASE_URL'
const MODEL_ENV = 'S1_REAL_SMOKE_MODEL'

async function createLiveDeepSeekAdapter({ ctx, modules, apiKey, baseURL, model }) {
  const base = dshPackagesDir()
  const ds = await import(pathToFileURL(path.join(base, 'dsh-llm-deepseek', 'lib', 'index.js')).href)
  const models = [{ id: S1_DEFAULT_MODEL }, ...(model === S1_DEFAULT_MODEL ? [] : [{ id: model }])]
  const connection = {
    baseURL,
    defaults: { thinking: 'enabled' },
    maxTokens: 1024,
    defaultContextWindow: 128000,
    models,
    streamIdleTimeoutMs: 60000,
    maxRequestFilesBytes: 1024,
    maxInlineRequestImageBytes: 1024,
    maxImagesPerRequest: 0,
    imageOffloadByteQuantum: 1,
    inlineImageOffloadByteQuantum: 1,
    imageOffloadCountQuantum: 1,
    filesApiTimeoutMs: 5000,
    filePolicy: {
      uploadConcurrency: 1,
      uploadTimeoutMs: 5000,
      expiresAfterSeconds: 3600,
      refreshMarginSeconds: 60,
      quotaCleanupBatch: 1,
      uploadMaxRetries: 0,
      uploadRetryDelayMs: 100,
    },
    retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1 },
  }
  return new ds.DeepSeekAdapter({
    options: () => connection,
    resolveAuth: async () => ({ headers: { 'x-api-key': apiKey } }),
    resolveUserId: () => 's1-real-smoke-user',
    prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
    resolveAttachments: () => ctx.get('attachments') ?? undefined,
    resolveImageAccess: () => undefined,
  })
}

function runRealSmokeCase(context, fixtureId) {
  return executeCase({
    id: `S1-REAL-SMOKE-${fixtureId.toUpperCase()}`,
    requirement: 'S1-A5 / RFC §15 S1-4 real provider smoke (honest BLOCKED when no ephemeral credential)',
    description: `${fixtureId} -> Native real provider smoke using explicit ephemeral S1 env credential; model must use restored history fact and continue`,
    mode: 'real DSH host + Native Driver + public llm/stream seam + official DeepSeek Messages adapter (only with explicit S1_REAL_SMOKE_API_KEY)',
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
          note: 'No ephemeral S1_REAL_SMOKE_API_KEY was explicitly provided; real provider smoke was not run and is not claimed as PASS.',
        },
      }
    }
    const baseURL = (process.env[BASE_URL_ENV] ?? 'https://api.deepseek.com/anthropic').trim()
    const model = (process.env[MODEL_ENV] ?? S1_DEFAULT_MODEL).trim()
    const host = await createRestoreHost({
      createAdapter: ({ ctx, modules }) => createLiveDeepSeekAdapter({
        ctx,
        modules,
        apiKey: apiKey.trim(),
        baseURL,
        model,
      }),
      adapterRoutes: ['deepseek-official'],
    })
    let handle
    let seam
    try {
      const fixtureCase = allS1FixtureCases().find((entry) => entry.id === fixtureId)
      const fixture = fixtureCase.fixture
      const expected = expectedProjectionFromEvents(fixture.events)
      const seeded = await host.seedFixture(fixture)
      assert.equal(seeded.eventsMatchSeed, true)
      const beforeEvents = await host.readPersistedEvents(fixture.sessionId)
      const { setup } = host.makePresetSetup()
      const profile = {
        providerKind: 'deepseek-messages',
        targetToolCatalog: ['s1_marker_tool'],
        sourceDriverByToolCall: fixtureCase.sourceDriverByCallId,
      }
      seam = (await import('../request-seam-spike.mjs')).createRequestSeam(host, {
        sessionId: fixture.sessionId,
        targetProfile: profile,
      })
      handle = await host.restore(fixture.sessionId, { setup })
      assert.equal(handle.agent.status, 'idle')
      const prompt = 'Without using tools, reply with the exact fixture fact token from the earlier conversation and confirm you can continue this session.'
      handle.agent.followup(host.userMessage(prompt))
      await handle.agent.whenIdle()
      assert.equal(host.state.agentErrors.length, 0)
      const afterEvents = clone(handle.agent.session.snapshotEvents())
      assert.deepEqual(afterEvents.slice(0, beforeEvents.length), beforeEvents)
      assertLogAppendOnly(beforeEvents, afterEvents, 'real smoke log')
      const assistantEvents = afterEvents.filter((event) => event.type === 'assistant/message')
      assert.equal(assistantEvents.length >= expected.messages.filter((message) => message.role === 'assistant').length + 1, true)
      const lastAssistant = assistantEvents.at(-1).data.message
      const replyText = lastAssistant.content.filter((block) => block.type === 'text').map((block) => block.text).join('')
      assert.equal(replyText.includes(S1_PRIVATE_MARKERS.fact), true, 'real provider reply must reference the restored fixture history fact')
      assert.equal(afterEvents.at(-1).type, 'turn/end')
      assert.equal(afterEvents.at(-1).data.reason.kind, 'completed')
      assert.equal(seam.state.errors.length, 0)
      assert.equal(seam.state.adaptations.length >= 1, true)
      return {
        fixture: fixtureId,
        status: 'PASS',
        credentialProvided: true,
        credentialEnvVar: CREDENTIAL_ENV,
        credentialPersisted: false,
        credentialValueLogged: false,
        provider: 'deepseek-official',
        model,
        baseURLHost: (() => { try { return new URL(baseURL).host } catch { return 'custom-endpoint' } })(),
        realProviderRequests: seam.state.adaptations.length,
        adapter: 'official @deepseek-ai/dsh-llm-deepseek DeepSeekAdapter',
        seamStats: seam.summary().adaptations[0]?.stats,
        replyReferencedHistoryFact: true,
        replyTextDigest: sha256Json(replyText),
        replyTextLength: replyText.length,
        continuedTurn: true,
        turnEndReason: 'completed',
        originalLogPrefixUnchanged: true,
        appendOnly: true,
        errors: host.state.agentErrors.length,
      }
    } finally {
      seam?.dispose?.()
      await handle?.dispose?.().catch(() => {})
      await host.dispose()
    }
  }, context)
}

export async function runRealSmokeCases(context) {
  return [
    await runRealSmokeCase(context, 'claude'),
    await runRealSmokeCase(context, 'opencode'),
  ]
}
