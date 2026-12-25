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
 * M4 B/C additions (unit + real DSH host tests with a fake SDK):
 * - B2 current-turn steer/inject over the per-turn SDKUserMessage prompt
 *   stream (priority now/later), steerSeq/deadline/receipt + input.steered.
 * - B3 AskUserQuestion -> shared question bridge -> ctx.userQuestions.ask
 *   (blocking only; no timed waits), answers written back via canUseTool.
 * - B4 ordered text/image/file canonical input -> Anthropic content blocks.
 * - B5 canonical + plugin records rebuildable Transcript/Activity.
 * - C controlled, config-gated PostToolUse redaction hook, stdio MCP servers
 *   and local plugins (cwd-confined, whitelist, skipMcpDiscovery) with
 *   settingSources kept []. native.* stays honest: those are partial
 *   extension declarations, not Claude Code native defaults.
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
      // Cross-process restore is implemented (M4-L2.3 resume/createFromData restore); real OS restart remains UNVERIFIED.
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
      userQuestions: true,
    },
    input: {
      text: true,
      images: true,
      attachments: true,
      mediaTypes: [
        'image/png', 'image/jpeg', 'image/webp', 'image/gif',
        'application/pdf', 'text/plain', 'text/markdown', 'application/json',
      ],
    },
    models: {
      selection: true,
      dynamicDirectory: false,
      effort: true,
    },
    lifecycle: {
      interrupt: true,
      steer: true,
      inject: true,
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
      uiActivityProjection: true,
    },
    interaction: { steerModes: 'current-turn', questionModes: 'blocking' },
    transcript: { alignment: 'aligned', independentRebuild: true },
    extension: { hostToolBridge: 'full', hooks: 'partial', mcpServers: 'partial', plugins: 'partial' },
  }
}

export function claudeManifest(options = {}) {
  const driverId = options.driverId ?? CLAUDE_DRIVER_ID
  return {
    id: driverId,
    displayName: 'Claude Code (Agent SDK)',
    version: options.version ?? '0.1.0',
    contractVersion: '^0.1.0',
    compatLevel: 'L2',
    capabilities: claudeCapabilities(),
    runtime: {
      kind: CLAUDE_RUNTIME_KIND,
      minVersion: '2.1.0',
      testedVersions: [...CLAUDE_TESTED_VERSIONS],
    },
    permissions: [
      'session.read', 'session.appendKnown', 'session.pluginRecord', 'approval.request',
      'tools.list', 'tools.execute', 'userQuestions.ask', 'attachments.read', 'models.read',
    ],
  }
}
