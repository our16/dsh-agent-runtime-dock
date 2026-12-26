/**
 * S2 provider-wire harness: official DeepSeek adapter + isolated loopback
 * Messages endpoint + real DSH host helpers. No real network, no real
 * credential: the adapter receives a synthetic local-only key and a loopback
 * base URL.
 */

import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { dshPackagesDir } from '../../../test-support/dsh.mjs'
import { createRestoreHost } from '../s1-native-history-restore/restore-host.mjs'
import { startProviderMockEndpoint } from './provider-mock-endpoint.mjs'
import { S2_PRIVATE_MARKERS } from './cases/fixtures.mjs'

export const S2_DEFAULT_PROVIDER = 'deepseek-official'
export const S2_DEFAULT_MODEL = 'deepseek-flash'
export const S2_LOCAL_FAKE_KEY = S2_PRIVATE_MARKERS.localFakeKey

const DEFAULT_CONNECTION = Object.freeze({
  baseURL: 'http://127.0.0.1',
  defaults: { thinking: 'enabled' },
  maxTokens: 1024,
  defaultContextWindow: 128000,
  models: [{ id: S2_DEFAULT_MODEL }],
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
})

export async function createOfficialDeepSeekAdapterForEndpoint({
  ctx,
  baseURL,
  apiKey = S2_LOCAL_FAKE_KEY,
  model = S2_DEFAULT_MODEL,
  providerName,
}) {
  const base = dshPackagesDir()
  const ds = await import(pathToFileURL(path.join(base, 'dsh-llm-deepseek', 'lib', 'index.js')).href)
  const models = [{ id: model }, ...(model === S2_DEFAULT_MODEL ? [] : [{ id: S2_DEFAULT_MODEL }])]
  const connection = {
    ...DEFAULT_CONNECTION,
    baseURL,
    models,
  }
  return new ds.DeepSeekAdapter({
    providerName,
    options: () => connection,
    resolveAuth: async () => ({ headers: { 'x-api-key': apiKey } }),
    resolveUserId: () => 's2-spike-local-user',
    prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
    resolveAttachments: () => ctx.get('attachments') ?? undefined,
    resolveImageAccess: () => undefined,
  })
}

/**
 * Create a real DSH host wired to the official DeepSeek adapter pointed at a
 * fresh isolated local Messages endpoint.
 */
export async function createOfficialProviderHost({
  replyText = 'S2_OFFICIAL_PROVIDER_MOCK_REPLY_OK',
  apiKey = S2_LOCAL_FAKE_KEY,
  model = S2_DEFAULT_MODEL,
  expectedModel = model,
  baseURLOverride,
} = {}) {
  const endpoint = await startProviderMockEndpoint({ replyText, expectedModel })
  let host
  try {
    host = await createRestoreHost({
      createAdapter: ({ ctx }) => createOfficialDeepSeekAdapterForEndpoint({
        ctx,
        baseURL: baseURLOverride ?? endpoint.baseURL,
        apiKey,
        model,
      }),
      adapterRoutes: [S2_DEFAULT_PROVIDER],
    })
  } catch (error) {
    await endpoint.close().catch(() => {})
    throw error
  }
  return {
    endpoint,
    host,
    model,
    provider: S2_DEFAULT_PROVIDER,
    async dispose() {
      try {
        await host.dispose()
      } finally {
        await endpoint.close().catch(() => {})
      }
    },
  }
}

/**
 * Direct provider-wire probe: feed already-adapted messages to the official
 * adapter through ctx.llm.stream (unmarked; no seam) and return every stream
 * chunk plus the local endpoint's valid/invalid state.
 */
export async function runDirectProviderWireProbe({ messages, replyText = 'S2_DIRECT_PROBE_REPLY', sessionId = 's2-direct-probe', model = S2_DEFAULT_MODEL, maxTokens = 512, tools = [] } = {}) {
  const env = await createOfficialProviderHost({ replyText, model, expectedModel: model })
  try {
    const chunks = []
    const stream = env.host.ctx.llm.stream({
      provider: S2_DEFAULT_PROVIDER,
      model,
      sessionId,
      system: 'S2 provider compatibility probe system prompt.',
      messages,
      tools,
      maxTokens,
    })
    for await (const chunk of stream) chunks.push(chunk)
    const request = env.endpoint.state.requests[0] ?? null
    const baseURL = env.endpoint.baseURL
    await env.dispose()
    return {
      chunks,
      request,
      summary: env.endpoint.summary(),
      baseURL,
      endpointClosed: env.endpoint.state.closed,
    }
  } catch (error) {
    await env.dispose().catch(() => {})
    throw error
  }
}
