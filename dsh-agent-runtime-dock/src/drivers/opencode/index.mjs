/**
 * OpenCode Driver public entry (M3-B1).
 * Requires the DSH 0.3 packages at import time; loaded by the Dock plugin
 * after the host services are available.
 */
export { createOpenCodeDriver, OpenCodeDriver } from './driver.mjs'
export { openCodeManifest, openCodeCapabilities, OPENCODE_DRIVER_ID, OPENCODE_RUNTIME_ID, OPENCODE_RUNTIME_KIND, OPENCODE_TESTED_VERSIONS } from './capabilities.mjs'
export { OpenCodeApiClient } from './api-client.mjs'
export { OpenCodeEventStream } from './event-stream.mjs'
export { OpenCodeSdkClient, OpenCodeSdkEventStream, loadOpenCodeSdk, OPENCODE_SDK_VERSION } from './sdk-client.mjs'
export {
  OpenCodeModelSelectionController,
  initialOpenCodeModelSelection,
  normalizeOpenCodeSelection,
  openCodeSelectionMatchesBinding,
  summarizeOpenCodeModelBinding,
} from './model-selection.mjs'
export { OpenCodeEventAdapter, DshEventProjection, mapOpenCodeEvent, OPENCODE_RAW_RECORD_TYPE, OPENCODE_TOOL_RECORD_TYPE, OPENCODE_LIFECYCLE_RECORD_TYPE } from './event-adapter.mjs'
export { OpenCodeDriverError, OPENCODE_ERROR_CODES } from './errors.mjs'
export { HostToolBridge } from './host-tool-bridge.mjs'
export { HostToolMcpServer, createHostToolBearerToken, MCP_PROTOCOL_VERSION } from './host-tool-mcp-server.mjs'
export { createHostToolSnapshot, snapshotSummary, digestHostTools, HOST_TOOL_RAW_NAME_PATTERN } from './host-tool-snapshot.mjs'
export { HostToolScheduler } from './host-tool-scheduler.mjs'
export { projectHostToolResult } from './host-tool-result.mjs'