/**
 * ACP Driver manifest and honest static capability declaration.
 *
 * ACP-specific runtime facts (resume/load, prompt images, session close) are
 * negotiated after initialize and are exposed separately by effective
 * capabilities; the static manifest only describes what this adapter can do.
 */

export const ACP_RUNTIME_ID = 'acp'
export const ACP_RUNTIME_KIND = 'acp'
export const ACP_PROTOCOL_VERSION = 1
export const ACP_DRIVER_VERSION = '1.0.0'

export function acpCapabilities() {
  return {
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
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf', 'text/plain', 'text/markdown', 'application/json'],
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
      maintenance: true,
      cancelOnDispose: true,
    },
    native: {
      configSources: true,
      plugins: false,
      hooks: false,
      mcpServers: true,
      redaction: true,
      uiActivityProjection: true,
      profile: 'acp',
    },
    interaction: { steerModes: 'current-turn', questionModes: 'blocking' },
    transcript: { alignment: 'aligned', independentRebuild: true },
    extension: { hostToolBridge: 'full', hooks: 'partial', mcpServers: 'full', plugins: 'partial' },
  }
}

export function acpManifest(options = {}) {
  const core = options.core ?? {}
  const driverId = options.driverId ?? core.id ?? 'acp'
  return {
    id: driverId,
    displayName: core.displayName ?? driverId,
    version: options.version ?? ACP_DRIVER_VERSION,
    contractVersion: '^0.1.0',
    compatLevel: 'L3',
    capabilities: acpCapabilities(),
    runtime: {
      kind: ACP_RUNTIME_KIND,
      minVersion: '0.0.0',
      testedVersions: [String(options.protocolVersion ?? core.protocolVersion ?? ACP_PROTOCOL_VERSION)],
    },
    permissions: [
      'session.read', 'session.appendKnown', 'session.pluginRecord', 'approval.request',
      'tools.list', 'tools.execute', 'attachments.read', 'models.read',
    ],
  }
}

/**
 * Derive capabilities used at runtime from the negotiated Agent capabilities.
 * Static support is intersected with what the ACP Agent actually advertised.
 */
export function effectiveAcpCapabilities(agentCapabilities) {
  const caps = agentCapabilities !== null && typeof agentCapabilities === 'object' ? agentCapabilities : {}
  const session = caps.sessionCapabilities !== null && typeof caps.sessionCapabilities === 'object'
    ? caps.sessionCapabilities
    : {}
  const prompt = caps.promptCapabilities !== null && typeof caps.promptCapabilities === 'object'
    ? caps.promptCapabilities
    : {}
  return {
    session: {
      create: true,
      resume: session.resume !== undefined || caps.loadSession === true,
      resumeMethod: session.resume !== undefined ? 'session/resume' : (caps.loadSession === true ? 'session/load' : null),
      close: session.close !== undefined,
      list: session.list !== undefined,
      fork: session.fork !== undefined,
    },
    input: {
      text: true,
      images: prompt.image === true,
      attachments: prompt.embeddedContext === true,
      mediaTypes: prompt.image === true ? ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] : [],
    },
    mcp: caps.mcpCapabilities !== null && typeof caps.mcpCapabilities === 'object' ? { ...caps.mcpCapabilities } : {},
    raw: caps,
  }
}
