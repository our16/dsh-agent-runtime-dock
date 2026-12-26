/**
 * Pure, deep-cloned fixtures for 1.2 spikes.
 *
 * All values are synthetic. `S3_CANARIES` are non-secret canary strings planted
 * in fixture content/injected sources so safety assertions can prove they do
 * not leak into produced bindings, diagnostics, logs or reports.
 */

export const S3_FIXTURE_BASE_TIME = 1_700_000_000_000

export const S3_CANARIES = Object.freeze({
  secrets: Object.freeze(['s3-synthetic-SECRET-canary-5b91d7c3-not-a-real-credential']),
  historyMarkers: Object.freeze(['S3_SYNTHETIC_HISTORY_MARKER_7f3a1c9e']),
})

const HISTORY_MARKER = S3_CANARIES.historyMarkers[0]

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function makeHeader(sessionId, options = {}) {
  return {
    version: 4,
    id: sessionId,
    createdAt: options.createdAt ?? S3_FIXTURE_BASE_TIME,
    isSeeded: false,
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    ...(options.parentSession === undefined ? {} : { parentSession: options.parentSession }),
    ...(options.agentPreset === undefined ? { agentPreset: 'spike-default' } : { agentPreset: options.agentPreset }),
  }
}

function makeEvents(specs, startTime = S3_FIXTURE_BASE_TIME) {
  return specs.map(([type, data, extra], index) => ({
    seq: index,
    time: startTime + index * 1_000,
    type,
    data,
    ...(extra ?? {}),
  }))
}

function selectionData(selection) {
  const provider = selection.provider ?? selection.providerId
  const model = selection.model ?? selection.modelId
  return {
    provider,
    model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
  }
}

function headerEventData(selection, options = {}) {
  return {
    header: {
      config: selectionData(selection),
      ...(options.adapterDefaults === undefined ? {} : { adapterDefaults: clone(options.adapterDefaults) }),
    },
    reason: options.reason ?? 'initial',
    ...(options.startsSeries === true ? { startsSeries: true } : {}),
  }
}

function userMessage(id, text) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

function pluginToolType(driverId) {
  if (driverId === 'claude') return 'plugin:agent-driver/claude-tool'
  if (driverId === 'opencode') return 'plugin:agent-driver/opencode-tool'
  return 'plugin:agent-driver/control'
}

function turnSpecs({
  turn,
  provider,
  model,
  driverId,
  userText,
  assistantText,
  withTool = true,
  includeReasoning = false,
}) {
  const specs = [
    ['turn/start', { turn }],
    ['user/message', userMessage(`user-${turn}`, userText), { surfaceOp: 'append' }],
    ['step/start', { turn, step: 1 }],
  ]
  const callId = `spike_call_${turn}`
  const content = []
  if (includeReasoning) {
    content.push({ type: 'reasoning', text: 'synthetic hidden reasoning for fixture (must never enter handoff/output evidence)' })
  }
  content.push({ type: 'text', text: assistantText })
  if (withTool) {
    content.push({ type: 'tool-call', id: callId, name: 'ReadFile', arguments: JSON.stringify({ path: 'README.md' }) })
  }
  specs.push([
    'assistant/message',
    {
      turn,
      step: 1,
      message: {
        id: `assistant-${turn}`,
        role: 'assistant',
        content,
        source: { kind: 'model', provider, model },
      },
      stream: [],
    },
    { surfaceOp: 'append' },
  ])
  if (withTool) {
    specs.push(['tool/call', { turn, step: 1, callId, name: 'ReadFile', arguments: JSON.stringify({ path: 'README.md' }) }])
    specs.push([
      pluginToolType(driverId),
      {
        dshCallId: callId,
        callId,
        canonical: 'tool.started',
        payload: { callId, origin: driverId, name: 'ReadFile' },
      },
      { ignorable: true },
    ])
    specs.push([
      'tool/result',
      {
        turn,
        step: 1,
        message: {
          id: `tool-${turn}`,
          role: 'tool',
          content: [{ type: 'text', text: `synthetic fixture tool result ${HISTORY_MARKER}` }],
          source: { kind: 'tool', callId },
          toolCallId: callId,
        },
      },
      { surfaceOp: 'append' },
    ])
    specs.push([
      pluginToolType(driverId),
      {
        dshCallId: callId,
        callId,
        canonical: 'tool.completed',
        payload: { callId, origin: driverId, name: 'ReadFile', outcome: 'completed' },
      },
      { ignorable: true },
    ])
  }
  specs.push(['step/end', { turn, step: 1 }], ['turn/end', { turn, reason: { kind: 'completed' } }])
  return specs
}

function buildHistory({ sessionId, driverId, selection, includeSelection, includeReasoning = false, includeHeader = false }) {
  const specs = []
  if (includeSelection) specs.push(['model/selection', selectionData(selection)])
  if (includeHeader) specs.push(['request/header', headerEventData(selection, { reason: 'initial' })])
  specs.push(...turnSpecs({
    turn: 1,
    provider: selection.provider,
    model: selection.model,
    driverId,
    userText: `Synthetic fixture user prompt ${HISTORY_MARKER} for ${driverId}.`,
    assistantText: 'Synthetic fixture assistant response.',
    withTool: true,
    includeReasoning,
  }))
  return { sessionId, header: makeHeader(sessionId), events: makeEvents(specs) }
}

/** Native DSH history with model/selection and request/header (or header-only via includeSelection:false). */
export function nativeHistoryFixture(options = {}) {
  const sessionId = options.sessionId ?? 'sess-s3-native'
  const selection = options.selection ?? { provider: 'deepseek-official', model: 'deepseek-flash' }
  return buildHistory({
    sessionId,
    driverId: 'native',
    selection,
    includeSelection: options.includeSelection !== false,
    includeHeader: options.includeHeader !== false,
    includeReasoning: options.includeReasoning !== false,
  })
}

/**
 * Claude external history: always omits request/header (1.1.0 external shape).
 * Defaults to including model/selection; pass includeSelection:false to model a
 * legacy external session whose intent must fall back to Binding.
 */
export function claudeHistoryFixture(options = {}) {
  const sessionId = options.sessionId ?? 'sess-s3-claude'
  const selection = options.selection ?? { provider: 'deepseek-official', model: 'deepseek-flash' }
  return buildHistory({
    sessionId,
    driverId: 'claude',
    selection,
    includeSelection: options.includeSelection !== false,
    includeHeader: false,
    includeReasoning: options.includeReasoning === true,
  })
}

/** OpenCode external history: always omits request/header. */
export function openCodeHistoryFixture(options = {}) {
  const sessionId = options.sessionId ?? 'sess-s3-opencode'
  const selection = options.selection ?? { provider: 'deepseek-official', model: 'deepseek-flash' }
  return buildHistory({
    sessionId,
    driverId: 'opencode',
    selection,
    includeSelection: options.includeSelection !== false,
    includeHeader: false,
    includeReasoning: options.includeReasoning === true,
  })
}

/** Mixed multi-turn/multi-driver history with selection, header and audit records. */
export function mixedHistoryFixture(options = {}) {
  const sessionId = options.sessionId ?? 'sess-s3-mixed'
  const selection = options.selection ?? { provider: 'deepseek-official', model: 'deepseek-flash' }
  const legacyLink = legacyClaudeLinkFixture({ dshSessionId: sessionId })
  const specs = [
    ['model/selection', selectionData(selection)],
    ['request/header', headerEventData(selection, { reason: 'initial' })],
    ...turnSpecs({
      turn: 1,
      provider: selection.provider,
      model: selection.model,
      driverId: 'claude',
      userText: `Mixed fixture first turn ${HISTORY_MARKER}`,
      assistantText: 'Mixed fixture first assistant answer.',
      withTool: true,
      includeReasoning: options.includeReasoning === true,
    }),
    [
      'plugin:agent-driver/session-link',
      legacyLink,
      { ignorable: true },
    ],
    ...turnSpecs({
      turn: 2,
      provider: selection.provider,
      model: selection.model,
      driverId: 'opencode',
      userText: 'Mixed fixture second turn after a runtime change.',
      assistantText: 'Mixed fixture second assistant answer.',
      withTool: false,
    }),
    ['model/selection', { provider: 'deepseek-official', model: 'deepseek-pro', reasoningEffort: 'high' }],
    ['request/header', {
      header: { config: { provider: 'deepseek-official', model: 'deepseek-pro', reasoningEffort: 'high' } },
      reason: 'change',
    }],
  ]
  return { sessionId, header: makeHeader(sessionId), events: makeEvents(specs) }
}

/* -------------------------------------------------------------------------- */
/* 1.1.0 Link v1 / ModelBinding v1 fixtures                                    */
/* -------------------------------------------------------------------------- */

const LEGACY_FINGERPRINT = `sha256:${'1'.repeat(64)}`

/** 1.1.0 Claude external session-link v1 fixture. */
export function legacyClaudeLinkFixture(overrides = {}) {
  return clone({
    version: 1,
    dshSessionId: 'sess-s3-claude',
    driverId: 'claude',
    runtimeKind: 'claude-code',
    nativeSessionId: 'claude-native-spike-0001',
    nativeCwd: 'C:/spike-workspace/synthetic',
    bindingMode: 'created',
    configFingerprint: LEGACY_FINGERPRINT,
    createdAt: S3_FIXTURE_BASE_TIME,
    lastUsedAt: S3_FIXTURE_BASE_TIME + 5_000,
    extra: {
      driverId: 'claude',
      runtimeId: 'claude-code',
      dshSessionId: 'sess-s3-claude',
      sdkVersion: '0.3.358',
    },
    ...clone(overrides),
  })
}

/** 1.1.0 OpenCode external session-link v1 fixture (resumed mode). */
export function legacyOpenCodeLinkFixture(overrides = {}) {
  return clone({
    version: 1,
    dshSessionId: 'sess-s3-opencode',
    driverId: 'opencode',
    runtimeKind: 'opencode',
    nativeSessionId: 'opencode-native-spike-0001',
    nativeCwd: 'C:/spike-workspace/synthetic',
    bindingMode: 'resumed',
    configFingerprint: LEGACY_FINGERPRINT,
    createdAt: S3_FIXTURE_BASE_TIME,
    lastUsedAt: S3_FIXTURE_BASE_TIME + 6_000,
    extra: {
      driverId: 'opencode',
      runtimeId: 'opencode',
      dshSessionId: 'sess-s3-opencode',
      cliVersion: '2.6.7',
    },
    ...clone(overrides),
  })
}

/** Legacy external-link subagent fixture (1.1.0 shape + extra origin metadata). */
export function legacySubagentLinkFixture(overrides = {}) {
  return clone({
    version: 1,
    dshSessionId: 'sess-s3-claude-subagent',
    driverId: 'claude',
    runtimeKind: 'claude-code',
    nativeSessionId: 'claude-native-subagent-0001',
    nativeCwd: 'C:/spike-workspace/synthetic',
    bindingMode: 'created',
    configFingerprint: LEGACY_FINGERPRINT,
    createdAt: S3_FIXTURE_BASE_TIME,
    lastUsedAt: S3_FIXTURE_BASE_TIME + 7_000,
    extra: {
      driverId: 'claude',
      runtimeId: 'claude-code',
      dshSessionId: 'sess-s3-claude-subagent',
      sdkVersion: '0.3.358',
      origin: 'subagent',
      parentSession: 'sess-s3-parent',
      agentPreset: 'legacy-subagent-preset',
    },
    ...clone(overrides),
  })
}

function legacyBindingModel() {
  return {
    providerId: 'deepseek-official',
    modelId: 'deepseek-flash',
    endpoint: 'https://api.deepseek.com/anthropic',
    credentials: { source: 'dsh', secretRef: 'DEEPSEEK_API_KEY' },
    parameters: { maxTokens: 8192, contextWindow: 128000 },
    source: { configId: 'llm-deepseek:$', revision: 'r-legacy0000000000', settingsRevision: 1 },
    metadata: {
      modelName: 'DeepSeek Flash',
      providerName: 'DeepSeek API',
      inputModalities: ['text'],
    },
  }
}

/** 1.1.0 Claude ModelBinding v1 fixture (created). */
export function legacyClaudeBindingFixture(overrides = {}) {
  return clone({
    version: 1,
    sessionId: 'sess-s3-claude',
    runtimeId: 'claude-code',
    driverId: 'claude',
    bindingMode: 'created',
    model: legacyBindingModel(),
    createdAt: S3_FIXTURE_BASE_TIME,
    updatedAt: S3_FIXTURE_BASE_TIME + 5_000,
    ...clone(overrides),
  })
}

/** 1.1.0 OpenCode ModelBinding v1 fixture (resumed). */
export function legacyOpenCodeBindingFixture(overrides = {}) {
  return clone({
    version: 1,
    sessionId: 'sess-s3-opencode',
    runtimeId: 'opencode',
    driverId: 'opencode',
    bindingMode: 'resumed',
    model: legacyBindingModel(),
    createdAt: S3_FIXTURE_BASE_TIME,
    updatedAt: S3_FIXTURE_BASE_TIME + 6_000,
    ...clone(overrides),
  })
}

/** 1.1.0 switched Binding v1 fixture. */
export function legacySwitchedBindingFixture(overrides = {}) {
  return clone({
    version: 1,
    sessionId: 'sess-s3-claude',
    runtimeId: 'claude-code',
    driverId: 'claude',
    bindingMode: 'switched',
    model: legacyBindingModel(),
    createdAt: S3_FIXTURE_BASE_TIME,
    updatedAt: S3_FIXTURE_BASE_TIME + 9_000,
    ...clone(overrides),
  })
}
