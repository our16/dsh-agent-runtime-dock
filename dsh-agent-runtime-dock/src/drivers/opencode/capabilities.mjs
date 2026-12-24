/**
 * OpenCode Driver manifest and honest M3-B1 capability declaration.
 *
 * M3-B1 covers creation, text input, structured SSE events, durable DSH
 * transcript projection, native tool activity records, and disposal. Host
 * Tool Bridge, approval/question bridging, steer and unified interrupt
 * semantics are explicitly deferred and declared false.
 */

export const OPENCODE_DRIVER_ID = 'opencode'
export const OPENCODE_RUNTIME_ID = 'opencode'
export const OPENCODE_RUNTIME_KIND = 'opencode'
export const OPENCODE_TESTED_VERSIONS = Object.freeze(['2.6.7'])

export function openCodeCapabilities() {
  return {
    session: {
      create: true,
      // Same-process live reattach is supported; cross-process restore is M3-C.
      resume: true,
      createFromData: true,
      importNative: false,
      forkNative: 'unsupported',
      listNative: false,
      deleteNative: false,
    },
    events: {
      canonical: true,
      persistedPluginRecords: true,
      nativeToolActivity: true,
    },
    tools: {
      hostBridge: 'none',
      nativeTools: true,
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
      effort: false,
    },
    lifecycle: {
      interrupt: false,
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
}

export function openCodeManifest(options = {}) {
  const driverId = options.driverId ?? OPENCODE_DRIVER_ID
  return {
    id: driverId,
    displayName: 'OpenCode (v2 Server)',
    version: options.version ?? '0.1.0',
    contractVersion: '^0.1.0',
    compatLevel: 'L1',
    capabilities: openCodeCapabilities(),
    runtime: {
      kind: OPENCODE_RUNTIME_KIND,
      minVersion: '2.6.7',
      testedVersions: [...OPENCODE_TESTED_VERSIONS],
    },
    permissions: ['session.read', 'session.appendKnown', 'session.pluginRecord'],
  }
}