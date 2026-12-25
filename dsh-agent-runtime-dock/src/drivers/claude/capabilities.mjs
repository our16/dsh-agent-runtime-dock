/**
 * Claude Driver manifest and honest capability declaration.
 *
 * L1 covers creation/routing, single-turn text streaming with canonical + DSH
 * projection, native tool activity records, DSH ApprovalService-backed
 * canUseTool, interrupt/cancel/dispose and same-process reattach.
 *
 * M4-L2.1 Host Tool Bridge (H01-H21 + real host_ping smoke PASS) adds the
 * per-turn SDK in-process MCP host tool server through ctx.tools.execute with
 * DSH ApprovalService as sole approval authority. tools.hostBridge is full;
 * parallelCalls stays false (internal maxParallelToolCalls=1, no parallel tool
 * capability promised), additionalContexts stays false.
 *
 * M4-L2.2 Model Binding P1-P4 adds DSH-bound Session models, next-turn
 * selection/switch and effort mapping verified with the official SDK against
 * a local mock endpoint (no paid call): models.selection=true, models.effort=
 * true, models.dynamicDirectory=false. compatLevel remains L1 because
 * userQuestions stays false. Steer/inject, user questions, images/attachments,
 * native MCP/hooks/plugins and cross-process native session restore remain
 * unsupported.
 */

export const CLAUDE_DRIVER_ID = 'claude'
export const CLAUDE_RUNTIME_ID = 'claude-code'
export const CLAUDE_RUNTIME_KIND = 'claude-code'
export const CLAUDE_SDK_VERSION = '0.3.358'
export const CLAUDE_TESTED_VERSIONS = Object.freeze(['2.1.358'])

export function claudeCapabilities() {
  return {
    session: {
      create: true,
      // Same-process live reattach is supported; cross-process restore is deferred.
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
      hostBridge: 'full',
      nativeTools: true,
      parallelCalls: false,
      additionalContexts: false,
    },
    permissions: {
      approval: true,
      callIdCorrelation: true,
      policyMapping: true,
      userQuestions: false,
    },
    input: {
      text: true,
      images: false,
      attachments: false,
    },
    models: {
      selection: true,
      dynamicDirectory: false,
      effort: true,
    },
    lifecycle: {
      interrupt: true,
      steer: false,
      followupQueue: true,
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

export function claudeManifest(options = {}) {
  const driverId = options.driverId ?? CLAUDE_DRIVER_ID
  return {
    id: driverId,
    displayName: 'Claude Code (Agent SDK)',
    version: options.version ?? '0.1.0',
    contractVersion: '^0.1.0',
    compatLevel: 'L1',
    capabilities: claudeCapabilities(),
    runtime: {
      kind: CLAUDE_RUNTIME_KIND,
      minVersion: '2.1.0',
      testedVersions: [...CLAUDE_TESTED_VERSIONS],
    },
    permissions: ['session.read', 'session.appendKnown', 'session.pluginRecord', 'approval.request'],
  }
}
