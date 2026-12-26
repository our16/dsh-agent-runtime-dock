/**
 * Synthetic DSH model source for S3 planning/commit spikes.
 *
 * It implements the same surface `RuntimeModelResolver` expects from
 * `DshModelSource`, but all provider/model/credential flags are injected test
 * fixtures. It never reads the environment, production profile, persisted
 * credentials or network. `resolveSecret` returns a synthetic canary value so
 * tests can prove no secret value enters any produced Binding/result/log.
 */

import { S3_CANARIES } from '../shared/harness/fixtures.mjs'

const DEFAULT_PROVIDERS = [
  {
    provider: 'deepseek-official',
    displayName: 'DeepSeek API (synthetic fixture)',
    settingsNs: 'llm-deepseek',
    settingsPath: [],
    defaultBaseURL: 'https://api.deepseek.com/anthropic',
  },
  {
    provider: 'legacy-official',
    displayName: 'Legacy Provider (synthetic fixture)',
    settingsNs: 'llm-legacy',
    settingsPath: [],
    defaultBaseURL: 'https://legacy.invalid/v1',
  },
]

const DEFAULT_MODELS = {
  'deepseek-official/deepseek-flash': {
    provider: 'deepseek-official',
    id: 'deepseek-flash',
    name: 'DeepSeek Flash (fixture)',
    context: { contextWindow: 128000 },
    defaultMaxTokens: 8192,
    inputModalities: ['text'],
  },
  'deepseek-official/deepseek-pro': {
    provider: 'deepseek-official',
    id: 'deepseek-pro',
    name: 'DeepSeek Pro (fixture)',
    context: { contextWindow: 200000 },
    defaultMaxTokens: 16384,
    inputModalities: ['text'],
  },
  'legacy-official/legacy-chat': {
    provider: 'legacy-official',
    id: 'legacy-chat',
    name: 'Legacy Chat (fixture)',
    context: { contextWindow: 64000 },
    defaultMaxTokens: 4096,
    inputModalities: ['text'],
  },
}

/**
 * @param {{ deepseekBaseURL?: string, selection?: {provider:string, model:string, reasoningEffort?:string}, credentials?: Record<string, boolean> }} options
 */
export function createSpikeModelSource(options = {}) {
  const state = {
    selection: options.selection ?? { provider: 'deepseek-official', model: 'deepseek-flash' },
    providers: JSON.parse(JSON.stringify(DEFAULT_PROVIDERS)),
    models: JSON.parse(JSON.stringify(DEFAULT_MODELS)),
    credentials: {
      DEEPSEEK_API_KEY: true,
      LEGACY_API_KEY: true,
      ...(options.credentials ?? {}),
    },
    secrets: {
      DEEPSEEK_API_KEY: S3_CANARIES.secrets[0],
      LEGACY_API_KEY: S3_CANARIES.secrets[0],
    },
    settings: [
      {
        ns: 'llm-deepseek',
        revision: 1,
        value: {
          apiKeyEnv: 'DEEPSEEK_API_KEY',
          ...(options.deepseekBaseURL === undefined ? {} : { baseURL: options.deepseekBaseURL }),
        },
      },
      { ns: 'llm-legacy', revision: 1, value: { apiKeyEnv: 'LEGACY_API_KEY' } },
    ],
  }

  const source = {
    async readSelection() {
      return { ...state.selection }
    },
    async resolveModelInfo(provider, model) {
      const info = state.models[`${provider}/${model}`]
      return info === undefined ? undefined : { ...info, context: { ...info.context }, inputModalities: [...info.inputModalities] }
    },
    listConfigurableProviders() {
      return state.providers.map((provider) => ({ ...provider }))
    },
    describeSettings() {
      return JSON.parse(JSON.stringify(state.settings))
    },
    getLaunchEnv() {
      return undefined
    },
    async credentialStatus(secretRef) {
      if (typeof secretRef !== 'string' || secretRef.length === 0) {
        return { secretRef: undefined, configured: false, available: false }
      }
      const configured = state.credentials[secretRef] === true
      return {
        secretRef,
        configured,
        available: configured,
        source: 's3-injected-fixture',
      }
    },
    async resolveSecret(secretRef) {
      return state.secrets[secretRef]
    },
  }

  return { source, state }
}
