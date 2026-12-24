/**
 * Shared test fixtures for the M0 contract prototype.
 */

import { CONTRACT_VERSION, deriveCompatLevel } from '../src/protocol.mjs'

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function merge(base, overrides) {
  if (overrides === undefined) return base
  const result = Array.isArray(base) ? [...base] : { ...base }
  for (const [key, value] of Object.entries(overrides)) {
    if (isPlainObject(value) && isPlainObject(base[key])) {
      result[key] = merge(base[key], value)
    } else {
      result[key] = value
    }
  }
  return result
}

/** A valid L1 capability baseline; override fields to reach L2/L3 or test gaps. */
export function makeCapabilities(overrides = {}) {
  const base = {
    session: {
      create: true,
      resume: true,
      createFromData: true,
      importNative: false,
      forkNative: 'unsupported',
      listNative: false,
      deleteNative: false,
    },
    events: {
      canonical: true,
      persistedPluginRecords: false,
      nativeToolActivity: false,
    },
    tools: {
      hostBridge: 'none',
      nativeTools: false,
      parallelCalls: false,
      additionalContexts: false,
    },
    permissions: {
      approval: false,
      callIdCorrelation: false,
      policyMapping: false,
      userQuestions: false,
    },
    input: {
      text: true,
      images: false,
      attachments: false,
    },
    models: {
      selection: false,
      dynamicDirectory: false,
    },
    lifecycle: {
      interrupt: true,
      steer: false,
      followupQueue: false,
      maintenance: false,
      cancelOnDispose: true,
    },
    native: {
      configSources: false,
      plugins: false,
      hooks: false,
      mcpServers: false,
      redaction: false,
      uiActivityProjection: false,
    },
  }
  return merge(base, overrides)
}

/** Capabilities that derive to L2. */
export function makeL2Capabilities(overrides = {}) {
  return makeCapabilities(
    merge(
      {
        tools: { hostBridge: 'full', nativeTools: true, parallelCalls: true, additionalContexts: true },
        permissions: {
          approval: true,
          callIdCorrelation: true,
          policyMapping: true,
          userQuestions: true,
        },
        input: { images: true, attachments: true, mediaTypes: ['image/png', 'image/jpeg'] },
        models: { selection: true, dynamicDirectory: true, effort: true },
        native: {
          configSources: true,
          plugins: true,
          hooks: true,
          mcpServers: true,
          redaction: true,
          uiActivityProjection: false,
        },
      },
      overrides,
    ),
  )
}

/** Capabilities that derive to L3 (the caller still has to pass conformance). */
export function makeL3Capabilities(overrides = {}) {
  return makeL2Capabilities(
    merge(
      {
        native: {
          configSources: true,
          plugins: true,
          hooks: true,
          mcpServers: true,
          redaction: true,
          uiActivityProjection: true,
        },
      },
      overrides,
    ),
  )
}

/**
 * Build a valid driver with no-op methods. Capabilities decide the level, so
 * `compatLevel` defaults to the level those capabilities derive to.
 */
export function makeDriver(options = {}) {
  const {
    id = 'fake-driver',
    displayName = 'Fake Driver',
    version = '0.1.0',
    compatLevel,
    capabilities = makeCapabilities(),
    permissions,
    methods = {},
  } = options
  const runtime = Object.hasOwn(options, 'runtime') ? options.runtime : { kind: 'fake', testedVersions: ['1.0.0'] }
  const level = compatLevel ?? deriveCompatLevel(capabilities)
  const manifest = {
    id,
    displayName,
    version,
    contractVersion: options.contractVersion ?? `^${CONTRACT_VERSION}`,
    compatLevel: level,
    capabilities,
    ...(runtime === undefined ? {} : { runtime }),
    ...(permissions === undefined ? {} : { permissions }),
  }
  return {
    manifest,
    createAgent: async () => {
      throw new Error('not implemented in fixture')
    },
    resume: async () => {
      throw new Error('not implemented in fixture')
    },
    createFromData: async () => {
      throw new Error('not implemented in fixture')
    },
    dispose: async () => {},
    ...methods,
  }
}
