/**
 * Claude Driver public entry (M4-L1).
 * Requires the DSH 0.3 packages at import time; loaded by the Dock plugin
 * after the host services are available.
 */
export { createClaudeDriver, ClaudeDriver } from './driver.mjs'
export {
  claudeManifest,
  claudeCapabilities,
  CLAUDE_DRIVER_ID,
  CLAUDE_RUNTIME_ID,
  CLAUDE_RUNTIME_KIND,
  CLAUDE_SDK_VERSION,
  CLAUDE_TESTED_VERSIONS,
} from './capabilities.mjs'
export {
  ClaudeSdkClient,
  loadOfficialClaudeSdk,
  buildClaudeQueryOptions,
  singleUserPrompt,
  ClaudePromptStream,
} from './sdk-client.mjs'
export {
  ClaudeEventAdapter,
  ClaudeDshEventProjection,
  mapClaudeSdkMessage,
  claudeNativeRef,
  CLAUDE_RAW_RECORD_TYPE,
  CLAUDE_TOOL_RECORD_TYPE,
  CLAUDE_LIFECYCLE_RECORD_TYPE,
  CLAUDE_CONTROL_RECORD_TYPE,
  CLAUDE_QUESTION_RECORD_TYPE,
} from './event-adapter.mjs'
export { ClaudeApprovalBridge, CLAUDE_OUTCOME_TO_DECISION } from './approval-bridge.mjs'
export { ClaudeQuestionBridge, mapClaudeQuestionAnswers, CLAUDE_ASK_USER_QUESTION_TOOL } from './question-bridge.mjs'
export {
  convertCanonicalInputToClaudeBlocks,
  CLAUDE_IMAGE_MEDIA_TYPES,
  CLAUDE_DOCUMENT_MEDIA_TYPES,
  CLAUDE_MEDIA_TYPES,
} from './input-adapter.mjs'
export {
  resolveClaudeExtensions,
  createClaudePostToolRedactionHook,
  CLAUDE_ALLOWED_HOOK_EVENTS,
} from './extensions.mjs'
export { ClaudeSessionRuntime } from './session.mjs'
export { ClaudeDriverError, CLAUDE_ERROR_CODES, claudeError, redactClaudeText } from './errors.mjs'
