/**
 * OpenCode Driver manifest and honest capability declaration.
 *
 * The Driver runs the official embedded `@opencode/sdk` host in-process
 * (version-locked to the verified OpenCode 2.6.7 contract) and keeps the DSH
 * approval/question/host-tool bridges, durable transcript projection and
 * lifecycle semantics. Capabilities that are not implemented remain false.
 */

export const OPENCODE_DRIVER_ID = 'opencode'
export const OPENCODE_RUNTIME_ID = 'opencode'
export const OPENCODE_RUNTIME_KIND = 'opencode'
export const OPENCODE_TESTED_VERSIONS = Object.freeze(['2.6.7'])

import { deriveCompatLevel } from '../../protocol.mjs'
import { OPENCODE_MEDIA_TYPES } from './input-adapter.mjs'

export function openCodeCapabilities() {
  return {
    session: {
      create: true,
      // Same-process live reattach and durable-state restore are supported.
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
      // M3-B2.3.1..4 implemented and accepted the HTTP MCP Host Tool Bridge;
      // the earlier 'none' declaration was stale. v1 remains text-only,
      // no-log, safe-boundary refresh, and no native ocCallId correlation.
      hostBridge: 'full',
      nativeTools: true,
      parallelCalls: false,
      additionalContexts: false,
    },
    permissions: {
      approval: true,
      // OpenCode native ocCallId is unavailable (host-tool-bridge records
      // ocCallId:null / ocCallIdBinding:'unavailable'); DSH internal dshCallId
      // correlation must not be claimed as native Id correlation.
      callIdCorrelation: false,
      policyMapping: true,
      userQuestions: true,
    },
    input: {
      text: true,
      images: true,
      attachments: true,
      mediaTypes: [...OPENCODE_MEDIA_TYPES],
    },
    models: {
      selection: false,
      dynamicDirectory: false,
      effort: false,
    },
    lifecycle: {
      interrupt: true,
      steer: true,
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
    extension: { hostToolBridge: 'full', hooks: 'none', mcpServers: 'none', plugins: 'none' },
  }
}

export function openCodeManifest(options = {}) {
  const driverId = options.driverId ?? OPENCODE_DRIVER_ID
  const capabilities = openCodeCapabilities()
  return {
    id: driverId,
    displayName: 'OpenCode (Embedded SDK)',
    version: options.version ?? '0.1.0',
    contractVersion: '^0.1.0',
    compatLevel: deriveCompatLevel(capabilities),
    capabilities,
    runtime: {
      kind: OPENCODE_RUNTIME_KIND,
      minVersion: '2.6.7',
      testedVersions: [...OPENCODE_TESTED_VERSIONS],
    },
    permissions: [
      'session.read', 'session.appendKnown', 'session.pluginRecord',
      'tools.list', 'tools.execute', 'approval.request', 'userQuestions.ask',
      'attachments.read', 'models.read',
    ],
  }
}
